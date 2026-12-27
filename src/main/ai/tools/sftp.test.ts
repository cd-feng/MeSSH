import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { AiSftpView } from '../../../shared/ai-sftp'
import type { ConnectionSummary } from '../../../shared/store'
import type { SftpFileItem } from '../../services/ssh.service'
import { finishTransfer, reserveTransfer, transferBusy } from '../../services/sftp-transfer'
import { ConversationRefs } from '../references'
import { ToolRegistry, type ActionContext, type ActionResult, type Args } from './registry'
import { sftpTools } from './sftp'
import { remotePath, type FilePort, type SftpAccess } from './sftp-scope'

const dialogs = vi.hoisted(() => ({ showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }))
vi.mock('electron', () => ({ dialog: dialogs, ipcMain: {}, BrowserWindow: {} }))
const home = '/home/test'
const session: ConnectionSummary = {
  id: 'saved',
  name: 'Fixture',
  host: 'box.test',
  port: 22,
  username: 'tester',
  authType: 'password',
  createdAt: 1
}
const metadata = { ...session, connectionId: session.id, connected: true, shellReady: true }

function entry(name: string, directory = false, parent = home): SftpFileItem {
  return {
    name,
    path: posix.join(parent, name),
    isDirectory: directory,
    size: directory ? 0 : 6,
    modifyTime: 10000,
    permissions: directory ? 0o40755 : 0o100644
  }
}

let registry: ToolRegistry
let root: string
let ctx: ActionContext
let stop: AbortController
let main: FilePort
let files: FilePort
let fileRef: string
let terminalRef: string
let sessionRef: string
let panel: AiSftpView
let separate: AiSftpView | undefined
let source: string
let destination: string
let rows: SftpFileItem[]
let ask: ReturnType<typeof vi.fn<ActionContext['ask']>>
let login: ReturnType<typeof vi.fn<SftpAccess['login']>>
let owner: BrowserWindow
let disposers: Array<() => void>

function makePort(): FilePort {
  const token = Symbol()
  return {
    describeSession: vi.fn(() => metadata),
    sftpToken: vi.fn(() => token),
    sftpDisconnect: vi.fn(),
    disconnect: vi.fn(),
    sftpRealpath: vi.fn(async (_id, path) => path),
    sftpHome: vi.fn(async () => home),
    sftpList: vi.fn(async (_id, path) => ({
      success: true,
      data: rows.filter((item) => posix.dirname(item.path) === path)
    })),
    sftpMkdir: vi.fn(async () => ({ success: true })),
    sftpDelete: vi.fn(async () => ({ success: true })),
    sftpDownload: vi.fn(async (_id, _remote, local, _name, progress) => {
      writeFileSync(local, 'secret')
      progress?.(6, 6)
      return { success: true }
    }),
    sftpUpload: vi.fn(async (_id, _local, _remote, _name, progress) => {
      progress?.(5, 5)
      return { success: true }
    })
  }
}

async function call(action: string, args: Args = {}): Promise<ActionResult> {
  const fields = { action, ...args }
  const target = registry.lookup('sftp', fields)
  if (!target) throw new Error('Invalid test arguments ' + action)
  return target.run(ctx, fields)
}

async function entries(): Promise<string[]> {
  const response = await call('list', { fileRef })
  return (response.data as { entries: Array<{ entryRef: string }> }).entries.map((e) => e.entryRef)
}

