import type { AppSettings } from '../../stores/settingsStore'

/**
 * 判断设置是否有改动，用于决定「保存」是否可用。
 *
 * 只比较需要持久化的字段：**新增设置项时必须同步这里**，否则会出现
 * “改了却无法保存”的静默问题（保存按钮一直处于禁用态）。
 */
export function hasSettingsChanged(current: AppSettings, next: AppSettings): boolean {
  return (
    current.fontSize !== next.fontSize ||
    current.scrollback !== next.scrollback ||
    current.cursorBlink !== next.cursorBlink ||
    current.connectionTimeout !== next.connectionTimeout ||
    current.keepaliveInterval !== next.keepaliveInterval ||
    Boolean(current.rememberWindowSize) !== Boolean(next.rememberWindowSize) ||
    Boolean(current.autoCheckUpdates ?? true) !== Boolean(next.autoCheckUpdates ?? true) ||
    Boolean(current.serverMonitorEnabled ?? true) !== Boolean(next.serverMonitorEnabled ?? true) ||
    (current.serverMonitorInterval ?? 1) !== (next.serverMonitorInterval ?? 1)
  )
}
