import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button } from 'antd'
import { registerRendererRetry } from './terminal-observer'
import { useTerminalStore } from '../../stores/terminalStore'

interface TerminalErrorBoundaryProps {
  tabId: string
  sessionId: string
  /** 是否为当前激活标签，用于复用终端容器的显隐规则 */
  active: boolean
  /** 标签标题，仅用于提示文案 */
  title: string
  children: ReactNode
}

interface TerminalErrorBoundaryState {
  error: Error | null
}

/**
 * 终端区域的错误边界。
 *
 * 终端的初始化 Effect 会依次调用多个第三方 addon（fit / search / web-links / unicode11 / webgl）。
 * 其中任意一个调用抛错时，React 会卸载整棵组件树，用户看到的是**整个应用黑屏且无法交互**——
 * 这正是 `addon-unicode11` 缺少 `allowProposedApi` 时发生过的故障。
 *
 * 这里把故障限制在单个标签的终端区域内：标题栏、连接列表、标签栏仍可用，并给出可恢复操作。
 *
 * 实现要点：健康时直接返回 `children`，不额外包一层 DOM —— `.terminal-area` 依赖
 * “同一时刻只有一个可见子元素”（其余标签为 display:none），多包一层会破坏该布局。
 */
export class TerminalErrorBoundary extends Component<
  TerminalErrorBoundaryProps,
  TerminalErrorBoundaryState
> {
  state: TerminalErrorBoundaryState = { error: null }
  private unregister?: () => void

  static getDerivedStateFromError(error: Error): TerminalErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[MeSSH] 终端初始化失败:', error, info.componentStack)
    const { tabId, sessionId } = this.props
    this.unregister?.()
    this.unregister = registerRendererRetry(tabId, sessionId, () => {
      const state = useTerminalStore.getState()
      const tab = state.tabs.find((t) => t.id === tabId)
      if (
        !this.state.error ||
        !this.props.active ||
        state.activeTabId !== tabId ||
        tab?.sessionId !== sessionId ||
        tab.status !== 'connected'
      )
        return false
      this.handleRetry()
      return true
    })
  }

  componentWillUnmount(): void {
    this.unregister?.()
  }

  private handleRetry = (): void => {
    this.unregister?.()
    this.setState({ error: null })
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children

    return (
      <div
        className={`terminal-error-boundary ${
          this.props.active ? 'terminal-view-active' : 'terminal-view-hidden'
        }`}
        role="alert"
      >
        <h3 className="terminal-error-title">终端初始化失败</h3>
        <p className="terminal-error-desc">
          {this.props.title}：{error.message}
        </p>
        <p className="terminal-error-hint">可尝试重新渲染；若持续失败，关闭该标签即可断开连接。</p>
        <Button size="small" onClick={this.handleRetry}>
          重新渲染
        </Button>
      </div>
    )
  }
}
