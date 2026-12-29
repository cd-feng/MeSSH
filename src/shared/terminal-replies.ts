/** xterm.js 6 的状态查询、尺寸、焦点、颜色和终端属性回复。必须整段匹配。
 * 普通按键、鼠标报告、粘贴和未知序列一律按人工输入处理。
 */
export function isTerminalReply(data: string): boolean {
  if (!data.startsWith('\x1b') || data.length > 96) return false
  const body = data.slice(1)
  if (body.startsWith('[')) {
    const csi = body.slice(1)
    return (
      /^(?:I|O|0n|\?1;2c|\?6c|>0;276;0c|>85;95;0c|>83;40003;0c)$/.test(csi) ||
      /^\??\d{1,6};\d{1,6}R$/.test(csi) ||
      /^\??\d{1,6};[0-4]\$y$/.test(csi) ||
      /^[468];\d{1,6};\d{1,6}t$/.test(csi)
    )
  }
  if (!body.endsWith('\x1b\\')) return false
  const report = body.slice(0, -2)
  return (
    /^\](?:1[012]|4;\d{1,3});rgb:[a-f0-9]{4}\/[a-f0-9]{4}\/[a-f0-9]{4}$/i.test(report) ||
    /^P(?:0\$r|1\$r(?:[01]"q|61;1"p|\d{1,6};\d{1,6}r|0m|[1-6] q))$/.test(report)
  )
}

// 检测等待状态时必须命中行尾；后续读屏时，提示后可能已附上远端回显的人工应答。
const credential =
  /(?:\b(?:password|passphrase|passcode|pin|otp|verification code|authentication code|security code|one[- ]time (?:code|password)|access token|api key|secret key|mot de passe|passwort|contraseña|senha)\b|密码|密碼|口令|动态码|验证码|驗證碼|密码短语|密钥短语|パスワード|パスフレーズ|비밀번호|пароль)[^\n:：]{0,256}[:：?？]/iu
const confirmation = /(?:\[(?:y\/n|yes\/no|是\/否)\]|\((?:y\/n|yes\/no|是\/否)\))[ \t]*[:：?？]?/iu
const enter = /(?:press\s+(?:the\s+)?(?:enter|return)\b|按(?:下)?回车|按(?:下)?回車)[^\n]{0,48}/iu
const question = /(?:请输入|請輸入|please enter\b|^enter\b)[^\n:：]{0,96}[:：]/iu
const inputPrompt = [credential, confirmation, enter, question]
  .map((pattern) => pattern.source)
  .join('|')
const sensitiveEnd = new RegExp(`${credential.source}$`, 'iu')
const promptEnd = new RegExp(`(?:${inputPrompt})$`, 'iu')
const echoedAnswer = new RegExp(`(?:${inputPrompt})[^\\n]*`, 'gimu')

/** 只过滤工具分享的副本，不改变本地终端画面，也不记录用户实际输入。 */
export function maskTerminalAnswers(text: string): string {
  return text.replace(echoedAnswer, '[已隐藏终端应答]')
}

/** 仅检查光标所在逻辑行的末尾。命中时应停止自动输入和内容分享，不能据此判定其它输出安全。 */
export function isSensitivePrompt(text: string): boolean {
  const tail = text.slice(-512).trimEnd()
  const line = tail.slice(tail.lastIndexOf('\n') + 1)
  return sensitiveEnd.test(line)
}

/** 只匹配明确要求用户作答的行尾，避免把普通日志中的问号或冒号当成输入。 */
export function isTerminalInputPrompt(text: string): boolean {
  const line = text
    .slice(text.lastIndexOf('\n') + 1)
    .slice(-512)
    .trimEnd()
  return promptEnd.test(line)
}
