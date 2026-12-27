/** 只在 MeSSH 内部窗口路由使用。模型只拿到 fileRef 和有限的已确认目录摘要。 */
export interface AiSftpView {
  sessionId: string
  viewId: string
  path: string
  revision: number
  busy: boolean
  hidden?: boolean
}

export type AiSftpUiCommand = { type: 'sftp' } & (
  | { action: 'state' }
  | { action: 'dock'; sessionId: string }
  | { action: 'attach'; sessionId: string; label: string }
  | { action: 'snapshot'; sessionId: string }
  | { action: 'navigate'; view: AiSftpView; path: string }
  | { action: 'resize'; view: AiSftpView; width: number }
  | { action: 'hide' | 'close' | 'release'; view: AiSftpView }
  | { action: 'settled'; sessionId: string }
)
