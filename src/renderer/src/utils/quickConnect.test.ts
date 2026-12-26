import { describe, expect, it } from 'vitest'
import { parseQuickConnect } from './quickConnect'

describe('parseQuickConnect', () => {
  it.each([
    ['root@example.com', { username: 'root', host: 'example.com', port: 22 }],
    ['deploy@10.0.0.8:2222', { username: 'deploy', host: '10.0.0.8', port: 2222 }],
    ['admin@[2001:db8::10]:2200', { username: 'admin', host: '2001:db8::10', port: 2200 }],
    ['admin@2001:db8::10', { username: 'admin', host: '2001:db8::10', port: 22 }]
  ])('解析 %s', (input, expected) => {
    expect(parseQuickConnect(input)).toEqual(expected)
  })

  it.each([
    '',
    'example.com',
    '@example.com',
    'root@',
    'root@example.com:0',
    'root@example.com:65536',
    'root@example.com:not-a-port',
    'root@[2001:db8::10'
  ])('拒绝无效输入 %s', (input) => {
    expect(() => parseQuickConnect(input)).toThrow()
  })
})
