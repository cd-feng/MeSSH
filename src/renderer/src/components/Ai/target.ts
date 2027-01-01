import { useTerminalStore } from '../../stores/terminalStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { useAiStore } from '../../stores/aiStore'
import type { AiPromptTabHint } from '../../../../shared/ai'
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

/** 仅提取当前已打开终端的轻量元数据（不含主机地址或凭据），用于辅助 AI 自动识别或发起选择。 */
function openTabHints(): AiPromptTabHint[] | undefined {
  const { tabs, activeTabId } = useTerminalStore.getState()
  if (!tabs.length) return undefined
  return tabs.map((tab) => ({
    id: tab.id,
    title: tab.title,
    status: tab.status,
    active: tab.id === activeTabId
  }))
}

/** 发送时优先使用顶部选择器或 @ 明确指定的目标；未指定时透传已打开标签页列表交由 AI 识别或询问。 */
export function promptTarget(text: string): {
  tabId?: string
  connectionId?: string
  tabSessionId?: string
  openTabs?: AiPromptTabHint[]
} {
  const { target } = useAiStore.getState()
  if (!target && /(当前|这个|该)(终端|标签)|current (?:terminal|tab)/i.test(text)) {
    const { activeTabId, tabs } = useTerminalStore.getState()
    const tab = tabs.find((t) => t.id === activeTabId)
    if (!tab) throw new Error('还没有打开终端，请先选择会话')
    return { tabId: tab.id, tabSessionId: tab.sessionId }
  }
  if (!target) {
    const openTabs = openTabHints()
    return openTabs ? { openTabs } : {}
  }
  const key = target.key.slice(target.key.indexOf(':') + 1)
  if (target.key.startsWith('tab:')) {
    const tab = useTerminalStore.getState().tabs.find((t) => t.id === key)
    // 标签页在同一服务器上重连后 connectionId 不变，发送时动态绑定最新的 sessionId 供本轮锁定。
    if (tab && tab.connectionId === target.binding)
      return { tabId: key, tabSessionId: tab.sessionId }
  } else {
    const conn = useConnectionStore.getState().connections.find((t) => t.id === key)
    if (conn && identity(conn) === target.binding) return { connectionId: key }
  }
  useAiStore.setState({ target: undefined })
  throw new Error('所选目标已变化，请重新选择')
}
