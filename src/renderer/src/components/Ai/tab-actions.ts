import type { AiTab, AiTabCommand } from '../../../../shared/ai'
import { useTerminalStore } from '../../stores/terminalStore'
import { closeTerminalTab } from '../Terminal/terminal-tab-actions'

type Attach = Extract<AiTabCommand, { type: 'attach' }>

/** 只挂载已经通过认证的连接。兼容普通连接和助手连接，避免第二次登录。 */
export function attachSession(input: Omit<Attach, 'type'>): boolean {
  const store = useTerminalStore.getState()
  const previous = store.tabs.find((t) => t.id === input.tabId)
  if (store.tabs.some((t) => t.sessionId === input.sessionId)) return false
  if (input.previousSessionId) {
    if (
      !previous ||
      previous.status !== 'disconnected' ||
      previous.sessionId !== input.previousSessionId ||
      previous.connectionId !== input.connectionId
    )
      return false
    store.updateTabStatus(input.tabId, 'connecting')
    store.updateTabSession(input.tabId, input.sessionId)
    store.updateTabTitle(input.tabId, input.title)
    if (input.focus) store.setActiveTab(input.tabId)
  } else {
    if (previous) return false
    const old = store.activeTabId
    store.addTab({
      id: input.tabId,
      sessionId: input.sessionId,
      connectionId: input.connectionId,
      title: input.title,
      type: 'terminal',
      status: 'connecting'
    })
    if (old && !input.focus) store.setActiveTab(old)
  }
  return true
}

export function tabAction(cmd: AiTabCommand): AiTab[] | boolean {
  const state = useTerminalStore.getState()
  switch (cmd.type) {
    case 'tabs':
      return state.tabs.map(({ id, sessionId, connectionId, status, title }) => ({
        id,
        sessionId,
        connectionId,
        status,
        title,
        active: id === state.activeTabId
      }))
    case 'attach':
      return attachSession(cmd)
    case 'activate':
      if (!state.tabs.some((t) => t.id === cmd.tabId)) return false
      state.setActiveTab(cmd.tabId)
      return true
    case 'move':
      if (![cmd.tabId, cmd.anchorId].every((id) => state.tabs.some((t) => t.id === id)))
        return false
      state.moveTab(cmd.tabId, cmd.anchorId, cmd.position)
      return true
    case 'close': {
      // 批量先整体核对，确认之后发生重连的标签不得被误关。
      if (
        !cmd.targets.every((target) =>
          state.tabs.some(
            (t) =>
              t.id === target.tabId &&
              t.sessionId === target.sessionId &&
              t.status === target.status
          )
        )
      )
        return false
      return cmd.targets.every((target) =>
        closeTerminalTab(target.tabId, {
          getSessionId: (id) =>
            useTerminalStore.getState().tabs.find((t) => t.id === id)?.sessionId,
          disconnectSftp: (id) => window.api.sftp.disconnect(id),
          disconnectSsh: (id) => window.api.ssh.disconnect(id),
          removeTab: state.removeTab
        })
      )
    }
  }
}
