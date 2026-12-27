import { isDeepStrictEqual } from 'node:util'
import type { AgentTool, ThinkingLevel } from '@earendil-works/pi-agent-core'
import type { Message, Model } from '@earendil-works/pi-ai'

/** 仅在主进程使用。apiKey 不进入界面状态、工具参数和模型上下文。 */
export interface PiConfig {
  baseUrl: string
  model: string
  apiKey?: string
  reasoning?: 'default' | ThinkingLevel
  allowInsecureHttp?: boolean
}

export interface PiTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute: (args: Record<string, unknown>, signal: AbortSignal, callId: string) => Promise<string>
}

export interface PiRunOptions {
  config: PiConfig
  systemPrompt: string
  prompt: string
  history?: Array<{ role: 'user' | 'assistant'; text: string }>
  tools?: PiTool[]
  showTool?: (name: string) => boolean
  onText?: (delta: string) => void
  beforeTurn?: (signal: AbortSignal) => Promise<void>
  signal?: AbortSignal
  maxTurns?: number
  maxToolCalls?: number
  /** 每次模型请求的时间上限，不包含等待用户或工具执行的时间。 */
  timeoutMs?: number
}

export interface PiRunResult {
  text: string
  turns: number
  toolCalls: number
}

export interface PiTestResult {
  text: true
  tools: boolean
  reasoning: boolean | null
  warning?: string
}

// 上游失败消息可能包含原始请求、认证字段或代理返回的 HTML，只暴露固定文案。
const messages = {
  CONFIG: '请检查 AI 接口地址、模型和密钥设置',
  INSECURE: '非本机 HTTP 服务未加密，请使用 HTTPS 或明确允许明文连接',
  ABORTED: 'AI 请求已取消',
  TIMEOUT: 'AI 请求超时，请检查模型服务',
  AUTH: 'AI 认证失败，请检查 API Key 和模型权限',
  RATE_LIMIT: '模型服务限流，请稍后再试',
  REASONING: '模型不支持所选推理等级，请改用跟随模型',
  TOOLS: '工具调用无效或不受支持，已停止执行',
  LIMIT: '本次任务达到调用上限，已停止执行',
  RESPONSE: '模型未返回完整的流式响应，请检查接口协议',
  NETWORK: '无法连接 AI 服务，请检查接口地址和网络',
  REDIRECT: 'AI 接口重定向已阻止，请直接填写最终服务地址',
  REQUEST: '模型服务拒绝了请求，请检查模型 ID 和接口兼容性'
}

export class PiError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code])
    this.name = code === 'ABORTED' ? 'AbortError' : 'PiError'
  }
}

export function normalizePiBaseUrl(value: string): string {
  const url = URL.parse(value.trim())
  if (
    !url ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.includes('?') ||
    url.href.includes('#')
  )
    throw new PiError('CONFIG')
  return url.href.replace(/\/+$/, '').replace(/\/(?:chat\/completions|models)$/i, '')
}

function endpoint(config: PiConfig): string {
  const base = normalizePiBaseUrl(config.baseUrl)
  const url = new URL(base)
  if (
    url.protocol === 'http:' &&
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    !config.allowInsecureHttp
  ) {
    throw new PiError('INSECURE')
  }
  if (config.apiKey && !/^[\x21-\x7e]{1,4096}$/.test(config.apiKey)) throw new PiError('CONFIG')
  return base
}

function responseError(status: number, detail = ''): PiError {
  if (status >= 300 && status < 400) return new PiError('REDIRECT')
  if (status === 401 || status === 403) return new PiError('AUTH')
  if (status === 429) return new PiError('RATE_LIMIT')
  if (status === 400 || status === 422) {
    if (/reasoning[_ -]?effort|thinking[_ -]?level/i.test(detail)) return new PiError('REASONING')
    if (/tool[_ -]?(choice|calls?)|\btools\b/i.test(detail)) return new PiError('TOOLS')
  }
  return new PiError(status ? 'REQUEST' : 'NETWORK')
}

function requestHeaders(key?: string): Record<string, string> {
  return key ? { Authorization: 'Bearer ' + key } : {}
}

function redact(text: string, secret?: string): string {
  return secret ? text.replaceAll(secret, '[已隐藏]') : text
}

/** 只处理消息字段，防止短密钥碰巧是模型 ID、工具名或 JSON Schema 的一部分。 */
function removeSecret(payload: unknown, secret?: string): unknown {
  if (!secret || !payload || typeof payload !== 'object' || !('messages' in payload)) return
  return {
    ...payload,
    messages: JSON.parse(
      JSON.stringify(payload.messages, (field, value) =>
        typeof value === 'string' && field !== 'role' && field !== 'type' && field !== 'name'
          ? redact(value, secret)
          : value
      )
    )
  }
}

