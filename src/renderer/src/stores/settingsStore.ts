import { create } from 'zustand'

export interface AppSettings {
  fontSize: number
  scrollback: number
  cursorBlink: boolean
  connectionTimeout: number
  keepaliveInterval: number
  rememberWindowSize?: boolean
  windowWidth?: number
  windowHeight?: number
}

interface SettingsState {
  settings: AppSettings
  updateSettings: (newSettings: Partial<AppSettings>) => Promise<void>
}

const DEFAULT_SETTINGS: AppSettings = {
  fontSize: 14,
  scrollback: 10000,
  cursorBlink: true,
  connectionTimeout: 20,
  keepaliveInterval: 30,
  rememberWindowSize: false
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  updateSettings: async (newSettings) => {
    const merged = { ...get().settings, ...newSettings }
    if (window.api?.store?.saveSettings) {
      await window.api.store.saveSettings(merged)
    }
    set({ settings: merged })
  }
}))

export async function loadSettings(): Promise<void> {
  if (window.api?.store?.getSettings) {
    try {
      const stored = await window.api.store.getSettings()
      if (stored) {
        useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, ...stored } })
      }
    } catch (err) {
      console.error('加载设置失败', err)
    }
  }
}
