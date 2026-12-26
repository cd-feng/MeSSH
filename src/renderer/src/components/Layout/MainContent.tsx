import { useState, useCallback, useEffect, useRef, type JSX } from 'react'
import { Button, Empty, message, Modal, List } from 'antd'
import {
  PlusOutlined,
  CodeOutlined,
  DesktopOutlined,
  LockOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  CloseOutlined
} from '@ant-design/icons'
import { useTerminalStore, type TabStatus } from '../../stores/terminalStore'
import { useConnectionStore, ConnectionConfig } from '../../stores/connectionStore'
import { useNetworkStore, formatSpeed } from '../../stores/networkStore'
import { TerminalView } from '../Terminal/TerminalView'
import { TerminalErrorBoundary } from '../Terminal/TerminalErrorBoundary'
import { GpuStatusIndicator } from '../Terminal/GpuStatus'
import { getTerminalShortcutAction } from '../Terminal/terminal-shortcuts'
import { closeTerminalTab } from '../Terminal/terminal-tab-actions'
import './MainContent.css'

interface MainContentProps {
  onNewConnection: () => void
  onConnect: (connection: ConnectionConfig) => void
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

export function MainContent({ onNewConnection, onConnect }: MainContentProps): JSX.Element {
  const { tabs, activeTabId, setActiveTab, removeTab, moveTab } = useTerminalStore()
  const { connections } = useConnectionStore()
  const [quickSelectOpen, setQuickSelectOpen] = useState(false)
  const [dragTabId, setDragTabId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<{
    id: string
    position: 'before' | 'after'
  } | null>(null)
  const suppressClickRef = useRef(false)

  const handleCloseTab = useCallback(
    (tabId: string): void => {
      const closed = closeTerminalTab(tabId, {
        // 执行时读取最新 session，避免重连期间关闭到旧会话。
        getSessionId: (id) =>
          useTerminalStore.getState().tabs.find((item) => item.id === id)?.sessionId,
        disconnectSftp: (sessionId) => window.api?.sftp.disconnect(sessionId),
        disconnectSsh: (sessionId) => window.api?.ssh.disconnect(sessionId),
        removeTab
      })
      if (closed) message.info('连接已断开')
    },
    [removeTab]
  )

  // 点击右侧+号：如果有已保存连接则弹出快速选择弹窗，否则转到新建连接
  const handleAddTab = useCallback(() => {
    if (useConnectionStore.getState().connections.length > 0) {
      setQuickSelectOpen(true)
    } else {
      onNewConnection()
    }
  }, [onNewConnection])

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

  const handleQuickSelect = useCallback(
    (conn: ConnectionConfig) => {
      setQuickSelectOpen(false)
      onConnect(conn)
    },
    [onConnect]
  )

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
  const isMac = navigator.platform.toLowerCase().includes('mac')

  // 暂无标签页时显示欢迎界面
  if (tabs.length === 0) {
    return (
      <main className="main-content">
        <div className="welcome-screen">
          <div className="welcome-icon">
            <CodeOutlined />
          </div>
          <h2 className="welcome-title">欢迎使用 MeSSH</h2>
          <p className="welcome-desc">从左侧连接列表双击连接，或使用顶部快速连接栏开始</p>
          <div className="welcome-actions">
            <Button type="primary" icon={<PlusOutlined />} size="large" onClick={onNewConnection}>
              新建连接
            </Button>
          </div>
          <div className="welcome-shortcuts">
            <div className="shortcut-item">
              {isMac ? (
                <kbd>⌘</kbd>
              ) : (
                <>
                  <kbd>Ctrl</kbd> + <kbd>Shift</kbd>
                </>
              )}{' '}
              + <kbd>T</kbd>
              <span>新建标签页</span>
            </div>
            <div className="shortcut-item">
              {isMac ? (
                <kbd>⌘</kbd>
              ) : (
                <>
                  <kbd>Ctrl</kbd> + <kbd>Shift</kbd>
                </>
              )}{' '}
              + <kbd>W</kbd>
              <span>关闭标签页</span>
            </div>
            <div className="shortcut-item">
              {isMac ? <kbd>⌘</kbd> : <kbd>Ctrl</kbd>} + <kbd>Shift</kbd> + <kbd>F</kbd>
              <span>终端搜索</span>
            </div>
          </div>
        </div>
      </main>
    )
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
              <CodeOutlined className="tab-icon" />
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

      {/* 快速选择连接弹窗 */}
      <Modal
        title="选择连接"
        open={quickSelectOpen}
        onCancel={() => setQuickSelectOpen(false)}
        footer={null}
        width={420}
        destroyOnHidden
        getContainer={document.body}
      >
        {connections.length > 0 ? (
          <List
            className="quick-select-list"
            dataSource={connections}
            renderItem={(conn) => (
              <List.Item className="quick-select-item" onClick={() => handleQuickSelect(conn)}>
                <List.Item.Meta
                  avatar={
                    <DesktopOutlined
                      style={{
                        fontSize: 20,
                        color: conn.color || 'var(--accent-color)',
                        marginTop: 4
                      }}
                    />
                  }
                  title={conn.name || `${conn.username}@${conn.host}`}
                  description={`${conn.username}@${conn.host}:${conn.port}`}
                />
              </List.Item>
            )}
          />
        ) : (
          <Empty description="暂无已保存的连接" />
        )}
      </Modal>
    </main>
  )
}
