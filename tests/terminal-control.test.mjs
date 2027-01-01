import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { loadWeb } from './load-web.mjs'

const { SSHService } = loadWeb('src/main/services/ssh.service.ts')
const { TerminalInputFlow } = loadWeb('src/main/services/terminal-input-flow.ts')
const { AiRunService } = loadWeb('src/main/ai/run-service.ts')
const { terminalTool } = loadWeb('src/main/ai/tools/terminal.ts')
const { ToolRegistry } = loadWeb('src/main/ai/tools/registry.ts')

// 只替换模型、视图和 SSH 通道。真实的工具、输入队列、命令观察器和取消逻辑均参与测试。
function setup(t, config = {}) {
  const ssh = new SSHService(join(tmpdir(), randomUUID(), 'known_hosts'))
  const tabs = []
  const records = []
  const screen = { ok: true, active: true, buffer: 'normal', atShellPrompt: true, text: 'ok' }
  function connect(id, sessionId) {
    const writes = []
    const shell = Object.assign(new EventEmitter(), {
      writable: true,
      close() {
        this.writable = false
      },
      write(data) {
        writes.push(data)
        return !this.backpressure
      }
    })
    const session = {
      id: sessionId,
      connected: true,
      shell,
      client: { end: () => shell.emit('end') },
      input: new TerminalInputFlow(shell, (message) => records.push(message)),
      target: { host: 'test.invalid', username: 'tester', port: 22, connectionId: id }
    }
    const tab = {
      id,
      sessionId,
      title: id,
      connectionId: id,
      status: 'connected',
      active: id === 'A'
    }
    const previous = tabs.find((item) => item.id === id)
    if (previous) Object.assign(previous, tab)
    else tabs.push(tab)
    ssh.sessions.set(sessionId, session)
    return {
      shell,
      writes,
      send: (text, inputId, source = 'input') => ssh.sendData(sessionId, text, source, inputId),
      output: (text) => session.activeCommand.observe(text),
      info: () => ssh.describeSession(sessionId)
    }
  }
  const a = connect('A', 'session-a')
  const b = connect('B', 'session-b')
  const capture = (value) => records.push(JSON.stringify(value))
  let callId = 0
  let model
  const runs = new AiRunService({
    config: () => ({
      enabled: true,
      mode: 'full',
      confirmCommands: [],
      readOnlyCommands: ['pwd'],
      ...config
    }),
    terminals: ssh,
    tools: new ToolRegistry({ terminal: terminalTool({ service: ssh }) }),
    publish: capture,
    saveConversation: capture,
    audit: capture,
    ui: async (request) => {
      if (request.type === 'tabs') return tabs
      if (request.type === 'activate') {
        for (const tab of tabs) tab.active = tab.id === request.tabId
        return true
      }
      return { ...screen, active: tabs.find((tab) => tab.id === request.tabId)?.active }
    },
    invoke: (options) => {
      model = { ...Promise.withResolvers(), options }
      return model.promise
    }
  })
  const state = () => structuredClone(runs.state().run)
  function start(input = {}) {
    runs.start({ text: '检查终端', ...input })
    const { options, resolve, reject } = model
    const { id } = state()
    const tool = options.tools.find((item) => item.name === 'terminal')
    return {
      id,
      options,
      call: async (args) =>
        JSON.parse(await tool.execute(args, options.signal, `call-${++callId}`)),
      control: (action, target) => runs.control(id, action, target),
      finish: async (error) => {
        if (error) reject(error)
        else resolve({ text: '结束' })
        await nextTurn()
      }
    }
  }
  t.after(() => {
    runs.reset()
    ssh.disconnectAll()
  })
  return { a, b, ssh, state, screen, start, runs, records, connect, tabs }
}

const pwd = { action: 'run', command: 'pwd' }
const prompt = '\r\n/home/tester\r\ntester@test:~$ '

