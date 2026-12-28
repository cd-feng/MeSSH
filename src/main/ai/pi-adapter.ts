import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import type { AgentTool, ThinkingLevel } from '@earendil-works/pi-agent-core'
import type {
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  Message,
  Model,
  Tool
} from '@earendil-works/pi-ai'
import { DEFAULT_STREAM_RETRIES, isStreamRetryCount } from '../../shared/ai'
import { aiEndpoint, DEFAULT_PROTOCOL, type AiProtocol } from '../../shared/ai-protocol'
import {
  authHeaders,
  buildApiRequest,
  modelIds,
  modelListPath,
  protocolStreams
} from './pi-protocols'

/** 仅在主进程使用。apiKey 不进入界面状态、工具参数和模型上下文。 */
export interface PiConfig {
  baseUrl: string
  protocol?: AiProtocol
  model: string
  apiKey?: string
  reasoning?: 'default' | ThinkingLevel
  allowInsecureHttp?: boolean
  streamRetries?: number
}

export interface PiTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  present?: () => Pick<PiTool, 'parameters' | 'description'> | undefined
  execute: (args: Record<string, unknown>, signal: AbortSignal, callId: string) => Promise<string>
}

/** 只改变本轮模型看到的声明，执行器始终按完整动作表验证。保留 Pi 的原始对话和工具状态。 */
function modelContext(context: Context, tools: PiTool[]): Context {
  const views = new Map(tools.map((tool) => [tool.name, tool.present?.()]))
  const present = (tool: Tool): Tool => {
    const view = views.get(tool.name)
    return view ? { ...tool, ...view } : tool
  }
  return {
    ...context,
    tools: context.tools?.map(present),
    messages: context.messages.map((m) =>
      m.role === 'system' && m.toolsAdded ? { ...m, toolsAdded: m.toolsAdded.map(present) } : m
    )
  }
}

export type PiHistoryEntry =
  | { role: 'user' | 'assistant'; text: string }
  | { role: 'step'; tool: string; action: string; status: string; summary?: string }

/** Pi 在结束事件中给出该块的最终文本，可能修订或补齐已流出的片段。 */
type ThinkingUpdate = { index: number; delta: string } | { index: number; content: string }

export interface PiRunOptions {
  config: PiConfig
  systemPrompt: string
  prompt: string
  history?: PiHistoryEntry[]
  tools?: PiTool[]
  showTool?: (name: string) => boolean
  onText?: (delta: string) => void
  onThinking?: (update: ThinkingUpdate) => void
  onRetry?: (attempt: number, limit: number) => void
  beforeTurn?: (signal: AbortSignal) => Promise<void>
  signal?: AbortSignal
  maxTurns?: number
  maxToolCalls?: number
  /** 每次模型请求的静默超时，不包含等待用户或工具执行的时间。 */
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
  INTERRUPTED: '模型响应流中断，请检查网络或模型服务',
  REDIRECT: 'AI 接口重定向已阻止，请直接填写最终服务地址',
  REQUEST: '模型服务拒绝了请求，请检查模型 ID 和接口兼容性'
}

export class PiError extends Error {
  constructor(
    readonly code: keyof typeof messages,
    retries = 0
  ) {
    super(retries ? `已重试 ${retries} 次，${messages[code]}` : messages[code])
    this.name = code === 'ABORTED' ? 'AbortError' : 'PiError'
  }
}

export function normalizePiBaseUrl(value: string, protocol: AiProtocol = DEFAULT_PROTOCOL): string {
  const base = aiEndpoint(value, protocol)
  if (!base) throw new PiError('CONFIG')
  return base
}

function endpoint(config: PiConfig): string {
  const base = normalizePiBaseUrl(config.baseUrl, config.protocol)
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
    if (
      /reasoning[._ -]?(effort|summary)|thinking[._ -]?(level|budget)|output_config\.effort|prompt_mode|options\.reasoning/i.test(
        detail
      )
    )
      return new PiError('REASONING')
    if (/tool[_ -]?(choice|calls?)|\btools\b/i.test(detail)) return new PiError('TOOLS')
  }
  return new PiError(status ? 'REQUEST' : 'NETWORK')
}

