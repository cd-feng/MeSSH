import { beforeEach, afterEach, it, describe, expect, vi } from 'vitest'
import { protocolServer, variants, fixtureModel } from '../../../tools/ai-smoke/pi-gateway.mjs'
import { AI_PROTOCOLS, PROTOCOL_IDS, aiEndpoint, type AiProtocol } from '../../shared/ai-protocol'
import { buildApiRequest } from './pi-protocols'
import { listPiModels, runPi, testPi, type PiConfig } from './pi-adapter'

type Gateway = {
  origin: string
  calls: Array<{
    path: string
    method: string
    headers: Record<string, string>
    body: Record<string, unknown>
  }>
  select: (protocol: string, answer: (request: unknown, n: number) => unknown) => void
  close: () => Promise<void>
}
const key = 'local-fixture-key-1'
const tools = [
  {
    name: 'read_fixture',
    description: 'Read a synthetic value',
    parameters: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['ping'] } },
      required: ['action'],
      additionalProperties: false
    },
    execute: async () => 'pong ' + key
  }
]

describe('内置 Pi 聊天协议', () => {
  it('规范化官方裸域名及完整资源地址，自托管网关保留前缀', () => {
    expect(aiEndpoint('https://api.openai.com', 'openai-responses')).toBe(
      'https://api.openai.com/v1'
    )
    expect(aiEndpoint('https://api.openai.com/chat/completions', 'openai-completions')).toBe(
      'https://api.openai.com/v1'
    )
    expect(aiEndpoint('https://example.com', 'openai-responses')).toBe('https://example.com')
    expect(
      aiEndpoint('https://my.example/custom/v1/publishers/google/models', 'google-vertex')
    ).toBe('https://my.example/custom/v1')
    expect(aiEndpoint('https://my.example/custom/v1/conversations', 'mistral-conversations')).toBe(
      'https://my.example/custom'
    )
  })
  it.each([
    ['openai-responses', 'gpt-4o', 'high'],
    ['openai-responses', 'gpt-5.2', 'max'],
    ['google-generative-ai', 'gemini-3.1-pro-preview', 'off'],
    ['mistral-conversations', 'magistral-medium-latest', 'medium']
  ] as const)('%s 不发送 %s 不支持的推理档位 %s', async (protocol, model, reasoning) => {
    await expect(
      runPi({
        config: { protocol, model, reasoning, baseUrl: 'http://127.0.0.1:1' },
        prompt: 'test',
        systemPrompt: ''
      })
    ).rejects.toMatchObject({ code: 'REASONING' })
  })
  it('Claude 自适应模型与旧预算模型走不同的原生参数', async () => {
    const gateway: Gateway = await protocolServer()
    try {
      gateway.select('anthropic-messages', () => ({ text: 'OK' }))
      for (const model of ['claude-sonnet-4-6', 'claude-haiku-4-5']) {
        await runPi({
          config: {
            protocol: 'anthropic-messages',
            model,
            baseUrl: gateway.origin,
            reasoning: 'medium'
          },
          systemPrompt: 'fixture',
          prompt: 'test'
        })
      }
      expect(gateway.calls[0].body).toMatchObject({
        thinking: { type: 'adaptive' },
        output_config: { effort: 'medium' }
      })
      expect(gateway.calls[1].body).toMatchObject({
        thinking: { type: 'enabled', budget_tokens: 4096 }
      })
    } finally {
      await gateway.close()
    }
  })
  it('协议清单与实际网络用例一一对应', () => {
    expect(PROTOCOL_IDS).toEqual(variants.map((row: string[]) => row[0]))
  })
  it.each(PROTOCOL_IDS)('%s 不能向其它域名或任意路径附带用户密钥', (protocol) => {
    const site = 'https://gateway.example/prefix'
    for (const url of [
      'https://another.invalid/prefix' + AI_PROTOCOLS[protocol].route,
      site + '/other'
    ])
      expect(buildApiRequest(new URL(url), protocol, site, 'fixture', key)).toBeUndefined()
    expect(aiEndpoint('https://test:secret@gateway.example', protocol)).toBeUndefined()
    expect(aiEndpoint(site + '?key=test', protocol)).toBeUndefined()
  })
})

