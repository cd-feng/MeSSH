import { create } from 'zustand'
import type { ConnectionSummary, StoredGroup } from '../../../shared/store'

export type ConnectionConfig = ConnectionSummary
export type ConnectionGroup = StoredGroup

interface ConnectionState {
  connections: ConnectionSummary[]
  groups: StoredGroup[]
  loadState: 'pending' | 'ready' | 'error'
}

export const useConnectionStore = create<ConnectionState>(() => ({
  connections: [],
  groups: [{ id: 'default', name: '默认分组', order: 0 }],
  loadState: 'pending'
}))

// 两个窗口均以已提交的数据库为准。迟到的查询不能覆盖下一次保存后的列表。
let revision = 0
export async function refreshConnections(): Promise<void> {
  const request = ++revision
  try {
    const [groups, connections] = await Promise.all([
      window.api.store.getGroups(),
      window.api.store.getConnections()
    ])
    if (request === revision)
      useConnectionStore.setState({ groups, connections, loadState: 'ready' })
  } catch {
    if (request === revision) useConnectionStore.setState({ loadState: 'error' })
  }
}
