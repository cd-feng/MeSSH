import { buildSync } from 'esbuild'
import { createRequire, registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

// 以主进程的目标版本在内存中构建测试入口，避免为测试增加生产导出或改写 out。
export function loadWeb(entry) {
  const file = fileURLToPath(new URL('../' + entry, import.meta.url))
  const bundle = buildSync({
    entryPoints: [file],
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    bundle: true,
    // 工作线程与应用使用同一个生产构建入口。
    define: { __dirname: JSON.stringify(fileURLToPath(new URL('../out/main/', import.meta.url))) },
    external: ['electron', 'ssh2', 'canvas'],
    write: false
  })
  const hook = registerHooks({
    load(url, context, next) {
      if (url.startsWith('file:') && fileURLToPath(url) === file) {
        return { format: 'commonjs', source: bundle.outputFiles[0].text, shortCircuit: true }
      }
      return next(url, context)
    }
  })
  try {
    return require(file)
  } finally {
    hook.deregister()
  }
}
