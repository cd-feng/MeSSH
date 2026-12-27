import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listenModel } from '../../../tools/ai-smoke/model.mjs'
import {
  listPiModels,
  runPi,
  testPi,
  type PiConfig,
  type PiRunOptions,
  type PiTool
} from './pi-adapter'

// 固定模拟网关的请求格式，避免把待测适配器生成的 URL/鉴权当作期望值。
const cases = [
  {
    protocol: 'google-generative-ai',
    base: '/gateway/v1beta/models/',
    model: 'models/gemini-2.5-flash',
    path: '/gateway/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    list: '/gateway/v1beta/models'
  },
  {
    protocol: 'google-vertex',
    base: '/gateway/v1/',
    model: 'gemini-2.5-flash',
    path: '/gateway/v1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    list: ''
  },
  {
    protocol: 'mistral-conversations',
    base: '/gateway/v1/chat/completions/',
    model: 'mistral-large-latest',
    path: '/gateway/v1/chat/completions',
    list: '/gateway/v1/models'
  },
  {
    protocol: 'pi-messages',
    base: '/gateway/messages/',
    model: 'example/local',
    path: '/gateway/messages',
    list: ''
  }
] as const

type Protocol = (typeof cases)[number]['protocol']
interface RecordedRequest {
  path: string
  method: string
  headers: IncomingHttpHeaders
  body: {
    messages?: unknown[]
    contents?: unknown[]
    context?: { messages: unknown[] }
    generationConfig?: { thinkingConfig?: unknown }
    prompt_mode?: string
    options?: { reasoning?: string }
  }
}

const key = 'fixture-api-key'
const name = 'check_connection'
const id = 'tool12345'
const args = { action: 'ping' }
const tool: PiTool = {
  name,
  description: 'Connectivity test',
  parameters: {
    type: 'object',
    properties: { action: { type: 'string', enum: ['ping'] } },
    required: ['action'],
    additionalProperties: false
  },
  execute: async () => 'pong ' + key
}

function sse(res: ServerResponse, event: unknown): void {
  res.write('data: ' + JSON.stringify(event) + '\n\n')
}

/** 三种不同的 SSE 格式，都走 Pi 自带的请求序列化和响应解析。 */
function reply(
  res: ServerResponse,
  protocol: Protocol,
  mode: 'text' | 'tool' | 'truncated' = 'text'
): void {
  const invoke = mode !== 'text'
  const complete = mode !== 'truncated'
  const text = ['收到 fixture-', 'api-key，完成']
  const thought = '内部推理'
  if (protocol === 'pi-messages') {
    const usage = {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 3,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    }
    sse(res, { type: 'start' })
    if (invoke) {
      const toolCall = { type: 'toolCall', name, id, arguments: args }
      sse(res, { type: 'toolcall_start', contentIndex: 0, id, toolName: name })
      sse(res, { type: 'toolcall_delta', contentIndex: 0, delta: JSON.stringify(args) })
      sse(res, { type: 'toolcall_end', contentIndex: 0, toolCall })
    } else {
      sse(res, { type: 'thinking_start', contentIndex: 0 })
      sse(res, { type: 'thinking_delta', contentIndex: 0, delta: thought })
      sse(res, { type: 'thinking_end', contentIndex: 0, content: thought })
      sse(res, { type: 'text_start', contentIndex: 1 })
      for (const delta of text) sse(res, { type: 'text_delta', contentIndex: 1, delta })
      sse(res, { type: 'text_end', contentIndex: 1, content: text.join('') })
    }
    if (complete) sse(res, { type: 'done', reason: invoke ? 'toolUse' : 'stop', usage })
  } else if (protocol === 'mistral-conversations') {
    const chunk = (delta: unknown, finish_reason: string | null = null): void =>
      sse(res, { choices: [{ index: 0, delta, finish_reason }] })
    if (invoke) {
      chunk({
        tool_calls: [
          { index: 0, id, type: 'function', function: { name, arguments: '{"action":' } }
        ]
      })
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"ping"}' } }] })
    } else {
      chunk({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: thought }] }] })
      for (const content of text) chunk({ content })
    }
    if (complete) {
      chunk({}, invoke ? 'tool_calls' : 'stop')
      res.write('data: [DONE]\n\n')
    }
  } else {
    const parts = invoke
      ? [{ functionCall: { id, name, args } }]
      : [{ thought: true, text: thought }, ...text.map((text) => ({ text }))]
    parts.forEach((part, index) =>
      sse(res, {
        candidates: [
          {
            index: 0,
            content: { role: 'model', parts: [part] },
            finishReason: complete && index === parts.length - 1 ? 'STOP' : undefined
          }
        ]
      })
    )
  }
  res.end()
}

