import { create } from 'zustand'

export interface KeyInfo {
  id: string
  name: string
  type: 'RSA' | 'ED25519'
  publicKey: string
  remark?: string
  createdAt: number
}

interface KeyState {
  keys: KeyInfo[]
  loadKeys: () => Promise<void>
  addKey: (key: KeyInfo) => void
  removeKey: (id: string) => void
}

export const useKeyStore = create<KeyState>((set) => ({
  keys: [],

  loadKeys: async () => {
    try {
      if (window.api?.store) {
        const keys = await window.api.store.getKeys()
        set({ keys: keys as KeyInfo[] })
      }
    } catch (error) {
      console.error('加载密钥列表失败:', error)
    }
  },

  addKey: (key) => set((state) => ({ keys: [...state.keys, key] })),

  removeKey: (id) => set((state) => ({ keys: state.keys.filter((k) => k.id !== id) }))
}))
