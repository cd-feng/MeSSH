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
import { MovableModal } from '../Layout/movable-modal'
import { useEffect, useState, type JSX } from 'react'
import { App as AntApp, Button, InputNumber, Modal, Segmented, Switch } from 'antd'
import {
  ApiOutlined,
  BgColorsOutlined,
  CheckOutlined,
  CloudDownloadOutlined,
  CodeOutlined,
  ExportOutlined,
  GithubOutlined,
  HeartOutlined,
  InfoCircleOutlined,
  MoonOutlined,
  ReloadOutlined,
  SaveOutlined,
  SafetyCertificateOutlined,
  SunOutlined,
  ThunderboltOutlined
} from '@ant-design/icons'
import type { AiSection } from '../../../../shared/ai'
import { AiSettingsSection } from './AiSettingsSection'
import { aiChange, aiChanged, aiFailure, aiIssue, startAiDraft, type AiDraft } from './ai-settings'
import type { ServerMonitorInterval } from '../../../../shared/server-metrics'
import { UPDATE_RELEASES_URL, UPDATE_REPO_URL } from '../../../../shared/update'
import { THEME_CYCLE, THEME_LABELS, useThemeStore, type ThemeMode } from '../../stores/themeStore'
import { THEME_PALETTES } from '../../styles/theme-palettes'
import { useSettingsStore, type AppSettings } from '../../stores/settingsStore'
import { useUpdateStore } from '../../stores/updateStore'
import { hasSettingsChanged } from './settings-diff'
import logo from '../../assets/messh.svg'
import './SettingsModal.css'

interface SettingsModalProps {
  open: boolean
  onClose: () => void
  initialSection?: AiSection
}

interface SectionMeta {
  id: AiSection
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
    description: '超时与保活',
    icon: <SafetyCertificateOutlined />
  },
  { id: 'ai', label: 'AI 助手', description: '模型、联网与命令权限', icon: <ApiOutlined /> },
  { id: 'about', label: '关于', description: '版本与生效说明', icon: <InfoCircleOutlined /> }
]

