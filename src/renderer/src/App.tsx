import { useEffect, useState, useCallback, type JSX } from 'react'
import { ConfigProvider, theme, App as AntApp, type ThemeConfig } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { AppHeader } from './components/Layout/AppHeader'
import { Sidebar } from './components/Layout/Sidebar'
import { MainContent } from './components/Layout/MainContent'
import { ConnectionForm } from './components/Connection/ConnectionForm'
import { HostKeyPromptModal } from './components/Connection/HostKeyPromptModal'
import { SettingsModal } from './components/Settings/SettingsModal'
import { useThemeStore, initTheme, THEME_CYCLE, type ThemeMode } from './stores/themeStore'
import { THEME_PALETTES } from './styles/theme-palettes'
import { useTerminalStore } from './stores/terminalStore'
import { useSettingsStore } from './stores/settingsStore'
import { useConnectionStore, type ConnectionConfig } from './stores/connectionStore'
import { parseQuickConnect, type QuickConnectTarget } from './utils/quickConnect'
import { shouldPreventRendererReload } from './components/Terminal/terminal-shortcuts'
import './styles/index.css'

function AppContent(): JSX.Element {
  const themeMode = useThemeStore((state) => state.mode)
  const { settings } = useSettingsStore()
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [connectionFormOpen, setConnectionFormOpen] = useState(false)
  const [defaultGroupId, setDefaultGroupId] = useState<string | undefined>(undefined)
  const [quickConnectTarget, setQuickConnectTarget] = useState<QuickConnectTarget | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const [editingConnectionId, setEditingConnectionId] = useState<string | null>(null)
  const addTab = useTerminalStore((state) => state.addTab)
  const connections = useConnectionStore((state) => state.connections)
  const { message } = AntApp.useApp()

  useEffect(() => {
    initTheme()
  }, [])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', themeMode)
  }, [themeMode])

  useEffect(() => {
    if (import.meta.env.DEV) return

    const preventUnexpectedReload = (event: KeyboardEvent): void => {
      const targetIsTerminal =
        event.target instanceof Element && event.target.closest('.xterm') !== null
      if (
        shouldPreventRendererReload({
          key: event.key,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          isMac: navigator.platform.toLowerCase().includes('mac'),
          targetIsTerminal
        })
      ) {
        event.preventDefault()
      }
    }

    window.addEventListener('keydown', preventUnexpectedReload, true)
    return () => window.removeEventListener('keydown', preventUnexpectedReload, true)
  }, [])

  const handleConnect = useCallback(
    async (connection: ConnectionConfig) => {
      if (!window.api?.ssh) {
        message.error('SSH 功能不可用（非 Electron 环境）')
        return
      }
      const tabId = crypto.randomUUID()
      const sessionId = crypto.randomUUID()
      message.loading({
        content: `正在连接 ${connection.host}...`,
        key: 'ssh-connect',
        duration: 0
      })

      try {
        const result = await window.api.ssh.connect({
          sessionId,
          host: connection.host,
          port: connection.port,
          username: connection.username,
          authType: connection.authType,
          password: connection.password,
          keyId: connection.keyId,
          passphrase: connection.passphrase,
          timeout: settings.connectionTimeout,
          keepaliveInterval: settings.keepaliveInterval
        })

        if (result.success) {
          message.success({ content: '连接成功', key: 'ssh-connect' })
          addTab({
            id: tabId,
            sessionId,
            title: connection.name || `${connection.username}@${connection.host}`,
            connectionId: connection.id,
            type: 'terminal'
          })
        } else {
          message.error({
            content: `连接失败: ${result.error}`,
            key: 'ssh-connect',
            duration: 5
          })
        }
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err)
        message.error({
          content: `连接异常: ${errorMessage}`,
          key: 'ssh-connect',
          duration: 5
        })
      }
    },
    [addTab, message, settings]
  )

  const handleNewConnection = useCallback((groupId?: string) => {
    setEditingConnectionId(null)
    setDefaultGroupId(groupId)
    setQuickConnectTarget(null)
    setConnectionFormOpen(true)
  }, [])

  const handleEditConnection = useCallback((id: string) => {
    setEditingConnectionId(id)
    setQuickConnectTarget(null)
    setConnectionFormOpen(true)
  }, [])

  const handleQuickConnect = useCallback(
    (value: string): boolean => {
      try {
        const target = parseQuickConnect(value)
        const existingConnection = connections.find(
          (connection) =>
            connection.username === target.username &&
            connection.host.toLowerCase() === target.host.toLowerCase() &&
            connection.port === target.port
        )

        if (existingConnection) {
          void handleConnect(existingConnection)
        } else {
          setEditingConnectionId(null)
          setDefaultGroupId(undefined)
          setQuickConnectTarget(target)
          setConnectionFormOpen(true)
        }
        return true
      } catch (error) {
        message.warning(error instanceof Error ? error.message : '快速连接格式无效')
        return false
      }
    },
    [connections, handleConnect, message]
  )

  const handleConnectionFormClose = useCallback((): void => {
    setConnectionFormOpen(false)
    setQuickConnectTarget(null)
  }, [])

  return (
    <div className="app-layout">
      <AppHeader onOpenSettings={() => setSettingsOpen(true)} onQuickConnect={handleQuickConnect} />
      <div className="app-body">
        <Sidebar
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => setSidebarCollapsed(!sidebarCollapsed)}
          onNewConnection={handleNewConnection}
          onEditConnection={handleEditConnection}
          onConnect={handleConnect}
        />
        <MainContent onNewConnection={handleNewConnection} onConnect={handleConnect} />
      </div>

      <ConnectionForm
        open={connectionFormOpen}
        editingId={editingConnectionId}
        defaultGroupId={defaultGroupId}
        initialTarget={quickConnectTarget}
        onClose={handleConnectionFormClose}
        onConnect={handleConnect}
      />

      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />

      {/* 主机密钥确认：挂在应用级，任何入口发起的连接都能弹出 */}
      <HostKeyPromptModal />
    </div>
  )
}

