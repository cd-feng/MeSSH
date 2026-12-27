/* eslint-disable @typescript-eslint/explicit-function-return-type -- 仅在指定本机推理端口后运行。 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { withDesktop } from './desktop.mjs'
import { withLiveModel } from './live-model.mjs'

const { values } = parseArgs({
  options: { executable: { type: 'string' }, screenshots: { type: 'string' } }
})

await withDesktop(values.executable, async (desktop) =>
  withLiveModel(desktop, async (ai) => {
    const { page, app } = desktop
    const version = await app.evaluate(({ app }) => app.getVersion())
    const stored = () => page.evaluate(() => window.api.store.getConnections())
    assert.deepEqual(await stored(), [])
    await ai.send('帮我查一下当前 MeSSH 应用的版本号。请实际查询并只回复版本号。')
    const answer = await ai.finish(['app.state'])
    assert.ok(answer.includes(version), '模型回答与实际版本不一致')

    await ai.send(
      '在默认分组新建一个名为「杭州测试机」的 SSH 会话，地址 127.0.0.1，端口 2222。只保存，不连接。'
    )
    await ai.decide(/杭州测试机/, {
      step: 'sessions.create',
      title: '新建会话',
      confirmText: '保存',
      detail: '会话　杭州测试机\n地址　127.0.0.1\n端口　2222\n分组　默认分组'
    })
    await ai.finish(['sessions.create'])
    const rows = await stored()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].name, '杭州测试机')
    assert.equal(rows[0].host, '127.0.0.1')
    assert.equal(rows[0].port, 2222)
    await ai.send('把刚才新建的会话改名为「杭州开发机」，保留其余配置，不连接。')
    await ai.decide(/杭州开发机/, {
      step: 'sessions.update',
      title: '编辑会话',
      confirmText: '保存',
      detail: '默认分组 / 杭州测试机 · 127.0.0.1:2222\n会话　杭州测试机 → 杭州开发机'
    })
    await ai.finish(['sessions.update'])
    assert.deepEqual(await stored(), [{ ...rows[0], name: '杭州开发机' }])
    await ai.send('删除刚才改名的「杭州开发机」本地会话配置。')
    await ai.decide(/杭州开发机/, { step: 'sessions.delete', title: '删除已保存的会话' })
    await ai.finish(['sessions.delete'])
    assert.deepEqual(await stored(), [])
    if (values.screenshots) {
      mkdirSync(values.screenshots, { recursive: true })
      await page.screenshot({ path: join(values.screenshots, 'model-catalog.png') })
    }
  })
)
