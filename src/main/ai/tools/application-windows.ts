import { screen, type BrowserWindow, type Rectangle } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'
import type { WindowRole } from '../../../shared/store'
import type { AiPage, AiSection } from '../../../shared/ai'
import {
  DIALOG_ACTIONS,
  FIELD_ACTIONS,
  WINDOW_ACTIONS,
  type ApplicationSurface
} from '../../../shared/ai-application'
import {
  choice,
  denyTarget,
  denied,
  fail,
  flag,
  integer,
  object,
  ok,
  str,
  type ActionContext,
  type Action,
  type Args,
  type ActionResult
} from './registry'
import type { ApplicationAccess } from './application'
import { resolveSelectedLink } from './terminal-extra'

const roles: WindowRole[] = ['main', 'manager', 'files', 'editor']
const titles: Record<WindowRole, string> = {
  main: 'MeSSH 主窗口',
  manager: '会话管理窗口',
  files: '文件管理窗口',
  editor: '会话编辑窗口'
}
const reference = str(64)
const x = integer(-100000, 100000)
const point = object({ x, y: x }, ['x', 'y'])
const size = integer(1, 16384)
const invalid = (): ActionResult => fail('请核对操作与参数。', 'INVALID_ARGUMENT')
const validToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)

interface Target {
  role: WindowRole
  win: BrowserWindow
}

function target(app: ApplicationAccess, role: WindowRole): Target | undefined {
  const win = app.window?.(role)
  if (win && !win.isDestroyed()) return { role, win }
  return undefined
}
function byId(app: ApplicationAccess, id?: string): Target | undefined {
  if (!id) return
  return roles.map((r) => target(app, r)).find((t) => t && String(t.win.id) === id)
}
function describe(ctx: ActionContext, { role, win }: Target): Args {
  const { width, height } = win.getBounds()
  return {
    windowRef: ctx.refs.bind('window', String(win.id)),
    role,
    visible: win.isVisible(),
    minimized: win.isMinimized(),
    maximized: win.isMaximized(),
    fullscreen: win.isFullScreen(),
    width,
    height
  }
}

async function inspect(
  ctx: ActionContext,
  app: ApplicationAccess,
  t: Target,
  waitForSettings = false
): Promise<ApplicationSurface | undefined> {
  const value = await ctx.ui(
    { type: 'application', action: 'inspect', waitForSettings },
    t.role,
    3000
  )
  if (!value || typeof value !== 'object' || target(app, t.role)?.win !== t.win) return
  const result = value as ApplicationSurface
  if (typeof result.blocked !== 'boolean' || typeof result.transfer !== 'boolean') return
  return result
}

export async function appState(
  app: ApplicationAccess,
  ctx: ActionContext,
  include: string[]
): Promise<Args> {
  const values: Args = { version: app.version, platform: app.platform }
  if (include.some((key) => key === 'activeTab' || key === 'panels')) {
    const view = (await ctx.ui({ type: 'state' })) as Args
    const status = (view?.activeTab as Args | undefined)?.status
    const panels = view?.panels as Args | undefined
    values.activeTab =
      typeof status === 'string' &&
      ['connecting', 'connected', 'reconnecting', 'disconnected'].includes(status)
        ? { status }
        : null
    values.panels = { ai: panels?.ai === true, sftp: panels?.sftp === true }
  }
  const windows: Args[] = []
  const dialogs: Args[] = []
  const fields: Args[] = []
  if (include.some((key) => ['windows', 'dialogs', 'fields'].includes(key))) {
    for (const role of roles) {
      const t = target(app, role)
      if (!t) continue
      const meta = describe(ctx, t)
      windows.push(meta)
      if (!include.includes('dialogs') && !include.includes('fields')) continue
      const info = await inspect(ctx, app, t).catch(() => undefined)
      if (!info || info.blocked) continue
      const location = { role, windowRef: meta.windowRef }
      if (validToken(info.dialog?.id) && role === 'main') {
        const id = t.win.id + ':' + info.dialog.id
        if (ctx.isAuthorized('dialog', id))
          dialogs.push({ ...location, dialogRef: ctx.refs.bind('dialog', id), kind: 'settings' })
      }
      const kind = role === 'editor' ? 'sessionName' : 'sessionSearch'
      if (role !== 'main' && info.field?.kind === kind && validToken(info.field.id))
        fields.push({
          ...location,
          kind,
          fieldRef: ctx.refs.bind('field', t.win.id + ':' + info.field.id)
        })
    }
  }
  Object.assign(values, { windows, dialogs, fields })
  return Object.fromEntries(include.map((key) => [key, values[key]]))
}

