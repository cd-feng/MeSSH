import { compile } from '@earendil-works/pi-schema'
import type { AiApproval, AiMode, AiOutcome, AiTab, AiUiCommand } from '../../../shared/ai'
import type { PiTool } from '../pi-adapter'
import type { WebSession } from '../web/session'
import type { TerminalInputStage } from '../../../shared/terminal'
import { DEFAULT_AI_READ_ONLY_COMMANDS, type ReadOnlyCommand } from '../../../shared/ai-commands'

export type Args = Record<string, unknown>
type Access = 'read' | 'query' | 'write'

export function allowsAction(
  mode: AiMode,
  access: Access,
  commands: readonly ReadOnlyCommand[]
): boolean {
  return mode === 'full' || access === 'read' || (access === 'query' && commands.length > 0)
}

export interface AiAttachmentRecord {
  id: string
  name: string
  path: string
  size: number
}

export interface ActionContext {
  mode: AiMode
  web?: WebSession
  /** 使用过不可信网页资料的对话，不能仅凭模型输出批准写操作。 */
  webContext?: boolean
  bindWebTarget?: (tab: Pick<AiTab, 'id' | 'sessionId'>) => void
  /** 用户在运行中通过 terminal.select 显式选定目标后，绑定到本次任务供后续工具默认命中。 */
  bindTarget?: (tab: Pick<AiTab, 'id' | 'sessionId'>) => void
  confirmCommands: readonly string[]
  readOnlyCommands: readonly ReadOnlyCommand[]
  signal: AbortSignal
  runId: string
  operationId: string
  tabId?: string
  tabSessionId?: string
  connectionId?: string
  prompt: string
  checkpoint: () => Promise<void>
  ask: (
    request: Omit<AiApproval, 'id' | 'expiresAt'>,
    options?: { forceConfirm?: boolean }
  ) => Promise<string[]>
  progress: (summary: string, target?: string) => void
  trackTerminal: (sessionId?: string, tabId?: string, label?: string) => void
  controlsTerminal: (tab: AiTab) => boolean
  /** 必须同步完成首次写入或挂接人工提示，失败时回滚本次新取得的控制权。 */
  useTerminal: <T>(tab: AiTab, label: string, send: () => T, waiting?: boolean) => T | undefined
  setTerminalInput: (stage?: TerminalInputStage) => void
  resolveAttachment?: (id: string) => AiAttachmentRecord | undefined
  ui: (command: AiUiCommand, timeoutMs?: number) => Promise<unknown>
}

export interface ActionResult {
  status: AiOutcome
  summary: string
  data?: unknown
  errorCode?: string
  exitCode?: number
  detail?: string
}

export interface Action {
  title: string
  access: Access
  fields?: Record<string, Args>
  required?: string[]
  run: (ctx: ActionContext, args: Args) => ActionResult | Promise<ActionResult>
}

export interface ToolGroup {
  description: string
  actions: Record<string, Action>
}

type ToolGroups = Record<string, ToolGroup>

export const str = (maxLength = 256): Args => ({ type: 'string', minLength: 1, maxLength })
export const choice = (...values: string[]): Args => ({ type: 'string', enum: values })
export const integer = (minimum: number, maximum: number): Args => ({
  type: 'integer',
  minimum,
  maximum
})
export const flag: Args = { type: 'boolean' }
export const object = (properties: Args, required: string[] = []): Args => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false
})

export const ok = (summary: string, data?: unknown): ActionResult => ({
  status: 'ok',
  summary,
  data
})

export const fail = (
  summary: string,
  errorCode = 'ACTION_FAILED',
  data?: unknown
): ActionResult => ({
  status: 'failed',
  summary,
  errorCode,
  ...(data !== undefined ? { data } : {})
})

export const denied = (summary: string): ActionResult => ({
  status: 'denied',
  summary,
  errorCode: 'NOT_AUTHORIZED'
})

/** 统一工具注册表：按 action 校验参数，并在工具声明与执行两层同步落实只读/完全控制边界。 */
export class ToolRegistry {
  private readonly checks = new Map<string, (args: unknown) => boolean>()
  private readonly fieldChecks = new Map<string, Map<string, (value: unknown) => boolean>>()

  constructor(readonly groups: ToolGroups) {
    for (const [name, group] of Object.entries(groups)) {
      for (const [verb, action] of Object.entries(group.actions)) {
        const key = name + '.' + verb
        const schema = object({ action: choice(verb), ...action.fields }, [
          'action',
          ...(action.required ?? [])
        ])
        this.checks.set(key, compile(schema).check)
        const perField = new Map<string, (value: unknown) => boolean>()
        for (const [field, fieldSchema] of Object.entries(action.fields ?? {})) {
          perField.set(field, compile(fieldSchema).check)
        }
        this.fieldChecks.set(key, perField)
      }
    }
    // 构造期提前校验全部模式下的工具参数声明，防止同工具不同动作字段定义冲突延迟到运行时暴露。
    this.tools('readonly', async () => '')
    this.tools('full', async () => '')
  }

