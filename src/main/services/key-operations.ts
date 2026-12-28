import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { dialog, type BrowserWindow } from 'electron'
import { utils } from 'ssh2'
import type { KeyInfo } from '../../shared/store'
import { createKeyPair, publicKeyFile } from './public-key'
import { toKeyInfo, type StoreService } from './store.service'

export async function selectPrivateKey(owner: BrowserWindow): Promise<string | null> {
  const result = await dialog.showOpenDialog(owner, {
    title: '选择 SSH 私钥文件',
    properties: ['openFile'],
    filters: [
      { name: '所有文件', extensions: ['*'] },
      // Windows 可能预选具体扩展名，只保留通配项让无后缀私钥始终可见。
      ...(process.platform === 'win32' ? [] : [{ name: 'PEM 文件', extensions: ['pem'] }])
    ]
  })
  return result.canceled ? null : (result.filePaths[0] ?? null)
}

export function generateKey(store: StoreService, type: KeyInfo['type'], name: string): KeyInfo {
  const key = { id: randomUUID(), name, type, ...createKeyPair(type), createdAt: Date.now() }
  store.saveKey(key)
  return toKeyInfo(key)
}

/** 文件由用户在本机选择。私钥只在主进程内短暂读取，返回公开元数据。 */
export function importKey(store: StoreService, filePath: string, name: string): KeyInfo {
  const file = statSync(filePath)
  if (!file.isFile() || file.size > 1024 * 1024) throw new Error('请选择有效的 SSH 私钥文件')
  const rawKey = readFileSync(filePath, 'utf8')
  const parsed = utils.parseKey(rawKey)
  // 允许需要登录时输入口令的加密私钥，但不把无关文件当成密钥保存。
  if (parsed instanceof Error) {
    if (
      !/-----BEGIN (?:OPENSSH |RSA |ENCRYPTED )?PRIVATE KEY-----/.test(rawKey) ||
      !/encrypted|passphrase/i.test(parsed.message)
    )
      throw new Error('无法读取 SSH 私钥')
  } else if (!parsed.isPrivateKey() || !['ssh-ed25519', 'ssh-rsa'].includes(parsed.type))
    throw new Error('仅支持 ED25519 或 RSA 私钥')
  const type = !(parsed instanceof Error) && parsed.type === 'ssh-ed25519' ? 'ED25519' : 'RSA'
  const key = {
    id: randomUUID(),
    name,
    type: type as KeyInfo['type'],
    publicKey:
      parsed instanceof Error || !['ssh-rsa', 'ssh-ed25519'].includes(parsed.type)
        ? ''
        : parsed.type + ' ' + parsed.getPublicSSH().toString('base64'),
    privateKeyRaw: rawKey,
    createdAt: Date.now()
  }
  store.saveKey(key)
  return toKeyInfo(key)
}

export async function exportPublicKey(
  owner: BrowserWindow,
  key: KeyInfo,
  signal?: AbortSignal
): Promise<string | null> {
  const file = publicKeyFile(key)
  const result = await dialog.showSaveDialog(owner, {
    title: '保存 SSH 公钥',
    buttonLabel: '保存公钥',
    defaultPath: file.name,
    filters: [{ name: 'SSH 公钥', extensions: [file.name.endsWith('.pub') ? 'pub' : 'pem'] }]
  })
  if (result.canceled || !result.filePath || signal?.aborted || owner.isDestroyed()) return null
  await writeFile(result.filePath, file.content, 'utf8')
  return result.filePath
}
