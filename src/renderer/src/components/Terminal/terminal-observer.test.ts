import { Terminal } from '@xterm/xterm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiTerminalUiCommand, AiTerminalUiResult } from '../../../../shared/ai-terminal'
import { cancelTerminalUi, executeTerminalUi, registerTerminalUi } from './terminal-observer'
import { clipText } from './terminal-observer-buffer'

type WithoutBinding<T> = T extends AiTerminalUiCommand
  ? Omit<T, 'type' | 'sessionId' | 'tabId'>
  : never
type Request = WithoutBinding<AiTerminalUiCommand>

const reveal = vi.fn()
let term: Terminal
let dispose: () => void
let active: boolean
let connected: boolean
let currentSession: string

function bind(sessionId = 'one', reconnect = false, tabId = 'tab'): () => void {
  currentSession = sessionId
  return registerTerminalUi({
    terminal: term,
    tabId,
    sessionId,
    reconnect,
    reveal,
    current: () =>
      connected
        ? {
            active,
            gpu: active ? 'hardware' : 'inactive',
            network: { scope: 'application', rxSpeed: 134, txSpeed: 20 }
          }
        : undefined
  })
}

function read(
  input: Request,
  sessionId = currentSession,
  tabId = 'tab'
): Promise<AiTerminalUiResult> {
  return executeTerminalUi({ ...input, type: 'terminal', tabId, sessionId })
}

function write(text: string): Promise<void> {
  return new Promise((resolve) => term.write(text, resolve))
}

beforeEach(() => {
  connected = true
  active = true
  term = new Terminal({ cols: 32, rows: 4, scrollback: 8, allowProposedApi: true })
  dispose = bind()
})
afterEach(() => {
  dispose()
  term.dispose()
  vi.restoreAllMocks()
  reveal.mockClear()
})

