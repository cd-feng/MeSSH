import { describe, expect, it, vi } from 'vitest'
import { closeTerminalTab } from './terminal-tab-actions'

describe('closeTerminalTab', () => {
  it('执行时读取最新 session，避免关闭重连前的旧会话', () => {
    let currentSessionId = 'session-before-reconnect'
    const disconnectSftp = vi.fn()
    const disconnectSsh = vi.fn()
    const removeTab = vi.fn()
    const closeTab = (): boolean =>
      closeTerminalTab('tab-1', {
        getSessionId: () => currentSessionId,
        disconnectSftp,
        disconnectSsh,
        removeTab
      })

    currentSessionId = 'session-after-reconnect'

    expect(closeTab()).toBe(true)
    expect(disconnectSftp).toHaveBeenCalledWith('session-after-reconnect')
    expect(disconnectSsh).toHaveBeenCalledWith('session-after-reconnect')
    expect(removeTab).toHaveBeenCalledWith('tab-1')
  })

  it('标签已不存在时不触发断连或删除', () => {
    const disconnectSftp = vi.fn()
    const disconnectSsh = vi.fn()
    const removeTab = vi.fn()

    expect(
      closeTerminalTab('missing-tab', {
        getSessionId: () => undefined,
        disconnectSftp,
        disconnectSsh,
        removeTab
      })
    ).toBe(false)
    expect(disconnectSftp).not.toHaveBeenCalled()
    expect(disconnectSsh).not.toHaveBeenCalled()
    expect(removeTab).not.toHaveBeenCalled()
  })
})
