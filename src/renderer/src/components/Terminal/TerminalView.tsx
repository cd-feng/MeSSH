/**
 * xterm.js 终端组件
 * 封装 xterm.js，与主进程 SSH 数据流对接
 */
import { MovableModal } from '../Layout/movable-modal'
import { useEffect, useRef, useCallback, useState, type JSX } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { Tooltip, Dropdown, Input, App as AntApp } from 'antd'
import type { InputRef, MenuProps } from 'antd'
import {
  FolderOpenOutlined,
  CopyOutlined,
  ImportOutlined,
  SelectOutlined,
  ClearOutlined,
  SearchOutlined,
  UpOutlined,
  DownOutlined,
  CloseOutlined
} from '@ant-design/icons'
import { useThemeStore } from '../../stores/themeStore'
import { getTerminalTheme, THEME_PALETTES } from '../../styles/theme-palettes'
import { useSettingsStore } from '../../stores/settingsStore'
import type { ConnectResult } from '../../../../shared/store'
import { sessionAddress } from '../Layout/recent-sessions'
import { useConnectionStore } from '../../stores/connectionStore'
import { useTerminalStore, type TabStatus } from '../../stores/terminalStore'
import { useNetworkStore } from '../../stores/networkStore'
import { utf8ByteLength } from '../../utils/utf8ByteLength'
import { SftpPanel } from '../Sftp/SftpPanel'
import { registerSftpDock } from '../Sftp/ai-sftp'
import { useAiStore } from '../../stores/aiStore'
import { TerminalAiButton } from '../Ai/AiButton'
import { SFTP_PANEL_DEFAULT_WIDTH, clampSftpPanelWidth } from '../Sftp/sftp-panel-geometry'
import { getTerminalShortcutAction } from './terminal-shortcuts'
import { pasteTerminalText } from './terminal-paste'
import { createTerminalOptions } from './terminal-options'
import { applyTerminalTypography } from './terminal-typography'
import { createTerminalWriteQueue, type TerminalWriteQueue } from './terminal-write-queue'
import { useGpuIndicator, useTerminalGpu } from './use-terminal-gpu'
import { registerTerminalUi } from './terminal-observer'
import type { ClipboardPreview } from './terminal-local'
import { isTerminalReply } from '../../../../shared/terminal-replies'
import '@xterm/xterm/css/xterm.css'
import './TerminalView.css'

interface TerminalViewProps {
  tabId: string
  sessionId: string
  connectionId: string
  status: TabStatus
  active: boolean
  onRequestNewTab: () => void
  onRequestClose: (tabId: string) => void
}

const SEARCH_OPTIONS = {
  decorations: {
    matchBackground: '#665500',
    matchBorder: '#d4b106',
    matchOverviewRuler: '#d4b106',
    activeMatchBackground: '#096dd9',
    activeMatchBorder: '#69c0ff',
    activeMatchColorOverviewRuler: '#69c0ff'
  }
}

function isMacLike(): boolean {
  return navigator.platform.toLowerCase().includes('mac')
}

function toTerminalErrorText(error?: string): string {
  return error?.trim() || '连接已断开'
}

