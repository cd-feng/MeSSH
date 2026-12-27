/* eslint-disable @typescript-eslint/explicit-function-return-type -- 直接由 Node 运行的隔离场景。 */
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { startModel } from './model.mjs'

export function call(tool, action, args = {}, expected = 'ok') {
  return { tool, args: { action, ...args }, expected }
}

export async function waitForState(page, condition, timeout = 15000) {
  const until = Date.now() + timeout
  do {
    const state = await page.evaluate(() => window.api.ai.getState())
    if (condition(state)) return state
    await delay(30)
  } while (Date.now() < until)
  assert.fail('等待 AI 状态超时')
}

/**
 * 每条自然语言指令对应一个脚本化模型，yield 请求一次工具调用。
 * 下一步只能从真实工具返回结果取得运行引用，不向应用注入执行结果。
 */
export async function withAssistant({ page }, test) {
  let current
  const invoked = new Set()
  const panel = page.locator('.ai-panel')
  const card = panel.locator('.ai-approval')
  const gateway = await startModel((body) => {
    assert.ok(current && !current.done, '模拟网关收到了额外请求')
    const message = body.messages.at(-1)
    let result
    if (current.pending) {
      const { tool, args, expected } = current.pending
      const name = tool + '.' + args.action
      assert.equal(message.role, 'tool', name)
      result = JSON.parse(message.content)
      assert.equal(result.status, expected, name + ' ' + result.summary)
      invoked.add(name)
    } else {
      assert.equal(message.role, 'user')
      assert.ok(JSON.stringify(message.content).includes(current.text))
    }
    const next = current.script.next(result)
    if (next.done) {
      current.done = true
      current.answer = next.value
      assert.equal(typeof current.answer, 'string')
      return current.answer
    }
    const { tool, args } = next.value
    const available = body.tools.find((item) => item.function.name === tool)
    assert.ok(available, '模型未收到工具 ' + tool)
    assert.ok(
      available.function.parameters.properties.action.enum.includes(args.action),
      tool + '.' + args.action
    )
    current.pending = next.value
    return { tool, args }
  })

  async function send(text, script) {
    assert.equal(current, undefined, '前一个任务尚未结束')
    current = { text, script: script(), done: false }
    await panel.getByRole('textbox', { name: '发给 AI 助手' }).fill(text)
    await panel.getByRole('button', { name: '发送', exact: true }).click()
    await panel.locator('.ai-message-user').filter({ hasText: text }).last().waitFor()
  }

  async function decide(expectedText, { accept = true, choose } = {}) {
    await card.waitFor()
    const previous = await page.evaluate(
      async () => (await window.api.ai.getState()).run?.approval?.id
    )
    assert.ok(previous)
    assert.match(await card.innerText(), expectedText)
    if (choose) {
      assert.ok(await card.locator('.ai-primary').isDisabled(), '同名目标不能默认代选')
      await card.locator('label').filter({ hasText: choose }).getByRole('radio').check()
    }
    if (accept) await card.locator('.ai-primary').click()
    else await card.getByRole('button', { name: '取消' }).click()
    await waitForState(page, (state) => state.run?.approval?.id !== previous)
  }

  async function finish() {
    await waitForState(page, (state) => !state.run)
    if (!current?.done) {
      const tail = await page.evaluate(async () =>
        (await window.api.ai.getState()).conversations[0].entries
          .slice(-4)
          .map((entry) =>
            entry.kind === 'step'
              ? [entry.tool, entry.action, entry.status, entry.exitCode, entry.summary]
              : entry.role === 'notice'
                ? entry.text
                : entry.role
          )
      )
      assert.fail('工具执行后模型未给出最终答复 ' + JSON.stringify(tail))
    }
    await panel
      .locator('.ai-message-assistant')
      .filter({ hasText: current.answer })
      .last()
      .waitFor()
    current = undefined
  }

  async function stopped(text) {
    await waitForState(page, (state) => !state.run)
    assert.ok(current && !current.done, '用户接管或停止后不应继续请求模型')
    await panel.getByText(text).last().waitFor()
    current = undefined
  }

  try {
    // 设置页本身由 chat.mjs 覆盖。场景测试通过正式接口配置临时、无密钥的回环服务。
    await page.evaluate(
      async ({ baseUrl, model }) => {
        const { revision } = await window.api.ai.getConfig()
        await window.api.ai.saveConfig({
          baseUrl,
          model,
          enabled: true,
          auth: 'none',
          mode: 'confirm',
          reasoning: 'default',
          allowInsecureHttp: false,
          revision
        })
      },
      { baseUrl: gateway.baseUrl, model: gateway.model }
    )
    await page
      .locator('.session-tools')
      .getByRole('button', { name: 'AI 助手', exact: true })
      .click()
    await panel.waitFor()
    await test({ send, decide, finish, stopped, invoked, panel, card, requests: gateway.requests })
    assert.equal(current, undefined)
  } finally {
    await gateway.close()
  }
}
