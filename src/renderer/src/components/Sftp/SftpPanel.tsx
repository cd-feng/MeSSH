/**
 * SFTP 文件管理面板
 *
 * 形态：停靠在终端**右侧**的分栏，随"文件管理"按钮展开/收起。
 * 展开时终端让出宽度并由 `ResizeObserver` 自动重新 fit，收起时恢复原宽度。
 *
 * 宽度由父组件 `TerminalView` 持有（分栏宽度同时决定终端宽度，须与拖拽柄一起管理），
 * 本组件只负责渲染内容与关闭交互；收敛规则见 `sftp-panel-geometry.ts`。
 *
 * 关闭方式：头部 ✕ / Esc（焦点在面板内或未聚焦时）/ 终端工具栏按钮再次点击。
 *
 * 目录路径按 sessionId 缓存：主动关闭会清缓存并断开 SFTP 子系统，
 * 会话断开或重连时由上层卸载本组件。
 */
import { MovableModal } from '../Layout/movable-modal'
import { useState, useEffect, useCallback, useRef, type JSX } from 'react'
import {
  Table,
  Button,
  Breadcrumb,
  Empty,
  Space,
  Tooltip,
  App as AntApp,
  Modal,
  Popconfirm,
  Input,
  Progress
} from 'antd'
import {
  FolderOutlined,
  FileOutlined,
  DownloadOutlined,
  UploadOutlined,
  ReloadOutlined,
  FolderAddOutlined,
  HomeOutlined,
  ArrowUpOutlined,
  CloseOutlined,
  DeleteOutlined
} from '@ant-design/icons'
import { registerSftpPanel, sftpDirectoryLoaded, sftpPaths as pathCache } from './ai-sftp'
import './SftpPanel.css'

interface SftpFileItem {
  name: string
  path: string
  isDirectory: boolean
  size: number
  modifyTime: number
  permissions: number | undefined
}

interface TransferProgress {
  fileName: string
  type: 'upload' | 'download'
  percent: number
}

interface SftpPanelProps {
  sessionId: string
  /** 头部副标题（目标主机），用于区分多个标签的文件管理视图 */
  hostLabel?: string
  /** 分栏宽度（像素），由父组件持有并已按几何规则收敛 */
  width?: number
  onClose: () => void
}

// 格式化文件大小
function formatSize(bytes: number): string {
  if (bytes === 0) return '-'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  return `${(bytes / Math.pow(1024, i)).toFixed(i > 0 ? 1 : 0)} ${units[i]}`
}

