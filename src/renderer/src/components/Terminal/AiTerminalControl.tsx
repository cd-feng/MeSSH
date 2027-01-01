import { useEffect, useState, type JSX } from 'react'
import { App as AntApp, Dropdown } from 'antd'
import { DownOutlined, StopOutlined } from '@ant-design/icons'
import { useShallow } from 'zustand/react/shallow'
import type { AiRun, AiTerminalControl } from '../../../../shared/ai'
import { aiError, useAiStore } from '../../stores/aiStore'
import { useTerminalStore } from '../../stores/terminalStore'
import { Sparkle } from '../Ai/AiButton'
import { focusTerminalInput } from './terminal-observer'
import { getTerminalControl } from './terminal-ownership'
import './AiTerminalControl.css'

type TerminalTab = ReturnType<typeof useTerminalStore.getState>['tabs'][number]

const labels = {
  operating: 'AI 正在操作终端',
  analyzing: 'AI 正在分析结果',
  waiting: '请输入，回车后 AI 继续',
  submitted: '已提交，等待终端响应',
  paused: '已暂停',
  confirming: '等待确认',
  stopping: 'AI 正在停止'
}

function terminalStatus(run: AiRun, sessionId: string): keyof typeof labels {
  if (run.phase === 'paused' || run.phase === 'stopping') return run.phase
  if (run.terminalInput?.sessionId === sessionId) return run.terminalInput.stage
  if (run.phase === 'waiting') return 'confirming'
  return run.phase === 'thinking' ? 'analyzing' : 'operating'
}

function statusText(status: keyof typeof labels, blocked: boolean): string {
  if (!blocked) return labels[status]
  if (status === 'waiting') return '限单行输入，回车提交'
  if (status === 'paused' || status === 'submitted' || status === 'stopping') return labels[status]
  return '请先接管再输入'
}

export function AiTerminalActions({
  runId,
  control,
  panel = false
}: {
  runId: string
  control: AiTerminalControl
  panel?: boolean
}): JSX.Element | null {
  const { tabId, sessionId, commandRef } = control
  const { message, modal } = AntApp.useApp()
  const [pending, setPending] = useState(false)
  const [menuCommand, setMenuCommand] = useState<string>()
  const matches = (tab: TerminalTab): boolean =>
    tab.id === tabId && tab.sessionId === sessionId && tab.status === 'connected'
  const tab = useTerminalStore(({ tabs }) => tabs.find(matches))
  if (!tab) return null

  const execute = async (
    action: 'takeOver' | 'interruptAndTakeOver' | 'interrupt'
  ): Promise<void> => {
    if (pending) return
    const run = useAiStore.getState().state.run
    const terminal = useTerminalStore.getState()
    const current = getTerminalControl(run, tabId, sessionId)
    if (
      run?.id !== runId ||
      run.phase === 'stopping' ||
      !current ||
      !terminal.tabs.some(matches) ||
      (!panel && terminal.activeTabId !== tabId)
    ) {
      message.warning('终端控制权已变化，请重新查看当前任务')
      return
    }
    if (action === 'interrupt' && (!commandRef || current.commandRef !== commandRef)) {
      message.warning('原命令已结束或已切换，未发送中断')
      return
    }

    setPending(true)
    try {
      // 中断必须指向用户点击时看到的命令，不能替换成下一条命令的引用。
      await window.api.ai.control(runId, action, control)
      if (action !== 'interrupt') {
        message.info({
          key: 'ai-terminal-takeover',
          duration: 2,
          content:
            action === 'takeOver'
              ? '已接管终端，远端命令可能仍在运行'
              : '已发送中断并接管终端，远端命令可能仍在运行'
        })
      }
    } catch (error) {
      message.error(aiError(error))
    } finally {
      setPending(false)
      // 中断失败也可能已交还终端；焦点只还给仍然活动的原会话。
      if (
        action !== 'interrupt' &&
        !getTerminalControl(useAiStore.getState().state.run, tabId, sessionId)
      ) {
        focusTerminalInput(tabId, sessionId)
      }
    }
  }

  const takeOver = (
    <button
      type="button"
      className={panel ? undefined : 'ai-terminal-takeover'}
      disabled={pending}
      title="停止 AI 并接管终端，不中断远端命令"
      onClick={() => void execute('takeOver')}
    >
      {panel ? '接管' : '我来接管'}
    </button>
  )

  if (panel) {
    return (
      <>
        {takeOver}
        {commandRef && (
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              modal.confirm({
                title: '尝试中断当前命令？',
                content: `向 ${tab.title} 发送一次 Ctrl+C。远端进程可能仍会继续。`,
                okText: '发送中断',
                cancelText: '取消',
                autoFocusButton: 'cancel',
                onOk: () => execute('interrupt')
              })
            }
          >
            中断
          </button>
        )}
      </>
    )
  }

  return (
    <div className="ai-terminal-actions" aria-busy={pending}>
      {takeOver}
      {commandRef && (
        <Dropdown
          key={commandRef}
          trigger={['click']}
          placement="bottomRight"
          autoFocus
          disabled={pending}
          open={menuCommand === commandRef}
          onOpenChange={(open) => setMenuCommand(open ? commandRef : undefined)}
          menu={{
            items: [{ key: 'interrupt', icon: <StopOutlined />, label: '中断命令并接管' }],
            onClick: () => {
              setMenuCommand(undefined)
              void execute('interruptAndTakeOver')
            }
          }}
        >
          <button
            type="button"
            className="ai-terminal-more"
            aria-label="更多接管方式"
            aria-haspopup="menu"
            aria-expanded={menuCommand === commandRef}
            disabled={pending}
          >
            <DownOutlined />
          </button>
        </Dropdown>
      )}
    </div>
  )
}

