/**
 * 独立的新建和编辑会话窗口
 */
import { useRef, useState, useEffect, type JSX } from 'react'
import { registerCatalogView } from '../Ai/catalog-view'
import { Form, Input, InputNumber, Select, Button, Space, ColorPicker, App as AntApp } from 'antd'
import type { StoredConnection } from '../../../../shared/store'
import { useConnectionStore } from '../../stores/connectionStore'
import { useKeyStore } from '../../stores/keyStore'
import { SettingOutlined } from '@ant-design/icons'
import './ConnectionForm.css'

interface ConnectionFormProps {
  editing?: StoredConnection
  defaultGroupId?: string
  onClose: () => void
  onConnect: (id: string) => void
}

export function ConnectionForm({
  editing,
  defaultGroupId,
  onClose,
  onConnect
}: ConnectionFormProps): JSX.Element {
  const [form] = Form.useForm()
  const pending = useRef<((saved: boolean) => void) | null>(null)
  const authType =
    (Form.useWatch('authType', form) as 'auto' | 'password' | 'key' | undefined) ?? 'auto'
  const [loading, setLoading] = useState(false)
  const { message } = AntApp.useApp()
  const groups = useConnectionStore((state) => state.groups)
  const { keys, loadKeys } = useKeyStore()

  // 编辑会话使用加载时的快照，其他窗口的刷新不会重置表单。
  useEffect(() => {
    if (editing) void loadKeys()
  }, [editing, loadKeys])

  useEffect(() => {
    if (!editing) return
    const unregister = registerCatalogView((command, signal) => {
      if (
        command.action !== 'login_form' ||
        command.sessionId !== editing.id ||
        form.isFieldsTouched() ||
        pending.current ||
        signal.aborted
      )
        return false
      form.setFieldsValue({
        username: command.username ?? editing.username,
        authType: command.mode === 'key' ? 'key' : 'password',
        keyId: command.keyId,
        password: undefined,
        passphrase: undefined
      })
      return new Promise<boolean>((resolve) => {
        const stop = (): void => finish(false)
        const finish = (saved: boolean): void => {
          signal.removeEventListener('abort', stop)
          pending.current = null
          resolve(saved)
        }
        pending.current = finish
        signal.addEventListener('abort', stop, { once: true })
      })
    })
    return () => {
      unregister()
      pending.current?.(false)
    }
  }, [editing, form])

  const handleSave = async (connect: boolean): Promise<void> => {
    const values = await form.validateFields().catch(() => null)
    if (!values || loading) return
    setLoading(true)
    try {
      // 编辑器与管理窗口、登录弹窗可并行操作，不恢复已删除的会话或覆盖刚记住的凭据。
      if (editing) {
        const latest = await window.api.store.getConnection(editing.id)
        if (!latest) {
          message.warning('该会话已被删除，无法保存')
          return
        }
        if (
          latest.username !== editing.username ||
          latest.keyId !== editing.keyId ||
          latest.password !== editing.password ||
          latest.passphrase !== editing.passphrase
        ) {
          message.warning('登录信息已更新，请关闭窗口后重新编辑')
          return
        }
        if (!form.isFieldTouched('groupId')) values.groupId = latest.groupId
      }
      const connConfig: StoredConnection = {
        id: editing?.id || crypto.randomUUID(),
        name: values.name?.trim() || values.host.trim(),
        host: values.host.trim(),
        port: values.port || 22,
        username: editing ? values.username?.trim() || '' : '',
        authType: editing && values.authType === 'key' ? 'key' : 'password',
        password:
          editing && values.authType === 'password' ? values.password || undefined : undefined,
        keyId: editing && values.authType === 'key' ? values.keyId : undefined,
        passphrase:
          editing && values.authType === 'key' ? values.passphrase || undefined : undefined,
        groupId: values.groupId || 'default',
        color: typeof values.color === 'string' ? values.color : values.color?.toHexString?.(),
        createdAt: editing?.createdAt ?? Date.now()
      }
      await window.api.store.saveConnection(connConfig)
      if (pending.current) {
        pending.current(true)
        // 先让主进程收到本机保存结果，再销毁当前窗口。
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      if (connect) onConnect(connConfig.id)
      onClose()
    } catch (error) {
      console.error('保存会话失败:', error)
      message.error('保存会话失败，请检查分组、密钥和数据库写入权限')
    } finally {
      setLoading(false)
    }
  }

  return (
    <main className="session-editor">
      <div className="editor-body">
        <Form
          form={form}
          layout="vertical"
          className="connection-form"
          initialValues={{
            port: 22,
            groupId: defaultGroupId || 'default',
            ...editing,
            authType: editing?.keyId ? 'key' : editing?.password ? 'password' : 'auto'
          }}
        >
          <Form.Item label="会话名称" name="name">
            <Input autoFocus placeholder="可选，默认使用主机地址" />
          </Form.Item>

          <div className="form-row">
            <Form.Item
              label="主机地址"
              name="host"
              rules={[{ required: true, whitespace: true, message: '请输入主机地址' }]}
              className="form-row-item flex-1"
            >
              <Input placeholder="192.168.1.100 或 example.com" />
            </Form.Item>
            <Form.Item
              label="端口"
              name="port"
              rules={[{ type: 'integer', min: 1, max: 65535, message: '请输入有效端口' }]}
              className="form-row-item port-field"
            >
              <InputNumber min={1} max={65535} />
            </Form.Item>
          </div>

          {editing && (
            <>
              <div className="form-row">
                <Form.Item
                  className="form-row-item flex-1"
                  name="username"
                  label="用户名"
                  dependencies={['authType']}
                  rules={[
                    {
                      required: authType === 'key' || authType === 'password',
                      whitespace: true,
                      message: '保存凭据需要用户名'
                    }
                  ]}
                >
                  <Input placeholder="留空则连接时询问" autoComplete="off" />
                </Form.Item>
                <Form.Item className="form-row-item flex-1" label="登录凭据" name="authType">
                  <Select
                    options={[
                      { label: '连接时询问', value: 'auto' },
                      { label: '保存密码', value: 'password' },
                      { label: '使用密钥', value: 'key' }
                    ]}
                  />
                </Form.Item>
              </div>
              {authType === 'password' && (
                <Form.Item
                  label="密码"
                  name="password"
                  extra="留空保存可清除原密码，连接时重新询问"
                >
                  <Input.Password placeholder="连接时输入" autoComplete="new-password" />
                </Form.Item>
              )}
              {authType === 'key' && (
                <div className="form-row">
                  <Form.Item
                    className="form-row-item flex-1"
                    label="登录密钥"
                    name="keyId"
                    rules={[{ required: true, message: '请选择密钥' }]}
                  >
                    <Select
                      placeholder="选择已托管的密钥"
                      options={keys.map((k) => ({ label: k.name, value: k.id }))}
                      popupRender={(menu) => (
                        <>
                          {menu}
                          <Button
                            block
                            type="text"
                            icon={<SettingOutlined />}
                            onClick={() => window.api.window.openKeys()}
                          >
                            管理密钥
                          </Button>
                        </>
                      )}
                    />
                  </Form.Item>
                  <Form.Item className="form-row-item flex-1" label="私钥口令" name="passphrase">
                    <Input.Password placeholder="可留空，登录时询问" autoComplete="new-password" />
                  </Form.Item>
                </div>
              )}
            </>
          )}

          <div className="form-row">
            <Form.Item label="分组" name="groupId" className="form-row-item flex-1">
              <Select
                options={groups.map((g) => ({
                  label: g.name,
                  value: g.id
                }))}
              />
            </Form.Item>
            <Form.Item label="标识色" name="color" className="form-row-item">
              <ColorPicker size="small" />
            </Form.Item>
          </div>
          {!editing && (
            <div className="login-note">
              连接时输入用户名，MeSSH 会自动识别服务器支持的登录方式。
            </div>
          )}
        </Form>
      </div>
      <div className="form-footer">
        <Button onClick={onClose}>取消</Button>
        <Space>
          <Button onClick={() => void handleSave(false)} loading={loading}>
            保存
          </Button>
          <Button type="primary" onClick={() => void handleSave(true)} loading={loading}>
            保存并连接
          </Button>
        </Space>
      </div>
    </main>
  )
}
