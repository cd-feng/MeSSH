import { posix } from 'node:path'
import type { SftpFileItem } from '../../services/ssh.service'
import { latestTransfer } from '../../services/sftp-transfer'
import { redactSecrets } from '../privacy'
import {
  choice,
  fail,
  flag,
  integer,
  list,
  ok,
  str,
  type Action,
  type ActionContext,
  type ActionResult,
  type Args,
  type ToolGroup
} from './registry'
import {
  canonical,
  caption,
  current,
  directory,
  ensureIdle,
  entryType,
  FileError,
  fileFailure,
  navigate,
  refresh,
  rememberEntry,
  remotePath,
  requestFile,
  resolveEntry,
  sameEntry,
  service,
  ui,
  validName,
  verify,
  visiblePath,
  type FileView,
  type SftpAccess
} from './sftp-scope'
import { SftpWindows } from './sftp-windows'
import { SftpTransfers } from './sftp-transfers'

const ref = str(128)
const path = str(4096)
const invalid = (): ActionResult => fail('请核对文件管理参数。', 'INVALID_ARGUMENT')

async function listDirectory(
  access: SftpAccess,
  ctx: ActionContext,
  view: FileView,
  args: Args
): Promise<ActionResult> {
  const target = remotePath(view, args.path ?? '.')
  if (args.refresh && target === view.panel.path) await navigate(access, ctx, view, target)
  const all = [...(await directory(access, ctx, view, target)).values()]
  const start = Number(args.cursor ?? 0)
  const limit = Number(args.limit ?? 20)
  // 控制单页大小，避免长文件名挤满工具上下文。始终按完整条目分页。
  const page: SftpFileItem[] = []
  let remaining = 12 * 1024
  for (const item of all.slice(start, start + limit)) {
    remaining -= Buffer.byteLength(JSON.stringify(redactSecrets(item.name))) + 150
    if (remaining < 0) break
    page.push(item)
  }
  if (page.length) {
    await ctx.ask({
      kind: 'approve',
      title: '分享远端目录清单',
      description:
        caption(view) +
        ' · ' +
        target +
        '\n仅向模型分享以下 ' +
        page.length +
        ' 条名称、类型、大小及修改时间，不读取文件内容。',
      detail: page.map((row) => redactSecrets(row.name)).join('\n'),
      confirmText: '分享本页'
    })
    await verify(access, ctx, view)
  }
  const entries = page.map((item) => ({
    entryRef: rememberEntry(ctx, view, item),
    name: redactSecrets(item.name),
    type: entryType(item),
    size: item.size,
    modifyTime: item.modifyTime
  }))
  return ok('已读取远端目录清单', {
    entries,
    total: all.length,
    path: visiblePath(view, target),
    ...(start + page.length < all.length ? { nextCursor: start + page.length } : {})
  })
}

async function makeDirectory(
  access: SftpAccess,
  ctx: ActionContext,
  view: FileView,
  args: Args
): Promise<ActionResult> {
  const name = args.name
  if (!validName(name)) return invalid()
  const parent = remotePath(view, args.parent)
  const path = posix.join(parent, name)
  ensureIdle(access, view)
  await ctx.ask({
    kind: 'approve',
    title: '新建远端目录',
    description: caption(view),
    detail: path,
    confirmText: '创建目录'
  })
  if ((await directory(access, ctx, view, parent)).has(name))
    return fail('目标已存在，未创建目录。', 'ALREADY_EXISTS')
  await verify(access, ctx, view)
  ensureIdle(access, view)
  const done = await requestFile(
    ctx,
    () => service(access, view).sftpMkdir(view.panel.sessionId, path),
    true
  )
  if (!done.success) {
    if (!current(access, view) || ctx.signal.aborted)
      return { status: 'unknown', summary: '目录创建结果未知，请核查。' }
    return fail('目录创建失败，请核对权限和目标。')
  }
  const loaded = await refresh(access, ctx, view)
  return ok('已创建远端目录' + (loaded ? '' : '，请手动刷新列表'), {
    path: visiblePath(view, path)
  })
}

async function recheck(
  access: SftpAccess,
  ctx: ActionContext,
  view: FileView,
  item: SftpFileItem
): Promise<void> {
  const parent = await directory(access, ctx, view, posix.dirname(item.path))
  if (!sameEntry(item, parent.get(item.name))) throw new FileError('ENTRY_CHANGED')
  await canonical(access, ctx, view, item.path)
  if (item.isDirectory && (await directory(access, ctx, view, item.path)).size > 0)
    throw new FileError('ENTRY_CHANGED')
}

