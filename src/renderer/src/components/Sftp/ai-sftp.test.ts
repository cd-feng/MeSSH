import { afterEach, describe, it, expect, vi } from 'vitest'
import type { AiSftpView } from '../../../../shared/ai-sftp'
import {
  executeSftpUi,
  registerFileWindow,
  registerSftpDock,
  registerSftpPanel,
  sftpDirectoryLoaded,
  sftpPaths
} from './ai-sftp'

const releases: Array<() => void> = []
const sessionId = 'fixture'
const view: AiSftpView = { sessionId, viewId: 'view', revision: 1, path: '/home/test', busy: false }

afterEach(() => {
  for (const release of releases.splice(0)) release()
  vi.unstubAllGlobals()
})

describe('AI 文件界面路由', () => {
  it('仅在目录实际加载完成后回执，调整宽度只使用当前绑定', async () => {
    const open = vi.fn(),
      hide = vi.fn(),
      resize = vi.fn(() => 482)
    releases.push(registerSftpDock(sessionId, { open, hide, resize, current: () => true }))
    let current = { ...view, busy: true }
    const pending = executeSftpUi({ type: 'sftp', action: 'dock', sessionId })
    releases.push(
      registerSftpPanel(sessionId, {
        snapshot: () => current,
        navigate: async () => false,
        close: vi.fn(),
        settled: vi.fn()
      })
    )
    current = { ...view }
    sftpDirectoryLoaded(sessionId)
    expect(await pending).toEqual(view)
    expect(open).toHaveBeenCalledOnce()
    expect(await executeSftpUi({ type: 'sftp', action: 'resize', width: 600, view })).toBe(482)
    current = { ...view, revision: 2 }
    expect(await executeSftpUi({ type: 'sftp', action: 'resize', width: 630, view })).toBe(false)
    expect(resize).toHaveBeenCalledOnce()
    expect(await executeSftpUi({ type: 'sftp', action: 'snapshot', sessionId: 'stale' })).toBe(
      false
    )
  })

  it('收起时保留路径，关闭隐藏面板只释放 SFTP 子系统', async () => {
    const hide = vi.fn()
    const disconnect = vi.fn()
    vi.stubGlobal('window', { api: { sftp: { disconnect } } })
    releases.push(
      registerSftpDock(sessionId, { open: vi.fn(), hide, resize: vi.fn(), current: () => true })
    )
    const dispose = registerSftpPanel(sessionId, {
      snapshot: () => view,
      navigate: vi.fn(),
      close: vi.fn(),
      settled: vi.fn()
    })
    releases.push(dispose)
    sftpPaths.set(sessionId, view.path)
    expect(await executeSftpUi({ type: 'sftp', action: 'hide', view })).toBe(true)
    dispose()
    expect(hide).toHaveBeenCalledOnce()
    expect(disconnect).not.toHaveBeenCalled()
    expect(sftpPaths.get(sessionId)).toBe(view.path)
    expect(await executeSftpUi({ type: 'sftp', action: 'snapshot', sessionId })).toEqual({
      ...view,
      hidden: true
    })
    expect(await executeSftpUi({ type: 'sftp', action: 'close', view })).toBe(true)
    expect(disconnect).toHaveBeenCalledExactlyOnceWith(sessionId)
    expect(sftpPaths.has(sessionId)).toBe(false)
  })

  it('切换文件会话后忽略旧导航请求，不能将结果送给新的面板', async () => {
    const change = Promise.withResolvers<boolean>()
    releases.push(
      registerFileWindow({ current: () => sessionId, attach: vi.fn(), release: vi.fn() })
    )
    releases.push(
      registerSftpPanel(sessionId, {
        snapshot: () => view,
        navigate: () => change.promise,
        close: vi.fn(),
        settled: vi.fn()
      })
    )
    const pending = executeSftpUi({ type: 'sftp', action: 'navigate', view, path: '/' })
    releases.push(
      registerSftpPanel(sessionId, {
        snapshot: () => ({ ...view, viewId: 'replacement' }),
        navigate: vi.fn(),
        close: vi.fn(),
        settled: vi.fn()
      })
    )
    change.resolve(true)
    expect(await pending).toBe(false)
  })

  it('取消独立窗口挂载，清理对应的登录占位而不误关闭替代会话', async () => {
    const controller = new AbortController()
    const release = vi.fn()
    releases.push(registerFileWindow({ current: () => sessionId, attach: () => true, release }))
    const pending = executeSftpUi(
      { type: 'sftp', action: 'attach', sessionId, label: 'test' },
      controller.signal
    )
    controller.abort()
    expect(await pending).toBe(false)
    expect(release).toHaveBeenCalledExactlyOnceWith(sessionId)
  })
})
