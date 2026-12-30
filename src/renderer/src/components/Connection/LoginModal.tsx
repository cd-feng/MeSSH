import { MovableModal } from '../Layout/movable-modal'
import { useEffect, useRef, useState, type JSX } from 'react'
import { Button, Checkbox, Form, Input, Modal, Segmented, Select } from 'antd'
import { UserOutlined, LockOutlined, KeyOutlined } from '@ant-design/icons'
import type { LoginAnswer, LoginPrompt, LoginMethod } from '../../../../shared/store'
import { useKeyStore } from '../../stores/keyStore'
import './ConnectionForm.css'

function LoginStep({ prompt, onKeys }: { prompt: LoginPrompt; onKeys: () => void }): JSX.Element {
  const { username, methods, requestId, host, port } = prompt
  const identify = !username
  const keys = useKeyStore((state) => state.keys)
  const [method, setMethod] = useState<LoginMethod>(
    prompt.keyId && methods.includes('key') ? 'key' : (methods[0] ?? 'password')
  )
  const [rememberUser, setRememberUser] = useState(prompt.rememberUsername)
  const [remember, setRemember] = useState(
    !prompt.oneTime && !!prompt.keyId && methods.includes('key')
  )
  const [rememberPhrase, setRememberPhrase] = useState(false)
  const [form] = Form.useForm()
  const submitted = useRef(false)
  useEffect(() => {
    if (methods.includes('key')) void useKeyStore.getState().loadKeys()
  }, [methods])
  const reply = (value: LoginAnswer | null): void => {
    if (submitted.current) return
    submitted.current = true
    window.api.ssh.answerLogin(requestId, value)
  }
  const submit = (values: LoginAnswer): void => {
    if (identify) {
      reply({ username: values.username.trim(), rememberUsername: rememberUser })
      return
    }
    reply({
      username,
      rememberUsername: rememberUser,
      method,
      ...(method === 'password'
        ? { password: values.password }
        : { keyId: values.keyId, passphrase: values.passphrase }),
      rememberCredential: rememberUser && remember,
      rememberPassphrase: rememberUser && remember && rememberPhrase
    })
  }
  return (
    <Modal
      modalRender={MovableModal}
      open
      centered
      width={380}
      title={identify ? '输入用户名' : '登录验证'}
      className="login-dialog"
      onCancel={() => reply(null)}
      onOk={() => form.submit()}
      okText={identify ? '下一步' : '登录'}
      cancelText="取消"
      maskClosable={false}
      destroyOnHidden
    >
      <div className="login-destination">
        <strong>{prompt.name}</strong>
        <span>
          {username && username + '@'}
          {host.includes(':') ? '[' + host + ']' : host}:{port}
        </span>
      </div>
      {prompt.hint && (
        <p className="login-hint" role="alert">
          {prompt.hint}
        </p>
      )}
      <Form
        form={form}
        layout="vertical"
        preserve={false}
        onFinish={submit}
        initialValues={{ keyId: prompt.keyId }}
      >
        {identify ? (
          <Form.Item
            label="用户名"
            name="username"
            rules={[{ required: true, whitespace: true, message: '请输入用户名' }]}
          >
            <Input
              autoFocus
              autoComplete="username"
              prefix={<UserOutlined />}
              placeholder="服务器登录用户名"
              onPressEnter={(e) => {
                e.preventDefault()
                form.submit()
              }}
            />
          </Form.Item>
        ) : (
          <>
            {methods.length > 1 && (
              <Segmented
                block
                value={method}
                options={[
                  { label: '密码登录', value: 'password', icon: <LockOutlined /> },
                  { label: '密钥登录', value: 'key', icon: <KeyOutlined /> }
                ]}
                onChange={(value) => {
                  setMethod(value as LoginMethod)
                  setRemember(false)
                  setRememberPhrase(false)
                }}
              />
            )}
            {method === 'password' ? (
              <Form.Item
                name="password"
                label="密码"
                rules={[{ required: true, message: '请输入登录密码' }]}
              >
                <Input.Password
                  autoFocus
                  autoComplete="current-password"
                  placeholder="输入登录密码"
                  onPressEnter={(e) => {
                    e.preventDefault()
                    form.submit()
                  }}
                />
              </Form.Item>
            ) : (
              <>
                <Form.Item
                  name="keyId"
                  label={
                    <span>
                      登录密钥{' '}
                      <Button type="link" size="small" onClick={onKeys}>
                        密钥管理器
                      </Button>
                    </span>
                  }
                  rules={[{ required: true, message: '请选择登录密钥' }]}
                >
                  <Select
                    autoFocus
                    placeholder={keys.length ? '选择已托管的密钥' : '请先在密钥管理器中添加密钥'}
                    options={keys.map((key) => ({ label: key.name, value: key.id }))}
                  />
                </Form.Item>
                <Form.Item name="passphrase" label="私钥口令">
                  <Input.Password
                    placeholder="仅加密私钥需要"
                    autoComplete="off"
                    onPressEnter={(e) => {
                      e.preventDefault()
                      form.submit()
                    }}
                  />
                </Form.Item>
              </>
            )}
          </>
        )}
        {!prompt.oneTime && (
          <div className="login-options">
            <Checkbox
              checked={rememberUser}
              onChange={(e) => {
                setRememberUser(e.target.checked)
                if (!e.target.checked) {
                  setRemember(false)
                  setRememberPhrase(false)
                }
              }}
            >
              记住用户名
            </Checkbox>
            {!identify && (
              <Checkbox
                checked={remember}
                onChange={(e) => {
                  setRemember(e.target.checked)
                  if (e.target.checked) setRememberUser(true)
                  else setRememberPhrase(false)
                }}
              >
                {method === 'password' ? '记住密码' : '记住密钥选择'}
              </Checkbox>
            )}
            {!identify && method === 'key' && remember && (
              <Checkbox
                checked={rememberPhrase}
                onChange={(e) => setRememberPhrase(e.target.checked)}
              >
                记住口令
              </Checkbox>
            )}
          </div>
        )}
      </Form>
    </Modal>
  )
}

export function LoginModal({
  onKeys,
  onOpenChange
}: {
  onKeys: () => void
  onOpenChange?: (open: boolean) => void
}): JSX.Element | null {
  const [queue, setQueue] = useState<LoginPrompt[]>([])
  const isOpen = queue.length > 0
  useEffect(() => {
    onOpenChange?.(isOpen)
  }, [isOpen, onOpenChange])
  useEffect(() => {
    return () => onOpenChange?.(false)
  }, [onOpenChange])
  useEffect(() => {
    const stop = window.api.ssh.onLoginPrompt((data) => setQueue((list) => [...list, data]))
    const close = window.api.ssh.onLoginClosed((id) =>
      setQueue((list) => list.filter((item) => item.requestId !== id))
    )
    return () => {
      stop()
      close()
    }
  }, [])
  const current = queue[0]
  return current ? <LoginStep key={current.requestId} prompt={current} onKeys={onKeys} /> : null
}
