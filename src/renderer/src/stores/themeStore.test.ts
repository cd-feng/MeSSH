import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type AppSettings } from '../../../shared/store'
import { useSettingsStore } from './settingsStore'
import { initTheme, useThemeStore } from './themeStore'

const getSettings = vi.fn<() => Promise<AppSettings | null>>()
const saveSettings = vi.fn<(patch: Partial<AppSettings>) => Promise<void>>()
const getSystem = vi.fn<() => Promise<'light' | 'dark'>>()

describe('主题与偏好共用 SQLite 设置', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('window', { api: { store: { getSettings, saveSettings }, theme: { getSystem } } })
    useThemeStore.setState(useThemeStore.getInitialState(), true)
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('首次运行跟随系统，预览和取消不持久化', async () => {
    getSettings.mockResolvedValue(null)
    getSystem.mockResolvedValue('light')
    await initTheme()
    expect(useThemeStore.getState().mode).toBe('light')
    useThemeStore.getState().setMode('cyberpunk')
    useThemeStore.getState().setMode('light')
    expect(saveSettings).not.toHaveBeenCalled()
  })

  it('读取已保存主题，标题栏只写入主题字段', async () => {
    getSettings.mockResolvedValue({ ...DEFAULT_SETTINGS, theme: 'cyberpunk', windowWidth: 1320 })
    await initTheme()
    expect(getSystem).not.toHaveBeenCalled()
    expect(useThemeStore.getState().mode).toBe('cyberpunk')
    await useThemeStore.getState().cycleMode()
    expect(saveSettings).toHaveBeenCalledExactlyOnceWith({ theme: 'rose-pine-dawn' })
    expect(useSettingsStore.getState().settings.windowWidth).toBe(1320)
  })

  it('保存失败时恢复原主题和已持久化偏好', async () => {
    saveSettings.mockRejectedValue(new Error('disk full'))
    await expect(useThemeStore.getState().cycleMode()).rejects.toThrow('disk full')
    expect(useThemeStore.getState().mode).toBe('dark')
    expect(useSettingsStore.getState().settings).toEqual(DEFAULT_SETTINGS)
  })
})
