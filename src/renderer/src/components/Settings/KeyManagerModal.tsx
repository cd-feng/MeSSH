import { useState, useEffect, type JSX } from 'react'
import { Modal, Table, Button, Space, Popconfirm, Select, Input, Form, message } from 'antd'
import { PlusOutlined, DeleteOutlined, ImportOutlined, CopyOutlined } from '@ant-design/icons'
import { useKeyStore, KeyInfo } from '../../stores/keyStore'

interface KeyManagerModalProps {
  open: boolean
  onClose: () => void
}

export function KeyManagerModal({ open, onClose }: KeyManagerModalProps): JSX.Element {
  const keys = useKeyStore((state) => state.keys)
  const loadKeys = useKeyStore((state) => state.loadKeys)
  const addKey = useKeyStore((state) => state.addKey)
  const removeKey = useKeyStore((state) => state.removeKey)

  const deleteKey = async (id: string): Promise<void> => {
    await window.api?.store?.deleteKey(id)
    removeKey(id)
  }

  const importKey = async (path: string, name: string): Promise<void> => {
    const key = await window.api?.store?.importKey(path, name)
    if (key) addKey(key)
  }

  const generateKeyPair = async (type: 'RSA' | 'ED25519', name: string): Promise<void> => {
    const key = await window.api?.store?.generateKeyPair(type, name)
    if (key) addKey(key)
  }

  const [isGenerating, setIsGenerating] = useState(false)
  const [form] = Form.useForm()

  useEffect(() => {
    if (open) {
      loadKeys()
    }
  }, [open, loadKeys])

  const handleDelete = async (id: string): Promise<void> => {
    try {
      await deleteKey(id)
      message.success('已删除密钥')
    } catch (error) {
      console.error('删除密钥失败:', error)
      message.error(
        error instanceof Error && error.message.includes('密钥正在使用')
          ? '密钥正在使用，请先修改关联的连接'
          : '删除密钥失败，请重试'
      )
    }
  }

  const handleImport = async (): Promise<void> => {
    if (!window.api?.dialog) return
    try {
      const path = await window.api.dialog.selectPrivateKey()
      if (path) {
        const defaultName = path.split(/[/\\]/).pop() || '导入的密钥'
        await importKey(path, defaultName)
        message.success('密钥导入成功')
      }
    } catch (error) {
      console.error('导入密钥失败:', error)
      message.error('导入密钥失败，请检查私钥文件、系统密钥库和数据库写入权限')
    }
  }

  const handleGenerate = async (): Promise<void> => {
    const values = await form.validateFields().catch(() => null)
    if (!values) return
    try {
      await generateKeyPair(values.type, values.name)
      setIsGenerating(false)
      form.resetFields()
      message.success('密钥生成成功')
    } catch (error) {
      console.error('生成密钥失败:', error)
      message.error('生成密钥失败，请检查系统密钥库和数据库写入权限')
    }
  }

  const columns = [
    {
      title: '密钥名称',
      dataIndex: 'name',
      key: 'name'
    },
    {
      title: '算法类型',
      dataIndex: 'type',
      key: 'type',
      width: 100
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      key: 'createdAt',
      width: 180,
      render: (val: number): string => {
        const d = new Date(val)
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      }
    },
    {
      title: '操作',
      key: 'action',
      width: 150,
      render: (_: unknown, record: KeyInfo): JSX.Element => (
        <Space size="small">
          {record.publicKey && (
            <Button
              type="text"
              size="small"
              icon={<CopyOutlined />}
              aria-label="复制公钥"
              onClick={async () => {
                if (!record.publicKey) return
                try {
                  await window.api.clipboard.writeText(record.publicKey)
                  message.success('公钥已复制')
                } catch {
                  message.error('复制公钥失败，请检查剪贴板权限')
                }
              }}
              title="复制公钥"
            />
          )}
          <Popconfirm
            title="确定要删除此密钥吗？"
            onConfirm={() => handleDelete(record.id)}
            okText="删除"
            cancelText="取消"
          >
            <Button type="text" danger size="small" icon={<DeleteOutlined />} />
          </Popconfirm>
        </Space>
      )
    }
  ]

  return (
    <>
      <Modal
        title="密钥管理"
        open={open}
        onCancel={onClose}
        width={650}
        footer={null}
        destroyOnHidden
      >
        <div style={{ marginBottom: 16, display: 'flex', justifyContent: 'space-between' }}>
          <Space>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setIsGenerating(true)}>
              生成新密钥
            </Button>
            <Button icon={<ImportOutlined />} onClick={handleImport}>
              导入私钥文件
            </Button>
          </Space>
        </div>

        <Table
          columns={columns}
          dataSource={keys}
          rowKey="id"
          pagination={false}
          size="small"
          scroll={{ y: 300 }}
        />
      </Modal>

      <Modal
        title="生成新密钥"
        open={isGenerating}
        onCancel={() => setIsGenerating(false)}
        onOk={handleGenerate}
        okText="生成"
        cancelText="取消"
        destroyOnHidden
      >
        <Form form={form} layout="vertical" initialValues={{ type: 'ED25519' }}>
          <Form.Item
            name="name"
            label="密钥名称"
            rules={[{ required: true, message: '请输入密钥名称' }]}
          >
            <Input placeholder="例如：my_prod_server_key" />
          </Form.Item>
          <Form.Item name="type" label="加密算法">
            <Select
              options={[
                { value: 'ED25519', label: 'ED25519 (推荐，较新且快)' },
                { value: 'RSA', label: 'RSA (最兼容，2048位)' }
              ]}
            />
          </Form.Item>
        </Form>
      </Modal>
    </>
  )
}
