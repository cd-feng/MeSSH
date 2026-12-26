import { create } from 'zustand'

export type TabStatus = 'connecting' | 'connected' | 'disconnected' | 'reconnecting'

export interface TabInfo {
  id: string
  sessionId: string
  title: string
  connectionId: string
  type: 'terminal' | 'sftp'
  status: TabStatus
}

interface TerminalState {
  tabs: TabInfo[]
  activeTabId: string | null
  addTab: (tab: Omit<TabInfo, 'status'> & { status?: TabStatus }) => void
  removeTab: (id: string) => void
  setActiveTab: (id: string) => void
  updateTabTitle: (id: string, title: string) => void
  updateTabSession: (id: string, sessionId: string) => void
  updateTabStatus: (id: string, status: TabInfo['status']) => void
  moveTab: (dragId: string, dropId: string, position: 'before' | 'after') => void
}

export const useTerminalStore = create<TerminalState>((set) => ({
  tabs: [],
  activeTabId: null,

  addTab: (tab) =>
    set((state) => ({
      tabs: [...state.tabs, { ...tab, status: tab.status ?? 'connected' }],
      activeTabId: tab.id
    })),

  removeTab: (id) =>
    set((state) => {
      const newTabs = state.tabs.filter((t) => t.id !== id)
      const newActiveId =
        state.activeTabId === id
          ? newTabs.length > 0
            ? newTabs[newTabs.length - 1].id
            : null
          : state.activeTabId
      return { tabs: newTabs, activeTabId: newActiveId }
    }),

  setActiveTab: (id) => set({ activeTabId: id }),

  updateTabTitle: (id, title) =>
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === id ? { ...t, title } : t))
    })),

  updateTabSession: (id, sessionId) =>
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === id ? { ...t, sessionId } : t))
    })),

  updateTabStatus: (id, status) =>
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === id ? { ...t, status } : t))
    })),

  moveTab: (dragId, dropId, position) =>
    set((state) => {
      if (dragId === dropId) return state

      const dragIndex = state.tabs.findIndex((tab) => tab.id === dragId)
      const dropIndex = state.tabs.findIndex((tab) => tab.id === dropId)
      if (dragIndex < 0 || dropIndex < 0) return state

      const dragTab = state.tabs[dragIndex]
      const nextTabs = state.tabs.filter((tab) => tab.id !== dragId)
      const nextDropIndex = nextTabs.findIndex((tab) => tab.id === dropId)
      if (nextDropIndex < 0) return state

      const insertIndex = position === 'after' ? nextDropIndex + 1 : nextDropIndex

      return {
        tabs: [...nextTabs.slice(0, insertIndex), dragTab, ...nextTabs.slice(insertIndex)]
      }
    })
}))
