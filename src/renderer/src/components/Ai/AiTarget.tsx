import { useMemo, type JSX } from 'react'
import { Select } from 'antd'
import { AppstoreOutlined, CodeOutlined, DesktopOutlined } from '@ant-design/icons'
import type { AiRun } from '../../../../shared/ai'
import { useTerminalStore, type TabStatus } from '../../stores/terminalStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { useAiStore } from '../../stores/aiStore'
import { sessionAddress } from '../Layout/recent-sessions'
import { identity } from './target'

interface TargetOption {
  value: string
  label: string
  name: string
  binding: string
  status?: TabStatus
  active?: boolean
}

function targetIcon(value: string): JSX.Element {
  if (value.startsWith('tab:')) return <CodeOutlined />
  if (value.startsWith('session:')) return <DesktopOutlined />
  return <AppstoreOutlined />
}

const STATUS_TITLE: Record<TabStatus, string> = {
  connected: '已连接',
  connecting: '连接中',
  reconnecting: '重连中',
  disconnected: '已断开'
}

export function AiTarget({ run, sending }: { run?: AiRun; sending: boolean }): JSX.Element {
  const tabs = useTerminalStore((s) => s.tabs)
  const activeTabId = useTerminalStore((s) => s.activeTabId)
  const { connections, groups } = useConnectionStore()
  const target = useAiStore((s) => s.target)

  const options = useMemo<TargetOption[]>(() => {
    const labels = new Map(groups.map((g) => [g.id, g.name]))
    return [
      {
        value: 'auto',
        label: '自动选择 · 多标签时由 AI 识别或询问',
        name: '自动选择',
        binding: ''
      },
      ...tabs.map((t, i) => ({
        value: 'tab:' + t.id,
        label: `终端 ${i + 1} · ${t.title}`,
        name: t.title,
        binding: t.connectionId,
        status: t.status,
        active: t.id === activeTabId
      })),
      ...connections.map((c) => ({
        value: 'session:' + c.id,
        label: `${labels.get(c.groupId ?? 'default') ?? '会话'} / ${c.name} · ${sessionAddress(c)}`,
        name: c.name,
        binding: identity(c)
      }))
    ]
  }, [tabs, activeTabId, connections, groups])

  const key = target?.key ?? 'auto'
  const selected = options.find(
    (item) => item.value === key && (!target || item.binding === target.binding)
  )
  const name = selected?.name ?? '目标已变化'

  if (run) {
    const tab = tabs.find((item) => item.id === run.tabId)
    return (
      <span className="ai-target-running" title={run.target ?? selected?.label}>
        {targetIcon(tab ? 'tab:' + tab.id : key)}
        <span>{tab?.title ?? run.target ?? name}</span>
        <i aria-hidden="true" />
      </span>
    )
  }

  return (
    <Select<string, TargetOption>
      size="small"
      variant="borderless"
      aria-label="选择操作终端"
      className="ai-target"
      classNames={{ popup: { root: 'ai-target-popup' } }}
      popupMatchSelectWidth={300}
      placement="bottomRight"
      prefix={targetIcon(key)}
      disabled={sending}
      showSearch
      optionFilterProp="label"
      placeholder="搜索终端或会话"
      value={key}
      options={options}
      labelRender={() => (
        <span key={key} className="ai-target-name" title={selected?.label ?? '原目标已关闭'}>
          {name}
        </span>
      )}
      optionRender={({ data }) => (
        <span className="ai-target-option" title={data.label}>
          {targetIcon(data.value)}
          <span className="ai-target-option-label">{data.label}</span>
          {data.active && <span className="ai-target-option-badge">当前</span>}
          {data.status && (
            <i
              className="ai-target-option-dot"
              data-status={data.status}
              title={STATUS_TITLE[data.status]}
              aria-hidden="true"
            />
          )}
        </span>
      )}
      onChange={(value) => {
        const ai = useAiStore.getState()
        if (ai.state.run || ai.sending) return
        const item = options.find((o) => o.value === value)
        useAiStore.setState({
          target: item?.binding
            ? { key: value, label: item.label, binding: item.binding }
            : undefined
        })
      }}
    />
  )
}
