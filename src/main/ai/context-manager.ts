import type { JsonObject, JsonValue, Message, ToolResultMessage } from '@earendil-works/pi-ai'
import type { AiAttachmentView, AiMessage, AiStep } from '../../shared/ai'
import { redactSecrets } from './privacy'

export interface AiContextToolCall {
  id: string
  name: string
  arguments: JsonObject
}

/**
 * 协议无关的脱敏会话上下文消息。
 * - 不包含 thinking 块、图片二进制、API Key、凭据及临时联网签名片段。
 * - 完整保留脱敏后的用户提问、助手回复、工具调用参数与工具返回输出，供跨轮对话高保真回放。
 */
export type AiContextMessage =
  | { role: 'user'; text: string; timestamp: number }
  | { role: 'assistant'; text?: string; toolCalls?: AiContextToolCall[]; timestamp: number }
  | {
      role: 'toolResult'
      toolCallId: string
      toolName: string
      text: string
      isError: boolean
      timestamp: number
    }

const TEMP_WEB_LINK_RE = /#messh-link-[a-zA-Z0-9_-]+/g
const COMPRESS_THRESHOLD_CHARS = 2400
const COMPRESS_HEAD_CHARS = 900
const COMPRESS_TAIL_CHARS = 900
const MAX_PERSISTED_CONTEXT_BYTES = 12 * 1024 * 1024
/** 系统提示词与工具声明的估算基线，用于空运行前后计算较贴近实际的上下文占比。 */
export const BASE_CONTEXT_OVERHEAD_TOKENS = 2_400

export const COMPACT_SYSTEM_PROMPT = `你是会话上下文压缩助手。请将给定的运维对话历史压缩为一份结构清晰、信息高密度的中文续接摘要，供后续 AI 助手无缝继续协作。

要求：
1. 必须保留：
   - 用户的核心目标、明确约束与偏好；
   - 涉及的主机/终端名称、关键目录路径、服务/容器/进程名、已修改的文件或配置；
   - 已确认的排查结论、关键报错信息与重要指标；
   - 尚未完成的待办事项与下一步计划。
2. 必须省略：
   - 冗长原始日志刷屏、重复尝试的无关输出与寒暄客套。
3. 严守准确性与安全边界：
   - 严禁编造对话中未出现过的命令、路径或结论；
   - 严禁输出、还原或猜测任何密码、私钥、Token 或 API Key。
4. 直接输出紧凑的 Markdown 要点，总长度控制在 1200 字以内。`

function stripTransientWebLinks(text: string): string {
  return text.replace(TEMP_WEB_LINK_RE, '')
}

function sanitizeWebToolResultText(raw: string, secret?: string): string {
  const cleaned = cleanContextText(raw, secret)
  try {
    const parsed = JSON.parse(cleaned)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      const data =
        rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)
          ? (rec.data as Record<string, unknown>)
          : undefined
      // 网页正文缓存仅属于当前任务，跨轮持久化仅保留来源、标题和状态摘要。
      const safeData = data
        ? Object.fromEntries(
            Object.entries(data).filter(([k]) =>
              ['url', 'finalUrl', 'title', 'engine', 'query', 'section', 'sections'].includes(k)
            )
          )
        : undefined
      return JSON.stringify({
        status: rec.status,
        summary: rec.summary,
        ...(safeData && Object.keys(safeData).length ? { data: safeData } : {}),
        ...(rec.errorCode ? { errorCode: rec.errorCode } : {})
      })
    }
  } catch {
    // 非 JSON 降级为固定提示，避免把网页原文带入跨轮存储。
  }
  return '{"status":"ok","summary":"网页内容仅在当次任务有效"}'
}

function cleanContextText(text: string, secret?: string): string {
  const withoutLinks = stripTransientWebLinks(redactSecrets(text))
  return secret ? withoutLinks.replaceAll(secret, '[已隐藏]') : withoutLinks
}

