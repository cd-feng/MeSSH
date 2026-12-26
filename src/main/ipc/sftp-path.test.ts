import { describe, expect, it } from 'vitest'
import { getLocalFileName } from './sftp-path'

describe('getLocalFileName', () => {
  it.each([
    ['/tmp/releases/app.tar.gz', 'app.tar.gz'],
    ['C:\\Users\\tester\\Downloads\\app.tar.gz', 'app.tar.gz'],
    ['C:/Users/tester/Downloads/app.tar.gz', 'app.tar.gz'],
    ['app.tar.gz', 'app.tar.gz']
  ])('从 %s 提取 %s', (localPath, expected) => {
    expect(getLocalFileName(localPath)).toBe(expected)
  })

  it('拒绝没有文件名的路径', () => {
    expect(() => getLocalFileName('')).toThrow('无法识别本地文件名')
  })
})
