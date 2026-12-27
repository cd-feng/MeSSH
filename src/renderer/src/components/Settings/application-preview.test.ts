import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../../../../shared/store'
import { useSettingsStore } from '../../stores/settingsStore'
import { useThemeStore } from '../../stores/themeStore'
import {
  applySaved,
  dismissPreview,
  startPreview,
  usePreferencePreview
} from './application-preview'

beforeEach(() => {
  vi.useFakeTimers()
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS } })
  useThemeStore.getState().setMode('dark')
})
afterEach(() => {
  dismissPreview()
  vi.useRealTimers()
})

it('只预览可逆的显示字段，保留滚屏、登录和用户的窗口尺寸', () => {
  expect(
    startPreview('a', {
      fontSize: 16,
      theme: 'light',
      cursorBlink: false,
      scrollback: 1000,
      connectionTimeout: 50
    })
  ).toBe(true)
  expect(useThemeStore.getState().mode).toBe('light')
  expect(useSettingsStore.getState().settings).toEqual({
    ...DEFAULT_SETTINGS,
    fontSize: 16,
    cursorBlink: false
  })
  expect(startPreview('b', { theme: 'sakura' })).toBe(false)
  expect(dismissPreview('b')).toBe(false)
  useSettingsStore.setState(({ settings }) => ({ settings: { ...settings, windowWidth: 1333 } }))
  expect(dismissPreview('a')).toBe(true)
  expect(useThemeStore.getState().mode).toBe('dark')
  expect(useSettingsStore.getState().settings).toEqual({ ...DEFAULT_SETTINGS, windowWidth: 1333 })
})

it('用户手动换肤时立即撤销预览，拒绝迟到的保存指令', () => {
  startPreview('a', { theme: 'light', fontSize: 16 })
  useThemeStore.getState().setMode('sakura')
  expect(applySaved({ theme: 'cyberpunk' }, 'a')).toBe(false)
  expect(useThemeStore.getState().mode).toBe('sakura')
  expect(useSettingsStore.getState().settings).toEqual(DEFAULT_SETTINGS)
})

it('过期自动还原，已保存的草稿不被迟到定时器覆盖', () => {
  startPreview('a', { theme: 'light' })
  vi.advanceTimersByTime(600_000)
  expect(useThemeStore.getState().mode).toBe('dark')
  expect(usePreferencePreview.getState().current).toBeUndefined()
  startPreview('b', { theme: 'sakura' })
  expect(applySaved({ theme: 'sakura', fontSize: 17 }, 'b')).toBe(true)
  vi.advanceTimersByTime(600_000)
  expect(useThemeStore.getState().mode).toBe('sakura')
  expect(useSettingsStore.getState().settings.fontSize).toBe(17)
})
