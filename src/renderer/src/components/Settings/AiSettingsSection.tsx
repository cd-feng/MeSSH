import { useEffect, useRef, useState, type JSX } from 'react'
import { AutoComplete, Button, Checkbox, Input, Select, Switch } from 'antd'
import {
  ApiOutlined,
  CheckCircleOutlined,
  ReloadOutlined,
  WarningOutlined
} from '@ant-design/icons'
import {
  AI_MODES,
  AI_REASONING,
  type AiConfigChange,
  type AiMode,
  type AiReasoning
} from '../../../../shared/ai'
import {
  aiChange,
  aiFailure,
  aiIssue,
  canKeepKey,
  editAiDraft,
  needsHttpConsent,
  startAiDraft,
  testSummary,
  type AiDraft
} from './ai-settings'
import './AiSettingsSection.css'

const LEVELS: Record<AiReasoning, string> = {
  default: '跟随模型',
  off: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高'
}
const MODES: Record<AiMode, string> = {
  preview: '预览',
  confirm: '确认执行',
  auto: '按任务授权'
}
const DESCRIPTIONS: Record<AiMode, string> = {
  preview: '仅分析并拟定计划，不登录服务器或执行变更。',
  confirm: '执行命令和修改数据前，先核对目标和操作。',
  auto: '只在本次任务已批准的目标和范围内连续操作。'
}

type Operation = 'list' | 'test'
interface Notice {
  type: 'info' | 'success' | 'warning' | 'error'
  text: string
  tested?: boolean
}
interface Props {
  draft?: AiDraft
  onChange: (value: AiDraft) => void
  onBusy: (value: boolean) => void
}

