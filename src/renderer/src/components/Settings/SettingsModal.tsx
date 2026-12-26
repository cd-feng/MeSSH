/**
 * 设置页面（居中弹窗形态，替代原来的右侧抽屉）
 *
 * 状态模型（刻意不用 effect 同步 state）：
 * - 展示值 = 已保存设置 + 用户本次编辑的叠加层（`edits`），因此永远与 store 一致，
 *   不需要“打开时拷贝一份”的快照，也不会出现过期值闪现。
 * - **主题为即时预览**：首次点击主题卡片时记录基准主题，取消则还原，
 *   避免“点了取消却已生效”；面板打开期间头部被遮罩挡住，基准不会失真。
 * - 取消会清空 `edits`；保存后 store 即最新值，清空 `edits` 结果不变。
 */
import { useEffect, useState, type JSX } from 'react'
import { App as AntApp, Button, InputNumber, Modal, Switch } from 'antd'
import {
  BgColorsOutlined,
  CheckOutlined,
  CodeOutlined,
  CloudOutlined,
  ExperimentOutlined,
  CoffeeOutlined,
  BulbOutlined,
  HeartOutlined,
  InfoCircleOutlined,
  KeyOutlined,
  MoonOutlined,
  SaveOutlined,
  SafetyCertificateOutlined,
  SunOutlined,
  ThunderboltOutlined
} from '@ant-design/icons'
import { THEME_CYCLE, THEME_LABELS, useThemeStore, type ThemeMode } from '../../stores/themeStore'
import { THEME_PALETTES } from '../../styles/theme-palettes'
import { useSettingsStore, type AppSettings } from '../../stores/settingsStore'
import { KeyManagerModal } from './KeyManagerModal'
import { hasSettingsChanged } from './settings-diff'
import './SettingsModal.css'

interface SettingsModalProps {
  open: boolean
  onClose: () => void
}

type SectionId = 'appearance' | 'terminal' | 'connection' | 'about'

interface SectionMeta {
  id: SectionId
  label: string
  description: string
  icon: JSX.Element
}

const SECTIONS: SectionMeta[] = [
  { id: 'appearance', label: '外观', description: '主题与配色', icon: <BgColorsOutlined /> },
  { id: 'terminal', label: '终端', description: '字体与回滚', icon: <CodeOutlined /> },
  {
    id: 'connection',
    label: '连接与认证',
    description: '密钥与保活',
    icon: <SafetyCertificateOutlined />
  },
  { id: 'about', label: '关于', description: '版本与生效说明', icon: <InfoCircleOutlined /> }
]

/** 主题卡片图标 */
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

/** 两处预览都沿用实际的终端字体和 ANSI 色，玻璃则从各自的 data-theme 继承。 */
function TerminalSample({ mode, size }: { mode: ThemeMode; size: number }): JSX.Element {
  const { xterm, terminalTypography } = THEME_PALETTES[mode]
  const { fontFamily, fontWeight, lineHeight, letterSpacing } = terminalTypography
  return (
    <span
      className="terminal-preview-text"
      style={{
        fontFamily,
        fontWeight,
        lineHeight,
        letterSpacing,
        fontSize: size,
        color: xterm.foreground
      }}
    >
      <span style={{ color: xterm.green }}>dev@atlas</span>{' '}
      <span style={{ color: xterm.cyan }}>~</span> <span style={{ color: xterm.blue }}>%</span> ls
      <span className="terminal-preview-cursor" style={{ backgroundColor: xterm.cursor }} />
    </span>
  )
}

