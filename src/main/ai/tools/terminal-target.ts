import type { AiTab } from '../../../shared/ai'
import type { AiTerminalUiCommand, AiTerminalUiResult } from '../../../shared/ai-terminal'
import type { SSHService } from '../../services/ssh.service'
import type { TerminalCommands } from '../../services/terminal-commands'
import { cleanText } from '../privacy'
import { denyTarget, type ActionContext, type ActionResult } from './registry'
import { destination, listTabs } from './tabs'

export type Shell = Pick<
  TerminalCommands,
  'state' | 'run' | 'interrupt' | 'waitReady' | 'commandRef' | 'takeOver'
>
export interface TerminalAccess extends Pick<SSHService, 'describeSession'> {
  commandsFor: (sessionId: string) => Shell | undefined
  typeTaskText: (sessionId: string, text: string) => boolean
  keyTask?: SSHService['keyTask']
}
export interface BoundTerminal {
  tab: AiTab
  label: string
  ref: string
  shell?: Shell
  current: () => boolean
  view: (request: TerminalViewRequest) => Promise<AiTerminalUiResult>
}

type OmitIdentity<C> = C extends AiTerminalUiCommand
  ? Omit<C, 'type' | 'tabId' | 'sessionId' | 'runId'>
  : never
type TerminalViewRequest = OmitIdentity<AiTerminalUiCommand>

/** 先用主进程实际连接核对身份，再核对界面中的标签，绝不以焦点或标题定位。 */
export async function bindTerminal(
  ctx: ActionContext,
  service: TerminalAccess,
  ref: unknown
): Promise<BoundTerminal | ActionResult> {
  const id = ctx.refs.resolve('terminal', ref)
  if (!id || typeof ref !== 'string') return denyTarget()
  const actual = service.describeSession(id)
  if (!actual?.connected || !actual.shellReady) return denyTarget()
  const tab = (await listTabs(ctx)).find(
    (t) => t.sessionId === id && t.connectionId === actual.connectionId
  )
  if (
    !tab ||
    tab.status !== 'connected' ||
    (ctx.tabId && tab.id !== ctx.tabId) ||
    (ctx.tabSessionId && ctx.tabSessionId !== id) ||
    (ctx.connectionId && ctx.connectionId !== tab.connectionId)
  )
    return denyTarget()
  const label = cleanText(tab.title + ' · ' + destination(actual))
  const shell = service.commandsFor(id)
  const current = (): boolean => {
    if (
      ctx.signal.aborted ||
      ctx.refs.resolve('terminal', ref) !== id ||
      service.commandsFor(id) !== shell
    )
      return false
    const live = service.describeSession(id)
    return (
      !!live?.connected &&
      live.shellReady &&
      live.connectionId === actual.connectionId &&
      live.host === actual.host &&
      live.port === actual.port &&
      live.username === actual.username
    )
  }
  if (!current() || ctx.bindTerminal?.(id, tab.id, label) === false) return denyTarget()
  return {
    tab,
    label,
    ref,
    shell,
    current,
    view: async (request) => {
      const command: AiTerminalUiCommand = {
        ...request,
        type: 'terminal',
        sessionId: id,
        tabId: tab.id,
        runId: ctx.runId
      }
      const result =
        request.action === 'copy' || request.action === 'prepare_paste'
          ? await ctx.ui(command, 'main', 125_000)
          : await ctx.ui(command)
      if (!current()) return { ok: false, errorCode: 'BINDING_EXPIRED' }
      if (!result || typeof result !== 'object' || !('ok' in result))
        return {
          ok: false,
          errorCode: 'VIEW_UNAVAILABLE',
          error: '无法读取此终端，请检查连接或切换到目标标签'
        }
      return result as AiTerminalUiResult
    }
  }
}

/** 准备命令之前定位标签。用户在确认期间切换、接管或出现交互程序时不继续输入。 */
export async function canWrite(
  ctx: ActionContext,
  terminal: BoundTerminal,
  focus = false
): Promise<boolean> {
  await ctx.checkpoint()
  if (!terminal.current() || terminal.shell?.state !== 'ready') return false
  if (
    focus &&
    !terminal.tab.active &&
    !(await ctx.ui({ type: 'activate', tabId: terminal.tab.id }))
  )
    return false
  const view = await terminal.view({ action: 'status' })
  return (
    terminal.current() &&
    terminal.shell.state === 'ready' &&
    view.ok &&
    view.active === true &&
    !view.sensitive &&
    view.buffer === 'normal'
  )
}
