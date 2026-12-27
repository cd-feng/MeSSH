import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { memory, withDesktop } from './ai-smoke/desktop.mjs'
import { startModel } from './ai-smoke/model.mjs'

// 在 Electron 主进程中加载构建后的入口和延迟分块，覆盖 app.asar 内的模块解析。
const { values } = parseArgs({ options: { executable: { type: 'string' } } })
const server = await startModel((body, index) => {
  assert.equal(body.model, 'messh-test')
  if (index === 0) return 'OK'
  if (index === 1) {
    assert.equal(body.tools[0].function.name, 'check_connection')
    return { tool: 'check_connection', args: { action: 'ping' } }
  }
  assert.equal(body.messages.at(-1)?.role, 'tool')
  assert.match(JSON.stringify(body.messages.at(-1)?.content), /pong/)
  return 'OK'
})
try {
  await withDesktop(values.executable, async ({ app }) => {
    const result = await app.evaluate(
      async ({ app }, config) => {
        const { join } = process.getBuiltinModule('node:path')
        const { createRequire } = process.getBuiltinModule('node:module')
        const local = createRequire(join(app.getAppPath(), 'package.json'))
        const { testPi, listPiModels } = local('./out/main/pi-adapter.js')
        const models = await listPiModels(config)
        const report = await testPi(config)
        return { models, report }
      },
      { baseUrl: server.baseUrl, model: server.model }
    )
    assert.deepEqual(result.models, [server.model])
    assert.equal(result.report.text, true)
    assert.equal(result.report.tools, true)
    assert.equal(server.requests.length, 3)
    console.log('[pi] 主进程模型列表、文本、工具分片及回传通过', await memory(app))
  })
} finally {
  await server.close()
}
