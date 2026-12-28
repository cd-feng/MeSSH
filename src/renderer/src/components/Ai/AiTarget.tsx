import { useEffect, useMemo, useRef, type JSX } from 'react'
import { Select, type RefSelectProps } from 'antd'
import { AppstoreOutlined, CodeOutlined, DesktopOutlined } from '@ant-design/icons'
import type { AiRun } from '../../../../shared/ai'
import { useTerminalStore } from '../../stores/terminalStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { useAiStore } from '../../stores/aiStore'
import { sessionAddress } from '../Layout/recent-sessions'
import { identity } from './target'

interface TargetOption {
  value: string
  label: string
  name: string
  binding: string
}

function targetIcon(value: string): JSX.Element {
  if (value.startsWith('tab:')) return <CodeOutlined />
  if (value.startsWith('session:')) return <DesktopOutlined />
  return <AppstoreOutlined />
}

export function AiTarget({
  open,
  onOpen,
  run,
  sending
}: {
  open: boolean
  onOpen: (open: boolean) => void
  run?: AiRun
  sending: boolean
}): JSX.Element {
  const tabs = useTerminalStore((s) => s.tabs)
  const { connections, groups } = useConnectionStore()
  const target = useAiStore((s) => s.target)
  const select = useRef<RefSelectProps>(null)
  useEffect(() => {
    if (open) select.current?.focus()
  }, [open])
  const options = useMemo<TargetOption[]>(() => {
    const labels = new Map(groups.map((g) => [g.id, g.name]))
    return [
      { value: 'application', label: '应用 · MeSSH', name: '整个应用', binding: '' },
      ...tabs.map((t, i) => ({
        value: 'tab:' + t.id,
        label: '终端 ' + (i + 1) + ' · ' + t.title,
        name: t.title,
        binding: t.sessionId
      })),
      ...connections.map((c) => ({
        value: 'session:' + c.id,
        label:
          (labels.get(c.groupId ?? 'default') ?? '会话') +
          ' / ' +
          c.name +
          ' · ' +
          sessionAddress(c),
        name: c.name,
        binding: identity(c)
      }))
    ]
  }, [tabs, connections, groups])
  const key = target?.key ?? 'application'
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
      ref={select}
      size="small"
      variant="borderless"
      aria-label="操作目标"
      className="ai-target"
      classNames={{ popup: { root: 'ai-target-popup' } }}
      popupMatchSelectWidth={300}
      placement="bottomRight"
      prefix={targetIcon(key)}
      disabled={sending}
      showSearch
      optionFilterProp="label"
      placeholder="搜索目标"
      open={open}
      onOpenChange={onOpen}
      value={key}
      options={options}
      labelRender={() => (
        <span key={key} className="ai-target-name" title={selected?.label}>
          {name}
        </span>
      )}
      optionRender={({ data }) => (
        <span className="ai-target-option" title={data.label}>
          {targetIcon(data.value)}
          <span>{data.label}</span>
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
