import { MovableModal } from './movable-modal'
import { useCallback, useEffect, useRef, useState, type DragEvent, type JSX } from 'react'
import type { SessionManagerView } from '../../../../shared/store'
import { registerCatalogView } from '../Ai/catalog-view'
import { Button, Empty, Tooltip, Dropdown, Modal, Input, App as AntApp } from 'antd'
import type { MenuProps } from 'antd'
import {
  PlusOutlined,
  AppstoreOutlined,
  UnorderedListOutlined,
  ArrowRightOutlined,
  FolderOutlined,
  FolderAddOutlined,
  DesktopOutlined,
  SearchOutlined,
  MoreOutlined,
  EditOutlined,
  DeleteOutlined,
  LinkOutlined,
  RightOutlined
} from '@ant-design/icons'
import {
  refreshConnections,
  useConnectionStore,
  type ConnectionConfig,
  type ConnectionGroup
} from '../../stores/connectionStore'

import { sessionAddress, sessionHost } from './recent-sessions'
import './SessionManager.css'

interface SessionManagerProps {
  files?: boolean
  onNewConnection?: (groupId?: string) => void
  onEditConnection?: (id: string) => void
  onConnect: (id: string) => void
}

const initialView: SessionManagerView = { mode: 'list', collapsed: [] }

function useManagerView(files: boolean): {
  view: SessionManagerView | null
  setCollapsed: (update: (ids: string[]) => string[]) => void
  changeView: (update: (current: SessionManagerView) => SessionManagerView) => void
} {
  const { message } = AntApp.useApp()
  const [view, setView] = useState<SessionManagerView | null>(files ? initialView : null)
  const latest = useRef(view)
  useEffect(() => {
    if (files) return
    let active = true
    const apply = (value: SessionManagerView): void => {
      if (!active) return
      latest.current = value
      setView(value)
    }
    void window.api.store.getManagerView().then(apply, (error) => {
      if (!active) return
      console.error('读取会话视图失败', error)
      message.warning('无法读取上次的视图，已使用列表视图')
      apply(initialView)
    })
    return () => {
      active = false
    }
  }, [files, message])

  // 在操作时即提交，确保随即关闭窗口时也能保留选择。搜索时的临时展开不写入。
  const changeView = useCallback(
    (update: (current: SessionManagerView) => SessionManagerView) => {
      if (!latest.current) return
      const next = update(latest.current)
      latest.current = next
      setView(next)
      if (!files)
        void window.api.store.saveManagerView(next).catch((error) => {
          console.error('保存会话视图失败', error)
          if (latest.current === next) message.warning('本次视图切换未能保存')
        })
    },
    [files, message]
  )
  const setCollapsed = useCallback(
    (update: (ids: string[]) => string[]) => {
      changeView((current) => ({ ...current, collapsed: update(current.collapsed) }))
    },
    [changeView]
  )
  return { view, setCollapsed, changeView }
}

