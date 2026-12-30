import { useState, type JSX } from 'react'
import { App as AntApp, Button, Modal, Progress } from 'antd'
import {
  CheckCircleOutlined,
  CloudDownloadOutlined,
  ExportOutlined,
  FolderOpenOutlined,
  ReloadOutlined,
  RocketOutlined
} from '@ant-design/icons'
import { MovableModal } from '../Layout/movable-modal'
import { AiMarkdown } from '../Ai/AiMarkdown'
import { useUpdateStore } from '../../stores/updateStore'
import './UpdateModal.css'

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${(bytes / 1024 ** idx).toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`
}

function formatDate(iso?: string): string | undefined {
  if (!iso) return undefined
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return undefined
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
}

export function UpdateModal(): JSX.Element {
  const state = useUpdateStore((s) => s.state)
  const open = useUpdateStore((s) => s.modalOpen)
  const closeModal = useUpdateStore((s) => s.closeModal)
  const { message } = AntApp.useApp()
  const [busy, setBusy] = useState(false)

  const api = window.api?.update
  const release = state.release
  const published = formatDate(release?.publishedAt)

  const handleCheck = async (): Promise<void> => {
    if (!api) return
    try {
      await api.check()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '检查更新失败')
    }
  }

  const handleDownload = async (): Promise<void> => {
    if (!api) return
    try {
      await api.download()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '下载安装包失败')
    }
  }

  const handleCancelDownload = async (): Promise<void> => {
    if (!api) return
    await api.cancelDownload().catch(() => {})
  }

  const handleOpenDownloaded = async (): Promise<void> => {
    if (!api || busy) return
    setBusy(true)
    try {
      const opened = await api.openDownloaded()
      if (!opened) message.warning('安装包文件已不存在，请重新下载')
    } catch (error) {
      message.error(error instanceof Error ? error.message : '无法打开安装包')
    } finally {
      setBusy(false)
    }
  }

  const handleReveal = async (): Promise<void> => {
    if (!api) return
    await api.revealDownloaded().catch(() => {})
  }

  const handleOpenRelease = async (): Promise<void> => {
    if (!api) return
    try {
      await api.openReleasePage()
    } catch {
      message.error('无法打开浏览器')
    }
  }

  const handleSkip = async (): Promise<void> => {
    if (!api || !release) return
    try {
      await api.skipVersion(release.version)
      message.info(`已跳过 v${release.version} 的更新提醒`)
      closeModal()
    } catch {
      message.error('保存跳过记录失败')
    }
  }

  const renderFooter = (): JSX.Element => {
    if (state.status === 'downloading') {
      return (
        <div className="update-modal-footer">
          <Button icon={<ExportOutlined />} onClick={() => void handleOpenRelease()}>
            前往 GitHub Releases
          </Button>
          <Button danger onClick={() => void handleCancelDownload()}>
            取消下载
          </Button>
        </div>
      )
    }

    if (state.status === 'downloaded') {
      return (
        <div className="update-modal-footer">
          <Button icon={<FolderOpenOutlined />} onClick={() => void handleReveal()}>
            在文件夹中显示
          </Button>
          <Button
            type="primary"
            icon={<RocketOutlined />}
            loading={busy}
            onClick={() => void handleOpenDownloaded()}
          >
            打开安装包
          </Button>
        </div>
      )
    }

    if (release && state.status === 'available') {
      return (
        <div className="update-modal-footer">
          <div className="update-modal-footer-left">
            <Button type="text" onClick={() => void handleSkip()}>
              跳过此版本
            </Button>
          </div>
          <div className="update-modal-footer-right">
            <Button icon={<ExportOutlined />} onClick={() => void handleOpenRelease()}>
              前往 Releases
            </Button>
            {release.asset ? (
              <Button
                type="primary"
                icon={<CloudDownloadOutlined />}
                onClick={() => void handleDownload()}
              >
                下载安装包
              </Button>
            ) : (
              <Button
                type="primary"
                icon={<ExportOutlined />}
                onClick={() => void handleOpenRelease()}
              >
                前往下载
              </Button>
            )}
          </div>
        </div>
      )
    }

    return (
      <div className="update-modal-footer">
        <Button icon={<ExportOutlined />} onClick={() => void handleOpenRelease()}>
          GitHub Releases
        </Button>
        <div className="update-modal-footer-right">
          <Button
            icon={<ReloadOutlined />}
            loading={state.status === 'checking'}
            onClick={() => void handleCheck()}
          >
            重新检查
          </Button>
          <Button type="primary" onClick={closeModal}>
            关闭
          </Button>
        </div>
      </div>
    )
  }

  return (
    <Modal
      modalRender={MovableModal}
      open={open}
      onCancel={closeModal}
      centered
      width={540}
      destroyOnHidden
      className="update-modal"
      title={release ? `发现新版本 v${release.version}` : '检查更新'}
      footer={renderFooter()}
    >
      <div className="update-modal-body">
        {release ? (
          <>
            <div className="update-version-bar">
              <span className="update-version-current">当前 v{state.currentVersion || '—'}</span>
              <span className="update-version-arrow" aria-hidden="true">
                →
              </span>
              <span className="update-version-next">最新 v{release.version}</span>
              {published && <span className="update-version-date">{published}</span>}
            </div>

            {release.asset && (
              <div className="update-asset-meta">
                <span className="update-asset-name" title={release.asset.name}>
                  安装包：{release.asset.name}
                </span>
                {release.asset.size > 0 && (
                  <span className="update-asset-size">{formatBytes(release.asset.size)}</span>
                )}
              </div>
            )}

            <div className="update-notes-box">
              <div className="update-notes-title">更新说明</div>
              <div className="update-notes-content">
                <AiMarkdown text={release.notes || '本次发布未提供详细更新日志。'} />
              </div>
            </div>

            {state.status === 'downloading' && state.progress && (
              <div className="update-progress-box">
                <Progress
                  percent={state.progress.percent}
                  size="small"
                  status="active"
                  showInfo={false}
                />
                <div className="update-progress-meta">
                  <span>
                    已下载 {formatBytes(state.progress.received)}
                    {state.progress.total > 0 ? ` / ${formatBytes(state.progress.total)}` : ''}
                  </span>
                  <span>{state.progress.percent}%</span>
                </div>
              </div>
            )}

            {state.status === 'downloaded' && state.downloadedPath && (
              <div className="update-downloaded-box">
                <CheckCircleOutlined className="update-downloaded-icon" />
                <div className="update-downloaded-text">
                  <strong>安装包已下载完成</strong>
                  <span title={state.downloadedPath}>{state.downloadedPath}</span>
                </div>
              </div>
            )}
          </>
        ) : state.status === 'up-to-date' ? (
          <div className="update-empty-state">
            <CheckCircleOutlined className="update-empty-icon" />
            <p>当前已是最新版本（v{state.currentVersion}）</p>
          </div>
        ) : state.status === 'checking' ? (
          <div className="update-empty-state">
            <p>正在检查 GitHub 最新版本…</p>
          </div>
        ) : (
          <div className="update-empty-state">
            <p>当前版本：v{state.currentVersion || '—'}</p>
          </div>
        )}

        {state.error && (
          <div className="update-error-box" role="alert">
            {state.error}
          </div>
        )}
      </div>
    </Modal>
  )
}
