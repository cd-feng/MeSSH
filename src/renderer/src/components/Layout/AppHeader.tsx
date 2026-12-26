import { useState, useEffect, type JSX } from 'react'
import {
  MinusOutlined,
  BorderOutlined,
  CloseOutlined,
  BlockOutlined,
  SunOutlined,
  MoonOutlined,
  ThunderboltOutlined,
  CloudOutlined,
  ExperimentOutlined,
  CoffeeOutlined,
  BulbOutlined,
  HeartOutlined,
  SettingOutlined,
  CodeOutlined
} from '@ant-design/icons'
import { App as AntApp, Input, Tooltip } from 'antd'
import { useThemeStore, THEME_LABELS } from '../../stores/themeStore'
import type { ThemeMode } from '../../stores/themeStore'
import './AppHeader.css'

interface AppHeaderProps {
  onOpenSettings?: () => void
  onQuickConnect?: (value: string) => boolean
}

/** 每个主题对应的切换按钮图标 */
const THEME_ICONS: Record<ThemeMode, JSX.Element> = {
  light: <SunOutlined />,
  dark: <MoonOutlined />,
  cyberpunk: <ThunderboltOutlined />,
  nord: <CloudOutlined />,
  dracula: <ExperimentOutlined />,
  gruvbox: <CoffeeOutlined />,
  'solarized-light': <BulbOutlined />,
  'rose-pine-dawn': <HeartOutlined />
}

export function AppHeader({ onOpenSettings, onQuickConnect }: AppHeaderProps): JSX.Element {
  const { mode, cycleMode } = useThemeStore()
  const { message } = AntApp.useApp()
  const [isMaximized, setIsMaximized] = useState(false)
  const [platform, setPlatform] = useState<string>('darwin')
  const [quickConnectValue, setQuickConnectValue] = useState('')

  useEffect(() => {
    // Electron 环境下才调用 preload API
    if (!window.api) return

    // 获取平台信息
    window.api.app.getPlatform().then(setPlatform)

    // 获取窗口初始状态
    window.api.window.isMaximized().then(setIsMaximized)

    // 监听窗口最大化状态变化
    const disposeMaximized = window.api.window.onMaximizedChange(setIsMaximized)
    return disposeMaximized
  }, [])

  const isMac = platform === 'darwin'

  // 提示文案：显示当前主题名 + "点击切换"
  const tooltipText = `${THEME_LABELS[mode]}（点击切换）`

  const handleQuickConnect = (value: string): void => {
    const normalizedValue = value.trim()
    if (!normalizedValue || !onQuickConnect) return
    if (onQuickConnect(normalizedValue)) {
      setQuickConnectValue('')
    }
  }

  return (
    <header className="app-header">
      {/* macOS 红绿灯区域占位 */}
      {isMac && <div className="traffic-light-spacer" />}

      <div className="header-brand" aria-label="MeSSH">
        <CodeOutlined />
        <span className="header-brand-name">MeSSH</span>
      </div>

      {onQuickConnect && (
        <div className="header-quick-connect">
          <Input.Search
            value={quickConnectValue}
            placeholder="user@host[:port]"
            aria-label="快速连接"
            enterButton="连接"
            onChange={(event) => setQuickConnectValue(event.target.value)}
            onSearch={handleQuickConnect}
          />
        </div>
      )}

      {/* 右侧工具栏 */}
      <div className="header-actions">
        {/* 设置面板 */}
        {onOpenSettings && (
          <Tooltip title="设置">
            <button type="button" className="header-btn" aria-label="设置" onClick={onOpenSettings}>
              <SettingOutlined />
            </button>
          </Tooltip>
        )}

        {/* 主题切换：沿主题列表顺序循环 */}
        <Tooltip title={tooltipText} placement="bottomRight">
          <button
            type="button"
            className="header-btn theme-btn"
            aria-label={tooltipText}
            onClick={() => void cycleMode().catch(() => message.error('主题保存失败'))}
          >
            {THEME_ICONS[mode]}
          </button>
        </Tooltip>

        {/* Windows/Linux 窗口控制按钮 */}
        {!isMac && (
          <div className="window-controls">
            <button
              type="button"
              className="header-btn window-btn"
              aria-label="最小化窗口"
              onClick={() => window.api?.window.minimize()}
            >
              <MinusOutlined />
            </button>
            <button
              type="button"
              className="header-btn window-btn"
              aria-label={isMaximized ? '还原窗口' : '最大化窗口'}
              onClick={() => window.api?.window.maximize()}
            >
              {isMaximized ? <BlockOutlined /> : <BorderOutlined />}
            </button>
            <button
              className="header-btn window-btn close-btn"
              type="button"
              aria-label="关闭窗口"
              onClick={() => window.api?.window.close()}
            >
              <CloseOutlined />
            </button>
          </div>
        )}
      </div>
    </header>
  )
}
