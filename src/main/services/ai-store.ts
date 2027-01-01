import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import {
  AI_MODES,
  AI_REASONING,
  DEFAULT_AI_CONFIG,
  DEFAULT_MAX_CONTEXT_TOKENS,
  DEFAULT_MAX_TOOL_CALLS,
  MAX_AI_IMAGES,
  isMaxContextTokens,
  isMaxToolCalls,
  isStreamRetryCount,
  type AiAttachmentView,
  type AiAuditEntry,
  type AiCompactMeta,
  type AiConfig,
  type AiConfigChange,
  type AiConfigView,
  type AiConversation,
  type AiMessage,
  type AiQuickPatch,
  type AiStep
} from '../../shared/ai'
import { normalizePiBaseUrl } from '../ai/pi-adapter'
import { DEFAULT_PROTOCOL, isAiProtocol, sameApiKeyScope } from '../../shared/ai-protocol'
import {
  DEFAULT_AI_CONFIRM_COMMANDS,
  DEFAULT_AI_READ_ONLY_COMMANDS,
  normalizeConfirmCommands,
  normalizeReadOnlyCommands
} from '../../shared/ai-commands'
import { transaction } from './store-database'

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const MAX_OPERATIONS = 1000
const MAX_CONVERSATIONS = 50
const VALID_KEY = /^[\x21-\x7e]{1,4096}$/
const REF = /^[a-zA-Z0-9:_-]{1,192}$/
const ACTION = /^[a-z][a-z0-9_]{0,63}$/
const MESSAGE_ROLES = new Set<AiMessage['role']>([
  'user',
  'assistant',
  'notice',
  'thinking',
  'compact'
])
const STEP_STATUSES = new Set<AiStep['status']>([
  'running',
  'ok',
  'partial',
  'denied',
  'failed',
  'cancelled',
  'unknown'
])

function sanitizeAttachments(raw: unknown): AiAttachmentView[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const items: AiAttachmentView[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (
      typeof rec.id === 'string' &&
      rec.id &&
      typeof rec.name === 'string' &&
      rec.name &&
      typeof rec.size === 'number' &&
      Number.isFinite(rec.size) &&
      rec.size >= 0
    ) {
      items.push({ id: rec.id, name: rec.name, size: rec.size })
    }
  }
  return items.length ? items : undefined
}

function sanitizeCompactMeta(raw: unknown): AiCompactMeta | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  if (
    typeof rec.beforeTokens === 'number' &&
    Number.isFinite(rec.beforeTokens) &&
    rec.beforeTokens >= 0 &&
    typeof rec.afterTokens === 'number' &&
    Number.isFinite(rec.afterTokens) &&
    rec.afterTokens >= 0 &&
    typeof rec.automatic === 'boolean'
  ) {
    return {
      beforeTokens: Math.round(rec.beforeTokens),
      afterTokens: Math.round(rec.afterTokens),
      automatic: rec.automatic
    }
  }
  return undefined
}

