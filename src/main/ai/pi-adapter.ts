import { setTimeout as delay } from 'node:timers/promises'
import type { AgentTool, ThinkingLevel } from '@earendil-works/pi-agent-core'
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Message,
  Model
} from '@earendil-works/pi-ai'
import {
  AUTO_COMPACT_RATIO,
  DEFAULT_MAX_CONTEXT_TOKENS,
  DEFAULT_STREAM_RETRIES,
  isMaxContextTokens,
  isStreamRetryCount,
  type AiImageInput
} from '../../shared/ai'
import { aiEndpoint, DEFAULT_PROTOCOL, type AiProtocol } from '../../shared/ai-protocol'
import {
  estimatePiMessagesTokens,
  estimateTokens,
  extractContextFromPiMessages,
  fitPiMessages,
  sanitizeContextMessages,
  type AiContextMessage
} from './context-manager'
import {
  authHeaders,
  buildApiRequest,
  modelIds,
  modelListPath,
  protocolStreams
} from './pi-protocols'

/** 仅在主进程使用。apiKey 不进入界面状态、工具参数和模型上下文。 */
interface PiConfig {
  baseUrl: string
  protocol?: AiProtocol
  model: string
  apiKey?: string
  reasoning?: 'default' | ThinkingLevel
  allowInsecureHttp?: boolean
  streamRetries?: number
  maxContextTokens?: number
}

export interface PiTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute: (args: Record<string, unknown>, signal: AbortSignal, callId: string) => Promise<string>
}

type PiHistoryEntry = AiContextMessage

/** Pi 在结束事件中可能给出最终文本；若为空则仅结束当前块，不覆盖已流出的内容。 */
type ThinkingUpdate =
  | { index: number; delta: string }
  | { index: number; content?: string; done: true }

interface PiRunOptions {
  config: PiConfig
  systemPrompt: string
  prompt: string
  images?: AiImageInput[]
  history?: PiHistoryEntry[]
  tools?: PiTool[]
  onText?: (delta: string) => void
  onThinking?: (update: ThinkingUpdate) => void
  onContextUpdate?: (messages: AiContextMessage[]) => void
  onUsage?: (usage: { inputTokens: number; contextWindow: number }) => void
  onCompactNeeded?: (
    messages: AiContextMessage[],
    reason: 'threshold' | 'overflow',
    contextWindow: number
  ) => Promise<AiContextMessage[] | undefined>
  onRetry?: (attempt: number, limit: number) => void
  beforeTurn?: (signal: AbortSignal) => Promise<void>
  signal?: AbortSignal
  maxTurns?: number
  maxToolCalls?: number
  /** 每次模型请求的静默超时，不包含等待用户或工具执行的时间。 */
  timeoutMs?: number
}

interface PiRunResult {
  text: string
  turns: number
  toolCalls: number
  contextMessages?: AiContextMessage[]
}

