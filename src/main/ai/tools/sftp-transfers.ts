import { randomUUID } from 'node:crypto'
import {
  chmod,
  constants,
  copyFile,
  link,
  lstat,
  mkdtemp,
  realpath,
  rename,
  rmdir,
  unlink
} from 'node:fs/promises'
import { dirname, isAbsolute, join, posix } from 'node:path'
import { selectSftpDestination, selectSftpSources } from '../../ipc/sftp.handler'
import { getLocalFileName } from '../../ipc/sftp-path'
import type { SftpFileItem } from '../../services/ssh.service'
import {
  finishTransfer,
  onProgress,
  reserveTransfer,
  type Transfer,
  type TransferOutcome
} from '../../services/sftp-transfer'
import { ok, type ActionContext, type ActionResult, type Args } from './registry'
import {
  canonical,
  caption,
  current,
  directory,
  ensureIdle,
  entryType,
  FileError,
  refresh,
  remotePath,
  resolveEntry,
  sameEntry,
  service,
  ui,
  validName,
  verify,
  type FileView,
  type SftpAccess
} from './sftp-scope'

interface LocalFile {
  path: string
  name: string
  stamp: string
}
interface Selection {
  view: FileView
  runId: string
  destination: string
  files: LocalFile[]
}

/** 文件选择结果仅保存在主进程。确认后复查实际文件，拒绝目录、链接与被替换的条目。 */
async function stamp(path: string): Promise<string | undefined> {
  if (!isAbsolute(path)) throw new FileError('LOCAL_UNAVAILABLE')
  try {
    const s = await lstat(path, { bigint: true })
    if (!s.isFile() || s.isSymbolicLink()) throw new FileError('LOCAL_UNAVAILABLE')
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new FileError('LOCAL_UNAVAILABLE')
  }
}

/** 系统文件选择器不能强制关闭，但取消任务必须立即解除等待且不能消费迟到的选择。 */
async function cancellable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = (): void => reject(new FileError('NO_SELECTION'))
    signal.addEventListener('abort', cancel, { once: true })
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
    if (signal.aborted) cancel()
  })
}

export class SftpTransfers {
  private readonly selections = new Map<string, Selection>()

  constructor(private readonly access: SftpAccess) {}

  private owner(view: FileView): Electron.BrowserWindow {
    const owner = this.access.window(view.role)
    if (!owner || owner.isDestroyed() || owner.id !== view.windowId)
      throw new FileError('BINDING_EXPIRED')
    owner.show()
    owner.focus()
    return owner
  }

  private async sources(
    ctx: ActionContext,
    view: FileView,
    destination: string,
    ref: unknown
  ): Promise<LocalFile[]> {
    if (ref !== undefined) {
      const id = ctx.refs.resolve('file-selection', ref)
      const choice = id && this.selections.get(id)
      if (
        !id ||
        !choice ||
        choice.runId !== ctx.runId ||
        choice.view !== view ||
        choice.destination !== destination
      )
        throw new FileError('BINDING_EXPIRED')
      this.selections.delete(id)
      ctx.refs.revoke('file-selection', id)
      return choice.files
    }
    const paths = await cancellable(selectSftpSources(this.owner(view)), ctx.signal)
    if (!paths.length) throw new FileError('NO_SELECTION')
    if (paths.length > 50) throw new FileError('INVALID_ARGUMENT')
    const names = new Set<string>()
    return Promise.all(
      paths.map(async (path) => {
        const name = getLocalFileName(path)
        if (!validName(name) || names.has(name)) throw new FileError('UNSAFE_PATH')
        names.add(name)
        const state = await stamp(path)
        if (!state) throw new FileError('LOCAL_UNAVAILABLE')
        return { name, path, stamp: state }
      })
    )
  }