test('仅读屏不锁定；只读命令第一次写入后独占，跨分析和暂停保留，正常结束释放', async (t) => {
  const { a, b, state, start, ssh } = setup(t, { mode: 'readonly' })
  const run = start({ tabId: 'A', tabSessionId: 'session-a' })
  assert.equal((await run.call({ action: 'read' })).status, 'ok')
  assert.equal(state().terminalControls, undefined)
  const result = run.call(pwd)
  await nextTurn()
  const [target] = state().terminalControls
  assert.equal(target.tabId, 'A')
  assert.equal(target.sessionId, 'session-a')
  assert.ok(target.commandRef)
  assert.equal(ssh.sendTerminalKey('session-a', 'not-owner', 'Enter'), false)
  assert.equal(ssh.sendTerminalText('session-a', 'not-owner', 'abc'), false)
  for (const input of ['x', '误输入', '\x03', '\r', '\x1b[<0;18;20M', '\x1b[200~oops\x1b[201~'])
    a.send(input)
  a.send('伪造回复', undefined, 'reply')
  a.send('\x1b[1;2R')
  a.send('\x1b[1;2R', undefined, 'reply')
  b.send('其他终端\r')
  assert.deepEqual(a.writes, ['pwd\r', '\x1b[1;2R'])
  assert.deepEqual(b.writes, ['其他终端\r'])
  assert.equal(a.info().inputRevision, 0)
  a.output(prompt)
  assert.equal((await result).data.state, 'completed')
  await run.options.beforeTurn()
  assert.equal(state().phase, 'thinking')
  assert.equal(state().terminalControls[0].commandRef, undefined)
  a.send('思考时的按键')
  run.control('pause')
  a.send('暂停时的按键')
  assert.equal(state().phase, 'paused')
  run.control('resume')
  await run.finish()
  a.send('正常输入')
  assert.deepEqual(a.writes, ['pwd\r', '\x1b[1;2R', '正常输入'])
  assert.equal(state(), undefined)
})

test('人工提示按代次放行单行应答，暂停和回车立即撤销，输入和延迟回显不进入模型、广播或审计', async (t) => {
  const { a, start, state, records, screen } = setup(t)
  const run = start()
  const result = run.call(pwd)
  await nextTurn()
  a.output('pwd\r\nPassword: ')
  const first = state().terminalInput.inputId
  assert.ok(first)
  a.send('漏标识')
  run.control('pause')
  a.send('暂停期间', first)
  run.control('resume')
  const second = state().terminalInput.inputId
  assert.ok(second && second !== first)
  a.send('过期输入', first)
  for (const data of ['yes\r', '\x03', 'a\nb', '\x1b[A', 'x\u2028y', '\x1b[200~a\rb\x1b[201~'])
    a.send(data, second)
  const answer = '本地应答-42'
  a.send(`\x1b[200~${answer}\x1b[201~`, second)
  a.output(answer)
  a.send('\r', second)
  assert.equal(state().terminalInput.stage, 'submitted')
  a.send('\r', second)
  a.send('回车之后', second)
  a.output(`${answer}\r\nVerification code: `)
  const third = state().terminalInput.inputId
  assert.ok(third && third !== second)
  a.send('上一轮', second)
  a.send('428159', third)
  a.send('\r\n', third)
  a.output('428159' + prompt)
  const response = await result
  assert.equal(response.data.state, 'completed')
  assert.match(response.data.output, /home\/tester/)
  screen.text = `请输入口令：${answer}\nVerification code: 428159\n校验成功\nContinue? [Y/n] echoed-answer`
  const screenRead = await run.call({ action: 'read', source: 'screen' })
  assert.match(screenRead.data.text, /校验成功/)
  assert.doesNotMatch(screenRead.data.text, /本地应答-42|428159|echoed-answer/)
  await run.finish()
  a.send('已过期', third)
  assert.deepEqual(a.writes, ['pwd\r', `\x1b[200~${answer}\x1b[201~`, '\r', '428159', '\r'])
  assert.doesNotMatch(JSON.stringify([response, records]), /本地应答-42|428159/)
})

test('已有人工提示只等待，不追加命令；普通接管立即恢复手工输入，不强行中断', async (t) => {
  const { a, state, start, screen } = setup(t)
  screen.inputRequired = true
  const run = start()
  const result = run.call(pwd)
  await nextTurn()
  assert.ok(state().terminalInput.inputId)
  const [target] = state().terminalControls
  assert.throws(
    () => run.control('takeOver', { ...target, sessionId: 'new-session' }),
    /控制权已变化/
  )
  run.control('takeOver', target)
  assert.equal(run.options.signal.aborted, true)
  assert.equal(state().terminalControls, undefined)
  a.send('人工继续')
  assert.equal((await result).status, 'cancelled')
  await assert.rejects(run.call(pwd))
  await run.finish()
  assert.deepEqual(a.writes, ['人工继续'])
})

