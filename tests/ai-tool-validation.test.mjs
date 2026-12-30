import assert from 'node:assert/strict'
import test from 'node:test'
import { loadWeb } from './load-web.mjs'

const { ToolRegistry, integer, str } = loadWeb('src/main/ai/tools/registry.ts')
const { terminalTool } = loadWeb('src/main/ai/tools/terminal.ts')
const { sftpTool } = loadWeb('src/main/ai/tools/sftp.ts')

function createRegistry() {
  return new ToolRegistry({
    terminal: terminalTool({
      service: {
        describeSession: () => undefined,
        disconnect: () => {},
        waitForShell: async () => false,
        canRunVisibleCommand: () => false,
        hasForegroundCommand: () => false,
        runVisibleCommand: () => undefined,
        waitVisibleCommand: () => undefined,
        interruptVisibleCommand: () => undefined,
        sendTerminalKey: () => false,
        sendTerminalText: () => false
      },
      getConnection: () => undefined,
      login: async () => ({ success: false, cancelled: true })
    }),
    sftp: sftpTool({
      service: {
        describeSession: () => undefined,
        sftpHome: async () => '/root',
        sftpList: async () => ({ success: false }),
        sftpMkdir: async () => ({ success: false }),
        sftpDelete: async () => ({ success: false }),
        sftpUpload: async () => ({ success: false })
      },
      openFiles: () => {}
    })
  })
}

test('ToolRegistry.invalidArguments 点名指出缺失、不支持和越界字段且不泄露参数值', () => {
  const registry = createRegistry()

  const uploadArgs = {
    action: 'upload',
    attachmentId: 'att-1',
    path: '/secret-dir/private-value'
  }
  assert.equal(registry.lookup('sftp', uploadArgs), undefined)
  const uploadErr = registry.invalidArguments('sftp', uploadArgs, 'full')
  assert.equal(uploadErr.errorCode, 'INVALID_ARGUMENT')
  assert.match(uploadErr.summary, /sftp\.upload/)
  assert.match(uploadErr.summary, /不支持字段：path/)
  assert.doesNotMatch(uploadErr.summary, /secret-dir/)
  assert.deepEqual(uploadErr.data.unexpectedFields, ['path'])

  const runArgs = {
    action: 'run',
    timeoutMs: 300_000,
    source: 'tail'
  }
  const runErr = registry.invalidArguments('terminal', runArgs, 'full')
  assert.equal(runErr.errorCode, 'INVALID_ARGUMENT')
  assert.deepEqual(runErr.data.missingFields, ['command'])
  assert.deepEqual(runErr.data.unexpectedFields, ['source'])
  assert.deepEqual(runErr.data.invalidFields, ['timeoutMs'])
  assert.match(runErr.summary, /缺少必填字段：command/)
  assert.match(runErr.summary, /不支持字段：source/)
  assert.match(runErr.summary, /字段值不符合约束：timeoutMs/)
})

test('ToolRegistry.invalidArguments 按只读模式过滤可用 action 列表', () => {
  const registry = new ToolRegistry({
    demo: {
      description: 'demo',
      actions: {
        inspect: {
          title: 'inspect',
          access: 'read',
          fields: { limit: integer(1, 10) },
          run: () => ({ status: 'ok', summary: 'ok' })
        },
        mutate: {
          title: 'mutate',
          access: 'write',
          fields: { name: str(32) },
          required: ['name'],
          run: () => ({ status: 'ok', summary: 'ok' })
        }
      }
    }
  })

  const res = registry.invalidArguments('demo', { action: 'unknown' }, 'readonly', [])
  assert.equal(res.errorCode, 'INVALID_ARGUMENT')
  assert.deepEqual(res.data.available, ['inspect'])
})

test('terminal.run 区分凭据路径拦截与多行参数错误', async () => {
  const registry = createRegistry()
  const runAction = registry.groups.terminal.actions.run
  const dummyCtx = {
    mode: 'full',
    confirmCommands: [],
    readOnlyCommands: [],
    signal: new AbortController().signal,
    runId: 'r1',
    operationId: 'op1',
    prompt: 'deploy',
    checkpoint: async () => {},
    ask: async () => [],
    progress: () => {},
    trackTerminal: () => {},
    controlsTerminal: () => false,
    useTerminal: () => undefined,
    setTerminalInput: () => {},
    ui: async () => []
  }

  const credRes = await runAction.run(dummyCtx, { action: 'run', command: 'cat .env' })
  assert.equal(credRes.status, 'failed')
  assert.equal(credRes.errorCode, 'CREDENTIAL_BLOCKED')

  const newlineRes = await runAction.run(dummyCtx, {
    action: 'run',
    command: 'echo a\necho b'
  })
  assert.equal(newlineRes.status, 'failed')
  assert.equal(newlineRes.errorCode, 'INVALID_ARGUMENT')
})
