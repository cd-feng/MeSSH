import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { App as AntApp, Button, Spin } from 'antd'
import { SessionManager } from '../Layout/SessionManager'
import { sessionAddress } from '../Layout/recent-sessions'
import { useSettingsStore } from '../../stores/settingsStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { SftpPanel } from './SftpPanel'
import { registerFileWindow, sftpPaths } from './ai-sftp'

export function FileWindow(): JSX.Element {
  const { message } = AntApp.useApp()
  const [session, setSession] = useState<{ id: string; label: string; connecting: boolean } | null>(
    null
  )
  const current = useRef<string | null>(null)
  const release = useCallback((id: string): void => {
    if (current.current !== id) return
    current.current = null
    sftpPaths.delete(id)
    window.api.ssh.disconnect(id)
    setSession(null)
  }, [])
  useEffect(
    () =>
      registerFileWindow({
        release,
        current: () => current.current,
        attach: (id, label) => {
          if (current.current) return false
          current.current = id
          setSession({ id, label, connecting: false })
          return true
        }
      }),
    [release]
  )
  useEffect(() => {
    const id = session?.id
    if (!id) return
    const closed = (): void => {
      if (current.current !== id) return
      release(id)
      message.warning('文件连接已断开')
    }
    const disposeClose = window.api.ssh.onClosed(id, closed)
    const disposeError = window.api.ssh.onError(id, closed)
    return () => {
      disposeClose()
      disposeError()
    }
  }, [session?.id, message, release])

  const connect = async (connectionId: string): Promise<void> => {
    const item = useConnectionStore.getState().connections.find((c) => c.id === connectionId)
    if (!item || current.current) return
    const id = crypto.randomUUID()
    current.current = id
    const label = item.name + ' · ' + sessionAddress(item)
    setSession({ id, label, connecting: true })
    try {
      const { connectionTimeout, keepaliveInterval } = useSettingsStore.getState().settings
      const result = await window.api.ssh.connect({
        sessionId: id,
        connectionId,
        timeout: connectionTimeout,
        keepaliveInterval
      })
      if (current.current !== id) {
        if (result.success) window.api.ssh.disconnect(id)
        return
      }
      if (!result.success) {
        release(id)
        if (!result.cancelled) message.error(result.error || '无法连接服务器')
        return
      }
      if (result.warning) message.warning(result.warning)
      setSession({ id, label, connecting: false })
    } catch {
      if (current.current === id) {
        release(id)
        message.error('无法建立文件连接')
      }
    }
  }

  if (!session) return <SessionManager files onConnect={connect} />
  if (session.connecting)
    return (
      <main className="file-connecting">
        <Spin />
        <span>正在连接 {session.label}</span>
        <Button onClick={() => release(session.id)}>取消</Button>
      </main>
    )
  return (
    <main className="file-workspace">
      <SftpPanel
        key={session.id}
        sessionId={session.id}
        hostLabel={session.label}
        onClose={() => release(session.id)}
      />
    </main>
  )
}