async function remove(
  access: SftpAccess,
  ctx: ActionContext,
  view: FileView,
  args: Args
): Promise<ActionResult> {
  const refs = args.entryRefs as string[]
  const items = refs.map((entryRef) => resolveEntry(ctx, view, entryRef))
  if (new Set(items.map((item) => item.path)).size !== items.length) return invalid()
  ensureIdle(access, view)
  const batch = items.length > 1
  const selected = await ctx.ask({
    kind: batch ? 'batch' : 'approve',
    title: '删除远端条目',
    description: caption(view) + ' · 删除无法撤销，仅支持普通文件和空目录。',
    ...(batch
      ? {
          items: items.map((item, i) => ({
            id: refs[i],
            label: item.path,
            description: item.isDirectory ? '空目录' : '文件'
          }))
        }
      : { detail: (items[0].isDirectory ? '空目录　' : '文件　') + items[0].path }),
    confirmText: '删除'
  })
  const plan = items
    .map((item, i) => ({ item, entryRef: refs[i] }))
    .filter((row) => !batch || selected.includes(row.entryRef))
  if (!plan.length) return invalid()
  // 在任何删除之前验证整批，执行到每一项之前再次核对。绝不递归。
  await verify(access, ctx, view)
  for (const { item } of plan) await recheck(access, ctx, view, item)
  const results: Array<{ entryRef: string; status: 'ok' | 'failed' | 'unknown' | 'skipped' }> = []
  let stop = false
  for (const { item, entryRef } of plan) {
    if (stop) {
      results.push({ entryRef, status: 'skipped' })
      continue
    }
    let sent = false
    try {
      if (batch) await recheck(access, ctx, view, item)
      await verify(access, ctx, view)
      ensureIdle(access, view)
      sent = true
      const result = await requestFile(
        ctx,
        () => service(access, view).sftpDelete(view.panel.sessionId, item.path, item.isDirectory),
        true
      )
      const uncertain = !current(access, view) || ctx.signal.aborted
      results.push({ entryRef, status: result.success ? 'ok' : uncertain ? 'unknown' : 'failed' })
      stop = !result.success || uncertain
      const id = ctx.refs.resolve('file-entry', entryRef)
      if (id && result.success) view.entries.delete(id)
    } catch {
      results.push({ entryRef, status: sent ? 'unknown' : 'skipped' })
      stop = true
    }
  }
  const count = results.filter((r) => r.status === 'ok').length
  const loaded = count ? await refresh(access, ctx, view) : true
  return {
    status:
      count === plan.length
        ? 'ok'
        : count
          ? 'partial'
          : results.some((r) => r.status === 'unknown')
            ? 'unknown'
            : 'failed',
    summary:
      '已删除 ' +
      count +
      '/' +
      plan.length +
      ' 项' +
      (count < plan.length ? '，后续已停止，请核对剩余条目。' : loaded ? '' : '，请手动刷新列表。'),
    data: { count, results }
  }
}