  /** 只在已批准的传输真正开始后占用通道。中断限于本次文件子系统，终端保持在线。 */
  private start(
    ctx: ActionContext,
    view: FileView,
    direction: Transfer['direction'],
    count: number,
    wait: boolean,
    run: (transfer: Transfer, signal: AbortSignal) => Promise<void>
  ): Promise<ActionResult> | ActionResult {
    const port = service(this.access, view)
    const id = view.panel.sessionId
    const transfer = reserveTransfer(port, id, direction)
    if (!transfer) throw new FileError('TRANSFER_BUSY')
    transfer.count = count
    const transferRef = ctx.refs.bind('transfer', transfer.id)
    const complete = async (): Promise<ActionResult> => {
      const signal = AbortSignal.any([
        ctx.signal,
        transfer.abort.signal,
        AbortSignal.timeout(600_000)
      ])
      const stop = (): void => {
        if (transfer.state === 'running' && current(this.access, view)) port.sftpDisconnect(id)
      }
      signal.addEventListener('abort', stop, { once: true })
      let state: TransferOutcome = 'ok'
      let error: FileError | undefined
      try {
        await run(transfer, signal)
      } catch (cause) {
        error = cause instanceof FileError ? cause : undefined
        state = transfer.completed ? 'partial' : signal.aborted ? 'cancelled' : 'failed'
        if (direction === 'upload' && transfer.state === 'running') {
          error = new FileError('TRANSFER_UNKNOWN')
          if (!transfer.completed) state = 'unknown'
        }
      } finally {
        signal.removeEventListener('abort', stop)
      }
      if (!ctx.signal.aborted && current(this.access, view)) {
        if (direction === 'upload' && transfer.completed) await refresh(this.access, ctx, view)
        await ui(ctx, view.role, { type: 'sftp', action: 'settled', sessionId: id }).catch(() => {})
      }
      finishTransfer(transfer, state)
      const summary = direction === 'upload' ? '上传' : '下载'
      return {
        status: state,
        summary:
          summary +
          '完成 ' +
          transfer.completed +
          '/' +
          count +
          ' 项。' +
          (error?.message ?? (state === 'ok' ? '' : '请检查文件和目标。')),
        errorCode: error?.code,
        data: { transferRef, count, completed: transfer.completed }
      }
    }
    const completion = complete()
    if (wait) return completion
    return { ...ok('传输已开始，可查询进度。', { transferRef, state: 'running' }), completion }
  }

  async upload(ctx: ActionContext, view: FileView, args: Args): Promise<ActionResult> {
    if (args.selectOnly && (args.selectionRef || args.wait !== undefined))
      throw new FileError('INVALID_ARGUMENT')
    const destination = remotePath(view, args.destination)
    const port = service(this.access, view)
    ensureIdle(this.access, view)
    const files = await this.sources(ctx, view, destination, args.selectionRef)
    await verify(this.access, ctx, view)
    if (args.selectOnly) {
      const id = randomUUID()
      this.selections.set(id, { view, runId: ctx.runId, destination, files })
      ctx.onFinish(() => {
        this.selections.delete(id)
        ctx.refs.revoke('file-selection', id)
      })
      return ok('已选择本地文件，尚未上传。', {
        selectionRef: ctx.refs.bind('file-selection', id),
        count: files.length
      })
    }
    const existing = await directory(this.access, ctx, view, destination)
    const items = files.map((file, i) => {
      const prior = existing.get(file.name)
      if (prior && entryType(prior) !== 'file') throw new FileError('UNSAFE_PATH')
      return {
        id: String(i),
        label: file.path,
        description: (prior ? '将覆盖　' : '将新建　') + posix.join(destination, file.name)
      }
    })
    const batch = items.length > 1
    const selected = await ctx.ask({
      kind: batch ? 'batch' : 'approve',
      title: '上传文件',
      description: caption(view) + ' · 核对本机来源与远端位置。文件内容不会发送给模型。',
      ...(batch ? { items } : { detail: items[0].label + '\n' + items[0].description }),
      confirmText: '上传'
    })
    const plan = files.filter((_file, i) => !batch || selected.includes(String(i)))
    if (!plan.length) throw new FileError('NO_SELECTION')
    await verify(this.access, ctx, view)
    return this.start(
      ctx,
      view,
      'upload',
      plan.length,
      args.wait !== false,
      async (transfer, signal) => {
        const check = async (file: LocalFile, all: Map<string, SftpFileItem>): Promise<void> => {
          const prior = existing.get(file.name)
          if (!sameEntry(prior, all.get(file.name)) || file.stamp !== (await stamp(file.path)))
            throw new FileError('ENTRY_CHANGED')
          if (prior) await canonical(this.access, ctx, view, prior.path)
        }
        const latest = await directory(this.access, ctx, view, destination)
        for (const file of plan) await check(file, latest)
        for (const file of plan) {
          if (batch) await check(file, await directory(this.access, ctx, view, destination))
          await verify(this.access, ctx, view)
          signal.throwIfAborted()
          const remote = posix.join(destination, file.name)
          ctx.progress('正在上传 ' + (transfer.completed + 1) + '/' + plan.length, caption(view))
          const result = await cancellable(
            port.sftpUpload(
              view.panel.sessionId,
              file.path,
              remote,
              file.name,
              onProgress(transfer)
            ),
            signal
          )
          if (!result.success) throw new FileError('TRANSFER_UNKNOWN')
          transfer.completed++
          transfer.state = 'pending'
        }
      }
    )
  }

