import { describe, expect, it } from 'vitest'
import { createAppExecutableUuid, replaceMachOUuids } from './macos-main-executable-uuid.cjs'

function createThinMachO(): Buffer {
  const binary = Buffer.alloc(56)
  binary.writeUInt32LE(0xfeedfacf, 0) // MH_MAGIC_64
  binary.writeUInt32LE(1, 16) // ncmds
  binary.writeUInt32LE(24, 20) // sizeofcmds
  binary.writeUInt32LE(0x1b, 32) // LC_UUID
  binary.writeUInt32LE(24, 36)
  Buffer.from('00112233445566778899aabbccddeeff', 'hex').copy(binary, 40)
  return binary
}

describe('macOS 主可执行文件 UUID', () => {
  it('为薄 Mach-O 替换 LC_UUID，同时保留其他字节', () => {
    const binary = createThinMachO()
    const originalHeader = Buffer.from(binary.subarray(0, 40))
    const uuid = createAppExecutableUuid('com.funenc.messh')

    expect(replaceMachOUuids(binary, uuid)).toBe(1)
    expect(binary.subarray(0, 40)).toEqual(originalHeader)
    expect(binary.subarray(40, 56)).toEqual(uuid)
  })

  it('同一 appId 始终派生同一有效 UUID，且不同 appId 不会复用', () => {
    const first = createAppExecutableUuid('com.funenc.messh')
    const second = createAppExecutableUuid('com.funenc.messh')
    const other = createAppExecutableUuid('com.example.other')

    expect(first).toEqual(second)
    expect(first).not.toEqual(other)
    expect(first[6] >> 4).toBe(4)
    expect(first[8] >> 6).toBe(2)
  })
})
