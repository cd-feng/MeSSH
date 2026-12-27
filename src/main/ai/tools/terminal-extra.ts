import {
  TERMINAL_KEYS,
  type AiTerminalUiResult,
  type TerminalKey
} from '../../../shared/ai-terminal'
import {
  choice,
  denied,
  denyTarget,
  fail,
  integer,
  object,
  ok,
  str,
  type Action,
  type ActionContext,
  type ActionResult,
  type Args
} from './registry'
import { bindTerminal, canWrite, type BoundTerminal, type TerminalAccess } from './terminal-target'
import { listTabs } from './tabs'

const ref = str(64)
const field = { terminalRef: ref }
const invalid = (): ActionResult => fail('请核对终端操作的参数和范围。', 'INVALID_ARGUMENT')
const busy = (): ActionResult =>
  fail('终端已切换、正在交互或已交给用户，请重新核对目标。', 'TERMINAL_BUSY')
const stale = (): ActionResult => fail('选区已变化，请重新选择目标文本。', 'SELECTION_EXPIRED')

function localResult(view: AiTerminalUiResult, summary: string): ActionResult {
  if (view.sensitive || view.errorCode === 'TERMINAL_BUSY') return busy()
  if (view.ok) return ok(summary)
  switch (view.errorCode) {
    case 'CANCELLED':
      return { status: 'cancelled', summary: '已取消本机操作' }
    case 'NO_SELECTION':
      return stale()
    case 'BINDING_EXPIRED':
      return denyTarget()
    case 'INVALID_ARGUMENT':
      return invalid()
    case 'TOO_LARGE':
      return fail('内容超过 1 MiB，请缩小范围。', 'TOO_LARGE')
    case 'EMPTY':
      return fail('剪贴板中没有可用文本。', 'EMPTY')
    case 'INACTIVE_TAB':
      return fail('请先激活目标标签。', 'INACTIVE_TAB')
    case 'NOT_APPLICABLE':
      return fail('当前状态无需重试或暂时不能执行。', 'NOT_APPLICABLE')
    default:
      return fail('无法完成本机操作，请检查焦点和终端状态。', 'VIEW_UNAVAILABLE')
  }
}

/** 仅把定位令牌交给模型，选区内容留在 xterm 所在的窗口。 */
export function selectionRefs(
  ctx: ActionContext,
  target: BoundTerminal,
  view: AiTerminalUiResult
): Args {
  if (
    !view.ok ||
    !view.active ||
    view.sensitive ||
    view.buffer !== 'normal' ||
    !view.hasSelection ||
    typeof view.selectionId !== 'string' ||
    !view.selectionId ||
    view.selectionId.length > 64
  )
    return {}
  const value = JSON.stringify([target.tab.id, target.tab.sessionId, target.ref, view.selectionId])
  return {
    selectionRef: ctx.refs.bind('selection', value),
    textRef: ctx.refs.bind('text', value),
    ...(view.hasLink ? { linkRef: ctx.refs.bind('link', value) } : {})
  }
}

function resolveSelection(
  ctx: ActionContext,
  kind: 'selection' | 'text' | 'link',
  reference: unknown
): { tabId: string; sessionId: string; selectionId: string } | undefined {
  const value = ctx.refs.resolve(kind, reference)
  if (!value) return
  let tuple: unknown
  try {
    tuple = JSON.parse(value)
  } catch {
    return
  }
  if (
    !Array.isArray(tuple) ||
    tuple.length !== 4 ||
    !tuple.every((field) => typeof field === 'string')
  )
    return
  const [tabId, sessionId, terminalRef, selectionId] = tuple
  if (
    !selectionId ||
    ctx.refs.resolve('terminal', terminalRef) !== sessionId ||
    (ctx.tabId && ctx.tabId !== tabId) ||
    (ctx.tabSessionId && ctx.tabSessionId !== sessionId)
  )
    return
  return { tabId, sessionId, selectionId }
}

