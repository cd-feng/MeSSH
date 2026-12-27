import { useTerminalStore } from '../../stores/terminalStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { useAiStore } from '../../stores/aiStore'
import type { ConnectionSummary } from '../../../../shared/store'

export function identity(item: ConnectionSummary): string {
  return JSON.stringify([
    item.host,
    item.port,
    item.username,
    item.authType,
    item.keyId,
    item.createdAt
  ])
}

/** 发送时只取用户明确选择的本地 ID。目标名称、地址不会跟指令一起默认发出。 */
export function promptTarget(text: string): {
  tabId?: string
  connectionId?: string
  tabSessionId?: string
} {
  const { target } = useAiStore.getState()
  if (!target && /(当前|这个|该)(终端|标签)|current (?:terminal|tab)/i.test(text)) {
    const { activeTabId, tabs } = useTerminalStore.getState()
    const tab = tabs.find((t) => t.id === activeTabId)
    if (!tab) throw new Error('还没有打开终端，请先选择会话')
    return { tabId: tab.id, tabSessionId: tab.sessionId }
  }
  if (!target) return {}
  const key = target.key.slice(target.key.indexOf(':') + 1)
  if (target.key.startsWith('tab:')) {
    const tab = useTerminalStore.getState().tabs.find((t) => t.id === key)
    if (tab && tab.sessionId === target.binding) return { tabId: key, tabSessionId: tab.sessionId }
  } else {
    const conn = useConnectionStore.getState().connections.find((t) => t.id === key)
    if (conn && identity(conn) === target.binding) return { connectionId: key }
  }
  useAiStore.setState({ target: undefined })
  throw new Error('所选目标已变化，请重新选择')
}
