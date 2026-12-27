import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type { BrowserWindow } from 'electron'
import type { AiSftpUiCommand, AiSftpView } from '../../../shared/ai-sftp'
import type { ConnectionSummary, ConnectResult } from '../../../shared/store'
import type { SSHService, SftpFileItem, SessionDescription } from '../../services/ssh.service'
import type { StoreService } from '../../services/store.service'
import { transferBusy } from '../../services/sftp-transfer'
import { cleanText, redactSecrets } from '../privacy'
import type { ActionContext, ActionResult } from './registry'
import { destination } from './tabs'
import type { TerminalAccess } from './terminal-target'

export type FilesRole = 'files' | 'main'
export type FilePort = Pick<
  SSHService,
  | 'sftpHome'
  | 'sftpList'
  | 'sftpMkdir'
  | 'sftpDelete'
  | 'sftpUpload'
  | 'sftpDownload'
  | 'sftpToken'
  | 'sftpDisconnect'
  | 'sftpRealpath'
  | 'describeSession'
  | 'disconnect'
>
export interface SftpAccess {
  store: Pick<StoreService, 'getConnectionSummary' | 'getConnections'>
  main: FilePort & TerminalAccess
  files: FilePort
  window: (role: FilesRole) => BrowserWindow | null
  openFiles: () => Promise<void>
  login: (
    target: ConnectionSummary,
    id: string,
    signal: AbortSignal,
    onStage: (message: string) => void
  ) => Promise<ConnectResult>
}

const messages = {
  BINDING_EXPIRED: '文件连接、窗口或目录已变化，请重新打开并核对。',
  TRANSFER_BUSY: '此连接正在传输文件，请等待完成。',
  INVALID_ARGUMENT: '文件操作参数无效，请核对目标和路径。',
  UNSAFE_PATH: '路径不明确，或包含链接、特殊条目或无效文件名，请手动确认。',
  SFTP_UNAVAILABLE: '无法打开或读取该目录，请检查连接及目录权限。',
  WRITE_UNKNOWN: '远端未返回完整结果，请先核对实际状态，勿重复操作。',
  ENTRY_CHANGED: '目标文件、目录或本机选择已变化，请重新核对。',
  WINDOW_BUSY: '文件窗口已有其它连接，请先使用切换会话操作。',
  NO_SELECTION: '未选择文件，已取消。',
  LOCAL_UNAVAILABLE: '本机文件不可用，请检查文件类型及访问权限。',
  TRANSFER_UNKNOWN: '传输已中止，远端文件可能不完整，请先核对，勿重复提交。'
}
export class FileError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code])
  }
}
export function fileFailure(error: unknown): ActionResult {
  if (!(error instanceof FileError)) throw error
  return {
    status:
      error.code === 'NO_SELECTION'
        ? 'cancelled'
        : error.code === 'TRANSFER_UNKNOWN' || error.code === 'WRITE_UNKNOWN'
          ? 'unknown'
          : ['BINDING_EXPIRED', 'ENTRY_CHANGED', 'UNSAFE_PATH'].includes(error.code)
            ? 'denied'
            : 'failed',
    summary: error.message,
    errorCode: error.code
  }
}

export interface FileView {
  id: string
  role: FilesRole
  windowId: number
  channel: symbol
  target: SessionDescription
  panel: AiSftpView
  home: string
  tabId?: string
  entries: Map<string, SftpFileItem>
}

export const service = (access: SftpAccess, view: FileView): FilePort => access[view.role]
export const caption = (view: FileView): string => cleanText(destination(view.target))

export function validName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name !== '.' &&
    name !== '..' &&
    name.length > 0 &&
    name.length <= 255 &&
    name.isWellFormed() &&
    !/[\\/\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(name)
  )
}

export function remotePath(view: Pick<FileView, 'home' | 'panel'>, input: unknown): string {
  if (typeof input !== 'string' || !input || input.length > 4096 || input.startsWith('//'))
    throw new FileError('UNSAFE_PATH')
  const path = input === '~' || input.startsWith('~/') ? view.home + input.slice(1) : input
  if (path.split('/').some((part) => part !== '' && part !== '.' && !validName(part)))
    throw new FileError('UNSAFE_PATH')
  const absolute = posix.resolve(view.panel.path, path)
  if (absolute.length > 4096) throw new FileError('UNSAFE_PATH')
  return absolute
}

