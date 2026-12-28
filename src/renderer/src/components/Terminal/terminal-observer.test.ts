import { Terminal } from '@xterm/xterm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiTerminalUiCommand, AiTerminalUiResult } from '../../../../shared/ai-terminal'
import {
  cancelTerminalUi,
  executeTerminalUi,
  registerRendererRetry,
  registerTerminalUi
} from './terminal-observer'
import type { LocalClipboard } from './terminal-local'
import { clipText } from './terminal-observer-buffer'

type WithoutBinding<T> = T extends AiTerminalUiCommand
  ? Omit<T, 'type' | 'sessionId' | 'tabId'>
  : never
type Request = WithoutBinding<AiTerminalUiCommand>

const reveal = vi.fn()
const retryGpu = vi.fn(() => true)
const clip = {
  generation: vi.fn(() => 1),
  focused: vi.fn(() => true),
  read: vi.fn<LocalClipboard['read']>(),
  write: vi.fn<LocalClipboard['write']>(),
  confirm: vi.fn<LocalClipboard['confirm']>(),
  paste: vi.fn<LocalClipboard['paste']>()
} satisfies LocalClipboard
let gpu = 'hardware'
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
    retryGpu,
    clipboard: clip,
    current: () =>
      connected
        ? {
            active,
            gpu: active ? gpu : 'inactive',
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
  vi.clearAllMocks()
  gpu = 'hardware'
  clip.generation.mockReturnValue(1)
  clip.focused.mockReturnValue(true)
  clip.confirm.mockResolvedValue(true)
  clip.read.mockResolvedValue('local clipboard')
  clip.write.mockResolvedValue(undefined)
  connected = true
  active = true
  term = new Terminal({ cols: 32, rows: 4, scrollback: 8, allowProposedApi: true })
  dispose = bind()
})