/** app.open_link 用于在本机展示并再次核对真实网址。禁止用模型直接指定的 URL 打开浏览器。 */
export async function resolveSelectedLink(
  ctx: ActionContext,
  linkRef: unknown
): Promise<{ url: string; current: () => Promise<boolean> } | undefined> {
  const read = async (): Promise<string | undefined> => {
    const source = resolveSelection(ctx, 'link', linkRef)
    if (!source || ctx.signal.aborted) return
    const tab = (await listTabs(ctx)).find(
      (t) => t.active && t.id === source.tabId && t.sessionId === source.sessionId
    )
    if (
      !tab ||
      tab.status !== 'connected' ||
      (ctx.connectionId && tab.connectionId !== ctx.connectionId)
    )
      return
    const result = (await ctx.ui({
      type: 'terminal',
      action: 'link',
      runId: ctx.runId,
      ...source
    })) as AiTerminalUiResult
    if (
      ctx.signal.aborted ||
      !result?.ok ||
      result.sensitive ||
      typeof result.url !== 'string' ||
      result.url.length > 2048 ||
      !/^https?:\/\//i.test(result.url) ||
      /[\s\p{Cc}\p{Bidi_Control}\\]/u.test(result.url)
    )
      return
    const parsed = URL.parse(result.url)
    if (parsed && !parsed.username && !parsed.password) return parsed.href
    return
  }
  const url = await read()
  return url ? { url, current: async () => (await read()) === url } : undefined
}

