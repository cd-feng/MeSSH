import { MovableModal } from './movable-modal'
import { useState, useCallback, useEffect, useRef, type JSX } from 'react'
import { Empty, App as AntApp } from 'antd'
import { SessionHome } from './SessionHome'
import {
  PlusOutlined,
  CodeOutlined,
  LockOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  CloseOutlined
} from '@ant-design/icons'
import { useTerminalStore, type TabStatus } from '../../stores/terminalStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { useNetworkStore, formatSpeed } from '../../stores/networkStore'
import { useAiStore } from '../../stores/aiStore'
import { Sparkle } from '../Ai/AiButton'
import { TerminalView } from '../Terminal/TerminalView'
import { TerminalErrorBoundary } from '../Terminal/TerminalErrorBoundary'
import { GpuStatusIndicator } from '../Terminal/GpuStatus'
import { getTerminalControl } from '../Terminal/terminal-ownership'
import { getTerminalShortcutAction } from '../Terminal/terminal-shortcuts'
import { closeTerminalTab } from '../Terminal/terminal-tab-actions'
import './MainContent.css'

interface MainContentProps {
  onNewConnection: () => void
  onConnect: (id: string) => void
  onOpenManager: () => void
}

function TabIcon({
  tab
}: {
  tab: { id: string; sessionId: string; status: TabStatus }
}): JSX.Element {
  const controlled = useAiStore(
    ({ state }) =>
      tab.status === 'connected' && !!getTerminalControl(state.run, tab.id, tab.sessionId)
  )
  if (!controlled) return <CodeOutlined className="tab-icon" />
  return (
    <span className="tab-icon tab-ai-sparkle" role="img" aria-label="AI 控制中" title="AI 控制中">
      <Sparkle size={14} />
    </span>
  )
}

// 网速更新不应让所有终端和文件面板每秒重新渲染。
function NetworkSpeed(): JSX.Element {
  const rxSpeed = useNetworkStore((state) => state.rxSpeed)
  const txSpeed = useNetworkStore((state) => state.txSpeed)
  return (
    <div className="status-right">
      <span className="speed-item">
        <ArrowUpOutlined className="speed-icon-tx" />
        {formatSpeed(txSpeed)}
      </span>
      <span className="speed-item">
        <ArrowDownOutlined className="speed-icon-rx" />
        {formatSpeed(rxSpeed)}
      </span>
    </div>
  )
}

