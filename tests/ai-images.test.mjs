import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runPi } from '../out/main/pi-adapter.js'

// 使用生产构建中的 Pi 序列化器，只在最后的 HTTP 边界替换响应。
const data = readFileSync(new URL('../resources/icon.png', import.meta.url)).toString('base64')
const image = { mimeType: 'image/png', data }
const config = {
  baseUrl: 'http://127.0.0.1:31234',
  model: 'vision-test',
  // 让测试密钥与图片前缀重合，确保文本脱敏不会改写图片内容。
  apiKey: data.slice(0, 6),
  streamRetries: 0
}
const prompt = '请分析图标'
const options = { systemPrompt: 'Test', prompt, images: [image] }

for (const protocol of [
  'openai-completions',
  'openai-responses',
  'azure-openai-responses',
  'anthropic-messages',
  'google-generative-ai',
  'google-vertex',
  'mistral-conversations',
  'pi-messages'
]) {
  test(`${protocol} 正确传递图片并提示不兼容的网关`, async (t) => {
    let body
    t.mock.method(globalThis, 'fetch', async (_, init) => {
      body = Buffer.from(init.body).toString('utf8')
      return Response.json({ error: { message: 'Unsupported image input' } }, { status: 400 })
    })
    await assert.rejects(runPi({ ...options, config: { ...config, protocol } }), {
      code: 'IMAGE_REQUEST'
    })
    assert.ok(body.includes(prompt))
    assert.ok(body.includes(image.mimeType))
    assert.ok(body.includes(data))
  })
}

test('已知纯文本模型在发请求前拒绝图片', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('不应发送图片'))
  const model = { ...config, protocol: 'mistral-conversations', model: 'codestral-latest' }
  await assert.rejects(runPi({ ...options, config: model }), { code: 'VISION' })
  assert.equal(fetch.mock.callCount(), 0)
})

test('Chat Completions 重试保留图文内容，普通消息仍为字符串', async (t) => {
  const sent = []
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const payload = JSON.parse(Buffer.from(init.body).toString('utf8'))
    sent.push(payload.messages.at(-1).content)
    if (sent.length === 1) return new Response(null, { status: 503 })
    const event = { choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] }
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' }
    })
  })
  const result = await runPi({ ...options, config: { ...config, streamRetries: 1 } })
  assert.equal(result.text, 'OK')
  assert.equal(sent[0][0].text, prompt)
  assert.ok(sent[0][1].image_url.url === `data:image/png;base64,${data}`)
  assert.deepEqual(sent[1], sent[0])
  await runPi({ config, systemPrompt: 'Test', prompt: '纯文本' })
  assert.equal(sent[2], '纯文本')
})
