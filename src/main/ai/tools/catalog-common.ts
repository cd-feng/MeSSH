import type { AiApproval } from '../../../shared/ai'
import type { ConnectionSummary, StoredGroup } from '../../../shared/store'
import type { StoreService } from '../../services/store.service'
import { denied, fail, str, type ActionContext, type ActionResult } from './registry'

export interface CatalogAccess {
  store: StoreService
  notify: () => void
  connect: (ctx: ActionContext, connectionId: string) => Promise<ActionResult>
}

export interface Catalog {
  revision: string
  groups: StoredGroup[]
  sessions: ConnectionSummary[]
}

export const ref = str(128)
export const label = str(128)
export const invalid = (summary: string): ActionResult => fail(summary, 'INVALID_ARGUMENT')
export const expired = (): ActionResult => ({
  ...denied('会话或分组已变化，请重新查找并核对目标。'),
  errorCode: 'BINDING_EXPIRED'
})

export function catalog(store: StoreService): Catalog {
  return {
    revision: store.catalogRevision(),
    groups: store.getGroups(),
    sessions: store.getConnections()
  }
}

export function validLabel(value: string): boolean {
  return Boolean(value.trim()) && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)
}

/** 在本机展示由用户维护的元数据，防止多行名称或地址干扰审批内容。 */
export function localLabel(value: string): string {
  return value.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, ' ')
}

export function groupName(data: Catalog, groupId?: string): string {
  return localLabel(data.groups.find((g) => g.id === (groupId ?? 'default'))?.name ?? '未知分组')
}

export function sessionLabel(data: Catalog, session: ConnectionSummary): string {
  const host = session.host.includes(':') ? '[' + session.host + ']' : session.host
  const address = (session.username ? session.username + '@' : '') + host + ':' + session.port
  return (
    groupName(data, session.groupId) +
    ' / ' +
    localLabel(session.name) +
    ' · ' +
    localLabel(address)
  )
}

/** 仅向模型返回用户选中的候选。列表下标只存在于本次本机选择框里。 */
export async function choose<T>(
  ctx: ActionContext,
  title: string,
  items: T[],
  describe: (item: T) => string,
  description = '匹配到多个目标，请选择本次要操作的一项。'
): Promise<T | undefined> {
  const [id] = await ctx.ask({
    kind: 'select',
    title,
    description,
    confirmText: '使用所选项',
    items: items.map((item, i) => ({ id: String(i), label: describe(item) }))
  })
  await ctx.checkpoint()
  ctx.signal.throwIfAborted()
  return items.find((_item, i) => String(i) === id)
}

/** 所有目录变更共用确认、暂停/取消检查和原子复核。等待用户时不占数据库写锁。 */
export async function approve(
  access: CatalogAccess,
  ctx: ActionContext,
  data: Catalog,
  question: Omit<AiApproval, 'id' | 'expiresAt'>,
  apply: (selected: string[]) => void
): Promise<ActionResult | undefined> {
  if (ctx.mode === 'preview') return denied('预览模式不能更改会话目录')
  ctx.signal.throwIfAborted()
  const selected = await ctx.ask(question)
  await ctx.checkpoint()
  ctx.signal.throwIfAborted()
  if (
    question.kind === 'batch' &&
    (!selected.length || selected.some((id) => !question.items?.some((item) => item.id === id)))
  )
    return denied('未选择有效目标')
  if (!access.store.applyCatalogChange(data.revision, () => apply(selected))) return expired()
  access.notify()
  return undefined
}