export function MainContent({
  onNewConnection,
  onOpenManager,
  onConnect
}: MainContentProps): JSX.Element {
  const { tabs, activeTabId, setActiveTab, removeTab, moveTab } = useTerminalStore()
  const { modal } = AntApp.useApp()
  const closePending = useRef(false)
  const [dragTabId, setDragTabId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<{
    id: string
    position: 'before' | 'after'
  } | null>(null)
  const suppressClickRef = useRef(false)

  const handleCloseTab = useCallback(
    (tabId: string): void => {
      if (closePending.current) return
      const tab = useTerminalStore.getState().tabs.find((item) => item.id === tabId)
      if (!tab) return
      closePending.current = true
      const disconnected = tab.status === 'disconnected'
      modal.confirm({
        modalRender: MovableModal,
        className: 'confirm-close-tab',
        centered: true,
        width: 360,
        title: '关闭标签页',
        content: (
          <div>
            确定关闭「<strong>{tab.title}</strong>」吗？
            <br />
            {disconnected
              ? '关闭后将清除这个标签页的终端记录。'
              : 'SSH 会话将断开，正在进行的文件传输也会中断。'}
          </div>
        ),
        okText: disconnected ? '关闭标签页' : '断开并关闭',
        okButtonProps: { danger: true, className: 'disconnect-confirm' },
        cancelText: '取消',
        autoFocusButton: 'cancel',
        maskClosable: false,
        onOk: () => {
          // 确认期间可能已重连。只关闭目标标签当前绑定的会话。
          closeTerminalTab(tabId, {
            getSessionId: (id) =>
              useTerminalStore.getState().tabs.find((item) => item.id === id)?.sessionId,
            disconnectSftp: (sessionId) => window.api?.sftp.disconnect(sessionId),
            disconnectSsh: (sessionId) => window.api?.ssh.disconnect(sessionId),
            removeTab
          })
        },
        afterClose: () => {
          closePending.current = false
        }
      })
    },
    [modal, removeTab]
  )

  const handleAddTab = useCallback(() => {
    if (useConnectionStore.getState().connections.length > 0) onOpenManager()
    else onNewConnection()
  }, [onNewConnection, onOpenManager])

  useEffect(() => {
    if (tabs.length > 0) return

    const handleWelcomeShortcut = (event: KeyboardEvent): void => {
      const action = getTerminalShortcutAction({
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        isMac: navigator.platform.toLowerCase().includes('mac')
      })
      if (action !== 'newTab') return

      event.preventDefault()
      handleAddTab()
    }

    window.addEventListener('keydown', handleWelcomeShortcut)
    return () => window.removeEventListener('keydown', handleWelcomeShortcut)
  }, [handleAddTab, tabs.length])

  const resetDragState = useCallback(() => {
    setDragTabId(null)
    setDropTarget(null)
  }, [])

  const releaseClickSuppression = useCallback(() => {
    window.setTimeout(() => {
      suppressClickRef.current = false
    }, 0)
  }, [])

  const getDropPosition = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return event.clientX - rect.left < rect.width / 2 ? 'before' : 'after'
  }, [])

  const handleTabClick = useCallback(
    (tabId: string) => {
      if (suppressClickRef.current) return
      setActiveTab(tabId)
    },
    [setActiveTab]
  )

  const handleTabDragStart = useCallback(
    (event: React.DragEvent<HTMLDivElement>, tabId: string) => {
      setDragTabId(tabId)
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', tabId)
    },
    []
  )

  const handleTabDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>, tabId: string) => {
      if (!dragTabId || dragTabId === tabId) {
        setDropTarget(null)
        return
      }

      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'

      setDropTarget({
        id: tabId,
        position: getDropPosition(event)
      })
    },
    [dragTabId, getDropPosition]
  )

  const handleTabDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>, tabId: string) => {
      event.preventDefault()

      const sourceTabId = dragTabId || event.dataTransfer.getData('text/plain')
      if (!sourceTabId || sourceTabId === tabId) {
        resetDragState()
        releaseClickSuppression()
        return
      }

      moveTab(sourceTabId, tabId, getDropPosition(event))
      suppressClickRef.current = true
      resetDragState()
      releaseClickSuppression()
    },
    [dragTabId, getDropPosition, moveTab, releaseClickSuppression, resetDragState]
  )

  const handleTabDragEnd = useCallback(() => {
    resetDragState()
    releaseClickSuppression()
  }, [releaseClickSuppression, resetDragState])

  const getStatusText = useCallback((status: TabStatus) => {
    if (status === 'connected') return '已连接'
    if (status === 'connecting') return '连接中'
    if (status === 'reconnecting') return '重连中'
    return '已断开'
  }, [])

  const getStatusClassName = useCallback((status: TabStatus) => {
    if (status === 'connected') return 'status-chip status-connected'
    if (status === 'connecting' || status === 'reconnecting') {
      return 'status-chip status-connecting'
    }
    return 'status-chip status-disconnected'
  }, [])

  // 获取当前活跃标签页信息
  const activeTab = tabs.find((t) => t.id === activeTabId)
  if (!tabs.length) {
    return <SessionHome onNew={onNewConnection} onOpen={onOpenManager} onConnect={onConnect} />
  }

  return (
    <main className="main-content">
      {/* 标签栏 */}
      <div className="tab-bar">
        <div className="tab-list">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={`tab-item ${activeTabId === tab.id ? 'tab-active' : ''} ${
                dragTabId === tab.id ? 'tab-dragging' : ''
              } ${dropTarget?.id === tab.id && dropTarget.position === 'before' ? 'tab-drop-before' : ''} ${
                dropTarget?.id === tab.id && dropTarget.position === 'after' ? 'tab-drop-after' : ''
              }`}
              onClick={() => handleTabClick(tab.id)}
              draggable
              onDragStart={(event) => handleTabDragStart(event, tab.id)}
              onDragOver={(event) => handleTabDragOver(event, tab.id)}
              onDrop={(event) => handleTabDrop(event, tab.id)}
              onDragEnd={handleTabDragEnd}
            >
              <TabIcon tab={tab} />
              <span className="tab-title">{tab.title}</span>
              <button
                className="tab-close"
                type="button"
                aria-label={`关闭 ${tab.title}`}
                draggable={false}
                onClick={(e) => {
                  e.stopPropagation()
                  handleCloseTab(tab.id)
                }}
              >
                <CloseOutlined />
              </button>
            </div>
          ))}
        </div>
        <button className="tab-add" type="button" aria-label="新建标签页" onClick={handleAddTab}>
          <PlusOutlined />
        </button>
      </div>

      {/* 终端内容区 - 所有终端同时存在，通过 display 切换可见性 */}
      <div className="terminal-area">
        {tabs.map((tab) => (
          <TerminalErrorBoundary key={tab.id} active={activeTabId === tab.id} title={tab.title}>
            <TerminalView
              tabId={tab.id}
              sessionId={tab.sessionId}
              connectionId={tab.connectionId}
              status={tab.status}
              active={activeTabId === tab.id}
              onRequestNewTab={handleAddTab}
              onRequestClose={handleCloseTab}
            />
          </TerminalErrorBoundary>
        ))}
        {tabs.length > 0 && !activeTabId && (
          <div className="terminal-placeholder">
            <Empty description="选择一个标签页" image={Empty.PRESENTED_IMAGE_SIMPLE} />
          </div>
        )}
      </div>

      {/* 状态栏 - 根据当前活跃标签页的实际连接状态显示 */}
      <div className="status-bar">
        <div className="status-left">
          {activeTab ? (
            <>
              <span className={getStatusClassName(activeTab.status)}>
                <span className="status-dot" aria-hidden="true" />
                {getStatusText(activeTab.status)}
              </span>
              <span className="status-item">{activeTab.title}</span>
              <span className="status-item">UTF-8</span>
              <span className="status-item">
                <LockOutlined style={{ marginRight: 4 }} />
                SSH2
              </span>
              <GpuStatusIndicator />
            </>
          ) : (
            <span className="status-item">就绪</span>
          )}
        </div>

        <NetworkSpeed />
      </div>
    </main>
  )
}
