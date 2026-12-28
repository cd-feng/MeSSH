import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listenModel } from '../../../tools/ai-smoke/model.mjs'
import {
  listPiModels,
  normalizePiBaseUrl,
  runPi,
  testPi,
  type PiConfig,
  type PiRunOptions,
  type PiTool
} from './pi-adapter'

interface Request {
  headers: IncomingHttpHeaders
  path: string
  body: {
    messages?: Array<{ role: string; content: string }>
    tools?: unknown[]
    reasoning_effort?: string
    model?: string
    stream?: boolean
  }
}

function delta(res: ServerResponse, content: unknown, finish: string | null = null): void {
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'chatcmpl-fixture',
        created: 10,
        object: 'chat.completion.chunk',
        model: 'local',
        choices: [{ index: 0, delta: content, finish_reason: finish }]
      }) +
      '\n\n'
  )
}

function end(res: ServerResponse, reason = 'stop'): void {
  delta(res, {}, reason)
  res.end('data: [DONE]\n\n')
}

function reply(res: ServerResponse, text = 'OK'): void {
  delta(res, { role: 'assistant', content: text })
  end(res)
}

function call(
  res: ServerResponse,
  index: number,
  name: string,
  parts: string[],
  id = 'call-' + index
): void {
  delta(res, { tool_calls: [{ index, id, type: 'function', function: { name, arguments: '' } }] })
  for (const part of parts) delta(res, { tool_calls: [{ index, function: { arguments: part } }] })
}

describe('本机模型端口选择', () => {
  it('listen(0) 落在 Fetch 禁用端口时先关闭，直到取得可用回环端口', async () => {
    const server = new EventEmitter()
    const ports = [3659, 6665, 6666, 6667, 6668, 6669, 6679, 10080, 21080]
    const close = vi.fn(() => queueMicrotask(() => server.emit('close')))
    const listen = vi.fn(() => queueMicrotask(() => server.emit('listening')))
    const address = vi.fn(() => ({ address: '127.0.0.1', port: ports.shift() }))
    expect(await listenModel(Object.assign(server, { close, listen, address }))).toBe(
      'http://127.0.0.1:21080'
    )
    expect(close).toHaveBeenCalledTimes(8)
    expect(listen).toHaveBeenCalledTimes(9)
    expect(listen).toHaveBeenLastCalledWith(0, '127.0.0.1')
  })

  it('真实监听失败立即报错，不重新请求', async () => {
    const server = new EventEmitter()
    const listen = vi.fn(() =>
      queueMicrotask(() => server.emit('error', new Error('fixture bind failure')))
    )
    await expect(listenModel(Object.assign(server, { listen }))).rejects.toThrow(
      'fixture bind failure'
    )
    expect(listen).toHaveBeenCalledOnce()
  })
})

