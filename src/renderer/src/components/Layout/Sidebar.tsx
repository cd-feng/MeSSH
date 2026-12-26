import { useState, useEffect, useCallback, type JSX } from 'react'
import { Button, Tree, Empty, Tooltip, Dropdown, Modal, Input, App as AntApp } from 'antd'
import type { MenuProps } from 'antd'
import {
  PlusOutlined,
  FolderOutlined,
  FolderAddOutlined,
  DesktopOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  EditOutlined,
  DeleteOutlined,
  LinkOutlined,
  RightOutlined
} from '@ant-design/icons'
import type { TreeDataNode, TreeProps } from 'antd'
import { useConnectionStore, ConnectionConfig, ConnectionGroup } from '../../stores/connectionStore'

import { loadSettings } from '../../stores/settingsStore'
import './Sidebar.css'

interface SidebarProps {
  collapsed: boolean
  onToggleCollapse: () => void
  onNewConnection: (groupId?: string) => void
  onEditConnection: (id: string) => void
  onConnect: (connection: ConnectionConfig) => void
}

export function Sidebar({
  collapsed,
  onToggleCollapse,
  onNewConnection,
  onEditConnection,
  onConnect
}: SidebarProps): JSX.Element {
  const {
    connections,
    groups,
    selectedId,
    setConnections,
    setGroups,
    setSelectedId,
    removeConnection,
    addGroup,
    updateGroup,
    removeGroup
  } = useConnectionStore()
  const [expandedKeys, setExpandedKeys] = useState<string[]>(
    groups.filter((g) => g.isExpanded).map((g) => g.id)
  )

  const [version, setVersion] = useState('0.0.0')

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

  const loadStoredData = useCallback(async (): Promise<void> => {
    await loadSettings()
    // 获取版本号
    if (window.api?.app?.getVersion) {
      window.api.app.getVersion().then((v) => setVersion(v))
    }
    if (!window.api?.store) return
    try {
      const storedGroups = await window.api.store.getGroups()
      const sortedGroups = [...(storedGroups as ConnectionGroup[])].sort(
        (a, b) => a.order - b.order
      )
      const persistedDefault = sortedGroups.find((g) => g.id === 'default')
      const defaultGroup = persistedDefault || { id: 'default', name: '默认分组', order: 0 }
      const movableGroups = sortedGroups.filter((g) => g.id !== 'default')
      const hydratedGroups = [defaultGroup, ...movableGroups].map((g, index) => ({
        ...g,
        order: index,
        isExpanded: true
      }))
      setGroups(hydratedGroups)
      setExpandedKeys(hydratedGroups.map((g) => g.id))

      const storedConnections = await window.api.store.getConnections()
      setConnections(storedConnections as ConnectionConfig[])
    } catch (err) {
      console.error('加载数据失败:', err)
    }
  }, [setConnections, setGroups])

  useEffect(() => {
    const loadTimer = window.setTimeout(() => {
      void loadStoredData()
    }, 0)

    return () => window.clearTimeout(loadTimer)
  }, [loadStoredData])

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
          order: groups.length,
          isExpanded: true
        }
        await window.api?.store.saveGroup({
          id: newGroup.id,
          name: newGroup.name,
          order: newGroup.order
        })
        addGroup(newGroup)
        setExpandedKeys((prev) => [...prev, newGroup.id])
        msg.success('分组创建成功')
      } else if (editingGroupId) {
        const group = groups.find((item) => item.id === editingGroupId)
        if (group) {
          await window.api?.store.saveGroup({ id: group.id, name, order: group.order })
          updateGroup(editingGroupId, { name })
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
      extra: connCount > 0 ? `该分组下有 ${connCount} 个连接，删除后将移至默认分组。` : ''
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
        removeGroup(deleteTarget.id)
        msg.success('分组已删除')
      } else {
        await window.api?.store.deleteConnection(deleteTarget.id)
        removeConnection(deleteTarget.id)
        msg.success('连接已删除')
      }
      setDeleteModalOpen(false)
      setDeleteTarget(null)
    } catch (error) {
      console.error('删除失败:', error)
      msg.error('删除失败，请重试')
    }
  }

  // ===== 右键菜单 =====

  const getConnectionContextMenu = (connId: string): MenuProps['items'] => {
    const conn = connections.find((c) => c.id === connId)
    if (!conn) return []
    return [
      { key: 'connect', label: '连接', icon: <LinkOutlined />, onClick: () => onConnect(conn) },
      {
        key: 'edit',
        label: '编辑',
        icon: <EditOutlined />,
        onClick: () => onEditConnection(connId)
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
        label: '新建连接',
        icon: <PlusOutlined />,
        onClick: () => onNewConnection(group.id)
      }
    ]
    if (group.id !== 'default') {
      items.push({
        key: 'rename',
        label: '重命名',
        icon: <EditOutlined />,
        onClick: () => openRenameGroup(group)
      })
    }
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

  const handleTreeDrop: TreeProps['onDrop'] = async (info) => {
    const dragNodeId = String(info.dragNode.key)
    const dropNodeId = String(info.node.key)
    const dragIsConnection = Boolean(info.dragNode.isLeaf)
    const dropIsConnection = Boolean(info.node.isLeaf)
    const position = info.dropPosition > 0 ? 'after' : 'before'

    if (dragIsConnection) {
      let nextConnections: ConnectionConfig[] | null = null

      // 连接拖到分组名称上 -> 移到该分组末尾
      if (!info.dropToGap && !dropIsConnection) {
        nextConnections = moveConnectionToGroupEnd(connections, dragNodeId, dropNodeId)
      }

      // 连接拖到连接前后 -> 同组/跨组排序
      if (info.dropToGap && dropIsConnection) {
        nextConnections = moveConnectionByTarget(connections, dragNodeId, dropNodeId, position)
      }

      if (!nextConnections || !isConnectionListChanged(connections, nextConnections)) return

      setConnections(nextConnections)
      try {
        await window.api?.store.saveConnections(nextConnections)
        msg.success('连接顺序已更新')
      } catch (err) {
        console.error('更新连接顺序失败:', err)
        setConnections(connections)
        msg.error('更新连接顺序失败，请重试')
      }
      return
    }

    // 分组拖到分组前后 -> 分组排序
    if (!dragIsConnection && !dropIsConnection && info.dropToGap) {
      const nextGroups = moveGroupByTarget(groups, dragNodeId, dropNodeId, position)
      if (!nextGroups) return

      setGroups(nextGroups)
      try {
        await window.api?.store.saveGroups(
          nextGroups.map((g) => ({ id: g.id, name: g.name, order: g.order }))
        )
        msg.success('分组顺序已更新')
      } catch (err) {
        console.error('更新分组顺序失败:', err)
        setGroups(groups)
        msg.error('更新分组顺序失败，请重试')
      }
    }
  }

  // ===== 树形数据（不使用 showIcon，图标内嵌到 title 中） =====
  const treeData: TreeDataNode[] = groups.map((group) => ({
    key: group.id,
    title: (
      <Dropdown
        menu={{
          items: getGroupContextMenu(group),
          onClick: (info) => info.domEvent.stopPropagation()
        }}
        trigger={['contextMenu']}
      >
        <span className="group-title">
          <RightOutlined
            className={`group-arrow ${expandedKeys.includes(group.id) ? 'group-arrow-expanded' : ''}`}
          />
          <FolderOutlined className="group-icon" />
          <span className="group-name">{group.name}</span>
          <span className="group-count">
            {connections.filter((c) => (c.groupId || 'default') === group.id).length}
          </span>
        </span>
      </Dropdown>
    ),
    children: connections
      .filter((c) => (c.groupId || 'default') === group.id)
      .map((conn) => ({
        key: conn.id,
        title: (
          <Dropdown
            menu={{
              items: getConnectionContextMenu(conn.id),
              onClick: (info) => info.domEvent.stopPropagation()
            }}
            trigger={['contextMenu']}
          >
            <div className="connection-item">
              <span
                className="connection-icon-wrapper"
                style={
                  { '--conn-color': conn.color || 'var(--accent-color)' } as React.CSSProperties
                }
              >
                <DesktopOutlined />
              </span>
              <div className="connection-info">
                <span className="connection-name">
                  {conn.name || `${conn.username}@${conn.host}`}
                </span>
                <span className="connection-host">
                  {conn.username}@{conn.host}:{conn.port}
                </span>
              </div>
            </div>
          </Dropdown>
        ),
        isLeaf: true
      }))
  }))

  // ===== 通用弹窗渲染 =====
  const renderModals = (): JSX.Element => (
    <>
      {/* 分组新建/重命名 */}
      <Modal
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
        title={deleteTarget?.type === 'group' ? '删除分组' : '删除连接'}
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

  // ===== 折叠态 =====
  if (collapsed) {
    return (
      <>
        <aside className="sidebar sidebar-collapsed">
          <div className="sidebar-toggle">
            <Tooltip title="展开侧边栏" placement="right">
              <Button
                type="text"
                icon={<MenuUnfoldOutlined />}
                onClick={onToggleCollapse}
                className="toggle-btn"
              />
            </Tooltip>
          </div>
          <div className="sidebar-mini-actions">
            <Tooltip title="新建连接" placement="right">
              <Button
                type="text"
                icon={<PlusOutlined />}
                className="mini-btn"
                onClick={() => onNewConnection()}
              />
            </Tooltip>
          </div>
        </aside>
        {renderModals()}
      </>
    )
  }

  // ===== 展开态 =====
  return (
    <>
      <aside className="sidebar">
        <div className="sidebar-header">
          <div className="sidebar-header-title">
            <span className="sidebar-title">全部会话</span>
            <span className="sidebar-count">{connections.length}</span>
          </div>
          <div className="sidebar-header-actions">
            <Tooltip title="新建分组">
              <Button
                type="text"
                icon={<FolderAddOutlined />}
                size="small"
                className="sidebar-btn"
                onClick={openCreateGroup}
              />
            </Tooltip>
            <Tooltip title="新建连接">
              <Button
                type="text"
                icon={<PlusOutlined />}
                size="small"
                className="sidebar-btn"
                onClick={() => onNewConnection()}
              />
            </Tooltip>
            <Tooltip title="收起侧边栏">
              <Button
                type="text"
                icon={<MenuFoldOutlined />}
                size="small"
                onClick={onToggleCollapse}
                className="sidebar-btn"
              />
            </Tooltip>
          </div>
        </div>

        <div className="sidebar-content">
          {connections.length > 0 || groups.length > 1 ? (
            <Tree
              treeData={treeData}
              draggable={{
                icon: false,
                nodeDraggable: (node) => {
                  if (node.isLeaf) return true
                  return String(node.key) !== 'default'
                }
              }}
              allowDrop={({ dragNode, dropNode, dropPosition }) => {
                const dragIsConnection = Boolean(dragNode.isLeaf)
                const dropIsConnection = Boolean(dropNode.isLeaf)
                const dragIsDefaultGroup = !dragIsConnection && String(dragNode.key) === 'default'
                const dropIsDefaultGroup = !dropIsConnection && String(dropNode.key) === 'default'

                // 连接：允许拖到分组内，或拖到连接前后
                if (dragIsConnection) {
                  if (!dropIsConnection && dropPosition === 0) return true
                  if (dropIsConnection && (dropPosition === -1 || dropPosition === 1)) return true
                  return false
                }

                if (dragIsDefaultGroup) return false

                // 分组：只允许分组之间前后排序，不允许放进分组内部
                if (dropIsDefaultGroup) return dropPosition === 1

                return !dropIsConnection && (dropPosition === -1 || dropPosition === 1)
              }}
              blockNode
              expandedKeys={expandedKeys}
              selectedKeys={selectedId ? [selectedId] : []}
              onSelect={(keys, info) => {
                if (info.node.isLeaf) {
                  if (keys.length > 0) setSelectedId(keys[0] as string)
                } else {
                  // 点击分组名称时展开或折叠
                  const nodeKey = info.node.key as string
                  setExpandedKeys((prev) =>
                    prev.includes(nodeKey) ? prev.filter((k) => k !== nodeKey) : [...prev, nodeKey]
                  )
                }
              }}
              onDoubleClick={(_e, node) => {
                if (node.isLeaf) {
                  const conn = connections.find((c) => c.id === node.key)
                  if (conn) onConnect(conn)
                }
              }}
              onExpand={(keys) => setExpandedKeys(keys as string[])}
              onDrop={handleTreeDrop}
              className="connection-tree"
            />
          ) : (
            <div className="sidebar-empty">
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无连接" />
              <Button
                type="primary"
                icon={<PlusOutlined />}
                size="small"
                className="add-first-btn"
                onClick={() => onNewConnection()}
              >
                新建连接
              </Button>
            </div>
          )}
        </div>

        <div className="sidebar-footer">
          <div className="app-title">
            <span className="app-logo">⚡</span>
            <span className="app-name">MeSSH</span>
          </div>
          <span className="sidebar-version">v{version}</span>
        </div>
      </aside>

      {renderModals()}
    </>
  )
}
