import { randomUUID } from 'node:crypto'

export interface References {
  bind(kind: string, id: string): string
  resolve(kind: string, ref: unknown): string | undefined
  revoke(kind: string, id: string): void
}

interface Binding {
  id: string
  kind: string
  revision?: string
}

/** 每个对话独立的有限引用表。引用只用于定位对象，每次执行仍要进行权限判断。 */
export class ConversationRefs implements References {
  private byRef = new Map<string, Binding>()
  private byIdentity = new Map<string, string>()
  private recent = new Map<string, string>()
  constructor(
    private readonly revision: (kind: string, id: string) => string | undefined = () => undefined
  ) {}

  bind(kind: string, id: string): string {
    const key = kind + ':' + id
    const previous = this.byIdentity.get(key)
    if (previous && this.resolve(kind, previous) === id) return previous
    if (this.byRef.size >= 512) {
      const first = this.byRef.values().next().value
      if (first) this.revoke(first.kind, first.id)
    }
    const ref = kind + '_' + randomUUID().replaceAll('-', '').slice(0, 16)
    this.byIdentity.set(key, ref)
    this.byRef.set(ref, { kind, id, revision: this.revision(kind, id) })
    return ref
  }

  resolve(kind: string, ref: unknown): string | undefined {
    if (typeof ref !== 'string') return
    const stored = this.byRef.get(ref)
    if (!stored || stored.kind !== kind) return
    if (this.revision(kind, stored.id) !== stored.revision) {
      this.revoke(kind, stored.id)
      return
    }
    return stored.id
  }

  revoke(kind: string, id: string): void {
    const key = kind + ':' + id
    const ref = this.byIdentity.get(key)
    if (ref) this.byRef.delete(ref)
    this.byIdentity.delete(key)
  }

  /** 后续对话可引用“刚才的会话”。只记住成功结果的顶层标识，排除列表、凭据与原始回显。 */
  remember(data: unknown): void {
    if (!data || typeof data !== 'object') return
    for (const [key, value] of Object.entries(data)) {
      if (!key.endsWith('Ref') || typeof value !== 'string') continue
      const item = this.byRef.get(value)
      if (
        !item ||
        ![
          'session',
          'group',
          'terminal',
          'tab',
          'file',
          'key',
          'snapshot',
          'draft',
          'window',
          'link',
          'selection',
          'text'
        ].includes(item.kind)
      )
        continue
      this.recent.set(item.kind, value)
    }
  }

  current(kind: string): string | undefined {
    const ref = this.recent.get(kind)
    return ref && this.resolve(kind, ref) ? ref : undefined
  }

  hints(): string {
    const refs: string[] = []
    for (const [kind, ref] of this.recent) {
      if (this.resolve(kind, ref)) refs.push(kind + 'Ref=' + ref)
    }
    return refs.length ? '本对话上次操作的引用（仍需复核） ' + refs.join(' ') : ''
  }
}