export function sftpTools(access: SftpAccess): ToolGroup {
  const windows = new SftpWindows(access)
  const transfers = new SftpTransfers(access)
  function withView(
    spec: Omit<Action, 'run'>,
    handler: (
      ctx: ActionContext,
      view: FileView,
      args: Args
    ) => Promise<ActionResult> | ActionResult
  ): Action {
    return {
      ...spec,
      fields: { fileRef: ref, ...spec.fields },
      required: ['fileRef', ...(spec.required ?? [])],
      async run(ctx, args) {
        const view = await windows.get(
          ctx,
          args.fileRef,
          ['progress', 'close'].includes(String(args.action))
        )
        return handler(ctx, view, args)
      }
    }
  }
  const actions: Record<string, Action> = {
    open: {
      title: '打开停靠面板或独立文件窗口',
      access: 'connect',
      fields: {
        mode: choice('window', 'dock'),
        sessionRef: ref,
        terminalRef: ref,
        path,
        wait: flag
      },
      required: ['mode'],
      run: (ctx, args) => windows.open(ctx, args)
    },
    switch: withView(
      { title: '切换独立文件会话', access: 'confirm', fields: { sessionRef: ref } },
      (ctx, view, args) => windows.switch(ctx, view, args)
    ),
    cancel_open: {
      title: '取消文件登录尝试',
      access: 'ui',
      fields: { attemptRef: ref },
      required: ['attemptRef'],
      run: (ctx, args) => windows.cancel(ctx, args)
    },
    list: withView(
      {
        title: '获取远端目录条目和 entryRef',
        access: 'read',
        fields: { path, refresh: flag, limit: integer(1, 50), cursor: integer(0, 1_000_000) }
      },
      (ctx, view, args) => listDirectory(access, ctx, view, args)
    ),
    navigate: withView(
      {
        title: '进入目录',
        access: 'read',
        fields: { to: choice('path', 'parent', 'root', 'home'), path },
        required: ['to']
      },
      async (ctx, view, args) => {
        if ((args.to === 'path') !== !!args.path) return invalid()
        const target =
          args.to === 'home'
            ? view.home
            : args.to === 'root'
              ? '/'
              : args.to === 'parent'
                ? posix.dirname(view.panel.path)
                : remotePath(view, args.path)
        await navigate(access, ctx, view, target)
        return ok('已切换远端目录', { fileRef: args.fileRef, path: visiblePath(view, target) })
      }
    ),
    resize: withView(
      {
        title: '调整文件面板宽度',
        access: 'ui',
        fields: { width: integer(1, 8192) },
        required: ['width']
      },
      async (ctx, view, args) => {
        if (view.role !== 'main') return invalid()
        const width = await ui(ctx, 'main', {
          type: 'sftp',
          action: 'resize',
          view: view.panel,
          width: Number(args.width)
        })
        return typeof width === 'number' && width > 0
          ? ok('已调整面板宽度', { width })
          : fail('请先切换到目标标签')
      }
    ),
    mkdir: withView(
      {
        title: '新建远端目录',
        access: 'confirm',
        fields: { parent: path, name: str(255) },
        required: ['parent', 'name']
      },
      (ctx, view, args) => makeDirectory(access, ctx, view, args)
    ),
    upload: withView(
      {
        title: '用户选择文件并上传，selectOnly 可先取得 selectionRef',
        access: 'local',
        fields: { destination: path, selectionRef: ref, selectOnly: flag, wait: flag },
        required: ['destination']
      },
      (ctx, view, args) => transfers.upload(ctx, view, args)
    ),
    download: withView(
      {
        title: '下载单个文件到用户选择的位置',
        access: 'local',
        fields: { entryRef: ref, wait: flag },
        required: ['entryRef']
      },
      (ctx, view, args) => transfers.download(ctx, view, args)
    ),
    progress: withView(
      { title: '查看传输进度', access: 'query', fields: { transferRef: ref } },
      (ctx, view, args) => {
        const transfer = latestTransfer(service(access, view), view.panel.sessionId)
        if (
          args.transferRef &&
          (!transfer || transfer.id !== ctx.refs.resolve('transfer', args.transferRef))
        )
          throw new FileError('BINDING_EXPIRED')
        if (!transfer) return ok('当前连接尚无传输记录', { state: 'idle' })
        const { state, percent, transferred, total, direction, completed, count } = transfer
        return ok('已查询传输进度', {
          transferRef: ctx.refs.bind('transfer', transfer.id),
          state,
          percent,
          transferred,
          total,
          direction,
          completed,
          count
        })
      }
    ),
    delete: withView(
      {
        title: '删除远端普通文件或空目录',
        access: 'confirm',
        fields: { entryRefs: list(ref, 20) },
        required: ['entryRefs']
      },
      (ctx, view, args) => remove(access, ctx, view, args)
    ),
    close: withView(
      {
        title: '收起或关闭文件管理',
        access: 'confirm',
        fields: { mode: choice('hide', 'close') },
        required: ['mode']
      },
      (ctx, view, args) => windows.close(ctx, view, args)
    )
  }
  for (const spec of Object.values(actions)) {
    const execute = spec.run
    spec.run = async (ctx, args) => {
      try {
        ctx.signal.throwIfAborted()
        if (ctx.mode === 'preview' && spec.access !== 'query') return fail('预览模式不可操作文件')
        return await execute(ctx, args)
      } catch (error) {
        return fileFailure(error)
      }
    }
  }
  return {
    description:
      'SFTP 文件管理。dock 传 terminalRef，window 传 sessionRef，不传则显示选择器。open 返回 fileRef，wait=false 返回 attemptRef；list 返回 entries。禁止本机路径参数。',
    actions
  }
}