function redact(text: string, secret?: string): string {
  return secret ? text.replaceAll(secret, '[已隐藏]') : text
}

/** Pi 与各 SDK 的消息、工具层级不同。保留平台对象（含 AbortSignal）和 schema 不变。 */
function preparePayload(
  payload: unknown,
  secret?: string,
  show?: PiRunOptions['showTool']
): unknown {
  const visible = (value: unknown): boolean => {
    if (!show || !value || typeof value !== 'object') return true
    const item = value as { name?: string; function?: { name?: string } }
    const name = item.function?.name ?? item.name
    return !name || show(name)
  }
  const visit = (value: unknown, field: string, content: boolean): unknown => {
    if (typeof value === 'string')
      return content && !['role', 'type', 'name', 'id', 'toolCallId', 'call_id'].includes(field)
        ? redact(value, secret)
        : value
    if (!value || typeof value !== 'object') return value
    if (Array.isArray(value)) {
      if (['tools', 'toolsAdded', 'functionDeclarations'].includes(field)) {
        return value.filter(visible).map((item) =>
          item && typeof item === 'object' && 'functionDeclarations' in item
            ? {
                ...item,
                functionDeclarations: visit(
                  item.functionDeclarations,
                  'functionDeclarations',
                  false
                )
              }
            : item
        )
      }
      return value.map((item) => visit(item, '', content))
    }
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      return value
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        visit(
          item,
          key,
          content ||
            [
              'messages',
              'input',
              'instructions',
              'system',
              'contents',
              'systemInstruction'
            ].includes(key)
        )
      ])
    )
  }
  return visit(payload, '', false)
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

async function makeModel(config: PiConfig): Promise<Model<AiProtocol>> {
  if (!config.model.trim()) throw new PiError('CONFIG')
  const level = config.reasoning ?? 'default'
  const api = config.protocol ?? DEFAULT_PROTOCOL
  const google = api === 'google-generative-ai' || api === 'google-vertex'
  const id = google ? config.model.trim().replace(/^models\//, '') : config.model.trim()
  if (google && !/^[a-zA-Z0-9_-][\w.-]{0,255}$/.test(id)) throw new PiError('CONFIG')
  const baseUrl = endpoint(config)
  const { getModelCapabilities, getModelLimits } = await import('./pi-capabilities')
  const known = getModelCapabilities(api, id)
  const limits = getModelLimits(api, id)
  if (known && !known.levels.includes(level)) throw new PiError('REASONING')
  return {
    id,
    name: id,
    api,
    provider: providerId,
    baseUrl,
    input: ['text'],
    contextWindow: limits?.contextWindow ?? 1_000_000,
    maxTokens: limits?.maxTokens ?? 32_768,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: level !== 'default',
    thinkingLevelMap: known
      ? known.thinkingLevelMap
      : api === 'mistral-conversations'
        ? undefined
        : google
          ? { xhigh: 'high', max: 'high' }
          : { off: 'none', xhigh: 'xhigh', max: 'max' },
    compat:
      api === 'openai-completions'
        ? {
            supportsUsageInStreaming: false,
            supportsFinishReason: true,
            supportsStore: false,
            supportsReasoningEffort: true
          }
        : known?.compat
  }
}

function transcript(options: PiRunOptions, model: Model<AiProtocol>): Message[] {
  return (options.history ?? []).flatMap<Message>((entry, index) => {
    const timestamp = Date.now()
    if (entry.role === 'user') return { role: 'user', content: entry.text, timestamp }
    const assistant = {
      role: 'assistant' as const,
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      }
    }
    // 保留上一次确实调用过工具的事实，不重放命令、标识、参数或原始输出。
    // 使用独立的线协议 ID，避免发送本机审计记录的 operationId。
    if (entry.role === 'step') {
      const id = 'mh' + String(index).padStart(7, '0')
      return [
        {
          ...assistant,
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', name: entry.tool, id, arguments: { action: entry.action } }]
        },
        {
          role: 'toolResult',
          toolCallId: id,
          toolName: entry.tool,
          timestamp,
          isError: entry.status !== 'ok',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                status: entry.status,
                ...(entry.summary ? { summary: entry.summary } : {})
              })
            }
          ]
        }
      ]
    }
    return { ...assistant, content: [{ type: 'text', text: entry.text }], stopReason: 'stop' }
  })
}