export function terminalExtensions(service: TerminalAccess): {
  view: Record<string, Action>
  input: Record<string, Action>
} {
  type Handler = (ctx: ActionContext, target: BoundTerminal, args: Args) => Promise<ActionResult>
  function bound(run: Handler): Action['run'] {
    return async (ctx, args) => {
      const target = await bindTerminal(ctx, service, args.terminalRef)
      if (!('tab' in target)) return target
      if (!target.tab.active) return busy()
      return run(ctx, target, args)
    }
  }
  return {
    view: {
      scroll: {
        title: '滚动本地视窗，行号从 1 开始',
        access: 'ui',
        fields: {
          ...field,
          to: choice('top', 'bottom', 'line', 'relative'),
          value: integer(-1_000_000, 1_000_000)
        },
        required: ['terminalRef', 'to'],
        run: bound(async (_ctx, target, args) => {
          const to = args.to as 'top' | 'bottom' | 'relative' | 'line'
          const value = args.value as number | undefined
          if (
            (to === 'line' || to === 'relative') !== (value !== undefined) ||
            (to === 'line' && Number(value) < 1)
          )
            return invalid()
          const view = await target.view({ action: 'scroll', to, value })
          if (!view.ok || view.sensitive) return localResult(view, '')
          return ok('已滚动终端视窗', { viewportLine: view.viewportLine })
        })
      },
      select: {
        title: '选择终端文字或引用当前选区，仅返回引用',
        access: 'ui',
        fields: {
          ...field,
          mode: choice('current', 'range', 'all', 'clear'),
          range: object({ start: integer(1, 1_000_000), end: integer(1, 1_000_000) }, [
            'start',
            'end'
          ])
        },
        required: ['terminalRef', 'mode'],
        run: bound(async (ctx, target, args) => {
          const mode = args.mode as 'current' | 'range' | 'all' | 'clear'
          const range = args.range as { start: number; end: number } | undefined
          if ((mode === 'range') !== !!range || (range && range.end < range.start)) return invalid()
          const view = await target.view({ action: 'select', mode, range })
          if (!view.ok || view.sensitive) return localResult(view, '')
          if (mode === 'clear') return ok('已清空选区')
          return ok('已定位终端选区，内容仅在本机可见', selectionRefs(ctx, target, view))
        })
      },
      copy: {
        title: '在本机确认并复制终端选区',
        access: 'local',
        fields: { ...field, selectionRef: ref },
        required: ['terminalRef', 'selectionRef'],
        run: bound(async (ctx, target, args) => {
          const selection = resolveSelection(ctx, 'selection', args.selectionRef)
          if (
            !selection ||
            selection.tabId !== target.tab.id ||
            selection.sessionId !== target.tab.sessionId
          )
            return stale()
          ctx.progress('等待确认复制到本机剪贴板', target.label)
          return localResult(
            await target.view({
              action: 'copy',
              selectionId: selection.selectionId,
              label: target.label
            }),
            '已复制到本机剪贴板'
          )
        })
      },
      clear: {
        title: '清除当前终端本地滚屏记录',
        access: 'confirm',
        fields: field,
        required: ['terminalRef'],
        run: bound(async (ctx, target) => {
          const state = await target.view({ action: 'status' })
          if (!state.ok || !state.active || state.sensitive || state.buffer !== 'normal')
            return busy()
          await ctx.ask({
            kind: 'approve',
            title: '清除终端滚屏记录？',
            description:
              target.label + '\n已显示的历史内容将被清除，保留当前行。不会给服务器发送命令。',
            confirmText: '清除滚屏'
          })
          await ctx.checkpoint()
          if (!target.current()) return denyTarget()
          return localResult(await target.view({ action: 'clear' }), '已清除本地滚屏记录')
        })
      },
      retry: {
        title: '在对应错误状态下重试 GPU 或终端渲染',
        access: 'ui',
        fields: { tabRef: ref, component: choice('gpu', 'renderer') },
        required: ['tabRef', 'component'],
        run: async (ctx, args) => {
          const tabId = ctx.refs.resolve('tab', args.tabRef)
          if (!tabId || (ctx.tabId && ctx.tabId !== tabId)) return denyTarget()
          const tab = (await listTabs(ctx)).find((t) => t.id === tabId && t.active)
          if (
            !tab ||
            tab.status !== 'connected' ||
            (ctx.tabSessionId && ctx.tabSessionId !== tab.sessionId) ||
            (ctx.connectionId && ctx.connectionId !== tab.connectionId)
          )
            return denyTarget()
          const current = service.describeSession(tab.sessionId)
          if (
            !current?.connected ||
            current.connectionId !== tab.connectionId ||
            ctx.bindTerminal?.(tab.sessionId, tab.id, tab.title) === false
          )
            return denyTarget()
          const result = await ctx.ui({
            type: 'terminal',
            action: 'retry',
            tabId,
            sessionId: tab.sessionId,
            runId: ctx.runId,
            component: args.component as 'gpu' | 'renderer'
          })
          if (!result || typeof result !== 'object' || !('ok' in result)) return denyTarget()
          return localResult(result as AiTerminalUiResult, '已请求重新渲染')
        }
      }
    },
    input: {
      key: {
        title: '发送一个编辑按键后交还用户，回车由用户手工提交',
        access: 'confirm',
        fields: { ...field, key: choice(...TERMINAL_KEYS), count: integer(1, 10) },
        required: ['terminalRef', 'key'],
        run: bound(async (ctx, target, args) => {
          const key = args.key as TerminalKey
          const count = Number(args.count ?? 1)
          if (key === 'Enter') return denied('无法可靠核实待提交行，请在终端手动按回车。')
          if (count > 1 && !key.startsWith('Arrow')) return invalid()
          if (!service.keyTask || !(await canWrite(ctx, target))) return busy()
          await ctx.ask({
            kind: 'approve',
            title: '发送终端按键？',
            description:
              target.label + '\n按键可能改变当前输入和调出历史记录。发送后由你继续操作。',
            detail: key + ' × ' + count,
            confirmText: '发送按键'
          })
          if (!(await canWrite(ctx, target)) || !service.keyTask(target.tab.sessionId, key, count))
            return busy()
          return ok('按键已发送，终端交由用户操作')
        })
      },
      paste: {
        title: '在本机核对并粘贴剪贴板或选区，原文不发送给模型',
        access: 'local',
        fields: { ...field, source: choice('local_clipboard', 'approved_text'), textRef: ref },
        required: ['terminalRef', 'source'],
        run: bound(async (ctx, target, args) => {
          if ((args.source === 'approved_text') !== !!args.textRef) return invalid()
          const selection = args.textRef ? resolveSelection(ctx, 'text', args.textRef) : undefined
          if (
            args.textRef &&
            (!selection ||
              selection.tabId !== target.tab.id ||
              selection.sessionId !== target.tab.sessionId)
          )
            return stale()
          if (!target.shell || !(await canWrite(ctx, target))) return busy()
          if (!selection) {
            await ctx.ask({
              kind: 'approve',
              title: '在本机预览剪贴板？',
              description:
                target.label + '\n允许 MeSSH 在本机读取剪贴板文本。核对原文并再次确认后才会粘贴。',
              confirmText: '读取并预览'
            })
            if (!(await canWrite(ctx, target))) return busy()
          }
          ctx.progress('等待在终端窗口核对粘贴内容', target.label)
          const ready = await target.view({
            action: 'prepare_paste',
            selectionId: selection?.selectionId,
            label: target.label
          })
          if (!ready.ok || ready.sensitive) return localResult(ready, '')
          if (!ready.pasteId || !(await canWrite(ctx, target))) return busy()
          target.shell.takeOver()
          return localResult(
            await target.view({ action: 'paste', pasteId: ready.pasteId }),
            '已按用户确认粘贴，终端交由用户操作'
          )
        })
      }
    }
  }
}