test('独立中断保持控制权，过期菜单只接管而不向新命令发送 Ctrl+C', async (t) => {
  const { a, state, start } = setup(t)
  const run = start()
  const result = run.call(pwd)
  await nextTurn()
  const [target] = state().terminalControls
  run.control('interrupt', target)
  assert.throws(() => run.control('interrupt', target), /命令已变化/)
  a.send('不应发出')
  a.output('^C' + prompt)
  assert.equal((await result).data.state, 'interrupted')
  const next = run.call(pwd)
  await nextTurn()
  assert.notEqual(state().terminalControls[0].commandRef, target.commandRef)
  assert.throws(() => run.control('interruptAndTakeOver', target), /已接管终端/)
  a.send('恢复')
  await next
  await run.finish()
  assert.deepEqual(a.writes, ['pwd\r', '\x03', 'pwd\r', '恢复'])
})

test('中断并接管只发一次 Ctrl+C，取消和旧回调不会释放新任务', async (t) => {
  const { a, runs, start, state, ssh } = setup(t)
  const old = start()
  const oldResult = old.call(pwd)
  await nextTurn()
  const [target] = state().terminalControls
  old.control('interruptAndTakeOver', target)
  old.control('interruptAndTakeOver', target)
  a.send('manual\r')
  runs.reset()
  const current = start()
  const result = current.call(pwd)
  await nextTurn()
  await oldResult
  await old.finish()
  old.control('takeOver', target)
  ssh.releaseTerminal('session-a', old.id, true)
  a.send('旧任务不能恢复输入')
  assert.ok(state().terminalControls[0].commandRef)
  current.control('cancel')
  a.send('可以输入')
  await result
  await current.finish()
  assert.deepEqual(a.writes, ['pwd\r', '\x03', 'manual\r', 'pwd\r', '可以输入'])
})

test('发送按键和文本都能首次取得控制权；断线仅释放该会话不中断整轮 AI 任务，重连不继承', async (t) => {
  const { a, b, connect, ssh, start, state, screen } = setup(t)
  const run = start()
  screen.buffer = 'alternate'
  assert.equal((await run.call({ action: 'send', key: 'q' })).status, 'ok')
  a.send('不能输入')
  screen.buffer = 'normal'
  assert.equal((await run.call({ action: 'send', tabId: 'B', text: 'pwd' })).status, 'ok')
  b.send('不能追加')
  assert.equal(state().terminalControls.length, 2)

  // 模拟在 A 上执行 reboot 后连接断开：仅释放 A，AI 任务继续存活且 B 仍受控
  const rebooting = run.call({ action: 'run', tabId: 'A', command: 'reboot' })
  await nextTurn()
  ssh.disconnect('session-a')
  const rebootResult = await rebooting
  assert.equal(rebootResult.status, 'failed')
  assert.equal(rebootResult.errorCode, 'CONNECTION_CLOSED')
  assert.equal(run.options.signal.aborted, false)
  assert.deepEqual(
    state().terminalControls.map((item) => item.sessionId),
    ['session-b']
  )

  // A 重连后绝不继承旧锁，可自由手工输入；AI 仍可正常在 B 上收尾并结束任务
  const fresh = connect('A', 'reconnected')
  fresh.send('手工输入')
  assert.equal(ssh.sendTerminalKey('reconnected', run.id, 'q'), false)
  assert.equal((await run.call({ action: 'send', tabId: 'B', key: 'Enter' })).status, 'ok')
  await run.finish()
  assert.equal(state(), undefined)
  assert.deepEqual(a.writes, ['q', 'reboot\r'])
  assert.deepEqual(b.writes, ['pwd', '\r'])
  assert.deepEqual(fresh.writes, ['手工输入'])
})

test('首次操作前的未提交输入和审批期间的输入变化都会阻止写入', async (t) => {
  const { a, start, state, runs } = setup(t, { confirmCommands: ['mkdir'] })
  const run = start()
  a.send('half')
  assert.equal((await run.call(pwd)).status, 'denied')
  a.send('\r')
  const pending = run.call({ action: 'run', command: 'mkdir example' })
  await nextTurn()
  assert.equal(state().terminalControls, undefined)
  a.send('another\r')
  runs.decide({ runId: run.id, approvalId: state().approval.id, accept: true })
  assert.equal((await pending).status, 'denied')
  assert.equal(state().terminalControls, undefined)
  assert.deepEqual(a.writes, ['half', '\r', 'another\r'])
  await run.finish()
})

