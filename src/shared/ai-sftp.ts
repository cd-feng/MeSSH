/** 只在 MeSSH 内部窗口路由使用。模型只拿到有限的已确认目录摘要。 */
export interface AiSftpView {
  sessionId: string
  viewId: string
  path: string
  revision: number
  busy: boolean
}

export type AiSftpUiCommand = { type: 'sftp' } & (
  | { action: 'dock'; sessionId: string }
  | { action: 'navigate'; view: AiSftpView; path: string }
)