beforeEach(async () => {
  vi.resetAllMocks()
  rows = [entry('remote.txt'), entry('docs', true)]
  root = mkdtempSync(join(tmpdir(), 'messh-sftp-'))
  source = join(root, 'private-source.txt')
  destination = join(root, 'private-destination.txt')
  writeFileSync(source, 'token')
  dialogs.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [source] })
  dialogs.showSaveDialog.mockResolvedValue({ canceled: false, filePath: destination })
  panel = { sessionId: 'online', path: home, revision: 1, busy: false, viewId: 'dock' }
  separate = undefined
  main = makePort()
  files = makePort()
  owner = {
    id: 12,
    isDestroyed: () => false,
    close: vi.fn(),
    hide: vi.fn(),
    show: vi.fn(),
    focus: vi.fn()
  } as unknown as BrowserWindow
  login = vi.fn(async () => ({ success: true }))
  const access: SftpAccess = {
    main: Object.assign(main, { commandsFor: () => undefined, typeTaskText: () => false }),
    files,
    openFiles: vi.fn(async () => {}),
    login,
    window: () => owner,
    store: {
      getConnectionSummary: (id) => (id === session.id ? session : undefined),
      getConnections: () => [session]
    }
  }
  registry = new ToolRegistry({ sftp: sftpTools(access) })
  stop = new AbortController()
  disposers = []
  ask = vi.fn(async (request) => request.items?.map((item: { id: string }) => item.id) ?? [])
  ctx = {
    mode: 'confirm',
    prompt: '登录 Fixture',
    operationId: 'op',
    runId: 'run',
    signal: stop.signal,
    refs: new ConversationRefs(),
    authorize: vi.fn(),
    isAuthorized: () => false,
    checkpoint: async () => {},
    onFinish: (f) => disposers.push(f),
    progress: vi.fn(),
    ask,
    ui: async (command, role) => {
      if (command.type === 'tabs')
        return [
          {
            id: 'tab',
            connectionId: session.id,
            sessionId: panel.sessionId,
            title: 'Fixture',
            active: true,
            status: 'connected'
          }
        ]
      if (command.type !== 'sftp') return false
      const view = role === 'files' ? separate : panel
      switch (command.action) {
        case 'state':
          return { sessionId: separate?.sessionId ?? null }
        case 'attach':
          separate = {
            sessionId: command.sessionId,
            viewId: 'window',
            revision: 1,
            busy: false,
            path: home
          }
          return { ...separate }
        case 'dock':
        case 'snapshot':
          return view && { ...view }
        case 'navigate':
          if (!view) return false
          view.path = command.path
          view.revision++
          return { ...view }
        case 'release':
        case 'close':
          separate = undefined
          return true
        case 'resize':
          return Math.min(540, Math.max(400, command.width))
        default:
          return true
      }
    }
  }
  terminalRef = ctx.refs.bind('terminal', panel.sessionId)
  sessionRef = ctx.refs.bind('session', session.id)
  const open = await call('open', { mode: 'dock', terminalRef })
  fileRef = (open.data as Args).fileRef as string
})
afterEach(() => {
  for (const dispose of disposers) dispose()
  rmSync(root, { recursive: true, force: true })
})