/** 延迟发出与密钥前缀相同的尾部，防止跨多个 SSE 片段的密钥穿过过滤。 */
function textStream(
  key: string | undefined,
  output?: (delta: string) => void
): (delta: string, final?: boolean) => void {
  let pending = ''
  return (delta, final) => {
    if (!output) return
    const text = redact(pending + delta, key)
    let end = text.length
    if (key && !final) {
      for (let n = Math.min(text.length, key.length - 1); n > 0; n--) {
        if (key.startsWith(text.slice(-n))) {
          end -= n
          break
        }
      }
    }
    pending = text.slice(end)
    if (end) output(text.slice(0, end))
  }
}

const providerId = 'messh-gateway'

function makeModel(config: PiConfig): Model<'openai-completions'> {
  if (!config.model.trim()) throw new PiError('CONFIG')
  const level = config.reasoning ?? 'default'
  return {
    id: config.model.trim(),
    name: config.model.trim(),
    api: 'openai-completions',
    provider: providerId,
    baseUrl: endpoint(config),
    input: ['text'],
    contextWindow: 128000,
    maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: level !== 'default',
    thinkingLevelMap: { off: 'none', xhigh: 'xhigh', max: 'max' },
    compat: {
      supportsUsageInStreaming: false,
      supportsFinishReason: true,
      supportsStore: false,
      supportsReasoningEffort: true
    }
  }
}

function transcript(options: PiRunOptions, model: Model<'openai-completions'>): Message[] {
  return (options.history ?? []).map(({ role, text }) => {
    const timestamp = Date.now()
    if (role === 'user') return { role, content: text, timestamp }
    return {
      role,
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp,
      content: [{ type: 'text', text }],
      stopReason: 'stop',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      }
    }
  })
}

export async function runPi(options: PiRunOptions): Promise<PiRunResult> {
  if (options.signal?.aborted) throw new PiError('ABORTED')
  // 本轮的地址、模型和鉴权一起快照。等待本机交互期间修改配置不应影响正在运行的请求。
  const config = { ...options.config }
  const { tools = [], maxTurns = 12, maxToolCalls = 30, timeoutMs = 60_000 } = options
  const model = makeModel(config)
  const [{ Agent }, { createModels, createProvider }, { openAICompletionsApi }] = await Promise.all(
    [
      import('@earendil-works/pi-agent-core'),
      import('@earendil-works/pi-ai/models'),
      import('@earendil-works/pi-ai/api/openai-completions.lazy')
    ]
  )
  if (options.signal?.aborted) throw new PiError('ABORTED')
  const models = createModels()
  // SDK 需要非空占位符。真实鉴权只在下方 fetch 注入，不读取 provider 环境变量。
  models.setProvider(
    createProvider({
      id: providerId,
      baseUrl: model.baseUrl,
      api: openAICompletionsApi(),
      models: [model],
      auth: {
        apiKey: { name: 'MeSSH', resolve: async () => ({ auth: { apiKey: 'messh-placeholder' } }) }
      }
    })
  )
  let turns = 0
  let toolCalls = 0
  let status = 0
  let deadline: AbortSignal | undefined
  let failure: PiError | undefined
  const seen = new Set<string>()
  const write = textStream(config.apiKey, options.onText)
  const agentTools: AgentTool[] = tools.map((tool) => ({
    name: tool.name,
    label: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    async execute(id, args, signal) {
      if (!signal || signal.aborted || failure) throw new PiError('ABORTED')
      const result = await tool.execute(args as Record<string, unknown>, signal, id).catch(() => {
        // 避免 Pi 把内部异常中的未脱敏内容作为工具结果发回模型。
        throw new PiError('TOOLS')
      })
      return {
        content: [{ type: 'text', text: redact(result, config.apiKey) }],
        details: undefined
      }
    }
  }))
  const agent = new Agent({
    initialState: {
      model,
      tools: agentTools,
      systemPrompt: options.systemPrompt,
      messages: transcript(options, model),
      thinkingLevel: config.reasoning && config.reasoning !== 'default' ? config.reasoning : 'off'
    },
    toolExecution: 'sequential',
    streamFn: async (current, context, opts) => {
      if (++turns > maxTurns) throw (failure = new PiError('LIMIT'))
      const signal = opts?.signal ?? new AbortController().signal
      await options.beforeTurn?.(signal)
      signal.throwIfAborted()
      deadline = AbortSignal.timeout(timeoutMs)
      status = 0
      return models.streamSimple(current, context, {
        ...opts,
        signal: AbortSignal.any([deadline, signal]),
        maxRetries: 0,
        cacheRetention: 'none',
        onPayload: (payload) => {
          const body = removeSecret(payload, config.apiKey) ?? payload
          if (
            !options.showTool ||
            !body ||
            typeof body !== 'object' ||
            !('tools' in body) ||
            !Array.isArray(body.tools)
          )
            return body
          return {
            ...body,
            tools: body.tools.filter((def) => options.showTool?.(def.function?.name))
          }
        },
        fetch: async (url, init) => {
          // 仅发送显式选择的请求头，避免兼容 SDK 引入全局组织、项目或密钥。
          if (String(url) !== model.baseUrl + '/chat/completions')
            throw (failure = new PiError('CONFIG'))
          const response = await fetch(url, {
            ...init,
            redirect: 'manual',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'text/event-stream',
              ...requestHeaders(config.apiKey)
            }
          })
          status = response.status
          return response
        }
      })
    },
    beforeToolCall: async ({ toolCall, args }) => {
      // Pi 会自动转换类型，需确保下游看到的是完整、未经转换的参数。
      const key = config.apiKey
      if (
        !isDeepStrictEqual(args, toolCall.arguments) ||
        (key && (toolCall.id.includes(key) || JSON.stringify(toolCall.arguments).includes(key)))
      ) {
        failure = new PiError('TOOLS')
        agent.abort()
        return { block: true, reason: failure.message }
      }
      return undefined
    }
  })
  const abort = (): void => agent.abort()
  const unsubscribe = agent.subscribe((event) => {
    if (options.signal?.aborted || failure) return
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      write(event.assistantMessageEvent.delta)
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      const msg = event.message
      if (deadline?.aborted) failure = new PiError('TIMEOUT')
      else if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
        failure = status === 200 ? new PiError('RESPONSE') : responseError(status, msg.errorMessage)
      } else if (msg.stopReason === 'length') failure = new PiError('RESPONSE')
      for (const call of msg.content) {
        if (call.type !== 'toolCall') continue
        if (++toolCalls > maxToolCalls) failure = new PiError('LIMIT')
        else if (
          !call.id ||
          seen.has(call.id) ||
          call.argumentsError ||
          !tools.some((t) => t.name === call.name)
        )
          failure = new PiError('TOOLS')
        seen.add(call.id)
      }
      if (failure) agent.abort()
      else write('', true)
    }
    if (event.type === 'tool_execution_end' && event.isError) {
      failure = new PiError('TOOLS')
      agent.abort()
    }
  })
  options.signal?.addEventListener('abort', abort, { once: true })
  try {
    // 显式传字符串 content，兼容仅支持纯文本消息的 Chat Completions 网关。
    await agent.prompt({ role: 'user', content: options.prompt, timestamp: Date.now() })
    if (options.signal?.aborted) throw new PiError('ABORTED')
    if (failure) throw failure
    const last = agent.state.messages.at(-1)
    if (last?.role !== 'assistant' || last.stopReason !== 'stop') throw new PiError('RESPONSE')
    const text = last.content.map((c) => (c.type === 'text' ? c.text : '')).join('')
    if (!text.trim()) throw new PiError('RESPONSE')
    return { text: redact(text, config.apiKey), turns, toolCalls }
  } finally {
    unsubscribe()
    options.signal?.removeEventListener('abort', abort)
  }
}

