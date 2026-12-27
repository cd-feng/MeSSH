import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { StoreService } from '../../services/store.service'
import { desktopTools, type AiDesktop } from './index'

vi.mock('electron', () => ({ app: { getVersion: () => 'test' }, clipboard: {}, dialog: {} }))

const tools = desktopTools({} as StoreService, { window: () => null } as unknown as AiDesktop)
const catalog = readFileSync(resolve('doc/ai-tools-catalog.md'), 'utf8')
const rows = catalog
  .split('### 每个工具分几步交付')[0]
  .split('\n')
  .filter((line) => /^\|\s*`\w+`/.test(line))
const documented = Object.fromEntries(
  rows.map((line) => {
    const names = [...line.matchAll(/`(\w+)`/g)].map((m) => m[1])
    return [names[0], names.slice(1)]
  })
)

it('应用注册表完整覆盖方案内 10 类工具的 72 项动作，模型收到相同的参数枚举', () => {
  expect(Object.keys(documented)).toHaveLength(10)
  expect(Object.values(documented).flat()).toHaveLength(72)
  const visible = tools.tools('confirm', vi.fn())
  expect(visible).toHaveLength(10)
  for (const [name, actions] of Object.entries(documented)) {
    expect(Object.keys(tools.groups[name].actions).sort()).toEqual(actions.slice().sort())
    const declaration = visible.find((t) => t.name === name)
    const properties = declaration?.parameters.properties as { action: { enum: string[] } }
    expect(properties.action.enum.slice().sort()).toEqual(actions.slice().sort())
  }
})

it.each(Object.entries(documented))(
  '%s 每个动作都必须声明权限、严格校验额外参数及缺少必填字段',
  (name, actions) => {
    for (const action of actions) {
      const definition = tools.groups[name].actions[action]
      expect(definition.title).toBeTruthy()
      expect(definition.access).toBeTruthy()
      expect(typeof definition.run).toBe('function')
      expect(tools.lookup(name, { action, approved: true })).toBeUndefined()
      if (definition.required?.length) expect(tools.lookup(name, { action })).toBeUndefined()
      for (const field of definition.required ?? [])
        expect(Object.hasOwn(definition.fields ?? {}, field)).toBe(true)
    }
  }
)

it('只读请求和容器重启不能调用自由终端输入，预览不含写入', () => {
  expect(tools.tools('confirm', vi.fn(), true).map((t) => t.name)).not.toContain('terminal_input')
  expect(tools.tools('auto', vi.fn(), false, true).map((t) => t.name)).not.toContain(
    'terminal_input'
  )
  for (const tool of tools.tools('preview', vi.fn())) {
    const props = tool.parameters.properties as { action: { enum: string[] } }
    for (const action of props.action.enum)
      expect(tools.groups[tool.name].actions[action].access).toBe('query')
  }
})
