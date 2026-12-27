import { randomUUID } from 'node:crypto'
import type { ConnectionSummary } from '../../../shared/store'
import { cancelTransfer, transferBusy } from '../../services/sftp-transfer'
import { connectionBinding, confirmTarget, destination } from './tabs'
import { bindTerminal } from './terminal-target'
import { cleanText } from '../privacy'
import { fail, ok, type Args, type ActionResult, type ActionContext } from './registry'
import {
  caption,
  current,
  FileError,
  navigate,
  panelState,
  requestFile,
  remotePath,
  service,
  ui,
  verify,
  visiblePath,
  type FileView,
  type FilesRole,
  type SftpAccess
} from './sftp-scope'

const expired = (): FileError => new FileError('BINDING_EXPIRED')
const cancelled = (): ActionResult => ({ status: 'cancelled', summary: '已取消文件登录' })

export class SftpWindows {
  private readonly views = new Map<string, FileView>()
  private readonly pending = new Map<string, { runId: string; abort: AbortController }>()

  constructor(private readonly access: SftpAccess) {}

  private target(ctx: ActionContext, ref: unknown): ConnectionSummary {
    const id = ctx.refs.resolve('session', ref)
    const item = id && this.access.store.getConnectionSummary(id)
    if (!item || ctx.tabId || (ctx.connectionId && ctx.connectionId !== item.id)) throw expired()
    return item
  }

  async get(ctx: ActionContext, fileRef: unknown, allowHidden = false): Promise<FileView> {
    const id = ctx.refs.resolve('file', fileRef)
    const view = id && this.views.get(id)
    if (!view) throw expired()
    await verify(this.access, ctx, view, allowHidden)
    return view
  }

  private async register(
    ctx: ActionContext,
    role: FilesRole,
    sessionId: string,
    result: unknown,
    path?: unknown,
    tabId?: string
  ): Promise<ActionResult> {
    const panel = panelState(result, sessionId)
    const port = this.access[role]
    const channel = port.sftpToken(sessionId)
    const target = port.describeSession(sessionId)
    const win = this.access.window(role)
    if (!channel || !target?.connected || !target.connectionId || !win || win.isDestroyed())
      throw expired()
    const home = await requestFile(ctx, () => port.sftpHome(sessionId))
    const view: FileView = {
      id: randomUUID(),
      role,
      windowId: win.id,
      channel,
      panel,
      target,
      tabId,
      home,
      entries: new Map()
    }
    if (path !== undefined) await navigate(this.access, ctx, view, remotePath(view, path))
    else await verify(this.access, ctx, view)
    // 同一连接只保留最新视图的引用，不能拿旧文件清单操作新页面。
    for (const [key, previous] of this.views) {
      if (
        !current(this.access, previous) ||
        (previous.role === role && previous.panel.sessionId === sessionId)
      )
        this.views.delete(key)
    }
    if (this.views.size >= 64) this.views.delete(this.views.keys().next().value!)
    this.views.set(view.id, view)
    return ok('文件管理已就绪', {
      fileRef: ctx.refs.bind('file', view.id),
      mode: role === 'files' ? 'window' : 'dock',
      path: visiblePath(view, view.panel.path)
    })
  }

  async open(ctx: ActionContext, args: Args): Promise<ActionResult> {
    if (args.mode === 'dock') {
      if (!args.terminalRef || args.sessionRef || args.wait !== undefined)
        throw new FileError('INVALID_ARGUMENT')
      const terminal = await bindTerminal(ctx, this.access.main, args.terminalRef)
      if (!('tab' in terminal)) return terminal
      const { tab } = terminal
      if (!tab.active && !(await ctx.ui({ type: 'activate', tabId: tab.id }))) throw expired()
      if (!terminal.current()) throw expired()
      const result = await ui(ctx, 'main', {
        type: 'sftp',
        action: 'dock',
        sessionId: tab.sessionId
      })
      if (!terminal.current()) throw expired()
      return this.register(ctx, 'main', tab.sessionId, result, args.path, tab.id)
    }
    if (ctx.tabId) throw expired()
    if (
      args.terminalRef ||
      (!args.sessionRef && (args.wait !== undefined || args.path !== undefined))
    )
      throw new FileError('INVALID_ARGUMENT')
    const target = args.sessionRef ? this.target(ctx, args.sessionRef) : undefined
    await this.access.openFiles()
    const state = await ui(ctx, 'files', { type: 'sftp', action: 'state' })
    if (!state || typeof state !== 'object' || !('sessionId' in state)) throw expired()
    if (state.sessionId !== null) {
      const id = state.sessionId
      if (typeof id !== 'string' || this.pending.size) throw new FileError('WINDOW_BUSY')
      const actual = this.access.files.describeSession(id)
      if (
        !actual?.connected ||
        !actual.connectionId ||
        (target &&
          (target.id !== actual.connectionId ||
            target.host !== actual.host ||
            target.port !== actual.port ||
            (target.username && target.username !== actual.username)))
      )
        throw new FileError('WINDOW_BUSY')
      const result = await ui(ctx, 'files', { type: 'sftp', action: 'snapshot', sessionId: id })
      return this.register(ctx, 'files', id, result, args.path)
    }
    if (!target) {
      if (args.path !== undefined) throw new FileError('INVALID_ARGUMENT')
      return ok('已打开文件会话选择器', { needsSelection: true })
    }
    if (
      !(await confirmTarget(ctx, target, {
        all: () => this.access.store.getConnections(),
        get: (id) => this.access.store.getConnectionSummary(id)
      }))
    )
      throw expired()
    return this.start(ctx, target, args)
  }

