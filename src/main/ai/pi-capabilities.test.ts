import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models'
import { ANTHROPIC_MODELS } from '@earendil-works/pi-ai/providers/anthropic.models'
import { AZURE_MODELS } from '@earendil-works/pi-ai/providers/azure.models'
import { GOOGLE_MODELS } from '@earendil-works/pi-ai/providers/google.models'
import { GOOGLE_VERTEX_MODELS } from '@earendil-works/pi-ai/providers/google-vertex.models'
import { MISTRAL_MODELS } from '@earendil-works/pi-ai/providers/mistral.models'
import { OPENAI_MODELS } from '@earendil-works/pi-ai/providers/openai.models'
import { describe, expect, it } from 'vitest'
import { protocolServer } from '../../../tools/ai-smoke/pi-gateway.mjs'
import { AI_REASONING } from '../../shared/ai'
import { runPi } from './pi-adapter'
import { getModelCapabilities } from './pi-capabilities'

const catalogs = [
  OPENAI_MODELS,
  AZURE_MODELS,
  ANTHROPIC_MODELS,
  GOOGLE_MODELS,
  GOOGLE_VERTEX_MODELS,
  MISTRAL_MODELS
]

describe('Pi 模型推理能力', () => {
  it('Claude 自适应推理合并 minimal 和 low，按型号保留 max 与 xhigh', () => {
    const sonnet = getModelCapabilities('anthropic-messages', 'claude-sonnet-4-6')
    expect(sonnet).toEqual({
      levels: ['default', 'off', 'low', 'medium', 'high', 'max'],
      thinkingLevelMap: { max: 'max' },
      compat: { forceAdaptiveThinking: true }
    })
    expect(getModelCapabilities('anthropic-messages', 'claude-opus-4-7')?.levels).toEqual([
      'default',
      'off',
      'low',
      'medium',
      'high',
      'xhigh',
      'max'
    ])
    expect(getModelCapabilities('anthropic-messages', 'claude-haiku-4-5')).toEqual({
      levels: ['default', 'off', 'minimal', 'low', 'medium', 'high']
    })
  })

  it('Mistral 目录决定 reasoning_effort 的可选值，关闭仅在有真实映射时提供', () => {
    const large = getModelCapabilities('mistral-conversations', 'mistral-large-latest')
    expect(large?.levels).toEqual(['default', 'low', 'medium', 'high'])
    expect(large?.thinkingLevelMap).toMatchObject({ off: null, medium: 'medium' })
    const magistral = getModelCapabilities('mistral-conversations', 'magistral-medium-latest')
    expect(magistral?.levels).toEqual(['default', 'off', 'high'])
    expect(magistral?.thinkingLevelMap).toMatchObject({ off: 'none', high: 'high' })
  })

  it('Gemini 区分令牌预算和离散等级，兼容列表返回的 models/ 前缀', () => {
    expect(getModelCapabilities('google-generative-ai', ' models/gemini-2.5-flash ')).toEqual({
      levels: ['default', 'off', 'minimal', 'low', 'medium', 'high'],
      compat: { thinkingConfig: 'budget' }
    })
    for (const protocol of ['google-generative-ai', 'google-vertex'] as const) {
      const pro = getModelCapabilities(protocol, 'gemini-3.1-pro-preview')
      expect(pro?.levels).toEqual(['default', 'low', 'medium', 'high'])
      expect(pro?.compat).toEqual({ thinkingConfig: 'level' })
      expect(pro?.thinkingLevelMap).toMatchObject({ off: null, minimal: null })
    }
    // Pi 对 Gemma 采用大写协议值，不能用下拉菜单中的小写标识覆盖。
    const gemma = getModelCapabilities('google-generative-ai', 'gemma-4-31b-it')
    expect(gemma?.levels).toEqual(['default', 'minimal', 'high'])
    expect(gemma?.thinkingLevelMap).toMatchObject({ minimal: 'MINIMAL', high: 'HIGH' })
    const research = getModelCapabilities('google-generative-ai', 'deep-research-preview-04-2026')
    expect(research?.levels).toEqual(['default', 'off'])
  })

  it('Responses 与 Azure 同名模型按各自协议目录查找', () => {
    expect(getModelCapabilities('openai-responses', 'gpt-5.2')?.levels).toEqual([
      'default',
      'off',
      'low',
      'medium',
      'high',
      'xhigh'
    ])
    expect(getModelCapabilities('azure-openai-responses', 'gpt-5.2')?.levels).toEqual([
      'default',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh'
    ])
    expect(getModelCapabilities('openai-responses', 'gpt-4o')).toEqual({ levels: ['default'] })
    expect(getModelCapabilities('mistral-conversations', 'codestral-latest')).toEqual({
      levels: ['default']
    })
  })

  it.each([
    ['openai-completions', 'gpt-5.2'],
    ['pi-messages', 'gpt-5.2'],
    ['azure-openai-responses', 'private-deployment'],
    ['azure-openai-responses', 'deepseek-v4-pro'],
    ['anthropic-messages', 'vendor/claude-sonnet-4-6'],
    ['anthropic-messages', 'claude-sonnet-4-6-custom'],
    ['openai-responses', 'GPT-5.2'],
    ['openai-responses', 'constructor'],
    ['google-generative-ai', '__proto__']
  ] as const)('%s / %s 没有精确匹配时保留网关回退', (protocol, id) => {
    expect(getModelCapabilities(protocol, id)).toBeUndefined()
  })

  it('查询结果不能修改后续请求的协议配置', () => {
    const capabilities = getModelCapabilities('anthropic-messages', 'claude-opus-4-7')!
    capabilities.levels.splice(0)
    capabilities.thinkingLevelMap!.max = 'overridden'
    Object.assign(capabilities.compat!, { forceAdaptiveThinking: false })
    const next = getModelCapabilities('anthropic-messages', 'claude-opus-4-7')
    expect(next?.levels[0]).toBe('default')
    expect(next?.thinkingLevelMap?.max).toBe('max')
    expect(next?.compat).toEqual({ forceAdaptiveThinking: true })
  })

  it('逐个比对 Pi 内置目录，结果排除地址、提供商、密钥及无关兼容参数', () => {
    for (const catalog of catalogs) {
      for (const model of Object.values(catalog)) {
        // Azure 目录还收录了使用 Chat Completions 的第三方模型。
        if (model.api === 'openai-completions') continue
        const result = getModelCapabilities(model.api, model.id)!
        const adaptive =
          model.compat &&
          'forceAdaptiveThinking' in model.compat &&
          model.compat.forceAdaptiveThinking
        const expected = model.reasoning
          ? getSupportedThinkingLevels(model).filter((level) => {
              if (model.id.startsWith('deep-research-')) return level === 'off'
              return !(adaptive && level === 'minimal')
            })
          : []
        expect(result.levels, model.id).toEqual(['default', ...expected])
        expect(
          Object.keys(result).filter(
            (field) => !['levels', 'thinkingLevelMap', 'compat'].includes(field)
          )
        ).toEqual([])
        expect(
          Object.keys(result.compat ?? {}).filter(
            (field) => !['thinkingConfig', 'forceAdaptiveThinking'].includes(field)
          )
        ).toEqual([])
      }
    }
  })
})