describe('SFTP 视图与绑定', () => {
  it('完整注册 12 个动作，拒绝模型传递本机路径、原始条目及越权能力', () => {
    const [tool] = registry.tools('confirm', vi.fn())
    expect((tool.parameters.properties as { action: { enum: string[] } }).action.enum).toHaveLength(
      12
    )
    expect(
      registry.lookup('sftp', { action: 'upload', fileRef, destination: '.', localPath: source })
    ).toBeUndefined()
    expect(
      registry.lookup('sftp', { action: 'delete', fileRef, entryRefs: ['a'], recursive: true })
    ).toBeUndefined()
    expect(registry.lookup('sftp', { action: 'download', fileRef, path: 'file' })).toBeUndefined()
  })

  it('不同窗口各用自己的连接，切换和关闭不触发终端断连', async () => {
    expect((await call('open', { mode: 'window' })).data).toEqual({ needsSelection: true })
    const result = await call('open', { mode: 'window', sessionRef })
    const windowRef = (result.data as Args).fileRef
    expect(windowRef).not.toBe(fileRef)
    expect(login).toHaveBeenCalledOnce()
    expect((await call('list', { fileRef: windowRef })).status).toBe('ok')
    expect(files.sftpList).toHaveBeenCalledOnce()
    expect(main.sftpList).not.toHaveBeenCalled()
    expect((await call('resize', { fileRef: windowRef, width: 500 })).status).toBe('failed')
    expect((await call('switch', { fileRef: windowRef })).status).toBe('ok')
    expect(files.disconnect).toHaveBeenCalledOnce()
    expect((await call('list', { fileRef: windowRef })).status).toBe('denied')
    expect((await call('close', { fileRef, mode: 'close' })).status).toBe('ok')
    expect(main.disconnect).not.toHaveBeenCalled()
    expect((await call('list', { fileRef })).status).toBe('denied')
  })

  it('只能按当前任务的 attemptRef 取消独立文件登录', async () => {
    login.mockImplementationOnce(
      async (_target, _id, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ success: false, cancelled: true }), {
            once: true
          })
        })
    )
    const result = await call('open', { mode: 'window', sessionRef, wait: false })
    const attemptRef = (result.data as Args).attemptRef
    ctx.runId = 'elsewhere'
    expect((await call('cancel_open', { attemptRef })).status).toBe('denied')
    ctx.runId = 'run'
    expect((await call('cancel_open', { attemptRef })).status).toBe('ok')
    expect((await call('cancel_open', { attemptRef })).status).toBe('denied')
    expect(main.disconnect).not.toHaveBeenCalled()
  })

  it('读取只发送有限且经过确认的目录元数据，不包含文件内容', async () => {
    const result = await call('list', { fileRef, limit: 1, refresh: true })
    expect(result.data).toMatchObject({
      total: 2,
      nextCursor: 1,
      path: '~',
      entries: [{ name: 'remote.txt', type: 'file', size: 6, modifyTime: 10000 }]
    })
    expect(ask).toHaveBeenCalledOnce()
    expect(JSON.stringify(result)).not.toMatch(/secret|private|home\/test/)
    expect(main.sftpDownload).not.toHaveBeenCalled()
  })

  it('导航使用当前目录，换目录后旧条目、用户手动刷新后旧面板不再可用', async () => {
    const [entryRef] = await entries()
    expect((await call('navigate', { fileRef, to: 'path', path: 'docs' })).data).toMatchObject({
      path: '~/docs'
    })
    expect((await call('download', { fileRef, entryRef })).status).toBe('denied')
    expect(dialogs.showSaveDialog).not.toHaveBeenCalled()
    for (const to of ['parent', 'root', 'home'])
      expect((await call('navigate', { fileRef, to })).status).toBe('ok')
    expect((await call('resize', { fileRef, width: 999 })).data).toEqual({ width: 540 })
    panel.revision++
    expect((await call('list', { fileRef })).status).toBe('denied')
  })

  it.each(['../relative', 'a/../b', '//outside', '\\path', 'x\nname', 'dir/\u202Etxt'])(
    '拒绝不明确的路径 %#',
    (value) => {
      expect(() => remotePath({ home, panel }, value)).toThrow()
    }
  )

  it('审批后发生重连或同目录符号链接替换时不会创建目录', async () => {
    vi.mocked(main.sftpRealpath).mockResolvedValueOnce('/unexpected')
    expect((await call('mkdir', { fileRef, parent: '.', name: 'new' })).status).toBe('denied')
    ask.mockImplementationOnce(async () => {
      vi.mocked(main.sftpToken).mockReturnValue(Symbol('new-channel'))
      return []
    })
    expect((await call('mkdir', { fileRef, parent: '.', name: 'new' })).status).toBe('denied')
    expect(main.sftpMkdir).not.toHaveBeenCalled()
  })
})

