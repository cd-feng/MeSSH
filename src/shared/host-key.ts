export type HostKeyDecision = 'accept' | 'reject'

/** 仅把 SHA256 指纹传到发起连接的窗口。新增算法也展示该地址已知的一条记录。 */
export interface HostKeyPromptPayload {
  requestId: string
  host: string
  port: number
  keyType: string
  fingerprint: string
  status: 'unknown' | 'changed'
  previousKeyType?: string
  previousFingerprint?: string
  knownHostsPath: string
}

export type HostKeyPromptInfo = Omit<HostKeyPromptPayload, 'requestId'>
