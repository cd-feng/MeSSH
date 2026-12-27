import { compile } from '@earendil-works/pi-schema'
import type { AiApproval, AiMode, AiOutcome, AiUiCommand } from '../../../shared/ai'
import type { PiTool } from '../pi-adapter'
import type { References } from '../references'
import type { WindowRole } from '../../../shared/store'

export type Args = Record<string, unknown>
export type Access = 'query' | 'ui' | 'connect' | 'read' | 'change' | 'confirm' | 'local'
export interface ActionContext {
  mode: AiMode
  signal: AbortSignal
  runId: string
  operationId: string
  tabId?: string
  tabSessionId?: string
  bindTerminal?: (sessionId: string, tabId: string, label: string) => boolean
  interrupt?: (action?: () => boolean) => void
  connectionId?: string
  prompt: string
  refs: References
  authorize: (kind: string, id: string) => void
  isAuthorized: (kind: string, id: string) => boolean
  onFinish: (dispose: () => void) => void
  checkpoint: () => Promise<void>
  ask: (request: Omit<AiApproval, 'id' | 'expiresAt'>) => Promise<string[]>
  progress: (summary: string, target?: string) => void
  ui: (command: AiUiCommand, role?: WindowRole, timeoutMs?: number) => Promise<unknown>
}
export interface ActionResult {
  status: AiOutcome
  summary: string
  data?: unknown
  errorCode?: string
  exitCode?: number
  /** 仅用于本机任务记录的详细信息，不回传模型。 */
  detail?: string
  /** 允许模型在命令运行时等待或请求中断，本地操作记录在收到最终回执时结算。 */
  completion?: Promise<ActionResult>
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
export type ToolGroups = Record<string, ToolGroup>

export const str = (maxLength = 256): Args => ({ type: 'string', minLength: 1, maxLength })
export const choice = (...values: string[]): Args => ({ type: 'string', enum: values })
export const list = (items: Args, maxItems = 50): Args => ({
  type: 'array',
  items,
  minItems: 1,
  uniqueItems: true,
  maxItems
})
export const integer = (minimum: number, maximum: number): Args => ({
  type: 'integer',
  minimum,
  maximum
})
export const flag = { type: 'boolean' }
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
export const fail = (summary: string, errorCode = 'ACTION_FAILED'): ActionResult => ({
  status: 'failed',
  summary,
  errorCode
})
export const denied = (summary: string): ActionResult => ({
  status: 'denied',
  summary,
  errorCode: 'NOT_AUTHORIZED'
})
export const denyTarget = (): ActionResult => ({
  ...denied('目标不属于本次任务，或终端绑定已变化。请重新选择。'),
  errorCode: 'BINDING_EXPIRED'
})

/** 同一个工具共享声明，实际校验必须细到 action。模型不能修改权限、审批状态或跨动作带参。 */
export class ToolRegistry {
  private readonly checks = new Map<string, (args: unknown) => boolean>()

  constructor(readonly groups: ToolGroups) {
    for (const [name, group] of Object.entries(groups)) {
      for (const [verb, action] of Object.entries(group.actions)) {
        const schema = object({ action: choice(verb), ...action.fields }, [
          'action',
          ...(action.required ?? [])
        ])
        this.checks.set(name + '.' + verb, compile(schema).check)
      }
    }
  }

  lookup(tool: string, args: Args): Action | undefined {
    const verb = args.action
    if (
      typeof verb !== 'string' ||
      !Object.hasOwn(this.groups, tool) ||
      !Object.hasOwn(this.groups[tool].actions, verb) ||
      !this.checks.get(tool + '.' + verb)?.(args)
    )
      return
    return this.groups[tool].actions[verb]
  }