describe.each(
  (variants as [AiProtocol, string, string, string, string | null][]).filter(([id]) =>
    [
      'anthropic-messages',
      'azure-openai-responses',
      'openai-responses',
      'openai-completions'
    ].includes(id)
  )
)('自定义网关 %s', (protocol, base, route, header, models) => {
  let gateway: Gateway
  let config: PiConfig
  beforeEach(async () => {
    vi.stubEnv('OPENAI_API_KEY', 'unused-environment')
    vi.stubEnv('ANTHROPIC_API_KEY', 'unused-environment')
    vi.stubEnv('AZURE_OPENAI_BASE_URL', 'https://no-environment.invalid/other')
    gateway = await protocolServer()
    config = { protocol, baseUrl: gateway.origin + base + route, model: fixtureModel, apiKey: key }
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await gateway.close()
  })
  it('使用协议的路径和认证方式发起文本、工具调用和回传', async () => {
    gateway.select(protocol, (_, n) =>
      n === 2 ? { tool: { name: 'check_connection', args: { action: 'ping' } } } : { text: 'OK' }
    )
    await expect(testPi(config)).resolves.toMatchObject({ text: true, tools: true })
    expect(gateway.calls).toHaveLength(3)
    for (const call of gateway.calls) {
      expect(call.method).toBe('POST')
      expect(call.path.split('?')[0]).toBe(base + route)
      expect(call.headers[header]).toBe(header === 'authorization' ? 'Bearer ' + key : key)
      expect(JSON.stringify(call.body)).not.toContain(key)
      expect(JSON.stringify(call)).not.toContain('unused-environment')
      if (protocol === 'anthropic-messages')
        expect(call.headers['anthropic-version']).toBe('2023-06-01')
      if (protocol === 'azure-openai-responses') expect(call.path).toContain('api-version=v1')
    }
    expect(JSON.stringify(gateway.calls[2].body)).toContain('pong')
  })
  it('保留相同前缀读取模型，并支持无密钥服务', async () => {
    gateway.select(protocol, () => ({ text: 'OK' }))
    await expect(listPiModels(config)).resolves.toEqual([fixtureModel])
    expect(gateway.calls[0].path.split('?')[0]).toBe(base + models)
    expect(gateway.calls[0].headers[header]).toContain(key)
    await runPi({
      config: { ...config, apiKey: undefined },
      systemPrompt: '本机测试',
      prompt: '测试'
    })
    expect(gateway.calls[1].headers).not.toHaveProperty(header)
    expect(JSON.stringify(gateway.calls[1])).not.toContain('unused-environment')
  })
  it('逐轮按工具名称裁剪声明，脱敏历史、指令和工具消息', async () => {
    const execute = vi.fn(tools[0].execute)
    const delta = vi.fn()
    gateway.select(protocol, (_, n) =>
      n === 1
        ? { tool: { name: 'read_fixture', args: { action: 'ping' } } }
        : { text: '串流 ' + key }
    )
    const result = await runPi({
      config,
      prompt: '输入 ' + key,
      systemPrompt: '系统 ' + key,
      history: [
        { role: 'user', text: '上次 ' + key },
        { role: 'step', tool: 'read_fixture', action: 'previous_read', status: 'ok' },
        { role: 'assistant', text: '完成 ' + key }
      ],
      tools: [
        {
          ...tools[0],
          execute,
          present: () => ({ description: 'focused_schema', parameters: tools[0].parameters })
        },
        { ...tools[0], name: 'hidden_action' }
      ],
      showTool: (name) => name === 'read_fixture',
      onText: delta
    })
    expect(result.text).toBe('串流 [已隐藏]')
    expect(execute).toHaveBeenCalledOnce()
    expect(delta.mock.calls.flat().join('')).toBe(result.text)
    for (const request of gateway.calls) {
      const body = JSON.stringify(request.body)
      expect(body).not.toContain(key)
      expect(body).toContain('read_fixture')
      expect(body).toContain('previous_read')
      expect(body).toContain('focused_schema')
      expect(body).not.toContain('hidden_action')
    }
  })
  it('上游拒绝认证时返回本地错误，不改用其它协议重试', async () => {
    gateway.select(protocol, () => ({ status: 401 }))
    await expect(testPi(config)).rejects.toMatchObject({ code: 'AUTH' })
    expect(gateway.calls).toHaveLength(1)
  })
  it('推理参数使用所选协议的原生字段', async () => {
    gateway.select(protocol, () => ({ text: 'OK' }))
    await runPi({
      config: { ...config, reasoning: 'medium' },
      prompt: '测试',
      systemPrompt: 'test'
    })
    const { body } = gateway.calls[0]
    if (protocol === 'openai-completions') expect(body.reasoning_effort).toBe('medium')
    else if (protocol === 'anthropic-messages') expect(body.thinking).toBeDefined()
    else expect(body.reasoning).toMatchObject({ effort: 'medium' })
  })
})
