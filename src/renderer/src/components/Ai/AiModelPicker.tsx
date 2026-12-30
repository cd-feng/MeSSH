import { useEffect, useMemo, useRef, useState, type CSSProperties, type JSX } from 'react'
import { Popover } from 'antd'
import { CheckOutlined, LoadingOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import type { AiConfigView, AiQuickPatch, AiReasoning } from '../../../../shared/ai'
import { AI_PROTOCOLS } from '../../../../shared/ai-protocol'
import { aiFailure } from '../Settings/ai-settings'

const REASONING_LABELS: Record<AiReasoning, string> = {
  default: '默认',
  off: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高'
}

const REASONING_SHORT: Record<AiReasoning, string> = {
  default: '默认',
  off: '关',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高'
}

function ModelSparkIcon(): JSX.Element {
  return (
    <svg
      className="ai-model-spark"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient
          id="ai-spark-grad"
          x1="2"
          y1="2"
          x2="22"
          y2="22"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="var(--accent-color)" />
          <stop offset="100%" stopColor="var(--accent-color-2)" />
        </linearGradient>
      </defs>
      <path
        d="M12 2.5 14.7 9.3 21.5 12 14.7 14.7 12 21.5 9.3 14.7 2.5 12 9.3 9.3 12 2.5Z"
        fill="url(#ai-spark-grad)"
      />
    </svg>
  )
}

function ChevronDownIcon(): JSX.Element {
  return (
    <svg
      className="ai-pill-chevron"
      width="11"
      height="11"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 4.5 6 7.5 9 4.5" />
    </svg>
  )
}

export function AiModelPicker({
  config,
  disabled,
  reasoningOptions,
  activeReasoning,
  onApply
}: {
  config: AiConfigView
  disabled: boolean
  reasoningOptions: readonly AiReasoning[]
  activeReasoning: AiReasoning
  onApply: (patch: AiQuickPatch) => Promise<void>
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [models, setModels] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null)
  const fetchedKey = useRef<string | undefined>(undefined)
  const reqToken = useRef<symbol | undefined>(undefined)
  const searchRef = useRef<HTMLInputElement>(null)

  const supportsList = AI_PROTOCOLS[config.protocol].models
  const endpointKey = `${config.protocol}\0${config.baseUrl}\0${config.auth}\0${config.hasKey}`

  // 切换端点、协议或密钥状态时清空已缓存的模型列表。
  useEffect(() => {
    fetchedKey.current = undefined
    reqToken.current = undefined
    setModels([])
    setLoading(false)
    setError(undefined)
  }, [endpointKey])

  const loadModels = async (force = false): Promise<void> => {
    if (!supportsList) return
    if (!force && fetchedKey.current === endpointKey && models.length > 0) return
    const token = Symbol()
    reqToken.current = token
    setLoading(true)
    setError(undefined)
    try {
      const items = await window.api.ai.listModels()
      if (reqToken.current !== token) return
      fetchedKey.current = endpointKey
      setModels(items)
    } catch (err) {
      if (reqToken.current === token) {
        setError(aiFailure(err))
      }
    } finally {
      if (reqToken.current === token) {
        reqToken.current = undefined
        setLoading(false)
      }
    }
  }

  const handleOpenChange = (next: boolean): void => {
    if (disabled && next) return
    setOpen(next)
    if (next) {
      setQuery('')
      if (supportsList && fetchedKey.current !== endpointKey) {
        void loadModels(false)
      }
      requestAnimationFrame(() => searchRef.current?.focus())
    }
  }

  const mergedModels = useMemo(() => {
    const list = [...models]
    if (config.model && !list.includes(config.model)) list.unshift(config.model)
    const trimmed = query.trim().toLowerCase()
    if (!trimmed) return list
    return list.filter((item) => item.toLowerCase().includes(trimmed))
  }, [models, config.model, query])

  const trimmedQuery = query.trim()
  const showCustom = !!trimmedQuery && !mergedModels.some((item) => item === trimmedQuery)

  const pickModel = (nextModel: string): void => {
    const clean = nextModel.trim()
    if (!clean) return
    setOpen(false)
    setQuery('')
    if (clean !== config.model) void onApply({ model: clean })
  }

  const currentReasoningIndex = Math.max(0, reasoningOptions.indexOf(activeReasoning))
  const sliderIndex =
    draggingIndex !== null
      ? Math.min(draggingIndex, Math.max(0, reasoningOptions.length - 1))
      : currentReasoningIndex
  const sliderLevel = reasoningOptions[sliderIndex] ?? activeReasoning
  const sliderMax = Math.max(1, reasoningOptions.length - 1)
  const sliderPercent = (sliderIndex / sliderMax) * 100

  const commitReasoning = (index: number): void => {
    setDraggingIndex(null)
    const next = reasoningOptions[index]
    if (next && next !== config.reasoning) void onApply({ reasoning: next })
  }

  const content = (
    <div
      className="ai-model-popover"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          setOpen(false)
        }
      }}
    >
      <div className="ai-model-section">
        <div className="ai-model-section-head">
          <span>选择模型</span>
          {supportsList && (
            <button
              type="button"
              className="ai-model-refresh"
              aria-label="刷新模型列表"
              title="刷新模型列表"
              disabled={loading}
              onClick={() => void loadModels(true)}
            >
              {loading ? <LoadingOutlined /> : <ReloadOutlined />}
            </button>
          )}
        </div>

        <div className="ai-model-search">
          <SearchOutlined className="ai-model-search-icon" />
          <input
            ref={searchRef}
            type="text"
            aria-label="搜索或输入模型 ID"
            placeholder={supportsList ? '搜索或输入模型 ID…' : '输入模型 ID 后回车…'}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                if (mergedModels.length === 1) pickModel(mergedModels[0])
                else if (trimmedQuery) pickModel(trimmedQuery)
              }
            }}
          />
        </div>

        <div className="ai-model-list" role="listbox" aria-label="可用模型列表">
          {loading && !models.length ? (
            <div className="ai-model-empty">正在获取模型列表…</div>
          ) : error && !models.length ? (
            <div className="ai-model-empty ai-model-error">{error}</div>
          ) : null}

          {mergedModels.map((item) => {
            const isCurrent = item === config.model
            return (
              <button
                key={item}
                type="button"
                role="option"
                aria-selected={isCurrent}
                className="ai-model-item"
                data-active={isCurrent || undefined}
                onClick={() => pickModel(item)}
              >
                <span className="ai-model-item-name" title={item}>
                  {item}
                </span>
                {isCurrent && <CheckOutlined className="ai-model-item-check" />}
              </button>
            )
          })}

          {showCustom && (
            <button
              type="button"
              className="ai-model-item ai-model-custom"
              onClick={() => pickModel(trimmedQuery)}
            >
              <span className="ai-model-item-name">使用模型「{trimmedQuery}」</span>
            </button>
          )}

          {!loading && !mergedModels.length && !showCustom && (
            <div className="ai-model-empty">未找到匹配模型，可直接输入模型 ID</div>
          )}
        </div>
      </div>

      {reasoningOptions.length > 1 && (
        <div className="ai-model-section ai-model-reasoning-section" data-level={sliderLevel}>
          <div className="ai-model-section-head">
            <span>推理等级</span>
            <strong className="ai-model-reasoning-value" data-level={sliderLevel}>
              {REASONING_LABELS[sliderLevel]}
            </strong>
          </div>
          <div
            className="ai-reasoning-slider-wrap"
            data-level={sliderLevel}
            data-dragging={draggingIndex !== null || undefined}
            style={{ '--slider-pct': `${sliderPercent}%` } as CSSProperties}
          >
            <div className="ai-reasoning-track-box">
              <div className="ai-reasoning-track" aria-hidden="true">
                <div className="ai-reasoning-fill" />
                <div className="ai-reasoning-dots">
                  {reasoningOptions.map((level, index) => (
                    <span
                      key={level}
                      className="ai-reasoning-dot"
                      data-passed={index <= sliderIndex || undefined}
                    />
                  ))}
                </div>
              </div>
              <div className="ai-reasoning-thumb-layer" aria-hidden="true">
                <span key={sliderLevel} className="ai-reasoning-thumb" data-level={sliderLevel} />
              </div>
              <input
                type="range"
                className="ai-reasoning-slider"
                aria-label="推理等级"
                aria-valuetext={REASONING_LABELS[sliderLevel]}
                min={0}
                max={reasoningOptions.length - 1}
                step={1}
                value={sliderIndex}
                onChange={(e) => {
                  const idx = Number(e.target.value)
                  setDraggingIndex(idx)
                }}
                onPointerUp={(e) => commitReasoning(Number(e.currentTarget.value))}
                onKeyUp={(e) => commitReasoning(Number(e.currentTarget.value))}
                onBlur={() => {
                  if (draggingIndex !== null) commitReasoning(draggingIndex)
                }}
              />
            </div>
            <div className="ai-reasoning-ticks" aria-hidden="true">
              {reasoningOptions.map((level, index) => (
                <button
                  key={level}
                  type="button"
                  tabIndex={-1}
                  className="ai-reasoning-tick"
                  data-active={index === sliderIndex || undefined}
                  onClick={() => commitReasoning(index)}
                >
                  {REASONING_SHORT[level]}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )

  return (
    <Popover
      open={open && !disabled}
      onOpenChange={handleOpenChange}
      trigger={['click']}
      placement="topLeft"
      arrow={false}
      destroyOnHidden
      overlayClassName="ai-model-popover-overlay"
      content={content}
    >
      <button
        type="button"
        className="ai-select-pill ai-ghost-pill ai-model-trigger"
        aria-label="选择模型与推理等级"
        aria-expanded={open && !disabled}
        title={`${config.model || '未选择模型'} · 推理：${REASONING_LABELS[activeReasoning]}`}
        disabled={disabled}
      >
        <ModelSparkIcon />
        <span className="ai-model-trigger-name">{config.model || '选择模型'}</span>
        {reasoningOptions.length > 1 && (
          <span className="ai-model-trigger-level">{REASONING_LABELS[activeReasoning]}</span>
        )}
        <ChevronDownIcon />
      </button>
    </Popover>
  )
}