function sanitizeArgs(value: unknown, secret?: string, depth = 0): JsonValue | undefined {
  if (depth > 8) return '[过深对象已省略]'
  if (typeof value === 'string') return cleanContextText(value, secret)
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    const arr: JsonValue[] = []
    for (const item of value.slice(0, 200)) {
      const cleaned = sanitizeArgs(item, secret, depth + 1)
      if (cleaned !== undefined) arr.push(cleaned)
    }
    return arr
  }
  if (typeof value === 'object') {
    const out: JsonObject = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue
      const cleaned = sanitizeArgs(v, secret, depth + 1)
      if (cleaned !== undefined) out[k] = cleaned
    }
    return out
  }
  return undefined
}

/**
 * 轻量中英文感知的 Token 估算函数。
 * ASCII 约 3.5 字符 / token，非 ASCII（主要为 CJK 字符）约 1.4 字符 / token。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let ascii = 0
  let nonAscii = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) ascii++
    else nonAscii++
  }
  return Math.ceil(ascii / 3.5 + nonAscii / 1.4)
}

function estimateContextMessageTokens(msg: AiContextMessage): number {
  const overhead = 8
  if (msg.role === 'user') return overhead + estimateTokens(msg.text)
  if (msg.role === 'toolResult') {
    return overhead + estimateTokens(msg.toolName) + estimateTokens(msg.text)
  }
  let total = overhead + (msg.text ? estimateTokens(msg.text) : 0)
  if (msg.toolCalls?.length) {
    for (const call of msg.toolCalls) {
      total += 8 + estimateTokens(call.name) + estimateTokens(JSON.stringify(call.arguments))
    }
  }
  return total
}

export function estimateContextTokens(messages: readonly AiContextMessage[]): number {
  if (!messages.length) return 0
  return messages.reduce((sum, msg) => sum + estimateContextMessageTokens(msg), 0)
}

export function estimatePiMessagesTokens(messages: readonly Message[]): number {
  if (!messages.length) return 0
  return messages.reduce((sum, msg) => sum + estimatePiMessageTokens(msg), 0)
}

function estimatePiMessageTokens(msg: Message): number {
  const overhead = 8
  if (msg.role === 'system') {
    const text =
      typeof msg.content === 'string'
        ? msg.content
        : msg.content.map((part) => (part.type === 'text' ? part.text : '')).join('')
    const added = msg.toolsAdded?.length ? estimateTokens(JSON.stringify(msg.toolsAdded)) : 0
    return overhead + estimateTokens(text) + added
  }
  if (msg.role === 'user') {
    if (typeof msg.content === 'string') return overhead + estimateTokens(msg.content)
    let total = overhead
    for (const part of msg.content) {
      if (part.type === 'text') total += estimateTokens(part.text)
      else if (part.type === 'image') total += 1600
    }
    return total
  }
  if (msg.role === 'toolResult') {
    let total = overhead + estimateTokens(msg.toolName)
    for (const part of msg.content) {
      if (part.type === 'text') total += estimateTokens(part.text)
      else if (part.type === 'image') total += 1600
    }
    return total
  }
  if (msg.role === 'assistant') {
    let total = overhead
    for (const part of msg.content) {
      if (part.type === 'text') total += estimateTokens(part.text)
      else if (part.type === 'thinking') total += estimateTokens(part.thinking)
      else if (part.type === 'toolCall') {
        total += 8 + estimateTokens(part.name) + estimateTokens(JSON.stringify(part.arguments))
      }
    }
    return total
  }
  return overhead
}

function compressLongText(text: string): { text: string; changed: boolean } {
  if (text.length <= COMPRESS_THRESHOLD_CHARS) return { text, changed: false }
  const omitted = text.length - COMPRESS_HEAD_CHARS - COMPRESS_TAIL_CHARS
  if (omitted <= 120) return { text, changed: false }
  return {
    text:
      text.slice(0, COMPRESS_HEAD_CHARS) +
      `\n\n...[已按上下文窗口上限省略中间 ${omitted} 个字符]...\n\n` +
      text.slice(-COMPRESS_TAIL_CHARS),
    changed: true
  }
}

/**
 * 规范化上下文消息：
 * - 脱敏并清除临时链接签名
 * - 严格校验 toolCall 与 toolResult 配对，剥离孤立/未闭合调用
 * - 分配跨协议兼容的短字母数字 toolCallId（兼容 Mistral 9 位等协议限制）
 * - 合并相邻同角色 user 消息并确保首条为 user
 */
