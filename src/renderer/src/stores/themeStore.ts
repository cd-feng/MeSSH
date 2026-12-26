import { create } from 'zustand'

export type ThemeMode =
  | 'light'
  | 'dark'
  | 'cyberpunk'
  | 'nord'
  | 'dracula'
  | 'gruvbox'
  | 'solarized-light'
  | 'rose-pine-dawn'

/** 主题循环顺序，同时用作设置面板中的展示顺序 */
export const THEME_CYCLE: ThemeMode[] = [
  'light',
  'dark',
  'cyberpunk',
  'nord',
  'dracula',
  'gruvbox',
  'solarized-light',
  'rose-pine-dawn'
]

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
  cycleMode: () => void
}

export const useThemeStore = create<ThemeState>((set) => ({
  mode: 'dark',
  setMode: (mode) => {
    set({ mode })
    localStorage.setItem('messh-theme', mode)
  },
  cycleMode: () =>
    set((state) => {
      const currentIndex = THEME_CYCLE.indexOf(state.mode)
      const nextIndex = (currentIndex + 1) % THEME_CYCLE.length
      const newMode = THEME_CYCLE[nextIndex]
      localStorage.setItem('messh-theme', newMode)
      return { mode: newMode }
    })
}))

// 初始化主题：优先读本地存储，其次跟随系统
export async function initTheme(): Promise<void> {
  const stored = localStorage.getItem('messh-theme') as ThemeMode | null
  if (stored && THEME_CYCLE.includes(stored)) {
    useThemeStore.getState().setMode(stored)
  } else if (window.api?.theme) {
    try {
      const systemTheme = await window.api.theme.getSystem()
      useThemeStore.getState().setMode(systemTheme)
    } catch {
      useThemeStore.getState().setMode('dark')
    }
  } else {
    useThemeStore.getState().setMode('dark')
  }
}
