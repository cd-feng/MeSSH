import { useEffect, useRef, useState, type Dispatch, type SetStateAction, type JSX } from 'react'
import { AutoComplete, Button, Checkbox, Input, InputNumber, Select, Switch } from 'antd'
import {
  ApiOutlined,
  CheckCircleOutlined,
  ReloadOutlined,
  WarningOutlined
} from '@ant-design/icons'
import {
  AI_REASONING,
  DEFAULT_MAX_CONTEXT_TOKENS,
  MAX_MAX_CONTEXT_TOKENS,
  MAX_STREAM_RETRIES,
  MIN_MAX_CONTEXT_TOKENS,
  type AiConfigChange,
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
import { AI_PROTOCOLS, PROTOCOL_IDS, type AiProtocol } from '../../../../shared/ai-protocol'
import {
  DEFAULT_AI_CONFIRM_COMMANDS,
  DEFAULT_AI_READ_ONLY_COMMANDS,
  READ_ONLY_COMMANDS,
  type ReadOnlyCommand
} from '../../../../shared/ai-commands'

const queryOptions = Object.entries(READ_ONLY_COMMANDS).map(([name, description]) => ({
  value: name,
  label: name,
  description
}))

const CONTEXT_PRESETS = [
  { label: '64K', value: 64_000 },
  { label: '128K', value: 128_000 },
  { label: '200K', value: 200_000 },
  { label: '512K', value: 512_000 },
  { label: '1M', value: 1_000_000 },
  { label: '2M', value: 2_000_000 }
] as const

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

type Operation = 'list' | 'test'
interface Notice {
  type: 'info' | 'success' | 'warning' | 'error'
  text: string
  tested?: boolean
}
interface Props {
  draft?: AiDraft
  onChange: Dispatch<SetStateAction<AiDraft | undefined>>
  onBusy: (value: boolean) => void
}

export function AiSettingsSection({ draft, onChange, onBusy }: Props): JSX.Element {
  const [loadingFailed, setLoadingFailed] = useState(false)
  const [models, setModels] = useState<string[]>([])
  const [pending, setPending] = useState<Operation>()
  const [notice, setNotice] = useState<Notice>()
  const request = useRef<symbol | undefined>(undefined)
  const loaded = !!draft
  const selected = draft?.value.protocol
  const model = draft?.value.model

  // 只查询随应用提供的 Pi 目录，不为输入框自动联网。回复不能覆盖正在编辑的其他字段。
  useEffect(() => {
    if (!selected || !model?.trim()) return
    let current = true
    const timer = setTimeout(() => {
      void window.api.ai
        .modelCapabilities(selected, model)
        .then((caps) => {
          if (current && caps)
            onChange((latest) =>
              latest?.value.protocol === selected && latest.value.model === model
                ? { ...latest, levels: caps.levels }
                : latest
            )
        })
        .catch(() => {})
    }, 120)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [selected, model, onChange])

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
  const levels = draft.levels ?? AI_REASONING
  const unsupported = !levels.includes(value.reasoning)
  const protocol = AI_PROTOCOLS[value.protocol]
  const keyless = value.auth === 'none'
  const sameKey = canKeepKey(draft)
  const removed = value.apiKey === null
  const changedEndpoint = saved.hasKey && !sameKey
  const update = (patch: Partial<AiConfigChange>): void => {
    if ('baseUrl' in patch || 'protocol' in patch || 'auth' in patch || 'apiKey' in patch)
      setModels([])
    if (
      !(
        'enabled' in patch ||
        'mode' in patch ||
        'webEnabled' in patch ||
        'webSearchEngine' in patch ||
        'confirmCommands' in patch ||
        'readOnlyCommands' in patch ||
        'streamRetries' in patch ||
        'maxContextTokens' in patch
      )
    )
      setNotice(undefined)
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
        <span className="ai-settings-protocol">Pi AI</span>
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
          <label htmlFor="settings-ai-protocol">接口协议</label>
          <Select<AiProtocol>
            id="settings-ai-protocol"
            value={value.protocol}
            disabled={!!pending}
            showSearch
            virtual={false}
            filterOption={(text, item) =>
              ((item?.label ?? '') + ' ' + (item?.value ?? ''))
                .toLowerCase()
                .includes(text.toLowerCase())
            }
            listHeight={288}
            options={PROTOCOL_IDS.map((id) => ({
              value: id,
              label: AI_PROTOCOLS[id].label
            }))}
            optionRender={(item) => (
              <span className="ai-protocol-option">
                {item.label}
                <code>{item.value}</code>
              </span>
            )}
            onChange={(protocol) => update({ protocol })}
          />
        </div>
        <div className="ai-settings-line">
          <label htmlFor="settings-ai-endpoint">接口地址</label>
          <Input
            id="settings-ai-endpoint"
            aria-label="接口地址"
            autoComplete="off"
            spellCheck={false}
            placeholder={protocol.example}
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
                : '接口地址或协议已更改，请重新输入或清除原密钥。'}
          </div>
        )}
        <div className="ai-settings-line">
          <label htmlFor="settings-ai-model">模型 ID</label>
          <AutoComplete
            id="settings-ai-model"
            value={value.model}
            placeholder={
              value.protocol === 'azure-openai-responses'
                ? '填写 Azure 部署名称'
                : !protocol.models
                  ? '请手动输入模型 ID'
                  : models.length
                    ? '选择模型或手动输入'
                    : '手动输入或获取模型列表'
            }
            disabled={!!pending}
            options={models.map((model) => ({ value: model }))}
            filterOption={(input, option) =>
              (option?.value ?? '').toLowerCase().includes(input.trim().toLowerCase())
            }
            onChange={(model) => update({ model })}
          />
          {protocol.models && (
            <Button
              aria-label="获取模型列表"
              icon={<ReloadOutlined />}
              disabled={!!pending}
              loading={pending === 'list'}
              onClick={() => void check('list')}
            >
              获取模型列表
            </Button>
          )}
        </div>
        <div className="ai-settings-line">
          <label htmlFor="settings-ai-reasoning">推理等级</label>
          <Select<AiReasoning>
            id="settings-ai-reasoning"
            virtual={false}
            disabled={!!pending}
            value={value.reasoning}
            status={unsupported ? 'warning' : undefined}
            labelRender={() => LEVELS[value.reasoning]}
            options={levels.map((level) => ({ value: level, label: LEVELS[level] }))}
            onChange={(reasoning) => update({ reasoning })}
          />
        </div>
        {unsupported && (
          <div className="ai-settings-warning" role="alert">
            所选模型不支持此推理等级。
            <Button
              type="link"
              disabled={!!pending}
              onClick={() => update({ reasoning: 'default' })}
            >
              改用跟随模型
            </Button>
          </div>
        )}
        <div className="ai-settings-line ai-settings-context">
          <label htmlFor="settings-ai-context">最大上下文</label>
          <InputNumber
            id="settings-ai-context"
            aria-label="每个会话的最大上下文长度"
            aria-describedby="settings-ai-context-hint"
            min={MIN_MAX_CONTEXT_TOKENS}
            max={MAX_MAX_CONTEXT_TOKENS}
            step={8192}
            precision={0}
            formatter={(val) => (val == null ? '' : `${val}`.replace(/\B(?=(\d{3})+(?!\d))/g, ','))}
            parser={(val) => {
              const cleaned = Number((val ?? '').replace(/,/g, ''))
              return Number.isFinite(cleaned) ? cleaned : DEFAULT_MAX_CONTEXT_TOKENS
            }}
            value={value.maxContextTokens}
            onChange={(tokens) =>
              update({ maxContextTokens: tokens ?? DEFAULT_MAX_CONTEXT_TOKENS })
            }
            disabled={!!pending}
          />
          <span className="ai-settings-unit">tokens</span>
          <div className="ai-context-presets" role="group" aria-label="常用上下文长度">
            {CONTEXT_PRESETS.map((preset) => (
              <button
                key={preset.value}
                type="button"
                className="ai-context-preset"
                data-active={value.maxContextTokens === preset.value || undefined}
                disabled={!!pending}
                onClick={() => update({ maxContextTokens: preset.value })}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>
        <p className="ai-settings-hint" id="settings-ai-context-hint">
          每个会话发送给模型的最大上下文长度（默认 1M
          tokens），超出时自动压缩较早工具输出并按轮次裁剪历史。
        </p>
        <div className="ai-settings-line ai-settings-retries">
          <label htmlFor="settings-ai-retries">自动重试</label>
          <InputNumber
            id="settings-ai-retries"
            aria-label="自动重试次数"
            min={0}
            max={MAX_STREAM_RETRIES}
            precision={0}
            value={value.streamRetries}
            onChange={(count) => update({ streamRetries: count ?? 0 })}
            disabled={!!pending}
          />
          <span>次。断流时自动重试，可设为 0–{MAX_STREAM_RETRIES} 次，0 表示关闭。</span>
        </div>
        <div className="ai-settings-line">
          <label htmlFor="settings-ai-web">允许联网</label>
          <Switch
            id="settings-ai-web"
            aria-label="允许联网"
            aria-describedby="settings-ai-web-hint"
            checked={value.webEnabled}
            disabled={!!pending}
            onChange={(webEnabled) => update({ webEnabled })}
          />
          <label htmlFor="settings-ai-search-engine">搜索网站</label>
          <Select<AiConfigChange['webSearchEngine']>
            id="settings-ai-search-engine"
            aria-label="搜索网站"
            virtual={false}
            value={value.webSearchEngine}
            disabled={!value.webEnabled || !!pending}
            options={[
              { value: 'bing', label: 'Bing' },
              { value: 'duckduckgo', label: 'DuckDuckGo' }
            ]}
            onChange={(webSearchEngine) => update({ webSearchEngine })}
          />
        </div>
        <p className="ai-settings-hint" id="settings-ai-web-hint">
          开启后，助手按系统代理设置自动搜索、访问网页，不再逐次确认。搜索词发给所选搜索网站，结果和正文发给当前模型。
        </p>
        <div className="ai-settings-line ai-settings-commands">
          <label htmlFor="settings-ai-read-only">只读命令</label>
          <Select<ReadOnlyCommand[], (typeof queryOptions)[number]>
            id="settings-ai-read-only"
            aria-label="只读命令"
            mode="multiple"
            classNames={{ popup: { root: 'ai-query-popup' } }}
            showSearch
            allowClear
            maxTagCount="responsive"
            maxTagPlaceholder={(hidden) => `+${hidden.length}`}
            placeholder="不允许运行终端命令"
            options={queryOptions}
            virtual={false}
            filterOption={(input, option) =>
              !!option && (option.label + option.description).includes(input.toLowerCase())
            }
            optionRender={({ data }) => (
              <span className="ai-query-option">
                <code>{data.label}</code>
                {data.description}
              </span>
            )}
            value={value.readOnlyCommands}
            disabled={!!pending}
            onChange={(readOnlyCommands) => update({ readOnlyCommands })}
          />
          <Button
            type="link"
            disabled={!!pending}
            onClick={() => update({ readOnlyCommands: [...DEFAULT_AI_READ_ONLY_COMMANDS] })}
          >
            恢复默认
          </Button>
        </div>
        <p className="ai-settings-hint">
          每次可在已连接终端运行一条所选命令。清空后禁用只读命令。查询结果会发送给模型。
        </p>
        <div className="ai-settings-line ai-settings-commands">
          <label htmlFor="settings-ai-confirm-commands">受限命令</label>
          <Select<string[]>
            id="settings-ai-confirm-commands"
            aria-label="受限命令"
            mode="tags"
            disabled={!!pending}
            value={value.confirmCommands}
            tokenSeparators={[',', '，', ' ', ';', '；']}
            placeholder="输入命令名后回车，如 rm、sudo、mkdir"
            open={false}
            suffixIcon={null}
            onChange={(items) =>
              update({
                confirmCommands: Array.from(
                  new Set(items.map((item) => item.trim().toLowerCase()).filter(Boolean))
                )
              })
            }
          />
          <Button
            type="link"
            disabled={!!pending}
            onClick={() => update({ confirmCommands: [...DEFAULT_AI_CONFIRM_COMMANDS] })}
          >
            恢复默认
          </Button>
        </div>
        <p className="ai-settings-hint">
          受限命令须单独提交、逐条确认。脚本或组合命令包含受限操作时，整条输入会被拦截。
        </p>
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
              '正在测试连接…'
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
          ) : null}
        </div>
        {notice?.tested && !value.enabled && (
          <Button aria-label="启用 AI" onClick={() => update({ enabled: true })}>
            启用 AI
          </Button>
        )}
      </div>
    </section>
  )
}