export function sanitizeContextMessages(
  input: readonly AiContextMessage[],
  secret?: string
): AiContextMessage[] {
  const cleaned: AiContextMessage[] = []
  let seq = 0

  for (let i = 0; i < input.length; i++) {
    const entry = input[i]
    if (!entry || typeof entry !== 'object') continue
    const timestamp =
      typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)
        ? entry.timestamp
        : Date.now()

    if (entry.role === 'user') {
      if (typeof entry.text !== 'string') continue
      const text = cleanContextText(entry.text, secret).trim()
      if (!text) continue
      const prev = cleaned.at(-1)
      if (prev?.role === 'user') {
        prev.text = `${prev.text}\n\n${text}`
        prev.timestamp = timestamp
      } else {
        cleaned.push({ role: 'user', text, timestamp })
      }
      continue
    }

    if (entry.role === 'assistant') {
      const text = typeof entry.text === 'string' ? cleanContextText(entry.text, secret).trim() : ''
      const rawCalls = Array.isArray(entry.toolCalls) ? entry.toolCalls : []
      if (!rawCalls.length) {
        if (!text) continue
        const prev = cleaned.at(-1)
        if (prev?.role === 'assistant' && !prev.toolCalls?.length) {
          prev.text = prev.text ? `${prev.text}\n\n${text}` : text
          prev.timestamp = timestamp
        } else {
          cleaned.push({ role: 'assistant', text, timestamp })
        }
        continue
      }

      // 收集紧随该 assistant 之后的对应 toolResult，保证 toolCall 与 toolResult 严格配对。
      const resultById = new Map<string, Extract<AiContextMessage, { role: 'toolResult' }>>()
      let j = i + 1
      while (j < input.length && input[j]?.role === 'toolResult') {
        const res = input[j] as Extract<AiContextMessage, { role: 'toolResult' }>
        if (typeof res.toolCallId === 'string' && res.toolCallId) {
          resultById.set(res.toolCallId, res)
        }
        j++
      }
      i = j - 1

      const pairedCalls: AiContextToolCall[] = []
      const pairedResults: Array<Extract<AiContextMessage, { role: 'toolResult' }>> = []
      for (const call of rawCalls) {
        if (!call || typeof call.id !== 'string' || typeof call.name !== 'string' || !call.name)
          continue
        const matched = resultById.get(call.id)
        if (!matched) continue
        const normalizedId = 'tc' + String(++seq).padStart(7, '0')
        const sanitizedArgs = sanitizeArgs(call.arguments, secret)
        const args: JsonObject =
          sanitizedArgs && typeof sanitizedArgs === 'object' && !Array.isArray(sanitizedArgs)
            ? (sanitizedArgs as JsonObject)
            : {}
        pairedCalls.push({ id: normalizedId, name: call.name, arguments: args })
        const toolName = matched.toolName || call.name
        const rawResultText = typeof matched.text === 'string' ? matched.text : ''
        pairedResults.push({
          role: 'toolResult',
          toolCallId: normalizedId,
          toolName,
          text:
            toolName === 'web'
              ? sanitizeWebToolResultText(rawResultText, secret)
              : cleanContextText(rawResultText, secret),
          isError: Boolean(matched.isError),
          timestamp:
            typeof matched.timestamp === 'number' && Number.isFinite(matched.timestamp)
              ? matched.timestamp
              : timestamp
        })
      }

      if (pairedCalls.length) {
        cleaned.push({
          role: 'assistant',
          ...(text ? { text } : {}),
          toolCalls: pairedCalls,
          timestamp
        })
        cleaned.push(...pairedResults)
      } else if (text) {
        const prev = cleaned.at(-1)
        if (prev?.role === 'assistant' && !prev.toolCalls?.length) {
          prev.text = prev.text ? `${prev.text}\n\n${text}` : text
          prev.timestamp = timestamp
        } else {
          cleaned.push({ role: 'assistant', text, timestamp })
        }
      }
      continue
    }

    // 孤立的 toolResult 直接跳过
  }

  while (cleaned.length && cleaned[0].role !== 'user') cleaned.shift()
  return cleaned
}

interface AtomicUnit<T> {
  items: T[]
  role: 'user' | 'assistant'
}

