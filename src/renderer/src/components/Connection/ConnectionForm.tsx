/**
 * 连接配置表单弹窗
 */
import { useState, useEffect, type JSX } from 'react'
import {
  Modal,
  Form,
  Input,
  InputNumber,
  Select,
  Button,
  Space,
  ColorPicker,
  App as AntApp
} from 'antd'
import type { ConnectionConfig } from '../../stores/connectionStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { useKeyStore } from '../../stores/keyStore'
import { KeyManagerModal } from '../Settings/KeyManagerModal'
import { SettingOutlined } from '@ant-design/icons'
import type { QuickConnectTarget } from '../../utils/quickConnect'
import './ConnectionForm.css'

interface ConnectionFormProps {
  open: boolean
  editingId?: string | null
  defaultGroupId?: string
  initialTarget?: QuickConnectTarget | null
  onClose: () => void
  onConnect?: (connection: ConnectionConfig) => void
}

export function ConnectionForm({
  open,
  editingId,
  defaultGroupId,
  initialTarget,
  onClose,
  onConnect
}: ConnectionFormProps): JSX.Element {
  const [form] = Form.useForm()
  const authType = (Form.useWatch('authType', form) as 'password' | 'key' | undefined) ?? 'password'
  const [loading, setLoading] = useState(false)
  const [keyManagerOpen, setKeyManagerOpen] = useState(false)
  const { message } = AntApp.useApp()
  const { connections, groups, addConnection, updateConnection } = useConnectionStore()
  const { keys, loadKeys } = useKeyStore()

  const isEditing = !!editingId
  const title = isEditing ? '编辑连接' : '新建连接'

  // 编辑模式下填充表单
  useEffect(() => {
    if (open && editingId) {
      const conn = connections.find((c) => c.id === editingId)
      if (conn) {
        form.setFieldsValue({
          name: conn.name,
          host: conn.host,
          port: conn.port,
          username: conn.username,
          authType: conn.authType,
          password: conn.password,
          keyId: conn.keyId,
          passphrase: conn.passphrase,
          groupId: conn.groupId || 'default',
          color: conn.color
        })
      }
    } else if (open) {
      form.resetFields()
      form.setFieldsValue({
        port: 22,
        authType: 'password',
        groupId: defaultGroupId || 'default',
        username: initialTarget?.username,
        host: initialTarget?.host,
        ...(initialTarget ? { port: initialTarget.port } : {})
      })
    }
  }, [open, editingId, connections, defaultGroupId, form, initialTarget])

  // 当弹窗打开且选中了密钥连接时，确保加载一次 keys
  useEffect(() => {
    if (open) {
      loadKeys()
    }
  }, [open, loadKeys])

  // (不再直接选择本地私钥文件)

  const handleSave = async (): Promise<void> => {
    const values = await form.validateFields().catch(() => null)
    if (!values) return
    setLoading(true)
    try {
      const connConfig: ConnectionConfig = {
        id: editingId || crypto.randomUUID(),
        name: values.name || `${values.username}@${values.host}`,
        host: values.host,
        port: values.port || 22,
        username: values.username,
        authType: values.authType,
        password: values.authType === 'password' ? values.password : undefined,
        keyId: values.authType === 'key' ? values.keyId : undefined,
        passphrase: values.authType === 'key' ? values.passphrase : undefined,
        groupId: values.groupId || 'default',
        color: typeof values.color === 'string' ? values.color : values.color?.toHexString?.(),
        createdAt: isEditing
          ? connections.find((c) => c.id === editingId)?.createdAt || Date.now()
          : Date.now()
      }

      // 持久化存储
      if (window.api?.store) {
        await window.api.store.saveConnection(connConfig)
      }

      // 更新 Zustand 状态
      if (isEditing) {
        updateConnection(editingId, connConfig)
      } else {
        addConnection(connConfig)
      }

      onClose()
    } catch (error) {
      console.error('保存连接失败:', error)
      message.error('保存连接失败，请检查系统密钥库和数据库写入权限')
    } finally {
      setLoading(false)
    }
  }

  const handleSaveAndConnect = async (): Promise<void> => {
    const values = await form.validateFields().catch(() => null)
    if (!values) return
    setLoading(true)
    try {
      const connConfig: ConnectionConfig = {
        id: editingId || crypto.randomUUID(),
        name: values.name || `${values.username}@${values.host}`,
        host: values.host,
        port: values.port || 22,
        username: values.username,
        authType: values.authType,
        password: values.authType === 'password' ? values.password : undefined,
        keyId: values.authType === 'key' ? values.keyId : undefined,
        passphrase: values.authType === 'key' ? values.passphrase : undefined,
        groupId: values.groupId || 'default',
        color: typeof values.color === 'string' ? values.color : values.color?.toHexString?.(),
        createdAt: isEditing
          ? connections.find((c) => c.id === editingId)?.createdAt || Date.now()
          : Date.now()
      }

      if (window.api?.store) {
        await window.api.store.saveConnection(connConfig)
      }

      if (isEditing) {
        updateConnection(editingId, connConfig)
      } else {
        addConnection(connConfig)
      }

      onClose()
      onConnect?.(connConfig)
    } catch (error) {
      console.error('保存并连接失败:', error)
      message.error('保存失败，请检查系统密钥库和数据库写入权限。未发起 SSH 连接')
    } finally {
      setLoading(false)
    }
  }

  return (
    <Modal
      title={title}
      open={open}
      onCancel={onClose}
      maskClosable={false}
      width={500}
      footer={
        <div className="form-footer">
          <Button onClick={onClose}>取消</Button>
          <Space>
            <Button onClick={handleSave} loading={loading}>
              保存
            </Button>
            <Button type="primary" onClick={handleSaveAndConnect} loading={loading}>
              保存并连接
            </Button>
          </Space>
        </div>
      }
      destroyOnHidden
    >
      <KeyManagerModal
        open={keyManagerOpen}
        onClose={() => {
          setKeyManagerOpen(false)
          loadKeys()
        }}
      />

      <Form
        form={form}
        layout="vertical"
        className="connection-form"
        initialValues={{
          port: 22,
          authType: 'password',
          groupId: 'default'
        }}
      >
        <Form.Item label="连接名称" name="name">
          <Input placeholder="可选，默认为 user@host" />
        </Form.Item>

        <div className="form-row">
          <Form.Item
            label="主机地址"
            name="host"
            rules={[{ required: true, message: '请输入主机地址' }]}
            className="form-row-item flex-1"
          >
            <Input placeholder="192.168.1.100 或 example.com" />
          </Form.Item>
          <Form.Item label="端口" name="port" className="form-row-item port-field">
            <InputNumber min={1} max={65535} />
          </Form.Item>
        </div>

        <Form.Item
          label="用户名"
          name="username"
          rules={[{ required: true, message: '请输入用户名' }]}
        >
          <Input placeholder="root" />
        </Form.Item>

        <Form.Item label="认证方式" name="authType">
          <Select
            options={[
              { label: '密码认证', value: 'password' },
              { label: '密钥认证', value: 'key' }
            ]}
          />
        </Form.Item>

        {authType === 'password' ? (
          <Form.Item
            label="密码"
            name="password"
            rules={[{ required: true, message: '请输入密码' }]}
          >
            <Input.Password placeholder="请输入密码" />
          </Form.Item>
        ) : (
          <>
            <Form.Item
              label="选择系统密钥"
              name="keyId"
              rules={[{ required: true, message: '请选择或新建一个密钥' }]}
            >
              <Select
                placeholder="请选择已托管的私钥"
                options={keys.map((k) => ({ label: k.name, value: k.id }))}
                dropdownRender={(menu) => (
                  <>
                    {menu}
                    <div style={{ padding: '8px 8px 4px 8px' }}>
                      <Button
                        type="dashed"
                        block
                        icon={<SettingOutlined />}
                        onClick={() => setKeyManagerOpen(true)}
                      >
                        管理密钥
                      </Button>
                    </div>
                  </>
                )}
              />
            </Form.Item>
            <Form.Item
              label="私钥口令"
              name="passphrase"
              extra="仅加密私钥需要，未设置口令时请留空"
            >
              <Input.Password placeholder="可选" autoComplete="off" />
            </Form.Item>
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
      </Form>
    </Modal>
  )
}