describe('SFTP 写入操作', () => {
  it('目录请求永不返回时允许停止，已发出的写请求取消后按结果未知处理', async () => {
    vi.mocked(main.sftpMkdir).mockImplementationOnce(async () => new Promise(() => {}))
    const pending = call('mkdir', { fileRef, parent: '.', name: 'delayed' })
    await vi.waitFor(() => expect(main.sftpMkdir).toHaveBeenCalledOnce())
    stop.abort()
    await expect(pending).resolves.toMatchObject({ status: 'unknown', errorCode: 'WRITE_UNKNOWN' })
  })

  it('用户在另一个窗口手动切换目录时拒绝旧面板的写请求', async () => {
    ask.mockImplementationOnce(async () => {
      panel.path = '/new-directory'
      panel.revision++
      return []
    })
    const result = await call('mkdir', { fileRef, parent: '.', name: 'folder' })
    expect(result.status).toBe('denied')
    expect(main.sftpMkdir).not.toHaveBeenCalled()
  })

  it('只在确认实际完整目录名称后执行新建并刷新', async () => {
    expect((await call('mkdir', { fileRef, parent: '~', name: 'demo' })).status).toBe('ok')
    expect(ask.mock.calls[0][0].detail).toBe(home + '/demo')
    expect(main.sftpMkdir).toHaveBeenCalledExactlyOnceWith('online', home + '/demo')
    expect(panel.revision).toBe(2)
  })

  it('只删除勾选项，拒绝非空目录、链接以及审批后变化的文件', async () => {
    const entryRefs = await entries()
    ask.mockResolvedValueOnce([entryRefs[0]])
    expect((await call('delete', { fileRef, entryRefs })).status).toBe('ok')
    expect(main.sftpDelete).toHaveBeenCalledExactlyOnceWith('online', home + '/remote.txt', false)
    rows.push(entry('child', false, home + '/docs'))
    expect((await call('delete', { fileRef, entryRefs: [entryRefs[1]] })).status).toBe('denied')
    rows[0] = { ...rows[0], permissions: 0o120777 }
    const [linkRef] = await entries()
    expect((await call('delete', { fileRef, entryRefs: [linkRef] })).status).toBe('denied')
    rows[0] = entry('remote.txt')
    const [file] = await entries()
    ask.mockImplementationOnce(async () => {
      rows[0] = { ...rows[0], size: 99 }
      return []
    })
    expect((await call('delete', { fileRef, entryRefs: [file] })).status).toBe('denied')
    expect(main.sftpDelete).toHaveBeenCalledOnce()
  })

  it('批量删除遇到失败停止，准确区分已完成与未执行目标', async () => {
    rows.push(entry('third.txt'))
    const entryRefs = await entries()
    vi.mocked(main.sftpDelete)
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false })
    const response = await call('delete', { fileRef, entryRefs })
    expect(response).toMatchObject({
      status: 'partial',
      data: { count: 1, results: [{ status: 'ok' }, { status: 'failed' }, { status: 'skipped' }] }
    })
  })
})

