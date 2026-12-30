import { useEffect, useRef, useState, useCallback, type JSX } from 'react'
import { Button, ConfigProvider, theme, App as AntApp, type ThemeConfig } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { AppHeader } from './components/Layout/AppHeader'
import { AiPanel } from './components/Ai/AiPanel'
import { attachSession } from './components/Ai/tab-actions'
import { connectAssistantView } from './components/Ai/assistant-bridge'
import type { AiSection } from '../../shared/ai'
import { LoginModal } from './components/Connection/LoginModal'
import { FileWindow } from './components/Sftp/FileWindow'
import { SessionManager } from './components/Layout/SessionManager'
import { KeyManagerModal } from './components/Settings/KeyManagerModal'
import { useKeyStore } from './stores/keyStore'
import type { ConnectionSummary, StoredConnection } from '../../shared/store'
import { MainContent } from './components/Layout/MainContent'
import { ConnectionForm } from './components/Connection/ConnectionForm'
import { HostKeyPromptModal } from './components/Connection/HostKeyPromptModal'
import { SettingsModal } from './components/Settings/SettingsModal'
import { UpdateModal } from './components/Update/UpdateModal'
import { useThemeStore, initTheme, THEME_CYCLE, type ThemeMode } from './stores/themeStore'
import { THEME_PALETTES } from './styles/theme-palettes'
import { useSettingsStore } from './stores/settingsStore'
import { listenForUpdates, useUpdateStore } from './stores/updateStore'
import { refreshConnections, useConnectionStore } from './stores/connectionStore'
import { shouldPreventRendererReload } from './components/Terminal/terminal-shortcuts'
import displacement from './assets/glass-displacement.svg?inline'
import './styles/index.css'