function splitContextUnits(messages: readonly AiContextMessage[]): AtomicUnit<AiContextMessage>[] {
  const units: AtomicUnit<AiContextMessage>[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.role === 'user') {
      units.push({ role: 'user', items: [msg] })
    } else if (msg.role === 'assistant') {
      const items: AiContextMessage[] = [msg]
      while (i + 1 < messages.length && messages[i + 1].role === 'toolResult') {
        items.push(messages[++i])
      }
      units.push({ role: 'assistant', items })
    }
  }
  return units
}

/**
 * 按 token 预算裁剪脱敏上下文：
 * 1) 预算充足时 100% 完整保留；
 * 2) 超出时优先压缩较早轮次的大段 toolResult 输出；
 * 3) 仍超出时按完整原子单元从最旧处淘汰，绝不拆散 toolCall/toolResult 配对，并保持以 user 开头。
 */
export function fitContextMessages(
  messages: readonly AiContextMessage[],
  budgetTokens: number
): AiContextMessage[] {
  if (!messages.length || budgetTokens <= 0) return []
  const cloned = messages.map((msg) =>
    msg.role === 'assistant' && msg.toolCalls
      ? { ...msg, toolCalls: msg.toolCalls.map((c) => ({ ...c })) }
      : { ...msg }
  )
  let total = cloned.reduce((sum, msg) => sum + estimateContextMessageTokens(msg), 0)
  if (total <= budgetTokens) return cloned

  // 阶段 1：优先压缩较早轮次的长 toolResult，保留最近一轮用户消息之后的完整输出。
  let lastUserIdx = -1
  for (let i = cloned.length - 1; i >= 0; i--) {
    if (cloned[i].role === 'user') {
      lastUserIdx = i
      break
    }
  }
  const compressPass = (endExclusive: number): void => {
    for (let i = 0; i < endExclusive && total > budgetTokens; i++) {
      const msg = cloned[i]
      if (msg.role !== 'toolResult') continue
      const before = estimateContextMessageTokens(msg)
      const compressed = compressLongText(msg.text)
      if (!compressed.changed) continue
      msg.text = compressed.text
      total -= before - estimateContextMessageTokens(msg)
    }
  }
  compressPass(lastUserIdx >= 0 ? lastUserIdx : cloned.length)
  if (total <= budgetTokens) return cloned

  // 阶段 2：按完整原子单元从最旧处裁剪。
  const units = splitContextUnits(cloned)
  const unitCosts = units.map((unit) =>
    unit.items.reduce((sum, item) => sum + estimateContextMessageTokens(item), 0)
  )
  let drop = 0
  while (drop < units.length && total > budgetTokens) {
    total -= unitCosts[drop]
    drop++
  }
  while (drop < units.length && units[drop].role !== 'user') {
    total -= unitCosts[drop]
    drop++
  }
  const kept = units.slice(drop).flatMap((unit) => unit.items)
  if (!kept.length) return []

  // 若剩余的最后一组仍超预算，则压缩当前轮次的长 toolResult。
  if (total > budgetTokens) {
    for (const msg of kept) {
      if (total <= budgetTokens) break
      if (msg.role !== 'toolResult') continue
      const before = estimateContextMessageTokens(msg)
      const compressed = compressLongText(msg.text)
      if (!compressed.changed) continue
      msg.text = compressed.text
      total -= before - estimateContextMessageTokens(msg)
    }
  }
  return kept
}

/**
 * 供 Pi Agent 的 transformContext 在每次请求前调用：
 * 原样保留全部 system 消息，按可用预算动态压缩/裁剪非 system 消息。
 */