  private async start(
    ctx: ActionContext,
    target: ConnectionSummary,
    args: Args
  ): Promise<ActionResult> {
    if (this.pending.size) throw new FileError('WINDOW_BUSY')
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, ctx.signal])
    const id = randomUUID()
    const win = this.access.window('files')
    if (!win || win.isDestroyed()) throw expired()
    const label = cleanText(target.name + ' · ' + destination(target))
    const join = async (): Promise<ActionResult> => {
      let attached = false
      try {
        signal.throwIfAborted()
        win.show()
        win.focus()
        const result = await this.access.login(target, id, signal, (text) => {
          if (!signal.aborted) ctx.progress(text, label)
        })
        if (signal.aborted || result.cancelled) return cancelled()
        if (!result.success)
          return fail('文件连接未完成，请检查登录信息或主机信任。', 'LOGIN_FAILED')
        await ctx.checkpoint()
        if (signal.aborted || this.access.window('files') !== win) return cancelled()
        const live = this.access.files.describeSession(id)
        if (
          !live?.connected ||
          live.connectionId !== target.id ||
          live.host !== target.host ||
          live.port !== target.port
        )
          throw expired()
        // 已认证后只挂载文件窗口，不调用 openShell，不产生第二次登录。
        this.pending.delete(id)
        const panel = await ui(ctx, 'files', {
          type: 'sftp',
          action: 'attach',
          sessionId: id,
          label
        })
        if (!panel) throw new FileError('SFTP_UNAVAILABLE')
        attached = true
        const opened = await this.register(ctx, 'files', id, panel, args.path)
        return { ...opened, detail: result.warning }
      } finally {
        this.pending.delete(id)
        ctx.refs.revoke('sftp-attempt', id)
        if (!attached) this.access.files.disconnect(id)
      }
    }
    this.pending.set(id, { runId: ctx.runId, abort })
    if (args.wait !== false) return join()
    const attemptRef = ctx.refs.bind('sftp-attempt', id)
    ctx.onFinish(() => this.pending.get(id)?.abort.abort())
    void join().catch(() => {})
    return ok('文件登录已开始。可用相同目标再次打开以取得文件引用，任务结束将取消未完成的登录。', {
      attemptRef
    })
  }

  cancel(ctx: ActionContext, args: Args): ActionResult {
    const id = ctx.refs.resolve('sftp-attempt', args.attemptRef)
    const attempt = id && this.pending.get(id)
    if (!attempt || attempt.runId !== ctx.runId || attempt.abort.signal.aborted) throw expired()
    attempt.abort.abort()
    return ok('已取消该文件连接尝试')
  }

  async switch(ctx: ActionContext, view: FileView, args: Args): Promise<ActionResult> {
    if (view.role !== 'files' || this.pending.size) throw new FileError('INVALID_ARGUMENT')
    const next = args.sessionRef ? this.target(ctx, args.sessionRef) : undefined
    await this.release(ctx, view, true, next)
    if (!next) return ok('已返回文件会话选择器', { needsSelection: true })
    return this.start(ctx, next, args)
  }

  async close(ctx: ActionContext, view: FileView, args: Args): Promise<ActionResult> {
    if (args.mode === 'hide') {
      if (view.role === 'files') this.access.window(view.role)?.hide()
      else if (!(await ui(ctx, view.role, { type: 'sftp', action: 'hide', view: view.panel })))
        throw expired()
      return ok('已收起文件管理，保留连接和当前目录')
    }
    await this.release(ctx, view, false)
    return ok('文件管理已关闭，终端连接保持原状')
  }

  private async release(
    ctx: ActionContext,
    view: FileView,
    switching: boolean,
    next?: ConnectionSummary
  ): Promise<void> {
    const port = service(this.access, view)
    const id = view.panel.sessionId
    const busy = transferBusy(port, id)
    const expected = connectionBinding(next)
    const title = switching ? '切换文件会话' : '关闭文件管理'
    await ctx.ask({
      kind: 'approve',
      title,
      description:
        caption(view) +
        ' · 将断开此文件连接，保留 SSH 终端。' +
        (busy ? '正在传输文件，中断可能留下不完整文件。' : ''),
      detail: next ? '将连接 ' + cleanText(next.name + ' · ' + destination(next)) : undefined,
      confirmText: title
    })
    await verify(this.access, ctx, view, true)
    if (next && expected !== connectionBinding(this.access.store.getConnectionSummary(next.id)))
      throw expired()
    if (!busy && transferBusy(port, id)) throw new FileError('TRANSFER_BUSY')
    if (busy) cancelTransfer(port, id)
    const win = this.access.window(view.role)
    if (
      !(await ui(ctx, view.role, {
        type: 'sftp',
        action: switching ? 'release' : 'close',
        view: view.panel
      }))
    )
      throw expired()
    this.views.delete(view.id)
    ctx.refs.revoke('file', view.id)
    if (view.role === 'files') {
      if (current(this.access, view)) port.disconnect(id)
      if (!switching && win && !win.isDestroyed() && this.access.window('files') === win)
        win.close()
    }
  }
}
