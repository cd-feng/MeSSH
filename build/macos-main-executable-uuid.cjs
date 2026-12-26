/* eslint-disable @typescript-eslint/explicit-function-return-type, @typescript-eslint/no-require-imports */
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')

const LC_UUID = 0x1b
const MH_MAGIC = 0xfeedface
const MH_MAGIC_64 = 0xfeedfacf

function createAppExecutableUuid(appId) {
  const uuid = createHash('sha256')
    .update(`messh:macos-main-executable:${appId}`)
    .digest()
    .subarray(0, 16)

  // UUID 保持稳定以延续同一应用的授权状态，同时避开 Electron 原始二进制共享的 UUID。
  uuid[6] = (uuid[6] & 0x0f) | 0x40
  uuid[8] = (uuid[8] & 0x3f) | 0x80
  return uuid
}

function replaceMachOUuids(binary, uuid) {
  if (!Buffer.isBuffer(binary)) throw new TypeError('Mach-O 二进制必须是 Buffer')
  if (!Buffer.isBuffer(uuid) || uuid.length !== 16)
    throw new TypeError('UUID 必须是 16 字节 Buffer')
  if (binary.length < 28) throw new Error('Mach-O 二进制过短')

  const magic = binary.readUInt32LE(0)
  const is64Bit = magic === MH_MAGIC_64
  if (!is64Bit && magic !== MH_MAGIC) {
    throw new Error('仅支持薄 Mach-O 主可执行文件')
  }

  const headerSize = is64Bit ? 32 : 28
  if (binary.length < headerSize) throw new Error('Mach-O 头不完整')

  const commandCount = binary.readUInt32LE(16)
  let commandOffset = headerSize
  let replaced = 0

  for (let index = 0; index < commandCount; index += 1) {
    if (commandOffset + 8 > binary.length) throw new Error('Mach-O 加载命令不完整')

    const command = binary.readUInt32LE(commandOffset)
    const commandSize = binary.readUInt32LE(commandOffset + 4)
    if (commandSize < 8 || commandOffset + commandSize > binary.length) {
      throw new Error('Mach-O 加载命令长度无效')
    }

    if (command === LC_UUID) {
      if (commandSize < 24) throw new Error('Mach-O LC_UUID 命令长度无效')
      uuid.copy(binary, commandOffset + 8)
      replaced += 1
    }

    commandOffset += commandSize
  }

  return replaced
}

async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return

  const productFilename = context.packager.appInfo.productFilename
  const executablePath = join(
    context.appOutDir,
    `${productFilename}.app`,
    'Contents',
    'MacOS',
    productFilename
  )
  const binary = await readFile(executablePath)
  const replaced = replaceMachOUuids(binary, createAppExecutableUuid(context.packager.appInfo.id))
  if (replaced !== 1) {
    throw new Error(`未能唯一定位 macOS 主可执行文件 LC_UUID（找到 ${replaced} 个）`)
  }

  await writeFile(executablePath, binary)
}

exports.default = afterPack
exports.createAppExecutableUuid = createAppExecutableUuid
exports.replaceMachOUuids = replaceMachOUuids
