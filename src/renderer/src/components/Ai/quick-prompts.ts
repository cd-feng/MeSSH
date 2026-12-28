export interface QuickPrompt {
  tag: string
  text: string
}

/** 涵盖系统巡检、容器服务、网络日志与 MeSSH 本机管理的常用运维快捷提示词池。 */
export const QUICK_PROMPTS: readonly QuickPrompt[] = [
  { tag: '巡检', text: '查看服务器基本信息、CPU、内存和磁盘' },
  { tag: '进程', text: '查看 CPU 和内存占用最高的前 10 个进程' },
  { tag: '磁盘', text: '检查磁盘使用率与占用最大的目录' },
  { tag: '容器', text: '查看 Docker 容器运行状态与端口映射' },
  { tag: '容器', text: '排查异常退出或重启的 Docker 容器日志' },
  { tag: '容器', text: '查看 Docker 镜像与存储空间占用' },
  { tag: '服务', text: '检查 systemd 异常或失败的系统服务' },
  { tag: '端口', text: '查看所有监听端口及对应进程' },
  { tag: '网络', text: '检查网卡、IP、路由与 DNS 状态' },
  { tag: '日志', text: '查看系统最近 100 行错误日志' },
  { tag: '安全', text: '查看在线用户与最近 SSH 登录记录' },
  { tag: '监控', text: '打开 htop 实时查看负载与进程' },
  { tag: 'Nginx', text: '检查 Nginx 状态并校验配置语法' },
  { tag: '防火墙', text: '查看防火墙规则与已放行端口' },
  { tag: '定时', text: '查看当前与系统的 crontab 定时任务' },
  { tag: '清理', text: '找出 /var/log 下体积最大的日志文件' },
  { tag: '环境', text: '查看运行环境版本（Node/Python/Java/Docker）' },
  { tag: '时间', text: '检查系统时间、时区与 NTP 同步状态' },
  { tag: '负载', text: '查看系统负载、运行时长与近期重启记录' },
  { tag: 'IO', text: '查看磁盘 I/O 与网卡实时流量' },
  { tag: '会话', text: '列出最近使用的 5 个会话' },
  { tag: '终端', text: '查看已打开的终端标签与连接状态' },
  { tag: '分组', text: '查看会话分组并给出整理建议' },
  { tag: '文件', text: '查看当前服务器 SFTP 主目录文件' },
  { tag: '密钥', text: '查看本机已保存的 SSH 密钥' }
]

/**
 * 牌堆式不重复抽样：每次新开会话抽取 count 条，尽量不与上几次会话重复，
 * 待整池 25 条用尽后再洗牌进入下一轮，且避免新轮首批与上一批重叠。
 */
export class QuickPromptDeck {
  private queue: QuickPrompt[] = []
  private lastBatch = new Set<string>()

  constructor(
    private readonly pool: readonly QuickPrompt[] = QUICK_PROMPTS,
    private readonly random: () => number = Math.random
  ) {}

  next(count = 5): QuickPrompt[] {
    const size = Math.min(count, this.pool.length)
    const picked: QuickPrompt[] = []
    const pickedTexts = new Set<string>()

    while (picked.length < size) {
      if (this.queue.length === 0) {
        this.refill(pickedTexts)
      }
      const item = this.queue.shift()
      if (!item || pickedTexts.has(item.text)) continue
      picked.push(item)
      pickedTexts.add(item.text)
    }

    this.lastBatch = pickedTexts
    return picked
  }

  private refill(exclude: Set<string>): void {
    const fresh: QuickPrompt[] = []
    const recent: QuickPrompt[] = []
    for (const item of this.pool) {
      if (exclude.has(item.text)) continue
      if (this.lastBatch.has(item.text)) recent.push(item)
      else fresh.push(item)
    }
    this.shuffle(fresh)
    this.shuffle(recent)
    // 未刚展示过的排在前面，刚展示过的放牌堆末尾，保证跨轮衔接也不重复
    this.queue = [...fresh, ...recent]
  }

  private shuffle(items: QuickPrompt[]): void {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1))
      ;[items[i], items[j]] = [items[j], items[i]]
    }
  }
}

export const defaultQuickPromptDeck = new QuickPromptDeck()
