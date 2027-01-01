import type {
  AiConfig,
  AiConfigChange,
  AiConfigView,
  AiTestResult,
  AiReasoning
} from '../../../../shared/ai'
import { aiEndpoint, sameApiKeyScope } from '../../../../shared/ai-protocol'
import {
  isMaxContextTokens,
  isMaxToolCalls,
  isStreamRetryCount,
  MAX_MAX_CONTEXT_TOKENS,
  MAX_MAX_TOOL_CALLS,
  MAX_STREAM_RETRIES,
  MIN_MAX_CONTEXT_TOKENS,
  MIN_MAX_TOOL_CALLS
} from '../../../../shared/ai'
import {
  isValidConfirmCommand,
  MAX_CONFIRM_COMMANDS,
  normalizeReadOnlyCommands,
  normalizeConfirmCommands
} from '../../../../shared/ai-commands'

/** 保持草稿和已保存视图分离。密钥原文只能来自用户本次输入。 */
export interface AiDraft {
  saved: AiConfigView
  value: AiConfigChange
  levels?: AiReasoning[]
}

export function startAiDraft(saved: AiConfigView): AiDraft {
  const {
    protocol,
    baseUrl,
    model,
    auth,
    enabled,
    reasoning,
    mode,
    confirmCommands,
    readOnlyCommands,
    streamRetries,
    maxContextTokens,
    maxToolCalls,
    webEnabled,
    webSearchEngine,
    allowInsecureHttp,
    revision
  } = saved
  return {
    saved,
    value: {
      protocol,
      baseUrl,
      model,
      auth,
      enabled,
      reasoning,
      mode,
      confirmCommands: [...confirmCommands],
      readOnlyCommands: [...readOnlyCommands],
      streamRetries,
      maxContextTokens,
      maxToolCalls,
      webEnabled,
      webSearchEngine,
      allowInsecureHttp,
      revision
    }
  }
}

function address(input: AiConfig): string {
  return aiEndpoint(input.baseUrl, input.protocol) ?? input.baseUrl.trim()
}

export function canKeepKey({ saved, value }: AiDraft): boolean {
  return (
    saved.hasKey &&
    sameApiKeyScope(saved.protocol, value.protocol) &&
    address(saved) === address(value)
  )
}