describe('SFTP 文件选择、传输和竞态', () => {
  it('用户停止后不消费迟到的本机文件选择', async () => {
    const pick = Promise.withResolvers<{ canceled: boolean; filePaths: string[] }>()
    dialogs.showOpenDialog.mockImplementationOnce(() => pick.promise)
    const request = call('upload', { fileRef, destination: '.' })
    await vi.waitFor(() => expect(dialogs.showOpenDialog).toHaveBeenCalledOnce())
    stop.abort()
    await expect(request).resolves.toMatchObject({ status: 'cancelled' })
    pick.resolve({ canceled: false, filePaths: [source] })
    expect(main.sftpUpload).not.toHaveBeenCalled()
  })

  it('另存为不允许覆盖确认后才出现的本机文件', async () => {
    const [entryRef] = await entries()
    ask.mockImplementationOnce(async () => {
      writeFileSync(destination, 'manual')
      return []
    })
    const result = await call('download', { fileRef, entryRef })
    expect(result.errorCode).toBe('ENTRY_CHANGED')
    expect(main.sftpDownload).not.toHaveBeenCalled()
    expect(readFileSync(destination, 'utf8')).toBe('manual')
  })

  it('下载到不存在的本机文件时只发布验证后的完整内容', async () => {
    const [entryRef] = await entries()
    const result = await call('download', { fileRef, entryRef })
    expect(result.status).toBe('ok')
    expect(readFileSync(destination, 'utf8')).toBe('secret')
    expect(readdirSync(root)).toHaveLength(2)
  })
  it('用户取消本机文件选择不会开始传输', async () => {
    dialogs.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect((await call('upload', { fileRef, destination: '.' })).status).toBe('cancelled')
    expect(main.sftpUpload).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
  })

  it('本机文件选择仅限本次任务且可用一次。模型返回值中不包含本机文件名、路径与内容', async () => {
    const selected = await call('upload', { fileRef, destination: '.', selectOnly: true })
    const selectionRef = (selected.data as Args).selectionRef
    expect(JSON.stringify(selected)).not.toMatch(/private-source|token/)
    const result = await call('upload', { fileRef, destination: '.', selectionRef })
    expect(result).toMatchObject({ status: 'ok', data: { completed: 1 } })
    expect(JSON.stringify(result)).not.toMatch(/private-source|token/)
    expect(ask.mock.calls[0][0].detail).toContain(source)
    expect(dialogs.showOpenDialog).toHaveBeenCalledExactlyOnceWith(owner, expect.anything())
    expect((await call('upload', { fileRef, destination: '.', selectionRef })).status).toBe(
      'denied'
    )
    expect(main.sftpUpload).toHaveBeenCalledOnce()
    const progress = await call('progress', {
      fileRef,
      transferRef: (result.data as Args).transferRef
    })
    expect(progress.data).toMatchObject({
      direction: 'upload',
      percent: 100,
      completed: 1,
      state: 'ok'
    })
    expect(JSON.stringify(progress)).not.toContain('private-source')
  })

  it('覆盖提醒出现后若用户修改了目标则拒绝覆盖', async () => {
    rows.push(entry('private-source.txt'))
    ask.mockImplementationOnce(async () => {
      rows.pop()
      return []
    })
    expect((await call('upload', { fileRef, destination: '.' })).errorCode).toBe('ENTRY_CHANGED')
    expect(ask.mock.calls[0][0].detail).toContain('将覆盖')
    expect(main.sftpUpload).not.toHaveBeenCalled()
    expect(transferBusy(main, 'online')).toBe(false)
  })

  it('批量上传前复核本机选择，传输失败不继续发送后续文件', async () => {
    const more = [join(root, 'two'), join(root, 'three')]
    for (const path of more) writeFileSync(path, 'demo')
    dialogs.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [source, ...more] })
    vi.mocked(main.sftpUpload)
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false })
    const result = await call('upload', { fileRef, destination: '.' })
    expect(result).toMatchObject({ status: 'partial', data: { completed: 1, count: 3 } })
    expect(main.sftpUpload).toHaveBeenCalledTimes(2)
  })

  it('只发布完整且经用户批准的下载结果，失败或文件大小异常不覆盖原文件', async () => {
    writeFileSync(destination, 'keep-me')
    const [entryRef] = await entries()
    vi.mocked(main.sftpDownload).mockImplementationOnce(async (_id, _remote, local) => {
      writeFileSync(local, 'bad')
      return { success: true }
    })
    const failed = await call('download', { fileRef, entryRef })
    expect(failed.status).toBe('failed')
    expect(readFileSync(destination, 'utf8')).toBe('keep-me')
    expect(readdirSync(root)).not.toContainEqual(expect.stringMatching(/^\.messh-download-/))
    const result = await call('download', { fileRef, entryRef })
    expect(result.status).toBe('ok')
    expect(JSON.stringify(result)).not.toMatch(/private-destination|secret/)
    expect(readFileSync(destination, 'utf8')).toBe('secret')
  })

  it('同一文件连接与手工传输互斥，任务停止后不再发出数据，取消只作用于 SFTP', async () => {
    const manual = reserveTransfer(main, 'online', 'upload')!
    expect((await call('upload', { fileRef, destination: '.' })).errorCode).toBe('TRANSFER_BUSY')
    expect(dialogs.showOpenDialog).not.toHaveBeenCalled()
    finishTransfer(manual, 'cancelled')
    vi.mocked(main.sftpUpload).mockImplementation(async (_id, _src, _dst, _name, progress) => {
      progress?.(1, 5)
      return new Promise(() => {})
    })
    const pending = await call('upload', { fileRef, destination: '.', wait: false })
    await vi.waitFor(() => expect(main.sftpUpload).toHaveBeenCalledOnce())
    const progress = await call('progress', { fileRef })
    expect(progress.data).toMatchObject({ state: 'running', percent: 20, direction: 'upload' })
    stop.abort()
    await expect(pending.completion).resolves.toMatchObject({ status: 'unknown' })
    expect(main.sftpDisconnect).toHaveBeenCalledOnce()
    expect(main.disconnect).not.toHaveBeenCalled()
    expect(transferBusy(main, 'online')).toBe(false)
  })
})