describe('终端本地操作和受控剪贴板', () => {
  function selection(text: string): void {
    vi.spyOn(term, 'hasSelection').mockReturnValue(true)
    vi.spyOn(term, 'getSelectionPosition').mockReturnValue({
      start: { x: 0, y: 0 },
      end: { x: text.length, y: 0 }
    })
    vi.spyOn(term, 'getSelection').mockReturnValue(text)
    vi.spyOn(term, 'selectLines').mockImplementation(() => {})
  }
  const prepare = { action: 'prepare_paste' as const, runId: 'task', label: 'local' }

  it('滚动和清屏均不发 SSH 输入，切标签或范围越界时拒绝', async () => {
    term.options.smoothScrollDuration = 120
    await write('1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7')
    const sent = vi.fn()
    term.onData(sent)
    expect((await read({ action: 'scroll', to: 'top' })).viewportLine).toBe(1)
    expect((await read({ action: 'scroll', to: 'relative', value: 1 })).viewportLine).toBe(2)
    expect((await read({ action: 'scroll', to: 'line', value: 3 })).viewportLine).toBe(3)
    expect((await read({ action: 'scroll', to: 'bottom' })).viewportLine).toBe(4)
    expect(term.options.smoothScrollDuration).toBe(120)
    expect((await read({ action: 'scroll', to: 'line', value: 99 })).ok).toBe(false)
    active = false
    expect((await read({ action: 'clear' })).ok).toBe(false)
    active = true
    const before = await read({ action: 'read', source: 'tail' })
    expect((await read({ action: 'clear' })).ok).toBe(true)
    expect((await read({ action: 'read', source: 'since', cursor: before.cursor })).ok).toBe(false)
    expect((await read({ action: 'read', source: 'tail' })).text).toBe('7')
    expect(sent).not.toHaveBeenCalled()
  })

  it('在本机确认时停止任务，迟到答案不发送原文，已核对的粘贴也有独立期限', async () => {
    const gate = Promise.withResolvers<boolean>()
    clip.confirm.mockReturnValueOnce(gate.promise)
    const local = read(prepare)
    await vi.waitFor(() => expect(clip.confirm).toHaveBeenCalledOnce())
    cancelTerminalUi('task')
    expect(clip.confirm.mock.calls[0][1].aborted).toBe(true)
    gate.resolve(true)
    expect((await local).ok).toBe(false)
    vi.useFakeTimers()
    try {
      const { pasteId } = await read(prepare)
      expect(pasteId).toBeTruthy()
      vi.advanceTimersByTime(5001)
      expect((await read({ action: 'paste', runId: 'task', pasteId: pasteId! })).ok).toBe(false)
      expect(clip.paste).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('GPU 重试只在可用状态触发，错误边界恢复只调用对应连接的注册项', async () => {
    expect((await read({ action: 'retry', component: 'gpu' })).ok).toBe(false)
    gpu = 'compatibility'
    expect((await read({ action: 'retry', component: 'gpu' })).ok).toBe(true)
    expect(retryGpu).toHaveBeenCalledOnce()
    const old = vi.fn(() => true)
    const current = vi.fn(() => true)
    const remove = registerRendererRetry('tab', 'old', old)
    const release = registerRendererRetry('tab', 'one', current)
    remove()
    expect((await read({ action: 'retry', component: 'renderer' }, 'old')).ok).toBe(false)
    expect((await read({ action: 'retry', component: 'renderer' })).ok).toBe(true)
    release()
    expect((await read({ action: 'retry', component: 'renderer' })).ok).toBe(false)
    expect(old).not.toHaveBeenCalled()
    expect(current).toHaveBeenCalledOnce()
  })

  it('只在本机确认完整选区和网址。选择变化后旧引用不可再次复制或打开', async () => {
    const text = 'https://portal.example/test'
    await write(text)
    selection(text)
    expect((await read({ action: 'select', mode: 'range', range: { start: 0, end: 1 } })).ok).toBe(
      false
    )
    const selected = await read({ action: 'select', mode: 'range', range: { start: 1, end: 1 } })
    const id = selected.selectionId!
    expect(term.selectLines).toHaveBeenCalledWith(0, 0)
    expect(selected.hasLink).toBe(true)
    expect(JSON.stringify(selected)).not.toContain(text)
    expect((await read({ action: 'link', selectionId: id })).url).toBe(text)
    const request = { action: 'copy' as const, label: 'local', runId: 'task', selectionId: id }
    clip.confirm.mockResolvedValueOnce(false)
    expect((await read(request)).errorCode).toBe('CANCELLED')
    expect(clip.write).not.toHaveBeenCalled()
    expect(await read(request)).toEqual({ ok: true })
    expect(clip.write).toHaveBeenCalledExactlyOnceWith(text)
    vi.mocked(term.getSelection).mockReturnValue('file:///local')
    expect((await read({ action: 'link', selectionId: id })).ok).toBe(false)
    expect((await read(request)).ok).toBe(false)
    expect(clip.write).toHaveBeenCalledOnce()
    expect((await read({ action: 'select', mode: 'current' })).hasLink).toBe(false)
  })

  it('只粘贴本机确认过的快照，保持三行提示，禁止重复提交', async () => {
    const original = 'one\r\ntwo\nthree'
    clip.read.mockResolvedValueOnce(original)
    const response = await read(prepare)
    expect(response.pasteId).toBeTruthy()
    expect(JSON.stringify(response)).not.toContain('one')
    expect(clip.confirm).toHaveBeenCalledWith(
      { mode: 'paste', label: 'local', text: original, lines: 3 },
      expect.any(AbortSignal)
    )
    expect(clip.paste).not.toHaveBeenCalled()
    const commit = { action: 'paste' as const, pasteId: response.pasteId!, runId: 'task' }
    expect((await read({ ...commit, runId: 'other' })).ok).toBe(false)
    expect((await read(commit)).ok).toBe(true)
    expect((await read(commit)).ok).toBe(false)
    expect(clip.paste).toHaveBeenCalledExactlyOnceWith(original)
    expect(clip.read).toHaveBeenCalledOnce()
  })

  it('选区来源不读取剪贴板，人工输入、失焦、切换标签和任务停止都阻止迟到粘贴', async () => {
    selection('selected')
    const selectionId = (await read({ action: 'select', mode: 'current' })).selectionId!
    for (const invalid of ['generation', 'focus', 'inactive', 'cancel']) {
      const { pasteId } = await read({ ...prepare, selectionId })
      expect(pasteId).toBeTruthy()
      if (invalid === 'generation') clip.generation.mockReturnValueOnce(2)
      if (invalid === 'focus') clip.focused.mockReturnValueOnce(false)
      if (invalid === 'inactive') active = false
      if (invalid === 'cancel') cancelTerminalUi('task')
      expect((await read({ action: 'paste', runId: 'task', pasteId: pasteId! })).ok).toBe(false)
      active = true
      cancelTerminalUi('task')
    }
    expect(clip.read).not.toHaveBeenCalled()
    expect(clip.paste).not.toHaveBeenCalled()
  })

  it('超大、含控制序列、敏感提示和空内容不进入确认或提交环节', async () => {
    clip.read.mockResolvedValueOnce('中'.repeat(350000))
    expect((await read(prepare)).errorCode).toBe('TOO_LARGE')
    clip.read.mockResolvedValueOnce('hello\x1b[A')
    expect((await read(prepare)).errorCode).toBe('INVALID_ARGUMENT')
    clip.read.mockResolvedValueOnce('')
    expect((await read(prepare)).errorCode).toBe('EMPTY')
    await write('Password: ')
    expect((await read(prepare)).errorCode).toBe('TERMINAL_BUSY')
    expect(clip.read).toHaveBeenCalledTimes(3)
    expect(clip.confirm).not.toHaveBeenCalled()
    expect(clip.paste).not.toHaveBeenCalled()
  })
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

  it('备用屏幕支持只读当前屏幕快照，搜索/滚动等仍受限，回到普通模式后可继续', async () => {
    await write('original\x1b[?1049h\x1b[HHTOP-CPU-12%')
    expect((await read({ action: 'status' })).buffer).toBe('alternate')
    expect(await read({ action: 'read', source: 'screen' })).toMatchObject({
      ok: true,
      buffer: 'alternate',
      source: 'screen',
      text: 'HTOP-CPU-12%'
    })
    expect((await read({ action: 'search', query: 'HTOP' })).errorCode).toBe('TERMINAL_BUSY')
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