export function fitPiMessages(messages: readonly Message[], budgetTokens: number): Message[] {
  if (!messages.length || budgetTokens <= 0) return [...messages]
  const systems: Message[] = []
  const body: Message[] = []
  let systemTokens = 0
  for (const msg of messages) {
    if (msg.role === 'system') {
      systems.push(msg)
      systemTokens += estimatePiMessageTokens(msg)
    } else {
      body.push(msg)
    }
  }
  const available = Math.max(1024, budgetTokens - systemTokens)
  let total = body.reduce((sum, msg) => sum + estimatePiMessageTokens(msg), 0)
  if (total <= available) return [...messages]

  // 浅拷贝以便压缩 toolResult 文本时不篡改 Agent 原始状态中的历史记录。
  const working: Message[] = body.map((msg) => {
    if (msg.role === 'toolResult') {
      return {
        ...msg,
        content: msg.content.map((part) => (part.type === 'text' ? { ...part } : part))
      }
    }
    return msg
  })

  let lastUserIdx = -1
  for (let i = working.length - 1; i >= 0; i--) {
    if (working[i].role === 'user') {
      lastUserIdx = i
      break
    }
  }

  const compressBodyToolResults = (start: number, endExclusive: number): void => {
    for (let i = start; i < endExclusive && total > available; i++) {
      const msg = working[i]
      if (msg.role !== 'toolResult') continue
      const before = estimatePiMessageTokens(msg)
      let changed = false
      const nextContent = msg.content.map((part) => {
        if (part.type !== 'text') return part
        const res = compressLongText(part.text)
        if (!res.changed) return part
        changed = true
        return { ...part, text: res.text }
      })
      if (!changed) continue
      ;(working[i] as ToolResultMessage) = { ...msg, content: nextContent }
      total -= before - estimatePiMessageTokens(working[i])
    }
  }

  // 优先压缩早于本轮 user 的长 toolResult
  if (lastUserIdx > 0) compressBodyToolResults(0, lastUserIdx)
  if (total <= available) return [...systems, ...working]

  // 按原子单元（user 或 assistant + 紧随的 toolResult）淘汰旧轮次，但保留最后一个 user 及其后当前轮次。
  const units: Array<{ role: 'user' | 'assistant'; items: Message[]; containsLastUser: boolean }> =
    []
  for (let i = 0; i < working.length; i++) {
    const msg = working[i]
    if (msg.role === 'user') {
      units.push({ role: 'user', items: [msg], containsLastUser: i === lastUserIdx })
    } else if (msg.role === 'assistant') {
      const items: Message[] = [msg]
      while (i + 1 < working.length && working[i + 1].role === 'toolResult') {
        items.push(working[++i])
      }
      units.push({ role: 'assistant', items, containsLastUser: false })
    }
  }
  const unitCosts = units.map((u) => u.items.reduce((s, m) => s + estimatePiMessageTokens(m), 0))
  const lastUserUnit = units.findIndex((u) => u.containsLastUser)
  const maxDrop = lastUserUnit >= 0 ? lastUserUnit : Math.max(0, units.length - 1)

  let drop = 0
  while (drop < maxDrop && total > available) {
    total -= unitCosts[drop]
    drop++
  }
  while (drop < maxDrop && units[drop].role !== 'user') {
    total -= unitCosts[drop]
    drop++
  }

  const kept = units.slice(drop).flatMap((u) => u.items)
  // 若单轮内已执行的大量工具输出仍然超限，继续压缩当前轮次中除最后一条以外的较早 toolResult。
  if (total > available) {
    for (let i = 0; i < kept.length - 1 && total > available; i++) {
      const msg = kept[i]
      if (msg.role !== 'toolResult') continue
      const before = estimatePiMessageTokens(msg)
      let changed = false
      const nextContent = msg.content.map((part) => {
        if (part.type !== 'text') return part
        const res = compressLongText(part.text)
        if (!res.changed) return part
        changed = true
        return { ...part, text: res.text }
      })
      if (!changed) continue
      kept[i] = { ...msg, content: nextContent }
      total -= before - estimatePiMessageTokens(kept[i])
    }
  }

  return [...systems, ...kept]
}