test('全屏程序和长命令返回后仍然锁定，重置与模型异常释放控制权', async (t) => {
  const { a, start, state, runs } = setup(t)
  const first = start()
  const full = first.call({ action: 'run', command: 'top' })
  await nextTurn()
  a.output('\x1b[?1049hfull-screen')
  assert.equal((await full).data.state, 'interactive')
  a.send('不应发送')
  first.control('interrupt', state().terminalControls[0])
  assert.equal(state().terminalControls[0].commandRef, undefined)
  runs.reset()
  a.send('manual\r')
  await first.finish()
  const second = start()
  const result = await second.call({ ...pwd, timeoutMs: 1000 })
  assert.equal(result.data.state, 'running')
  assert.ok(state().terminalControls[0].commandRef)
  a.send('不应发送')
  assert.equal(state().terminalControls.length, 1)
  const report = t.mock.method(console, 'error', () => {})
  await second.finish(new Error('模拟模型故障'))
  assert.equal(report.mock.callCount(), 1)
  a.send('已释放')
  assert.deepEqual(a.writes, ['top\r', '\x03', 'manual\r', 'pwd\r', '已释放'])
})

test('通道背压拒绝首次命令或按键时不保留空锁，也不在恢复后补发', async (t) => {
  const { a, state, start } = setup(t)
  const run = start()
  a.shell.backpressure = true
  a.send('manual\r')
  for (const args of [pwd, { action: 'send', key: 'q' }]) {
    assert.notEqual((await run.call(args)).status, 'ok')
    assert.equal(state().terminalControls, undefined)
  }
  a.shell.backpressure = false
  a.shell.emit('drain')
  a.send('恢复')
  assert.deepEqual(a.writes, ['manual\r', '恢复'])
  await run.finish()
})

test('用户切换标签后，下一条未指定目标的命令仍在原终端执行，不抢回前台', async (t) => {
  const { a, b, start, state, tabs } = setup(t, { mode: 'readonly' })
  const run = start()
  const first = run.call(pwd)
  await nextTurn()
  a.output(prompt)
  await first
  await run.options.beforeTurn()
  tabs[0].active = false
  tabs[1].active = true
  b.send('在另一个标签输入')
  const next = run.call(pwd)
  await nextTurn()
  assert.deepEqual(a.writes, ['pwd\r', 'pwd\r'])
  assert.equal(tabs[1].active, true)
  assert.equal(state().terminalControls.length, 1)
  run.control('takeOver', state().terminalControls[0])
  await next
  await run.finish()
  assert.deepEqual(b.writes, ['在另一个标签输入'])
})

test('模型先于未决的人工提示异常结束时，旧观察器也必须释放且不能再吞键', async (t) => {
  const { a, start, state } = setup(t)
  const run = start()
  const pending = run.call(pwd)
  await nextTurn()
  a.output('Verification code: ')
  assert.ok(state().terminalInput.inputId)
  const report = t.mock.method(console, 'error', () => {})
  await run.finish(new Error('模拟工具调用被模型提前放弃'))
  assert.equal(report.mock.callCount(), 1)
  assert.equal(state(), undefined)
  a.send('manual')
  assert.deepEqual(a.writes, ['pwd\r', 'manual'])
  assert.equal((await pending).status, 'cancelled')
})

test('terminal.wait 支持持续等待长命令完成、识别无输出停滞并在提前完成时直接返回', async (t) => {
  const { a, start, screen } = setup(t)
  const run = start()
  screen.atShellPrompt = true
  const slow = await run.call({ action: 'run', command: 'docker pull nginx', timeoutMs: 1000 })
  assert.equal(slow.data.state, 'running')

  // 仍在运行且等待期间无新输出，返回 noNewOutput=true
  screen.atShellPrompt = false
  const stalled = await run.call({ action: 'wait', timeoutMs: 1000 })
  assert.equal(stalled.status, 'ok')
  assert.equal(stalled.data.state, 'running')
  assert.equal(stalled.data.noNewOutput, true)

  // 继续等待并输出进度后回到提示符，立即提前返回 completed
  const waiting = run.call({ action: 'wait', timeoutMs: 5000 })
  await nextTurn()
  a.output('Status: Downloaded newer image for nginx:latest\r\ntester@test:~$ ')
  const done = await waiting
  assert.equal(done.status, 'ok')
  assert.equal(done.data.state, 'completed')
  assert.equal(done.data.atShellPrompt, true)
  assert.match(done.data.output, /Downloaded newer image/)

  // 已回到提示符时再次 wait 直接读尾返回 completed，无需等待超时
  screen.atShellPrompt = true
  screen.text = 'Status: Downloaded newer image for nginx:latest'
  const immediate = await run.call({ action: 'wait', timeoutMs: 5000 })
  assert.equal(immediate.status, 'ok')
  assert.equal(immediate.data.state, 'completed')
  assert.equal(immediate.data.atShellPrompt, true)
  await run.finish()
})

