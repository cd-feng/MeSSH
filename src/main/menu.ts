/**
 * 应用菜单装配。
 *
 * 只处理 macOS：Windows/Linux 使用无边框窗口，生产环境会调用 `removeMenu()`，
 * 界面上没有系统菜单栏，因此没有本地化需求。
 */
import { app, Menu } from 'electron'
import { is } from '@electron-toolkit/utils'
import { buildMacAppMenuTemplate } from './menu-template'

interface ApplicationMenuOptions {
  onCheckUpdates?: () => void
  onOpenSettings?: () => void
}

/** 安装 macOS 中文应用菜单；其它平台直接返回 */
export function installApplicationMenu(options: ApplicationMenuOptions = {}): void {
  if (process.platform !== 'darwin') return

  const template = buildMacAppMenuTemplate({
    // 打包后为 package.json 的 productName，即 "MeSSH"
    appName: app.name,
    isDev: is.dev,
    onCheckUpdates: options.onCheckUpdates,
    onOpenSettings: options.onOpenSettings
  })

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