export async function openPage(
  app: ApplicationAccess,
  ctx: ActionContext,
  args: Args
): Promise<ActionResult> {
  const { page, section, sessionRef, groupRef } = args
  if (
    (section && page !== 'settings') ||
    ((sessionRef || groupRef) && page !== 'editor') ||
    (sessionRef && groupRef)
  )
    return invalid()
  if (sessionRef || groupRef) {
    const editingId = ctx.refs.resolve('session', sessionRef)
    const groupId = ctx.refs.resolve('group', groupRef)
    if ((sessionRef && !editingId) || (groupRef && !groupId)) return denyTarget()
    await ctx.checkpoint()
    if (!app.editSession?.({ editingId, groupId })) return denyTarget()
  } else {
    const modal = (page === 'about' || page === 'settings') && section !== 'ai'
    const main = modal ? target(app, 'main') : undefined
    const before = main ? await inspect(ctx, app, main) : undefined
    const opened = await ctx.ui({
      type: 'open',
      page: page as AiPage,
      section: section as AiSection | undefined
    })
    if (opened !== true) return fail('未能打开对应界面')
    if (main && before && !before.blocked && !before.dialog) {
      const after = await inspect(ctx, app, main, true)
      if (after?.dialog && validToken(after.dialog.id) && !after.blocked) {
        const id = main.win.id + ':' + after.dialog.id
        ctx.authorize('dialog', id)
        return ok('已打开设置', { ...describe(ctx, main), dialogRef: ctx.refs.bind('dialog', id) })
      }
    }
  }
  if (app.window && (page === 'manager' || page === 'files' || page === 'editor')) {
    // 窗口由另一条 IPC 创建，等到界面就绪再交付可操作的窗口引用。
    const deadline = Date.now() + 3000
    do {
      const t = target(app, page)
      if (t?.win.isVisible()) return ok('已打开' + titles[page], describe(ctx, t))
      await delay(40, undefined, { signal: ctx.signal })
    } while (Date.now() < deadline)
    return fail('窗口尚未就绪，请先查询应用状态。')
  }
  return ok('已打开所选功能')
}

function setBounds(win: BrowserWindow, bounds: Partial<Rectangle>): void {
  const proposed = { ...win.getBounds(), ...bounds }
  const area = screen.getDisplayMatching(proposed).workArea
  const [minWidth, minHeight] = win.getMinimumSize()
  const width = Math.min(area.width, Math.max(minWidth, proposed.width))
  const height = Math.min(area.height, Math.max(minHeight, proposed.height))
  win.setBounds({
    x: Math.min(area.x + area.width - width, Math.max(area.x, proposed.x)),
    y: Math.min(area.y + area.height - height, Math.max(area.y, proposed.y)),
    width,
    height
  })
}

async function windowAction(
  app: ApplicationAccess,
  ctx: ActionContext,
  args: Args
): Promise<ActionResult> {
  const t = byId(app, ctx.refs.resolve('window', args.windowRef))
  if (!t) return denyTarget()
  const { role, win } = t
  const op = args.operation
  const bounds = args.bounds as Partial<Rectangle> | undefined
  if (
    (op === 'fullscreen') !== (args.enabled !== undefined) ||
    (op === 'move' || op === 'resize') !== (bounds !== undefined)
  )
    return invalid()
  await ctx.checkpoint()
  if (target(app, role)?.win !== win) return denyTarget()
  if (op === 'focus' || op === 'show' || op === 'front' || op === 'restore') {
    if (win.isMinimized()) win.restore()
    if (op === 'restore') {
      if (win.isFullScreen()) win.setFullScreen(false)
      if (win.isMaximized()) win.unmaximize()
    }
    win.show()
    if (op === 'front') win.moveTop()
    win.focus()
  } else {
    const info = await inspect(ctx, app, t)
    if (!info || info.blocked || info.dialog) return denied('请先在目标窗口完成当前对话框。')
    switch (op) {
      case 'minimize':
        win.minimize()
        break
      case 'maximize':
        win.maximize()
        break
      case 'fullscreen':
        if (role !== 'main') return invalid()
        win.setFullScreen(args.enabled as boolean)
        break
      case 'hide':
        // Windows/Linux 没有托盘恢复入口，保留主窗口的任务栏按钮。
        if (role === 'main' && app.platform !== 'darwin') win.minimize()
        else win.hide()
        break
      case 'move':
      case 'resize':
        if (
          !bounds ||
          Object.keys(bounds).length !== 2 ||
          (op === 'move'
            ? bounds.x === undefined || bounds.y === undefined
            : bounds.width === undefined || bounds.height === undefined)
        )
          return invalid()
        if (win.isFullScreen() || win.isMaximized() || win.isMinimized())
          return fail('请先还原窗口，再移动或调整大小。')
        setBounds(win, bounds)
        break
      case 'close':
        if (role !== 'main') {
          await ctx.ask({
            kind: 'approve',
            title: '关闭' + titles[role] + '？',
            description:
              role === 'editor'
                ? '未保存的编辑将丢失。'
                : role === 'files'
                  ? info.transfer
                    ? '正在传输文件，关闭会中断传输并断开文件连接。'
                    : '关闭将断开文件连接，保留终端。'
                  : '已保存的会话和在线终端不受影响。',
            confirmText: '关闭窗口'
          })
          await ctx.checkpoint()
          if (target(app, role)?.win !== win) return denyTarget()
          const fresh = await inspect(ctx, app, t)
          if (!fresh || fresh.blocked || fresh.transfer !== info.transfer) return denyTarget()
        }
        win.close()
        return ok(
          role === 'main' ? '已请求关闭，请在系统对话框中决定。' : '已请求关闭' + titles[role],
          { requested: true }
        )
      default:
        return invalid()
    }
  }
  return ok('已操作' + titles[role], describe(ctx, t))
}