describe.each(cases)(
  'Pi 原生协议 $protocol（本机 HTTP + SSE）',
  ({ protocol, base, model, path, list }) => {
    let server: ReturnType<typeof createServer>
    let requests: RecordedRequest[]
    let respond: (res: ServerResponse) => void
    let config: PiConfig
    let options: PiRunOptions
    const google = protocol.startsWith('google-')

    beforeEach(async () => {
      for (const variable of ['GOOGLE_API_KEY', 'MISTRAL_API_KEY', 'PI_API_KEY'])
        vi.stubEnv(variable, 'test-env-' + variable)
      for (const variable of [
        'GEMINI_API_KEY',
        'GOOGLE_CLOUD_PROJECT',
        'GOOGLE_CLOUD_LOCATION',
        'GOOGLE_GENAI_USE_ENTERPRISE',
        'GOOGLE_GENAI_USE_VERTEXAI'
      ])
        vi.stubEnv(variable, undefined)
      requests = []
      respond = (res) => reply(res, protocol)
      server = createServer(async (req, res) => {
        let raw = ''
        req.setEncoding('utf8')
        for await (const data of req) raw += data
        requests.push({
          method: req.method ?? '',
          path: req.url ?? '',
          headers: req.headers,
          body: raw ? JSON.parse(raw) : {}
        })
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
        respond(res)
      })
      const origin = await listenModel(server)
      config = { protocol, baseUrl: origin + base, model, apiKey: key }
      options = { config, prompt: '你好', systemPrompt: '欢迎', maxTurns: 2 }
    })

    afterEach(async () => {
      vi.unstubAllEnvs()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    function checkAuth(request: RecordedRequest, apiKey?: string): void {
      expect(request.headers['x-goog-api-key']).toBe(google ? apiKey : undefined)
      expect(request.headers.authorization).toBe(!google && apiKey ? 'Bearer ' + apiKey : undefined)
      expect(JSON.stringify(request)).not.toMatch(/test-env-|messh-placeholder/)
      expect(request.path).not.toContain(key)
      expect(JSON.stringify(request.body)).not.toContain(key)
    }

    it('请求仅携带显式鉴权，流式文本隐藏思考内容和跨片段密钥', async () => {
      const chunks: string[] = []
      const result = await runPi({ ...options, onText: (delta) => chunks.push(delta) })
      expect(result).toEqual({ text: '收到 [已隐藏]，完成', turns: 1, toolCalls: 0 })
      expect(chunks.length).toBeGreaterThan(1)
      expect(chunks.join('')).toBe(result.text)
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({ method: 'POST', path })
      checkAuth(requests[0], key)
      const { body } = requests[0]
      expect(JSON.stringify(body)).toContain('你好')
      expect(JSON.stringify(body)).toContain('欢迎')
      expect(body.generationConfig?.thinkingConfig).toBeUndefined()
      expect(body.prompt_mode).toBeUndefined()
      expect(body.options?.reasoning).toBeUndefined()
    })

    it('无密钥时不借用环境身份或 SDK 的占位密钥', async () => {
      delete config.apiKey
      vi.stubEnv('GOOGLE_API_KEY', undefined)
      vi.stubEnv('GEMINI_API_KEY', 'test-env-gemini')
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-env-project')
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'test-env-location')
      await runPi(options)
      expect(requests).toHaveLength(1)
      checkAuth(requests[0])
    })

    it('按协议编码推理、工具定义及工具结果，回传后完成第二回合', async () => {
      config.reasoning = 'medium'
      const execute = vi.fn(tool.execute)
      const extra = { ...tool, name: 'other_operation' }
      respond = (res) => reply(res, protocol, requests.length === 1 ? 'tool' : 'text')
      await expect(
        runPi({
          ...options,
          tools: [{ ...tool, execute }, extra],
          showTool: (toolName) => toolName === name || execute.mock.calls.length > 0
        })
      ).resolves.toEqual({
        text: '收到 [已隐藏]，完成',
        turns: 2,
        toolCalls: 1
      })
      expect(execute).toHaveBeenCalledExactlyOnceWith(args, expect.any(AbortSignal), id)
      expect(requests).toHaveLength(2)
      for (const request of requests) {
        expect(request.path).toBe(path)
        checkAuth(request, key)
        expect(JSON.stringify(request.body)).toContain(name)
      }
      const first = requests[0].body
      const second = requests[1].body
      expect(JSON.stringify(first)).not.toContain(extra.name)
      expect(JSON.stringify(second)).toContain(extra.name)
      const content = [{ type: 'text', text: 'pong [已隐藏]' }]
      if (protocol === 'pi-messages') {
        expect(first).toMatchObject({ model, options: { reasoning: 'medium' } })
        expect(first.context?.messages[0]).toMatchObject({ role: 'system', toolsAdded: [{ name }] })
        expect(second.context?.messages.at(-1)).toMatchObject({
          role: 'toolResult',
          toolCallId: id,
          toolName: name,
          content
        })
      } else if (protocol === 'mistral-conversations') {
        expect(first).toMatchObject({
          model,
          stream: true,
          reasoning_effort: 'medium',
          tools: [{ type: 'function', function: { name } }]
        })
        expect(second.messages?.at(-1)).toMatchObject({
          role: 'tool',
          tool_call_id: id,
          name,
          content
        })
      } else {
        expect(first).toMatchObject({
          generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 8192 } },
          tools: [{ functionDeclarations: [{ name }] }]
        })
        expect(second.contents?.at(-1)).toMatchObject({
          role: 'user',
          parts: [{ functionResponse: { name, response: { output: 'pong [已隐藏]' } } }]
        })
      }
    })

    it('已收齐工具参数但流中断时，禁止执行该工具', async () => {
      const execute = vi.fn(tool.execute)
      respond = (res) => reply(res, protocol, 'truncated')
      await expect(runPi({ ...options, tools: [{ ...tool, execute }] })).rejects.toMatchObject({
        code: 'RESPONSE'
      })
      expect(requests).toHaveLength(1)
      expect(execute).not.toHaveBeenCalled()
    })

    it('用户取消等待中的模型请求时停止读取，禁止工具执行', async () => {
      const controller = new AbortController()
      const execute = vi.fn(tool.execute)
      respond = () => controller.abort()
      await expect(
        runPi({
          ...options,
          signal: controller.signal,
          timeoutMs: 2_000,
          tools: [{ ...tool, execute }]
        })
      ).rejects.toMatchObject({ code: 'ABORTED' })
      expect(requests).toHaveLength(1)
      expect(execute).not.toHaveBeenCalled()
    })

    if (google) {
      it('Gemini 3 使用 thinkingLevel，Gemini 2.5 关闭推理使用零预算', async () => {
        await runPi({
          ...options,
          config: { ...config, model: 'gemini-3-flash-preview', reasoning: 'high' }
        })
        expect(requests[0].body.generationConfig?.thinkingConfig).toEqual({
          includeThoughts: true,
          thinkingLevel: 'HIGH'
        })
        await runPi({ ...options, config: { ...config, reasoning: 'off' } })
        expect(requests[1].body.generationConfig?.thinkingConfig).toEqual({ thinkingBudget: 0 })
      })

      it('高推理等级采用 Gemini 2.5 Flash 允许的最大预算', async () => {
        await runPi({ ...options, config: { ...config, reasoning: 'high' } })
        expect(requests[0].body.generationConfig?.thinkingConfig).toEqual({
          includeThoughts: true,
          thinkingBudget: 24576
        })
      })

      it('拒绝包含路径分隔符的模型标识，网关收不到请求', async () => {
        await expect(
          runPi({ ...options, config: { ...config, model: 'models/a/b' } })
        ).rejects.toMatchObject({ code: 'CONFIG' })
        expect(requests).toHaveLength(0)
      })
    }

    if (protocol === 'google-vertex') {
      it('自定义 Vertex Express 地址缺省版本时匹配 SDK 追加的 /v1 路径', async () => {
        config.baseUrl = new URL('/gateway', config.baseUrl).href
        await runPi(options)
        expect(requests[0].path).toBe(path)
        checkAuth(requests[0], key)
      })
    }

    it('仅发送当前允许展示的工具定义，系统、历史和用户消息中的密钥均脱敏', async () => {
      const hidden = 'hidden_operation'
      await runPi({
        ...options,
        prompt: '请求 ' + key,
        systemPrompt: '系统 ' + key,
        history: [
          { role: 'user', text: '历史 ' + key },
          { role: 'step', tool: name, action: 'previous_read', status: 'ok' },
          { role: 'assistant', text: '回答 ' + key }
        ],
        tools: [
          {
            ...tool,
            present: () => ({ description: 'focused_schema', parameters: tool.parameters })
          },
          { ...tool, name: hidden }
        ],
        showTool: (id) => id === name
      })
      const payload = JSON.stringify(requests[0].body)
      expect(payload).toContain('previous_read')
      expect(payload).toContain('focused_schema')
      expect(payload).toContain(name)
      expect(payload).not.toContain(hidden)
      checkAuth(requests[0], key)
      for (const text of ['系统', '历史', '回答', '请求'])
        expect(payload).toContain(text + ' [已隐藏]')
    })

    it('测试连接能分别验证文本和工具，工具仅使用内存回声', async () => {
      respond = (res) => reply(res, protocol, requests.length === 2 ? 'tool' : 'text')
      await expect(testPi(config)).resolves.toEqual({ text: true, tools: true, reasoning: null })
      expect(requests).toHaveLength(3)
      expect(JSON.stringify(requests[0].body)).not.toContain(name)
      expect(JSON.stringify(requests[1].body)).toContain(name)
      expect(JSON.stringify(requests[2].body)).toContain('"pong"')
    })

    it('模型列表按协议读取、去重、过滤密钥，无列表协议不发请求', async () => {
      respond = (res) => {
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify(
            google
              ? {
                  models: [
                    { name: model, supportedGenerationMethods: ['generateContent'] },
                    { name: model },
                    { name: 'models/embed', supportedGenerationMethods: ['embedContent'] },
                    { name: 'models/' + key }
                  ]
                }
              : { data: [{ id: model }, { id: model }, { id: key }] }
          )
        )
      }
      expect(await listPiModels(config)).toEqual(list ? [model.replace(/^models\//, '')] : [])
      expect(requests).toHaveLength(list ? 1 : 0)
      if (list) {
        expect(requests[0]).toMatchObject({ method: 'GET', path: list })
        checkAuth(requests[0], key)
      }
    })

    it.each([
      [401, 'AUTH'],
      [307, 'REDIRECT']
    ] as const)('HTTP %i 不重试、不跳转且隐藏错误正文', async (status, code) => {
      respond = (res) => {
        res.writeHead(status, { 'Content-Type': 'application/json', Location: '/must-not-follow' })
        res.end(JSON.stringify({ error: { message: key, code: status } }))
      }
      const result = runPi(options)
      await expect(result).rejects.toMatchObject({ code })
      await expect(result).rejects.not.toThrow(key)
      expect(requests).toHaveLength(1)
    })
  }
)