/** 主题卡片图标 */
const THEME_ICONS: Record<ThemeMode, JSX.Element> = {
  light: <SunOutlined />,
  dark: <MoonOutlined />,
  cyberpunk: <ThunderboltOutlined />,
  sakura: <HeartOutlined />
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

export function SettingsModal({
  open,
  onClose,
  initialSection = 'appearance'
}: SettingsModalProps): JSX.Element {
  const mode = useThemeStore((state) => state.mode)
  const setMode = useThemeStore((state) => state.setMode)
  const settings = useSettingsStore((state) => state.settings)
  const updateSettings = useSettingsStore((state) => state.updateSettings)
  const updateState = useUpdateStore((state) => state.state)
  const openUpdateModal = useUpdateStore((state) => state.openModal)

  const [section, setSection] = useState<AiSection>()
  const activeSection = section ?? initialSection
  const [ai, setAi] = useState<AiDraft>()
  const [aiBusy, setAiBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [edits, setEdits] = useState<Partial<AppSettings>>({})
  const [version, setVersion] = useState('')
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
  const generalDirty = themeDirty || hasSettingsChanged(settings, effective)
  const aiDirty = !!ai && aiChanged(ai)
  const dirty = generalDirty || aiDirty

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

  const close = (): void => {
    setSection(undefined)
    setAi(undefined)
    setAiBusy(false)
    setModeAtOpen(null)
    setEdits({})
    onClose()
  }

  const handleCancel = (): void => {
    if (saving) return
    // 主题是即时预览的，取消必须还原，否则“取消”名不副实。
    if (themeDirty && modeAtOpen !== null) setMode(modeAtOpen)
    close()
  }

  const handleSave = async (): Promise<void> => {
    if (saving || aiBusy || !dirty) return
    const issue = ai && aiDirty && aiIssue(ai, 'save')
    if (issue) {
      setSection('ai')
      message.warning(issue)
      return
    }
    setSaving(true)
    let aiSaved = false
    try {
      if (ai && aiDirty) {
        const config = await window.api.ai.saveConfig(aiChange(ai))
        setAi(startAiDraft(config))
        aiSaved = true
      }
      if (generalDirty) await updateSettings({ ...edits, ...(themeDirty ? { theme: mode } : {}) })
      message.success('设置已保存')
      close()
    } catch (error) {
      if (aiDirty && !aiSaved) {
        setSection('ai')
        message.error('AI 设置保存失败，' + aiFailure(error))
      } else {
        message.error(aiSaved ? 'AI 设置已保存，其他偏好保存失败，请重试' : '设置保存失败')
      }
    } finally {
      setSaving(false)
    }
  }

  const handleCheckUpdate = async (): Promise<void> => {
    const api = window.api?.update
    if (!api) return
    try {
      const next = await api.check()
      if (next.status === 'available' || next.status === 'downloaded') {
        openUpdateModal()
      } else if (next.status === 'up-to-date') {
        message.success(`当前已是最新版本 v${next.currentVersion}`)
      } else if (next.status === 'error' && next.error) {
        message.error(next.error)
      }
    } catch (error) {
      message.error(error instanceof Error ? error.message : '检查更新失败')
    }
  }

  return (
    <Modal
      modalRender={MovableModal}
      open={open}
      onCancel={handleCancel}
      centered
      width="min(880px, calc(100vw - 48px))"
      destroyOnHidden
      closable={!saving}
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
            <Button disabled={saving} onClick={handleCancel}>
              取消
            </Button>
            <Button
              type="primary"
              icon={<SaveOutlined />}
              loading={saving}
              disabled={!dirty || aiBusy}
              onClick={handleSave}
            >
              保存
            </Button>
          </div>
        </div>
      }
    >
      <div className="settings-layout" inert={saving}>
        <nav className="settings-nav" aria-label="设置分类">
          {SECTIONS.map((section) => {
            const isActive = activeSection === section.id
            return (
              <button
                key={section.id}
                type="button"
                className={`settings-nav-item ${isActive ? 'settings-nav-item-active' : ''}`}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => setSection(section.id)}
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

        <div className="settings-content" key={activeSection}>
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
                      记住窗口位置和大小
                    </label>
                    <p className="setting-row-desc">
                      下次启动时恢复主窗口的位置、大小和最大化状态。
                    </p>
                  </div>
                  <div className="setting-row-control">
                    <Switch
                      id="settings-remember-window-size"
                      checked={effective.rememberWindowSize ?? true}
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

                <div className="setting-row">
                  <div className="setting-row-main">
                    <label className="setting-row-label" htmlFor="settings-server-monitor">
                      服务器状态栏监控
                    </label>
                    <p className="setting-row-desc">
                      在底部状态栏实时显示当前活动标签服务器的
                      CPU、内存与网卡速率（仅采集当前可见标签）。
                    </p>
                  </div>
                  <div className="setting-row-control">
                    <Switch
                      id="settings-server-monitor"
                      checked={effective.serverMonitorEnabled ?? true}
                      onChange={(value) => handleFieldChange('serverMonitorEnabled', value)}
                    />
                  </div>
                </div>

                {(effective.serverMonitorEnabled ?? true) && (
                  <div className="setting-row">
                    <div className="setting-row-main">
                      <span className="setting-row-label">监控刷新间隔</span>
                      <p className="setting-row-desc">
                        读取服务器资源状态的采样频率，默认 1 秒，保存后立即生效。
                      </p>
                    </div>
                    <div className="setting-row-control">
                      <Segmented
                        size="small"
                        value={effective.serverMonitorInterval ?? 1}
                        options={[
                          { label: '1 秒', value: 1 },
                          { label: '2 秒', value: 2 },
                          { label: '5 秒', value: 5 }
                        ]}
                        onChange={(value) =>
                          handleFieldChange('serverMonitorInterval', value as ServerMonitorInterval)
                        }
                      />
                    </div>
                  </div>
                )}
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

          {open && activeSection === 'ai' && (
            <AiSettingsSection draft={ai} onChange={setAi} onBusy={setAiBusy} />
          )}

          {activeSection === 'about' && (
            <section className="settings-section">
              <header className="settings-section-head">
                <h3 className="settings-section-title">关于</h3>
                <p className="settings-section-desc">版本信息、自动更新与设置生效时机。</p>
              </header>

              <div className="about-card">
                <div className="about-brand-row">
                  <div className="about-brand">
                    <img src={logo} width="20" height="20" className="about-brand-icon" alt="" />
                    <span className="about-brand-name">MeSSH</span>
                    <span className="about-brand-version">{version ? `v${version}` : '—'}</span>
                  </div>
                  <div className="about-update-actions">
                    {updateState.release &&
                    (updateState.status === 'available' ||
                      updateState.status === 'downloading' ||
                      updateState.status === 'downloaded') ? (
                      <Button
                        type="primary"
                        size="small"
                        icon={<CloudDownloadOutlined />}
                        onClick={openUpdateModal}
                      >
                        {updateState.status === 'downloaded'
                          ? '打开新版本'
                          : updateState.status === 'downloading'
                            ? `下载中 ${updateState.progress?.percent ?? 0}%`
                            : `更新至 v${updateState.release.version}`}
                      </Button>
                    ) : (
                      <Button
                        size="small"
                        icon={<ReloadOutlined />}
                        loading={updateState.status === 'checking'}
                        onClick={() => void handleCheckUpdate()}
                      >
                        检查更新
                      </Button>
                    )}
                  </div>
                </div>
                <p className="about-desc">跨平台 SSH 客户端 · Electron + React + xterm.js</p>
                <div className="about-links">
                  <a
                    href={UPDATE_REPO_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="about-repo-link"
                    title="在浏览器中打开 GitHub 仓库"
                  >
                    <GithubOutlined />
                    <span>GitHub 仓库</span>
                  </a>
                  <a
                    href={UPDATE_RELEASES_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="about-repo-link"
                    title="在浏览器中打开 Releases 发布页"
                  >
                    <ExportOutlined />
                    <span>Releases 发布页</span>
                  </a>
                </div>
                {updateState.status === 'up-to-date' && updateState.checkedAt && (
                  <p className="about-update-status">当前已是最新版本</p>
                )}
                {updateState.status === 'error' && updateState.error && (
                  <p className="about-update-status about-update-error">{updateState.error}</p>
                )}
              </div>

              <div className="settings-group" style={{ marginTop: 14 }}>
                <div className="setting-row">
                  <div className="setting-row-main">
                    <label className="setting-row-label" htmlFor="settings-auto-check-updates">
                      自动检查更新
                    </label>
                    <p className="setting-row-desc">
                      启动后及每 6 小时检查 GitHub Releases 新版本，仅提醒不强制重启。
                    </p>
                  </div>
                  <div className="setting-row-control">
                    <Switch
                      id="settings-auto-check-updates"
                      checked={effective.autoCheckUpdates ?? true}
                      onChange={(value) => handleFieldChange('autoCheckUpdates', value)}
                    />
                  </div>
                </div>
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
  )
}
