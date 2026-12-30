import { mkdirSync } from 'node:fs'
import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'

// 部分编辑器终端会继承此变量。须在 electron-vite 启动子进程前清除，否则 Electron 只运行 Node.js。
delete process.env.ELECTRON_RUN_AS_NODE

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
    plugins: [externalizeDepsPlugin(), windowsBuildTemp()],
    // 文本解析不需要原生 canvas。开发模式下 Vite 会提前抛出缺失可选依赖的异常，直接使用 linkedom 自带的替代实现。
    resolve: { alias: { canvas: resolve('node_modules/linkedom/commonjs/canvas-shim.cjs') } },
    build: {
      // electron-vite 5 的默认版本映射止于 Electron 39。
      target: 'node24',
      license: { fileName: 'bundled-licenses.md' },
      // Turndown 的 ESM 入口用 require 加载 DOM 适配器，必须一并打包进 ASAR；
      // 忽略 ws 的可选原生 peer 依赖，避免 Vite 生成顶层 throw 桩导致 Google 协议加载失败。
      commonjsOptions: {
        transformMixedEsModules: true,
        ignore: ['bufferutil', 'utf-8-validate']
      },
      // Pi 仅发布 ESM。单独编译用到的适配器和协议，按需加载，避免打入其他厂商的 SDK。
      lib: {
        entry: {
          index: resolve('src/main/index.ts'),
          'pi-adapter': resolve('src/main/ai/pi-adapter.ts'),
          'web-parser': resolve('src/main/ai/web/parser-worker.ts')
        }
      },
      rollupOptions: {
        external: ['ssh2'],
        output: { entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js' }
      }
    }
  },
  preload: {
    build: { target: 'node24' },
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    build: { target: 'chrome152' },
    // 旧缓存中没有这个子入口时，按需预打包会在首屏加载中途切换 React 模块版本。
    optimizeDeps: { include: ['zustand/react/shallow'] },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [react(), windowsBuildTemp()]
  }
})
