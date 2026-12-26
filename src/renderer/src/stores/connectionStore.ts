import { create } from 'zustand'

export interface ConnectionConfig {
  id: string
  name: string
  host: string
  port: number
  username: string
  authType: 'password' | 'key'
  password?: string
  keyId?: string
  passphrase?: string
  groupId?: string
  color?: string
  lastConnectedAt?: number
  createdAt: number
}

export interface ConnectionGroup {
  id: string
  name: string
  order: number
  isExpanded: boolean
}

interface ConnectionState {
  connections: ConnectionConfig[]
  groups: ConnectionGroup[]
  selectedId: string | null
  setConnections: (connections: ConnectionConfig[]) => void
  setGroups: (groups: ConnectionGroup[]) => void
  setSelectedId: (id: string | null) => void
  addConnection: (conn: ConnectionConfig) => void
  removeConnection: (id: string) => void
  updateConnection: (id: string, updates: Partial<ConnectionConfig>) => void
  addGroup: (group: ConnectionGroup) => void
  updateGroup: (id: string, updates: Partial<ConnectionGroup>) => void
  removeGroup: (id: string) => void
  toggleGroupExpand: (id: string) => void
}

export const useConnectionStore = create<ConnectionState>((set) => ({
  connections: [],
  groups: [{ id: 'default', name: '默认分组', order: 0, isExpanded: true }],
  selectedId: null,

  setConnections: (connections) => set({ connections }),
  setGroups: (groups) => set({ groups }),

  setSelectedId: (id) => set({ selectedId: id }),

  addConnection: (conn) => set((state) => ({ connections: [...state.connections, conn] })),

  removeConnection: (id) =>
    set((state) => ({
      connections: state.connections.filter((c) => c.id !== id)
    })),

  updateConnection: (id, updates) =>
    set((state) => ({
      connections: state.connections.map((c) => (c.id === id ? { ...c, ...updates } : c))
    })),

  addGroup: (group) => set((state) => ({ groups: [...state.groups, group] })),

  updateGroup: (id, updates) =>
    set((state) => ({
      groups: state.groups.map((g) => (g.id === id ? { ...g, ...updates } : g))
    })),

  removeGroup: (id) =>
    set((state) => ({
      groups: state.groups.filter((g) => g.id !== id),
      connections: state.connections.map((c) =>
        c.groupId === id ? { ...c, groupId: 'default' } : c
      )
    })),

  toggleGroupExpand: (id) =>
    set((state) => ({
      groups: state.groups.map((g) => (g.id === id ? { ...g, isExpanded: !g.isExpanded } : g))
    }))
}))