export function visiblePath(view: FileView, path: string): string {
  if (path === view.home) return '~'
  return redactSecrets(path.startsWith(view.home + '/') ? '~' + path.slice(view.home.length) : path)
}

export function entryType(item: SftpFileItem): 'file' | 'directory' | 'other' {
  const bits = item.permissions === undefined ? 0 : item.permissions & 0o170000
  if (bits === 0o040000 && item.isDirectory) return 'directory'
  if (bits === 0o100000 && !item.isDirectory) return 'file'
  return 'other'
}

export function sameEntry(
  old: SftpFileItem | undefined,
  current: SftpFileItem | undefined
): boolean {
  if (!old || !current) return old === current
  return (
    old.path === current.path &&
    old.name === current.name &&
    old.size === current.size &&
    old.modifyTime === current.modifyTime &&
    old.permissions === current.permissions &&
    old.isDirectory === current.isDirectory
  )
}

export function panelState(input: unknown, sessionId: string): AiSftpView {
  const view = input as AiSftpView | undefined
  if (
    !view ||
    view.sessionId !== sessionId ||
    !view.viewId ||
    typeof view.viewId !== 'string' ||
    !Number.isSafeInteger(view.revision) ||
    view.busy !== false ||
    typeof view.path !== 'string' ||
    !view.path.startsWith('/') ||
    view.path !== remotePath({ home: '/', panel: view }, view.path)
  )
    throw new FileError('BINDING_EXPIRED')
  return {
    sessionId,
    viewId: view.viewId,
    path: view.path,
    revision: view.revision,
    busy: false,
    hidden: !!view.hidden
  }
}

export function current(access: SftpAccess, view: FileView): boolean {
  const win = access.window(view.role)
  const port = service(access, view)
  const live = port.describeSession(view.panel.sessionId)
  return (
    !!win &&
    !win.isDestroyed() &&
    win.id === view.windowId &&
    !!live?.connected &&
    live.connectionId === view.target.connectionId &&
    live.host === view.target.host &&
    live.port === view.target.port &&
    live.username === view.target.username &&
    view.channel === port.sftpToken(view.panel.sessionId)
  )
}

export async function ui(
  ctx: ActionContext,
  role: FilesRole,
  command: AiSftpUiCommand
): Promise<unknown> {
  try {
    return await ctx.ui(command, role, 25_000)
  } catch (error) {
    if (ctx.signal.aborted) throw error
    throw new FileError('BINDING_EXPIRED')
  }
}

export async function verify(
  access: SftpAccess,
  ctx: ActionContext,
  view: FileView,
  allowHidden = false
): Promise<void> {
  await ctx.checkpoint()
  ctx.signal.throwIfAborted()
  const snapshot = view.panel
  if (
    !current(access, view) ||
    (ctx.connectionId && ctx.connectionId !== view.target.connectionId) ||
    (ctx.tabId && ctx.tabId !== view.tabId) ||
    (ctx.tabSessionId && ctx.tabSessionId !== snapshot.sessionId)
  ) {
    throw new FileError('BINDING_EXPIRED')
  }
  const fresh = panelState(
    await ui(ctx, view.role, { type: 'sftp', action: 'snapshot', sessionId: snapshot.sessionId }),
    snapshot.sessionId
  )
  await ctx.checkpoint()
  ctx.signal.throwIfAborted()
  if (
    !current(access, view) ||
    snapshot !== view.panel ||
    fresh.viewId !== snapshot.viewId ||
    fresh.path !== snapshot.path ||
    fresh.revision !== snapshot.revision ||
    (!allowHidden && fresh.hidden)
  )
    throw new FileError('BINDING_EXPIRED')
}

export function ensureIdle(access: SftpAccess, view: FileView): void {
  if (transferBusy(service(access, view), view.panel.sessionId))
    throw new FileError('TRANSFER_BUSY')
}

