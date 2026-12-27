/**
 * 连接配置 IPC 处理器
 * 处理连接配置的 CRUD 操作
 */
import { ipcMain, dialog, BrowserWindow } from 'electron'
import { toKeyInfo, type KeyEntity, type StoreService } from '../services/store.service'
import type {
  AppSettings,
  ConnectionPosition,
  KeyInfo,
  ConnectionSummary,
  StoreChange,
  StoredConnection,
  StoredGroup
} from '../../shared/store'
import { randomUUID } from 'crypto'
import { createKeyPair, publicKeyFile } from '../services/public-key'
import { writeFile } from 'node:fs/promises'
import { utils } from 'ssh2'
import { readFileSync } from 'fs'

export function registerStoreHandlers(
  storeService: StoreService,
  notify: (change: StoreChange) => void
): void {
  // ===== 连接管理 =====

  // 获取所有连接
  ipcMain.handle('store:getConnections', (): ConnectionSummary[] => {
    return storeService.getConnections()
  })

  // 获取单个连接
  ipcMain.handle('store:getConnection', (_event, id: string): StoredConnection | undefined => {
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
    if (settings.theme) notify('theme')
  })

  // ===== 文件对话框 =====

  // 选择私钥文件
  ipcMain.handle('dialog:selectPrivateKey', async (): Promise<string | null> => {
    const result = await dialog.showOpenDialog({
      title: '选择 SSH 私钥文件',
      properties: ['openFile'],
      filters: [
        { name: '所有文件', extensions: ['*'] },
        { name: 'PEM 文件', extensions: ['pem'] }
      ]
    })
    return result.canceled ? null : result.filePaths[0]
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
      const keyEntity: KeyEntity = {
        id: randomUUID(),
        name,
        type,
        ...createKeyPair(type),
        createdAt: Date.now()
      }
      storeService.saveKey(keyEntity)
      notify('keys')
      return toKeyInfo(keyEntity)
    }
  )

  ipcMain.handle('store:exportPublicKey', async (event, id: string): Promise<string | null> => {
    const key = storeService.getKeys().find((item) => item.id === id)
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!key || !owner || event.senderFrame !== event.sender.mainFrame)
      throw new Error('无法导出公钥')
    const file = publicKeyFile(key)
    const result = await dialog.showSaveDialog(owner, {
      title: '保存 SSH 公钥',
      buttonLabel: '保存公钥',
      defaultPath: file.name,
      filters: [{ name: 'SSH 公钥', extensions: [file.name.endsWith('.pub') ? 'pub' : 'pem'] }]
    })
    if (result.canceled || !result.filePath) return null
    await writeFile(result.filePath, file.content, 'utf8')
    return result.filePath
  })

  ipcMain.handle('store:importKey', (_event, filePath: string, name: string): KeyInfo => {
    const rawKey = readFileSync(filePath, 'utf8')
    const parsed = utils.parseKey(rawKey)
    const type = !(parsed instanceof Error) && parsed.type === 'ssh-ed25519' ? 'ED25519' : 'RSA'

    const keyEntity: KeyEntity = {
      id: randomUUID(),
      name,
      type,
      publicKey:
        parsed instanceof Error || !['ssh-rsa', 'ssh-ed25519'].includes(parsed.type)
          ? ''
          : parsed.type + ' ' + parsed.getPublicSSH().toString('base64'),
      privateKeyRaw: rawKey,
      createdAt: Date.now()
    }

    storeService.saveKey(keyEntity)
    notify('keys')
    return toKeyInfo(keyEntity)
  })
}