export function AiTerminalControlOverlay({
  tabId,
  sessionId,
  searchOpen,
  blockedPulse
}: {
  tabId: string
  sessionId: string
  searchOpen: boolean
  blockedPulse: number
}): JSX.Element {
  const view = useAiStore(
    useShallow(({ state: { run } }) => {
      const target = getTerminalControl(run, tabId, sessionId)
      if (!run || !target) return
      return {
        runId: run.id,
        commandRef: target.commandRef,
        status: terminalStatus(run, sessionId)
      }
    })
  )
  // 暂停、恢复或切换命令后，旧的按键提示不能覆盖新状态。
  const [settled, setSettled] = useState({ view, blockedPulse })
  if (view !== settled.view) setSettled({ view, blockedPulse })
  const blocked = blockedPulse !== settled.blockedPulse
  useEffect(() => {
    if (!blocked) return
    const timer = window.setTimeout(() => setSettled({ view, blockedPulse }), 1200)
    return () => window.clearTimeout(timer)
  }, [blocked, blockedPulse, view])

  return (
    <div
      className={view ? 'ai-terminal-overlay ai-terminal-control' : 'ai-terminal-overlay'}
      data-state={view?.status}
      data-search-open={searchOpen || undefined}
      data-blocked={blocked || undefined}
    >
      <div className="ai-terminal-aura" aria-hidden="true">
        <span className="ai-terminal-edge ai-terminal-edge-top" />
        <span className="ai-terminal-edge ai-terminal-edge-right" />
        <span className="ai-terminal-edge ai-terminal-edge-bottom" />
        <span className="ai-terminal-edge ai-terminal-edge-left" />
      </div>
      {view && (
        <div className="ai-terminal-capsule">
          <span className="ai-terminal-capsule-sheen" aria-hidden="true" />
          <Sparkle size={16} />
          <span className="ai-terminal-status" role="status">
            {statusText(view.status, blocked)}
          </span>
          {view.status !== 'stopping' && (
            <AiTerminalActions
              runId={view.runId}
              control={{ tabId, sessionId, commandRef: view.commandRef }}
            />
          )}
        </div>
      )}
    </div>
  )
}
