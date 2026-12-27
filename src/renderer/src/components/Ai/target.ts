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
export function promptTarget(): { tabId?: string; connectionId?: string } {
  const { target } = useAiStore.getState()
  if (!target) return {}
  const key = target.key.slice(target.key.indexOf(':') + 1)
  if (target.key.startsWith('tab:')) {
    const tab = useTerminalStore.getState().tabs.find((t) => t.id === key)
    if (tab && tab.sessionId === target.binding) return { tabId: key }
  } else {
    const conn = useConnectionStore.getState().connections.find((t) => t.id === key)
    if (conn && identity(conn) === target.binding) return { connectionId: key }
  }
  useAiStore.setState({ target: undefined })
  throw new Error('所选目标已变化，请重新选择')
}
