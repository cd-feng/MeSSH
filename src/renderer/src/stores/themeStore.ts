import { create } from 'zustand'

import { THEME_CYCLE, type ThemeMode } from '../../../shared/store'
import { loadSettings, useSettingsStore } from './settingsStore'

export { THEME_CYCLE, type ThemeMode }

/** 主题中文名映射 */
export const THEME_LABELS: Record<ThemeMode, string> = {
  light: '浅色模式',
  dark: '深色模式',
  cyberpunk: '赛博朋克',
  nord: '北欧极地',
  dracula: '德古拉',
  gruvbox: '复古暖棕',
  'solarized-light': '日光',
  'rose-pine-dawn': '晨曦玫瑰'
}

interface ThemeState {
  mode: ThemeMode
  setMode: (mode: ThemeMode) => void
  /** 按顺序循环切换到下一个主题 */
  cycleMode: () => Promise<void>
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  mode: 'dark',
  // 设置面板只做预览，由保存按钮统一提交偏好。
  setMode: (mode) => set({ mode }),
  cycleMode: async () => {
    const previous = get().mode
    const next = THEME_CYCLE[(THEME_CYCLE.indexOf(previous) + 1) % THEME_CYCLE.length]
    set({ mode: next })
    try {
      await useSettingsStore.getState().updateSettings({ theme: next })
    } catch (error) {
      if (get().mode === next) set({ mode: previous })
      throw error
    }
  }
}))

export async function initTheme(): Promise<void> {
  const initial = useThemeStore.getState()
  await loadSettings()
  let mode = useSettingsStore.getState().settings.theme
  if (!mode) {
    try {
      mode = await window.api?.theme?.getSystem()
    } catch {
      mode = 'dark'
    }
  }
  // 初始化异步返回时不要覆盖用户已经切换的主题。
  if (useThemeStore.getState() === initial) initial.setMode(mode ?? 'dark')
}