export function SettingsModal({ open, onClose }: SettingsModalProps): JSX.Element {
  const mode = useThemeStore((state) => state.mode)
  const setMode = useThemeStore((state) => state.setMode)
  const settings = useSettingsStore((state) => state.settings)
  const updateSettings = useSettingsStore((state) => state.updateSettings)

  const [activeSection, setActiveSection] = useState<SectionId>('appearance')
  const [edits, setEdits] = useState<Partial<AppSettings>>({})
  const [version, setVersion] = useState('')
  const [keyManagerOpen, setKeyManagerOpen] = useState(false)
  /** 首次预览主题时记录的基准主题；null 表示本次未改动主题 */
  const [modeAtOpen, setModeAtOpen] = useState<ThemeMode | null>(null)
  const { message } = AntApp.useApp()

  // 拉取版本号属于“订阅外部系统”，setState 发生在异步回调里。
  useEffect(() => {
    if (!open) return

    let cancelled = false
    window.api?.app
      ?.getVersion?.()
      .then((value) => {
        if (!cancelled) setVersion(value)
      })
      .catch(() => {
        if (!cancelled) setVersion('')
      })

    return () => {
      cancelled = true
    }
  }, [open])

  /** 展示值 = 已保存设置叠加本次编辑 */
  const effective: AppSettings = { ...settings, ...edits }
  const themeDirty = modeAtOpen !== null && mode !== modeAtOpen
  const dirty = themeDirty || hasSettingsChanged(settings, effective)

  const handleFieldChange = <K extends keyof AppSettings>(
    field: K,
    value: AppSettings[K]
  ): void => {
    setEdits((prev): Partial<AppSettings> => ({ ...prev, [field]: value }))
  }

  const handleThemeSelect = (next: ThemeMode): void => {
    if (modeAtOpen === null) setModeAtOpen(useThemeStore.getState().mode)
    setMode(next)
  }

  const handleCancel = (): void => {
    // 主题是即时预览的，取消必须还原，否则“取消”名不副实。
    if (themeDirty && modeAtOpen !== null) setMode(modeAtOpen)
    setModeAtOpen(null)
    setEdits({})
    onClose()
  }

  const handleSave = async (): Promise<void> => {
    try {
      await updateSettings({ ...edits, ...(themeDirty ? { theme: mode } : {}) })
      setModeAtOpen(null)
      setEdits({})
      message.success('设置已保存')
      onClose()
    } catch (error) {
      console.error('设置保存失败:', error)
      message.error('设置保存失败')
    }
  }

  return (
    <>
      <Modal
        open={open}
        onCancel={handleCancel}
        centered
        width="min(880px, calc(100vw - 48px))"
        destroyOnHidden
        maskClosable={false}
        className="settings-modal"
        title={
          <div className="settings-modal-title">
            <span className="settings-modal-title-main">设置</span>
            <span className="settings-modal-title-sub">偏好保存在本机</span>
          </div>
        }
        styles={{
          content: { padding: 0, overflow: 'hidden' },
          header: {
            marginBottom: 0,
            padding: '16px 24px 14px',
            borderBottom: '1px solid var(--glass-seam)'
          },
          body: { padding: 0 },
          footer: {
            marginTop: 0,
            padding: '12px 24px',
            borderTop: '1px solid var(--glass-seam)'
          }
        }}
        footer={
          <div className="settings-modal-footer">
            <span className="settings-modal-footer-note">
              {version ? `MeSSH v${version}` : 'MeSSH'}
              {dirty && <em className="settings-modal-dirty">有未保存的修改</em>}
            </span>
            <div className="settings-modal-footer-actions">
              <Button onClick={handleCancel}>取消</Button>
              <Button type="primary" icon={<SaveOutlined />} disabled={!dirty} onClick={handleSave}>
                保存
              </Button>
            </div>
          </div>
        }
      >
        <div className="settings-layout">
          <nav className="settings-nav" aria-label="设置分类">
            {SECTIONS.map((section) => {
              const isActive = activeSection === section.id
              return (
                <button
                  key={section.id}
                  type="button"
                  className={`settings-nav-item ${isActive ? 'settings-nav-item-active' : ''}`}
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => setActiveSection(section.id)}
                >
                  <span className="settings-nav-icon" aria-hidden="true">
                    {section.icon}
                  </span>
                  <span className="settings-nav-text">
                    <span className="settings-nav-label">{section.label}</span>
                    <span className="settings-nav-desc">{section.description}</span>
                  </span>
                </button>
              )
            })}
          </nav>

          <div className="settings-content">
            {activeSection === 'appearance' && (
              <section className="settings-section">
                <header className="settings-section-head">
                  <h3 className="settings-section-title">主题</h3>
                  <p className="settings-section-desc">
                    点击即时预览；按「取消」会还原为打开前的主题。
                  </p>
                </header>

                <div className="theme-grid">
                  {THEME_CYCLE.map((item) => {
                    const selected = mode === item
                    return (
                      <button
                        key={item}
                        type="button"
                        className={`theme-card ${selected ? 'theme-card-selected' : ''}`}
                        aria-pressed={selected}
                        onClick={() => handleThemeSelect(item)}
                      >
                        <span className="theme-card-preview" data-theme={item} aria-hidden="true">
                          <TerminalSample mode={item} size={12} />
                        </span>
                        <span className="theme-card-meta">
                          <span className="theme-card-icon" aria-hidden="true">
                            {THEME_ICONS[item]}
                          </span>
                          <span className="theme-card-label">{THEME_LABELS[item]}</span>
                          {selected && <CheckOutlined className="theme-card-check" />}
                        </span>
                      </button>
                    )
                  })}
                </div>

                <div className="settings-group" style={{ marginTop: 20 }}>
                  <div className="setting-row">
                    <div className="setting-row-main">
                      <label className="setting-row-label" htmlFor="settings-remember-window-size">
                        记住窗口大小
                      </label>
                      <p className="setting-row-desc">
                        开启后自动记住调整的窗口大小，并在下次启动时恢复。
                      </p>
                    </div>
                    <div className="setting-row-control">
                      <Switch
                        id="settings-remember-window-size"
                        checked={effective.rememberWindowSize ?? false}
                        onChange={(value) => handleFieldChange('rememberWindowSize', value)}
                      />
                    </div>
                  </div>
                </div>
              </section>
            )}

            {activeSection === 'terminal' && (
              <section className="settings-section">
                <header className="settings-section-head">
                  <h3 className="settings-section-title">终端</h3>
                  <p className="settings-section-desc">
                    字体样式随主题切换；字号、回滚和光标设置保存后应用于所有终端。
                  </p>
                </header>

                <div className="terminal-preview" aria-hidden="true">
                  <TerminalSample mode={mode} size={effective.fontSize} />
                </div>

                <div className="settings-group">
                  <div className="setting-row">
                    <div className="setting-row-main">
                      <label className="setting-row-label" htmlFor="settings-font-size">
                        字体大小
                      </label>
                      <p className="setting-row-desc">终端字符像素大小，范围 10–24。</p>
                    </div>
                    <div className="setting-row-control">
                      <InputNumber
                        id="settings-font-size"
                        min={10}
                        max={24}
                        value={effective.fontSize}
                        onChange={(value) => handleFieldChange('fontSize', value ?? 14)}
                      />
                    </div>
                  </div>

                  <div className="setting-row">
                    <div className="setting-row-main">
                      <label className="setting-row-label" htmlFor="settings-scrollback">
                        滚动缓冲行数
                      </label>
                      <p className="setting-row-desc">保留的历史行数，越大越占内存。</p>
                    </div>
                    <div className="setting-row-control">
                      <InputNumber
                        id="settings-scrollback"
                        min={1000}
                        max={100000}
                        step={1000}
                        value={effective.scrollback}
                        onChange={(value) => handleFieldChange('scrollback', value ?? 10000)}
                      />
                    </div>
                  </div>

                  <div className="setting-row">
                    <div className="setting-row-main">
                      <label className="setting-row-label" htmlFor="settings-cursor-blink">
                        光标闪烁
                      </label>
                      <p className="setting-row-desc">关闭后光标保持常亮，适合录制演示。</p>
                    </div>
                    <div className="setting-row-control">
                      <Switch
                        id="settings-cursor-blink"
                        checked={effective.cursorBlink}
                        onChange={(value) => handleFieldChange('cursorBlink', value)}
                      />
                    </div>
                  </div>
                </div>
              </section>
            )}

            {activeSection === 'connection' && (
              <section className="settings-section">
                <header className="settings-section-head">
                  <h3 className="settings-section-title">连接与认证</h3>
                  <p className="settings-section-desc">以下设置在下一次建立连接时生效。</p>
                </header>

                <div className="settings-group">
                  <div className="setting-row">
                    <div className="setting-row-main">
                      <span className="setting-row-label">密钥管理</span>
                      <p className="setting-row-desc">
                        生成 RSA / ED25519 密钥，或导入已有私钥文件。
                      </p>
                    </div>
                    <div className="setting-row-control">
                      <Button icon={<KeyOutlined />} onClick={() => setKeyManagerOpen(true)}>
                        管理密钥
                      </Button>
                    </div>
                  </div>

                  <div className="setting-row">
                    <div className="setting-row-main">
                      <label className="setting-row-label" htmlFor="settings-connect-timeout">
                        连接超时
                      </label>
                      <p className="setting-row-desc">TCP 建连与握手的等待上限。</p>
                    </div>
                    <div className="setting-row-control">
                      <InputNumber
                        id="settings-connect-timeout"
                        min={5}
                        max={60}
                        addonAfter="秒"
                        value={effective.connectionTimeout}
                        onChange={(value) => handleFieldChange('connectionTimeout', value ?? 20)}
                      />
                    </div>
                  </div>

                  <div className="setting-row">
                    <div className="setting-row-main">
                      <label className="setting-row-label" htmlFor="settings-keepalive">
                        心跳间隔
                      </label>
                      <p className="setting-row-desc">SSH 层保活探测间隔，避免空闲被回收。</p>
                    </div>
                    <div className="setting-row-control">
                      <InputNumber
                        id="settings-keepalive"
                        min={10}
                        max={120}
                        addonAfter="秒"
                        value={effective.keepaliveInterval}
                        onChange={(value) => handleFieldChange('keepaliveInterval', value ?? 30)}
                      />
                    </div>
                  </div>
                </div>
              </section>
            )}

            {activeSection === 'about' && (
              <section className="settings-section">
                <header className="settings-section-head">
                  <h3 className="settings-section-title">关于</h3>
                  <p className="settings-section-desc">版本信息与各项设置的生效时机。</p>
                </header>

                <div className="about-card">
                  <div className="about-brand">
                    <CodeOutlined className="about-brand-icon" aria-hidden="true" />
                    <span className="about-brand-name">MeSSH</span>
                    <span className="about-brand-version">{version ? `v${version}` : '—'}</span>
                  </div>
                  <p className="about-desc">跨平台 SSH 客户端 · Electron + React + xterm.js</p>
                </div>

                <ul className="about-list">
                  <li>主题切换立即生效，并保存在本机。</li>
                  <li>终端字体随主题即时切换；字号、回滚与光标设置保存后即时生效。</li>
                  <li>连接与认证设置在下一次连接时生效。</li>
                  <li>配置保存在本机 SQLite 数据库中。密码、私钥和私钥口令由系统加密。</li>
                </ul>
              </section>
            )}
          </div>
        </div>
      </Modal>

      <KeyManagerModal open={keyManagerOpen} onClose={() => setKeyManagerOpen(false)} />
    </>
  )
}