interface PiTestResult {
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
  VISION: '当前模型不支持图片，请切换到支持图片输入的模型',
  IMAGE_REQUEST: '模型服务拒绝了含图片的请求，请检查模型是否支持图片，或减少图片数量和大小',
  CONTEXT_LIMIT: '当前对话上下文超出模型实际窗口上限，请调低设置中的最大上下文或新建对话',
  TOOLS: '工具调用无效或不受支持，已停止执行',
  LIMIT: '本次任务达到调用上限，已停止执行',
  LENGTH: '模型输出达到长度上限被截断，请缩小单次任务范围或分步执行',
  EMPTY_RESPONSE: '模型未返回有效正文（仅输出了思考过程或空内容），请重试',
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
  if (status === 400 || status === 413 || status === 422) {
    if (
      /context[_ -]?length|maximum context|context[_ -]?window|prompt is too long|too many tokens|exceeds? (?:the )?(?:maximum|max) (?:number of )?tokens|token limit/i.test(
        detail
      )
    )
      return new PiError('CONTEXT_LIMIT')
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
function preparePayload(payload: unknown, secret?: string, images?: AiImageInput[]): unknown {
  if (!secret) return payload
  const visit = (value: unknown, field: string, content: boolean): unknown => {
    if (typeof value === 'string') {
      if (!content || ['role', 'type', 'name', 'id', 'toolCallId', 'call_id'].includes(field))
        return value
      // 兼容网关可能使用很短的密钥。只跳过与本次图片完全匹配的二进制字段，避免破坏 Base64。
      if (
        images &&
        ['data', 'url', 'image_url', 'imageUrl', 'mimeType', 'media_type'].includes(field) &&
        images.some(
          ({ data, mimeType }) =>
            value === data || value === mimeType || value === `data:${mimeType};base64,${data}`
        )
      )
        return value
      return redact(value, secret)
    }
    if (!value || typeof value !== 'object') return value
    if (Array.isArray(value)) {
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

const INLINE_THINK_OPEN_RE = /<(thinking|think)>/i
const INLINE_THINK_BLOCK_RE = /<(thinking|think)>[\s\S]*?(?:<\/\1>|$)/gi

/** 去除兼容网关混入正文的纯文本 <thinking>/<think> 块，避免污染最终回复与上下文。 */
function stripInlineThinking(text: string): string {
  return text.replace(INLINE_THINK_BLOCK_RE, '')
}

function trailingTagPrefixLength(text: string, candidates: readonly string[]): number {
  const lower = text.toLowerCase()
  const maxLen = Math.min(text.length, Math.max(...candidates.map((tag) => tag.length)) - 1)
  for (let len = maxLen; len > 0; len--) {
    const suffix = lower.slice(-len)
    if (candidates.some((tag) => tag.startsWith(suffix))) return len
  }
  return 0
}

/**
 * 流式分流混在普通 text_delta 中的 <thinking>/<think> 标签：
 * 标签内文本交给 onThinking 折叠展示，标签外正文交给 onText。
 */
function createInlineThinkingSplitter(
  onText: (delta: string) => void,
  onThinking?: (update: ThinkingUpdate) => void
): (delta: string, final?: boolean) => void {
  let mode: 'text' | 'thinking' = 'text'
  let closingTag = '</thinking>'
  let buf = ''
  let emittedText = false
  let nextIndex = 10_000
  let currentIndex = 10_000
  let justClosedThinking = false

  const emitText = (chunk: string): void => {
    let text = chunk
    if (justClosedThinking && !emittedText) {
      text = text.replace(/^[\r\n]+/, '')
      if (text) justClosedThinking = false
    }
    if (!text) return
    emittedText = true
    onText(text)
  }

  return (delta: string, final = false) => {
    if (delta) buf += delta
    while (buf) {
      if (mode === 'text') {
        const match = INLINE_THINK_OPEN_RE.exec(buf)
        if (match) {
          if (match.index > 0) emitText(buf.slice(0, match.index))
          closingTag = `</${match[1].toLowerCase()}>`
          currentIndex = nextIndex++
          mode = 'thinking'
          buf = buf.slice(match.index + match[0].length)
          continue
        }
        if (final) {
          emitText(buf)
          buf = ''
          break
        }
        const hold = trailingTagPrefixLength(buf, ['<thinking>', '<think>'])
        const safeEnd = buf.length - hold
        if (safeEnd > 0) {
          emitText(buf.slice(0, safeEnd))
          buf = buf.slice(safeEnd)
        }
        break
      }

      const lower = buf.toLowerCase()
      const closeIdx = lower.indexOf(closingTag)
      if (closeIdx !== -1) {
        if (closeIdx > 0) onThinking?.({ index: currentIndex, delta: buf.slice(0, closeIdx) })
        onThinking?.({ index: currentIndex, done: true })
        mode = 'text'
        justClosedThinking = true
        buf = buf.slice(closeIdx + closingTag.length)
        continue
      }
      if (final) {
        if (buf) onThinking?.({ index: currentIndex, delta: buf })
        onThinking?.({ index: currentIndex, done: true })
        buf = ''
        mode = 'text'
        break
      }
      const hold = trailingTagPrefixLength(buf, [closingTag])
      const safeEnd = buf.length - hold
      if (safeEnd > 0) {
        onThinking?.({ index: currentIndex, delta: buf.slice(0, safeEnd) })
        buf = buf.slice(safeEnd)
      }
      break
    }
  }
}

const providerId = 'messh-gateway'

async function makeModel(config: PiConfig, withImages: boolean): Promise<Model<AiProtocol>> {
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
  if (withImages && known?.supportsImages === false) throw new PiError('VISION')
  if (known && !known.levels.includes(level)) throw new PiError('REASONING')
  const configured = isMaxContextTokens(config.maxContextTokens)
    ? config.maxContextTokens
    : DEFAULT_MAX_CONTEXT_TOKENS
  // 方案 A：若内置模型目录已登记真实窗口，自动取「设置上限」与「模型窗口」的较小值，避免设成 1M 时静默撞窗。
  const contextWindow = limits?.contextWindow
    ? Math.min(configured, limits.contextWindow)
    : configured
  return {
    id,
    name: id,
    api,
    provider: providerId,
    baseUrl,
    // 未登记的兼容模型按本次输入声明能力，否则 Pi 会把图片替换为占位文字。
    input: withImages ? ['text', 'image'] : ['text'],
    contextWindow,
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
  const sanitized = sanitizeContextMessages(options.history ?? [], options.config.apiKey)
  return sanitized.flatMap<Message>((entry) => {
    const timestamp = entry.timestamp || Date.now()
    if (entry.role === 'user') return { role: 'user', content: entry.text, timestamp }
    if (entry.role === 'toolResult') {
      return {
        role: 'toolResult',
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        timestamp,
        isError: entry.isError,
        content: [{ type: 'text', text: entry.text }]
      }
    }
    const content: AssistantMessage['content'] = []
    if (entry.text) content.push({ type: 'text', text: entry.text })
    if (entry.toolCalls?.length) {
      for (const call of entry.toolCalls) {
        content.push({
          type: 'toolCall',
          id: call.id,
          name: call.name,
          arguments: call.arguments
        })
      }
    }
    if (!content.length) return []
    return {
      role: 'assistant',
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
      },
      stopReason: entry.toolCalls?.length ? 'toolUse' : 'stop',
      content
    }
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
  const rawWrite = textStream(apiKey, options.onText)
  const thinkingStreams = new Map<number, ReturnType<typeof textStream>>()
  const emitInlineThinking = options.onThinking
    ? (update: ThinkingUpdate): void => {
        if ('done' in update) {
          const writer = thinkingStreams.get(update.index)
          thinkingStreams.delete(update.index)
          writer?.('', true)
          options.onThinking?.(update)
          return
        }
        let writer = thinkingStreams.get(update.index)
        if (!writer) {
          writer = textStream(apiKey, (delta) =>
            options.onThinking?.({ index: update.index, delta })
          )
          thinkingStreams.set(update.index, writer)
        }
        writer(update.delta)
      }
    : undefined
  const splitText = createInlineThinkingSplitter((delta) => rawWrite(delta), emitInlineThinking)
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
      if (part.type === 'error') {
        const issue = streamFailure(status, part.error.errorMessage)
        if (
          options.images?.length &&
          issue.code === 'REQUEST' &&
          [400, 413, 415, 422].includes(status ?? 0)
        )
          throw new PiError('IMAGE_REQUEST')
        throw issue
      }
      if (part.type === 'done') {
        if (part.reason === 'length') throw new PiError('LENGTH')
        splitText('', true)
        rawWrite('', true)
        // 从最终消息的 text 块中剔除混入的 <thinking>/<think> 标签，保留工具调用与其他块。
        for (const block of part.message.content) {
          if (block.type === 'text') {
            block.text = stripInlineThinking(block.text).trimStart()
          }
        }
        const hasToolCalls = part.message.content.some((block) => block.type === 'toolCall')
        const visibleText = part.message.content
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('')
        if (part.reason === 'stop' && !hasToolCalls && !visibleText.trim()) {
          throw new PiError('EMPTY_RESPONSE')
        }
        return part
      }
      if (part.type === 'text_delta') {
        splitText(part.delta)
      } else if (
        options.onThinking &&
        (part.type === 'thinking_delta' || part.type === 'thinking_end')
      ) {
        const index = part.contentIndex
        const block = part.partial.content[index]
        const visible = block?.type === 'thinking' && !block.redacted
        if (part.type === 'thinking_end') {
          const writer = thinkingStreams.get(index)
          thinkingStreams.delete(index)
          const content = visible && typeof part.content === 'string' ? part.content : ''
          if (content.trim()) {
            options.onThinking({ index, content: redact(content, apiKey), done: true })
          } else {
            // 部分兼容网关在 thinking_end 返回空 content；刷出缓冲后保留已流出的思考文本。
            writer?.('', true)
            options.onThinking({ index, done: true })
          }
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

/** 清理模型偶发传入的 null / undefined 或非必填空字符串，避免触发无意义的 Schema 拒收。 */
function cleanRawToolArgs(
  raw: unknown,
  parameters: Record<string, unknown>
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  const required = new Set(
    Array.isArray(parameters.required)
      ? parameters.required.filter((item): item is string => typeof item === 'string')
      : []
  )
  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined || value === null) continue
    if (value === '' && !required.has(key)) continue
    cleaned[key] = value
  }
  return cleaned
}

export async function runPi(options: PiRunOptions): Promise<PiRunResult> {
  if (options.signal?.aborted) throw new PiError('ABORTED')
  // 本轮的地址、模型和鉴权一起快照。等待本机交互期间修改配置不应影响正在运行的请求。
  const config = { ...options.config }
  const { tools = [], maxTurns = 100, maxToolCalls = 200 } = options
  const limit = config.streamRetries ?? DEFAULT_STREAM_RETRIES
  if (!isStreamRetryCount(limit)) throw new PiError('CONFIG')
  const model = await makeModel(config, !!options.images?.length)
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
  let consecutiveToolErrors = 0
  let callIdSeq = 0
  let failure: PiError | undefined
  let compactedInRun = false
  const seenIds = new Set<string>()
  const toolNames = tools.map((t) => t.name)
  const toolSchemaTokens = tools.length
    ? estimateTokens(
        JSON.stringify(
          tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters
          }))
        )
      )
    : 0
  const toPiMessages = (entries: AiContextMessage[]): Message[] =>
    transcript({ ...options, history: entries }, model)
  const agentTools: AgentTool[] = tools.map((tool) => ({
    name: tool.name,
    label: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    prepareArguments: (raw) => cleanRawToolArgs(raw, tool.parameters),
    async execute(id, args, signal) {
      if (!signal || signal.aborted || options.signal?.aborted || failure) {
        throw new PiError('ABORTED')
      }
      try {
        const result = await tool.execute(args as Record<string, unknown>, signal, id)
        return {
          content: [{ type: 'text', text: redact(result, config.apiKey) }],
          details: undefined
        }
      } catch (err) {
        if (signal.aborted || options.signal?.aborted) throw new PiError('ABORTED')
        // 将可恢复的工具异常脱敏为结构化失败结果交回模型重试，避免直接中止整轮对话。
        const detail =
          err instanceof Error && err.message ? redact(err.message, config.apiKey) : '工具执行异常'
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                status: 'failed',
                errorCode: 'TOOL_EXECUTION_ERROR',
                summary: detail
              })
            }
          ],
          details: undefined
        }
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
    missingToolError: (toolCall) =>
      `未找到名为 "${toolCall.name}" 的工具。当前可用工具仅包括：${toolNames.join(', ') || '无'}。请使用正确的工具名并传 action 参数重试（例如终端操作请调 tool="terminal"）。`,
    transformContext: async (messages) => {
      const typed = messages as Message[]
      const estimatedTotal = estimatePiMessagesTokens(typed) + toolSchemaTokens
      if (
        !compactedInRun &&
        options.onCompactNeeded &&
        model.contextWindow > 0 &&
        estimatedTotal / model.contextWindow >= AUTO_COMPACT_RATIO
      ) {
        const snapshot = extractContextFromPiMessages(typed, config.apiKey)
        if (snapshot.length >= 2) {
          compactedInRun = true
          const compacted = await options.onCompactNeeded(
            snapshot,
            'threshold',
            model.contextWindow
          )
          if (compacted?.length) {
            const systems = typed.filter((m) => m.role === 'system')
            const rebuilt = [...systems, ...toPiMessages(compacted)]
            agent.state.messages = rebuilt
            return fitPiMessages(rebuilt, model.contextWindow)
          }
        }
      }
      const outputReserve = Math.min(
        model.maxTokens,
        Math.max(2048, Math.floor(model.contextWindow * 0.2))
      )
      const budget = Math.max(2048, model.contextWindow - outputReserve)
      return fitPiMessages(typed, budget)
    },
    streamFn: async (current, context, opts) => {
      if (++turns > maxTurns) throw (failure = new PiError('LIMIT'))
      const signal = opts?.signal ?? new AbortController().signal
      let activeContext = context
      const start: StartStream = (requestSignal, send) =>
        models.streamSimple(current, activeContext, {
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
          onPayload: (payload) => preparePayload(payload, config.apiKey, options.images),
          fetch: send
        })
      // 只重试当前模型轮次，保留前面已经执行的工具结果。界面实时接收增量，
      // Agent 只接收一次完整响应，避免部分工具调用进入执行队列。
      for (let attempt = 0; ; attempt++) {
        await options.beforeTurn?.(signal)
        signal.throwIfAborted()
        try {
          const done = await readAttempt({ ...options, config }, model, signal, start)
          const usage = done.message.usage
          const inputTokens =
            (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0)
          if (inputTokens > 0) {
            options.onUsage?.({ inputTokens, contextWindow: model.contextWindow })
          }
          // 部分兼容网关跨轮复用 call_0 / call_1 等重复 ID 或省略 ID，在此统一归一化为本次运行唯一 ID。
          for (const block of done.message.content) {
            if (block.type !== 'toolCall') continue
            if (!block.id || seenIds.has(block.id)) {
              let nextId: string
              do {
                nextId = `tc_${++callIdSeq}`
              } while (seenIds.has(nextId))
              block.id = nextId
            }
            seenIds.add(block.id)
          }
          const result = createAssistantMessageEventStream()
          result.push(done)
          return result
        } catch (error) {
          if (signal.aborted || options.signal?.aborted) throw new PiError('ABORTED')
          const issue = error instanceof PiError ? error : new PiError('RESPONSE')
          // 若仍撞到模型真实窗口上限，自动触发一次应急压缩并立即重试本轮。
          if (issue.code === 'CONTEXT_LIMIT' && !compactedInRun && options.onCompactNeeded) {
            const snapshot = extractContextFromPiMessages(
              agent.state.messages as Message[],
              config.apiKey
            )
            if (snapshot.length >= 2) {
              compactedInRun = true
              const compacted = await options.onCompactNeeded(
                snapshot,
                'overflow',
                model.contextWindow
              )
              if (compacted?.length) {
                const systems = activeContext.messages.filter((m) => m.role === 'system')
                const rebuilt = [...systems, ...toPiMessages(compacted)]
                agent.state.messages = rebuilt
                activeContext = { ...activeContext, messages: rebuilt }
                continue
              }
            }
          }
          if (
            !['NETWORK', 'INTERRUPTED', 'TIMEOUT', 'RATE_LIMIT', 'EMPTY_RESPONSE'].includes(
              issue.code
            ) ||
            attempt >= limit
          )
            throw (failure = new PiError(issue.code, attempt))
          options.onRetry?.(attempt + 1, limit)
          await delay(Math.min(1000 * 2 ** attempt, 8000), undefined, { signal })
        }
      }
    },
    beforeToolCall: async ({ toolCall }) => {
      // 严守凭据边界：若模型企图把本机 API Key 放入工具调用 ID 或参数中，直接阻断并终止。
      const key = config.apiKey
      if (key && (toolCall.id.includes(key) || JSON.stringify(toolCall.arguments).includes(key))) {
        failure = new PiError('TOOLS')
        agent.abort()
        return { block: true, reason: failure.message, terminate: true }
      }
      return undefined
    },
    afterToolCall: async ({ result, isError }) => {
      if (!isError || !config.apiKey) return undefined
      return {
        content: result.content.map((part) =>
          part.type === 'text' ? { ...part, text: redact(part.text, config.apiKey) } : part
        )
      }
    }
  })
  const emitContext = (): AiContextMessage[] => {
    const snapshot = extractContextFromPiMessages(agent.state.messages as Message[], config.apiKey)
    options.onContextUpdate?.(snapshot)
    return snapshot
  }
  const abort = (): void => agent.abort()
  const unsubscribe = agent.subscribe((event) => {
    if (options.signal?.aborted || failure) return
    if (event.type === 'turn_end') {
      emitContext()
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      const msg = event.message
      if (msg.stopReason === 'length') failure = new PiError('LENGTH')
      else if (msg.stopReason === 'error' || msg.stopReason === 'aborted')
        failure = new PiError('RESPONSE')
      for (const call of msg.content) {
        if (call.type !== 'toolCall') continue
        if (++toolCalls > maxToolCalls) failure = new PiError('LIMIT')
      }
      if (failure) agent.abort()
    }
    if (event.type === 'tool_execution_end') {
      if (event.isError) {
        // 允许模型根据校验或工具名错误信息自动重试修正；仅当连续无效调用超过重试上限时终止。
        if (++consecutiveToolErrors > limit) {
          failure = new PiError('TOOLS', limit)
          agent.abort()
        }
      } else {
        consecutiveToolErrors = 0
      }
    }
  })
  options.signal?.addEventListener('abort', abort, { once: true })
  try {
    if (options.images?.length) {
      await agent.prompt(
        options.prompt,
        options.images.map(({ mimeType, data }) => ({ type: 'image', mimeType, data }))
      )
    } else {
      // 显式传字符串 content，兼容仅支持纯文本消息的 Chat Completions 网关。
      await agent.prompt({ role: 'user', content: options.prompt, timestamp: Date.now() })
    }
    if (options.signal?.aborted) throw new PiError('ABORTED')
    if (failure) throw failure
    const last = agent.state.messages.at(-1)
    if (last?.role !== 'assistant') throw new PiError('RESPONSE')
    if (last.stopReason === 'length') throw new PiError('LENGTH')
    if (last.stopReason !== 'stop') throw new PiError('RESPONSE')
    const text = stripInlineThinking(
      last.content.map((c) => (c.type === 'text' ? c.text : '')).join('')
    ).trim()
    if (!text) throw new PiError('EMPTY_RESPONSE')
    const contextMessages = emitContext()
    return { text: redact(text, config.apiKey), turns, toolCalls, contextMessages }
  } finally {
    emitContext()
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
    if (
      !(err instanceof PiError) ||
      !['TOOLS', 'REQUEST', 'RESPONSE', 'LENGTH', 'EMPTY_RESPONSE', 'LIMIT'].includes(err.code)
    )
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