// 列表内显示短时间戳（面板宽度有限），完整时间放到 Tooltip 里
function formatShortTime(ts: number): string {
  const d = new Date(ts)
  if (!Number.isFinite(d.getTime())) return '—'
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function formatFullTime(ts: number): string {
  const d = new Date(ts)
  if (!Number.isFinite(d.getTime())) return '未提供修改时间'
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

export function SftpPanel({ sessionId, hostLabel, width, onClose }: SftpPanelProps): JSX.Element {
  const [currentPath, setCurrentPath] = useState('/')
  const [files, setFiles] = useState<SftpFileItem[]>([])
  const [loading, setLoading] = useState(false)
  const { message } = AntApp.useApp()

  // 新建文件夹弹窗状态
  const [mkdirModalOpen, setMkdirModalOpen] = useState(false)
  const [newDirName, setNewDirName] = useState('')

  // 传输进度
  const [transferProgress, setTransferProgress] = useState<TransferProgress | null>(null)

  const panelRef = useRef<HTMLDivElement>(null)
  const loadRequestIdRef = useRef(0)
  const [viewId] = useState(() => crypto.randomUUID())
  const directory = useRef<{ path?: string; busy: boolean }>({ busy: true })
  const isMountedRef = useRef(true)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      loadRequestIdRef.current += 1
    }
  }, [])

  // 加载目录
  const loadDirectory = useCallback(
    async (path: string): Promise<boolean> => {
      if (!window.api?.sftp || !isMountedRef.current) return false
      const requestId = ++loadRequestIdRef.current
      directory.current.busy = true
      setLoading(true)
      try {
        const result = await window.api.sftp.list(sessionId, path)
        if (!isMountedRef.current || requestId !== loadRequestIdRef.current) return false
        if (result.success && result.data) {
          setFiles(result.data)
          setCurrentPath(path)
          pathCache.set(sessionId, path)
          directory.current.path = path
          return true
        } else {
          message.error(`加载失败: ${result.error}`)
          return false
        }
      } catch (err) {
        if (!isMountedRef.current || requestId !== loadRequestIdRef.current) return false
        message.error(`加载失败: ${err}`)
        return false
      } finally {
        if (isMountedRef.current && requestId === loadRequestIdRef.current) {
          setLoading(false)
          directory.current.busy = false
          sftpDirectoryLoaded(sessionId)
        }
      }
    },
    [sessionId, message]
  )

  // 注册/清理传输进度监听
  useEffect(() => {
    if (!window.api?.sftp) return

    const disposeProgress = window.api.sftp.onProgress((data) => {
      if (data.sessionId === sessionId) {
        setTransferProgress({
          fileName: data.fileName,
          type: data.type,
          percent: data.percent
        })
      }
    })

    return disposeProgress
  }, [sessionId])

  // 打开时优先恢复本会话上次浏览的目录；首次打开落到登录用户的主目录
  // （root → /root，普通用户 → /home/<user>），由主进程通过 `realpath('.')` 解析。
  useEffect(() => {
    let cancelled = false

    const openInitialDirectory = async (): Promise<void> => {
      const cachedPath = pathCache.get(sessionId)
      if (cachedPath) {
        await loadDirectory(cachedPath)
        return
      }

      const homePath = await window.api?.sftp?.home?.(sessionId)
      if (cancelled) return
      await loadDirectory(homePath || '/')
    }

    void openInitialDirectory()

    return () => {
      cancelled = true
      loadRequestIdRef.current += 1
    }
  }, [loadDirectory, sessionId])

  // 主动关闭：清除路径缓存并断开 SFTP 子系统（保留 SSH 终端连接）
  const handleManualClose = useCallback((): void => {
    pathCache.delete(sessionId)
    window.api?.sftp.disconnect(sessionId)
    onClose()
  }, [sessionId, onClose])

  useEffect(
    () =>
      registerSftpPanel(sessionId, {
        snapshot: () => {
          const { path, busy } = directory.current
          return path && isMountedRef.current
            ? { viewId, sessionId, path, busy, revision: loadRequestIdRef.current }
            : undefined
        },
        navigate: loadDirectory,
        close: handleManualClose,
        settled: () => setTransferProgress(null)
      }),
    [sessionId, viewId, loadDirectory, handleManualClose]
  )

  // Esc 关闭：仅当焦点在面板内、或焦点不在任何输入目标上时才消费，
  // 否则会抢走终端里 vim / readline 的 Esc。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (width === undefined || event.key !== 'Escape') return
      const target = event.target as Node | null
      const panel = panelRef.current
      if (!panel || !target) return
      if (!panel.contains(target) && target !== document.body) return
      event.stopPropagation()
      handleManualClose()
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [handleManualClose, width])

  // 进入目录（单击即进入）
  const handleEnterDir = (path: string): void => {
    loadDirectory(path)
  }

  // 返回上级目录
  const handleGoUp = (): void => {
    if (currentPath === '/') return
    const parts = currentPath.split('/').filter(Boolean)
    parts.pop()
    loadDirectory('/' + parts.join('/'))
  }

  // 刷新
  const handleRefresh = (): void => {
    loadDirectory(currentPath)
    message.success('已刷新')
  }

  // 下载文件
  const handleDownload = async (file: SftpFileItem): Promise<void> => {
    if (!window.api?.sftp) return
    setTransferProgress({ fileName: file.name, type: 'download', percent: 0 })
    const result = await window.api.sftp.download(sessionId, file.path, file.name)
    if (result.success) {
      setTransferProgress({ fileName: file.name, type: 'download', percent: 100 })
      message.success(`下载完成: ${file.name}`)
      // 延迟清除进度条
      setTimeout(() => setTransferProgress(null), 1500)
    } else if (result.error !== '已取消') {
      message.error(`下载失败: ${result.error}`)
      setTransferProgress(null)
    } else {
      setTransferProgress(null)
    }
  }

  // 上传文件
  const handleUpload = async (): Promise<void> => {
    if (!window.api?.sftp) return
    setTransferProgress({ fileName: '选择文件中...', type: 'upload', percent: 0 })
    const result = await window.api.sftp.upload(sessionId, currentPath)
    if (result.success) {
      setTransferProgress({ fileName: '上传完成', type: 'upload', percent: 100 })
      message.success(`上传成功 (${result.count} 个文件)`)
      setTimeout(() => setTransferProgress(null), 1500)
      loadDirectory(currentPath)
    } else if (result.error !== '已取消') {
      message.error(`上传失败: ${result.error}`)
      setTransferProgress(null)
    } else {
      setTransferProgress(null)
    }
  }

  // 新建目录
  const handleCreateDir = (): void => {
    setNewDirName('')
    setMkdirModalOpen(true)
  }

  const handleMkdirOk = async (): Promise<void> => {
    const name = newDirName.trim()
    if (!name) {
      message.warning('请输入文件夹名称')
      return
    }
    const newPath = currentPath === '/' ? `/${name}` : `${currentPath}/${name}`
    const result = await window.api?.sftp.mkdir(sessionId, newPath)
    if (result?.success) {
      message.success('创建成功')
      setMkdirModalOpen(false)
      loadDirectory(currentPath)
    } else {
      message.error(`创建失败: ${result?.error}`)
    }
  }

  // 删除文件或空目录
  const handleDelete = async (file: SftpFileItem): Promise<void> => {
    if (!window.api?.sftp) return
    const pathToRefresh = currentPath
    const loadRequestId = loadRequestIdRef.current
    try {
      const result = await window.api.sftp.delete(sessionId, file.path, file.isDirectory)
      if (!isMountedRef.current) return
      if (result.success) {
        message.success(`删除成功: ${file.name}`)
        if (loadRequestId === loadRequestIdRef.current) {
          await loadDirectory(pathToRefresh)
        }
      } else {
        message.error(`删除失败: ${result.error || '未知错误'}`)
      }
    } catch (err) {
      if (isMountedRef.current) {
        message.error(`删除失败: ${err}`)
      }
    }
  }

  // 面包屑导航
  const pathParts = currentPath.split('/').filter(Boolean)
  const breadcrumbItems = [
    {
      key: '/',
      title: (
        <span className="breadcrumb-link" onClick={() => loadDirectory('/')}>
          <HomeOutlined />
        </span>
      )
    },
    ...pathParts.map((part, index) => {
      const path = '/' + pathParts.slice(0, index + 1).join('/')
      return {
        key: path,
        title: (
          <span className="breadcrumb-link" onClick={() => loadDirectory(path)}>
            {part}
          </span>
        )
      }
    })
  ]

  const columns = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      render: (_: string, record: SftpFileItem) => (
        <span
          className={`file-name ${record.isDirectory ? 'dir-name' : ''}`}
          onClick={() => record.isDirectory && handleEnterDir(record.path)}
        >
          {record.isDirectory ? (
            <FolderOutlined className="file-icon folder-icon" />
          ) : (
            <FileOutlined className="file-icon" />
          )}
          {record.name}
        </span>
      )
    },
    {
      title: '大小',
      dataIndex: 'size',
      key: 'size',
      width: 72,
      render: (size: number, record: SftpFileItem) => (record.isDirectory ? '-' : formatSize(size))
    },
    {
      title: '修改时间',
      dataIndex: 'modifyTime',
      key: 'modifyTime',
      width: 96,
      render: (ts: number) => (
        <Tooltip title={formatFullTime(ts)}>
          <span className="file-time">{formatShortTime(ts)}</span>
        </Tooltip>
      )
    },
    {
      title: '操作',
      key: 'actions',
      width: 62,
      render: (_: unknown, record: SftpFileItem) => (
        <Space size={0}>
          {!record.isDirectory && (
            <Tooltip title="下载">
              <Button
                type="text"
                size="small"
                icon={<DownloadOutlined />}
                aria-label={`下载 ${record.name}`}
                onClick={() => handleDownload(record)}
              />
            </Tooltip>
          )}
          <Popconfirm
            title={`确定删除“${record.name}”吗？`}
            description={
              record.isDirectory ? '仅能删除空文件夹，删除后无法恢复。' : '删除后无法恢复。'
            }
            okText="删除"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            onConfirm={() => handleDelete(record)}
          >
            <Tooltip title="删除">
              <Button
                type="text"
                danger
                size="small"
                icon={<DeleteOutlined />}
                aria-label={`删除 ${record.name}`}
              />
            </Tooltip>
          </Popconfirm>
        </Space>
      )
    }
  ]

  return (
    <>
      <aside
        className="sftp-dock"
        ref={panelRef}
        style={{ width }}
        role="complementary"
        aria-label="文件管理"
      >
        <div className="sftp-panel">
          {/* 面板头部 */}
          <div className="sftp-header">
            <div className="sftp-heading">
              <span className="sftp-title">文件管理</span>
              {hostLabel && <span className="sftp-subtitle">{hostLabel}</span>}
            </div>
            <Space size={2} className="sftp-toolbar">
              <Tooltip title="上传文件">
                <Button type="text" size="small" icon={<UploadOutlined />} onClick={handleUpload} />
              </Tooltip>
              <Tooltip title="新建文件夹">
                <Button
                  type="text"
                  size="small"
                  icon={<FolderAddOutlined />}
                  onClick={handleCreateDir}
                />
              </Tooltip>
              <Tooltip title="刷新">
                <Button
                  type="text"
                  size="small"
                  icon={<ReloadOutlined />}
                  onClick={handleRefresh}
                />
              </Tooltip>
              {width === undefined ? (
                <Button size="small" onClick={handleManualClose}>
                  切换会话
                </Button>
              ) : (
                <Tooltip title="关闭">
                  <Button
                    type="text"
                    size="small"
                    icon={<CloseOutlined />}
                    className="sftp-close-btn"
                    aria-label="关闭文件管理"
                    onClick={handleManualClose}
                  />
                </Tooltip>
              )}
            </Space>
          </div>

          <div className="sftp-body">
            {/* 路径导航 */}
            <div className="sftp-nav">
              <Button
                type="text"
                icon={<ArrowUpOutlined />}
                size="small"
                disabled={currentPath === '/'}
                aria-label="返回上级目录"
                onClick={handleGoUp}
              />
              <Breadcrumb items={breadcrumbItems} className="sftp-breadcrumb" />
            </div>

            {/* 传输进度条 */}
            {transferProgress && (
              <div className="sftp-progress">
                <div className="sftp-progress-info">
                  <span className="sftp-progress-type">
                    {transferProgress.type === 'upload' ? '↑ 上传' : '↓ 下载'}
                  </span>
                  <span className="sftp-progress-name">{transferProgress.fileName}</span>
                </div>
                <Progress
                  percent={transferProgress.percent}
                  size="small"
                  strokeColor={
                    transferProgress.type === 'upload'
                      ? 'var(--accent-color)'
                      : 'var(--success-color)'
                  }
                  status={transferProgress.percent === 100 ? 'success' : 'active'}
                />
              </div>
            )}

            {/* 文件列表 */}
            <div className="sftp-table-wrapper">
              <Table
                dataSource={files}
                columns={columns}
                rowKey="path"
                size="small"
                loading={loading}
                pagination={false}
                className="sftp-table"
                locale={{
                  emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="空目录" />
                }}
              />
            </div>
          </div>
        </div>
      </aside>

      {/* 新建文件夹弹窗 */}
      <Modal
        modalRender={MovableModal}
        centered
        title="新建文件夹"
        open={mkdirModalOpen}
        onOk={handleMkdirOk}
        onCancel={() => setMkdirModalOpen(false)}
        okText="创建"
        cancelText="取消"
        destroyOnHidden
        width={360}
        getContainer={document.body}
      >
        <Input
          placeholder="请输入文件夹名称"
          value={newDirName}
          onChange={(e) => setNewDirName(e.target.value)}
          onPressEnter={handleMkdirOk}
          autoFocus
          style={{ marginTop: 8 }}
        />
      </Modal>
    </>
  )
}
