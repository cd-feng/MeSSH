import { MovableModal } from '../Layout/movable-modal'
import { useState, useEffect, type JSX } from 'react'
import { Modal, Table, Button, Space, Popconfirm, Select, Input, Form, App as AntApp } from 'antd'
import {
  PlusOutlined,
  DeleteOutlined,
  ImportOutlined,
  CopyOutlined,
  EditOutlined,
  DownloadOutlined
} from '@ant-design/icons'
import { useKeyStore, type KeyInfo } from '../../stores/keyStore'

interface KeyManagerModalProps {
  open: boolean
  onClose: () => void
}

export function KeyManagerModal({ open, onClose }: KeyManagerModalProps): JSX.Element {
  const { message } = AntApp.useApp()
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

  const exportPublicKey = async (id: string): Promise<void> => {
    try {
      const saved = await window.api.store.exportPublicKey(id)
      if (saved) message.success({ content: '公钥已保存至 ' + saved, key: 'save-pub' })
      else message.info({ content: '已取消保存公钥，仍可在密钥管理器中下载', key: 'save-pub' })
    } catch {
      message.error('保存公钥失败，密钥仍在管理器中，请重新下载')
    }
  }

  const [renaming, setRenaming] = useState<KeyInfo | null>(null)
  const [name, setName] = useState('')
  const rename = async (): Promise<void> => {
    if (!renaming || !name.trim()) return
    try {
      await window.api.store.renameKey(renaming.id, name.trim())
      await loadKeys()
      setRenaming(null)
      message.success('密钥已重命名')
    } catch {
      message.error('重命名失败，请检查密钥是否仍存在')
    }
  }
  const [generating, setGenerating] = useState(false)
  const [generatorOpen, setGeneratorOpen] = useState(false)
  const [form] = Form.useForm()

  useEffect(() => {
    if (open) {
      loadKeys()
    }
    window.api?.window?.setKeysOpen?.(open)
    return () => {
      if (open) window.api?.window?.setKeysOpen?.(false)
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
    if (!values || generating) return
    setGenerating(true)
    try {
      const key = await window.api.store.generateKeyPair(values.type, values.name.trim())
      addKey(key)
      setGeneratorOpen(false)
      form.resetFields()
      message.success({ content: '私钥已保存到密钥管理器，请选择公钥的保存位置', key: 'save-pub' })
      await exportPublicKey(key.id)
    } catch (error) {
      console.error('生成密钥失败:', error)
      message.error('生成密钥失败，请检查系统密钥库和数据库写入权限')
    } finally {
      setGenerating(false)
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
        <Space size={4}>
          <Button
            type="text"
            size="small"
            title="重命名密钥"
            aria-label={'重命名 ' + record.name}
            icon={<EditOutlined />}
            onClick={() => {
              setName(record.name)
              setRenaming(record)
            }}
          />
          {record.publicKey && (
            <Button
              icon={<DownloadOutlined />}
              type="text"
              size="small"
              title="下载公钥"
              aria-label="下载公钥"
              onClick={() => void exportPublicKey(record.id)}
            />
          )}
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
        modalRender={MovableModal}
        centered
        title="密钥管理器"
        zIndex={1100}
        open={open}
        maskClosable={false}
        onCancel={onClose}
        width={650}
        footer={null}
        destroyOnHidden
      >
        <div style={{ marginBottom: 16, display: 'flex', justifyContent: 'space-between' }}>
          <Space>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setGeneratorOpen(true)}>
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
          scroll={keys.length > 7 ? { y: 300 } : undefined}
        />
      </Modal>

      <Modal
        modalRender={MovableModal}
        centered
        width={360}
        zIndex={1110}
        open={!!renaming}
        maskClosable={false}
        title="重命名密钥"
        okText="保存"
        cancelText="取消"
        onOk={rename}
        okButtonProps={{ disabled: !name.trim() || name.trim() === renaming?.name }}
        onCancel={() => setRenaming(null)}
        destroyOnHidden
      >
        <Input
          autoFocus
          aria-label="密钥名称"
          value={name}
          onChange={(event) => setName(event.target.value)}
          onPressEnter={() => {
            if (name.trim() !== renaming?.name) void rename()
          }}
        />
      </Modal>

      <Modal
        modalRender={MovableModal}
        centered
        title="生成新密钥"
        zIndex={1110}
        open={generatorOpen}
        maskClosable={false}
        onCancel={() => setGeneratorOpen(false)}
        onOk={handleGenerate}
        confirmLoading={generating}
        okText="生成并保存公钥"
        cancelText="取消"
        destroyOnHidden
      >
        <Form form={form} layout="vertical" initialValues={{ type: 'ED25519' }}>
          <Form.Item
            name="name"
            label="密钥名称"
            rules={[{ required: true, whitespace: true, message: '请输入密钥名称' }]}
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
