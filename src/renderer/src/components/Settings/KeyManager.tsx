import { MovableModal } from '../Layout/movable-modal'
import { useState, useEffect, type JSX } from 'react'
import { Modal, Button, Empty, Popconfirm, Select, Input, Form, Tooltip, App as AntApp } from 'antd'
import {
  PlusOutlined,
  DeleteOutlined,
  ImportOutlined,
  CopyOutlined,
  EditOutlined,
  DownloadOutlined,
  KeyOutlined,
  SearchOutlined
} from '@ant-design/icons'
import { useKeyStore, type KeyInfo } from '../../stores/keyStore'
import './KeyManager.css'

function formatCreatedAt(val: number): string {
  const d = new Date(val)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function KeyManager(): JSX.Element {
  const { message } = AntApp.useApp()
  const keys = useKeyStore((state) => state.keys)
  const loadKeys = useKeyStore((state) => state.loadKeys)
  const addKey = useKeyStore((state) => state.addKey)
  const removeKey = useKeyStore((state) => state.removeKey)

  const [search, setSearch] = useState('')
  const [renaming, setRenaming] = useState<KeyInfo | null>(null)
  const [name, setName] = useState('')
  const [generating, setGenerating] = useState(false)
  const [generatorOpen, setGeneratorOpen] = useState(false)
  const [form] = Form.useForm()

  useEffect(() => {
    void loadKeys()
  }, [loadKeys])

  const query = search.trim().toLowerCase()
  const visible = keys.filter(
    (item) =>
      !query || item.name.toLowerCase().includes(query) || item.type.toLowerCase().includes(query)
  )

  const exportPublicKey = async (id: string): Promise<void> => {
    try {
      const saved = await window.api.store.exportPublicKey(id)
      if (saved) message.success({ content: '公钥已保存至 ' + saved, key: 'save-pub' })
      else message.info({ content: '已取消保存公钥，仍可在密钥管理器中下载', key: 'save-pub' })
    } catch {
      message.error('保存公钥失败，密钥仍在管理器中，请重新下载')
    }
  }

  const copyPublicKey = async (id: string): Promise<void> => {
    try {
      await window.api.store.copyPublicKey(id)
      message.success('公钥已复制')
    } catch {
      message.error('复制公钥失败，请检查剪贴板权限')
    }
  }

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

  const handleDelete = async (id: string): Promise<void> => {
    try {
      await window.api?.store?.deleteKey(id)
      removeKey(id)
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
        const key = await window.api?.store?.importKey(path, defaultName)
        if (key) addKey(key)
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

  return (
    <main className="key-manager">
      <div className="keys-controls">
        <Input
          className="keys-search"
          prefix={<SearchOutlined />}
          allowClear
          placeholder="搜索密钥名称或算法"
          aria-label="搜索密钥名称或算法"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Button icon={<ImportOutlined />} onClick={() => void handleImport()}>
          导入私钥文件
        </Button>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setGeneratorOpen(true)}>
          生成新密钥
        </Button>
      </div>

      <div className="keys-list">
        <table className="keys-table" aria-label="已托管的密钥">
          <colgroup>
            <col />
            <col style={{ width: 96 }} />
            <col style={{ width: 146 }} />
            <col style={{ width: 132 }} />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">密钥名称</th>
              <th scope="col">算法</th>
              <th scope="col">创建时间</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((record) => (
              <tr key={record.id}>
                <td title={record.name}>
                  <span className="key-identity">
                    <span className="key-symbol" aria-hidden="true">
                      <KeyOutlined />
                    </span>
                    <span className="key-name">{record.name}</span>
                  </span>
                </td>
                <td>
                  <span className="key-type-badge">{record.type}</span>
                </td>
                <td className="key-date">{formatCreatedAt(record.createdAt)}</td>
                <td className="key-actions">
                  <Tooltip title="重命名密钥">
                    <button
                      type="button"
                      className="key-action-btn"
                      aria-label={'重命名 ' + record.name}
                      onClick={() => {
                        setName(record.name)
                        setRenaming(record)
                      }}
                    >
                      <EditOutlined />
                    </button>
                  </Tooltip>
                  {record.publicKey && (
                    <Tooltip title="下载公钥">
                      <button
                        type="button"
                        className="key-action-btn"
                        aria-label={'下载 ' + record.name + ' 公钥'}
                        onClick={() => void exportPublicKey(record.id)}
                      >
                        <DownloadOutlined />
                      </button>
                    </Tooltip>
                  )}
                  {record.publicKey && (
                    <Tooltip title="复制公钥">
                      <button
                        type="button"
                        className="key-action-btn"
                        aria-label={'复制 ' + record.name + ' 公钥'}
                        onClick={() => void copyPublicKey(record.id)}
                      >
                        <CopyOutlined />
                      </button>
                    </Tooltip>
                  )}
                  <Popconfirm
                    title="确定要删除此密钥吗？"
                    onConfirm={() => void handleDelete(record.id)}
                    okText="删除"
                    cancelText="取消"
                  >
                    <Tooltip title="删除密钥">
                      <button
                        type="button"
                        className="key-action-btn key-action-danger"
                        aria-label={'删除 ' + record.name}
                      >
                        <DeleteOutlined />
                      </button>
                    </Tooltip>
                  </Popconfirm>
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {query && !visible.length && (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的密钥" />
        )}
        {!query && !keys.length && (
          <div className="keys-empty">
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无托管密钥" />
            <Button onClick={() => setGeneratorOpen(true)} icon={<PlusOutlined />}>
              生成新密钥
            </Button>
          </div>
        )}
      </div>

      <footer className="keys-footer">
        <span>
          {query ? '匹配 ' : '共 '}
          {visible.length} 个密钥
        </span>
        <span className="keys-footer-hint">私钥由系统密钥库加密存储</span>
      </footer>

      <Modal
        modalRender={MovableModal}
        centered
        width={360}
        open={!!renaming}
        maskClosable={false}
        title="重命名密钥"
        okText="保存"
        cancelText="取消"
        onOk={() => void rename()}
        okButtonProps={{ disabled: !name.trim() || name.trim() === renaming?.name }}
        onCancel={() => setRenaming(null)}
        destroyOnHidden
        getContainer={document.body}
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
        open={generatorOpen}
        maskClosable={false}
        onCancel={() => setGeneratorOpen(false)}
        onOk={() => void handleGenerate()}
        confirmLoading={generating}
        okText="生成并保存公钥"
        cancelText="取消"
        destroyOnHidden
        getContainer={document.body}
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
    </main>
  )
}
