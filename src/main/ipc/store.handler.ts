/**
 * 连接配置 IPC 处理器
 * 处理连接配置的 CRUD 操作
 */
import { clipboard, ipcMain, BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { StoreService } from '../services/store.service'
import type {
  AppSettings,
  ConnectionPosition,
  KeyInfo,
  ConnectionSummary,
  SessionManagerView,
  StoreChange,
  StoredConnection,
  StoredGroup
} from '../../shared/store'
import {
  selectPrivateKey,
  generateKey,
  importKey,
  exportPublicKey
} from '../services/key-operations'

export function registerStoreHandlers(
  storeService: StoreService,
  notify: (change: StoreChange) => void,
  manager: () => BrowserWindow | null,
  editingId: (window: BrowserWindow) => string | undefined,
  onSettingsUpdated?: (settings: AppSettings) => void,
  main?: () => BrowserWindow | null,
  keys?: () => BrowserWindow | null
): void {
  function requireManager(event: IpcMainInvokeEvent): void {
    const win = manager()
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      !event.senderFrame ||
      event.senderFrame !== win.webContents.mainFrame
    )
      throw new Error('仅会话管理窗口可访问视图设置')
  }
  ipcMain.handle('store:getManagerView', (event): SessionManagerView => {
    requireManager(event)
    return storeService.getManagerView()
  })
  ipcMain.handle('store:saveManagerView', (event, view: SessionManagerView): void => {
    requireManager(event)
    storeService.saveManagerView(view)
  })

  // ===== 连接管理 =====

  // 获取所有连接
  ipcMain.handle('store:getConnections', (): ConnectionSummary[] => {
    return storeService.getConnections()
  })

  // 只有编辑该条会话的独立窗口需要登录字段，主窗口和 AI 面板均无此权限。
  ipcMain.handle('store:getConnection', (event, id: string): StoredConnection | undefined => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (
      !owner ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      typeof id !== 'string' ||
      !id ||
      editingId(owner) !== id
    )
      throw new Error('当前窗口无权读取该会话的登录信息')
    return storeService.getConnection(id)
  })

  // 保存连接（新增/更新）
  ipcMain.handle('store:saveConnection', (_event, conn: StoredConnection): void => {
    storeService.saveConnection(conn)
    notify('connections')
  })

  ipcMain.handle('store:saveConnectionOrder', (_event, items: ConnectionPosition[]): void => {
    storeService.saveConnectionOrder(items)
    notify('connections')
  })

  // 删除连接
  ipcMain.handle('store:deleteConnection', (_event, id: string): void => {
    storeService.deleteConnection(id)
    notify('connections')
  })

  // ===== 分组管理 =====

  // 获取所有分组
  ipcMain.handle('store:getGroups', (): StoredGroup[] => {
    return storeService.getGroups()
  })

  // 保存分组
  ipcMain.handle('store:saveGroup', (_event, group: StoredGroup): void => {
    storeService.saveGroup(group)
    notify('connections')
  })

  ipcMain.handle('store:saveGroupOrder', (_event, ids: string[]): void => {
    storeService.saveGroupOrder(ids)
    notify('connections')
  })

  // 删除分组
  ipcMain.handle('store:deleteGroup', (_event, id: string): void => {
    storeService.deleteGroup(id)
    notify('connections')
  })

  // ===== 设置管理 =====

  // 获取设置
  ipcMain.handle('store:getSettings', (): AppSettings | null => {
    return storeService.getSettings()
  })

  // 保存设置
  ipcMain.handle('store:saveSettings', (_event, settings: Partial<AppSettings>): void => {
    storeService.updateSettings(settings)
    const latest = storeService.getSettings()
    if (latest) onSettingsUpdated?.(latest)
    if (settings.theme) notify('theme')
  })

  // ===== 文件对话框 =====

  // 选择私钥文件
  ipcMain.handle('dialog:selectPrivateKey', async (event): Promise<string | null> => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner || event.sender.mainFrame !== event.senderFrame) return null
    return selectPrivateKey(owner)
  })
  // ===== 密钥管理 =====

  ipcMain.handle('store:getKeys', (): KeyInfo[] => {
    return storeService.getKeys()
  })

  ipcMain.handle('store:renameKey', (_event, id: string, name: string) => {
    storeService.renameKey(id, name)
    notify('keys')
  })

  ipcMain.handle('store:deleteKey', (_event, id: string): void => {
    storeService.deleteKey(id)
    notify('keys')
  })

  ipcMain.handle(
    'store:generateKeyPair',
    (_event, type: 'RSA' | 'ED25519', name: string): KeyInfo => {
      const key = generateKey(storeService, type, name)
      notify('keys')
      return key
    }
  )

  ipcMain.handle('store:exportPublicKey', async (event, id: string): Promise<string | null> => {
    const key = storeService.getKeys().find((item) => item.id === id)
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!key || !owner || event.senderFrame !== event.sender.mainFrame)
      throw new Error('无法导出公钥')
    return exportPublicKey(owner, key)
  })

  // 独立密钥管理窗口不开放通用剪贴板读写，仅允许主框架按 ID 复制公钥文本。
  ipcMain.handle('store:copyPublicKey', async (event, id: unknown): Promise<void> => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    const allowed = [main?.(), keys?.()].filter((win): win is BrowserWindow => !!win)
    if (
      !owner ||
      !allowed.includes(owner) ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      typeof id !== 'string' ||
      !id
    )
      throw new Error('当前窗口无权复制公钥')
    const key = storeService.getKeys().find((item) => item.id === id)
    if (!key?.publicKey) throw new Error('找不到可复制的公钥')
    await clipboard.writeText(key.publicKey)
  })

  ipcMain.handle('store:importKey', (_event, filePath: string, name: string): KeyInfo => {
    const key = importKey(storeService, filePath, name)
    notify('keys')
    return key
  })
}
