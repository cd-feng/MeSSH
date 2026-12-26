import { describe, expect, it } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { FORBIDDEN_MENU_ROLES, buildMacAppMenuTemplate, collectMenuRoles } from './menu-template'

/**
 * 菜单模板的回归约束。
 *
 * 重点是**快捷键冲突**：菜单快捷键由原生层优先消费，一旦菜单绑定了应用要用的组合，
 * 渲染进程就再也收不到那个按键。这类问题在界面上看不出异常，只会让快捷键"突然失灵"。
 */

const APP_NAME = 'MeSSH'

/** 不含中日韩字符、也不是纯符号的标签视为英文（品牌名除外） */
function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text)
}

function collectLabels(template: MenuItemConstructorOptions[]): string[] {
  const labels: string[] = []

  for (const item of template) {
    if (typeof item.label === 'string') labels.push(item.label)
    if (Array.isArray(item.submenu)) labels.push(...collectLabels(item.submenu))
  }

  return labels
}

describe('macOS 应用菜单模板', () => {
  it('顶层菜单为中文', () => {
    const template = buildMacAppMenuTemplate({ appName: APP_NAME, isDev: false })

    // 第一项是应用菜单，标签必须是应用名（macOS 会用 bundle 名覆盖）
    expect(template[0].label).toBe(APP_NAME)
    for (const item of template.slice(1)) {
      expect(hasCjk(String(item.label)), `顶层菜单「${item.label}」应为中文`).toBe(true)
    }
  })

  it('所有菜单项标签均为中文（应用菜单顶层为品牌名）', () => {
    const template = buildMacAppMenuTemplate({ appName: APP_NAME, isDev: true })

    for (const label of collectLabels(template)) {
      // 顶层应用菜单的标签是品牌名，按 macOS 惯例保留原文
      if (label === APP_NAME) continue
      expect(hasCjk(label), `菜单项「${label}」应为中文`).toBe(true)
    }
  })

  it('不包含会抢占应用快捷键的 role（Cmd+W / Cmd+R / 缩放）', () => {
    const roles = collectMenuRoles(buildMacAppMenuTemplate({ appName: APP_NAME, isDev: true }))

    for (const forbidden of FORBIDDEN_MENU_ROLES) {
      expect(roles, `菜单不应包含 ${forbidden}`).not.toContain(forbidden)
    }
  })

  it('保留编辑与窗口的标准 role，避免削弱基本能力', () => {
    const roles = collectMenuRoles(buildMacAppMenuTemplate({ appName: APP_NAME, isDev: false }))

    for (const required of [
      'undo',
      'redo',
      'cut',
      'copy',
      'paste',
      'selectAll',
      'quit',
      'hide',
      'minimize',
      'togglefullscreen'
    ]) {
      expect(roles, `菜单应包含 ${required}`).toContain(required)
    }
  })

  it('开发者工具只在开发环境出现', () => {
    const dev = collectMenuRoles(buildMacAppMenuTemplate({ appName: APP_NAME, isDev: true }))
    const prod = collectMenuRoles(buildMacAppMenuTemplate({ appName: APP_NAME, isDev: false }))

    expect(dev).toContain('toggleDevTools')
    expect(prod).not.toContain('toggleDevTools')
  })

  it('应用菜单内的品牌名随应用名变化', () => {
    const template = buildMacAppMenuTemplate({ appName: 'OtherApp', isDev: false })
    const appMenu = template[0].submenu as MenuItemConstructorOptions[]

    expect(appMenu.map((item) => item.label)).toContain('关于 OtherApp')
    expect(collectMenuRoles(template)).toContain('quit')
  })
})
