/**
 * 主机密钥确认弹窗
 *
 * `ssh2` 在握手阶段回调主进程，主进程发现「首次见到该主机」或「密钥与 known_hosts 不一致」时
 * 通过 IPC 请求用户裁决，本组件负责展示与回应。
 *
 * 两种情形的默认焦点不同，这是刻意的：
 * - `unknown`（首次连接）：默认聚焦「接受并保存」，因为这是首次连接的常规动作；
 * - `changed`（密钥变更）：默认聚焦「拒绝」，因为密钥变更正是中间人攻击的典型特征，
 *   不能让用户顺手回车就放行。
 *
 * 多个连接同时发起时按队列逐个确认；连接中止或超时由主进程发 closed 事件关闭对应弹窗。
 */
import { MovableModal } from '../Layout/movable-modal'
import { useEffect, useState, type JSX } from 'react'
import { Modal } from 'antd'
import { SafetyOutlined, WarningOutlined } from '@ant-design/icons'
import './HostKeyPromptModal.css'

interface HostKeyPromptData {
  requestId: string
  host: string
  port: number
  keyType: string
  fingerprint: string
  status: 'unknown' | 'changed'
  previousFingerprint?: string
  knownHostsPath: string
}

export function HostKeyPromptModal(): JSX.Element | null {
  const [queue, setQueue] = useState<HostKeyPromptData[]>([])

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
  const target = `${current.host}:${current.port}`

  return (
    <Modal
      modalRender={MovableModal}
      open
      title={
        <span className="hostkey-title">
          {isChanged ? (
            <WarningOutlined className="hostkey-title-icon-danger" />
          ) : (
            <SafetyOutlined />
          )}
          {isChanged ? '主机密钥已变更' : '确认主机密钥'}
        </span>
      }
      width={520}
      onCancel={() => respond('reject')}
      onOk={() => respond('accept')}
      okText={isChanged ? '接受并更新' : '接受并保存'}
      cancelText="拒绝"
      okButtonProps={{ danger: isChanged, autoFocus: !isChanged }}
      cancelButtonProps={{ autoFocus: isChanged }}
      maskClosable={false}
      destroyOnHidden
      getContainer={document.body}
    >
      <div className="hostkey-body">
        <p className="hostkey-summary">
          {isChanged ? (
            <>
              服务器 <code className="hostkey-target">{target}</code> 提供的密钥与本地记录
              <strong>不一致</strong>
              。这可能是因为服务器重装或更换了密钥，也可能是有人正在拦截你的连接。
            </>
          ) : (
            <>
              这是首次连接 <code className="hostkey-target">{target}</code>
              ，本地没有它的密钥记录。请核对指纹后再决定是否信任。
            </>
          )}
        </p>

        <dl className="hostkey-details">
          <div className="hostkey-row">
            <dt>密钥类型</dt>
            <dd>
              <code>{current.keyType || '未知'}</code>
            </dd>
          </div>

          {isChanged ? (
            <>
              <div className="hostkey-row">
                <dt>本地记录</dt>
                <dd>
                  <code className="hostkey-fingerprint hostkey-fingerprint-old">
                    {current.previousFingerprint ?? '（无法解析）'}
                  </code>
                </dd>
              </div>
              <div className="hostkey-row">
                <dt>服务器提供</dt>
                <dd>
                  <code className="hostkey-fingerprint hostkey-fingerprint-new">
                    {current.fingerprint}
                  </code>
                </dd>
              </div>
            </>
          ) : (
            <div className="hostkey-row">
              <dt>指纹</dt>
              <dd>
                <code className="hostkey-fingerprint">{current.fingerprint}</code>
              </dd>
            </div>
          )}
        </dl>

        {isChanged && (
          <p className="hostkey-warning">
            如果你无法解释这次变更，请选择「拒绝」。接受后本地旧记录会被这条新密钥覆盖。
          </p>
        )}

        <p className="hostkey-hint">
          {isChanged ? '更新后写入' : '接受后写入'} <code>{current.knownHostsPath}</code>
          ，与系统 <code>ssh</code> 共用同一份信任记录。
        </p>
      </div>
    </Modal>
  )
}