/** 只对模型本身做回环测试，绝不装载 MeSSH 业务工具。 */
export async function testPi(config: PiConfig, signal?: AbortSignal): Promise<PiTestResult> {
  const options = {
    config: { ...config },
    signal,
    systemPrompt: 'You are testing a chat API. Reply briefly.',
    timeoutMs: 30_000
  }
  await runPi({ ...options, prompt: 'Reply with OK.', maxTurns: 1 })
  const result: PiTestResult = {
    text: true,
    reasoning: options.config.reasoning && options.config.reasoning !== 'default' ? true : null,
    tools: false
  }
  let ping = false
  try {
    const run = await runPi({
      ...options,
      prompt: 'Call check_connection exactly once with action ping, then reply with OK.',
      maxTurns: 2,
      maxToolCalls: 1,
      tools: [
        {
          name: 'check_connection',
          description: 'Check the tool call and return pong.',
          parameters: {
            type: 'object',
            properties: { action: { type: 'string', enum: ['ping'] } },
            required: ['action'],
            additionalProperties: false
          },
          execute: async () => {
            ping = true
            return 'pong'
          }
        }
      ]
    })
    result.tools = ping && run.turns === 2
  } catch (err) {
    if (!(err instanceof PiError) || !['TOOLS', 'REQUEST', 'RESPONSE', 'LIMIT'].includes(err.code))
      throw err
  }
  if (!result.tools) result.warning = '对话可用，未验证完整工具调用，请选用支持工具调用的模型'
  return result
}

export async function listPiModels(config: PiConfig, signal?: AbortSignal): Promise<string[]> {
  const url = endpoint(config) + '/models'
  const deadline = AbortSignal.timeout(15_000)
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      headers: requestHeaders(config.apiKey),
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline
    })
    if (!response.ok) throw responseError(response.status)
    const body = (await response.json()) as { data?: Array<{ id: string }> }
    if (!Array.isArray(body?.data)) throw new PiError('RESPONSE')
    return [
      ...new Set(
        body.data
          .map((row) => row?.id)
          .filter(
            (id) =>
              typeof id === 'string' &&
              !!id.trim() &&
              !(config.apiKey && id.includes(config.apiKey))
          )
      )
    ]
  } catch (err) {
    if (signal?.aborted) throw new PiError('ABORTED')
    if (deadline.aborted) throw new PiError('TIMEOUT')
    if (err instanceof PiError) throw err
    throw new PiError('NETWORK')
  }
}