export function AiSettingsSection({ draft, onChange, onBusy }: Props): JSX.Element {
  const [loadingFailed, setLoadingFailed] = useState(false)
  const [models, setModels] = useState<string[]>([])
  const [pending, setPending] = useState<Operation>()
  const [notice, setNotice] = useState<Notice>()
  const request = useRef<symbol | undefined>(undefined)
  const loaded = !!draft

  // 仅首次进入该分类时读取公开配置，切换分类期间保留父级草稿。
  useEffect(() => {
    if (loaded || loadingFailed) return
    let current = true
    void window.api.ai.getConfig().then(
      (config) => {
        if (current) onChange(startAiDraft(config))
      },
      () => {
        if (current) setLoadingFailed(true)
      }
    )
    return () => {
      current = false
    }
  }, [loaded, loadingFailed, onChange])

  useEffect(() => {
    return () => {
      if (!request.current) return
      request.current = undefined
      void window.api.ai.cancelTest().catch(() => {})
      onBusy(false)
    }
  }, [onBusy])

  if (!draft) {
    return (
      <section className="ai-settings" aria-label="AI 助手设置">
        {loadingFailed ? (
          <div role="alert">
            无法读取 AI 配置。
            <Button onClick={() => setLoadingFailed(false)}>重新加载</Button>
          </div>
        ) : (
          <span role="status">正在读取 AI 配置…</span>
        )}
      </section>
    )
  }
  const { saved, value } = draft
  const keyless = value.auth === 'none'
  const sameKey = canKeepKey(draft)
  const removed = value.apiKey === null
  const changedEndpoint = saved.hasKey && !sameKey
  const update = (patch: Partial<AiConfigChange>): void => {
    if ('baseUrl' in patch || 'auth' in patch || 'apiKey' in patch) setModels([])
    if (!('enabled' in patch || 'mode' in patch)) setNotice(undefined)
    onChange(editAiDraft(draft, patch))
  }

  const check = async (operation: Operation): Promise<void> => {
    if (request.current) return
    const problem = aiIssue(draft, operation)
    if (problem) {
      setNotice({ type: 'error', text: problem })
      return
    }
    const id = Symbol()
    request.current = id
    setPending(operation)
    setNotice(undefined)
    onBusy(true)
    try {
      const input = aiChange(draft)
      if (operation === 'list') {
        const items = await window.api.ai.listModels(input)
        if (request.current !== id) return
        setModels(items)
        setNotice({
          type: items.length ? 'success' : 'info',
          text: items.length
            ? `已获取 ${items.length} 个模型，点击模型 ID 选择。`
            : '未找到模型，可手动输入模型 ID。'
        })
      } else {
        const result = await window.api.ai.testConfig(input)
        if (request.current !== id) return
        setNotice({
          type: result.tools && result.reasoning !== false ? 'success' : 'warning',
          text: testSummary(result),
          tested: result.reasoning !== false
        })
      }
    } catch (error) {
      if (request.current === id) {
        const reason = aiFailure(error)
        setNotice({
          type: 'error',
          text:
            operation === 'test'
              ? `测试失败，${reason}。`
              : `未能获取模型，${reason}。也可手动填写。`
        })
      }
    } finally {
      if (request.current === id) {
        request.current = undefined
        setPending(undefined)
        onBusy(false)
      }
    }
  }

  const cancel = (): void => {
    request.current = undefined
    void window.api.ai.cancelTest().catch(() => {})
    setPending(undefined)
    onBusy(false)
    setNotice({ type: 'info', text: '已取消请求。' })
  }

  return (
    <section className="settings-section ai-settings" aria-label="AI 助手设置">
      <header className="ai-settings-header">
        <h3 className="settings-section-title">AI 助手</h3>
        <span className="ai-settings-protocol">OpenAI 兼容 · Chat Completions</span>
        <label htmlFor="settings-ai-enabled">启用 AI 助手</label>
        <Switch
          id="settings-ai-enabled"
          aria-label="启用 AI 助手"
          checked={value.enabled}
          disabled={removed}
          onChange={(enabled) => update({ enabled })}
        />
      </header>

      <div className="settings-group ai-settings-fields">
        <div className="ai-settings-line">
          <label htmlFor="settings-ai-endpoint">接口地址</label>
          <Input
            id="settings-ai-endpoint"
            aria-label="接口地址"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://ai.example.com/v1"
            value={value.baseUrl}
            disabled={!!pending}
            onChange={(e) => update({ baseUrl: e.target.value })}
          />
        </div>
        {needsHttpConsent(value.baseUrl) && (
          <div className="ai-settings-warning">
            <Checkbox
              id="settings-ai-insecure"
              aria-label="允许明文连接"
              disabled={!!pending}
              checked={value.allowInsecureHttp}
              onChange={(e) => update({ allowInsecureHttp: e.target.checked })}
            >
              允许明文连接
            </Checkbox>
            HTTP 可能暴露密钥和对话，建议使用 HTTPS。
          </div>
        )}
        <div className="ai-settings-line">
          <label htmlFor="settings-ai-key">API Key</label>
          <Input
            type="password"
            autoComplete="new-password"
            id="settings-ai-key"
            aria-label="API Key"
            value={value.apiKey ?? ''}
            placeholder={
              keyless
                ? '无密钥模式'
                : sameKey && !removed
                  ? '已设置，输入新密钥即可替换'
                  : '输入 API Key'
            }
            onChange={(e) => update({ apiKey: e.target.value })}
            disabled={keyless || !!pending}
          />
          {!keyless && saved.hasKey && (
            <Button
              type="link"
              disabled={!!pending}
              aria-label={removed ? '撤销清除' : '清除密钥'}
              onClick={() =>
                update(removed ? { apiKey: undefined, enabled: saved.enabled } : { apiKey: null })
              }
            >
              {removed ? '撤销清除' : '清除密钥'}
            </Button>
          )}
          <Checkbox
            id="settings-ai-keyless"
            aria-label="无密钥"
            disabled={!!pending}
            checked={keyless}
            onChange={(e) => update({ auth: e.target.checked ? 'none' : 'key' })}
          >
            无密钥
          </Checkbox>
        </div>
        {(removed || (changedEndpoint && !value.apiKey) || (keyless && saved.hasKey)) && (
          <div className="ai-settings-warning">
            {removed
              ? '保存后将清除密钥并停用 AI。'
              : keyless
                ? '保存后将清除已设置的密钥。'
                : '接口地址已更改，原密钥不会转发到新地址。请重新输入或清除原密钥。'}
          </div>
        )}
        <div className="ai-settings-line">
          <label htmlFor="settings-ai-model">模型 ID</label>
          <AutoComplete
            id="settings-ai-model"
            value={value.model}
            placeholder={models.length ? '选择模型或手动输入' : '手动输入或获取模型列表'}
            disabled={!!pending}
            options={models.map((model) => ({ value: model }))}
            onChange={(model) => update({ model })}
          />
          <Button
            aria-label="获取模型列表"
            icon={<ReloadOutlined />}
            disabled={!!pending}
            loading={pending === 'list'}
            onClick={() => void check('list')}
          >
            获取模型列表
          </Button>
        </div>
        <div className="ai-settings-options">
          <div className="ai-settings-line">
            <label htmlFor="settings-ai-reasoning">推理等级</label>
            <Select<AiReasoning>
              id="settings-ai-reasoning"
              disabled={!!pending}
              value={value.reasoning}
              options={AI_REASONING.map((level) => ({ value: level, label: LEVELS[level] }))}
              onChange={(reasoning) => update({ reasoning })}
            />
          </div>
          <div className="ai-settings-line">
            <label htmlFor="settings-ai-mode">执行模式</label>
            <Select<AiMode>
              id="settings-ai-mode"
              value={value.mode}
              options={AI_MODES.map((mode) => ({ value: mode, label: MODES[mode] }))}
              onChange={(mode) => update({ mode })}
            />
          </div>
        </div>
        <p className="ai-settings-hint">{DESCRIPTIONS[value.mode]}</p>
      </div>
      <div className="ai-settings-test">
        {pending ? (
          <Button aria-label="取消测试" onClick={cancel}>
            取消测试
          </Button>
        ) : (
          <Button aria-label="测试连接" icon={<ApiOutlined />} onClick={() => void check('test')}>
            测试连接
          </Button>
        )}
        <div className="ai-settings-result" role="status" data-state={notice?.type}>
          {pending ? (
            pending === 'test' ? (
              '正在验证流式对话和工具调用…'
            ) : (
              '正在获取模型列表…'
            )
          ) : notice ? (
            <>
              {notice.type === 'success' ? (
                <CheckCircleOutlined />
              ) : (
                notice.type !== 'info' && <WarningOutlined />
              )}
              <span>{notice.text}</span>
            </>
          ) : (
            '使用当前填写的配置测试，可能产生 API 费用。'
          )}
        </div>
        {notice?.tested && !value.enabled && (
          <Button aria-label="启用 AI" onClick={() => update({ enabled: true })}>
            启用 AI
          </Button>
        )}
      </div>
      <p className="ai-settings-hint">
        仅向所选服务发送对话和获准的操作摘要。不会自动发送 SSH 登录凭据或完整终端记录。
      </p>
    </section>
  )
}