  async download(ctx: ActionContext, view: FileView, args: Args): Promise<ActionResult> {
    ensureIdle(this.access, view)
    const entry = resolveEntry(ctx, view, args.entryRef)
    if (entryType(entry) !== 'file') throw new FileError('UNSAFE_PATH')
    const path = await cancellable(selectSftpDestination(this.owner(view), entry.name), ctx.signal)
    if (!path) throw new FileError('NO_SELECTION')
    const original = await stamp(path)
    const parent = await realpath(dirname(path))
    await verify(this.access, ctx, view)
    await ctx.ask({
      kind: 'approve',
      title: '下载文件',
      description: caption(view) + ' · 核对远端来源和本机位置。文件内容不会发送给模型。',
      detail: entry.path + '\n' + (original ? '将覆盖　' : '将新建　') + path,
      confirmText: '下载'
    })
    await verify(this.access, ctx, view)
    return this.start(ctx, view, 'download', 1, args.wait !== false, async (transfer, signal) => {
      const port = service(this.access, view)
      // 先传到同目录的私有临时文件，断线或主动取消不会截断用户已有的本机文件。
      if (parent !== (await realpath(dirname(path)))) throw new FileError('ENTRY_CHANGED')
      const temp = await mkdtemp(join(parent, '.messh-download-'))
      const file = join(temp, 'data')
      try {
        const check = async (): Promise<void> => {
          const current = await directory(this.access, ctx, view, posix.dirname(entry.path))
          if (
            !sameEntry(entry, current.get(entry.name)) ||
            parent !== (await realpath(dirname(path))) ||
            original !== (await stamp(path))
          )
            throw new FileError('ENTRY_CHANGED')
          await canonical(this.access, ctx, view, entry.path)
          await verify(this.access, ctx, view)
          signal.throwIfAborted()
        }
        await check()
        const outcome = await cancellable(
          port.sftpDownload(
            view.panel.sessionId,
            entry.path,
            file,
            entry.name,
            onProgress(transfer)
          ),
          signal
        )
        if (!outcome.success) throw new FileError('SFTP_UNAVAILABLE')
        transfer.state = 'pending'
        await chmod(file, 0o600)
        if ((await lstat(file)).size !== entry.size) throw new FileError('ENTRY_CHANGED')
        await check()
        if (original) await rename(file, path)
        else {
          try {
            await link(file, path)
          } catch (error) {
            // FAT 等不支持硬链接的卷仍须禁止覆盖审批后新出现的本地文件。
            if (
              !['EPERM', 'EXDEV', 'ENOSYS', 'EOPNOTSUPP', 'ENOTSUP'].includes(
                String((error as NodeJS.ErrnoException).code)
              )
            )
              throw error
            signal.throwIfAborted()
            await copyFile(file, path, constants.COPYFILE_EXCL)
          }
        }
        transfer.completed = 1
      } finally {
        await unlink(file).catch(() => {})
        await rmdir(temp).catch(() => {})
      }
    })
  }
}
