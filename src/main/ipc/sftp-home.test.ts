import { describe, expect, it } from 'vitest'
import { SFTP_FALLBACK_PATH, resolveSftpHomePath } from './sftp-home'

describe('resolveSftpHomePath', () => {
  it.each([
    ['/root', '/root'],
    ['/home/mdias', '/home/mdias'],
    ['/home/mdias/', '/home/mdias'],
    ['/home/mdias//', '/home/mdias'],
    ['  /home/mdias  ', '/home/mdias'],
    ['/var/www/app', '/var/www/app'],
    ['/chroot/home/user', '/chroot/home/user'],
    ['/', '/']
  ])('把 %s 规整为 %s', (input, expected) => {
    expect(resolveSftpHomePath(input)).toBe(expected)
  })

  it.each([
    ['空串', ''],
    ['纯空白', '   '],
    ['相对路径', 'home/mdias'],
    ['波浪号（服务端未展开）', '~'],
    ['点号', '.'],
    ['. 开头的相对路径', './home'],
    ['Windows 盘符路径', 'C:\\Users\\tester']
  ])('%s 退回根目录', (_label, input) => {
    expect(resolveSftpHomePath(input)).toBe(SFTP_FALLBACK_PATH)
  })

  it('非字符串输入退回根目录', () => {
    for (const input of [undefined, null, 42, {}, []]) {
      expect(resolveSftpHomePath(input)).toBe(SFTP_FALLBACK_PATH)
    }
  })
})
