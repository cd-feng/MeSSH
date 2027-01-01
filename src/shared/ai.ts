import type { AiTerminalUiCommand } from './ai-terminal'
import type { TerminalInputStage } from './terminal'
import { DEFAULT_PROTOCOL, type AiProtocol } from './ai-protocol'
import {
  DEFAULT_AI_CONFIRM_COMMANDS,
  DEFAULT_AI_READ_ONLY_COMMANDS,
  type ReadOnlyCommand
} from './ai-commands'
import type { AiSftpUiCommand } from './ai-sftp'

/** 公开配置和密钥写入是两个单向契约。普通设置和窗口广播均不能包含密钥。 */
export const AI_REASONING = [
  'default',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const
export type AiReasoning = (typeof AI_REASONING)[number]
export const AI_MODES = ['readonly', 'full'] as const
export type AiMode = (typeof AI_MODES)[number]
export const DEFAULT_STREAM_RETRIES = 5
export const MAX_STREAM_RETRIES = 20
export const DEFAULT_MAX_CONTEXT_TOKENS = 1_000_000
export const MIN_MAX_CONTEXT_TOKENS = 8_192
export const MAX_MAX_CONTEXT_TOKENS = 10_000_000
export const DEFAULT_MAX_TOOL_CALLS = 100
export const MIN_MAX_TOOL_CALLS = 1
export const MAX_MAX_TOOL_CALLS = 500
export const AUTO_COMPACT_RATIO = 0.95
export function isStreamRetryCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_STREAM_RETRIES
  )
}
export function isMaxContextTokens(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_MAX_CONTEXT_TOKENS &&
    value <= MAX_MAX_CONTEXT_TOKENS
  )
}
export function isMaxToolCalls(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_MAX_TOOL_CALLS &&
    value <= MAX_MAX_TOOL_CALLS
  )
}

export interface AiConfig {
  enabled: boolean
  protocol: AiProtocol
  baseUrl: string
  model: string
  reasoning: AiReasoning
  mode: AiMode
  confirmCommands: string[]
  readOnlyCommands: ReadOnlyCommand[]
  streamRetries: number
  maxContextTokens: number
  maxToolCalls: number
  webEnabled: boolean
  webSearchEngine: 'bing' | 'duckduckgo'
  auth: 'none' | 'key'
  allowInsecureHttp: boolean
}

export interface AiConfigView extends AiConfig {
  hasKey: boolean
  revision: number
}

export interface AiConfigChange extends AiConfig {
  revision: number
  /** 省略时仅允许在同一地址保留，null 删除，非空字符串替换。 */
  apiKey?: string | null
}

export const DEFAULT_AI_CONFIG: AiConfigView = {
  enabled: false,
  protocol: DEFAULT_PROTOCOL,
  baseUrl: '',
  model: '',
  auth: 'key',
  reasoning: 'default',
  mode: 'readonly',
  confirmCommands: [...DEFAULT_AI_CONFIRM_COMMANDS],
  readOnlyCommands: [...DEFAULT_AI_READ_ONLY_COMMANDS],
  streamRetries: DEFAULT_STREAM_RETRIES,
  maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
  maxToolCalls: DEFAULT_MAX_TOOL_CALLS,
  webEnabled: false,
  webSearchEngine: 'bing',
  allowInsecureHttp: false,
  hasKey: false,
  revision: 0
}

export interface AiTestResult {
  text: true
  tools: boolean
  reasoning: boolean | null
  warning?: string
}

export type AiOutcome = 'ok' | 'partial' | 'denied' | 'failed' | 'cancelled' | 'unknown'

/** 只记录元数据，不持久化命令、对话、模型回复、用户名、地址或认证字段。 */
export interface AiAuditEntry {
  operationId: string
  runId: string
  tool: string
  action: string
  targetRef?: string
  status: AiOutcome | 'running'
  at: number
  exitCode?: number
}

export interface AiQuickPatch {
  model?: string
  reasoning?: AiReasoning
  mode?: AiMode
}

export interface AiModelCapabilities {
  levels: AiReasoning[]
  supportsImages: boolean
  contextWindow?: number
}

interface AiSettingsAPI {
  getConfig: () => Promise<AiConfigView>
  saveConfig: (input: AiConfigChange) => Promise<AiConfigView>
  modelCapabilities: (
    protocol: AiProtocol,
    model: string
  ) => Promise<AiModelCapabilities | undefined>
  listModels: (input?: AiConfigChange) => Promise<string[]>
  testConfig: (input: AiConfigChange) => Promise<AiTestResult>
  cancelTest: () => Promise<void>
  onConfigChanged: (callback: (config: AiConfigView) => void) => () => void
}

export const AI_SECTIONS = ['appearance', 'terminal', 'connection', 'ai', 'about'] as const
export type AiSection = (typeof AI_SECTIONS)[number]
export const AI_PAGES = [
  'home',
  'manager',
  'editor',
  'keys',
  'files',
  'settings',
  'about',
  'ai'
] as const
export type AiPage = (typeof AI_PAGES)[number]

export interface AiAttachmentInput {
  path: string
  name?: string
}

export interface AiAttachmentView {
  id: string
  name: string
  size: number
}

export const MAX_AI_IMAGES = 4
export const MAX_AI_IMAGE_BYTES = 4 * 1024 * 1024
export const AI_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const

/** 仅用于本次模型请求，不是供 SFTP 上传的本地文件。 */
export interface AiImageInput {
  mimeType: (typeof AI_IMAGE_TYPES)[number]
  /** 不含 data URL 前缀的 Base64。 */
  data: string
}

export interface AiCompactMeta {
  beforeTokens: number
  afterTokens: number
  automatic: boolean
}

