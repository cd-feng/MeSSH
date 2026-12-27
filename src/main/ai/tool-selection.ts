/** 精简每轮向网关发送的工具说明。权限检查仍由动作注册表和具体执行器完成。 */
export class ToolSelection {
  private readonly offered = new Set<string>(['app', 'settings', 'sessions', 'groups', 'tabs'])
  private readonly dockerLogin: boolean
  private readonly previousSession: boolean
  private sessionAction?: 'create' | 'update' | 'delete'
  constructor(
    prompt: string,
    previous: string,
    scope: 'application' | 'session' | 'tab' = 'application'
  ) {
    const text = prompt + ' ' + previous
    this.previousSession =
      scope === 'session' ||
      (previous.includes('sessionRef=') &&
        /刚才|上次|前面|这条|该会话|刚刚|previous|last session/i.test(prompt))
    const storage =
      /文件|目录|上传|下载|传输|面包屑|sftp|fileRef|\b(?:upload|download|file|directory)\b/i.test(
        text
      )
    const keys = /密钥|秘钥|公钥|私钥|凭据|登录方式|keyRef|\b(?:rsa|ed25519|keys?)\b/i.test(text)
    const docker = /docker|容器|snapshotRef/i.test(text)
    const terminal = /终端|命令|选区|剪贴板|屏幕|terminalRef|\bshell\b/i.test(text)
    const catalog = /会话|分组|\bsessions?\b|\bgroups?\b/i.test(prompt)
    // 在用户要求登录后操作容器时，先让模型查找会话。不得把显示名称当成 sessionRef。
    this.dockerLogin =
      /docker|容器/i.test(prompt) &&
      !storage &&
      !keys &&
      scope !== 'tab' &&
      /登录|登陆|连接|\b(?:login|ssh|connect)\b/i.test(prompt) &&
      !/重连|重新连接|复核上次|reconnect/i.test(prompt)
    if (this.dockerLogin) {
      this.offered.delete('settings')
      if (scope === 'application') this.offered.delete('tabs')
      return
    }
    if (storage) this.offered.add('sftp')
    if (keys) this.offered.add('keys')
    if (docker) this.offered.add('docker')
    if (catalog && !terminal && !storage && !keys && !docker) {
      if (!/偏好|主题|设置|保活|字号|配置项|settings/i.test(prompt)) this.offered.delete('settings')
      // 明确的单项会话编辑优先提供对应的参数表，避免混淆顶层字段、patch 和批量引用。
      if (
        /会话|\bsessions?\b/i.test(prompt) &&
        !/移到|移动|排序|刷新|选择|管理窗口|重连|分组改名|删除分组/.test(prompt)
      ) {
        if (/删除|移除|\b(?:delete|remove)\b/i.test(prompt)) this.sessionAction = 'delete'
        else if (/重命名|改名|修改|编辑|\b(?:update|rename|edit)\b/i.test(prompt))
          this.sessionAction = 'update'
        else if (/新建|新增|添加|创建|\b(?:create|add)\b/i.test(prompt))
          this.sessionAction = 'create'
      }
    } else if (!(storage || keys || docker) || terminal || scope === 'tab') {
      this.offered.add('terminal_view')
      this.offered.add('terminal_input')
    }
  }
  has = (name: string): boolean => this.offered.has(name)
  focus = (name: string): string[] | undefined => {
    if (name !== 'sessions' || !this.sessionAction) return
    return this.sessionAction === 'create' || this.previousSession
      ? [this.sessionAction]
      : ['find', 'get', this.sessionAction]
  }
  guidance(): string {
    if (this.sessionAction === 'update' && this.previousSession)
      return '\n若用户要求编辑刚才的会话，直接使用已有 sessionRef 调用 sessions，action 为 update。仅在 patch 中放入用户要求变更的字段。收到工具成功回执前不得报告已修改。'
    if (this.sessionAction === 'delete' && this.previousSession)
      return '\n若用户要求删除刚才的会话，使用已有 sessionRef 作为 sessionRefs 数组元素调用 sessions，action 为 delete，由用户在应用内核对目标。'
    return ''
  }
  completed(tool: string, action: string): void {
    if (tool === 'sessions' && action === this.sessionAction) this.sessionAction = undefined
    if (this.dockerLogin && tool === 'sessions' && ['find', 'get', 'create'].includes(action))
      this.expand('tabs')
    if (tool === 'tabs' && ['open', 'reconnect', 'list'].includes(action)) {
      if (this.dockerLogin) this.expand('docker')
      else this.expand('terminal_input')
    }
  }
  expand(name: string): void {
    if (name === 'sessions') this.sessionAction = undefined
    this.offered.add(name)
    if (name === 'terminal_input') this.offered.add('terminal_view')
  }
}
