/**
 * 连接配置 IPC 处理器
 * 处理连接配置的 CRUD 操作
 */
import { ipcMain, dialog } from 'electron'
import {
  storeService,
  toKeyInfo,
  type AppSettings,
  type KeyEntity,
  type KeyInfo,
  type StoredConnection,
  type StoredGroup
} from '../services/store.service'
import { generateKeyPairSync, randomUUID } from 'crypto'
import { readFileSync } from 'fs'

export function registerStoreHandlers(): void {
  // ===== 连接管理 =====

  // 获取所有连接
  ipcMain.handle('store:getConnections', (): StoredConnection[] => {
    return storeService.getConnections()
  })

  // 获取单个连接
  ipcMain.handle('store:getConnection', (_event, id: string): StoredConnection | undefined => {
    return storeService.getConnection(id)
  })

  // 保存连接（新增/更新）
  ipcMain.handle('store:saveConnection', (_event, conn: StoredConnection): void => {
    storeService.saveConnection(conn)
  })

  // 批量保存连接（用于拖拽排序后持久化顺序）
  ipcMain.handle('store:saveConnections', (_event, connections: StoredConnection[]): void => {
    storeService.saveConnections(connections)
  })

  // 删除连接
  ipcMain.handle('store:deleteConnection', (_event, id: string): void => {
    storeService.deleteConnection(id)
  })

  // ===== 分组管理 =====

  // 获取所有分组
  ipcMain.handle('store:getGroups', (): StoredGroup[] => {
    return storeService.getGroups()
  })

  // 保存分组
  ipcMain.handle('store:saveGroup', (_event, group: StoredGroup): void => {
    storeService.saveGroup(group)
  })

  // 批量保存分组（用于拖拽排序后持久化顺序）
  ipcMain.handle('store:saveGroups', (_event, groups: StoredGroup[]): void => {
    storeService.saveGroups(groups)
  })

  // 删除分组
  ipcMain.handle('store:deleteGroup', (_event, id: string): void => {
    storeService.deleteGroup(id)
  })

  // ===== 设置管理 =====

  // 获取设置
  ipcMain.handle('store:getSettings', (): AppSettings | null => {
    return storeService.getSettings()
  })

  // 保存设置
  ipcMain.handle('store:saveSettings', (_event, settings: AppSettings): void => {
    storeService.saveSettings(settings)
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

  ipcMain.handle('store:deleteKey', (_event, id: string): void => {
    storeService.deleteKey(id)
  })

  ipcMain.handle(
    'store:generateKeyPair',
    (_event, type: 'RSA' | 'ED25519', name: string): KeyInfo => {
      let publicKeyRaw: string
      let privateKeyRaw: string

      if (type === 'RSA') {
        const result = generateKeyPairSync('rsa', {
          modulusLength: 2048,
          publicKeyEncoding: { type: 'spki', format: 'pem' },
          privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
        })
        publicKeyRaw = result.publicKey as string
        privateKeyRaw = result.privateKey as string
      } else {
        const result = generateKeyPairSync('ed25519', {
          publicKeyEncoding: { type: 'spki', format: 'pem' },
          privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
        })
        publicKeyRaw = result.publicKey as string
        privateKeyRaw = result.privateKey as string
      }

      const keyEntity: KeyEntity = {
        id: randomUUID(),
        name,
        type,
        publicKey: publicKeyRaw,
        privateKeyRaw,
        createdAt: Date.now()
      }

      storeService.saveKey(keyEntity)
      return toKeyInfo(keyEntity)
    }
  )

  ipcMain.handle('store:importKey', (_event, filePath: string, name: string): KeyInfo => {
    const rawKey = readFileSync(filePath, 'utf8')
    const type = rawKey.includes('ED25519') ? 'ED25519' : 'RSA'

    const keyEntity: KeyEntity = {
      id: randomUUID(),
      name,
      type,
      publicKey: '', // 导入时暂时无法直接派生出公钥，留空
      privateKeyRaw: rawKey,
      createdAt: Date.now()
    }

    storeService.saveKey(keyEntity)
    return toKeyInfo(keyEntity)
  })
}