export function SessionManager({
  files = false,
  onNewConnection,
  onEditConnection,
  onConnect
}: SessionManagerProps): JSX.Element {
  const { connections, groups, loadState } = useConnectionStore()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const { view, setCollapsed, changeView } = useManagerView(files)
  const { mode, collapsed } = view ?? initialView
  const cards = mode === 'cards'
  const [drag, setDrag] = useState<{ id: string; connection: boolean } | null>(null)
  const [drop, setDrop] = useState<{ id: string; position: 'before' | 'after' | 'inside' } | null>(
    null
  )
  const [search, setSearch] = useState('')
  useEffect(
    () =>
      registerCatalogView(async (command, signal) => {
        if (command.action !== 'select' && command.action !== 'expand') return false
        await refreshConnections()
        const latest = useConnectionStore.getState()
        if (signal.aborted || latest.loadState !== 'ready') return false
        if (command.action === 'expand') {
          if (command.groupIds.some((id) => !latest.groups.some((g) => g.id === id))) return false
          setSearch('')
          setCollapsed((old) =>
            command.expanded
              ? old.filter((id) => !command.groupIds.includes(id))
              : [...new Set([...old, ...command.groupIds])]
          )
        } else {
          const row = latest.connections.find((c) => c.id === command.sessionId)
          if (command.sessionId && !row) return false
          setSearch(row ? '' : (command.query ?? ''))
          setSelectedId(row?.id ?? null)
          if (row) {
            setCollapsed((old) => old.filter((id) => id !== (row.groupId ?? 'default')))
            requestAnimationFrame(() =>
              document
                .querySelector('.session-table [aria-selected=true]')
                ?.scrollIntoView({ block: 'nearest' })
            )
          }
        }
        return true
      }),
    [setCollapsed]
  )
  const query = search.trim().toLowerCase()
  const expandedKeys = groups
    .filter((group) => query || !collapsed.includes(group.id))
    .map((group) => group.id)
  const groupNames = new Map(groups.map((g) => [g.id, g.name]))
  const visible = connections.filter(
    (conn) =>
      !query ||
      [
        conn.name,
        sessionAddress(conn),
        String(conn.port),
        groupNames.get(conn.groupId || 'default')
      ].some((value) => value?.toLowerCase().includes(query))
  )
  const selected = visible.find(
    (conn) => conn.id === selectedId && expandedKeys.includes(conn.groupId || 'default')
  )

  // 分组弹窗
  const [groupModalOpen, setGroupModalOpen] = useState(false)
  const [groupModalMode, setGroupModalMode] = useState<'create' | 'rename'>('create')
  const [groupModalValue, setGroupModalValue] = useState('')
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)

  // 删除确认弹窗
  const [deleteModalOpen, setDeleteModalOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<{
    type: 'group' | 'connection'
    id: string
    name: string
    extra?: string
  } | null>(null)

  const { message: msg } = AntApp.useApp()

  // ===== 分组 CRUD =====

  const openCreateGroup = (): void => {
    setGroupModalMode('create')
    setGroupModalValue('')
    setEditingGroupId(null)
    setGroupModalOpen(true)
  }

  const openRenameGroup = (group: ConnectionGroup): void => {
    setGroupModalMode('rename')
    setGroupModalValue(group.name)
    setEditingGroupId(group.id)
    setGroupModalOpen(true)
  }

  const handleGroupModalOk = async (): Promise<void> => {
    const name = groupModalValue.trim()
    if (!name) {
      msg.warning('请输入分组名称')
      return
    }
    try {
      if (groupModalMode === 'create') {
        const newGroup: ConnectionGroup = {
          id: crypto.randomUUID(),
          name,
          order: Math.max(...groups.map((item) => item.order), 0) + 1
        }
        await window.api?.store.saveGroup({
          id: newGroup.id,
          name: newGroup.name,
          order: newGroup.order
        })
        setSearch('')
        msg.success('分组创建成功')
      } else if (editingGroupId) {
        const group = groups.find((item) => item.id === editingGroupId)
        if (group) {
          await window.api?.store.saveGroup({ id: group.id, name, order: group.order })
        }
        msg.success('分组已重命名')
      }
      setGroupModalOpen(false)
    } catch (error) {
      console.error('保存分组失败:', error)
      msg.error('保存分组失败，请重试')
    }
  }

  // 打开删除确认
  const openDeleteGroup = (group: ConnectionGroup): void => {
    const connCount = connections.filter((c) => (c.groupId || 'default') === group.id).length
    setDeleteTarget({
      type: 'group',
      id: group.id,
      name: group.name,
      extra:
        connCount > 0
          ? `该分组下有 ${connCount} 个会话，删除后将移至「${groupNames.get('default')}」。`
          : ''
    })
    setDeleteModalOpen(true)
  }

  const openDeleteConnection = (conn: ConnectionConfig): void => {
    setDeleteTarget({
      type: 'connection',
      id: conn.id,
      name: conn.name || `${conn.username}@${conn.host}`
    })
    setDeleteModalOpen(true)
  }

  const handleDeleteConfirm = async (): Promise<void> => {
    if (!deleteTarget) return
    try {
      if (deleteTarget.type === 'group') {
        await window.api?.store.deleteGroup(deleteTarget.id)
        msg.success('分组已删除')
      } else {
        await window.api?.store.deleteConnection(deleteTarget.id)
        setSelectedId(null)
        msg.success('会话已删除')
      }
      setDeleteModalOpen(false)
      setDeleteTarget(null)
    } catch (error) {
      console.error('删除失败:', error)
      msg.error('删除失败，请重试')
    }
  }

  // ===== 右键菜单 =====

  const getConnectionContextMenu = (conn: ConnectionConfig): MenuProps['items'] => {
    return [
      { key: 'connect', label: '连接', icon: <LinkOutlined />, onClick: () => onConnect(conn.id) },
      {
        key: 'edit',
        label: '编辑',
        icon: <EditOutlined />,
        onClick: () => onEditConnection?.(conn.id)
      },
      { type: 'divider' as const },
      {
        key: 'delete',
        label: '删除',
        icon: <DeleteOutlined />,
        danger: true,
        onClick: () => openDeleteConnection(conn)
      }
    ]
  }

  const getGroupContextMenu = (group: ConnectionGroup): MenuProps['items'] => {
    const items: MenuProps['items'] = [
      {
        key: 'addConn',
        label: '新建会话',
        icon: <PlusOutlined />,
        onClick: () => onNewConnection?.(group.id)
      }
    ]
    items.push({
      key: 'rename',
      label: '重命名',
      icon: <EditOutlined />,
      onClick: () => openRenameGroup(group)
    })
    if (group.id !== 'default') {
      items.push(
        { type: 'divider' as const },
        {
          key: 'delete',
          label: '删除分组',
          icon: <DeleteOutlined />,
          danger: true,
          onClick: () => openDeleteGroup(group)
        }
      )
    }
    return items
  }

  const normalizeGroupId = (groupId?: string): string => groupId || 'default'

  const isConnectionListChanged = (prev: ConnectionConfig[], next: ConnectionConfig[]): boolean => {
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (prev[i].id !== next[i].id) return true
      if (normalizeGroupId(prev[i].groupId) !== normalizeGroupId(next[i].groupId)) return true
    }
    return false
  }

  const moveConnectionToGroupEnd = (
    list: ConnectionConfig[],
    dragId: string,
    targetGroupId: string
  ): ConnectionConfig[] | null => {
    const dragConn = list.find((c) => c.id === dragId)
    if (!dragConn) return null

    const withoutDrag = list.filter((c) => c.id !== dragId)
    const updatedDrag = { ...dragConn, groupId: targetGroupId }

    let insertIndex = withoutDrag.length
    for (let i = withoutDrag.length - 1; i >= 0; i -= 1) {
      if (normalizeGroupId(withoutDrag[i].groupId) === targetGroupId) {
        insertIndex = i + 1
        break
      }
    }

    return [...withoutDrag.slice(0, insertIndex), updatedDrag, ...withoutDrag.slice(insertIndex)]
  }

  const moveConnectionByTarget = (
    list: ConnectionConfig[],
    dragId: string,
    dropConnectionId: string,
    position: 'before' | 'after'
  ): ConnectionConfig[] | null => {
    if (dragId === dropConnectionId) return null

    const dragConn = list.find((c) => c.id === dragId)
    const dropConn = list.find((c) => c.id === dropConnectionId)
    if (!dragConn || !dropConn) return null

    const withoutDrag = list.filter((c) => c.id !== dragId)
    const dropIndex = withoutDrag.findIndex((c) => c.id === dropConnectionId)
    if (dropIndex < 0) return null

    const updatedDrag = { ...dragConn, groupId: normalizeGroupId(dropConn.groupId) }
    const insertIndex = position === 'after' ? dropIndex + 1 : dropIndex

    return [...withoutDrag.slice(0, insertIndex), updatedDrag, ...withoutDrag.slice(insertIndex)]
  }

  const moveGroupByTarget = (
    list: ConnectionGroup[],
    dragId: string,
    dropGroupId: string,
    position: 'before' | 'after'
  ): ConnectionGroup[] | null => {
    const defaultGroup = list.find((g) => g.id === 'default')
    if (dragId === 'default' || dragId === dropGroupId) return null

    const movableGroups = list.filter((g) => g.id !== 'default')
    const dragIndex = movableGroups.findIndex((g) => g.id === dragId)
    if (dragIndex < 0) return null

    const dragGroup = movableGroups[dragIndex]
    const withoutDrag = movableGroups.filter((g) => g.id !== dragId)

    let insertIndex = 0
    if (dropGroupId === 'default') {
      if (position === 'before') return null
      insertIndex = 0
    } else {
      const dropIndex = withoutDrag.findIndex((g) => g.id === dropGroupId)
      if (dropIndex < 0) return null
      insertIndex = position === 'after' ? dropIndex + 1 : dropIndex
    }

    const reorderedMovable = [
      ...withoutDrag.slice(0, insertIndex),
      dragGroup,
      ...withoutDrag.slice(insertIndex)
    ]
    const reordered = defaultGroup ? [defaultGroup, ...reorderedMovable] : reorderedMovable

    return reordered.map((group, index) => ({ ...group, order: index }))
  }

  const handleDrop = async (
    dragNodeId: string,
    dragIsConnection: boolean,
    dropNodeId: string,
    dropIsConnection: boolean,
    position: 'before' | 'after'
  ): Promise<void> => {
    if (dragIsConnection) {
      let nextConnections: ConnectionConfig[] | null = null

      // 连接拖到分组名称上 -> 移到该分组末尾
      if (!dropIsConnection) {
        nextConnections = moveConnectionToGroupEnd(connections, dragNodeId, dropNodeId)
      }

      // 连接拖到连接前后 -> 同组/跨组排序
      if (dropIsConnection) {
        nextConnections = moveConnectionByTarget(connections, dragNodeId, dropNodeId, position)
      }

      if (!nextConnections || !isConnectionListChanged(connections, nextConnections)) return

      try {
        await window.api?.store.saveConnectionOrder(
          nextConnections.map(({ id, groupId }) => ({ id, groupId }))
        )
        msg.success('连接顺序已更新')
      } catch (err) {
        console.error('更新连接顺序失败:', err)
        msg.error('更新连接顺序失败，请重试')
      }
      return
    }

    // 分组拖到分组前后 -> 分组排序
    if (!dragIsConnection && !dropIsConnection) {
      const nextGroups = moveGroupByTarget(groups, dragNodeId, dropNodeId, position)
      if (!nextGroups) return

      try {
        await window.api?.store.saveGroupOrder(nextGroups.map((group) => group.id))
        msg.success('分组顺序已更新')
      } catch (err) {
        console.error('更新分组顺序失败:', err)
        msg.error('更新分组顺序失败，请重试')
      }
    }
  }

  function moreActions(label: string, items: MenuProps['items']): JSX.Element {
    return (
      <Dropdown
        menu={{ items, onClick: (info) => info.domEvent.stopPropagation() }}
        trigger={['click']}
        placement="bottomRight"
      >
        <button
          type="button"
          className="session-more"
          aria-label={label}
          title={label}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <MoreOutlined />
        </button>
      </Dropdown>
    )
  }

  function dragProps(id: string, connection: boolean): React.HTMLAttributes<HTMLTableRowElement> {
    if (files || query) return {}
    const positionFor = (e: DragEvent<HTMLTableRowElement>): 'before' | 'after' => {
      const rect = e.currentTarget.getBoundingClientRect()
      if (cards && connection) return e.clientX > rect.left + rect.width / 2 ? 'after' : 'before'
      return id === 'default' || e.clientY > rect.top + rect.height / 2 ? 'after' : 'before'
    }
    const allowed = drag && drag.id !== id && (drag.connection || !connection)
    return {
      draggable: id !== 'default',
      onDragStart: (e) => {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', id)
        setDrag({ id, connection })
      },
      onDragEnd: () => {
        setDrag(null)
        setDrop(null)
      },
      onDragOver: (e) => {
        if (!allowed) return
        e.preventDefault()
        const position = drag.connection && !connection ? 'inside' : positionFor(e)
        if (drop?.id !== id || drop.position !== position) setDrop({ id, position })
      },
      onDragLeave: (e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrop(null)
      },
      onDrop: (e) => {
        if (!allowed) return
        e.preventDefault()
        void handleDrop(drag.id, drag.connection, id, connection, positionFor(e))
        setDrop(null)
        setDrag(null)
      }
    }
  }

  const rows = groups
    .map((group) => ({
      group,
      members: visible.filter((conn) => normalizeGroupId(conn.groupId) === group.id)
    }))
    .filter(
      ({ group, members }) => !query || members.length || group.name.toLowerCase().includes(query)
    )
  const dropClass = (id: string): string => (drop?.id === id ? ' drop-' + drop.position : '')
  // ===== 通用弹窗渲染 =====
  const renderModals = (): JSX.Element => (
    <>
      {/* 分组新建/重命名 */}
      <Modal
        modalRender={MovableModal}
        centered
        title={groupModalMode === 'create' ? '新建分组' : '重命名分组'}
        open={groupModalOpen}
        onOk={handleGroupModalOk}
        onCancel={() => setGroupModalOpen(false)}
        okText="确定"
        cancelText="取消"
        destroyOnHidden
        width={360}
        getContainer={document.body}
      >
        <Input
          placeholder="请输入分组名称"
          value={groupModalValue}
          onChange={(e) => setGroupModalValue(e.target.value)}
          onPressEnter={handleGroupModalOk}
          autoFocus
          style={{ marginTop: 8 }}
        />
      </Modal>

      {/* 删除确认 */}
      <Modal
        modalRender={MovableModal}
        centered
        title={deleteTarget?.type === 'group' ? '删除分组' : '删除会话'}
        open={deleteModalOpen}
        onOk={handleDeleteConfirm}
        onCancel={() => {
          setDeleteModalOpen(false)
          setDeleteTarget(null)
        }}
        okText="删除"
        okType="danger"
        cancelText="取消"
        destroyOnHidden
        width={360}
        getContainer={document.body}
      >
        <p>
          确定要删除 <strong>{deleteTarget?.name}</strong> 吗？
        </p>
        {deleteTarget?.extra && (
          <p style={{ color: 'var(--text-secondary)', fontSize: 12 }}>{deleteTarget.extra}</p>
        )}
      </Modal>
    </>
  )

  if (loadState === 'error')
    return (
      <main className="session-manager">
        <div className="manager-empty">
          <Empty description="无法读取会话，请检查本地数据库" />
          <Button onClick={() => void refreshConnections()}>重新加载</Button>
        </div>
      </main>
    )

  if (!view) return <main className="session-manager" aria-busy="true" />

  return (
    <main className="session-manager">
      <div className="manager-controls">
        <Input
          className="manager-search"
          prefix={<SearchOutlined />}
          allowClear
          placeholder="搜索会话、主机或分组"
          aria-label="搜索会话、主机或分组"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onPressEnter={() => {
            if (visible.length === 1) onConnect(visible[0].id)
          }}
        />
        {files ? (
          <span className="file-picker-title">选择会话以浏览远程文件</span>
        ) : (
          <>
            <div className="manager-view-switch" role="group" aria-label="会话视图">
              {(['list', 'cards'] as const).map((value) => {
                const label = value === 'list' ? '列表视图' : '卡片视图'
                return (
                  <Tooltip title={label} key={value}>
                    <button
                      type="button"
                      aria-label={label}
                      aria-pressed={value === mode}
                      onClick={() => {
                        if (value !== mode) changeView((current) => ({ ...current, mode: value }))
                      }}
                    >
                      {value === 'list' ? <UnorderedListOutlined /> : <AppstoreOutlined />}
                    </button>
                  </Tooltip>
                )
              })}
            </div>
            <Button icon={<FolderAddOutlined />} onClick={openCreateGroup}>
              新建分组
            </Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => onNewConnection?.()}>
              新建会话
            </Button>
          </>
        )}
      </div>
      <div className="manager-list">
        <table
          className={cards ? 'session-table session-cards' : 'session-table'}
          aria-label={files ? '选择文件会话' : '全部会话'}
        >
          <colgroup>
            <col style={{ width: '34%' }} />
            <col />
            <col style={{ width: 68 }} />
            <col style={{ width: 68 }} />
            <col style={{ width: files ? 54 : 78 }} />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">名称</th>
              <th scope="col">地址</th>
              <th scope="col">端口</th>
              <th scope="col">协议</th>
              <th scope="col" aria-label="操作" />
            </tr>
          </thead>
          {rows.map(({ group, members }) => {
            const expanded = expandedKeys.includes(group.id)
            const items = files ? [] : getGroupContextMenu(group)
            return (
              <tbody key={group.id}>
                <Dropdown menu={{ items }} disabled={files} trigger={['contextMenu']}>
                  <tr
                    className={'session-group' + dropClass(group.id)}
                    {...dragProps(group.id, false)}
                  >
                    <th colSpan={5} scope="rowgroup">
                      <div className="group-title">
                        <button
                          type="button"
                          aria-expanded={expanded}
                          disabled={!!query}
                          onClick={() =>
                            setCollapsed((prev) =>
                              expanded ? [...prev, group.id] : prev.filter((id) => id !== group.id)
                            )
                          }
                        >
                          <RightOutlined
                            className={expanded ? 'group-arrow expanded' : 'group-arrow'}
                          />
                          <FolderOutlined className="group-icon" />
                          <span className="group-name">{group.name}</span>
                          <span className="group-count">{members.length}</span>
                        </button>
                        {!files && moreActions('管理分组 ' + group.name, items)}
                      </div>
                    </th>
                  </tr>
                </Dropdown>
                {expanded &&
                  members.map((conn) => {
                    const actions = files ? [] : getConnectionContextMenu(conn)
                    return (
                      <Dropdown
                        key={conn.id}
                        disabled={files}
                        menu={{ items: actions }}
                        trigger={['contextMenu']}
                      >
                        <tr
                          {...dragProps(conn.id, true)}
                          className={'connection-item' + dropClass(conn.id)}
                          tabIndex={0}
                          aria-selected={selectedId === conn.id}
                          onClick={() => setSelectedId(conn.id)}
                          onDoubleClick={() => onConnect(conn.id)}
                          onKeyDown={(e) => {
                            if (e.target === e.currentTarget && e.key === 'Enter')
                              onConnect(conn.id)
                          }}
                        >
                          <td className="connection-identity" title={conn.name}>
                            <span className="session-cell">
                              <span
                                className="session-symbol"
                                style={{ color: conn.color || 'var(--accent-color)' }}
                              >
                                <DesktopOutlined />
                              </span>
                              <span className="connection-name">{conn.name}</span>
                            </span>
                          </td>
                          <td
                            className="connection-host"
                            title={cards ? sessionHost(conn) : conn.host}
                          >
                            {cards ? sessionHost(conn) : conn.host}
                          </td>
                          <td className="connection-port">
                            {cards && '端口 '}
                            {conn.port}
                          </td>
                          <td className="connection-transport">
                            <span className="connection-protocol">{files ? 'SFTP' : 'SSH'}</span>
                          </td>
                          <td
                            className="connection-actions"
                            onDoubleClick={(e) => e.stopPropagation()}
                          >
                            {files ? (
                              <button
                                type="button"
                                className="session-more"
                                aria-label={'浏览 ' + conn.name}
                                title="浏览文件"
                                onClick={() => onConnect(conn.id)}
                              >
                                <FolderOutlined />
                              </button>
                            ) : (
                              <>
                                <Tooltip title="编辑会话">
                                  <button
                                    type="button"
                                    className="session-more"
                                    aria-label={'编辑 ' + conn.name}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      onEditConnection?.(conn.id)
                                    }}
                                  >
                                    <EditOutlined />
                                  </button>
                                </Tooltip>
                                {moreActions('管理会话 ' + conn.name, actions)}
                                {cards && (
                                  <button
                                    type="button"
                                    className="card-connect"
                                    aria-label={'连接 ' + conn.name}
                                    onClick={(event) => {
                                      event.stopPropagation()
                                      onConnect(conn.id)
                                    }}
                                  >
                                    连接 <ArrowRightOutlined />
                                  </button>
                                )}
                              </>
                            )}
                          </td>
                        </tr>
                      </Dropdown>
                    )
                  })}
              </tbody>
            )
          })}
        </table>
        {query && !visible.length && (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的会话" />
        )}
        {loadState === 'ready' && !query && !connections.length && (
          <div className="manager-empty">
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={files ? '请先在主窗口新建会话' : '暂无已保存的会话'}
            />
            {!files && (
              <Button onClick={() => onNewConnection?.()} icon={<PlusOutlined />}>
                新建会话
              </Button>
            )}
          </div>
        )}
      </div>
      <footer className="manager-footer">
        <span>
          {query ? '匹配 ' : '共 '}
          {visible.length} 个会话
        </span>
        <span className="manager-hint">
          {selected
            ? sessionAddress(selected)
            : files
              ? '双击会话即可浏览文件'
              : '双击会话即可连接'}
        </span>
        <Button
          type="primary"
          icon={<LinkOutlined />}
          disabled={!selected}
          onClick={() => {
            if (selected) onConnect(selected.id)
          }}
        >
          {files ? '浏览文件' : '连接'}
        </Button>
      </footer>
      {!files && renderModals()}
    </main>
  )
}
