import { mkdirSync } from 'node:fs'
import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'

// esbuild 通过临时文件传递大块代码。Windows 上低完整性进程可能无法删除
// Node 在系统临时目录创建的文件，构建时改用项目缓存，启动 Electron 前恢复。
function windowsBuildTemp(): Plugin {
  let previousTemp: string | undefined
  return {
    name: 'messh:windows-build-temp',
    apply: (_, { command }) => process.platform === 'win32' && command === 'build',
    buildStart() {
      previousTemp = process.env.TEMP
      const dir = resolve(this.environment.config.cacheDir, 'esbuild')
      mkdirSync(dir, { recursive: true })
      process.env.TEMP = dir
    },
    closeBundle() {
      if (previousTemp === undefined) delete process.env.TEMP
      else process.env.TEMP = previousTemp
    }
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      // electron-vite 5 的默认版本映射止于 Electron 39。
      target: 'node24',
      rollupOptions: {
        external: ['ssh2']
      }
    }
  },
  preload: {
    build: { target: 'node24' },
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    build: { target: 'chrome152' },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [react(), windowsBuildTemp()]
  }
})