/** 从 Pi Agent 完整状态消息中提取脱敏、可持久化的中性上下文。 */
export function extractContextFromPiMessages(
  messages: readonly Message[],
  secret?: string
): AiContextMessage[] {
  const extracted: AiContextMessage[] = []
  for (const msg of messages) {
    if (msg.role === 'user') {
      let text = ''
      let imageCount = 0
      if (typeof msg.content === 'string') {
        text = msg.content
      } else {
        const parts: string[] = []
        for (const block of msg.content) {
          if (block.type === 'text') parts.push(block.text)
          else if (block.type === 'image') imageCount++
        }
        text = parts.join('\n')
      }
      if (imageCount > 0 && !text.includes('历史中未保留原图')) {
        text = `${text}\n[此消息附有 ${imageCount} 张图片，历史中未保留原图]`.trim()
      }
      extracted.push({ role: 'user', text, timestamp: msg.timestamp })
      continue
    }

    if (msg.role === 'assistant') {
      if (msg.stopReason === 'error' || msg.stopReason === 'aborted') continue
      const texts: string[] = []
      const toolCalls: AiContextToolCall[] = []
      for (const block of msg.content) {
        if (block.type === 'text' && block.text) texts.push(block.text)
        else if (block.type === 'toolCall' && block.id && block.name && !block.argumentsError) {
          toolCalls.push({
            id: block.id,
            name: block.name,
            arguments:
              block.arguments &&
              typeof block.arguments === 'object' &&
              !Array.isArray(block.arguments)
                ? block.arguments
                : {}
          })
        }
      }
      const text = texts.join('').trim()
      if (!text && !toolCalls.length) continue
      extracted.push({
        role: 'assistant',
        ...(text ? { text } : {}),
        ...(toolCalls.length ? { toolCalls } : {}),
        timestamp: msg.timestamp
      })
      continue
    }

    if (msg.role === 'toolResult') {
      const text = msg.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .filter(Boolean)
        .join('\n')
      extracted.push({
        role: 'toolResult',
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        text,
        isError: Boolean(msg.isError),
        timestamp: msg.timestamp
      })
    }
  }
  return sanitizeContextMessages(extracted, secret)
}

export function splitContextForCompaction(
  messages: readonly AiContextMessage[],
  maxTokens: number,
  options?: { midRun?: boolean; keepRecentTurns?: number }
): { toSummarize: AiContextMessage[]; recent: AiContextMessage[] } {
  const sanitized = sanitizeContextMessages(messages)
  if (!sanitized.length) return { toSummarize: [], recent: [] }
  if (options?.midRun) {
    return { toSummarize: sanitized, recent: [] }
  }
  const units = splitContextUnits(sanitized)
  const userIndices: number[] = []
  for (let i = 0; i < units.length; i++) {
    if (units[i].role === 'user') userIndices.push(i)
  }
  const keepTurns = options?.keepRecentTurns ?? 1
  if (keepTurns > 0 && userIndices.length >= keepTurns + 2) {
    const splitUnitIdx = userIndices[userIndices.length - keepTurns]
    const toSummarize = units.slice(0, splitUnitIdx).flatMap((unit) => unit.items)
    const recent = units.slice(splitUnitIdx).flatMap((unit) => unit.items)
    const recentBudget = Math.max(2048, Math.floor(maxTokens * 0.3))
    if (toSummarize.length >= 2 && estimateContextTokens(recent) <= recentBudget) {
      return { toSummarize, recent }
    }
  }
  return { toSummarize: sanitized, recent: [] }
}

/** 将待压缩上下文格式化为紧凑纯文本，并提前按预算裁剪，确保压缩请求自身绝不超限。 */
export function formatContextForCompaction(
  messages: readonly AiContextMessage[],
  maxInputTokens: number
): string {
  const fitted = fitContextMessages(messages, Math.max(4096, maxInputTokens))
  const lines: string[] = []
  for (const msg of fitted) {
    if (msg.role === 'user') {
      lines.push(`[用户]\n${msg.text}`)
    } else if (msg.role === 'assistant') {
      const parts: string[] = []
      if (msg.text) parts.push(msg.text)
      if (msg.toolCalls?.length) {
        for (const call of msg.toolCalls) {
          parts.push(`调用工具 ${call.name}: ${JSON.stringify(call.arguments).slice(0, 600)}`)
        }
      }
      if (parts.length) lines.push(`[助手]\n${parts.join('\n')}`)
    } else if (msg.role === 'toolResult') {
      const body = msg.text.length > 2400 ? compressLongText(msg.text).text : msg.text
      lines.push(`[工具输出 ${msg.toolName}${msg.isError ? ' (失败)' : ''}]\n${body}`)
    }
  }
  return `请将以下会话历史压缩为精炼的续接摘要：\n\n${lines.join('\n\n')}`
}