export function TerminalView({
  tabId,
  sessionId,
  connectionId,
  status,
  active,
  onRequestNewTab,
  onRequestClose
}: TerminalViewProps): JSX.Element {
  const themeMode = useThemeStore((state) => state.mode)
  const terminalTheme = getTerminalTheme(themeMode)
  const terminalTypography = THEME_PALETTES[themeMode].terminalTypography
  const { settings } = useSettingsStore()
  const connections = useConnectionStore((state) => state.connections)
  const { message, modal } = AntApp.useApp()
  const terminalRef = useRef<HTMLDivElement>(null)
  const xtermRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const searchAddonRef = useRef<SearchAddon | null>(null)
  const searchInputRef = useRef<InputRef>(null)
  const terminalWriteQueueRef = useRef<TerminalWriteQueue | null>(null)
  const currentSessionIdRef = useRef(sessionId)
  const pasteGenerationRef = useRef(0)
  const pastingRef = useRef(false)
  const initializedRef = useRef(false)
  const hasBoundSessionRef = useRef(false)
  const isReconnectingRef = useRef(false)
  const fitRafRef = useRef<number | null>(null)
  const activeRef = useRef(active)
  const mountedRef = useRef(false)
  const reconnectAttemptRef = useRef(0)
  const pendingReconnectSessionIdRef = useRef<string | null>(null)
  const initialTerminalOptionsRef = useRef({
    fontSize: settings.fontSize || 14,
    cursorBlink: settings.cursorBlink ?? true,
    scrollback: settings.scrollback || 10000,
    theme: terminalTheme
  })
  const [hasSelection, setHasSelection] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResult, setSearchResult] = useState({ resultIndex: -1, resultCount: 0 })
  const [sftpOpen, setSftpOpen] = useState(false)
  const [sftpWidth, setSftpWidth] = useState(SFTP_PANEL_DEFAULT_WIDTH)
  const [disconnectReason, setDisconnectReason] = useState<string | null>(null)
  const terminalViewRef = useRef<HTMLDivElement>(null)
  const isSftpResizingRef = useRef(false)
  const sftpStartXRef = useRef(0)
  const sftpStartWidthRef = useRef(0)

  const writeTerminalData = useCallback((data: string): void => {
    terminalWriteQueueRef.current?.write(data)
  }, [])

  const writeTerminalNotice = useCallback(
    (text: string, color = '36'): void => {
      writeTerminalData(`\r\n\x1b[${color}m${text}\x1b[0m\r\n`)
    },
    [writeTerminalData]
  )

  useEffect(() => {
    activeRef.current = active
    pasteGenerationRef.current += 1
  }, [active, sessionId, status])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reconnectAttemptRef.current += 1
      const pendingSessionId = pendingReconnectSessionIdRef.current
      pendingReconnectSessionIdRef.current = null
      if (pendingSessionId) {
        window.api?.ssh.disconnect(pendingSessionId)
      }
    }
  }, [])

  const applyFit = useCallback((): void => {
    const terminal = xtermRef.current
    const fitAddon = fitAddonRef.current
    const node = terminalRef.current
    if (!terminal || !fitAddon || !activeRef.current || !node?.clientWidth || !node.clientHeight)
      return

    try {
      const { cols, rows } = terminal
      const buffer = terminal.buffer.active
      const wasAtBottom = buffer.viewportY >= buffer.baseY
      fitAddon.fit()
      if (wasAtBottom && (cols !== terminal.cols || rows !== terminal.rows)) {
        terminal.scrollToBottom()
      }
    } catch (error) {
      console.warn('[MeSSH] 终端尺寸适配失败', error)
    }
  }, [])

  const cancelScheduledFit = useCallback((): void => {
    if (fitRafRef.current !== null) {
      cancelAnimationFrame(fitRafRef.current)
      fitRafRef.current = null
    }
  }, [])

  // 只合并布局工作；SSH 输出解析和确认不依赖屏幕刷新率。
  const scheduleFit = useCallback((): void => {
    if (!activeRef.current || fitRafRef.current !== null) return
    fitRafRef.current = requestAnimationFrame(() => {
      fitRafRef.current = null
      applyFit()
    })
  }, [applyFit])

  const { syncGpuRenderer, releaseGpuRenderer } = useTerminalGpu(xtermRef, active)

  const confirmMultiLinePaste = useCallback(
    (lineCount: number): Promise<boolean> =>
      new Promise((resolve) => {
        let resolved = false
        const done = (result: boolean): void => {
          if (!resolved) {
            resolved = true
            resolve(result)
          }
        }

        modal.confirm({
          modalRender: MovableModal,
          title: '确认粘贴多行命令',
          content: `检测到将粘贴 ${lineCount} 行内容，确认继续吗？`,
          okText: '继续粘贴',
          cancelText: '取消',
          onOk: () => done(true),
          onCancel: () => done(false)
        })
      }),
    [modal]
  )

  const copySelection = useCallback(async (): Promise<void> => {
    const terminal = xtermRef.current
    if (!terminal) return

    const selectedText = terminal.getSelection()
    if (!selectedText) {
      message.info('请先选中要复制的文本')
      return
    }

    try {
      if (window.api?.clipboard?.writeText) {
        await window.api.clipboard.writeText(selectedText)
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(selectedText)
      } else {
        throw new Error('Clipboard API 不可用')
      }
      message.success('已复制到剪贴板')
    } catch (error) {
      console.error('复制失败:', error)
      message.error('复制失败，请重试')
    }
  }, [message])

  const confirmClipboard = useCallback(
    (preview: ClipboardPreview, signal: AbortSignal): Promise<boolean> =>
      new Promise((resolve) => {
        const { mode, text, label, lines } = preview
        const paste = mode === 'paste'
        const finish = (accepted: boolean): void => {
          signal.removeEventListener('abort', cancel)
          resolve(accepted)
        }
        const cancel = (): void => {
          dialog.destroy()
          finish(false)
        }
        const dialog = modal.confirm({
          modalRender: MovableModal,
          className: 'terminal-local-confirm',
          centered: true,
          width: 520,
          title: paste ? '核对粘贴到终端的内容' : '复制终端选区到本机',
          content: (
            <>
              <p className="terminal-local-target">{label}</p>
              <pre className="terminal-local-text">{text}</pre>
              <p className="terminal-local-description">
                {lines} 行，原文仅在本机核对。
                {paste &&
                  (lines > 1
                    ? '换行可能立即执行命令，请逐行检查。'
                    : '确认后填入终端，不追加回车。')}
              </p>
            </>
          ),
          okText: paste ? (lines >= 3 ? '继续粘贴' : '确认粘贴') : '确认复制',
          cancelText: '取消',
          okButtonProps: { danger: paste && lines > 1 },
          autoFocusButton: 'cancel',
          maskClosable: false,
          onOk: () => finish(true),
          onCancel: () => finish(false),
          afterClose: () => finish(false)
        })
        signal.addEventListener('abort', cancel, { once: true })
        if (signal.aborted) cancel()
      }),
    [modal]
  )

  const pasteIntoTerminal = useCallback((terminal: Terminal, text: string): void => {
    terminal.focus()
    pastingRef.current = true
    try {
      terminal.paste(text)
    } finally {
      pastingRef.current = false
    }
  }, [])

  const pasteFromClipboard = useCallback(
    async (nativeText?: string): Promise<void> => {
      const terminal = xtermRef.current
      if (!terminal) return
      const originalId = currentSessionIdRef.current
      const generation = ++pasteGenerationRef.current
      try {
        const result = await pasteTerminalText({
          read: async () => nativeText ?? (window.api?.clipboard ?? navigator.clipboard).readText(),
          isCurrent: () => {
            const state = useTerminalStore.getState()
            const tab = state.tabs.find((item) => item.id === tabId)
            return (
              generation === pasteGenerationRef.current &&
              terminal === xtermRef.current &&
              state.activeTabId === tabId &&
              tab?.sessionId === originalId &&
              tab.status === 'connected' &&
              document.hasFocus()
            )
          },
          confirm: confirmMultiLinePaste,
          paste: (text) => pasteIntoTerminal(terminal, text)
        })
        if (result === 'too-large') message.warning('单次粘贴限制为 1 MiB，请分段粘贴')
        if (result === 'empty') message.info('剪贴板为空')
        if (result === 'cancelled') message.info('已取消粘贴')
      } catch (error) {
        console.error('粘贴失败:', error)
        message.error('粘贴失败，请检查剪贴板权限')
      }
    },
    [confirmMultiLinePaste, message, pasteIntoTerminal, tabId]
  )

  const selectAll = useCallback((): void => {
    const terminal = xtermRef.current
    if (!terminal) return
    terminal.selectAll()
    setHasSelection(true)
  }, [])

  const clearSelection = useCallback((): void => {
    const terminal = xtermRef.current
    if (!terminal) return
    terminal.clearSelection()
    setHasSelection(false)
  }, [])

  const searchTerminal = useCallback(
    (query: string, direction: 'next' | 'previous', incremental = false): void => {
      const searchAddon = searchAddonRef.current
      if (!searchAddon) return

      if (!query) {
        searchAddon.clearDecorations()
        setSearchResult({ resultIndex: -1, resultCount: 0 })
        return
      }

      const options = incremental ? { ...SEARCH_OPTIONS, incremental: true } : SEARCH_OPTIONS
      if (direction === 'previous') {
        searchAddon.findPrevious(query, options)
      } else {
        searchAddon.findNext(query, options)
      }
    },
    []
  )

  const openSearch = useCallback((): void => {
    setSearchOpen(true)
    requestAnimationFrame(() => searchInputRef.current?.focus({ cursor: 'all' }))
  }, [])

  const closeSearch = useCallback((): void => {
    setSearchOpen(false)
    searchAddonRef.current?.clearDecorations()
    setSearchResult({ resultIndex: -1, resultCount: 0 })
    requestAnimationFrame(() => xtermRef.current?.focus())
  }, [])

  const handleSearchChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>): void => {
      const value = event.target.value
      setSearchQuery(value)
      searchTerminal(value, 'next', true)
    },
    [searchTerminal]
  )

  const handleSearchKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeSearch()
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        searchTerminal(searchQuery, event.shiftKey ? 'previous' : 'next')
      }
    },
    [closeSearch, searchQuery, searchTerminal]
  )

  useEffect(() => {
    if (!active) return

    const handleWindowShortcut = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return

      const target = event.target
      const commandBlockedByOverlay =
        target instanceof HTMLElement &&
        target.closest('.ant-modal-root, .ant-drawer-root') !== null

      const action = getTerminalShortcutAction({
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        isMac: isMacLike()
      })
      if (!action) return

      event.preventDefault()
      if (commandBlockedByOverlay) return
      if (action === 'search') openSearch()
      if (action === 'newTab') onRequestNewTab()
      if (action === 'closeTab') onRequestClose(tabId)
    }

    window.addEventListener('keydown', handleWindowShortcut)
    return () => window.removeEventListener('keydown', handleWindowShortcut)
  }, [active, onRequestClose, onRequestNewTab, openSearch, tabId])

  const handleContextMenuClick: MenuProps['onClick'] = useCallback(
    ({ key }) => {
      if (key === 'copy') {
        void copySelection()
        return
      }
      if (key === 'paste') {
        void pasteFromClipboard()
        return
      }
      if (key === 'selectAll') {
        selectAll()
        return
      }
      if (key === 'clearSelection') {
        clearSelection()
      }
    },
    [clearSelection, copySelection, pasteFromClipboard, selectAll]
  )

  const contextMenuItems: MenuProps['items'] = [
    { key: 'copy', label: '复制', icon: <CopyOutlined />, disabled: !hasSelection },
    { key: 'paste', label: '粘贴', icon: <ImportOutlined /> },
    { type: 'divider' },
    { key: 'selectAll', label: '全选', icon: <SelectOutlined /> },
    { key: 'clearSelection', label: '清空选中', icon: <ClearOutlined />, disabled: !hasSelection }
  ]

  useEffect(() => {
    currentSessionIdRef.current = sessionId
  }, [sessionId])

  useEffect(() => {
    if (!terminalRef.current || initializedRef.current) return

    const initialOptions = initialTerminalOptionsRef.current
    const terminal = new Terminal(createTerminalOptions(initialOptions))

    const fitAddon = new FitAddon()
    const searchAddon = new SearchAddon()
    const webLinksAddon = new WebLinksAddon()
    const unicode11Addon = new Unicode11Addon()

    terminal.loadAddon(fitAddon)
    terminal.loadAddon(searchAddon)
    terminal.loadAddon(webLinksAddon)

    // Unicode 11 宽度规则能修正 CJK / emoji 的列宽与光标对齐，但它依赖 xterm 的 proposed API
    // （见 terminal-options.ts 的 allowProposedApi 说明）。这里按“可选增强”处理：一旦上游行为
    // 变化，只退化宽度规则，绝不能让异常冒泡出 Effect —— 那会卸载整棵 React 树，表现为整个应用黑屏。
    try {
      terminal.loadAddon(unicode11Addon)
      terminal.unicode.activeVersion = '11'
    } catch (error) {
      console.warn('[MeSSH] Unicode 11 宽度规则不可用，已改用内置宽度表:', error)
    }

    const container = terminalRef.current
    terminal.open(container)
    // 原生编辑菜单和系统粘贴事件同样必须经过多行确认，不能让 xterm 先直发。
    const onPaste = (event: ClipboardEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      void pasteFromClipboard(event.clipboardData?.getData('text/plain'))
    }
    container.addEventListener('paste', onPaste, true)
    terminalWriteQueueRef.current = createTerminalWriteQueue(
      (data, done) => terminal.write(data, done),
      (owner, generation, seq) => window.api?.ssh.ackOutput(owner, generation, seq)
    )

    // xterm 的查询应答也走 onData。用户按键或粘贴即使碰巧符合应答格式仍优先接管。
    let keyboardInput: string | undefined
    const keySubscription = terminal.onKey(({ key }) => {
      keyboardInput = key
    })
    terminal.onData((data) => {
      useNetworkStore.getState().addTx(utf8ByteLength(data))
      const reply = !pastingRef.current && keyboardInput !== data && isTerminalReply(data)
      if (!reply) pasteGenerationRef.current++
      keyboardInput = undefined
      window.api?.ssh.sendData(currentSessionIdRef.current, data, reply ? 'reply' : 'input')
    })

    terminal.onResize(({ cols, rows }) => {
      window.api?.ssh.resize(currentSessionIdRef.current, cols, rows)
    })

    const selectionChangeDisposable = terminal.onSelectionChange(() => {
      setHasSelection(terminal.hasSelection())
    })
    const searchResultDisposable = searchAddon.onDidChangeResults((result) => {
      setSearchResult(result)
    })

    terminal.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      if (event.type !== 'keydown') return true

      const key = event.key.toLowerCase()
      const isMac = isMacLike()
      const shiftPressed = event.shiftKey
      const shortcutAction = getTerminalShortcutAction({
        key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        isMac
      })

      if (shortcutAction) {
        event.preventDefault()
        if (shortcutAction === 'search') openSearch()
        if (shortcutAction === 'newTab') onRequestNewTab()
        if (shortcutAction === 'closeTab') onRequestClose(tabId)
        return false
      }

      // 处理 Mac 的 Cmd 快捷键
      if (isMac && event.metaKey) {
        if (key === 'c') {
          if (terminal.hasSelection()) {
            event.preventDefault()
            void copySelection()
            return false
          }
          return true // 没有选中内容时，是否放行？通常 Cmd+C 就是复制
        }
        if (key === 'v') {
          event.preventDefault()
          void pasteFromClipboard()
          return false
        }
        if (key === 'a') {
          event.preventDefault()
          selectAll()
          return false
        }
        if (key === 'k') {
          event.preventDefault()
          terminal.clear()
          return false
        }
        // 对于其他的 Cmd 快捷键，如果不处理则放行给浏览器
        return true
      }

      // 处理 Windows/Linux 的快捷键
      if (!isMac) {
        // Ctrl+Shift+C 或 Ctrl+Insert 复制
        if ((event.ctrlKey && shiftPressed && key === 'c') || (event.ctrlKey && key === 'insert')) {
          event.preventDefault()
          void copySelection()
          return false
        }
        // Ctrl+Shift+V 或 Shift+Insert 粘贴
        if ((event.ctrlKey && shiftPressed && key === 'v') || (shiftPressed && key === 'insert')) {
          event.preventDefault()
          void pasteFromClipboard()
          return false
        }
        // Ctrl+C：如果有选中则复制，否则发送 SIGINT
        if (event.ctrlKey && key === 'c' && !shiftPressed) {
          if (terminal.hasSelection()) {
            event.preventDefault()
            void copySelection()
            return false
          }
          return true // 放行给 xterm，发送 SIGINT
        }
        // Windows 的 Ctrl+V：默认在很多现代终端中也是粘贴，为了兼容性我们可以在没有 shift 时也作为粘贴
        // 但为了保留终端原生的 Ctrl+V (如 vim 的 visual block)，我们只在没选中时且没有开启特定设置时处理
        // 由于没有复杂设置，先保留 Ctrl+V 为粘贴，这是多数用户的期望
        if (event.ctrlKey && key === 'v' && !shiftPressed) {
          event.preventDefault()
          void pasteFromClipboard()
          return false
        }
        // Ctrl+A 默认放行给 xterm，作为跳到行首
      }

      // 防止浏览器默认的快捷键刷新页面 (例如生产环境中可能会漏掉)
      // 开发环境中保留 Cmd+R/Ctrl+R 刷新
      if (!import.meta.env.DEV) {
        if (key === 'r' && (event.ctrlKey || event.metaKey)) {
          // 不拦截，让 xterm 处理 Ctrl+R，并且由于已经在 main 进程取消了 watchWindowShortcuts，
          // xterm 处理后默认会 stopPropagation 和 preventDefault。
          // 这里返回 true 表示让 xterm 接管。
          return true
        }
      }

      return true
    })

    xtermRef.current = terminal
    fitAddonRef.current = fitAddon
    searchAddonRef.current = searchAddon
    initializedRef.current = true
    syncGpuRenderer()
    // 尽量用实际网格打开 Shell，字体就绪后由排版回调再同步一次。
    applyFit()

    return () => {
      container.removeEventListener('paste', onPaste, true)
      cancelScheduledFit()
      releaseGpuRenderer()
      terminalWriteQueueRef.current?.dispose()
      terminalWriteQueueRef.current = null
      keySubscription.dispose()
      selectionChangeDisposable.dispose()
      searchResultDisposable.dispose()
      terminal.dispose()
      xtermRef.current = null
      fitAddonRef.current = null
      searchAddonRef.current = null
      initializedRef.current = false
      setHasSelection(false)
    }
  }, [
    copySelection,
    onRequestClose,
    onRequestNewTab,
    openSearch,
    pasteFromClipboard,
    cancelScheduledFit,
    releaseGpuRenderer,
    applyFit,
    selectAll,
    syncGpuRenderer,
    tabId
  ])

  useEffect(() => {
    const terminal = xtermRef.current
    const fitAddon = fitAddonRef.current
    if (!terminal || !fitAddon) return
    if (!window.api?.ssh) {
      writeTerminalData('\x1b[33m⚠ 非 Electron 环境，SSH 功能不可用\x1b[0m\r\n')
      return
    }

    const currentTabId = tabId
    const currentSessionId = sessionId
    const queue = terminalWriteQueueRef.current
    if (!queue) return
    queue.bindSession(currentSessionId)
    const isReconnectSession = hasBoundSessionRef.current
    let disconnected = false
    let disposed = false

    const unregisterDock = registerSftpDock(sessionId, {
      open: () => setSftpOpen(true),
      hide: () => setSftpOpen(false),
      resize: (width) => {
        const containerWidth = terminalViewRef.current?.clientWidth
        if (!containerWidth || !Number.isFinite(width)) return 0
        const next = clampSftpPanelWidth(width, containerWidth)
        setSftpWidth(next)
        return next
      },
      current: () => {
        const tab = useTerminalStore.getState().tabs.find((item) => item.id === tabId)
        return (
          !disposed &&
          !disconnected &&
          mountedRef.current &&
          xtermRef.current === terminal &&
          currentSessionIdRef.current === sessionId &&
          tab?.sessionId === sessionId &&
          tab.status === 'connected'
        )
      }
    })

    const unregisterObserver = registerTerminalUi({
      tabId,
      sessionId,
      terminal,
      reconnect: isReconnectSession,
      clipboard: {
        read: () => window.api.clipboard.readText(),
        write: (text) => window.api.clipboard.writeText(text),
        confirm: confirmClipboard,
        paste: (text) => pasteIntoTerminal(terminal, text),
        focused: () => !document.hidden && document.hasFocus(),
        generation: () => pasteGenerationRef.current
      },
      retryGpu: () => {
        const { state, retry } = useGpuIndicator.getState()
        if (
          !activeRef.current ||
          document.hidden ||
          !retry ||
          !['unknown', 'compatibility'].includes(state)
        )
          return false
        retry()
        return true
      },
      current: () => {
        const state = useTerminalStore.getState()
        const tab = state.tabs.find((item) => item.id === currentTabId)
        if (
          disposed ||
          disconnected ||
          !mountedRef.current ||
          terminal !== xtermRef.current ||
          currentSessionIdRef.current !== currentSessionId ||
          tab?.sessionId !== currentSessionId ||
          tab.status !== 'connected' ||
          window.api?.window.role !== 'main'
        )
          return
        const active = state.activeTabId === currentTabId
        const { rxSpeed, txSpeed } = useNetworkStore.getState()
        return {
          active,
          gpu: active ? useGpuIndicator.getState().state : 'inactive',
          network: { scope: 'application', rxSpeed, txSpeed }
        }
      },
      reveal: (query, direction, match, index, count, useAddon) => {
        setSearchQuery(query)
        setSearchOpen(direction !== 'close')
        if (direction === 'close' || !match) {
          searchAddonRef.current?.clearDecorations()
        } else {
          // 重连后 SearchAddon 会包含旧连接的滚屏。此时只定位已批准范围内的匹配。
          if (useAddon) {
            if (direction === 'first') terminal.clearSelection()
            searchTerminal(query, direction === 'previous' ? 'previous' : 'next')
          } else searchAddonRef.current?.clearDecorations()
          const selected = terminal.getSelectionPosition()?.start
          if (selected?.x !== match.column || selected.y !== match.line) {
            terminal.scrollToLine(Math.max(0, match.line - Math.floor(terminal.rows / 2)))
            terminal.select(match.column, match.line, match.length)
          }
        }
        setSearchResult({ resultIndex: index, resultCount: count })
      }
    })

    if (isReconnectSession) {
      writeTerminalNotice('已重新连接，正在启动 Shell...')
    } else {
      writeTerminalData('\x1b[36m正在启动终端会话...\x1b[0m\r\n')
    }

    hasBoundSessionRef.current = true
    setDisconnectReason(null)

    const markDisconnected = (text: string): void => {
      if (disposed || disconnected) return
      disconnected = true
      unregisterObserver()
      unregisterDock()
      isReconnectingRef.current = false
      writeTerminalNotice(text, '31')
      setDisconnectReason(text)
      useTerminalStore.getState().updateTabStatus(currentTabId, 'disconnected')
      setSftpOpen(false)
      window.api?.sftp.disconnect(currentSessionId)
    }

    const disposeData = window.api.ssh.onData(currentSessionId, (frame) => {
      if (disposed) return
      useNetworkStore.getState().addRx(frame.bytes)
      queue.writeFrame(currentSessionId, frame)
    })

    const disposeInputError = window.api.ssh.onInputError(currentSessionId, (error) => {
      if (!disposed) message.warning({ key: `terminal-input-${currentSessionId}`, content: error })
    })

    const disposeClosed = window.api.ssh.onClosed(currentSessionId, () => {
      markDisconnected('连接已断开')
    })

    const disposeError = window.api.ssh.onError(currentSessionId, (error) => {
      markDisconnected(`错误: ${toTerminalErrorText(error)}`)
    })

    const openShell = async (): Promise<void> => {
      try {
        const result = await window.api!.ssh.openShell(
          currentSessionId,
          terminal.cols,
          terminal.rows
        )
        if (disposed || disconnected) return

        if (!result.success) {
          markDisconnected(`打开 Shell 失败: ${toTerminalErrorText(result.error)}`)
          return
        }

        setDisconnectReason(null)
        isReconnectingRef.current = false
        useTerminalStore.getState().updateTabStatus(currentTabId, 'connected')
        // Shell 异步创建期间，首次 fit 可能早于 Channel；成功后再次同步实际尺寸。
        window.api!.ssh.resize(currentSessionId, terminal.cols, terminal.rows)
        scheduleFit()
      } catch (error) {
        if (!disposed) {
          markDisconnected(`打开 Shell 异常: ${toTerminalErrorText(String(error))}`)
        }
      }
    }

    void openShell()

    return () => {
      disposed = true
      unregisterObserver()
      unregisterDock()
      disposeData()
      disposeInputError()
      disposeClosed()
      disposeError()
    }
  }, [
    message,
    confirmClipboard,
    pasteIntoTerminal,
    scheduleFit,
    searchTerminal,
    sessionId,
    tabId,
    writeTerminalData,
    writeTerminalNotice
  ])

  useEffect(() => {
    const terminal = xtermRef.current
    if (terminal) {
      terminal.options.theme = terminalTheme
      terminal.refresh(0, Math.max(0, terminal.rows - 1))
    }
  }, [terminalTheme])

  useEffect(() => {
    const terminal = xtermRef.current
    if (!terminal) return
    return applyTerminalTypography(terminal, terminalTypography, scheduleFit)
  }, [terminalTypography, scheduleFit])

  useEffect(() => {
    if (xtermRef.current) {
      xtermRef.current.options.fontSize = settings.fontSize || 14
      xtermRef.current.options.cursorBlink = settings.cursorBlink ?? true
      xtermRef.current.options.scrollback = settings.scrollback || 10000
      scheduleFit()
    }
  }, [scheduleFit, settings.fontSize, settings.cursorBlink, settings.scrollback])

  useEffect(() => {
    const node = terminalRef.current
    if (!active || !node) return
    const observer = new ResizeObserver(scheduleFit)
    observer.observe(node)
    // 从隐藏标签恢复时可能没有新的窗口 resize 事件。
    scheduleFit()
    return () => {
      observer.disconnect()
      cancelScheduledFit()
    }
  }, [active, cancelScheduledFit, scheduleFit])

  // ===== 文件管理分栏：宽度与拖拽 =====
  // 分栏宽度同时决定终端宽度，因此必须与拖拽柄一起由本组件持有。
  // 展开/收起后终端容器尺寸变化会被已有的 ResizeObserver 捕获并自动重新 fit。
  useEffect(() => {
    const handleMouseMove = (event: MouseEvent): void => {
      if (!isSftpResizingRef.current) return
      const containerWidth = terminalViewRef.current?.clientWidth ?? window.innerWidth
      const desired = sftpStartWidthRef.current + (sftpStartXRef.current - event.clientX)
      setSftpWidth(clampSftpPanelWidth(desired, containerWidth))
    }

    const handleMouseUp = (): void => {
      if (!isSftpResizingRef.current) return
      isSftpResizingRef.current = false
      document.body.style.cursor = 'default'
      document.body.style.userSelect = 'auto'
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }
  }, [])

  // 容器变窄时收敛宽度：窗口缩放、侧栏展开/折叠都会走到这里
  useEffect(() => {
    const element = terminalViewRef.current
    if (!element) return

    const observer = new ResizeObserver(() => {
      // 非激活标签为 display:none，clientWidth 为 0；此时收敛会把用户设定的宽度
      // 误压到下限，切回来就"变小了"。测不到宽度就跳过。
      const containerWidth = element.clientWidth
      element.toggleAttribute('data-compact-sidebar', containerWidth > 0 && containerWidth < 686)
      if (containerWidth <= 0 || (containerWidth < 686 && useAiStore.getState().open)) return
      setSftpWidth((current) => clampSftpPanelWidth(current, containerWidth))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const handleSftpResizeStart = (event: React.MouseEvent): void => {
    isSftpResizingRef.current = true
    sftpStartXRef.current = event.clientX
    sftpStartWidthRef.current = sftpWidth
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }

  const handleSftpClose = useCallback((): void => {
    setSftpOpen(false)
  }, [])

  const handleSftpToggle = useCallback((): void => {
    if (useAiStore.getState().open && (terminalViewRef.current?.clientWidth ?? 0) < 686) {
      useAiStore.getState().show(false)
      setSftpOpen(true)
      return
    }
    setSftpOpen((previous) => !previous)
  }, [])

  // 面板头部副标题：让用户确认这份文件列表属于哪个会话
  const sftpConnection = connections.find((item) => item.id === connectionId)
  const sftpHostLabel = sftpConnection ? sessionAddress(sftpConnection) : undefined

  const handleReconnect = useCallback(async (): Promise<void> => {
    if (status === 'reconnecting' || isReconnectingRef.current) return
    if (!window.api?.ssh) {
      message.error('SSH 功能不可用（非 Electron 环境）')
      return
    }

    const connection = connections.find((item) => item.id === connectionId)
    if (!connection) {
      const errorText = '原连接配置不存在，无法重新连接'
      setDisconnectReason(errorText)
      writeTerminalNotice(errorText, '31')
      message.error(errorText)
      return
    }

    isReconnectingRef.current = true
    setDisconnectReason(null)
    setSftpOpen(false)
    window.api?.sftp.disconnect(currentSessionIdRef.current)
    useTerminalStore.getState().updateTabStatus(tabId, 'reconnecting')
    writeTerminalNotice(`开始重新连接 ${connection.host}...`)

    const attemptId = reconnectAttemptRef.current + 1
    reconnectAttemptRef.current = attemptId
    const nextSessionId = crypto.randomUUID()
    pendingReconnectSessionIdRef.current = nextSessionId
    let result: ConnectResult

    try {
      result = await window.api.ssh.connect({
        sessionId: nextSessionId,
        connectionId,
        timeout: settings.connectionTimeout,
        keepaliveInterval: settings.keepaliveInterval
      })
    } catch (error) {
      result = { success: false, error: String(error) }
    }

    const tabStillExists = useTerminalStore.getState().tabs.some((item) => item.id === tabId)
    const ownsResult =
      mountedRef.current &&
      reconnectAttemptRef.current === attemptId &&
      pendingReconnectSessionIdRef.current === nextSessionId &&
      tabStillExists

    if (pendingReconnectSessionIdRef.current === nextSessionId) {
      pendingReconnectSessionIdRef.current = null
    }

    if (!ownsResult) {
      if (result.success) window.api.ssh.disconnect(nextSessionId)
      return
    }

    if (!result.success) {
      const errorText = result.cancelled
        ? '已取消重连'
        : `重新连接失败: ${toTerminalErrorText(result.error)}`
      isReconnectingRef.current = false
      setDisconnectReason(errorText)
      useTerminalStore.getState().updateTabStatus(tabId, 'disconnected')
      writeTerminalNotice(errorText, '31')
      if (!result.cancelled) message.error(errorText)
      return
    }

    if (result.warning) message.warning(result.warning)
    useTerminalStore.getState().updateTabSession(tabId, nextSessionId)
    message.success(`已重新连接到 ${connection.host}`)
  }, [
    connectionId,
    connections,
    message,
    settings.connectionTimeout,
    settings.keepaliveInterval,
    status,
    tabId,
    writeTerminalNotice
  ])

  const reconnectMessage = status === 'reconnecting' ? '正在重新建立 SSH 会话...' : '连接已断开'

  const reconnectReason =
    status === 'reconnecting'
      ? '请稍候，终端会在当前标签页内恢复。'
      : disconnectReason || '可以在当前标签页内重新建立连接。'

  return (
    <div
      ref={terminalViewRef}
      className={`terminal-view ${active ? 'terminal-view-active' : 'terminal-view-hidden'}`}
    >
      <Dropdown
        trigger={['contextMenu']}
        menu={{ items: contextMenuItems, onClick: handleContextMenuClick }}
      >
        <div className="terminal-container-wrapper">
          {active && !searchOpen && (
            <div className="terminal-toolbar">
              <Tooltip title="搜索终端内容" placement="left">
                <button
                  type="button"
                  className="terminal-toolbar-btn"
                  aria-label="搜索终端内容"
                  onClick={openSearch}
                >
                  <SearchOutlined />
                </button>
              </Tooltip>
              <Tooltip title={sftpOpen ? '收起文件管理' : '文件管理'} placement="left">
                <button
                  type="button"
                  className="terminal-toolbar-btn"
                  aria-label={sftpOpen ? '收起文件管理' : '打开文件管理'}
                  aria-pressed={sftpOpen}
                  onClick={handleSftpToggle}
                >
                  <FolderOpenOutlined />
                </button>
              </Tooltip>
              {status === 'connected' && <TerminalAiButton tabId={tabId} sessionId={sessionId} />}
            </div>
          )}

          {active && searchOpen && (
            <div className="terminal-search" role="search">
              <Input
                ref={searchInputRef}
                value={searchQuery}
                size="small"
                allowClear
                prefix={<SearchOutlined />}
                placeholder="搜索终端内容"
                aria-label="搜索终端内容"
                onChange={handleSearchChange}
                onKeyDown={handleSearchKeyDown}
              />
              <span
                className={`terminal-search-result ${searchQuery && searchResult.resultCount === 0 ? 'terminal-search-empty' : ''}`}
                aria-live="polite"
              >
                {searchQuery
                  ? searchResult.resultCount > 0
                    ? `${searchResult.resultIndex + 1}/${searchResult.resultCount}`
                    : '无结果'
                  : ''}
              </span>
              <Tooltip title="上一个匹配项">
                <button
                  type="button"
                  className="terminal-search-btn"
                  aria-label="上一个匹配项"
                  disabled={!searchQuery}
                  onClick={() => searchTerminal(searchQuery, 'previous')}
                >
                  <UpOutlined />
                </button>
              </Tooltip>
              <Tooltip title="下一个匹配项">
                <button
                  type="button"
                  className="terminal-search-btn"
                  aria-label="下一个匹配项"
                  disabled={!searchQuery}
                  onClick={() => searchTerminal(searchQuery, 'next')}
                >
                  <DownOutlined />
                </button>
              </Tooltip>
              <Tooltip title="关闭搜索">
                <button
                  type="button"
                  className="terminal-search-btn"
                  aria-label="关闭搜索"
                  onClick={closeSearch}
                >
                  <CloseOutlined />
                </button>
              </Tooltip>
            </div>
          )}

          <div className="terminal-container" ref={terminalRef} />

          {(status === 'disconnected' || status === 'reconnecting') && (
            <div className="terminal-reconnect-overlay">
              <div className="terminal-reconnect-card">
                <h3 className="terminal-reconnect-title">{reconnectMessage}</h3>
                <p className="terminal-reconnect-desc">{reconnectReason}</p>
                <button
                  className="terminal-reconnect-btn"
                  onClick={() => void handleReconnect()}
                  disabled={status === 'reconnecting'}
                >
                  {status === 'reconnecting' ? '重新连接中...' : '重新连接'}
                </button>
              </div>
            </div>
          )}
        </div>
      </Dropdown>

      {sftpOpen && (
        <>
          <div
            className="sftp-resizer"
            onMouseDown={handleSftpResizeStart}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整文件管理面板宽度"
          />
          <SftpPanel
            sessionId={sessionId}
            hostLabel={sftpHostLabel}
            width={sftpWidth}
            onClose={handleSftpClose}
          />
        </>
      )}
    </div>
  )
}