export interface AiContextUsage {
  usedTokens: number
  maxTokens: number
  /** 0..1 区间外的超限值保留实际比例，便于界面展示与 95% 自动压缩判定。 */
  ratio: number
  estimated: boolean
  /** 若当前模型在内置目录中有明确窗口，附带其真实窗口便于提示。 */
  modelWindow?: number
}

export interface AiMessage {
  kind: 'message'
  id: string
  role: 'user' | 'assistant' | 'notice' | 'thinking' | 'compact'
  text: string
  attachments?: AiAttachmentView[]
  imageCount?: number
  compact?: AiCompactMeta
  at: number
}

export interface AiStep extends AiAuditEntry {
  kind: 'step'
  title: string
  summary: string
  detail?: string
  /** 脱敏后的工具执行输出源数据，供展开查看与持久化留存。 */
  output?: string
}

export interface AiConversation {
  id: string
  title: string
  entries: Array<AiMessage | AiStep>
  updatedAt: number
  /** 运行时根据当前模型有效窗口计算的轻量上下文占用快照，不持久化到对话记录。 */
  contextUsage?: AiContextUsage
}

export interface AiApproval {
  id: string
  title: string
  description: string
  command?: {
    text: string
    purpose: string
    fromModel: boolean
    restricted: string[]
  }
  detail?: string
  confirmText?: string
  kind: 'approve' | 'select' | 'batch'
  items?: Array<{ id: string; label: string; description?: string; command?: string }>
  expiresAt: number
}

/** 只在任务运行期间广播。重连保留标签 ID，但不能继承旧 SSH 会话的控制权。 */
export interface AiTerminalControl {
  tabId: string
  sessionId: string
  /** 仅在有明确的前台命令可以中断时存在。 */
  commandRef?: string
}

export interface AiRun {
  id: string
  conversationId: string
  mode: AiMode
  phase: 'thinking' | 'working' | 'waiting' | 'paused' | 'stopping'
  /** 仅本次运行中正在输出的思考片段自动展开，历史记录不保存展开状态。 */
  thinkingId?: string
  retry?: { attempt: number; limit: number }
  terminalControls?: AiTerminalControl[]
  terminalInput?: { sessionId: string; stage: TerminalInputStage; inputId?: string }
  target?: string
  approval?: AiApproval
  /** 标记当前正在执行会话上下文压缩。 */
  compacting?: boolean
  activity?: string
  tabId?: string
}

export interface AiState {
  seq: number
  conversations: AiConversation[]
  run?: AiRun
}

/** 流式输出期间的轻量增量事件，避免每百毫秒跨进程全量拷贝 50 条历史会话。 */
export interface AiStateDelta {
  seq: number
  kind: 'delta'
  conversation?: AiConversation
  entryPatch?: {
    conversationId: string
    entry: AiMessage | AiStep
    updatedAt: number
    contextUsage?: AiContextUsage
  }
  usagePatch?: {
    conversationId: string
    contextUsage: AiContextUsage
  }
  run?: AiRun
}

export type AiStateEvent = AiState | AiStateDelta

export interface AiPromptTabHint {
  id: string
  title: string
  status: AiTab['status']
  active: boolean
}

export interface AiPrompt {
  conversationId?: string
  text: string
  mode?: AiMode
  tabId?: string
  tabSessionId?: string
  connectionId?: string
  /** 当前已打开终端的轻量元数据，仅用于未 @ 指定目标时辅助 AI 自动识别或发起选择。 */
  openTabs?: AiPromptTabHint[]
  attachments?: AiAttachmentInput[]
  images?: AiImageInput[]
}

export interface AiDecision {
  runId: string
  approvalId: string
  accept: boolean
  selected?: string[]
}

export type AiControl =
  | 'pause'
  | 'resume'
  | 'cancel'
  | 'takeOver'
  | 'interrupt'
  | 'interruptAndTakeOver'
export interface AiTab {
  id: string
  connectionId: string
  sessionId: string
  title: string
  status: 'connecting' | 'connected' | 'disconnected' | 'reconnecting'
  active: boolean
}
export type AiTabCommand =
  | { type: 'tabs' }
  | {
      type: 'attach'
      tabId: string
      sessionId: string
      connectionId: string
      title: string
      previousSessionId?: string
      focus: boolean
    }
  | { type: 'activate'; tabId: string }
  | { type: 'close'; targets: Array<{ tabId: string; sessionId: string; status: AiTab['status'] }> }
export type AiUiCommand =
  | { type: 'open'; page: AiPage; section?: AiSection }
  | AiTabCommand
  | AiTerminalUiCommand
  | AiSftpUiCommand

export interface AiUiRequest {
  id: string
  command: AiUiCommand
}

/** 其它窗口只能响应已分配给自己的界面动作，不能启动任务或作出批准决定。 */
export interface AiViewApi {
  onUi: (callback: (request: AiUiRequest) => void) => () => void
  onCancel: (callback: (id: string) => void) => () => void
  reply: (id: string, value: unknown) => void
  ready: () => void
}
export interface AiSelectedFile {
  path: string
  name: string
  size: number
}

export interface AiApi extends AiSettingsAPI {
  updateQuick: (patch: AiQuickPatch) => Promise<AiConfigView>
  getFilePath: (file: File) => string
  selectFiles: () => Promise<AiSelectedFile[]>
  getState: () => Promise<AiState>
  start: (input: AiPrompt) => Promise<string>
  compact: (conversationId: string) => Promise<void>
  control: (runId: string, command: AiControl, target?: AiTerminalControl) => Promise<void>
  decide: (input: AiDecision) => Promise<void>
  forget: (id: string) => Promise<void>
  forgetAll: () => Promise<void>
  onState: (callback: (state: AiStateEvent) => void) => () => void
}