function sanitizeConversationEntries(
  raw: unknown,
  settleRunning: boolean
): Array<AiMessage | AiStep> {
  if (!Array.isArray(raw)) return []
  const result: Array<AiMessage | AiStep> = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (rec.kind === 'message') {
      if (
        !MESSAGE_ROLES.has(rec.role as AiMessage['role']) ||
        typeof rec.id !== 'string' ||
        typeof rec.text !== 'string' ||
        typeof rec.at !== 'number'
      ) {
        continue
      }
      const attachments = sanitizeAttachments(rec.attachments)
      const compact = rec.role === 'compact' ? sanitizeCompactMeta(rec.compact) : undefined
      const count = rec.imageCount
      const validImageCount =
        rec.role === 'user' &&
        typeof count === 'number' &&
        Number.isInteger(count) &&
        count > 0 &&
        count <= MAX_AI_IMAGES
      result.push({
        kind: 'message',
        role: rec.role as AiMessage['role'],
        id: rec.id,
        text: rec.text,
        ...(attachments ? { attachments } : {}),
        ...(validImageCount ? { imageCount: count } : {}),
        ...(compact ? { compact } : {}),
        at: rec.at
      })
      continue
    }
    if (rec.kind === 'step') {
      if (
        typeof rec.operationId !== 'string' ||
        typeof rec.runId !== 'string' ||
        typeof rec.tool !== 'string' ||
        typeof rec.action !== 'string' ||
        typeof rec.title !== 'string' ||
        typeof rec.summary !== 'string' ||
        typeof rec.at !== 'number'
      ) {
        continue
      }
      const rawStatus = STEP_STATUSES.has(rec.status as AiStep['status'])
        ? (rec.status as AiStep['status'])
        : 'unknown'
      const status: AiStep['status'] =
        settleRunning && rawStatus === 'running' ? 'unknown' : rawStatus
      result.push({
        kind: 'step',
        operationId: rec.operationId,
        runId: rec.runId,
        tool: rec.tool,
        action: rec.action,
        title: rec.title,
        status,
        summary: status === 'unknown' && rawStatus === 'running' ? '上次会话异常中断' : rec.summary,
        ...(typeof rec.detail === 'string' ? { detail: rec.detail } : {}),
        ...(typeof rec.output === 'string' ? { output: rec.output } : {}),
        ...(typeof rec.exitCode === 'number' ? { exitCode: rec.exitCode } : {}),
        at: rec.at
      })
    }
  }
  return result
}

interface Credentials {
  encrypt(value: string): Buffer
  decrypt(blob: SQLOutputValue): string
}

function normalizeStoredMode(value: unknown): AiConfig['mode'] {
  if (value === 'readonly' || value === 'full') return value
  if (value === 'auto') return 'full'
  return 'readonly'
}

function isWebSearchEngine(value: unknown): value is AiConfig['webSearchEngine'] {
  return value === 'bing' || value === 'duckduckgo'
}

function parseStoredConfirmCommands(value: unknown): string[] {
  if (typeof value !== 'string') return [...DEFAULT_AI_CONFIRM_COMMANDS]
  try {
    const parsed = normalizeConfirmCommands(JSON.parse(value))
    if (parsed) return parsed
  } catch {
    // 损坏或旧格式回落到默认受限命令列表
  }
  return [...DEFAULT_AI_CONFIRM_COMMANDS]
}

/** 配置损坏时不自动扩大只读权限。新库和旧库新增列的默认值由建表语句提供。 */
function storedReadOnlyCommands(value: SQLOutputValue): AiConfig['readOnlyCommands'] {
  try {
    if (typeof value === 'string') return normalizeReadOnlyCommands(JSON.parse(value)) ?? []
  } catch {
    console.warn('[AI] 只读命令列表无法解析，已停用终端查询命令')
  }
  return []
}

