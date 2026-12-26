import { beforeEach, describe, expect, it, vi } from 'vitest'

const { writeFileSyncMock, renameSyncMock, unlinkSyncMock } = vi.hoisted(() => ({
  writeFileSyncMock: vi.fn(),
  renameSyncMock: vi.fn(),
  unlinkSyncMock: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/messh-store-service-test'
  }
}))

vi.mock('fs', () => ({
  existsSync: () => false,
  mkdirSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: writeFileSyncMock,
  renameSync: renameSyncMock,
  unlinkSync: unlinkSyncMock
}))

import { storeService, toKeyInfo } from './store.service'

describe('StoreService', () => {
  beforeEach(() => {
    writeFileSyncMock.mockReset()
    renameSyncMock.mockReset()
    unlinkSyncMock.mockReset()
    vi.restoreAllMocks()
  })

  it('记录并抛出配置文件写入错误，让 IPC 调用方感知保存失败', () => {
    const previousSettings = storeService.getSettings()
    const writeError = new Error('disk full')
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    writeFileSyncMock.mockImplementationOnce(() => {
      throw writeError
    })

    expect(() =>
      storeService.saveSettings({
        fontSize: 14,
        scrollback: 10000,
        cursorBlink: true,
        connectionTimeout: 20,
        keepaliveInterval: 30
      })
    ).toThrow(writeError)
    expect(consoleErrorSpy).toHaveBeenCalledWith('保存配置文件失败:', writeError)
    expect(storeService.getSettings()).toEqual(previousSettings)
  })

  it('先写同目录临时文件，再原子替换正式配置', () => {
    storeService.saveSettings({
      fontSize: 16,
      scrollback: 20000,
      cursorBlink: false,
      connectionTimeout: 15,
      keepaliveInterval: 20
    })

    expect(writeFileSyncMock).toHaveBeenCalledWith(
      '/tmp/messh-store-service-test/messh-config.enc.tmp',
      expect.any(String),
      { encoding: 'utf8', mode: 0o600 }
    )
    expect(renameSyncMock).toHaveBeenCalledWith(
      '/tmp/messh-store-service-test/messh-config.enc.tmp',
      '/tmp/messh-store-service-test/messh-config.enc'
    )
  })

  it('原子替换失败时保留旧内存状态并向上抛错', () => {
    const previousSettings = storeService.getSettings()
    const renameError = new Error('rename failed')
    renameSyncMock.mockImplementationOnce(() => {
      throw renameError
    })
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    expect(() =>
      storeService.saveSettings({
        fontSize: 18,
        scrollback: 30000,
        cursorBlink: true,
        connectionTimeout: 10,
        keepaliveInterval: 10
      })
    ).toThrow(renameError)
    expect(storeService.getSettings()).toEqual(previousSettings)
    expect(consoleErrorSpy).toHaveBeenCalledWith('保存配置文件失败:', renameError)
  })

  it('updateSettings 支持局部更新偏好设置并持久化', () => {
    storeService.saveSettings({
      fontSize: 14,
      scrollback: 10000,
      cursorBlink: true,
      connectionTimeout: 20,
      keepaliveInterval: 30,
      rememberWindowSize: true,
      windowWidth: 1400,
      windowHeight: 900
    })

    storeService.updateSettings({ windowWidth: 1600, windowHeight: 1000 })
    expect(storeService.getSettings()?.windowWidth).toBe(1600)
    expect(storeService.getSettings()?.windowHeight).toBe(1000)
    expect(storeService.getSettings()?.fontSize).toBe(14)
    expect(storeService.getSettings()?.rememberWindowSize).toBe(true)
  })

  it('只返回密钥公开信息，不暴露私钥原文', () => {
    const keyInfo = toKeyInfo({
      id: 'key-1',
      name: '部署密钥',
      type: 'ED25519',
      publicKey: 'public-key',
      privateKeyRaw: 'private-key',
      remark: '测试',
      createdAt: 1
    })

    expect(keyInfo).toEqual({
      id: 'key-1',
      name: '部署密钥',
      type: 'ED25519',
      publicKey: 'public-key',
      remark: '测试',
      createdAt: 1
    })
    expect(keyInfo).not.toHaveProperty('privateKeyRaw')
  })
})
