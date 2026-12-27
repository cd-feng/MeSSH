/* eslint-disable @typescript-eslint/explicit-function-return-type -- 在独立 Node 入口中读取本机协议定义。 */
import { readFileSync } from 'node:fs'
import ts from 'typescript'

const sources = {
  terminal: new URL('../../src/main/services/terminal-commands.ts', import.meta.url),
  docker: new URL('../../src/main/ai/tools/docker-protocol.ts', import.meta.url)
}

/** 只读取仓库内固定模块，避免测试协议与生产代码漂移。 */
export async function loadProtocol(name) {
  const { outputText } = ts.transpileModule(readFileSync(sources[name], 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 }
  })
  return import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'))
}
