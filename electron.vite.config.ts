import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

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
    plugins: [react()]
  }
})
