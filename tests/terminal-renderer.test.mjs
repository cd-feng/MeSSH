import test from 'node:test'
import assert from 'node:assert/strict'
import { loadWeb } from './load-web.mjs'

const { startGpuRenderer } = loadWeb('src/renderer/src/components/Terminal/terminal-renderer.ts')

function createMockCanvas({ rendererName = 'Apple M3 Pro', linkLayer = false } = {}) {
  let lost = false
  let loseContextCalls = 0
  let removed = false
  const listeners = new Map()
  const gl = {
    drawingBufferWidth: 800,
    drawingBufferHeight: 600,
    isContextLost: () => lost,
    getExtension: (name) => {
      if (name === 'WEBGL_debug_renderer_info') return { UNMASKED_RENDERER_WEBGL: 0x9246 }
      if (name === 'WEBGL_lose_context') {
        return {
          loseContext: () => {
            loseContextCalls++
            lost = true
          }
        }
      }
      return null
    },
    getParameter: (param) => (param === 0x9246 ? rendererName : null)
  }

  return {
    classList: { contains: (cls) => linkLayer && cls === 'xterm-link-layer' },
    getContext: (kind) => (kind === 'webgl2' ? gl : null),
    addEventListener: (event, handler) => {
      listeners.set(event, handler)
    },
    removeEventListener: (event) => {
      listeners.delete(event)
    },
    remove: () => {
      removed = true
    },
    get loseContextCalls() {
      return loseContextCalls
    },
    get removed() {
      return removed
    }
  }
}

function createMockTerminal() {
  const canvases = []
  let onRenderListener
  const terminal = {
    rows: 24,
    element: {
      querySelectorAll: () => canvases.filter((c) => !c.removed),
      querySelector: () =>
        canvases.find((c) => !c.removed && !c.classList.contains('xterm-link-layer')) ?? null
    },
    loadAddon: (addon) => addon.activate(terminal),
    onRender: (listener) => {
      onRenderListener = listener
      return {
        dispose: () => {
          onRenderListener = undefined
        }
      }
    },
    refresh: () => {
      onRenderListener?.()
    },
    canvases
  }
  return terminal
}

test('releases WebGL2 context via WEBGL_lose_context on dispose', async () => {
  const terminal = createMockTerminal()
  const canvas = createMockCanvas()
  const displays = []
  let addonDisposed = false

  const controller = startGpuRenderer(
    terminal,
    () => ({
      activate: () => {
        terminal.canvases.push(canvas)
      },
      onContextLoss: () => ({ dispose: () => {} }),
      dispose: () => {
        addonDisposed = true
        canvas.remove()
      }
    }),
    {
      getStatus: async () => 'enabled',
      onStatus: () => () => {}
    },
    (display) => displays.push(display)
  )

  await Promise.resolve()
  assert.equal(displays.at(-1)?.state, 'hardware')

  controller.dispose()
  assert.equal(addonDisposed, true)
  assert.equal(canvas.loseContextCalls, 1)
})

test('cleans up orphaned canvases left behind when loadAddon throws partway through', () => {
  const terminal = createMockTerminal()
  const orphan = createMockCanvas()
  const displays = []

  const origWarn = console.warn
  console.warn = () => {}
  let controller
  try {
    controller = startGpuRenderer(
      terminal,
      () => ({
        activate: () => {
          terminal.canvases.push(orphan)
          throw new Error('value must not be falsy')
        },
        onContextLoss: () => ({ dispose: () => {} }),
        dispose: () => {}
      }),
      {
        getStatus: async () => 'enabled',
        onStatus: () => () => {}
      },
      (display) => displays.push(display)
    )
  } finally {
    console.warn = origWarn
  }

  assert.equal(orphan.removed, true)
  assert.equal(displays.at(-1)?.state, 'compatibility')
  controller.dispose()
})

test('surfaces main-process webgl-disabled reason instead of generic mount error', async () => {
  const terminal = createMockTerminal()
  const displays = []
  let pushStatus

  const origWarn = console.warn
  console.warn = () => {}
  let controller
  try {
    controller = startGpuRenderer(
      terminal,
      () => ({
        activate: () => {
          throw new Error('WebGL2 not supported null')
        },
        onContextLoss: () => ({ dispose: () => {} }),
        dispose: () => {}
      }),
      {
        getStatus: async () => 'webgl-disabled',
        onStatus: (cb) => {
          pushStatus = cb
          return () => {}
        }
      },
      (display) => displays.push(display)
    )
  } finally {
    console.warn = origWarn
  }

  await Promise.resolve()
  assert.equal(displays.at(-1)?.state, 'compatibility')
  assert.equal(displays.at(-1)?.reason, '系统未启用 WebGL 硬件加速')

  pushStatus?.('compositing-disabled')
  assert.equal(displays.at(-1)?.reason, '系统未启用 GPU 合成')

  controller.dispose()
})