/** AntD 算法映射：由每套色板声明浅色或深色算法 */
const ANT_ALGORITHMS = {
  default: theme.defaultAlgorithm,
  dark: theme.darkAlgorithm
}

/**
 * 由 `theme-palettes.ts` 派生 AntD 主题配置。
 * 颜色只在那里定义一次，避免 AntD 组件与 CSS 令牌各自漂移。
 */
function createAntTheme(mode: keyof typeof THEME_PALETTES): ThemeConfig {
  const { antd } = THEME_PALETTES[mode]
  return {
    algorithm: ANT_ALGORITHMS[antd.algorithm],
    token: {
      colorPrimary: antd.colorPrimary,
      colorSuccess: antd.colorSuccess,
      colorError: antd.colorError,
      colorWarning: antd.colorWarning,
      borderRadius: 6,
      fontSize: 13,
      colorBgContainer: antd.colorBgContainer,
      colorBgElevated: antd.colorBgElevated,
      colorBgLayout: antd.colorBgLayout,
      colorBorder: antd.colorBorder,
      colorText: antd.colorText,
      colorTextSecondary: antd.colorTextSecondary
    },
    // 亮色主按钮用深字，但 Tooltip 等深底浮层仍需 AntD 默认的浅字。
    components: { Button: { primaryColor: antd.primaryColor } }
  }
}

const ANT_THEME_MAP = Object.fromEntries(
  THEME_CYCLE.map((mode) => [mode, createAntTheme(mode)])
) as Record<ThemeMode, ThemeConfig>

function App(): JSX.Element {
  const themeMode = useThemeStore((state) => state.mode)
  const antTheme = ANT_THEME_MAP[themeMode]

  return (
    <ConfigProvider theme={antTheme} locale={zhCN}>
      <AntApp style={{ height: '100%' }}>
        <AppContent />
      </AntApp>
    </ConfigProvider>
  )
}

export default App