function AppContent(): JSX.Element {
  const themeMode = useThemeStore((state) => state.mode)
  const role = window.api?.window.role ?? 'main'
  const manager = role === 'manager'
  const files = role === 'files'
  const [editor, setEditor] = useState<{
    editing?: StoredConnection
    groupId?: string
    error?: string
  } | null>(null)
  const [settingsSection, setSettingsSection] = useState<AiSection>()
  const [keysOpen, setKeysOpen] = useState(false)
  const [hostKeyOpen, setHostKeyOpen] = useState(false)
  const [loginOpen, setLoginOpen] = useState(false)
  const mainModalSyncedRef = useRef(false)
  const notifiedVersionRef = useRef<string | undefined>(undefined)
  const { message, notification } = AntApp.useApp()
  const updateState = useUpdateStore((state) => state.state)
  const updateModalOpen = useUpdateStore((state) => state.modalOpen)
  const openUpdateModal = useUpdateStore((state) => state.openModal)
  const openNew = useCallback((groupId?: string) => window.api.window.openEditor({ groupId }), [])
  const openManager = useCallback(() => window.api?.window.openManager(), [])
  const openKeys = useCallback(() => setKeysOpen(true), [])
  const mainModalOpen =
    role === 'main' &&
    (keysOpen || hostKeyOpen || loginOpen || !!settingsSection || updateModalOpen)

  useEffect(() => {
    if (role !== 'main') return
    if (!mainModalOpen && !mainModalSyncedRef.current) return
    mainModalSyncedRef.current = true
    window.api?.window?.setMainModalOpen?.(mainModalOpen)
  }, [role, mainModalOpen])

  useEffect(() => {
    if (role !== 'main') return
    return () => {
      if (mainModalSyncedRef.current) {
        window.api?.window?.setMainModalOpen?.(false)
      }
    }
  }, [role])

  useEffect(() => {
    if (role !== 'main' || !window.api?.window.aiView) return
    return connectAssistantView({ openNew, openManager, openKeys, settings: setSettingsSection })
  }, [role, openKeys, openManager, openNew])

  useEffect(() => {
    if (role !== 'main') return
    return listenForUpdates()
  }, [role])

  useEffect(() => {
    if (role !== 'main') return
    const release = updateState.release
    if (
      updateState.status !== 'available' ||
      updateState.manual ||
      !release ||
      release.version === updateState.skippedVersion ||
      notifiedVersionRef.current === release.version
    ) {
      return
    }
    notifiedVersionRef.current = release.version
    const key = `messh-update-${release.version}`
    notification.info({
      key,
      placement: 'bottomRight',
      duration: 10,
      message: `发现 MeSSH 新版本 v${release.version}`,
      description: '点击查看更新说明并下载安装包，不会自动中断当前会话。',
      btn: (
        <Button
          type="primary"
          size="small"
          onClick={() => {
            notification.destroy(key)
            openUpdateModal()
          }}
        >
          查看更新
        </Button>
      )
    })
  }, [role, updateState, notification, openUpdateModal])

  useEffect(() => {
    if (files) document.title = '文件管理 · MeSSH'
    if (manager) document.title = '会话管理 · MeSSH'
    void initTheme()
    if (!window.api) return
    const dispose = window.api.store.onChanged((change) => {
      if (change === 'connections') void refreshConnections()
      if (change === 'keys') void useKeyStore.getState().loadKeys()
      if (role !== 'main' && change === 'theme') void initTheme()
    })
    void refreshConnections()
    return dispose
  }, [manager, files, role])

  useEffect(() => {
    if (role !== 'editor') return
    let current = true
    void window.api.window
      .editorTarget()
      .then(async ({ editingId, groupId }) => {
        const editing = editingId ? await window.api.store.getConnection(editingId) : undefined
        if (!current) return
        if (editingId && !editing) {
          setEditor({ error: '该会话已删除' })
          return
        }
        document.title = (editing ? '编辑会话' : '新建会话') + ' · MeSSH'
        setEditor({ editing, groupId })
      })
      .catch(() => {
        if (current) setEditor({ error: '无法读取会话，请检查系统密钥库' })
      })
    return () => {
      current = false
    }
  }, [role])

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
    async (connectionId: string) => {
      if (manager || role === 'editor') {
        window.api.window.connectSession(connectionId)
        return
      }
      const { connectionTimeout, keepaliveInterval } = useSettingsStore.getState().settings
      const sessionId = crypto.randomUUID()
      const getConnection = (): ConnectionSummary | undefined =>
        useConnectionStore.getState().connections.find((item) => item.id === connectionId)
      const original = getConnection()
      const key = 'ssh-connect-' + sessionId
      message.loading({
        content: original ? '正在连接 ' + original.name : '正在连接…',
        key,
        duration: 0
      })
      try {
        const result = await window.api.ssh.connect({
          connectionId,
          sessionId,
          timeout: connectionTimeout,
          keepaliveInterval
        })
        if (result.cancelled) {
          message.destroy(key)
          return
        }
        if (!result.success) {
          message.error({ content: '连接失败：' + result.error, key, duration: 5 })
          return
        }
        message.destroy(key)
        if (result.warning) message.warning(result.warning)
        const connection = getConnection() ?? original
        attachSession({
          tabId: crypto.randomUUID(),
          sessionId,
          connectionId,
          title: connection?.name || connection?.host || 'SSH',
          focus: true
        })
      } catch (error) {
        message.error({ content: '连接异常：' + String(error), key, duration: 5 })
      }
    },
    [manager, message, role]
  )

  useEffect(() => {
    if (role !== 'main' || !window.api) return
    const disposeConnect = window.api.window.onConnectSession(handleConnect)
    const disposeKeys = window.api.window.onOpenKeys(openKeys)
    const disposeSettings = window.api.window.onOpenSettings(() =>
      setSettingsSection((current) => current ?? 'appearance')
    )
    return () => {
      disposeConnect()
      disposeKeys()
      disposeSettings()
    }
  }, [handleConnect, role, openKeys])

  const handleEdit = (editingId: string): void => window.api.window.openEditor({ editingId })
  const title =
    role === 'main'
      ? 'MeSSH'
      : manager
        ? '会话管理'
        : files
          ? '文件管理'
          : editor?.editing
            ? '编辑会话'
            : '新建会话'

  return (
    <div className="app-layout">
      {/* 仅折射面板背后的图像，不对文字、图标或终端画布做滤镜处理。 */}
      <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}>
        <defs>
          <filter
            id="glass-lens"
            x="0"
            y="0"
            width="100%"
            height="100%"
            colorInterpolationFilters="sRGB"
          >
            <feImage
              href={displacement}
              width="100%"
              height="100%"
              preserveAspectRatio="none"
              result="lens"
            />
            <feDisplacementMap
              in="SourceGraphic"
              in2="lens"
              scale="32"
              xChannelSelector="R"
              yChannelSelector="G"
            />
          </filter>
        </defs>
      </svg>
      <AppHeader
        title={title}
        main={role === 'main'}
        onNew={openNew}
        onOpen={openManager}
        onOpenKeys={openKeys}
        onOpenSettings={() => setSettingsSection('appearance')}
      />
      {role === 'editor' ? (
        editor?.error ? (
          <div className="editor-error">{editor.error}</div>
        ) : (
          editor && (
            <ConnectionForm
              editing={editor.editing}
              defaultGroupId={editor.groupId}
              onClose={() => window.api.window.close()}
              onConnect={handleConnect}
            />
          )
        )
      ) : files ? (
        <FileWindow />
      ) : manager ? (
        <SessionManager
          onNewConnection={openNew}
          onEditConnection={handleEdit}
          onConnect={handleConnect}
        />
      ) : (
        <>
          <div className="app-body">
            <MainContent
              onNewConnection={openNew}
              onOpenManager={openManager}
              onConnect={handleConnect}
            />
            <AiPanel configure={() => setSettingsSection('ai')} />
          </div>
          <SettingsModal
            open={!!settingsSection}
            initialSection={settingsSection}
            onClose={() => setSettingsSection(undefined)}
          />
          <UpdateModal />
          <KeyManagerModal open={keysOpen} onClose={() => setKeysOpen(false)} />
        </>
      )}
      {(role === 'main' || files) && (
        <>
          <LoginModal
            onKeys={files ? () => window.api.window.openKeys() : openKeys}
            onOpenChange={role === 'main' ? setLoginOpen : undefined}
          />
          <HostKeyPromptModal onOpenChange={role === 'main' ? setHostKeyOpen : undefined} />
        </>
      )}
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
      fontSize: 12,
      controlHeight: 28,
      fontSizeLG: 14,
      colorBgContainer: antd.colorBgContainer,
      colorBgElevated: antd.colorBgElevated,
      colorBgLayout: antd.colorBgLayout,
      colorBorder: antd.colorBorder,
      colorText: antd.colorText,
      colorTextPlaceholder: antd.colorTextSecondary,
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
