import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type MouseEvent,
  type PointerEvent
} from 'react'
import {
  ArrowRightOutlined,
  ClockCircleOutlined,
  CodeOutlined,
  FolderOpenOutlined,
  LoadingOutlined,
  PlusOutlined,
  RightOutlined
} from '@ant-design/icons'
import { refreshConnections, useConnectionStore } from '../../stores/connectionStore'
import { recentSessions, sessionAddress, sessionHost, sessionTime } from './recent-sessions'
import './SessionHome.css'

interface HomeProps {
  onNew: () => void
  onOpen: () => void
  onConnect: (id: string) => void | Promise<void>
}

/** 光斑只更新鼠标所在卡片，避免整窗跟踪或触发 React 重绘。 */
function lightCard(event: PointerEvent<HTMLElement>): void {
  if (event.pointerType !== 'mouse') return
  const { left, top } = event.currentTarget.getBoundingClientRect()
  event.currentTarget.style.setProperty(
    '--light-at',
    `${Math.round(event.clientX - left)}px ${Math.round(event.clientY - top)}px`
  )
}

function EmptyArtwork(): JSX.Element {
  return (
    <svg className="home-artwork" viewBox="0 0 280 144" fill="none" aria-hidden="true">
      <defs>
        <pattern id="grid" x="0" y="0" width="12" height="12" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="1" fill="var(--border-color-strong)" />
        </pattern>
        <radialGradient id="fade">
          <stop offset="0.3" stopColor="white" />
          <stop offset="1" stopColor="white" stopOpacity="0" />
        </radialGradient>
        <mask id="grid-fade">
          <ellipse cx="140" cy="72" rx="140" ry="72" fill="url(#fade)" />
        </mask>
      </defs>
      <rect width="280" height="144" fill="url(#grid)" mask="url(#grid-fade)" opacity=".7" />
      <g strokeLinecap="round" strokeLinejoin="round">
        <path
          d="M41 84h26q6 0 6-6V62q0-6 6-6h19M188 89h16q6 0 6-6V70q0-6 6-6h21"
          stroke="var(--border-color-strong)"
          strokeWidth="1.5"
          strokeDasharray="3 4"
        />
        <circle
          cx="40"
          cy="84"
          r="3.5"
          fill="var(--content-bg)"
          stroke="var(--accent-color)"
          strokeWidth="1.5"
        />
        <circle cx="240" cy="64" r="3.5" fill="var(--accent-color)" />
        <g
          transform="rotate(8 158 66)"
          fill="var(--sidebar-bg)"
          stroke="var(--border-color-strong)"
          strokeWidth="1.4"
        >
          <rect x="110" y="26" width="96" height="72" rx="10" />
          <path d="M110 44h96" />
        </g>
        <g transform="rotate(-6 133 78)">
          <rect
            x="79"
            y="39"
            width="109"
            height="80"
            rx="11"
            fill="var(--content-bg)"
            stroke="var(--text-secondary)"
            strokeWidth="1.8"
          />
          <path d="M80 59h107" stroke="var(--border-color)" strokeWidth="1.5" />
          <path d="M91 49h.1m6 0h.1m6 0h.1" stroke="var(--text-secondary)" strokeWidth="3" />
          <path d="m104 77 13 11-13 11m21-1h18" stroke="var(--accent-color)" strokeWidth="4" />
        </g>
        <circle
          cx="187"
          cy="105"
          r="17"
          fill="var(--accent-color)"
          stroke="var(--content-bg)"
          strokeWidth="4"
        />
        <path d="M180 105h14m-6-6 6 6-6 6" stroke="var(--text-on-accent)" strokeWidth="2" />
      </g>
    </svg>
  )
}

export function SessionHome({ onNew, onOpen, onConnect }: HomeProps): JSX.Element {
  const { connections, loadState } = useConnectionStore()
  const sessions = useMemo(() => recentSessions(connections), [connections])
  const [now, setNow] = useState(() => new Date())
  const [connectingIds, setConnectingIds] = useState<string[]>([])
  const connectingRef = useRef(new Set<string>())
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!sessions.length) return
    const timer = window.setInterval(() => setNow(new Date()), 60000)
    return () => window.clearInterval(timer)
  }, [sessions.length])

  // 习惯性双击最近会话卡片或连接尚未返回时再次点击，都只发起一次连接。
  const handleCardClick = (event: MouseEvent<HTMLButtonElement>, id: string): void => {
    if (event.detail > 1 || connectingRef.current.has(id)) return
    connectingRef.current.add(id)
    setConnectingIds([...connectingRef.current])
    void Promise.resolve(onConnect(id)).finally(() => {
      connectingRef.current.delete(id)
      if (mountedRef.current) setConnectingIds([...connectingRef.current])
    })
  }

  if (loadState === 'error')
    return (
      <main className="session-home home-empty">
        <section className="home-welcome" onPointerMove={lightCard}>
          <h1>无法读取会话</h1>
          <p>请检查本地数据库是否可用。</p>
          <div className="home-actions">
            <button type="button" onClick={() => void refreshConnections()}>
              重新加载
            </button>
          </div>
        </section>
      </main>
    )
  if (loadState === 'pending') return <main className="main-content" aria-busy="true" />
  if (!sessions.length) {
    return (
      <main className="session-home home-empty">
        <section className="home-welcome" onPointerMove={lightCard}>
          <EmptyArtwork />
          <h1>暂无最近会话</h1>
          <p>连接成功后，单击这里的会话卡片即可再次登录。</p>
          <div className="home-actions">
            <button type="button" className="home-primary" onClick={() => onNew()}>
              <PlusOutlined />
              新建会话
            </button>
            <button type="button" onClick={onOpen}>
              <FolderOpenOutlined />
              打开会话
            </button>
          </div>
        </section>
      </main>
    )
  }
  return (
    <main className="session-home">
      <section className="recent-section" aria-label="最近会话">
        <div className="recent-heading">
          <h1>最近会话</h1>
          <button type="button" onClick={onOpen}>
            全部会话
            <RightOutlined />
          </button>
        </div>
        <div className="recent-grid">
          {sessions.map((session) => {
            const address = sessionAddress(session)
            const connecting = connectingIds.includes(session.id)
            return (
              <button
                key={session.id}
                type="button"
                className="recent-card"
                aria-busy={connecting || undefined}
                onPointerMove={lightCard}
                aria-label={'连接 ' + session.name + '，' + address}
                title={session.name + ' · ' + address}
                onClick={(event) => handleCardClick(event, session.id)}
              >
                <span
                  className="session-emblem"
                  style={{ '--session-color': session.color } as CSSProperties}
                >
                  <CodeOutlined />
                </span>
                <span className="recent-name">{session.name || session.host}</span>
                <span className="recent-address">
                  <span>{sessionHost(session)}</span>
                  {session.port !== 22 && ':' + session.port}
                </span>
                <span className="recent-meta">
                  <ClockCircleOutlined />
                  <time dateTime={new Date(session.lastConnectedAt).toISOString()}>
                    {sessionTime(session.lastConnectedAt, now)}
                  </time>
                  {connecting ? (
                    <LoadingOutlined className="recent-arrow recent-loading" />
                  ) : (
                    <ArrowRightOutlined className="recent-arrow" />
                  )}
                </span>
              </button>
            )
          })}
        </div>
      </section>
    </main>
  )
}
