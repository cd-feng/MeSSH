import assert from 'node:assert/strict'
import test from 'node:test'
import { runPi } from '../out/main/pi-adapter.js'

const baseConfig = {
  baseUrl: 'http://127.0.0.1:31235',
  protocol: 'openai-completions',
  model: 'tool-retry-test',
  apiKey: 'sk-secret-key-999999',
  streamRetries: 2
}

function sse(events) {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}

function toolCallChunk(id, name, argsString) {
  return sse([
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id, type: 'function', function: { name, arguments: argsString } }
            ]
          },
          finish_reason: null
        }
      ]
    },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
  ])
}

function textChunk(text) {
  return sse([{ choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] }])
}

const terminalSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['run', 'read'] },
    command: { type: 'string', minLength: 1, maxLength: 4096 },
    tabId: { type: 'string', minLength: 1, maxLength: 128 },
    timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 }
  },
  required: ['action'],
  additionalProperties: false
}

test('跨轮复用相同 toolCall.id、可选字段传 null/空串、数字传字符串均正常执行不中断', async (t) => {
  const received = []
  let step = 0
  t.mock.method(globalThis, 'fetch', async () => {
    step++
    if (step === 1) {
      // 第 1 轮：传 tabId: null、timeoutMs: "30000"（字符串数字），id 为 call_0
      return toolCallChunk(
        'call_0',
        'terminal',
        JSON.stringify({ action: 'run', command: 'pwd', tabId: null, timeoutMs: '30000' })
      )
    }
    if (step === 2) {
      // 第 2 轮：网关复用相同的 id call_0，并传 tabId: ""
      return toolCallChunk('call_0', 'terminal', JSON.stringify({ action: 'read', tabId: '' }))
    }
    return textChunk('全部检查完成')
  })

  const result = await runPi({
    config: baseConfig,
    systemPrompt: 'Test',
    prompt: '执行检查',
    tools: [
      {
        name: 'terminal',
        description: '终端工具',
        parameters: terminalSchema,
        execute: async (args, _signal, callId) => {
          received.push({ args, callId })
          return JSON.stringify({ status: 'ok', output: 'ok' })
        }
      }
    ]
  })

  assert.equal(result.text, '全部检查完成')
  assert.equal(received.length, 2)
  assert.deepEqual(received[0].args, { action: 'run', command: 'pwd', timeoutMs: 30000 })
  assert.deepEqual(received[1].args, { action: 'read' })
  assert.notEqual(received[0].callId, received[1].callId)
})

test('模型偶发未知工具名或参数校验失败时返错让模型自动重试修正，不直接中止', async (t) => {
  const payloads = []
  let step = 0
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    payloads.push(JSON.parse(Buffer.from(init.body).toString('utf8')))
    step++
    if (step === 1) {
      // 第 1 轮：幻觉工具名 terminal.run
      return toolCallChunk('c1', 'terminal.run', JSON.stringify({ command: 'ls' }))
    }
    if (step === 2) {
      // 第 2 轮：传了非法额外字段 cmd
      return toolCallChunk('c2', 'terminal', JSON.stringify({ action: 'run', cmd: 'ls' }))
    }
    if (step === 3) {
      // 第 3 轮：根据前两次错误反馈修正成功
      return toolCallChunk('c3', 'terminal', JSON.stringify({ action: 'run', command: 'ls' }))
    }
    return textChunk('修正后执行成功')
  })

  const executed = []
  const result = await runPi({
    config: { ...baseConfig, streamRetries: 2 },
    systemPrompt: 'Test',
    prompt: '列出目录',
    tools: [
      {
        name: 'terminal',
        description: '终端工具',
        parameters: terminalSchema,
        execute: async (args) => {
          executed.push(args)
          return JSON.stringify({ status: 'ok', output: 'file.txt' })
        }
      }
    ]
  })

  assert.equal(result.text, '修正后执行成功')
  assert.equal(executed.length, 1)
  assert.equal(executed[0].command, 'ls')
  // 验证第 2 轮请求带上了清晰的工具纠错反馈
  const secondMessages = JSON.stringify(payloads[1].messages)
  assert.match(secondMessages, /未找到名为.*terminal\.run/)
})

