/* eslint-disable @typescript-eslint/explicit-function-return-type -- 隔离网关供桌面测试和打包验证复用。 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'

const model = 'messh-test'
const host = '127.0.0.1'

// Windows 可将动态端口范围设置在 1024–15000。即使 listen(0) 成功，
// Node/Chromium 的 Fetch 也会在发出请求前拦截这些端口（例如 3659）。
// https://fetch.spec.whatwg.org/#port-blocking（另含 Undici 拦截的 6679）
const blocked = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080
])

/** 仅为本机 HTTP 夹具选择端口，真实的监听、请求和响应错误全部原样上报。 */
export async function listenModel(server) {
  for (let attempt = 0; attempt < 16; attempt++) {
    server.listen(0, host)
    await once(server, 'listening')
    const { port, address } = server.address()
    assert.equal(address, host)
    if (port >= 1024 && !blocked.has(port)) return `http://${host}:${port}`
    const closed = once(server, 'close')
    server.close()
    await closed
  }
  throw new Error('无法为本机模型夹具分配 Fetch 支持的临时端口')
}

/** reply(body, index, signal) 返回文本、异步文本片段或 {tool, args}。 */
export async function startModel(reply, { apiKey } = {}) {
  const requests = []
  const errors = []
  let lists = 0
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== (apiKey ? 'Bearer ' + apiKey : undefined)) {
      errors.push(new Error('模型请求与测试配置的授权方式不匹配'))
      response.writeHead(401).end()
      return
    }
    if (request.method === 'GET' && request.url === '/v1/models') {
      lists++
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model' }] }))
      return
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    try {
      let raw = ''
      request.setEncoding('utf8')
      for await (const chunk of request) {
        raw += chunk
        if (raw.length > 1_000_000) throw new Error('模拟网关请求体过大')
      }
      const body = JSON.parse(raw)
      const index = requests.push(body) - 1
      assert.equal(body.stream, true)
      if (apiKey) assert.ok(!raw.includes(apiKey), '密钥出现在请求体中')
      const controller = new AbortController()
      response.once('close', () => {
        if (!response.writableEnded) controller.abort()
      })
      const value = await reply(body, index, controller.signal)
      if (response.destroyed) return
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const part = (delta, finish = null) => {
        const event = {
          id: 'chatcmpl-smoke-' + index,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [{ index: 0, delta, finish_reason: finish }]
        }
        response.write('data: ' + JSON.stringify(event) + '\n\n')
      }
      part({ role: 'assistant' })
      if (typeof value === 'string' || value?.[Symbol.asyncIterator]) {
        for await (const text of typeof value === 'string' ? [value] : value) {
          if (response.destroyed) return
          part({ content: text })
        }
        part({}, 'stop')
      } else {
        assert.equal(typeof value.tool, 'string')
        const args = JSON.stringify(value.args)
        part({
          tool_calls: [
            {
              index: 0,
              id: 'call_smoke_' + index,
              type: 'function',
              function: { name: value.tool, arguments: args.slice(0, 1) }
            }
          ]
        })
        part({ tool_calls: [{ index: 0, function: { arguments: args.slice(1) } }] })
        part({}, 'tool_calls')
      }
      response.end('data: [DONE]\n\n')
    } catch (error) {
      errors.push(error)
      if (!response.headersSent) response.writeHead(400)
      response.end()
    }
  })
  const origin = await listenModel(server)
  return {
    baseUrl: origin + '/v1',
    model,
    requests,
    get lists() {
      return lists
    },
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
      if (errors.length) throw errors[0]
    }
  }
}
