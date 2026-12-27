/* eslint-disable @typescript-eslint/explicit-function-return-type -- 显式启用的本地真实模型验收。 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { listenModel } from './model.mjs'
import { waitForState } from './scenario.mjs'

// 只连操作者指定的本机测试服务。转发原始请求和响应字节，保留出站检查，绝不代模型生成工具参数。
async function observeLocalModel() {
  const port = Number(process.env.MESSH_TEST_MODEL_PORT)
  const model = process.env.MESSH_TEST_MODEL_ID
  const protocol = process.env.MESSH_TEST_MODEL_PROTOCOL ?? 'openai-completions'
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, '请设置 MESSH_TEST_MODEL_PORT')
  assert.ok(model, '请设置 MESSH_TEST_MODEL_ID')
  const routes = {
    'openai-completions': '/v1/chat/completions',
    'openai-responses': '/v1/responses',
    'anthropic-messages': '/v1/messages'
  }
  assert.ok(Object.hasOwn(routes, protocol))
  const requests = []
  const errors = []
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST')
      assert.equal(request.url.split('?')[0], routes[protocol])
      const chunks = []
      for await (const data of request) chunks.push(data)
      const body = Buffer.concat(chunks)
      const payload = JSON.parse(body.toString())
      assert.equal(payload.model, model)
      requests.push(payload)
      const headers = new Headers({
        'Content-Type': 'application/json',
        Accept: 'text/event-stream'
      })
      if (request.headers['anthropic-version'])
        headers.set('anthropic-version', request.headers['anthropic-version'])
      const upstream = await fetch('http://127.0.0.1:' + port + routes[protocol], {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(65_000)
      })
      assert.equal(upstream.status, 200, '本地测试接口请求失败')
      response.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') })
      await pipeline(upstream.body, response)
    } catch (error) {
      errors.push(error)
      if (!response.headersSent) response.writeHead(502)
      response.end()
    }
  })
  const origin = await listenModel(server)
  return {
    requests,
    model,
    protocol,
    baseUrl: origin + (protocol === 'anthropic-messages' ? '' : '/v1'),
    async close() {
      await new Promise((done) => {
        server.close(done)
        server.closeAllConnections()
      })
      if (errors.length) throw errors[0]
    }
  }
}

export async function withLiveModel({ page }, test) {
  const gateway = await observeLocalModel()
  const { baseUrl, model, protocol, requests } = gateway
  const state = () => page.evaluate(() => window.api.ai.getState())
  const panel = page.locator('.ai-panel')
  const card = panel.locator('.ai-approval')
  let started = 0
  const timeout = 130_000
  try {
    const result = await page.evaluate(
      async ({ baseUrl, model, protocol }) => {
        const { revision } = await window.api.ai.getConfig()
        const config = {
          baseUrl,
          model,
          protocol,
          enabled: true,
          auth: 'none',
          mode: 'confirm',
          reasoning: 'default',
          allowInsecureHttp: false,
          revision
        }
        const result = await window.api.ai.testConfig(config)
        if (result.tools) await window.api.ai.saveConfig(config)
        return result
      },
      { baseUrl, model, protocol }
    )
    assert.ok(result.text && result.tools, '本地模型未通过连接与工具调用测试')
    console.log('[local-model]', protocol, model, '连接测试通过')
    await page
      .locator('.session-tools')
      .getByRole('button', { name: 'AI 助手', exact: true })
      .click()
    await panel.waitFor()
    async function send(text) {
      assert.ok(!(await state()).run)
      started = performance.now()
      await panel.getByRole('textbox', { name: '发给 AI 助手' }).fill(text)
      await panel.getByRole('button', { name: '发送', exact: true }).click()
      await panel.locator('.ai-message-user').filter({ hasText: text }).last().waitFor()
    }
    async function decide(expectedText, { title, confirmText, step, detail } = {}) {
      const { run, conversations } = await waitForState(
        page,
        (s) => !s.run || s.run.approval,
        timeout
      )
      const pending = run?.approval
      assert.ok(pending, '模型未提出预期的操作')
      const last = conversations[0].entries.at(-1)
      assert.equal(last.kind, 'step')
      assert.equal(last.status, 'running')
      assert.equal(last.tool + '.' + last.action, step)
      assert.equal(pending.title, title)
      if (confirmText) assert.equal(pending.confirmText, confirmText)
      if (detail) assert.equal(pending.detail, detail)
      assert.match(await card.innerText(), expectedText)
      await card.locator('.ai-primary').click()
      await waitForState(page, (s) => s.run?.approval?.id !== pending.id)
    }
    async function finish(expected) {
      const { run, conversations } = await waitForState(
        page,
        (s) => !s.run || s.run.approval,
        timeout
      )
      assert.ok(!run, '模型发起了额外审批')
      const entries = conversations[0].entries
      const turn = entries.slice(entries.findLastIndex((item) => item.role === 'user') + 1)
      const steps = turn.filter((item) => item.kind === 'step')
      const completed = steps
        .filter((item) => item.status === 'ok')
        .map((item) => item.tool + '.' + item.action)
      for (const action of expected) assert.ok(completed.includes(action), '未完成 ' + action)
      assert.equal(turn.at(-1).role, 'assistant')
      const answer = turn.at(-1).text
      assert.ok(answer.trim())
      await panel.locator('.ai-message-assistant').last().waitFor()
      console.log(
        '[local-model]',
        completed.join(' → '),
        Math.round(performance.now() - started),
        'ms'
      )
      return answer
    }
    await test({ send, decide, finish, panel, card, requests, timeout })
    console.log('[local-model]', requests.length, '次本地推理请求')
  } catch (error) {
    const { run, conversations } = await state()
    if (run) await page.evaluate((id) => window.api.ai.control(id, 'cancel'), run.id)
    const trace = conversations[0]?.entries
      .slice(-12)
      .map((item) =>
        item.kind === 'step'
          ? [item.tool, item.action, item.status, item.summary]
          : item.role === 'notice'
            ? item.text
            : item.role
      )
    console.error('[local-model] 测试步骤', JSON.stringify(trace))
    const turns = requests.flatMap((request) =>
      (request.messages ?? []).slice(-2).flatMap((message) => {
        if (message.role !== 'assistant') return []
        return (message.tool_calls ?? []).map(({ function: call }) => {
          const args = JSON.parse(call.arguments)
          return [call.name, args.action, Object.keys(args)]
        })
      })
    )
    console.error('[local-model] 近期工具与字段名', JSON.stringify(turns.slice(-10)))
    throw error
  } finally {
    await gateway.close()
  }
}