test('terminal.interrupt 发送 Ctrl+C 并等待回到提示符；只读模式仅可中断自己启动的前台命令', async (t) => {
  const { a, start, screen } = setup(t)
  const run = start()
  const slow = await run.call({ action: 'run', command: 'docker pull slow-img', timeoutMs: 1000 })
  assert.equal(slow.data.state, 'running')

  screen.atShellPrompt = false
  const interrupting = run.call({ action: 'interrupt', timeoutMs: 5000 })
  await nextTurn()
  a.output('^C\r\ntester@test:~$ ')
  const res = await interrupting
  assert.equal(res.status, 'ok')
  assert.equal(res.data.state, 'interrupted')
  assert.equal(res.data.atShellPrompt, true)
  assert.deepEqual(a.writes, ['docker pull slow-img\r', '\x03'])
  await run.finish()

  // 只读模式：未占用终端时拒绝中断，启动慢查询后允许中断自己的命令
  const ro = setup(t, { mode: 'readonly', readOnlyCommands: ['pwd'] })
  const roRun = ro.start()
  const deniedInterrupt = await roRun.call({ action: 'interrupt', timeoutMs: 1000 })
  assert.equal(deniedInterrupt.status, 'denied')
  const roSlow = await roRun.call({ action: 'run', command: 'pwd', timeoutMs: 1000 })
  assert.equal(roSlow.data.state, 'running')
  const roInterrupting = roRun.call({ action: 'interrupt', timeoutMs: 5000 })
  await nextTurn()
  ro.a.output('^C\r\ntester@test:~$ ')
  const roDone = await roInterrupting
  assert.equal(roDone.status, 'ok')
  assert.equal(roDone.data.state, 'interrupted')
  await roRun.finish()
})

test('terminal.run 多行命令给出明确单行提示，刚完成时的短暂提示符延迟自动复查', async (t) => {
  const { a, start, screen } = setup(t, { confirmCommands: ['rm'] })
  const run = start()
  const multi = await run.call({ action: 'run', command: 'echo 1\necho 2' })
  assert.equal(multi.status, 'failed')
  assert.match(multi.summary, /单行命令/)

  // 先建立独占控制权
  const first = run.call(pwd)
  await nextTurn()
  a.output(prompt)
  assert.equal((await first).data.state, 'completed')

  // 模拟 xterm 尚未刷完最后一帧，50ms 后恢复 atShellPrompt
  screen.atShellPrompt = false
  setTimeout(() => {
    screen.atShellPrompt = true
  }, 40)
  const second = run.call(pwd)
  await new Promise((r) => setTimeout(r, 200))
  a.output(prompt)
  const secondRes = await second
  assert.equal(secondRes.status, 'ok')
  assert.equal(secondRes.data.state, 'completed')
  await run.finish()
})

test('terminal.select 多标签时弹出单选并绑定目标，openTabs 自动告知模型已打开标签', async (t) => {
  const { b, start, state, runs, tabs } = setup(t)
  const run = start({
    openTabs: [
      { id: 'A', title: '生产 Nginx', status: 'connected', active: true },
      { id: 'B', title: '测试 DB', status: 'connected', active: false }
    ]
  })
  // systemPrompt 应包含已打开标签概览与自动匹配/select 规则
  assert.match(run.options.systemPrompt, /生产 Nginx/)
  assert.match(run.options.systemPrompt, /测试 DB/)
  assert.match(run.options.systemPrompt, /terminal\.select/)

  // 模型不确定目标时调用 terminal.select，在输入框上方弹出单选确认
  const selecting = run.call({ action: 'select', reason: '请选择要操作的服务器' })
  await nextTurn()
  const approval = state().approval
  assert.equal(approval.kind, 'select')
  assert.equal(approval.items.length, 2)
  assert.equal(approval.items[0].id, 'A')
  assert.equal(approval.items[1].id, 'B')
  runs.decide({ runId: run.id, approvalId: approval.id, accept: true, selected: ['B'] })
  const picked = await selecting
  assert.equal(picked.status, 'ok')
  assert.equal(picked.data.tabId, 'B')

  // 选定后后续省略 tabId 的命令应自动命中 B
  const cmd = run.call(pwd)
  await nextTurn()
  b.output(prompt)
  assert.equal((await cmd).data.tabId, 'B')
  assert.deepEqual(b.writes, ['pwd\r'])
  await run.finish()

  // 仅剩 1 个已连接终端时调用 terminal.select 不弹窗，直接返回该终端
  tabs[1].status = 'disconnected'
  const single = start()
  const auto = await single.call({ action: 'select' })
  assert.equal(auto.status, 'ok')
  assert.equal(auto.data.tabId, 'A')
  assert.equal(state().approval, undefined)
  await single.finish()
})