describe('Pi 协议适配器（本机 HTTP + SSE）', () => {
  let requests: Request[]
  let respond: (request: Request, res: ServerResponse) => void
  let server: ReturnType<typeof createServer>
  let config: PiConfig
  let options: PiRunOptions
  const ping: PiTool = {
    name: 'check_connection',
    description: 'Connectivity test',
    parameters: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['ping', 'pong'] } },
      required: ['action'],
      additionalProperties: false
    },
    execute: async () => 'pong'
  }

  beforeEach(async () => {
    requests = []
    respond = (_req, res) => reply(res)
    server = createServer(async (req, res) => {
      let raw = ''
      for await (const data of req) raw += data
      const request = {
        headers: req.headers,
        path: req.url ?? '',
        body: raw ? JSON.parse(raw) : {}
      }
      requests.push(request)
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      respond(request, res)
    })
    const origin = await listenModel(server)
    config = { baseUrl: origin + '/gateway/v1/', model: 'local' }
    options = { config, prompt: '你好', systemPrompt: '欢迎', maxTurns: 3 }
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('保留接口前缀，携带历史和用户指令，增量文本不含推理块或跨片段泄漏的密钥', async () => {
    config.baseUrl += 'chat/completions/'
    config.apiKey = 'fixture-test-key'
    options.history = [
      { role: 'user', text: '第一轮' },
      { role: 'assistant', text: '旧回复' }
    ]
    const chunks: string[] = []
    respond = (_req, res) => {
      delta(res, { role: 'assistant', reasoning_content: '推理过程' })
      delta(res, { content: '早上好 fixt' })
      delta(res, { content: 'ure-test-' })
      delta(res, { content: 'key' })
      end(res)
    }
    const result = await runPi({ ...options, onText: (value) => chunks.push(value) })
    expect(result).toEqual({ text: '早上好 [已隐藏]', turns: 1, toolCalls: 0 })
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.join('')).toBe(result.text)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      headers: { authorization: 'Bearer fixture-test-key' },
      path: '/gateway/v1/chat/completions',
      body: { stream: true, model: 'local' }
    })
    expect(requests[0].body.messages?.map((i) => i.content)).toEqual([
      '欢迎',
      '第一轮',
      '旧回复',
      '你好'
    ])
  })

  it('无密钥时不带上环境认证、组织或项目', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-env-value')
    vi.stubEnv('OPENAI_ORG_ID', 'test-env-org')
    vi.stubEnv('OPENAI_PROJECT_ID', 'test-env-project')
    await runPi(options)
    expect(requests[0].headers.authorization).toBeUndefined()
    expect(JSON.stringify(requests)).not.toContain('test-env-')
  })

  it('工具等待期间更改配置不能把新密钥带回旧端点，脱敏不改模型标识和工具定义', async () => {
    config.apiKey = 'fixture'
    config.model = 'fixture-model'
    respond = (_req, res) => {
      if (requests.length === 2) return reply(res)
      call(res, 0, ping.name, ['{"action":"ping"}'])
      end(res, 'tool_calls')
    }
    await runPi({
      ...options,
      tools: [
        {
          ...ping,
          description: 'This is a fixture tool',
          execute: async () => {
            config.apiKey = 'different-secret'
            config.baseUrl += 'other'
            return 'pong'
          }
        }
      ]
    })
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(request.headers.authorization).toBe('Bearer fixture')
      expect(request.path).toBe('/gateway/v1/chat/completions')
      expect(request.body.model).toBe('fixture-model')
      expect(JSON.stringify(request.body.tools)).toContain('fixture tool')
    }
  })

  it('拒绝将模型回显的真实鉴权交给工具执行器', async () => {
    const execute = vi.fn(ping.execute)
    config.apiKey = 'test-echo-token'
    respond = (_req, res) => {
      call(res, 0, ping.name, [JSON.stringify({ action: config.apiKey })])
      end(res, 'tool_calls')
    }
    await expect(
      runPi({
        ...options,
        tools: [
          {
            ...ping,
            parameters: { type: 'object', properties: { action: { type: 'string' } } },
            execute
          }
        ]
      })
    ).rejects.toMatchObject({ code: 'TOOLS' })
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([
    ['default', undefined],
    ['off', 'none'],
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'xhigh'],
    ['max', 'max']
  ] as const)('推理 %s', async (reasoning, effort) => {
    config.reasoning = reasoning
    await runPi(options)
    expect(requests[0].body.reasoning_effort).toBe(effort)
  })

  it('完整收齐分片 JSON 后串行执行并带回结果，禁止密钥随工具或模型文本再次发出', async () => {
    config.apiKey = 'fixture-test-key'
    const events: string[] = []
    const tool: PiTool = {
      ...ping,
      execute: async (args, _signal, id) => {
        events.push(id + ':' + args.action)
        if (id === 'call-0') await delay(30)
        events.push(id + ':done')
        return 'echo fixture-test-key'
      }
    }
    respond = (_req, res) => {
      if (requests.length === 2) return reply(res, '工具完成')
      delta(res, { role: 'assistant', content: 'fixture-test-key' })
      call(res, 0, tool.name, ['{"ac', 'tion":"pi', 'ng"}'])
      call(res, 1, tool.name, ['{"action":"pong"}'])
      end(res, 'tool_calls')
    }
    expect(await runPi({ ...options, tools: [tool] })).toEqual({
      text: '工具完成',
      turns: 2,
      toolCalls: 2
    })
    expect(events).toEqual(['call-0:ping', 'call-0:done', 'call-1:pong', 'call-1:done'])
    expect(JSON.stringify(requests[1].body)).not.toContain(config.apiKey)
    expect(
      requests[1].body.messages?.filter((m) => m.role === 'tool').map((m) => m.content)
    ).toEqual(['echo [已隐藏]', 'echo [已隐藏]'])
  })

  it.each([
    '未知工具',
    '截断参数',
    '多余参数',
    '类型转换',
    '重复调用',
    '工具超限',
    '回合超限',
    '中途断开'
  ])('%s 时不能继续执行', async (mode) => {
    const execute = vi.fn(ping.execute)
    const tool = { ...ping, execute }
    respond = (_req, res) => {
      delta(res, { role: 'assistant' })
      const name = mode === '未知工具' ? 'missing' : tool.name
      const args =
        mode === '截断参数'
          ? '{"action":"ping"'
          : mode === '多余参数'
            ? '{"action":"ping","force":true}'
            : mode === '类型转换'
              ? '{"action":["ping"]}'
              : '{"action":"ping"}'
      call(res, 0, name, [args])
      if (mode === '工具超限') call(res, 1, name, [args])
      if (mode === '中途断开') return void res.end()
      end(res, 'tool_calls')
    }
    await expect(
      runPi({
        ...options,
        tools: [tool],
        maxToolCalls: mode === '工具超限' ? 1 : 3,
        maxTurns: mode === '回合超限' ? 1 : 3
      })
    ).rejects.toMatchObject({
      code: mode.includes('超限') ? 'LIMIT' : mode === '中途断开' ? 'RESPONSE' : 'TOOLS'
    })
    expect(execute).toHaveBeenCalledTimes(['回合超限', '重复调用'].includes(mode) ? 1 : 0)
  })

  it('模型响应与工具调用能力分开验证，工具仅限内存回声', async () => {
    const textOnly = await testPi(config)
    expect(textOnly).toMatchObject({
      text: true,
      tools: false,
      reasoning: null,
      warning: expect.any(String)
    })
    respond = (req, res) => {
      if (!req.body.tools?.length || req.body.messages?.some((m) => m.role === 'tool'))
        return reply(res)
      delta(res, { role: 'assistant' })
      call(res, 0, ping.name, ['{"action":"ping"}'])
      end(res, 'tool_calls')
    }
    await expect(testPi({ ...config, reasoning: 'high' })).resolves.toEqual({
      text: true,
      tools: true,
      reasoning: true
    })
    expect(requests.at(-1)?.body.messages?.at(-1)).toMatchObject({ role: 'tool', content: 'pong' })
  })

  it('取消流式请求后禁止工具执行', async () => {
    const abort = new AbortController()
    const execute = vi.fn(ping.execute)
    respond = (_req, res) => delta(res, { role: 'assistant', content: '处理中' })
    await expect(
      runPi({
        ...options,
        signal: abort.signal,
        tools: [{ ...ping, execute }],
        onText: () => abort.abort()
      })
    ).rejects.toMatchObject({ code: 'ABORTED' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('等待工具期间取消，后续步骤不执行', async () => {
    const abort = new AbortController()
    const execute = vi.fn(async (_args, signal: AbortSignal) => {
      abort.abort()
      expect(signal.aborted).toBe(true)
      return 'cancel'
    })
    respond = (_req, res) => {
      call(res, 0, ping.name, ['{"action":"ping"}'])
      call(res, 1, ping.name, ['{"action":"pong"}'])
      end(res, 'tool_calls')
    }
    await expect(
      runPi({ ...options, signal: abort.signal, tools: [{ ...ping, execute }] })
    ).rejects.toMatchObject({ code: 'ABORTED' })
    expect(execute).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(1)
  })

  it('流式请求静默超时会终止，但持续有输出或等待用户授权均不触发超时', async () => {
    respond = (_req, res) => delta(res, { role: 'assistant', content: '等待' })
    await expect(runPi({ ...options, timeoutMs: 75 })).rejects.toMatchObject({ code: 'TIMEOUT' })

    // 只要模型持续流式吐字，总耗时远超 timeoutMs 也不会误判超时
    respond = (_req, res) => {
      void (async () => {
        for (const chunk of ['A', 'B', 'C', 'D', 'E']) {
          delta(res, { role: 'assistant', content: chunk })
          await delay(35)
        }
        end(res)
      })()
    }
    await expect(runPi({ ...options, timeoutMs: 90 })).resolves.toMatchObject({
      text: 'ABCDE',
      turns: 1
    })

    respond = (_req, res) => {
      if (requests.length >= 4) return reply(res)
      call(res, 0, ping.name, ['{"action":"ping"}'])
      end(res, 'tool_calls')
    }
    const tool = {
      ...ping,
      execute: async () => {
        await delay(240)
        return 'allowed'
      }
    }
    await expect(runPi({ ...options, tools: [tool], timeoutMs: 180 })).resolves.toMatchObject({
      turns: 2,
      text: 'OK'
    })
  })

  it.each([
    'reasoning.effort',
    'reasoning.summary',
    'output_config.effort',
    'thinking.budget_tokens',
    'thinkingBudget',
    'prompt_mode',
    'options.reasoning'
  ])('服务拒绝 %s 时说明推理参数问题', async (parameter) => {
    respond = (_req, res) => {
      res.writeHead(422, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: parameter + ' fixture-private' } }))
    }
    await expect(runPi(options)).rejects.toMatchObject({ code: 'REASONING' })
  })
  it.each([
    [307, 'REDIRECT'],
    [401, 'AUTH'],
    [403, 'AUTH'],
    [400, 'REASONING'],
    [429, 'RATE_LIMIT'],
    [500, 'REQUEST']
  ] as const)('HTTP %i 使用可诊断的固定错误，不泄漏上游原文', async (status, code) => {
    respond = (_req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json', Location: '/must-not-follow' })
      res.end(JSON.stringify({ error: { message: 'reasoning_effort fixture-private' } }))
    }
    config.apiKey = 'fixture-private'
    const pending = runPi(options)
    await expect(pending).rejects.toMatchObject({ code })
    await expect(pending).rejects.not.toThrow('fixture-private')
    expect(requests).toHaveLength(1)
  })

  it('模型列表支持网关前缀并去重，列表结果不含密钥', async () => {
    config.apiKey = 'fixture-secret'
    respond = (_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify({ data: [{ id: 'A' }, { id: 'A' }, { id: 'B' }, { id: config.apiKey }] })
      )
    }
    expect(await listPiModels(config)).toEqual(['A', 'B'])
    expect(requests[0]).toMatchObject({
      path: '/gateway/v1/models',
      headers: { authorization: 'Bearer fixture-secret' }
    })
  })

  it('拒绝嵌入认证信息、片段、查询参数、外部明文或非 HTTP 协议', async () => {
    for (const input of [
      'http://user@local',
      'https://host?x',
      'http://host#test',
      'ftp://host',
      'not a url'
    ]) {
      expect(() => normalizePiBaseUrl(input)).toThrow('请检查')
    }
    await expect(
      runPi({ ...options, config: { ...config, baseUrl: 'http://example.invalid/v1' } })
    ).rejects.toMatchObject({ code: 'INSECURE' })
    expect(requests.length).toBe(0)
  })
})