/** 区分连接中断和模型主动拒绝、参数错误、内容截断等不可重试的响应。 */
function streamFailure(status: number | undefined, detail = ''): PiError {
  if (status === undefined) return new PiError('CONFIG')
  if (status === 0 || [408, 500, 502, 503, 504].includes(status)) return new PiError('NETWORK')
  if (status < 200 || status >= 300) return responseError(status, detail)
  if (
    /stream ended (?:before|without)|network_error|network error|connection (?:error|closed|reset|lost)|socket hang up|other side closed|terminated|premature close|unexpected (?:eof|end of stream)|fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR_(?:SOCKET|BODY_TIMEOUT)/i.test(
      detail
    )
  )
    return new PiError('INTERRUPTED')
  return new PiError('RESPONSE')
}

type StartStream = (signal: AbortSignal, send: typeof fetch) => AssistantMessageEventStream

/** 每次尝试独占超时、流式脱敏和思考块状态，失败的工具参数永远不交给 Agent。 */
async function readAttempt(
  options: PiRunOptions,
  model: Model<AiProtocol>,
  signal: AbortSignal,
  start: StartStream
): Promise<Extract<AssistantMessageEvent, { type: 'done' }>> {
  const { apiKey } = options.config
  const write = textStream(apiKey, options.onText)
  const thinkingStreams = new Map<number, ReturnType<typeof textStream>>()
  const timeoutMs = options.timeoutMs ?? 120_000
  const idle = new AbortController()
  const timer = timeoutMs > 0 ? setTimeout(() => idle.abort(), timeoutMs) : undefined
  const combined = AbortSignal.any([signal, idle.signal])
  let status: number | undefined
  try {
    const stream = start(combined, async (url, init) => {
      // 只发送协议指定的请求头，避免 SDK 引入环境身份或把密钥转发到重定向目标。
      const request = new Request(url, init)
      const destination = buildApiRequest(
        new URL(request.url),
        model.api,
        model.baseUrl,
        model.id,
        apiKey,
        request.headers
      )
      if (!destination || request.method !== 'POST') throw new PiError('CONFIG')
      const body = await request.arrayBuffer()
      status = 0
      const response = await fetch(destination.url, {
        method: 'POST',
        body,
        signal: AbortSignal.any([request.signal, combined]),
        headers: destination.headers,
        redirect: 'manual'
      })
      status = response.status
      return response
    })
    for await (const part of stream) {
      if (signal.aborted) throw new PiError('ABORTED')
      if (idle.signal.aborted) throw new PiError('TIMEOUT')
      timer?.refresh()
      if (part.type === 'error') throw streamFailure(status, part.error.errorMessage)
      if (part.type === 'done') {
        if (part.reason === 'length') throw new PiError('RESPONSE')
        write('', true)
        return part
      }
      if (part.type === 'text_delta') {
        write(part.delta)
      } else if (
        options.onThinking &&
        (part.type === 'thinking_delta' || part.type === 'thinking_end')
      ) {
        const index = part.contentIndex
        const block = part.partial.content[index]
        const visible = block?.type === 'thinking' && !block.redacted
        if (part.type === 'thinking_end') {
          thinkingStreams.delete(index)
          const content = visible && typeof part.content === 'string' ? part.content : ''
          options.onThinking({ index, content: redact(content, apiKey) })
        } else if (visible && typeof part.delta === 'string' && part.delta) {
          let writer = thinkingStreams.get(index)
          if (!writer) {
            writer = textStream(apiKey, (delta) => options.onThinking?.({ index, delta }))
            thinkingStreams.set(index, writer)
          }
          writer(part.delta)
        }
      }
    }
    throw new PiError('INTERRUPTED')
  } finally {
    clearTimeout(timer)
  }
}

