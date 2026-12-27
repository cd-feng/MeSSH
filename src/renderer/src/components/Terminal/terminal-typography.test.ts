import { Terminal } from '@xterm/xterm'
import { describe, expect, it, vi } from 'vitest'
import { THEME_PALETTES } from '../../styles/theme-palettes'
import { THEME_CYCLE } from '../../stores/themeStore'
import { applyTerminalTypography } from './terminal-typography'

function deferred(): { promise: Promise<FontFace[]>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<FontFace[]>((done) => {
    resolve = () => done([])
  })
  return { promise, resolve }
}

describe('终端主题字体动态更新', () => {
  it.each(THEME_CYCLE)('%s：更新真实 xterm 字体时保留字号、ANSI 粗体和历史内容', async (mode) => {
    const terminal = new Terminal({ fontSize: 18, cols: 80, rows: 24 })
    await new Promise<void>((resolve) => terminal.write('保留历史\r\n\x1b[1mbold\x1b[0m', resolve))
    const typography = THEME_PALETTES[mode].terminalTypography
    const onApplied = vi.fn()
    const fonts = { load: vi.fn().mockResolvedValue([]) }
    applyTerminalTypography(terminal, typography, onApplied, fonts)
    await vi.waitFor(() => expect(onApplied).toHaveBeenCalledOnce())
    expect(terminal.options.fontFamily).toBe(typography.fontFamily)
    expect(terminal.options.fontWeight).toBe(typography.fontWeight)
    expect(terminal.options.fontWeightBold).toBeGreaterThan(Number(typography.fontWeight))
    expect(terminal.options.lineHeight).toBe(typography.lineHeight)
    expect(terminal.options.fontSize).toBe(18)
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('保留历史')
    expect(terminal.buffer.active.getLine(1)?.getCell(0)?.isBold()).toBeTruthy()
    terminal.dispose()
  })

  it('等待正常与粗体字体加载完成后才应用并触发尺寸适配', async () => {
    const terminal = new Terminal()
    const normal = deferred()
    const bold = deferred()
    const fonts = {
      load: vi.fn().mockReturnValueOnce(normal.promise).mockReturnValueOnce(bold.promise)
    }
    const onApplied = vi.fn()
    applyTerminalTypography(terminal, THEME_PALETTES.dark.terminalTypography, onApplied, fonts)
    normal.resolve()
    await Promise.resolve()
    expect(onApplied).not.toHaveBeenCalled()
    bold.resolve()
    await vi.waitFor(() => expect(onApplied).toHaveBeenCalledOnce())
    terminal.dispose()
  })

  it('取消旧请求后，迟到的字体不覆盖新主题或触发额外适配', async () => {
    const terminal = new Terminal()
    const old = deferred()
    const onOldApplied = vi.fn()
    const cancel = applyTerminalTypography(
      terminal,
      THEME_PALETTES.dark.terminalTypography,
      onOldApplied,
      { load: () => old.promise }
    )
    cancel()
    const onNewApplied = vi.fn()
    applyTerminalTypography(terminal, THEME_PALETTES.cyberpunk.terminalTypography, onNewApplied, {
      load: async () => []
    })
    await vi.waitFor(() => expect(onNewApplied).toHaveBeenCalledOnce())
    old.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(onOldApplied).not.toHaveBeenCalled()
    expect(terminal.options.fontFamily).toBe(THEME_PALETTES.cyberpunk.terminalTypography.fontFamily)
    terminal.dispose()
  })

  it('加载失败时保留等宽回退并完成适配，不中断终端', async () => {
    const terminal = new Terminal()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onApplied = vi.fn()
    applyTerminalTypography(
      terminal,
      THEME_PALETTES['rose-pine-dawn'].terminalTypography,
      onApplied,
      {
        load: async () => {
          throw new Error('字体资源加载失败')
        }
      }
    )
    await vi.waitFor(() => expect(onApplied).toHaveBeenCalledOnce())
    expect(terminal.options.fontFamily).toMatch(/monospace$/)
    expect(warning).toHaveBeenCalledOnce()
    warning.mockRestore()
    terminal.dispose()
  })
})
