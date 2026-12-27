import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import {
  AI_MODES,
  AI_REASONING,
  DEFAULT_AI_CONFIG,
  type AiAuditEntry,
  type AiConfig,
  type AiConfigChange,
  type AiConfigView
} from '../../shared/ai'
import { normalizePiBaseUrl } from '../ai/pi-adapter'
import { DEFAULT_PROTOCOL, isAiProtocol, sameApiKeyScope } from '../../shared/ai-protocol'
import { transaction } from './store-database'

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const MAX_OPERATIONS = 1000
const VALID_KEY = /^[\x21-\x7e]{1,4096}$/
const REF = /^[a-zA-Z0-9:_-]{1,192}$/
const ACTION = /^[a-z][a-z0-9_]{0,63}$/

interface Credentials {
  encrypt(value: string): Buffer
  decrypt(blob: SQLOutputValue): string
}

/** 逐个挑选字段，尤其不能把 UI 的 apiKey、hasKey 或 revision 带入配置返回值。 */
function validateConfig(input: AiConfigChange, saved: AiConfigView, testing: boolean): AiConfig {
  if (!input || !Number.isSafeInteger(input.revision) || input.revision !== saved.revision) {
    throw new Error('AI 配置已变化，请重新打开设置。')
  }
  const { enabled, mode, auth, reasoning, allowInsecureHttp, apiKey } = input
  const protocol = input.protocol === undefined ? DEFAULT_PROTOCOL : input.protocol
  if (!isAiProtocol(protocol)) throw new Error('不支持此 AI 接口协议')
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
  return { enabled, protocol, baseUrl, model, reasoning, mode, auth, allowInsecureHttp }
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
      SELECT enabled, protocol,base_url, model, reasoning, mode, auth, allow_insecure_http,
        api_key IS NOT NULL AS has_key, revision FROM ai_config WHERE id=1
    `
      )
      .get()
    if (!row) return { ...DEFAULT_AI_CONFIG }
    if (!isAiProtocol(row.protocol)) throw new Error('不支持此 AI 接口协议')
    return {
      protocol: row.protocol,
      enabled: Boolean(row.enabled),
      baseUrl: row.base_url as string,
      model: row.model as string,
      reasoning: row.reasoning as AiConfig['reasoning'],
      mode: row.mode as AiConfig['mode'],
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
          (id,enabled,protocol,base_url,model,reasoning,mode,auth,allow_insecure_http,api_key,revision)
        VALUES (1,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
          enabled=excluded.enabled,protocol=excluded.protocol,base_url=excluded.base_url,model=excluded.model,
          reasoning=excluded.reasoning,mode=excluded.mode,auth=excluded.auth,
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
          config.auth,
          Number(config.allowInsecureHttp),
          encrypted,
          current.revision + 1,
          Number(input.apiKey === undefined)
        )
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

  operations(limit = 100): AiAuditEntry[] {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('记录条数无效')
    this.prune()
    return this.db
      .prepare(
        `
      SELECT operation_id,run_id,tool,action,target_ref,status,at,exit_code FROM ai_operations
      ORDER BY at DESC,rowid DESC LIMIT ?
    `
      )
      .all(Math.min(limit, MAX_OPERATIONS))
      .map((row) => ({
        operationId: row.operation_id as string,
        runId: row.run_id as string,
        tool: row.tool as string,
        action: row.action as string,
        status: row.status as AiAuditEntry['status'],
        at: row.at as number,
        ...(row.target_ref !== null ? { targetRef: row.target_ref as string } : {}),
        ...(row.exit_code !== null ? { exitCode: row.exit_code as number } : {})
      }))
  }
}
