import { useEffect, useMemo, useRef, type JSX } from 'react'
import { Select, type RefSelectProps } from 'antd'
import { AimOutlined } from '@ant-design/icons'
import { useTerminalStore } from '../../stores/terminalStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { useAiStore } from '../../stores/aiStore'
import { sessionAddress } from '../Layout/recent-sessions'
import { identity } from './target'

export function AiTarget({
  open,
  onOpen
}: {
  open: boolean
  onOpen: (open: boolean) => void
}): JSX.Element {
  const tabs = useTerminalStore((s) => s.tabs)
  const { connections, groups } = useConnectionStore()
  const target = useAiStore((s) => s.target)
  const select = useRef<RefSelectProps>(null)
  useEffect(() => {
    if (open) select.current?.focus()
  }, [open])
  const options = useMemo(() => {
    const labels = new Map(groups.map((g) => [g.id, g.name]))
    return [
      { value: 'application', label: '应用 · MeSSH', binding: '' },
      ...tabs.map((t, i) => ({
        value: 'tab:' + t.id,
        label: '终端 ' + (i + 1) + ' · ' + t.title,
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
        binding: identity(c)
      }))
    ]
  }, [tabs, connections, groups])
  return (
    <>
      <AimOutlined />
      <Select
        ref={select}
        size="small"
        variant="borderless"
        aria-label="操作目标"
        className="ai-target"
        showSearch
        optionFilterProp="label"
        open={open}
        onOpenChange={onOpen}
        value={target?.key ?? 'application'}
        options={options}
        onChange={(key) => {
          const item = options.find((o) => o.value === key)
          useAiStore.setState({
            target:
              item && item.binding
                ? { key: item.value, label: item.label, binding: item.binding }
                : undefined
          })
        }}
      />
    </>
  )
}
