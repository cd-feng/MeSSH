import { Terminal } from '@xterm/xterm'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { describe, expect, it } from 'vitest'
import { createTerminalOptions } from './terminal-options'

interface TestTerminalOptions {
  allowProposedApi?: boolean
}

function createTestTerminal(overrides: TestTerminalOptions = {}): Terminal {
  return new Terminal({
    cols: 30,
    rows: 4,
    ...createTerminalOptions({
      fontSize: 14,
      cursorBlink: true,
      scrollback: 10000,
      theme: { background: '#000000', foreground: '#ffffff' }
    }),
    ...overrides
  })
}

function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve))
}

describe('终端输出选项', () => {
  it('保留 PTY 的 CRLF 换行处理，避免干扰 Bash 的交互式行重绘', async () => {
    const terminal = new Terminal({
      cols: 30,
      rows: 4,
      ...createTerminalOptions({
        fontSize: 14,
        cursorBlink: true,
        scrollback: 10000,
        theme: { background: '#000000', foreground: '#ffffff' }
      })
    })

    expect(terminal.options.convertEol).toBe(false)
    expect(terminal.options.allowTransparency).toBe(true)
    expect(terminal.options.rescaleOverlappingGlyphs).toBe(true)

    await write(terminal, 'user@host$ pending')
    await write(terminal, '\r\nbackground output')

    expect(terminal.buffer.active.getLine(1)?.translateToString(true)).toBe('background output')
  })
})

describe('终端 Unicode 11 宽度规则', () => {
  // 回归：xterm 的 `terminal.unicode` 属于 proposed API，未开启 allowProposedApi 时
  // 访问它会抛错；该异常发生在 TerminalView 的初始化 Effect 里会直接卸载整棵 React 树，
  // 表现为建立连接后整个应用黑屏且无法交互。
  it('在默认选项下可挂载 Unicode 11 并激活，不得因 proposed API 抛错', () => {
    const terminal = createTestTerminal()

    expect(() => {
      terminal.loadAddon(new Unicode11Addon())
      terminal.unicode.activeVersion = '11'
    }).not.toThrow()

    expect(terminal.unicode.activeVersion).toBe('11')
  })

  it('若未开启 allowProposedApi，访问 terminal.unicode 会抛错（说明该能力确有门槛）', () => {
    const terminal = createTestTerminal({ allowProposedApi: false })

    expect(() => terminal.unicode).toThrow(/allowProposedApi/)
  })
})
