import assert from 'node:assert/strict'
import test from 'node:test'
import { loadWeb } from './load-web.mjs'

const terminal = 'src/renderer/src/components/Terminal/'
const { TerminalOwnership, getTerminalControl, isTerminalAnswerText } = loadWeb(
  terminal + 'terminal-ownership.ts'
)
const { pasteTerminalText } = loadWeb(terminal + 'terminal-paste.ts')
const control = { tabId: 'tab', sessionId: 'session' }
const run = { id: 'run', phase: 'working', terminalControls: [control] }
const input = { sessionId: 'session', stage: 'waiting', inputId: 'prompt-1' }
const waiting = { ...run, terminalInput: input }

test('只锁定任务明确控制的标签和会话，重连和其它标签不继承占用', () => {
  const gate = new TerminalOwnership()
  gate.update({ ...run, tabId: 'tab', terminalControls: [] }, 'tab', 'session')
  assert.deepEqual(gate.accept('a', true), { source: 'input' })
  const two = { ...run, terminalControls: [control, { tabId: 'other', sessionId: 'second' }] }
  assert.equal(getTerminalControl(two, 'tab', 'session'), control)
  for (const [tab, session] of [
    ['tab', 'reconnected'],
    ['other', 'session'],
    ['tab', 'second']
  ]) {
    gate.update(two, tab, session)
    assert.equal(gate.controlled, false)
  }
  gate.update(two, 'other', 'second')
  assert.equal(gate.blocked, true)
  gate.update(undefined, 'other', 'second')
  assert.deepEqual(gate.accept('\x03', true), { source: 'input' })
})

test('命令间隙、暂停和停止期间仍禁止键盘、IME、粘贴和鼠标报告，不吞 xterm 应答', () => {
  const gate = new TerminalOwnership()
  for (const phase of ['working', 'thinking', 'waiting', 'paused', 'stopping']) {
    gate.update({ ...run, phase }, 'tab', 'session')
    assert.equal(gate.blocked, true)
    for (const data of ['x', '\r', '\x03', '\x1b[A', '\x1b[200~粘贴\x1b[201~']) {
      assert.equal(gate.accept(data, true), undefined)
    }
    assert.equal(gate.accept('输入法', false), undefined)
    assert.equal(gate.accept('\x1b[<0;8;6M', false), undefined)
    for (const reply of ['\x1b[1;2R', '\x1b[?1;2c', '\x1b[I', '\x1b[0n']) {
      assert.deepEqual(gate.accept(reply, false), { source: 'reply' })
      assert.equal(gate.accept(reply, true), undefined)
    }
  }
})

test('人工输入必须属于当前会话的有效等待阶段', () => {
  const gate = new TerminalOwnership()
  for (const state of [
    { ...waiting, phase: 'paused' },
    { ...waiting, phase: 'stopping' },
    { ...run, terminalInput: { ...input, sessionId: 'other' } },
    { ...run, terminalInput: { ...input, stage: 'submitted' } },
    { ...run, terminalInput: { ...input, inputId: undefined } },
    { ...run, terminalInput: { ...input, inputId: '' } }
  ]) {
    gate.update(state, 'tab', 'session')
    assert.equal(gate.accept('y', true), undefined)
    assert.equal(gate.accept('\r', true), undefined)
  }
})

test('等待时只接收单行回答，禁止粘贴伪造退格、提交、应答或括号标记', () => {
  const gate = new TerminalOwnership()
  gate.update(waiting, 'tab', 'session')
  const allowed = { source: 'input', inputId: input.inputId }
  assert.equal(isTerminalAnswerText('输入文字'), true)
  assert.deepEqual(gate.accept('输入文字', false), allowed)
  assert.deepEqual(gate.accept('\x1b[1;2R', false), { source: 'reply' })
  for (const data of ['\b', '\x7f', '\x1b[200~输入文字\x1b[201~']) {
    assert.equal(isTerminalAnswerText(data), false)
    assert.deepEqual(gate.accept(data, true), allowed)
  }
  for (const data of [
    '\x03',
    '\x04',
    '\x1a',
    '\x1c',
    '\x1b[1;2R',
    '\x1b[<0;8;6M',
    '\x1b[A',
    'y\n',
    'a\rb',
    'a\r\nb',
    'a\u2028b',
    'a\u2029b',
    '\x1b[200~a\nb\x1b[201~'
  ]) {
    assert.equal(isTerminalAnswerText(data), false)
    assert.equal(gate.accept(data, true), undefined)
  }
})

test('回车同步关闭本轮输入，旧广播和额外字符不得越过提交边界', () => {
  for (const enter of ['\r', '\n', '\r\n']) {
    const gate = new TerminalOwnership()
    gate.update(waiting, 'tab', 'session')
    assert.equal(isTerminalAnswerText(enter), false)
    assert.deepEqual(gate.accept(enter, true), { source: 'input', inputId: input.inputId })
    assert.equal(gate.blocked, true)
    gate.update({ ...waiting, activity: '继续等待' }, 'tab', 'session')
    assert.equal(gate.accept(enter, true), undefined)
    assert.equal(gate.accept('x', true), undefined)
    assert.equal(gate.accept('\x1b[200~旧回答\x1b[201~', true), undefined)
    assert.deepEqual(gate.accept('\x1b[0n', false), { source: 'reply' })
    gate.update({ ...run, terminalInput: { ...input, inputId: 'prompt-2' } }, 'tab', 'session')
    assert.deepEqual(gate.accept('y', true), { source: 'input', inputId: 'prompt-2' })
  }
})

test('读取剪贴板或确认期间，即便占用已解除，旧粘贴也会失效', async () => {
  const gate = new TerminalOwnership()
  let generation = 0
  const sync = (state) => {
    if (gate.update(state, 'tab', 'session')) generation++
  }
  const paste = (read, confirm) => {
    const start = generation
    return pasteTerminalText({
      read,
      confirm,
      isCurrent: () => !gate.blocked && start === generation,
      paste: () => assert.fail('旧粘贴不应进入 xterm')
    })
  }
  const pending = paste(async () => '旧剪贴板')
  sync(run)
  sync(undefined)
  assert.equal(await pending, 'stale')
  const confirmed = paste(
    async () => 'a\nb\nc',
    async () => {
      sync(run)
      sync(undefined)
      return true
    }
  )
  assert.equal(await confirmed, 'stale')
  sync(waiting)
  const previous = generation
  sync({ ...waiting, activity: '模型流式更新' })
  assert.equal(generation, previous)
  const answer = paste(async () => '上一轮回答')
  sync({ ...waiting, phase: 'paused' })
  sync({ ...waiting, terminalInput: { ...input, inputId: 'prompt-2' } })
  assert.equal(await answer, 'stale')
})
