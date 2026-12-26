import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { SettingsModal } from '../components/Settings/SettingsModal'
import { THEME_CYCLE, THEME_LABELS, useThemeStore } from '../stores/themeStore'
import { THEME_PALETTES } from './theme-palettes'

// Node 没有弹窗挂载点，替换弹窗和无关控件，保留实际设置页的主题循环与预览组件。
vi.mock('antd', () => ({
  App: { useApp: () => ({}) },
  Button: () => null,
  Modal: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? children : null),
  Switch: () => null
}))
vi.mock('../components/Settings/KeyManagerModal', () => ({ KeyManagerModal: () => null }))

describe('设置页玻璃主题卡', () => {
  const markup = renderToStaticMarkup(
    createElement(SettingsModal, { open: true, onClose: vi.fn() })
  )
  const cards = markup.match(/<button[^>]+class="theme-card\b[^"]*"[^>]*>.*?<\/button>/g) ?? []

  it('保持原顺序，当前主题是唯一选中项，示例不加入读屏名称', () => {
    expect(cards).toHaveLength(THEME_CYCLE.length)
    const selected = useThemeStore.getInitialState().mode
    for (const [index, mode] of THEME_CYCLE.entries()) {
      expect(cards[index]).toContain(`aria-pressed="${selected === mode}"`)
      expect(cards[index]).toContain(`data-theme="${mode}" aria-hidden="true"`)
      expect(cards[index]).toContain(THEME_LABELS[mode])
    }
  })

  it.each(THEME_CYCLE)('%s 预览使用本主题的字体、ANSI、光标和实色前景', (mode) => {
    const card = cards[THEME_CYCLE.indexOf(mode)]
    const { terminalTypography, xterm } = THEME_PALETTES[mode]
    expect(card).toContain(terminalTypography.fontFamily.split("'")[1])
    expect(card).toContain(`font-weight:${terminalTypography.fontWeight}`)
    expect(card).toContain(`line-height:${terminalTypography.lineHeight}`)
    for (const color of [xterm.foreground, xterm.green, xterm.cyan, xterm.blue]) {
      expect(card).toContain(`color:${color}`)
    }
    expect(card).toContain(`background-color:${xterm.cursor}`)
    expect(card).not.toContain(`background-color:${xterm.background}`)
  })
})