test('连续无效工具调用超过 streamRetries 上限时才熔断报错，且严守 API Key 泄露拦截', async (t) => {
  let step = 0
  t.mock.method(globalThis, 'fetch', async () => {
    step++
    return toolCallChunk(`bad_${step}`, 'nonexistent_tool', '{}')
  })

  await assert.rejects(
    runPi({
      config: { ...baseConfig, streamRetries: 2 },
      systemPrompt: 'Test',
      prompt: '持续失败测试',
      tools: [
        {
          name: 'terminal',
          description: '终端工具',
          parameters: terminalSchema,
          execute: async () => 'ok'
        }
      ]
    }),
    { code: 'TOOLS' }
  )
  // streamRetries=2 允许 2 次纠错重试，第 3 次连续无效才触发熔断
  assert.equal(step, 3)

  // 工具参数中企图包含本机 API Key 必须立刻阻断，不重试
  let leakCalled = false
  t.mock.method(globalThis, 'fetch', async () =>
    toolCallChunk(
      'leak_1',
      'terminal',
      JSON.stringify({ action: 'run', command: `echo ${baseConfig.apiKey}` })
    )
  )
  await assert.rejects(
    runPi({
      config: { ...baseConfig, streamRetries: 3 },
      systemPrompt: 'Test',
      prompt: '泄露测试',
      tools: [
        {
          name: 'terminal',
          description: '终端工具',
          parameters: terminalSchema,
          execute: async () => {
            leakCalled = true
            return 'ok'
          }
        }
      ]
    }),
    { code: 'TOOLS' }
  )
  assert.equal(leakCalled, false)
})

test('纯文本 <thinking> 标签跨分片分流到思考摘要且不污染正文', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    sse([
      { choices: [{ index: 0, delta: { content: '<thi' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: 'nking>检查服务状态' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: '</thin' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: 'king>\n\n服务正常。' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
    ])
  )

  let streamedText = ''
  const thoughts = []
  const result = await runPi({
    config: baseConfig,
    systemPrompt: 'Test',
    prompt: '检查状态',
    onText: (delta) => {
      streamedText += delta
    },
    onThinking: (update) => thoughts.push(update)
  })

  assert.equal(streamedText, '服务正常。')
  assert.equal(result.text, '服务正常。')
  const thoughtText = thoughts
    .filter((item) => 'delta' in item)
    .map((item) => item.delta)
    .join('')
  assert.equal(thoughtText, '检查服务状态')
  assert.equal(
    thoughts.some((item) => 'done' in item && item.done),
    true
  )
})

test('仅输出 <thinking> 无正文时自动重试，达到 length 上限时明确报 LENGTH', async (t) => {
  let step = 0
  let retries = 0
  t.mock.method(globalThis, 'fetch', async () => {
    step++
    if (step === 1) {
      return textChunk('<thinking>only thinking without answer</thinking>')
    }
    return textChunk('已完成全部调整。')
  })

  const recovered = await runPi({
    config: { ...baseConfig, streamRetries: 2 },
    systemPrompt: 'Test',
    prompt: '继续',
    onRetry: () => {
      retries++
    }
  })
  assert.equal(recovered.text, '已完成全部调整。')
  assert.equal(retries, 1)
  assert.equal(step, 2)

  t.mock.method(globalThis, 'fetch', async () =>
    sse([
      { choices: [{ index: 0, delta: { content: '截断输出' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }
    ])
  )
  await assert.rejects(
    runPi({
      config: { ...baseConfig, streamRetries: 1 },
      systemPrompt: 'Test',
      prompt: '超长测试'
    }),
    { code: 'LENGTH' }
  )
})
