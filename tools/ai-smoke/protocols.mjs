/* eslint-disable @typescript-eslint/explicit-function-return-type -- 在真实窗口逐项核对协议路由。 */
import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { withDesktop } from './desktop.mjs'
import { fixtureModel, protocolServer, variants } from './pi-gateway.mjs'
import { waitForState } from './scenario.mjs'

const { values } = parseArgs({
  options: { executable: { type: 'string' }, screenshots: { type: 'string' } }
})
async function capture(page, name) {
  if (!values.screenshots) return
  mkdirSync(values.screenshots, { recursive: true })
  await page.screenshot({ path: join(values.screenshots, name + '.png'), animations: 'disabled' })
}

const gateway = await protocolServer()
try {
  await withDesktop(values.executable, async ({ page, app }) => {
    await page.locator('.session-tools').getByRole('button', { name: 'AI 助手' }).click()
    const panel = page.locator('.ai-panel')
    const settings = page.locator('.ai-settings')
    const select = settings.locator('.ant-select:has(#settings-ai-protocol)')
    const title = page.locator('.ai-settings-header')
    const route = settings.locator('.ai-settings-route')
    const result = settings.locator('.ai-settings-result')
    const input = panel.locator('textarea')
    const current = () => page.evaluate(() => window.api.ai.getConfig())
    const version = await app.evaluate(({ app }) => app.getVersion())
    for (const [index, [protocol, base, endpoint, header, models]] of variants.entries()) {
      await panel.getByRole('button', { name: 'AI 设置' }).click()
      await title.waitFor()
      await settings.evaluate(async (element) => {
        const transitions = element.closest('[role=dialog]')?.getAnimations() ?? []
        await Promise.allSettled(transitions.map((animation) => animation.finished))
      })
      await select.click()
      // Ant Design 入场时短暂缩放为零。关联当前控件的列表，避免帧间 :visible 瞬时读空。
      const popup = page.locator('.ant-select-dropdown:has(#settings-ai-protocol_list)')
      await popup
        .locator('.ai-protocol-option')
        .nth(variants.length - 1)
        .waitFor()
      assert.deepEqual(
        await popup.locator('.ai-protocol-option code').allTextContents(),
        variants.map(([id]) => id)
      )
      if (index === 0) await capture(page, 'protocol-menu')
      await popup.getByText(protocol, { exact: true }).click()
      await settings.getByLabel('接口地址', { exact: true }).fill(gateway.origin + base)
      await settings.getByRole('combobox', { name: '模型 ID', exact: true }).fill(fixtureModel)
      await page.keyboard.press('Tab')
      assert.ok((await route.innerText()).includes(endpoint), protocol + ' 路径未生效')
      gateway.select(protocol, (_, n) =>
        n === (models ? 3 : 2)
          ? { tool: { name: 'check_connection', args: { action: 'ping' } } }
          : { text: 'OK' }
      )
      const temporary = 'demo-' + index + '-key'
      const keyless = settings.getByLabel('无密钥', { exact: true })
      if (await keyless.isChecked()) await keyless.uncheck()
      await settings.getByLabel('API Key', { exact: true }).fill(temporary)
      const fetchButton = settings.getByRole('button', { name: '获取模型列表' })
      if (models) {
        await fetchButton.click()
        await result.filter({ hasText: '已获取 1 个模型' }).waitFor()
        assert.equal(gateway.calls[0].path.split('?')[0], base + models)
      } else assert.equal(await fetchButton.count(), 0)
      await settings.getByRole('button', { name: '测试连接' }).click()
      await result.filter({ hasText: '工具调用可用' }).waitFor({ timeout: 25000 })
      assert.equal(gateway.calls.length, models ? 4 : 3)
      assert.match(JSON.stringify(gateway.calls.at(-1).body), /pong/)
      for (const req of gateway.calls) {
        assert.ok(req.headers[header]?.includes(temporary))
        assert.ok(!req.path.includes(temporary))
        assert.ok(!JSON.stringify(req.body).includes(temporary))
        if (req.method === 'POST') assert.equal(req.path.split('?')[0], base + endpoint)
      }
      await keyless.check()
      const enable = settings.locator('#settings-ai-enabled')
      if ((await enable.getAttribute('aria-checked')) !== 'true') await enable.click()
      if (index === 1) await capture(page, 'protocol-responses')
      await page.locator('.settings-modal-footer-actions .ant-btn-primary').click()
      await settings.waitFor({ state: 'detached' })
      assert.equal((await current()).protocol, protocol)
      gateway.select(protocol, (_, n) =>
        n === 1
          ? { tool: { name: 'app', args: { action: 'state', include: ['version'] } } }
          : { text: '核对完成 ' + protocol }
      )
      await input.fill('查看应用版本')
      await panel.getByRole('button', { name: '发送', exact: true }).click()
      await panel.locator('.ai-message-assistant').filter({ hasText: protocol }).waitFor()
      await waitForState(page, (state) => !state.run)
      assert.equal(gateway.calls.length, 2)
      assert.ok(JSON.stringify(gateway.calls[1].body).includes(version))
      assert.ok(gateway.calls.every((req) => !req.headers[header]))
      assert.ok(
        gateway.calls.every((req) => !JSON.stringify(req.body).includes('demo-' + index + '-key'))
      )
      console.log('[protocol]', protocol, '配置、连接、工具调用与回传通过')
    }
    await page.reload()
    await page.locator('.home-welcome').waitFor()
    assert.equal((await current()).protocol, variants.at(-1)[0])
    await page.locator('.header-actions').getByRole('button', { name: '设置', exact: true }).click()
    await page.locator('.settings-nav-item').filter({ hasText: 'AI 助手' }).click()
    await select.click()
    await page.getByText('openai-responses', { exact: true }).click()
    const model = settings.getByRole('combobox', { name: '模型 ID', exact: true })
    const levels = settings.locator('.ant-select:has(#settings-ai-reasoning)')
    const visible = page.locator('.ant-select-dropdown:has(#settings-ai-reasoning_list)')
    await model.fill('gpt-5.2')
    await page.keyboard.press('Tab')
    await levels.click()
    await visible.getByText('很高', { exact: true }).waitFor()
    await visible.getByText('最高', { exact: true }).waitFor({ state: 'hidden' })
    await visible.getByText('高', { exact: true }).click()
    await model.fill('gpt-4o')
    await page.keyboard.press('Tab')
    const reset = settings.getByRole('button', { name: '改用跟随模型' })
    await reset.waitFor()
    await reset.click()
    await levels.click()
    await visible.getByText('跟随模型', { exact: true }).waitFor()
    assert.equal(await visible.locator('.ant-select-item-option').count(), 1)
    await page.keyboard.press('Escape')
    await model.fill('gateway-alias')
    await page.keyboard.press('Tab')
    await levels.click()
    await visible.getByText('最高', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    console.log('[protocol] 已知型号可选档位、切换型号后纠正不支持的等级、自定义别名通过')
    await page.locator('.settings-modal-footer-actions .ant-btn-default').click()
    await settings.waitFor({ state: 'detached' })
    assert.equal((await current()).protocol, variants.at(-1)[0])
    console.log('[protocol] 重启页面、取消修改保留原协议')
  })
} finally {
  await gateway.close()
}
