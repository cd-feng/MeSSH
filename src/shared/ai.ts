import type { AiTerminalUiCommand } from './ai-terminal'
import type { TerminalInputStage } from './terminal'
import { DEFAULT_PROTOCOL, type AiProtocol } from './ai-protocol'
import {
  DEFAULT_AI_CONFIRM_COMMANDS,
  DEFAULT_AI_READ_ONLY_COMMANDS,
  type ReadOnlyCommand
} from './ai-commands'
import type { AiSftpUiCommand } from './ai-sftp'
import type { AiApplicationUiCommand } from './ai-application'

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
export function isStreamRetryCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_STREAM_RETRIES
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

export interface AiSettingsAPI {
  getConfig: () => Promise<AiConfigView>
  saveConfig: (input: AiConfigChange) => Promise<AiConfigView>
  reasoningLevels: (protocol: AiProtocol, model: string) => Promise<AiReasoning[] | undefined>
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

export interface AiMessage {
  kind: 'message'
  id: string
  role: 'user' | 'assistant' | 'notice' | 'thinking'
  text: string
  attachments?: AiAttachmentView[]
  at: number
}

export interface AiStep extends AiAuditEntry {
  kind: 'step'
  title: string
  summary: string
  detail?: string
}

export interface AiConversation {
  id: string
  title: string
  entries: Array<AiMessage | AiStep>
  updatedAt: number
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

export interface AiRun {
  id: string
  conversationId: string
  mode: AiMode
  phase: 'thinking' | 'working' | 'waiting' | 'paused' | 'stopping'
  /** 仅本次运行中正在输出的思考片段自动展开，历史记录不保存展开状态。 */
  thinkingId?: string
  retry?: { attempt: number; limit: number }
  terminalInput?: { sessionId: string; stage: TerminalInputStage }
  target?: string
  approval?: AiApproval
  activity?: string
  tabId?: string
  canInterrupt?: boolean
}

export interface AiState {
  seq: number
  conversations: AiConversation[]
  run?: AiRun
}

export interface AiPrompt {
  conversationId?: string
  text: string
  mode?: AiMode
  tabId?: string
  tabSessionId?: string
  connectionId?: string
  attachments?: AiAttachmentInput[]
}

export interface AiDecision {
  runId: string
  approvalId: string
  accept: boolean
  selected?: string[]
}

export type AiControl = 'pause' | 'resume' | 'cancel' | 'takeOver' | 'interrupt'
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
  | { type: 'move'; tabId: string; anchorId: string; position: 'before' | 'after' }
  | { type: 'close'; targets: Array<{ tabId: string; sessionId: string; status: AiTab['status'] }> }
export type AiUiCommand =
  | { type: 'state' }
  | { type: 'open'; page: AiPage; section?: AiSection }
  | AiTabCommand
  | AiTerminalUiCommand
  | AiSftpUiCommand
  | AiApplicationUiCommand
  | AiCatalogUiCommand

export type AiCatalogUiCommand =
  | { type: 'catalog'; action: 'select'; sessionId?: string; query?: string }
  | { type: 'catalog'; action: 'expand'; groupIds: string[]; expanded: boolean }
  | { type: 'catalog'; action: 'refresh' }
  | {
      type: 'catalog'
      action: 'login_form'
      sessionId: string
      username?: string
      mode: 'password_form' | 'key'
      keyId?: string
    }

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
  setMode: (mode: AiMode) => Promise<AiConfigView>
  updateQuick: (patch: AiQuickPatch) => Promise<AiConfigView>
  getFilePath: (file: File) => string
  selectFiles: () => Promise<AiSelectedFile[]>
  getState: () => Promise<AiState>
  start: (input: AiPrompt) => Promise<string>
  control: (runId: string, command: AiControl) => Promise<void>
  decide: (input: AiDecision) => Promise<void>
  forget: (id: string) => Promise<void>
  forgetAll: () => Promise<void>
  operations: () => Promise<AiAuditEntry[]>
  onState: (callback: (state: AiState) => void) => () => void
}