describe('终端读取（真实 xterm 缓冲区）', () => {
  it('无读取时不挂标记，status 只返回状态和应用级网速', async () => {
    await write('仅供本机查看')
    const status = await read({ action: 'status' })
    expect(status).toMatchObject({
      ok: true,
      buffer: 'normal',
      active: true,
      rows: 4,
      cols: 32,
      gpu: 'hardware',
      status: 'connected',
      sensitive: false,
      network: { scope: 'application', rxSpeed: 134, txSpeed: 20 }
    })
    expect(status).not.toHaveProperty('text')
    expect(term.markers).toHaveLength(0)
  })

  it('读屏、最近行和行号范围按连接内的 1 起始位置计算，不返回 ANSI 控制序列', async () => {
    await write('\x1b[1;31m第1行\x1b[0m\r\n第二\r\n三\r\n四\r\n五')
    expect(await read({ action: 'read', source: 'screen' })).toMatchObject({
      ok: true,
      start: 2,
      end: 5,
      text: '第二\n三\n四\n五'
    })
    expect(await read({ action: 'read', source: 'tail', lines: 2 })).toMatchObject({
      start: 4,
      end: 5,
      text: '四\n五'
    })
    expect(
      await read({ action: 'read', source: 'range', range: { start: 1, end: 2 } })
    ).toMatchObject({ start: 1, end: 2, text: '第1行\n第二' })
    expect(
      await read({ action: 'read', source: 'range', range: { start: 0, end: 2 } })
    ).toMatchObject({ ok: false })
  })

  it('真实折行还原为一条逻辑行，宽字符和开头/尾部的 UTF-8 码点均保持完整', async () => {
    term.resize(6, 4)
    const line = 'hello中文world'
    await write('old\r\n' + line + '\r\n')
    expect((await read({ action: 'read', source: 'tail', lines: 1 })).text).toBe(line)
    expect(await read({ action: 'read', source: 'tail', lines: 1, maxBytes: 8 })).toMatchObject({
      text: '文world',
      truncated: true
    })
    expect(clipText('😃abc', 3)).toBe('')
    expect(clipText('你😃', 4, true)).toBe('😃')
    expect(clipText('你😃', 5)).toBe('你')
  })

  it('只读取明确的选区，并限制选择范围及传输大小', async () => {
    expect((await read({ action: 'read', source: 'selection' })).errorCode).toBe('NO_SELECTION')
    const position = vi
      .spyOn(term, 'getSelectionPosition')
      .mockReturnValue({ start: { x: 0, y: 0 }, end: { x: 4, y: 0 } })
    const selected = vi.spyOn(term, 'getSelection').mockReturnValue('甲乙丙丁')
    expect(await read({ action: 'read', source: 'selection', maxBytes: 7 })).toMatchObject({
      text: '甲乙',
      truncated: true
    })
    position.mockReturnValue({ start: { x: 0, y: 0 }, end: { x: 1, y: 10000 } })
    expect((await read({ action: 'read', source: 'selection' })).errorCode).toBe(
      'SELECTION_TOO_LARGE'
    )
    expect(selected).toHaveBeenCalledOnce()
  })

  it('since 在同一行和多行输出上逐步续读，截断时不跳过剩余内容', async () => {
    await write('server$ ')
    const start = await read({ action: 'read', source: 'tail' })
    await write('ls\r\n一二三\r\nback')
    const first = await read({ action: 'read', source: 'since', cursor: start.cursor, maxBytes: 7 })
    expect(first).toMatchObject({ ok: true, text: 'ls\n一', truncated: true })
    const next = await read({ action: 'read', source: 'since', cursor: first.cursor, maxBytes: 6 })
    expect(next).toMatchObject({ ok: true, text: '二三', truncated: true })
    const end = await read({ action: 'read', source: 'since', cursor: next.cursor })
    expect(end).toMatchObject({ ok: true, text: '\nback', truncated: false })
    expect(await read({ action: 'read', source: 'since', cursor: end.cursor })).toMatchObject({
      text: '',
      cursor: end.cursor
    })
  })

  it('旧标签和过期游标不能读取内容，保留标记数有上限', async () => {
    await write('one')
    const initial = await read({ action: 'read', source: 'tail' })
    for (let i = 0; i < 10; i++) await read({ action: 'read', source: 'screen' })
    expect(term.markers).toHaveLength(8)
    expect(
      (await read({ action: 'read', source: 'since', cursor: initial.cursor })).errorCode
    ).toBe('CURSOR_EXPIRED')
    expect((await read({ action: 'read', source: 'screen' }, 'other')).errorCode).toBe(
      'BINDING_EXPIRED'
    )
    expect((await read({ action: 'read', source: 'tail' }, 'one', 'another-tab')).errorCode).toBe(
      'BINDING_EXPIRED'
    )
    connected = false
    expect((await read({ action: 'status' })).ok).toBe(false)
    dispose()
    expect(term.markers).toHaveLength(0)
  })

  it('重连前已排队但未解析的内容不进入新连接，旧实例清理不影响新绑定', async () => {
    const old = dispose
    await write('OLD')
    const before = await read({ action: 'read', source: 'tail' })
    term.write('\r\nOLD-pending')
    dispose = bind('two', true)
    old()
    await write('\r\nNEW\r\nHello')
    expect(await read({ action: 'read', source: 'tail' })).toMatchObject({
      text: 'NEW\nHello',
      start: 1,
      end: 2
    })
    expect((await read({ action: 'read', source: 'screen' })).text).not.toContain('OLD')
    expect(
      (await read({ action: 'read', source: 'range', range: { start: 1, end: 1 } })).text
    ).toBe('NEW')
    expect((await read({ action: 'search', query: 'OLD' })).count).toBe(0)
    expect((await read({ action: 'read', source: 'since', cursor: before.cursor })).errorCode).toBe(
      'CURSOR_EXPIRED'
    )
    expect((await read({ action: 'read', source: 'tail' }, 'one')).ok).toBe(false)
    vi.spyOn(term, 'getSelectionPosition').mockReturnValue({
      start: { x: 0, y: 1 },
      end: { x: 0, y: 4 }
    })
    const selection = vi.spyOn(term, 'getSelection')
    expect((await read({ action: 'read', source: 'selection' })).errorCode).toBe('NO_SELECTION')
    expect(selection).not.toHaveBeenCalled()
  })

  it('重连边界和增量游标在滚屏淘汰或尺寸改变时保守失效', async () => {
    await write('prior')
    dispose = bind('new', true)
    await write('\r\nnext')
    const result = await read({ action: 'read', source: 'tail' })
    term.resize(20, 4)
    expect((await read({ action: 'read', source: 'since', cursor: result.cursor })).errorCode).toBe(
      'CURSOR_EXPIRED'
    )
    await write('line\r\n'.repeat(24))
    expect((await read({ action: 'read', source: 'tail' })).errorCode).toBe('CURSOR_EXPIRED')
  })

  it('备用屏幕转人工，不回传显示内容，回到普通模式后可继续', async () => {
    await write('original\x1b[?1049hPRIVATE')
    expect((await read({ action: 'status' })).buffer).toBe('alternate')
    expect((await read({ action: 'read', source: 'screen' })).errorCode).toBe('TERMINAL_BUSY')
    await write('\x1b[?1049l')
    expect((await read({ action: 'read', source: 'tail' })).text).toBe('original')
  })

  it.each(['[sudo] password for ops:', '口令：', 'Verification code:', 'Password:\r'])(
    '敏感输入 %s 禁止读取和定位',
    async (prompt) => {
      term.resize(9, 4)
      await write('\x1b[1m' + prompt + '\x1b[0m' + (prompt.endsWith('\r') ? '' : ' '))
      expect((await read({ action: 'status' })).sensitive).toBe(true)
      expect((await read({ action: 'read', source: 'tail' })).errorCode).toBe('TERMINAL_BUSY')
      expect((await read({ action: 'search', query: 'ops' })).errorCode).toBe('TERMINAL_BUSY')
    }
  )
})

