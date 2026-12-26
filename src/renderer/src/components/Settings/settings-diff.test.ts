import { describe, expect, it } from 'vitest'
import type { AppSettings } from '../../stores/settingsStore'
import { hasSettingsChanged } from './settings-diff'

const base: AppSettings = {
  fontSize: 14,
  scrollback: 10000,
  cursorBlink: true,
  connectionTimeout: 20,
  keepaliveInterval: 30
}

describe('设置改动检测', () => {
  it('内容一致时判定为未改动', () => {
    expect(hasSettingsChanged(base, { ...base })).toBe(false)
  })

  it.each([
    ['fontSize', 16],
    ['scrollback', 20000],
    ['cursorBlink', false],
    ['connectionTimeout', 30],
    ['keepaliveInterval', 60],
    ['rememberWindowSize', true]
  ] as const)('持久化字段 %s 变化时能被识别', (field, value) => {
    expect(hasSettingsChanged(base, { ...base, [field]: value } as AppSettings)).toBe(true)
  })
})