describe('Pi 能力目录的实际请求', () => {
  it('逐个发送目录支持的推理档位，验证原生参数互异且不支持的档位不触网', async () => {
    const gateway = await protocolServer()
    const apiKey = 'local-capability-fixture'
    try {
      for (const catalog of catalogs) {
        for (const { api: protocol, id: model } of Object.values(catalog)) {
          if (protocol === 'openai-completions') continue
          const capabilities = getModelCapabilities(protocol, model)!
          const used = new Set<string>()
          for (const reasoning of AI_REASONING) {
            const tag = [protocol, model, reasoning].join(' / ')
            gateway.select(protocol, () => ({ text: 'OK' }))
            const config = { protocol, model, reasoning, baseUrl: gateway.origin, apiKey }
            const task = runPi({ config, systemPrompt: 'Local fixture', prompt: 'Echo OK' })
            if (!capabilities.levels.includes(reasoning)) {
              await expect(task, tag).rejects.toMatchObject({ code: 'REASONING' })
              expect(gateway.calls, tag).toHaveLength(0)
              continue
            }
            await expect(task, tag).resolves.toMatchObject({ text: 'OK' })
            expect(gateway.calls, tag).toHaveLength(1)
            const { body, path } = gateway.calls[0]
            expect(path + JSON.stringify(body), tag).not.toContain(apiKey)
            const google = body.generationConfig?.thinkingConfig
            const values = [
              body.reasoning_effort,
              body.reasoning?.effort,
              body.output_config?.effort,
              body.thinking?.budget_tokens,
              body.thinking?.type,
              google?.thinkingBudget,
              google?.thinkingLevel,
              body.prompt_mode
            ].filter((value) => value !== undefined)
            if (reasoning === 'off') expect(['none', 'disabled', 0], tag).toContain(values[0])
            expect(values.length === 0, tag).toBe(reasoning === 'default')
            const wire = JSON.stringify(values)
            expect(used.has(wire), tag).toBe(false)
            used.add(wire)
          }
        }
      }
    } finally {
      await gateway.close()
    }
  }, 45_000)
  it.each([
    [
      'anthropic-messages',
      'claude-sonnet-4-6',
      'medium',
      { thinking: { type: 'adaptive' }, output_config: { effort: 'medium' } }
    ],
    [
      'anthropic-messages',
      'claude-haiku-4-5',
      'medium',
      { thinking: { type: 'enabled', budget_tokens: 4096 } }
    ],
    [
      'anthropic-messages',
      'claude-haiku-4-5',
      'high',
      { thinking: { type: 'enabled', budget_tokens: 16384 } }
    ],
    ['mistral-conversations', 'magistral-medium-latest', 'off', { reasoning_effort: 'none' }],
    ['openai-responses', 'gpt-5.2', 'xhigh', { reasoning: { effort: 'xhigh' } }],
    [
      'google-generative-ai',
      'gemma-4-31b-it',
      'minimal',
      { generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' } } }
    ]
  ] as const)('%s / %s / %s 按模型原生格式发出', async (protocol, model, reasoning, expected) => {
    const gateway = await protocolServer()
    try {
      gateway.select(protocol, () => ({ text: 'OK' }))
      const config = { protocol, model, reasoning, baseUrl: gateway.origin }
      await runPi({ config, systemPrompt: 'test', prompt: 'test' })
      expect(gateway.calls).toHaveLength(1)
      expect(gateway.calls[0].body).toMatchObject(expected)
    } finally {
      await gateway.close()
    }
  })

  it('已知模型的无效等级在发送前被拒绝，不默认改用其它强度', async () => {
    const gateway = await protocolServer()
    try {
      const config = {
        protocol: 'google-vertex',
        model: 'gemini-3.1-pro-preview',
        reasoning: 'off',
        baseUrl: gateway.origin
      } as const
      await expect(runPi({ config, systemPrompt: 'test', prompt: 'test' })).rejects.toMatchObject({
        code: 'REASONING'
      })
      expect(gateway.calls).toHaveLength(0)
    } finally {
      await gateway.close()
    }
  })
})
