import { create } from 'zustand'

import { DEFAULT_SETTINGS, type AppSettings } from '../../../shared/store'
export type { AppSettings } from '../../../shared/store'

interface SettingsState {
  settings: AppSettings
  updateSettings: (newSettings: Partial<AppSettings>) => Promise<void>
}

export const useSettingsStore = create<SettingsState>((set) => ({
  settings: DEFAULT_SETTINGS,
  updateSettings: async (changes) => {
    // 只提交已修改的字段，避免用界面里的旧尺寸覆盖主进程保存的窗口大小。
    await window.api?.store?.saveSettings(changes)
    set(({ settings }) => ({ settings: { ...settings, ...changes } }))
  }
}))

export async function loadSettings(): Promise<void> {
  const initial = useSettingsStore.getState().settings
  try {
    const saved = await window.api?.store?.getSettings()
    if (saved && useSettingsStore.getState().settings === initial) {
      useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, ...saved } })
    }
  } catch (err) {
    console.error('加载设置失败', err)
  }
}