  lookup(tool: string, args: Args): Action | undefined {
    const verb = args.action
    if (
      typeof verb !== 'string' ||
      !Object.hasOwn(this.groups, tool) ||
      !Object.hasOwn(this.groups[tool].actions, verb) ||
      !this.checks.get(tool + '.' + verb)?.(args)
    ) {
      return undefined
    }
    return this.groups[tool].actions[verb]
  }

  invalidArguments(
    tool: string,
    args: Args,
    mode?: AiMode,
    readOnlyCommands: readonly ReadOnlyCommand[] = DEFAULT_AI_READ_ONLY_COMMANDS
  ): ActionResult {
    const verb = args.action
    if (
      typeof verb !== 'string' ||
      !Object.hasOwn(this.groups, tool) ||
      !Object.hasOwn(this.groups[tool].actions, verb)
    ) {
      const available = Object.hasOwn(this.groups, tool)
        ? Object.entries(this.groups[tool].actions)
            .filter(([, action]) => !mode || allowsAction(mode, action.access, readOnlyCommands))
            .map(([name]) => name)
        : []
      return fail(
        available.length
          ? `操作名称无效，${tool} 可用 action：${available.join(', ')}。`
          : '操作名称无效，请核对可用 action。',
        'INVALID_ARGUMENT',
        { available }
      )
    }
    const action = this.groups[tool].actions[verb]
    const allowedFields = action.fields ?? {}
    const required = action.required ?? []
    const perField = this.fieldChecks.get(tool + '.' + verb)
    const missingFields = required.filter((field) => !Object.hasOwn(args, field))
    const unexpectedFields = Object.keys(args).filter(
      (field) => field !== 'action' && !Object.hasOwn(allowedFields, field)
    )
    const invalidFields = Object.keys(args).filter(
      (field) =>
        field !== 'action' &&
        Object.hasOwn(allowedFields, field) &&
        !(perField?.get(field)?.(args[field]) ?? true)
    )
    const reasons: string[] = []
    if (missingFields.length) reasons.push(`缺少必填字段：${missingFields.join(', ')}`)
    if (unexpectedFields.length) reasons.push(`不支持字段：${unexpectedFields.join(', ')}`)
    if (invalidFields.length) reasons.push(`字段值不符合约束：${invalidFields.join(', ')}`)
    const summary = reasons.length
      ? `参数不符合 ${tool}.${verb} 的要求（${reasons.join('；')}），请按字段定义纠正。`
      : `参数不符合 ${tool}.${verb} 的要求，请按字段定义纠正。`
    return fail(summary, 'INVALID_ARGUMENT', {
      action: verb,
      ...(missingFields.length ? { missingFields } : {}),
      ...(unexpectedFields.length ? { unexpectedFields } : {}),
      ...(invalidFields.length ? { invalidFields } : {}),
      required,
      fields: allowedFields
    })
  }

  tools(
    mode: AiMode,
    execute: (name: string, args: Args, id: string) => Promise<string>,
    readOnlyCommands: readonly ReadOnlyCommand[] = DEFAULT_AI_READ_ONLY_COMMANDS
  ): PiTool[] {
    const readOnly = mode === 'readonly'
    return Object.entries(this.groups).flatMap(([name, group]) => {
      const actions = Object.entries(group.actions).filter(([, action]) =>
        allowsAction(mode, action.access, readOnlyCommands)
      )
      if (!actions.length) return []
      const fields: Record<string, Args> = {
        action: choice(...actions.map(([verb]) => verb))
      }
      const lines: string[] = [
        readOnly && name === 'terminal'
          ? '查询已连接的终端。' +
            (readOnlyCommands.length
              ? `run 只允许一条命令，允许的命令名为 ${readOnlyCommands.join(', ')}。不支持管道、重定向或命令替换。`
              : '当前已禁用只读命令。')
          : group.description
      ]
      for (const [verb, action] of actions) {
        const fieldNames = Object.keys(action.fields ?? {})
        for (const [key, schema] of Object.entries(action.fields ?? {})) {
          const existing = fields[key]
          if (!existing || JSON.stringify(existing) === JSON.stringify(schema)) {
            fields[key] = schema
          } else if (Array.isArray(existing.enum) && Array.isArray(schema.enum)) {
            fields[key] = choice(...new Set([...existing.enum, ...schema.enum]))
          } else {
            throw new Error(`工具参数定义冲突: ${name}.${key}`)
          }
        }
        const usage = fieldNames
          .map((key) => key + (action.required?.includes(key) ? '' : '?'))
          .join(', ')
        lines.push(`- ${verb}(${usage}): ${action.title}`)
      }
      return [
        {
          name,
          description: lines.join('\n'),
          parameters: object(fields, ['action']),
          execute: (args: Args, _signal: AbortSignal, id: string) => execute(name, args, id)
        }
      ]
    })
  }
}