/** 逐个挑选字段，尤其不能把 UI 的 apiKey、hasKey 或 revision 带入配置返回值。 */
function validateConfig(input: AiConfigChange, saved: AiConfigView, testing: boolean): AiConfig {
  if (!input || !Number.isSafeInteger(input.revision) || input.revision !== saved.revision) {
    throw new Error('AI 配置已变化，请重新打开设置。')
  }
  const { enabled, mode, auth, reasoning, allowInsecureHttp, apiKey } = input
  const protocol = input.protocol === undefined ? DEFAULT_PROTOCOL : input.protocol
  if (!isAiProtocol(protocol)) throw new Error('不支持此 AI 接口协议')
  const confirmCommands =
    input.confirmCommands === undefined
      ? [...saved.confirmCommands]
      : normalizeConfirmCommands(input.confirmCommands)
  if (!confirmCommands) throw new Error('受限命令格式无效，请仅填写命令名称')
  const readOnlyCommands =
    input.readOnlyCommands === undefined
      ? [...saved.readOnlyCommands]
      : normalizeReadOnlyCommands(input.readOnlyCommands)
  if (!readOnlyCommands) throw new Error('只读命令列表无效')
  const streamRetries =
    input.streamRetries === undefined ? saved.streamRetries : input.streamRetries
  if (!isStreamRetryCount(streamRetries)) throw new Error('自动重试次数无效')
  const maxContextTokens =
    input.maxContextTokens === undefined ? saved.maxContextTokens : input.maxContextTokens
  if (!isMaxContextTokens(maxContextTokens)) throw new Error('最大上下文长度无效')
  const maxToolCalls = input.maxToolCalls === undefined ? saved.maxToolCalls : input.maxToolCalls
  if (!isMaxToolCalls(maxToolCalls)) throw new Error('最大工具调用次数无效')
  const { webEnabled = saved.webEnabled, webSearchEngine = saved.webSearchEngine } = input
  if (typeof webEnabled !== 'boolean' || !isWebSearchEngine(webSearchEngine))
    throw new Error('联网设置无效')
  if (
    typeof enabled !== 'boolean' ||
    typeof allowInsecureHttp !== 'boolean' ||
    !AI_MODES.includes(mode) ||
    !AI_REASONING.includes(reasoning) ||
    (auth !== 'none' && auth !== 'key') ||
    typeof input.baseUrl !== 'string' ||
    input.baseUrl.length > 2048 ||
    typeof input.model !== 'string' ||
    input.model.length > 256 ||
    /\p{Cc}/u.test(input.model + input.baseUrl)
  )
    throw new Error('AI 配置参数无效')
  const baseUrl = input.baseUrl.trim() ? normalizePiBaseUrl(input.baseUrl, protocol) : ''
  const model = input.model.trim()
  if ((testing || enabled || apiKey != null) && !baseUrl) throw new Error('请填写 AI 接口地址')
  if (!testing && enabled && !model) throw new Error('请填写模型 ID')
  if (baseUrl) {
    const { protocol, hostname } = new URL(baseUrl)
    if (
      protocol === 'http:' &&
      !['localhost', '127.0.0.1', '[::1]'].includes(hostname) &&
      !allowInsecureHttp
    ) {
      throw new Error('非本机 HTTP 服务未加密，请使用 HTTPS 或明确允许明文连接')
    }
  }
  if (
    apiKey !== undefined &&
    apiKey !== null &&
    (auth !== 'key' || typeof apiKey !== 'string' || !VALID_KEY.test(apiKey))
  ) {
    throw new Error('请检查 API Key，或选择无密钥模式')
  }
  if (
    apiKey === undefined &&
    saved.hasKey &&
    (baseUrl !== saved.baseUrl || !sameApiKeyScope(protocol, saved.protocol))
  ) {
    throw new Error('接口地址已变化，请重新输入或明确清除原 API Key。')
  }
  if (
    (enabled || testing) &&
    auth === 'key' &&
    (apiKey === null || (apiKey === undefined && !saved.hasKey))
  ) {
    throw new Error('请输入 API Key，或选择无密钥模式')
  }
  return {
    enabled,
    protocol,
    baseUrl,
    model,
    reasoning,
    mode,
    confirmCommands,
    readOnlyCommands,
    streamRetries,
    maxContextTokens,
    maxToolCalls,
    webEnabled,
    webSearchEngine,
    auth,
    allowInsecureHttp
  }
}

