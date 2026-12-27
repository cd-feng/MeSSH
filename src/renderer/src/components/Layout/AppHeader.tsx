import { useState, useEffect, type JSX } from 'react'
import {
  MinusOutlined,
  BorderOutlined,
  CloseOutlined,
  BlockOutlined,
  SunOutlined,
  MoonOutlined,
  ThunderboltOutlined,
  HeartOutlined,
  SettingOutlined,
  FileAddOutlined,
  FolderOpenOutlined,
  FullscreenOutlined,
  FullscreenExitOutlined
} from '@ant-design/icons'
import { App as AntApp, Tooltip } from 'antd'
import { useThemeStore, THEME_LABELS } from '../../stores/themeStore'
import type { ThemeMode } from '../../stores/themeStore'
import logo from '../../assets/messh.svg'
import { AiButton } from '../Ai/AiButton'
import './AppHeader.css'

interface AppHeaderProps {
  main: boolean
  title: string
  onNew: () => void
  onOpen: () => void
  onOpenKeys: () => void
  onOpenSettings: () => void
}

function ToolButton({
  label,
  icon,
  onClick
}: {
  label: string
  icon: JSX.Element
  onClick: () => void
}): JSX.Element {
  return (
    <Tooltip title={label} placement="bottom" mouseEnterDelay={0.35}>
      <button type="button" className="header-btn" aria-label={label} onClick={onClick}>
        {icon}
      </button>
    </Tooltip>
  )
}

/** 每个主题对应的切换按钮图标 */
const THEME_ICONS: Record<ThemeMode, JSX.Element> = {
  light: <SunOutlined />,
  dark: <MoonOutlined />,
  cyberpunk: <ThunderboltOutlined />,
  sakura: <HeartOutlined />
}

export function AppHeader({
  main,
  title,
  onNew,
  onOpen,
  onOpenKeys,
  onOpenSettings
}: AppHeaderProps): JSX.Element {
  const { mode, cycleMode } = useThemeStore()
  const { message } = AntApp.useApp()
  const [version, setVersion] = useState('')
  useEffect(() => {
    if (main)
      void window.api?.app
        .getVersion()
        .then(setVersion)
        .catch(() => setVersion(''))
  }, [main])
  const [maximized, setMaximized] = useState(false)
  const [fullScreen, setFullScreen] = useState(false)
  const isMac = navigator.platform.toLowerCase().includes('mac')

  useEffect(() => {
    const controls = window.api?.window
    if (!controls) return
    void controls.isMaximized().then(setMaximized)
    void controls.isFullScreen().then(setFullScreen)
    const disposeMax = controls.onMaximizedChange(setMaximized)
    const disposeFull = controls.onFullScreenChange(setFullScreen)
    return () => {
      disposeMax()
      disposeFull()
    }
  }, [])

  return (
    <header className="app-header">
      <div className="title-bar">
        {isMac && !fullScreen && <div className="traffic-light-spacer" />}
        <div className="header-brand">
          <img width="18" height="18" alt="" src={logo} draggable={false} />
          <span>{title}</span>
          {main && version && <span className="header-version">v{version}</span>}
        </div>
        {main && (
          <div className="header-actions">
            <ToolButton
              label={THEME_LABELS[mode] + '（点击切换）'}
              icon={THEME_ICONS[mode]}
              onClick={() => void cycleMode().catch(() => message.error('主题保存失败'))}
            />
            <ToolButton label="设置" icon={<SettingOutlined />} onClick={onOpenSettings} />
          </div>
        )}
        {!isMac && !fullScreen && (
          <div className="window-controls">
            <button
              type="button"
              className="header-btn"
              title="最小化窗口"
              aria-label="最小化窗口"
              onClick={() => window.api.window.minimize()}
            >
              <MinusOutlined />
            </button>
            <button
              type="button"
              className="header-btn"
              title={maximized ? '还原窗口' : '最大化窗口'}
              aria-label={maximized ? '还原窗口' : '最大化窗口'}
              onClick={() => window.api.window.maximize()}
            >
              {maximized ? <BlockOutlined /> : <BorderOutlined />}
            </button>
            <button
              type="button"
              className="header-btn close-btn"
              title="关闭窗口"
              aria-label="关闭窗口"
              onClick={() => window.api.window.close()}
            >
              <CloseOutlined />
            </button>
          </div>
        )}
      </div>
      {main && (
        <div className="session-tools" role="group" aria-label="会话工具栏">
          <ToolButton label="新建会话" icon={<FileAddOutlined />} onClick={() => onNew()} />
          <ToolButton
            label="打开会话管理"
            icon={
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="4" width="18" height="13" rx="2" />
                <path d="M8 21h8m-4-4v4M7 8l3 2.5L7 13m6 0h4" />
              </svg>
            }
            onClick={onOpen}
          />
          <ToolButton
            label="密钥管理器"
            icon={
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinejoin="round"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M10 12a6 6 0 1 1 3.5 3.5L11 18H8v3H3v-4z" />
                <circle cx="17.1" cy="8.1" r="1.3" fill="currentColor" stroke="none" />
              </svg>
            }
            onClick={onOpenKeys}
          />
          <ToolButton
            label="文件管理"
            icon={<FolderOpenOutlined />}
            onClick={() => window.api.window.openFiles()}
          />
          <span className="tool-divider" aria-hidden="true" />
          <AiButton />
          <span className="tool-divider" aria-hidden="true" />
          <ToolButton
            label={fullScreen ? '退出全屏' : '全屏'}
            icon={fullScreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
            onClick={() => window.api.window.toggleFullScreen()}
          />
        </div>
      )}
    </header>
  )
}