describe('字面量检索、增量等待与取消', () => {
  it('检索跨自动折行并按单元格定位，非揭示模式不更改搜索栏', async () => {
    term.resize(9, 4)
    await write('中文abcd.e\r\nACDZE\r\nbcd.E')
    const first = await read({ action: 'search', query: 'bcd.e', limit: 1 })
    expect(first).toMatchObject({
      ok: true,
      count: 2,
      index: 0,
      truncated: true,
      matches: [{ line: 1, column: 6 }]
    })
    expect(reveal).not.toHaveBeenCalled()
    expect((await read({ action: 'search', direction: 'next', reveal: true })).index).toBe(1)
    expect(reveal).toHaveBeenCalledWith(
      'bcd.e',
      'next',
      { line: 3, column: 0, length: 5 },
      1,
      2,
      true
    )
    expect((await read({ action: 'search', direction: 'previous' })).index).toBe(0)
    expect((await read({ action: 'search', direction: 'close' })).count).toBe(0)
    expect((await read({ action: 'search', direction: 'next' })).ok).toBe(false)
  })

  it('后台标签可按绑定只读，定位须前台，不能劫持别的标签', async () => {
    await write('fixture')
    active = false
    expect((await read({ action: 'search', query: 'fixture' })).count).toBe(1)
    expect((await read({ action: 'search', query: 'fixture', reveal: true })).errorCode).toBe(
      'INACTIVE_TAB'
    )
    expect(reveal).not.toHaveBeenCalled()
  })

  it('只有新增文本才结束等待，游标可捕获等待开始前到达的文字', async () => {
    await write('past')
    const wait = read({ action: 'wait', until: 'new_output', timeoutMs: 1000 })
    await write(' update')
    const result = await wait
    expect(result).toMatchObject({ ok: true, matched: true, cursor: expect.any(String) })
    expect(result).not.toHaveProperty('text')
    await write('\r\ncomplete')
    expect(
      await read({
        action: 'wait',
        until: 'text',
        text: 'complete',
        cursor: result.cursor,
        timeoutMs: 1000
      })
    ).toMatchObject({ ok: true, matched: true })
    expect(
      (await read({ action: 'wait', until: 'text', text: 'complete', timeoutMs: 20 })).errorCode
    ).toBe('TIMEOUT')
  })

  it('流式输出期间出现敏感提示立即拒绝，不向上返回中间内容', async () => {
    const wait = read({ action: 'wait', until: 'text', text: 'done', timeoutMs: 1000 })
    await write('done\r\nPassword: ')
    const result = await wait
    expect(result.errorCode).toBe('TERMINAL_BUSY')
    expect(result).not.toHaveProperty('text')
  })

  it('等待过程中切换至备用屏幕立即停止，临时标记随之销毁', async () => {
    const waiting = read({ action: 'wait', until: 'new_output', timeoutMs: 1000 })
    await write('\x1b[?1049hsecret')
    expect((await waiting).errorCode).toBe('TERMINAL_BUSY')
    await write('\x1b[?1049l')
    expect(term.markers).toHaveLength(0)
  })

  it('大量输出时尾部优先保留最近文本，等待检索超出预算时不误报成功', async () => {
    term.resize(100, 8)
    term.options.scrollback = 500
    const start = await read({ action: 'read', source: 'tail' })
    await write('x'.repeat(25_000) + 'end')
    const result = await read({ action: 'read', source: 'tail' })
    expect(result.truncated).toBe(true)
    expect(Buffer.byteLength(result.text!)).toBe(16384)
    expect(result.text!.endsWith('end')).toBe(true)
    expect(
      (
        await read({
          action: 'wait',
          until: 'text',
          text: 'missing',
          cursor: start.cursor,
          timeoutMs: 500
        })
      ).errorCode
    ).toBe('OUTPUT_LIMIT')
  })

  it('等待取消、断线或超时即移除订阅和标记，不转交迟到输出', async () => {
    const request = {
      action: 'wait',
      until: 'new_output',
      runId: 'wait-one',
      timeoutMs: 5000
    } as const
    const cancel = read(request)
    expect(term.markers).toHaveLength(1)
    cancelTerminalUi('other')
    expect(term.markers).toHaveLength(1)
    cancelTerminalUi('wait-one')
    expect((await cancel).errorCode).toBe('CANCELLED')
    expect(term.markers).toHaveLength(0)
    const pending = read(request)
    dispose()
    expect((await pending).errorCode).toBe('BINDING_EXPIRED')
    expect(term.markers).toHaveLength(0)
  })
})
