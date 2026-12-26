import { describe, expect, it } from 'vitest'
import { getTerminalShortcutAction, shouldPreventRendererReload } from './terminal-shortcuts'

describe('getTerminalShortcutAction', () => {
  it.each([
    [{ key: 't', metaKey: true, ctrlKey: false, shiftKey: false, isMac: true }, 'newTab'],
    [{ key: 'w', metaKey: true, ctrlKey: false, shiftKey: false, isMac: true }, 'closeTab'],
    [{ key: 'f', metaKey: true, ctrlKey: false, shiftKey: true, isMac: true }, 'search'],
    [{ key: 't', metaKey: false, ctrlKey: true, shiftKey: true, isMac: false }, 'newTab'],
    [{ key: 'w', metaKey: false, ctrlKey: true, shiftKey: true, isMac: false }, 'closeTab'],
    [{ key: 'f', metaKey: false, ctrlKey: true, shiftKey: true, isMac: false }, 'search']
  ] as const)('将 %o 映射为 %s', (input, expected) => {
    expect(getTerminalShortcutAction(input)).toBe(expected)
  })

  it.each([
    { key: 't', metaKey: false, ctrlKey: true, shiftKey: false, isMac: false },
    { key: 'w', metaKey: false, ctrlKey: true, shiftKey: false, isMac: false },
    { key: 'f', metaKey: false, ctrlKey: true, shiftKey: false, isMac: false },
    { key: 't', metaKey: false, ctrlKey: false, shiftKey: false, isMac: true }
  ])('保留非快捷键组合 %o 给远端终端', (input) => {
    expect(getTerminalShortcutAction(input)).toBeNull()
  })
})

describe('shouldPreventRendererReload', () => {
  it.each([
    [{ key: 'r', metaKey: true, ctrlKey: false, isMac: true, targetIsTerminal: false }, true],
    [{ key: 'r', metaKey: true, ctrlKey: false, isMac: true, targetIsTerminal: true }, true],
    [{ key: 'r', metaKey: false, ctrlKey: true, isMac: false, targetIsTerminal: false }, true],
    [{ key: 'r', metaKey: false, ctrlKey: true, isMac: false, targetIsTerminal: true }, false],
    [{ key: 'r', metaKey: false, ctrlKey: true, isMac: true, targetIsTerminal: false }, false],
    [{ key: 'F5', metaKey: false, ctrlKey: false, isMac: false, targetIsTerminal: false }, true],
    [{ key: 'F5', metaKey: false, ctrlKey: false, isMac: false, targetIsTerminal: true }, false]
  ] as const)('按平台和焦点判断是否阻止刷新 %o', (input, expected) => {
    expect(shouldPreventRendererReload(input)).toBe(expected)
  })
})