  /** 只返回当前动作的定义，帮助模型纠正字段。绝不反射不可信参数或发起任何操作。 */
  invalidArguments(tool: string, args: Args): ActionResult {
    const verb = args.action
    if (
      typeof verb !== 'string' ||
      !Object.hasOwn(this.groups, tool) ||
      !Object.hasOwn(this.groups[tool].actions, verb)
    )
      return fail('操作名称无效，未执行。请用 app.help 核对可用操作。', 'INVALID_ARGUMENT')
    const action = this.groups[tool].actions[verb]
    return {
      ...fail(
        '参数不符合该动作的要求，未执行。请按返回的字段定义纠正，省略其它动作的字段。',
        'INVALID_ARGUMENT'
      ),
      data: { action: verb, required: action.required ?? [], fields: action.fields ?? {} }
    }
  }

  describe(name?: string, action?: string): Args {
    const output: Args = {}
    for (const [tool, group] of Object.entries(this.groups)) {
      if (name && name !== tool) continue
      output[tool] = Object.fromEntries(
        Object.entries(group.actions)
          .filter(([verb]) => !action || verb === action)
          .map(([verb, spec]) => [
            verb,
            name
              ? {
                  title: spec.title,
                  required: spec.required ?? [],
                  fields: spec.fields ?? {},
                  access: spec.access
                }
              : spec.title
          ])
      )
    }
    return output
  }

  tools(
    mode: AiMode,
    execute: (name: string, args: Args, id: string) => Promise<string>,
    analysisOnly = false,
    restrictToDocker = false,
    focus?: (tool: string) => string[] | undefined,
    sessionRef?: string
  ): PiTool[] {
    return Object.entries(this.groups).flatMap(([name, group]) => {
      if ((restrictToDocker && name === 'terminal_input') || (analysisOnly && name === 'docker'))
        return []
      const actions = Object.entries(group.actions).filter(
        ([, action]) =>
          action.access === 'query' ||
          (mode !== 'preview' && (!analysisOnly || action.access === 'read'))
      )
      if (!actions.length) return []
      const declaration = (
        items: [string, Action][],
        bound?: string
      ): Pick<PiTool, 'parameters' | 'description'> => {
        const fields: Record<string, Args> = { action: choice(...items.map(([verb]) => verb)) }
        const descriptions: string[] = []
        for (const [verb, action] of items) {
          const names = Object.keys(action.fields ?? {})
          for (const [key, schema] of Object.entries(action.fields ?? {})) {
            const existing = fields[key]
            if (!existing || JSON.stringify(existing) === JSON.stringify(schema))
              fields[key] = schema
            else if (Array.isArray(existing.enum) && Array.isArray(schema.enum))
              fields[key] = choice(...new Set([...existing.enum, ...schema.enum]))
            else throw new Error(`工具参数定义不一致 ${name}.${key}`)
          }
          const usage = names
            .map((key) => key + (action.required?.includes(key) ? '' : '?'))
            .join(',')
          descriptions.push(`${verb}(${usage}) ${action.title}`)
        }
        const required = items.length === 1 ? (items[0][1].required ?? []) : []
        // 指定会话或“刚才的会话”已唯一绑定时，给模型精确的枚举，避免手抄长 ID。
        // 这里只缩小模型收到的参数范围，实际调用仍必须解析引用并再次确认。
        if (name === 'sessions' && bound && items.length === 1) {
          if (items[0][0] === 'update') fields.sessionRef = choice(bound)
          if (items[0][0] === 'delete') fields.sessionRefs = list(choice(bound), 1)
        }
        return {
          description: [group.description, ...descriptions].join('\n'),
          parameters: object(fields, ['action', ...required])
        }
      }
      return [
        {
          name,
          ...declaration(actions),
          present: () => {
            const verbs = focus?.(name)
            if (!verbs) return
            const selected = actions.filter(([verb]) => verbs.includes(verb))
            if (selected.length && selected.length < actions.length)
              return declaration(selected, sessionRef)
            return undefined
          },
          execute: (args: Args, _signal: AbortSignal, id: string) => execute(name, args, id)
        }
      ]
    })
  }
}