const localClipboard = { copy: '复制', cut: '剪切', paste: '粘贴' }

export function windowActions(app: ApplicationAccess): Record<string, Action> {
  return {
    window: {
      title: '操作应用窗口',
      access: 'ui',
      fields: {
        windowRef: reference,
        operation: choice(...WINDOW_ACTIONS),
        enabled: flag,
        bounds: object({ x, y: x, width: size, height: size })
      },
      required: ['windowRef', 'operation'],
      run: (ctx, args) => windowAction(app, ctx, args)
    },
    dialog: {
      title: '操作本次打开的普通设置弹窗',
      access: 'ui',
      fields: { dialogRef: reference, operation: choice(...DIALOG_ACTIONS), position: point },
      required: ['dialogRef', 'operation'],
      async run(ctx, args) {
        const ref = ctx.refs.resolve('dialog', args.dialogRef)
        const t = target(app, 'main')
        if (!ref || !t || !ref.startsWith(t.win.id + ':') || !ctx.isAuthorized('dialog', ref))
          return denyTarget()
        if ((args.operation === 'move') !== (args.position !== undefined)) return invalid()
        const changed = await ctx.ui({
          type: 'application',
          action: 'dialog',
          id: ref.split(':')[1],
          operation: args.operation as (typeof DIALOG_ACTIONS)[number],
          position: args.position as { x: number; y: number } | undefined
        })
        return changed === true
          ? ok('已操作当前设置窗口')
          : denied('弹窗已关闭、包含未保存的设置或需要本机操作。')
      }
    },
    edit: {
      title: '编辑明确选择的普通文本框',
      access: 'local',
      fields: { fieldRef: reference, operation: choice(...FIELD_ACTIONS) },
      required: ['fieldRef', 'operation'],
      async run(ctx, args) {
        const ref = ctx.refs.resolve('field', args.fieldRef)
        const [windowId, id] = ref?.split(':') ?? []
        const t = byId(app, windowId)
        if (!id || !t || t.role === 'main') return denyTarget()
        const operation = args.operation as (typeof FIELD_ACTIONS)[number]
        const field = t.role === 'editor' ? '会话名称' : '搜索框'
        const clipboard = Object.hasOwn(localClipboard, operation)
        if (clipboard) {
          const name = localClipboard[operation as keyof typeof localClipboard]
          await ctx.ask({
            kind: 'approve',
            title: '在本机' + name,
            description:
              '将聚焦' +
              titles[t.role] +
              '的' +
              field +
              '。请在 30 秒内亲自使用系统快捷键' +
              name +
              '。剪贴板内容不会提交给模型。',
            confirmText: '前往操作'
          })
          await ctx.checkpoint()
        }
        const info = await inspect(ctx, app, t)
        if (!info || info.blocked || info.field?.id !== id) return denyTarget()
        ctx.signal.throwIfAborted()
        t.win.show()
        t.win.focus()
        const applied = await ctx.ui(
          { type: 'application', action: 'edit', id, operation },
          t.role,
          clipboard ? 32000 : 3000
        )
        return applied === true
          ? ok('本机已处理' + field + '操作')
          : fail('输入框已变化或编辑未完成。')
      }
    },
    open_link: {
      title: '核对并打开终端选中的网页链接',
      access: 'local',
      fields: { linkRef: reference },
      required: ['linkRef'],
      async run(ctx, args) {
        const link = await resolveSelectedLink(ctx, args.linkRef)
        if (!link || !app.openExternal) return denyTarget()
        await ctx.ask({
          kind: 'approve',
          title: '打开选中的网页？',
          description: '将使用系统浏览器访问以下地址。请先核对域名及参数。',
          detail: link.url,
          confirmText: '打开网页'
        })
        await ctx.checkpoint()
        if (!(await link.current()) || ctx.signal.aborted) return denyTarget()
        await app.openExternal(link.url)
        return ok('已交给系统浏览器打开。')
      }
    },
    quit: {
      title: '发起应用原生退出确认',
      access: 'local',
      async run(ctx) {
        if (!app.quit) return fail('当前无法请求退出。')
        await ctx.checkpoint()
        app.quit()
        return ok('已请求退出，请在系统对话框中决定。', { requested: true })
      }
    }
  }
}
