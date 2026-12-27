import { create } from 'zustand'
import type { AiPreferencePatch } from '../../../../shared/ai-application'
import { useSettingsStore } from '../../stores/settingsStore'
import { useThemeStore } from '../../stores/themeStore'

interface Preview {
  id: string
  restore: () => void
}

// 每个主窗口只展示一个预览。取消时只还原仍属于这次预览的字段。
export const usePreferencePreview = create<{ current?: Preview }>(() => ({}))

export function dismissPreview(id?: string): boolean {
  const current = usePreferencePreview.getState().current
  if (!current || (id && current.id !== id)) return false
  usePreferencePreview.setState({ current: undefined })
  current.restore()
  return true
}

export function startPreview(id: string, patch: AiPreferencePatch): boolean {
  if (usePreferencePreview.getState().current) return false
  const previous = useSettingsStore.getState().settings
  const before = useThemeStore.getState().mode
  const theme = patch.theme ?? before
  // 收缩滚屏会丢失历史。预览只影响可以无损还原的显示选项。
  const shown = {
    ...previous,
    fontSize: patch.fontSize ?? previous.fontSize,
    cursorBlink: patch.cursorBlink ?? previous.cursorBlink
  }
  useSettingsStore.setState({ settings: shown })
  useThemeStore.getState().setMode(theme)
  const timer = setTimeout(() => dismissPreview(id), 10 * 60_000)
  const unsubscribe = useThemeStore.subscribe((state) => {
    if (state.mode !== theme) dismissPreview(id)
  })
  const restore = (): void => {
    clearTimeout(timer)
    unsubscribe()
    const store = useThemeStore.getState()
    if (store.mode === theme) store.setMode(before)
    const settings = useSettingsStore.getState().settings
    useSettingsStore.setState({
      settings: {
        ...settings,
        fontSize: settings.fontSize === shown.fontSize ? previous.fontSize : settings.fontSize,
        cursorBlink:
          settings.cursorBlink === shown.cursorBlink ? previous.cursorBlink : settings.cursorBlink
      }
    })
  }
  usePreferencePreview.setState({ current: { id, restore } })
  return true
}

export function applySaved(patch: AiPreferencePatch, id?: string): boolean {
  if (usePreferencePreview.getState().current?.id !== id) return false
  if (id) dismissPreview(id)
  useSettingsStore.setState(({ settings }) => ({ settings: { ...settings, ...patch } }))
  if (patch.theme) useThemeStore.getState().setMode(patch.theme)
  return true
}