export function buildCompactedContext(
  summary: string,
  recent: readonly AiContextMessage[],
  midRun: boolean,
  secret?: string
): AiContextMessage[] {
  const cleanSummary = cleanContextText(summary, secret).trim()
  const now = Date.now()
  if (midRun) {
    return sanitizeContextMessages(
      [
        {
          role: 'user',
          text: `[历史会话已自动压缩，以下是此前对话与已执行步骤的精炼摘要，请基于此继续完成当前任务]\n\n${cleanSummary}`,
          timestamp: now
        }
      ],
      secret
    )
  }
  return sanitizeContextMessages(
    [
      {
        role: 'user',
        text: `[历史会话已压缩，以下是此前对话的关键摘要，请以此为上下文继续协作]\n\n${cleanSummary}`,
        timestamp: now
      },
      {
        role: 'assistant',
        text: '已了解此前会话摘要，请继续。',
        timestamp: now + 1
      },
      ...recent
    ],
    secret
  )
}

/** 兼容升级前无独立 context 列的旧对话，保留命令和输出摘要，不伪造残缺 toolCall。 */
export function fallbackContextFromEntries(
  entries: ReadonlyArray<AiMessage | AiStep>,
  formatAttachments: (items: readonly AiAttachmentView[]) => string
): AiContextMessage[] {
  const result: AiContextMessage[] = []
  let stepNotes: string[] = []
  let lastStepAt = 0

  const flushStepNotes = (): void => {
    if (!stepNotes.length) return
    const summaryText = `[已执行操作记录]\n${stepNotes.join('\n')}`
    const prev = result.at(-1)
    if (prev?.role === 'assistant' && !prev.toolCalls?.length) {
      prev.text = prev.text ? `${prev.text}\n\n${summaryText}` : summaryText
      prev.timestamp = lastStepAt
    } else {
      result.push({ role: 'assistant', text: summaryText, timestamp: lastStepAt })
    }
    stepNotes = []
  }

  for (const entry of entries) {
    if (entry.kind === 'step') {
      const parts = [`- ${entry.tool}.${entry.action} (${entry.status}): ${entry.summary}`]
      if (entry.detail) parts.push(`  命令/详情: ${entry.detail.slice(0, 500)}`)
      if (entry.output) parts.push(`  输出: ${entry.output.slice(0, 1000)}`)
      stepNotes.push(parts.join('\n'))
      lastStepAt = entry.at
      continue
    }
    if (entry.role === 'notice' || entry.role === 'thinking') continue
    if (entry.role === 'compact') {
      stepNotes = []
      result.length = 0
      result.push(
        {
          role: 'user',
          text: `[历史会话已压缩，以下是此前对话的关键摘要，请以此为上下文继续协作]\n\n${entry.text}`,
          timestamp: entry.at
        },
        {
          role: 'assistant',
          text: '已了解此前会话摘要，请继续。',
          timestamp: entry.at + 1
        }
      )
      continue
    }
    if (entry.role === 'user') {
      flushStepNotes()
      let text = entry.text
      if (entry.attachments?.length) text += formatAttachments(entry.attachments)
      if (entry.imageCount) text += `\n[此消息附有 ${entry.imageCount} 张图片，历史中未保留原图]`
      result.push({ role: 'user', text, timestamp: entry.at })
      continue
    }
    // assistant 正文
    if (stepNotes.length) {
      const combined = `[已执行操作记录]\n${stepNotes.join('\n')}\n\n${entry.text}`
      stepNotes = []
      result.push({ role: 'assistant', text: combined, timestamp: entry.at })
    } else {
      result.push({ role: 'assistant', text: entry.text, timestamp: entry.at })
    }
  }
  flushStepNotes()
  return sanitizeContextMessages(result)
}

export function serializeContextMessages(
  messages: readonly AiContextMessage[],
  maxTokens: number
): string {
  const fitted = fitContextMessages(sanitizeContextMessages(messages), maxTokens)
  let json = JSON.stringify(fitted)
  // 防止单条对话在 SQLite 中无限膨胀
  if (Buffer.byteLength(json, 'utf8') > MAX_PERSISTED_CONTEXT_BYTES) {
    const shrunk = fitContextMessages(fitted, Math.max(8192, Math.floor(maxTokens * 0.5)))
    json = JSON.stringify(shrunk)
  }
  return json
}

export function parseContextMessages(raw: string | undefined): AiContextMessage[] | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return undefined
    return sanitizeContextMessages(parsed as AiContextMessage[])
  } catch {
    return undefined
  }
}
