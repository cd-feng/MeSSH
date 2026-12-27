import { describe, expect, it } from 'vitest'
import { isSensitivePrompt, isTerminalReply } from './terminal-replies'

describe('终端协议与手动输入的边界', () => {
  it('接受 xterm 的属性、光标、尺寸、颜色、焦点和状态应答', () => {
    for (const sequence of [
      '[I',
      '[O',
      '[0n',
      '[?1;2c',
      '[>0;276;0c',
      '[?3;20R',
      '[35;10R',
      '[?2004;1$y',
      '[8;40;128t',
      ']10;rgb:ffff/0000/3355\x1b\\',
      ']4;15;rgb:aa00/00aa/ffff\x1b\\',
      'P1$r0m\x1b\\',
      'P1$r1;40r\x1b\\',
      'P0$r\x1b\\'
    ]) {
      const message = '\x1b' + sequence
      expect(isTerminalReply(message), sequence).toBe(true)
      expect(isTerminalReply(message + '\r'), sequence).toBe(false)
      expect(isTerminalReply(message + 'extra'), sequence).toBe(false)
    }
  })

  it('回车、文本、方向键、粘贴和鼠标均不能绕过人工接管', () => {
    for (const message of [
      '文字',
      '\r',
      '\n',
      '\x03',
      '\x1b',
      '\x1b[A',
      '\x1b[200~hello\x1b[201~',
      '\x1b[<0;2;2M',
      '\x1b[5n'
    ])
      expect(isTerminalReply(message), message).toBe(false)
  })

  it('常见登录和验证提示需暂停，历史错误行不误判为正在输入口令', () => {
    for (const prompt of [
      '[sudo] password for tester: ',
      'Enter passphrase for key /tmp/test: ',
      'Verification code:',
      'PIN:',
      'Bitte Passwort:',
      'Mot de passe :',
      '请输入密码：',
      '请输入验证码:',
      '口令：',
      'パスワード:',
      '비밀번호:',
      'Пароль:'
    ])
      expect(isSensitivePrompt(prompt), prompt).toBe(true)
    for (const regular of [
      'ok',
      'Password authentication failed',
      'Password: root\nnext$ ',
      'hello:'
    ])
      expect(isSensitivePrompt(regular), regular).toBe(false)
  })
})
