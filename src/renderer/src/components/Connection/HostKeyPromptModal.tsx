/**
 * 主机密钥确认弹窗
 *
 * `ssh2` 在握手阶段回调主进程，主进程发现「首次见到该主机」或「密钥与 known_hosts 不一致」时
 * 通过 IPC 请求用户裁决，本组件负责展示与回应。
 *
 * 首次连接默认聚焦「信任并连接」。已有记录时，无论更换密钥还是新增类型都聚焦「拒绝」。
 *
 * 多个连接同时发起时按队列逐个确认，主动取消或超时由主进程通知关闭对应弹窗。
 */
import { MovableModal } from '../Layout/movable-modal'
import { useEffect, useState, type JSX } from 'react'
import { Modal } from 'antd'
import { SafetyOutlined, WarningOutlined } from '@ant-design/icons'
import type { HostKeyPromptPayload } from '../../../../shared/host-key'
import './HostKeyPromptModal.css'

interface HostKeyPromptModalProps {
  onOpenChange?: (open: boolean) => void
}

export function HostKeyPromptModal({
  onOpenChange
}: HostKeyPromptModalProps = {}): JSX.Element | null {
  const [queue, setQueue] = useState<HostKeyPromptPayload[]>([])
  const isOpen = queue.length > 0

  useEffect(() => {
    onOpenChange?.(isOpen)
  }, [isOpen, onOpenChange])

  useEffect(() => {
    return () => onOpenChange?.(false)
  }, [onOpenChange])

  useEffect(() => {
    const disposePrompt = window.api?.ssh?.onHostKeyPrompt?.((data) => {
      setQueue((previous) =>
        previous.some((item) => item.requestId === data.requestId) ? previous : [...previous, data]
      )
    })
    const disposeClosed = window.api?.ssh?.onHostKeyPromptClosed?.((requestId) => {
      setQueue((previous) => previous.filter((item) => item.requestId !== requestId))
    })

    return () => {
      disposePrompt?.()
      disposeClosed?.()
    }
  }, [])

  const current = queue[0]
  if (!current) return null

  const respond = (decision: 'accept' | 'reject'): void => {
    window.api?.ssh?.respondHostKey?.(current.requestId, decision)
    setQueue((previous) => previous.filter((item) => item.requestId !== current.requestId))
  }

  const isChanged = current.status === 'changed'
  const newType = !!current.previousKeyType
  const knownAddress = isChanged || newType
  const target = `${current.host.includes(':') ? '[' + current.host + ']' : current.host}:${current.port}`

  return (
    <Modal
      key={current.requestId}
      centered
      zIndex={1200}
      className="hostkey-modal"
      modalRender={MovableModal}
      open
      title={
        <span className="hostkey-title">
          {knownAddress ? (
            <WarningOutlined className="hostkey-title-icon-danger" />
          ) : (
            <SafetyOutlined />
          )}
          {isChanged ? '主机密钥已变更' : newType ? '主机提供了新的密钥类型' : '确认主机密钥'}
        </span>
      }
      width={552}
      onCancel={() => respond('reject')}
      onOk={() => respond('accept')}
      okText={isChanged ? '重新信任并连接' : '信任并连接'}
      cancelText="拒绝"
      okButtonProps={{ danger: knownAddress, autoFocus: !knownAddress }}
      cancelButtonProps={{ autoFocus: knownAddress }}
      maskClosable={false}
      destroyOnHidden
      getContainer={document.body}
    >
      <div className="hostkey-body">
        <p className="hostkey-summary">
          {isChanged ? (
            <>
              <code className="hostkey-target">{target}</code> 的主机密钥与上次不同。
              服务器重装或更换密钥后可能出现这种情况，也可能有人在冒充服务器。
            </>
          ) : newType ? (
            <>
              <code className="hostkey-target">{target}</code> 此次使用的密钥类型与已保存的不同。
              请核实服务器是否重装或启用了新的密钥类型。
            </>
          ) : (
            <>
              这是首次连接 <code className="hostkey-target">{target}</code>
              ，本地没有它的密钥记录。请核对指纹后再决定是否信任。
            </>
          )}
        </p>

        <dl className="hostkey-details">
          {knownAddress && (
            <div className="hostkey-row">
              <dt>本地记录 · {current.previousKeyType || current.keyType}</dt>
              <dd>
                <code className="hostkey-fingerprint">{current.previousFingerprint}</code>
              </dd>
            </div>
          )}
          <div className="hostkey-row">
            <dt>当前指纹 · {current.keyType || '未知'}</dt>
            <dd>
              <code className="hostkey-fingerprint">{current.fingerprint}</code>
            </dd>
          </div>
        </dl>

        {knownAddress && (
          <p className="hostkey-warning">
            请通过服务器控制台或管理员核对当前指纹。无法确认时，请选择「拒绝」。
          </p>
        )}

        <p className="hostkey-hint">
          {isChanged
            ? '确认后将替换该地址和端口下同类型的旧密钥。'
            : '确认后将保存新密钥，保留其他类型的记录。'}
          系统 SSH 共用 <code>{current.knownHostsPath}</code>。
        </p>
      </div>
    </Modal>
  )
}