/** 地址变化时连尚未保存的密钥与明文连接授权也一并撤销。 */
export function editAiDraft(draft: AiDraft, patch: Partial<AiConfigChange>): AiDraft {
  const value = { ...draft.value, ...patch }
  if (
    address(value) !== address(draft.value) ||
    !sameApiKeyScope(value.protocol, draft.value.protocol)
  ) {
    delete value.apiKey
    value.allowInsecureHttp = false
  }
  if (value.auth === 'none' || value.apiKey === '' || value.apiKey === undefined) {
    delete value.apiKey
  }
  if (value.apiKey === null) value.enabled = false
  if (value.protocol !== draft.value.protocol || value.model !== draft.value.model)
    return { saved: draft.saved, value }
  return { ...draft, value }
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

export function aiChanged({ saved, value }: AiDraft): boolean {
  const fields: Exclude<keyof AiConfig, 'confirmCommands' | 'readOnlyCommands'>[] = [
    'enabled',
    'protocol',
    'baseUrl',
    'model',
    'reasoning',
    'mode',
    'streamRetries',
    'maxContextTokens',
    'maxToolCalls',
    'webEnabled',
    'webSearchEngine',
    'auth',
    'allowInsecureHttp'
  ]
  return (
    fields.some((key) => saved[key] !== value[key]) ||
    !sameStringList(saved.confirmCommands, value.confirmCommands) ||
    !sameStringList(saved.readOnlyCommands, value.readOnlyCommands) ||
    value.apiKey !== undefined
  )
}

export function needsHttpConsent(text: string): boolean {
  const url = URL.parse(text.trim())
  return (
    !!url && url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  )
}

export function aiChange(draft: AiDraft): AiConfigChange {
  const normalized = normalizeConfirmCommands(draft.value.confirmCommands)
  const result = {
    ...draft.value,
    baseUrl: draft.value.baseUrl.trim(),
    model: draft.value.model.trim(),
    confirmCommands: normalized ?? draft.value.confirmCommands
  }
  if (result.auth === 'none' && draft.saved.hasKey) result.apiKey = null
  return result
}

/** 提供即时提示。最终配置校验与密钥绑定仍由主进程负责。 */
export function aiIssue(draft: AiDraft, purpose: 'save' | 'test' | 'list'): string | undefined {
  const change = aiChange(draft)
  const required = purpose !== 'save' || change.enabled
  if (!change.baseUrl && (required || change.apiKey)) return '请填写接口地址'
  if (
    change.baseUrl.length > 2048 ||
    change.model.length > 256 ||
    /\p{Cc}/u.test(change.baseUrl + change.model)
  )
    return '请检查接口地址或模型 ID 的长度和格式'
  if (change.baseUrl) {
    const url = URL.parse(change.baseUrl)
    if (!url || !['http:', 'https:'].includes(url.protocol))
      return '请填写完整的 HTTP 或 HTTPS 接口地址'
    if (url.username || url.password || url.href.includes('?') || url.href.includes('#'))
      return '接口地址不能包含凭据、查询参数或锚点'
    if (needsHttpConsent(change.baseUrl) && !change.allowInsecureHttp)
      return '明文传输可能泄露密钥和对话，请改用 HTTPS 或明确允许明文连接'
  }
  if (change.apiKey && !/^[\x21-\x7e]{1,4096}$/.test(change.apiKey))
    return '请检查 API Key 是否包含空格或无效字符'
  if (draft.saved.hasKey && !canKeepKey(draft) && change.apiKey === undefined)
    return '接口地址或协议已变化，请重新输入或清除原 API Key'
  if (
    required &&
    change.auth === 'key' &&
    !change.apiKey &&
    (!canKeepKey(draft) || change.apiKey === null)
  )
    return '请填写 API Key，或为无需认证的服务勾选「无密钥」'
  if (required && purpose !== 'list' && !change.model) return '请填写模型 ID 或获取模型列表'
  if (required && purpose !== 'list' && draft.levels && !draft.levels.includes(change.reasoning))
    return '所选模型不支持此推理等级，请改用「跟随模型」或选择可用等级'
  if (!isStreamRetryCount(change.streamRetries))
    return `自动重试次数应为 0 到 ${MAX_STREAM_RETRIES} 之间的整数`
  if (!isMaxContextTokens(change.maxContextTokens))
    return `最大上下文应为 ${MIN_MAX_CONTEXT_TOKENS.toLocaleString()} 到 ${MAX_MAX_CONTEXT_TOKENS.toLocaleString()} 之间的整数`
  if (!isMaxToolCalls(change.maxToolCalls))
    return `最大工具调用次数应为 ${MIN_MAX_TOOL_CALLS} 到 ${MAX_MAX_TOOL_CALLS} 之间的整数`
  if (!normalizeReadOnlyCommands(change.readOnlyCommands)) return '请选择支持的只读命令'
  if (
    draft.value.confirmCommands.length > MAX_CONFIRM_COMMANDS ||
    draft.value.confirmCommands.some((cmd) => !isValidConfirmCommand(cmd))
  )
    return '受限命令仅支持命令名称（字母、数字、点、下划线、连字符），最多 100 项'
  return undefined
}

export function testSummary(result: AiTestResult): string {
  if (result.reasoning === false) return '对话可用，所选推理等级不受支持，请改用「跟随模型」。'
  if (!result.tools) return '对话可用，工具调用不可用。请选用支持工具调用的模型。'
  return result.reasoning
    ? '连接成功，工具调用可用，推理参数已接受。'
    : '连接成功，流式对话和工具调用可用。'
}

/** 不回显 IPC 原始错误，避免代理返回的内容或请求头进入界面。 */
export function aiFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (/取消|AbortError/.test(message)) return '请求已取消'
  if (/认证失败|401|403/.test(message)) return '认证失败，请检查 API Key 和模型权限'
  if (/推理等级/.test(message)) return '模型不支持所选推理等级，请改用「跟随模型」'
  if (/超时/.test(message)) return '请求超时，请检查模型服务'
  if (/限流|429/.test(message)) return '服务限流，请稍后重试'
  if (/重定向/.test(message)) return '请直接填写最终服务地址，不支持重定向'
  if (/已变|重新加载|重新打开/.test(message)) return '配置已变化，请重新打开设置'
  if (/密钥库/.test(message)) return '系统密钥库不可用，请先启用并解锁密钥库'
  if (/工具调用/.test(message)) return '工具调用不可用，请检查接口兼容性'
  if (/明文/.test(message)) return '请使用 HTTPS 或明确允许明文连接'
  if (/API Key|密钥/.test(message)) return '请检查当前服务的 API Key'
  return '请检查接口地址、模型 ID 和网络连接'
}
