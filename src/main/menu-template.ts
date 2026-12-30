/**
 * macOS 应用菜单模板（中文）。
 *
 * 为什么自己建菜单而不是用 Electron 默认菜单：
 * 默认菜单的文案编译在 Electron Framework 二进制里，靠系统语言与 `.lproj` 资源解析，
 * 在「系统语言非中文但应用界面全中文」的环境下会直接显示英文。应用界面本身就是中文，
 * 菜单必须跟着确定下来，因此这里显式给出中文标签，行为不再依赖运行环境。
 *
 * 模板只用于 macOS：Windows/Linux 用无边框窗口且生产环境调用 `removeMenu()`，
 * 界面上没有系统菜单栏，不需要本地化。
 *
 * **刻意不放进来的项**（都会与应用自身快捷键冲突或破坏终端）：
 * - 关闭窗口（`role: 'close'`，Cmd+W）——应用用 Cmd+W 关闭终端标签，必须留给渲染进程；
 * - 重新加载（`role: 'reload'` / `forceReload`）——生产环境本就拦截刷新，避免误刷新清掉会话；
 * - 网页缩放（`zoomIn` / `zoomOut` / `resetZoom`）——缩放会改变字符度量，破坏 xterm 的尺寸适配。
 */
import type { MenuItemConstructorOptions } from 'electron'

interface MacAppMenuOptions {
  appName: string
  /** 开发环境额外提供开发者工具入口；生产环境不显示 */
  isDev: boolean
  onCheckUpdates?: () => void
  onOpenSettings?: () => void
}

/** 构建 macOS 中文应用菜单模板 */
export function buildMacAppMenuTemplate({
  appName,
  isDev,
  onCheckUpdates,
  onOpenSettings
}: MacAppMenuOptions): MenuItemConstructorOptions[] {
  const appSubmenu: MenuItemConstructorOptions[] = [
    { role: 'about', label: `关于 ${appName}` },
    ...(onCheckUpdates ? [{ label: '检查更新…', click: () => onCheckUpdates() }] : []),
    ...(onOpenSettings
      ? [
          { type: 'separator' as const },
          { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => onOpenSettings() }
        ]
      : []),
    { type: 'separator' },
    { role: 'services', label: '服务', submenu: [] },
    { type: 'separator' },
    { role: 'hide', label: `隐藏 ${appName}` },
    { role: 'hideOthers', label: '隐藏其他' },
    { role: 'unhide', label: '全部显示' },
    { type: 'separator' },
    { role: 'quit', label: `退出 ${appName}` }
  ]

  const viewSubmenu: MenuItemConstructorOptions[] = [
    { role: 'togglefullscreen', label: '切换全屏' }
  ]

  if (isDev) {
    viewSubmenu.push({ type: 'separator' }, { role: 'toggleDevTools', label: '开发者工具' })
  }

  return [
    { label: appName, submenu: appSubmenu },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    { label: '显示', submenu: viewSubmenu },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { type: 'separator' },
        { role: 'front', label: '前置全部窗口' }
      ]
    }
  ]
}