export class AiStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly credentials: Credentials
  ) {
    // 异常退出时无法确认远端是否已执行，恢复时不重试写入。
    transaction(db, () => {
      this.prune()
      db.exec("UPDATE ai_operations SET status='unknown' WHERE status='running'")
    })
  }

  config(): AiConfigView {
    const row = this.db
      .prepare(
        `
      SELECT enabled, protocol, base_url, model, reasoning, mode, confirm_commands, read_only_commands,
        stream_retries, max_context_tokens, max_tool_calls, web_enabled, web_search_engine, auth, allow_insecure_http,
        api_key IS NOT NULL AS has_key, revision
      FROM ai_config LEFT JOIN ai_web_config USING (id) WHERE id=1
    `
      )
      .get()
    if (!row)
      return {
        ...DEFAULT_AI_CONFIG,
        confirmCommands: [...DEFAULT_AI_CONFIRM_COMMANDS],
        readOnlyCommands: [...DEFAULT_AI_READ_ONLY_COMMANDS]
      }
    if (!isAiProtocol(row.protocol)) throw new Error('不支持此 AI 接口协议')
    const engine = isWebSearchEngine(row.web_search_engine) ? row.web_search_engine : undefined
    return {
      protocol: row.protocol,
      enabled: Boolean(row.enabled),
      baseUrl: row.base_url as string,
      model: row.model as string,
      reasoning: row.reasoning as AiConfig['reasoning'],
      mode: normalizeStoredMode(row.mode),
      confirmCommands: parseStoredConfirmCommands(row.confirm_commands),
      readOnlyCommands: storedReadOnlyCommands(row.read_only_commands),
      streamRetries: isStreamRetryCount(row.stream_retries) ? row.stream_retries : 0,
      maxContextTokens: isMaxContextTokens(row.max_context_tokens)
        ? row.max_context_tokens
        : DEFAULT_MAX_CONTEXT_TOKENS,
      maxToolCalls: isMaxToolCalls(row.max_tool_calls)
        ? row.max_tool_calls
        : DEFAULT_MAX_TOOL_CALLS,
      webEnabled: row.web_enabled === 1 && engine !== undefined,
      webSearchEngine: engine ?? DEFAULT_AI_CONFIG.webSearchEngine,
      auth: row.auth as AiConfig['auth'],
      allowInsecureHttp: Boolean(row.allow_insecure_http),
      hasKey: Boolean(row.has_key),
      revision: row.revision as number
    }
  }

  /** 仅供真正请求模型时使用。允许未启用的草稿测试、先列出模型再填写模型 ID。 */
  resolve(input?: AiConfigChange): AiConfig & { apiKey?: string } {
    const saved = this.config()
    const candidate = input === undefined ? saved : input
    const config = validateConfig(candidate, saved, input !== undefined)
    if (config.auth === 'none' || (!input && !config.enabled)) return config
    if (input?.apiKey) return { ...config, apiKey: input.apiKey }
    const blob = this.db.prepare('SELECT api_key FROM ai_config WHERE id=1').get()?.api_key
    if (!blob) throw new Error('请输入 API Key')
    // 将目标地址与密钥一同保护。即使只修改数据库中的公开地址也不能把旧 Key 发给别处。
    try {
      const secret = JSON.parse(this.credentials.decrypt(blob))
      if (
        secret?.baseUrl === config.baseUrl &&
        sameApiKeyScope(secret.protocol ?? DEFAULT_PROTOCOL, config.protocol) &&
        typeof secret.apiKey === 'string' &&
        VALID_KEY.test(secret.apiKey)
      ) {
        return { ...config, apiKey: secret.apiKey }
      }
    } catch {
      // 系统异常可能包含原始输入。统一报错，不经 IPC 传播敏感内容。
    }
    throw new Error('无法读取此地址的 API Key，请检查系统密钥库或重新输入。')
  }

  save(input: AiConfigChange): AiConfigView {
    transaction(this.db, () => {
      const current = this.config()
      const config = validateConfig(input, current, false)
      let encrypted: Buffer | null = null
      if (input.apiKey != null) {
        try {
          encrypted = this.credentials.encrypt(
            JSON.stringify({
              baseUrl: config.baseUrl,
              protocol: config.protocol,
              apiKey: input.apiKey
            })
          )
        } catch {
          throw new Error('系统密钥库不可用，未保存 AI 配置。')
        }
      }
      this.db
        .prepare(
          `
        INSERT INTO ai_config
          (id,enabled,protocol,base_url,model,reasoning,mode,confirm_commands,read_only_commands,
           stream_retries,max_context_tokens,max_tool_calls,auth,allow_insecure_http,api_key,revision)
        VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
          enabled=excluded.enabled,protocol=excluded.protocol,base_url=excluded.base_url,model=excluded.model,
          reasoning=excluded.reasoning,mode=excluded.mode,confirm_commands=excluded.confirm_commands,auth=excluded.auth,
          read_only_commands=excluded.read_only_commands,stream_retries=excluded.stream_retries,
          max_context_tokens=excluded.max_context_tokens,max_tool_calls=excluded.max_tool_calls,
          allow_insecure_http=excluded.allow_insecure_http,
          api_key=CASE WHEN ? THEN ai_config.api_key ELSE excluded.api_key END,
          revision=excluded.revision
      `
        )
        .run(
          Number(config.enabled),
          config.protocol,
          config.baseUrl,
          config.model,
          config.reasoning,
          config.mode,
          JSON.stringify(config.confirmCommands),
          JSON.stringify(config.readOnlyCommands),
          config.streamRetries,
          config.maxContextTokens,
          config.maxToolCalls,
          config.auth,
          Number(config.allowInsecureHttp),
          encrypted,
          current.revision + 1,
          Number(input.apiKey === undefined)
        )
      this.db
        .prepare(
          `
          INSERT INTO ai_web_config (id, web_enabled, web_search_engine) VALUES (1, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            web_enabled=excluded.web_enabled, web_search_engine=excluded.web_search_engine
        `
        )
        .run(Number(config.webEnabled), config.webSearchEngine)
    })
    return this.config()
  }

  /** 轻量切换模型、推理等级或执行模式，不重置地址与密钥。 */
  saveQuick(patch: AiQuickPatch): AiConfigView {
    if (!patch || typeof patch !== 'object') throw new Error('参数无效')
    if (patch.mode !== undefined && !AI_MODES.includes(patch.mode)) {
      throw new Error('不支持此执行模式')
    }
    if (patch.reasoning !== undefined && !AI_REASONING.includes(patch.reasoning)) {
      throw new Error('不支持此推理等级')
    }
    let nextModel: string | undefined
    if (patch.model !== undefined) {
      if (typeof patch.model !== 'string') throw new Error('模型名称无效')
      nextModel = patch.model.trim()
      if (!nextModel || nextModel.length > 256 || /\p{Cc}/u.test(nextModel)) {
        throw new Error('模型名称无效')
      }
    }
    transaction(this.db, () => {
      const current = this.config()
      const model = nextModel ?? current.model
      const reasoning = patch.reasoning ?? current.reasoning
      const mode = patch.mode ?? current.mode
      if (
        model === current.model &&
        reasoning === current.reasoning &&
        mode === current.mode &&
        current.revision > 0
      ) {
        return
      }
      if (current.revision > 0) {
        this.db
          .prepare('UPDATE ai_config SET model=?, reasoning=?, mode=?, revision=? WHERE id=1')
          .run(model, reasoning, mode, current.revision + 1)
      } else {
        this.db
          .prepare(
            `
          INSERT INTO ai_config
            (id,enabled,protocol,base_url,model,reasoning,mode,confirm_commands,auth,allow_insecure_http,api_key,revision)
          VALUES (1,0,?,?,?,?,?,?,?,0,NULL,1)
        `
          )
          .run(
            DEFAULT_AI_CONFIG.protocol,
            DEFAULT_AI_CONFIG.baseUrl,
            model,
            reasoning,
            mode,
            JSON.stringify(DEFAULT_AI_CONFIRM_COMMANDS),
            DEFAULT_AI_CONFIG.auth
          )
      }
    })
    return this.config()
  }

  private prune(): void {
    this.db.prepare('DELETE FROM ai_operations WHERE at <= ?').run(Date.now() - RETENTION_MS)
    this.db
      .prepare(
        `
      DELETE FROM ai_operations WHERE rowid IN (
        SELECT rowid FROM ai_operations ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET ?
      )
    `
      )
      .run(MAX_OPERATIONS)
  }

  saveOperation(entry: AiAuditEntry): void {
    const { operationId, runId, tool, action, targetRef, status, at, exitCode } = entry
    if (
      ![operationId, runId, ...(targetRef === undefined ? [] : [targetRef])].every(
        (value) => typeof value === 'string' && REF.test(value)
      ) ||
      ![tool, action].every((value) => typeof value === 'string' && ACTION.test(value)) ||
      !Number.isSafeInteger(at) ||
      at < 0 ||
      (exitCode !== undefined && !Number.isSafeInteger(exitCode))
    )
      throw new Error('AI 操作记录参数无效')
    transaction(this.db, () => {
      // 不序列化整个调用对象。结束事件只能结算本次操作，重复或迟到事件不能将终态改回运行中。
      this.db
        .prepare(
          `
        INSERT INTO ai_operations (operation_id,run_id,tool,action,target_ref,status,at,exit_code)
        VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(operation_id) DO UPDATE SET
          status=excluded.status,exit_code=excluded.exit_code,
          target_ref=COALESCE(ai_operations.target_ref,excluded.target_ref),
          at=MAX(ai_operations.at,excluded.at)
        WHERE ai_operations.status='running' AND ai_operations.run_id=excluded.run_id
          AND ai_operations.tool=excluded.tool AND ai_operations.action=excluded.action
          AND (ai_operations.target_ref IS NULL OR ai_operations.target_ref IS excluded.target_ref)
      `
        )
        .run(
          operationId,
          runId,
          tool,
          action,
          targetRef ?? null,
          status,
          Math.min(at, Date.now()),
          exitCode ?? null
        )
      this.prune()
    })
  }

  listConversations(limit = MAX_CONVERSATIONS): AiConversation[] {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('对话记录条数无效')
    const rows = this.db
      .prepare(
        `
      SELECT id, title, entries, updated_at FROM ai_conversations
      ORDER BY updated_at DESC, rowid DESC LIMIT ?
    `
      )
      .all(Math.min(limit, MAX_CONVERSATIONS))
    const conversations: AiConversation[] = []
    for (const row of rows) {
      if (
        typeof row.id !== 'string' ||
        typeof row.title !== 'string' ||
        typeof row.entries !== 'string' ||
        typeof row.updated_at !== 'number'
      ) {
        continue
      }
      try {
        const parsed = JSON.parse(row.entries)
        conversations.push({
          id: row.id,
          title: row.title,
          updatedAt: row.updated_at,
          entries: sanitizeConversationEntries(parsed, true)
        })
      } catch {
        // 跳过损坏的单条对话，避免影响其余历史记录加载
      }
    }
    return conversations
  }

  listConversationContexts(limit = MAX_CONVERSATIONS): Map<string, string> {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('对话记录条数无效')
    const rows = this.db
      .prepare(
        `
      SELECT id, context FROM ai_conversations
      ORDER BY updated_at DESC, rowid DESC LIMIT ?
    `
      )
      .all(Math.min(limit, MAX_CONVERSATIONS))
    const result = new Map<string, string>()
    for (const row of rows) {
      if (typeof row.id === 'string' && typeof row.context === 'string' && row.context) {
        result.set(row.id, row.context)
      }
    }
    return result
  }

  saveConversation(conversation: AiConversation, context?: string): void {
    if (
      !conversation ||
      typeof conversation.id !== 'string' ||
      !conversation.id ||
      conversation.id.length > 128 ||
      typeof conversation.title !== 'string' ||
      !Number.isSafeInteger(conversation.updatedAt) ||
      conversation.updatedAt < 0 ||
      !Array.isArray(conversation.entries) ||
      (context !== undefined && typeof context !== 'string')
    ) {
      throw new Error('AI 对话记录参数无效')
    }
    const entries = sanitizeConversationEntries(conversation.entries, false)
    const title = conversation.title.slice(0, 256)
    const hasContext = context !== undefined
    transaction(this.db, () => {
      this.db
        .prepare(
          `
        INSERT INTO ai_conversations (id, title, entries, context, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title=excluded.title,
          entries=excluded.entries,
          context=CASE WHEN ? THEN excluded.context ELSE ai_conversations.context END,
          updated_at=excluded.updated_at
      `
        )
        .run(
          conversation.id,
          title,
          JSON.stringify(entries),
          hasContext ? context : null,
          conversation.updatedAt,
          Number(hasContext)
        )
      this.db
        .prepare(
          `
        DELETE FROM ai_conversations WHERE rowid IN (
          SELECT rowid FROM ai_conversations ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?
        )
      `
        )
        .run(MAX_CONVERSATIONS)
    })
  }

  deleteConversation(id: string): void {
    if (typeof id !== 'string' || !id) return
    this.db.prepare('DELETE FROM ai_conversations WHERE id = ?').run(id)
  }

  clearConversations(): void {
    this.db.exec('DELETE FROM ai_conversations')
  }
}