/** 即使对端不再响应，也能停止等待。写入发出后超时或掉线不可当成未执行。 */
export async function requestFile<T>(
  ctx: ActionContext,
  request: () => Promise<T>,
  write = false
): Promise<T> {
  ctx.signal.throwIfAborted()
  const stopped = Promise.withResolvers<never>()
  const cancel = (): void =>
    stopped.reject(new FileError(write ? 'WRITE_UNKNOWN' : 'SFTP_UNAVAILABLE'))
  const timer = setTimeout(cancel, 20_000)
  ctx.signal.addEventListener('abort', cancel, { once: true })
  try {
    return await Promise.race([request(), stopped.promise])
  } catch {
    if (!write) ctx.signal.throwIfAborted()
    throw new FileError(write ? 'WRITE_UNKNOWN' : 'SFTP_UNAVAILABLE')
  } finally {
    clearTimeout(timer)
    ctx.signal.removeEventListener('abort', cancel)
  }
}

export async function canonical(
  access: SftpAccess,
  ctx: ActionContext,
  view: FileView,
  path: string
): Promise<void> {
  if (!current(access, view)) throw new FileError('BINDING_EXPIRED')
  const resolved = await requestFile(ctx, () =>
    service(access, view).sftpRealpath(view.panel.sessionId, path)
  )
  ctx.signal.throwIfAborted()
  if (!current(access, view)) throw new FileError('BINDING_EXPIRED')
  if (!resolved) throw new FileError('SFTP_UNAVAILABLE')
  if (resolved !== path) throw new FileError('UNSAFE_PATH')
}

export async function directory(
  access: SftpAccess,
  ctx: ActionContext,
  view: FileView,
  path: string
): Promise<Map<string, SftpFileItem>> {
  await canonical(access, ctx, view, path)
  const result = await requestFile(ctx, () =>
    service(access, view).sftpList(view.panel.sessionId, path)
  )
  ctx.signal.throwIfAborted()
  if (!current(access, view)) throw new FileError('BINDING_EXPIRED')
  if (!result.success || !result.data) throw new FileError('SFTP_UNAVAILABLE')
  const entries = new Map<string, SftpFileItem>()
  for (const item of result.data) {
    if (item.name === '.' || item.name === '..') continue
    if (
      !validName(item.name) ||
      item.path !== posix.join(path, item.name) ||
      entries.has(item.name)
    )
      throw new FileError('UNSAFE_PATH')
    entries.set(item.name, item)
  }
  return entries
}

export function rememberEntry(ctx: ActionContext, view: FileView, entry: SftpFileItem): string {
  if (view.entries.size >= 128) view.entries.delete(view.entries.keys().next().value!)
  const id = randomUUID()
  view.entries.set(id, entry)
  return ctx.refs.bind('file-entry', id)
}

export function resolveEntry(ctx: ActionContext, view: FileView, ref: unknown): SftpFileItem {
  const id = ctx.refs.resolve('file-entry', ref)
  const item = id && view.entries.get(id)
  if (!item) throw new FileError('BINDING_EXPIRED')
  if (entryType(item) === 'other') throw new FileError('UNSAFE_PATH')
  return item
}

/** 用户移动到了其他目录时，禁止迟到的刷新把界面切回去。 */
export async function navigate(
  access: SftpAccess,
  ctx: ActionContext,
  view: FileView,
  path: string
): Promise<void> {
  await canonical(access, ctx, view, path)
  await verify(access, ctx, view)
  const before = view.panel
  const next = panelState(
    await ui(ctx, view.role, { type: 'sftp', action: 'navigate', view: before, path }),
    before.sessionId
  )
  if (
    !current(access, view) ||
    next.viewId !== before.viewId ||
    next.path !== path ||
    next.revision <= before.revision
  )
    throw new FileError('BINDING_EXPIRED')
  if (before.path !== path) view.entries.clear()
  view.panel = next
}

export async function refresh(
  access: SftpAccess,
  ctx: ActionContext,
  view: FileView
): Promise<boolean> {
  if (ctx.signal.aborted) return false
  try {
    await navigate(access, ctx, view, view.panel.path)
    return true
  } catch {
    // 操作已完成，刷新失败不能被当成业务失败后重试。
    return false
  }
}
