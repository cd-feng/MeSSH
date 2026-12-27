/** 精简每轮向网关发送的工具说明。权限检查仍由动作注册表和具体执行器完成。 */
export class ToolSelection {
  private readonly offered = new Set<string>(['app', 'settings', 'sessions', 'groups', 'tabs'])
  constructor(prompt: string, previous: string) {
    const text = prompt + ' ' + previous
    const storage =
      /文件|目录|上传|下载|传输|面包屑|sftp|fileRef|\b(?:upload|download|file|directory)\b/i.test(
        text
      )
    const keys = /密钥|秘钥|公钥|私钥|凭据|登录方式|keyRef|\b(?:rsa|ed25519|keys?)\b/i.test(text)
    const docker = /docker|容器|snapshotRef/i.test(text)
    if (storage) this.offered.add('sftp')
    if (keys) this.offered.add('keys')
    if (docker) this.offered.add('docker')
    if (
      !(storage || keys || docker) ||
      /终端|命令|选区|剪贴板|屏幕|terminalRef|\bshell\b/i.test(text)
    ) {
      this.offered.add('terminal_view')
      this.offered.add('terminal_input')
    }
  }
  has = (name: string): boolean => this.offered.has(name)
  expand(name: string): void {
    this.offered.add(name)
    if (name === 'terminal_input') this.offered.add('terminal_view')
  }
}
