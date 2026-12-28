import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_AI_CONFIG, type AiConfigView } from '../../../../shared/ai'
import { AiSettingsSection } from './AiSettingsSection'
import {
  aiChange,
  aiChanged,
  aiFailure,
  aiIssue,
  canKeepKey,
  editAiDraft,
  needsHttpConsent,
  startAiDraft,
  testSummary
} from './ai-settings'

const saved: AiConfigView = {
  ...DEFAULT_AI_CONFIG,
  enabled: true,
  baseUrl: 'https://gateway.example/proxy/v1',
  model: 'sample-1',
  hasKey: true,
  revision: 3
}

describe('AI 设置草稿', () => {
  it('仅对已知型号限制档位，切换型号或协议后不沿用旧目录，能力信息不写入配置', () => {
    const draft = { ...startAiDraft(saved), levels: ['default', 'high'] as ('default' | 'high')[] }
    const rejected = editAiDraft(draft, { reasoning: 'max' })
    expect(aiIssue(rejected, 'save')).toMatch(/推理等级/)
    expect(aiIssue(rejected, 'test')).toMatch(/推理等级/)
    expect(aiIssue(rejected, 'list')).toBeUndefined()
    expect(aiIssue(editAiDraft(rejected, { enabled: false }), 'save')).toBeUndefined()
    expect(aiChange(rejected)).not.toHaveProperty('levels')
    expect(aiIssue(editAiDraft(rejected, { reasoning: 'high' }), 'test')).toBeUndefined()
    expect(editAiDraft(rejected, { model: 'local-alias' }).levels).toBeUndefined()
    expect(editAiDraft(rejected, { protocol: 'openai-responses' }).levels).toBeUndefined()
  })
  it('协议是单独的可保存字段，切换到其它服务协议会清空草稿密钥', () => {
    const draft = startAiDraft(saved)
    const responses = editAiDraft(draft, { protocol: 'openai-responses' })
    expect(aiChanged(responses)).toBe(true)
    expect(canKeepKey(responses)).toBe(true)
    expect(aiChange(responses).protocol).toBe('openai-responses')
    const temporary = editAiDraft(draft, { apiKey: 'temporary' })
    const gemini = editAiDraft(temporary, { protocol: 'google-generative-ai' })
    expect(canKeepKey(gemini)).toBe(false)
    expect(gemini.value.apiKey).toBeUndefined()
    expect(aiIssue(gemini, 'save')).toMatch(/协议/)
  })
  it('初始不启用，未配置时不能测试，可以先拉取模型再测试临时草稿', () => {
    const initial = startAiDraft(DEFAULT_AI_CONFIG)
    expect(aiChanged(initial)).toBe(false)
    expect(aiIssue(initial, 'test')).toContain('接口地址')
    const keyless = editAiDraft(initial, { baseUrl: 'http://localhost:11434/v1', auth: 'none' })
    expect(aiIssue(keyless, 'list')).toBeUndefined()
    expect(aiIssue(keyless, 'test')).toContain('模型 ID')
    const ready = editAiDraft(keyless, { model: 'manual-id ' })
    expect(aiIssue(ready, 'test')).toBeUndefined()
    expect(aiChange(ready)).toMatchObject({ enabled: false, model: 'manual-id', auth: 'none' })
    expect(aiChange(ready)).not.toHaveProperty('apiKey')
  })

  it('变更模型、执行方式和推理等级均可保存，不回填已存密钥', () => {
    const initial = startAiDraft(saved)
    expect(aiChanged(initial)).toBe(false)
    for (const patch of [
      { model: 'model-2' },
      { mode: 'full' },
      { confirmCommands: ['rm', 'sudo'] },
      { reasoning: 'off' },
      { enabled: false }
    ] as const) {
      const draft = editAiDraft(initial, patch as Partial<typeof initial.value>)
      expect(aiChanged(draft)).toBe(true)
      expect(aiIssue(draft, 'save')).toBeUndefined()
      expect(aiChange(draft)).toMatchObject({ ...patch, revision: 3 })
      expect(aiChange(draft)).not.toHaveProperty('apiKey')
      expect(aiChange(draft)).not.toHaveProperty('hasKey')
    }
    expect(aiIssue(editAiDraft(initial, { confirmCommands: ['rm -rf'] }), 'save')).toContain(
      '受限命令'
    )
    const canonical = editAiDraft(initial, { baseUrl: saved.baseUrl + '/chat/completions/' })
    expect(canKeepKey(canonical)).toBe(true)
    expect(aiIssue(canonical, 'test')).toBeUndefined()
  })

  it('切换主机、接口前缀或端口都移除临时密钥，必须明确选择替换或清除', () => {
    const newKey = editAiDraft(startAiDraft(saved), { apiKey: 'sample-new-key' })
    for (const baseUrl of [
      'https://elsewhere.example/v1',
      'https://gateway.example:4000/proxy/v1',
      'https://gateway.example/v2'
    ]) {
      const next = editAiDraft(newKey, { baseUrl, enabled: false })
      expect(canKeepKey(next)).toBe(false)
      expect(aiChange(next)).not.toHaveProperty('apiKey')
      for (const action of ['list', 'test', 'save'] as const)
        expect(aiIssue(next, action)).toContain('原 API Key')
      const fresh = editAiDraft(next, { apiKey: 'new-endpoint-key' })
      expect(aiIssue(fresh, 'test')).toBeUndefined()
      expect(aiChange(fresh).apiKey).toBe('new-endpoint-key')
    }
  })

  it('显式清除会停用助手，空白替换可以恢复原密钥，切换无密钥不会将密钥发给服务', () => {
    const savedDraft = startAiDraft(saved)
    const removed = editAiDraft(savedDraft, { apiKey: null })
    expect(aiChange(removed)).toMatchObject({ enabled: false, apiKey: null })
    expect(aiIssue(removed, 'save')).toBeUndefined()
    expect(aiIssue(removed, 'test')).toContain('API Key')
    const typed = editAiDraft(savedDraft, { apiKey: 'draft' })
    expect(aiChanged(editAiDraft(typed, { apiKey: '' }))).toBe(false)
    const keyless = editAiDraft(typed, { auth: 'none' })
    expect(aiChange(keyless)).toMatchObject({ enabled: true, auth: 'none', apiKey: null })
    expect(aiIssue(keyless, 'test')).toBeUndefined()
  })

  it('本机回环可用 HTTP，其他服务必须重新明确允许明文传输', () => {
    for (const host of ['localhost', '127.0.0.1', '[::1]'])
      expect(needsHttpConsent(`http://${host}:8080/v1`)).toBe(false)
    const insecure = editAiDraft(startAiDraft(DEFAULT_AI_CONFIG), {
      baseUrl: 'http://gateway.example/v1',
      auth: 'none'
    })
    expect(aiIssue(insecure, 'list')).toContain('明文')
    const allowed = editAiDraft(insecure, { allowInsecureHttp: true })
    expect(aiIssue(allowed, 'list')).toBeUndefined()
    expect(
      editAiDraft(allowed, { baseUrl: 'http://another.example/v1' }).value.allowInsecureHttp
    ).toBe(false)
  })

  it('非法地址、查询令牌、敏感参数与控制字符不发往网关', () => {
    const base = startAiDraft(DEFAULT_AI_CONFIG)
    for (const baseUrl of [
      'file:///tmp',
      'https://user:test@gateway.example/v1',
      'https://gateway.example/v1?key=sample',
      'https://gateway.example/v1#test',
      'http://\nlocalhost/v1'
    ]) {
      expect(aiIssue(editAiDraft(base, { baseUrl, auth: 'none' }), 'list')).toBeTruthy()
    }
    expect(aiIssue(editAiDraft(startAiDraft(saved), { apiKey: 'bad key' }), 'test')).toContain(
      'API Key'
    )
  })

  it('测试结果区分工具和推理能力，消息不回显可能包含密钥的网关原文', () => {
    expect(testSummary({ text: true, tools: true, reasoning: null })).toContain('工具调用可用')
    expect(testSummary({ text: true, tools: false, reasoning: null })).toContain('工具调用不可用')
    expect(testSummary({ text: true, tools: true, reasoning: false })).toContain('不受支持')
    const message = aiFailure(new Error('HTTP 401: sample-private-value'))
    expect(message).toContain('认证失败')
    expect(message).not.toContain('sample-private-value')
  })

  it('已保存配置的密钥输入框始终为空，测试与保存入口分开', () => {
    const draft = startAiDraft(saved)
    const html = renderToStaticMarkup(
      createElement(AiSettingsSection, { draft, onChange: vi.fn(), onBusy: vi.fn() })
    )
    const field = html.match(/<input[^>]*id="settings-ai-key"[^>]*>/)?.[0] ?? ''
    expect(field).toContain('type="password"')
    expect(field).toContain('value=""')
    expect(field).toContain('已设置')
    for (const label of ['获取模型列表', '测试连接', '清除密钥', '模型 ID', '推理等级', '受限命令'])
      expect(html).toContain(label)
    expect(html).not.toContain('执行模式')
  })
})