export async function runPi(options: PiRunOptions): Promise<PiRunResult> {
  if (options.signal?.aborted) throw new PiError('ABORTED')
  // 本轮的地址、模型和鉴权一起快照。等待本机交互期间修改配置不应影响正在运行的请求。
  const config = { ...options.config }
  const { tools = [], maxTurns = 100, maxToolCalls = 200 } = options
  const limit = config.streamRetries ?? DEFAULT_STREAM_RETRIES
  if (!isStreamRetryCount(limit)) throw new PiError('CONFIG')
  const model = await makeModel(config)
  const [{ Agent }, { createModels, createProvider }, { createAssistantMessageEventStream }, api] =
    await Promise.all([
      import('@earendil-works/pi-agent-core'),
      import('@earendil-works/pi-ai/models'),
      import('@earendil-works/pi-ai/utils/event-stream'),
      protocolStreams(model.api)
    ])
  if (options.signal?.aborted) throw new PiError('ABORTED')
  const models = createModels()
  // SDK 需要非空占位符。真实鉴权只在下方 fetch 注入，不读取 provider 环境变量。
  models.setProvider(
    createProvider({
      id: providerId,
      baseUrl: model.baseUrl,
      api,
      models: [model],
      auth: {
        apiKey: { name: 'MeSSH', resolve: async () => ({ auth: { apiKey: 'messh-placeholder' } }) }
      }
    })
  )
  let turns = 0
  let toolCalls = 0
  let failure: PiError | undefined
  const seen = new Set<string>()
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
      const snapshot = modelContext(context, tools)
      const start: StartStream = (requestSignal, send) =>
        models.streamSimple(current, snapshot, {
          ...opts,
          signal: requestSignal,
          maxRetries: 0,
          env: {
            AZURE_OPENAI_BASE_URL: model.baseUrl,
            AZURE_OPENAI_API_VERSION: 'v1',
            AZURE_OPENAI_DEPLOYMENT_NAME_MAP: ' '
          },
          cacheRetention: 'none',
          // 旧版 Claude 默认的 medium 与 high 都可能被 8192 上限截为 7168。
          thinkingBudgets: model.api === 'anthropic-messages' ? { medium: 4096 } : undefined,
          onPayload: (payload) => preparePayload(payload, config.apiKey, options.showTool),
          fetch: send
        })
      // 只重试当前模型轮次，保留前面已经执行的工具结果。界面实时接收增量，
      // Agent 只接收一次完整响应，避免部分工具调用进入执行队列。
      for (let attempt = 0; ; attempt++) {
        await options.beforeTurn?.(signal)
        signal.throwIfAborted()
        try {
          const done = await readAttempt({ ...options, config }, model, signal, start)
          const result = createAssistantMessageEventStream()
          result.push(done)
          return result
        } catch (error) {
          if (signal.aborted || options.signal?.aborted) throw new PiError('ABORTED')
          const issue = error instanceof PiError ? error : new PiError('RESPONSE')
          if (!['NETWORK', 'INTERRUPTED', 'TIMEOUT'].includes(issue.code) || attempt >= limit)
            throw (failure = new PiError(issue.code, attempt))
          options.onRetry?.(attempt + 1, limit)
          await delay(Math.min(1000 * 2 ** attempt, 8000), undefined, { signal })
        }
      }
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
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      const msg = event.message
      if (msg.stopReason === 'error' || msg.stopReason === 'aborted' || msg.stopReason === 'length')
        failure = new PiError('RESPONSE')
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
      systemPrompt:
        'Use the provided tool for the connectivity test. When asked for a tool call, do not respond with text until the tool returns.',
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
  const protocol = config.protocol ?? DEFAULT_PROTOCOL
  const suffix = modelListPath(protocol)
  if (!suffix) return []
  const url = endpoint(config) + suffix
  const deadline = AbortSignal.timeout(15_000)
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      headers: authHeaders(protocol, config.apiKey),
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline
    })
    if (!response.ok) throw responseError(response.status)
    const ids = modelIds(protocol, await response.json())
    if (!ids) throw new PiError('RESPONSE')
    return [...new Set(ids.filter((id) => !config.apiKey || !id.includes(config.apiKey)))]
  } catch (err) {
    if (signal?.aborted) throw new PiError('ABORTED')
    if (deadline.aborted) throw new PiError('TIMEOUT')
    if (err instanceof PiError) throw err
    throw new PiError('NETWORK')
  }
}
