import { clipboard } from 'electron'
import type { StoreService } from '../../services/store.service'
import {
  exportPublicKey,
  generateKey,
  importKey,
  selectPrivateKey
} from '../../services/key-operations'
import type { KeyInfo } from '../../../shared/store'
import {
  choice,
  denied,
  fail,
  flag,
  list,
  ok,
  type ActionContext,
  type ActionResult,
  type Args,
  type ToolGroup
} from './registry'
import { invalid, label, localLabel, ref, validLabel } from './catalog-common'
import type { AiDesktop } from './index'

function describe(ctx: ActionContext, item: KeyInfo): Args {
  return {
    keyRef: ctx.refs.bind('key', item.id),
    name: localLabel(item.name),
    algorithm: item.type,
    createdAt: item.createdAt,
    canExport: !!item.publicKey
  }
}
function sameKey(a: KeyInfo, b?: KeyInfo): boolean {
  return (
    !!b &&
    a.id === b.id &&
    a.name === b.name &&
    a.type === b.type &&
    a.publicKey === b.publicKey &&
    a.createdAt === b.createdAt
  )
}
const stale = (): ActionResult => denied('密钥已更改或不存在，请重新选择。')
const cancelled = (): ActionResult => ({ status: 'cancelled', summary: '已取消本机文件选择' })

export function keyTools(
  store: StoreService,
  desktop: Pick<AiDesktop, 'window' | 'notify'>
): ToolGroup {
  const keyById = (id?: string): KeyInfo | undefined =>
    id ? store.getKeys().find((item) => item.id === id) : undefined
  const get = (ctx: ActionContext, input: unknown): KeyInfo | undefined =>
    keyById(ctx.refs.resolve('key', input))
  const changed = (): void => desktop.notify('keys')
  return {
    description:
      '在本机管理 SSH 登录密钥。只使用 keys.list 的 keyRef。文件由用户在系统选择器选择，不能传入私钥、文件路径或口令。',
    actions: {
      list: {
        title: '查看密钥列表',
        access: 'query',
        fields: { query: label, keyRef: ref, includeUsage: flag },
        run(ctx, args) {
          const id = ctx.refs.resolve('key', args.keyRef)
          if (args.keyRef && !id) return stale()
          const q = String(args.query ?? '').toLowerCase()
          const rows = store
            .getKeys()
            .filter((item) => (!id || item.id === id) && item.name.toLowerCase().includes(q))
          const links = args.includeUsage ? store.getConnections() : undefined
          return ok('找到 ' + rows.length + ' 个密钥', {
            keys: rows.slice(0, 50).map((item) => ({
              ...describe(ctx, item),
              ...(links ? { usage: links.filter((c) => c.keyId === item.id).length } : {})
            })),
            total: rows.length
          })
        }
      },
      generate: {
        title: '生成 SSH 密钥',
        access: 'confirm',
        fields: { name: label, algorithm: choice('ED25519', 'RSA') },
        required: ['name', 'algorithm'],
        async run(ctx, args) {
          const name = String(args.name).trim()
          const algorithm = args.algorithm as KeyInfo['type']
          if (!validLabel(name)) return invalid('请填写密钥名称')
          await ctx.ask({
            kind: 'approve',
            title: '生成 SSH 密钥',
            description:
              name + ' · ' + algorithm + '\n私钥由本机密钥库保护。生成后可选择公钥保存位置。',
            confirmText: '生成密钥'
          })
          await ctx.checkpoint()
          const win = desktop.window('main')
          if (!win || win.isDestroyed()) return stale()
          const item = generateKey(store, algorithm, name)
          changed()
          try {
            const saved = await exportPublicKey(win, item, ctx.signal)
            return ok(saved ? '密钥已生成，公钥已导出' : '密钥已生成，公钥未导出', {
              ...describe(ctx, item),
              publicKeySaved: !!saved
            })
          } catch {
            return {
              status: 'partial',
              summary: '密钥已生成，公钥保存失败。可稍后重新导出。',
              data: describe(ctx, item)
            }
          }
        }
      },
      import: {
        title: '导入本机私钥',
        access: 'local',
        fields: { name: label },
        async run(ctx, args) {
          const name = String(args.name ?? '').trim()
          if (args.name && !validLabel(name)) return invalid('请填写密钥名称')
          await ctx.ask({
            kind: 'approve',
            title: '从本机导入 SSH 私钥',
            description: '选择的私钥将由本机密钥库加密保存。文件和路径不会交给模型。',
            confirmText: '选择私钥'
          })
          await ctx.checkpoint()
          const win = desktop.window('main')
          if (!win || win.isDestroyed()) return stale()
          const path = await selectPrivateKey(win)
          if (!path) return cancelled()
          await ctx.checkpoint()
          // 未指定名称时用通用显示名，避免把文件名间接交给模型。
          const item = importKey(store, path, name || '已导入的密钥')
          changed()
          return ok('已将密钥导入本机', describe(ctx, item))
        }
      },
      rename: {
        title: '重命名密钥',
        access: 'change',
        fields: { keyRef: ref, name: label },
        required: ['keyRef', 'name'],
        async run(ctx, args) {
          const key = get(ctx, args.keyRef)
          if (!key) return stale()
          const name = String(args.name).trim()
          if (!validLabel(name)) return invalid('请填写密钥名称')
          await ctx.ask({
            kind: 'approve',
            title: '重命名密钥',
            description: localLabel(key.name) + ' → ' + name + '\n会话中的密钥关联保持不变。',
            confirmText: '保存'
          })
          await ctx.checkpoint()
          if (!sameKey(key, keyById(key.id))) return stale()
          store.renameKey(key.id, name)
          changed()
          return ok('已更新密钥名称', describe(ctx, { ...key, name }))
        }
      },
      public_key: {
        title: '导出 SSH 公钥',
        access: 'local',
        fields: { keyRef: ref, destination: choice('file', 'clipboard') },
        required: ['keyRef', 'destination'],
        async run(ctx, args) {
          const item = get(ctx, args.keyRef)
          if (!item) return stale()
          if (!item.publicKey) return fail('该密钥没有可用的公钥')
          const copy = args.destination === 'clipboard'
          await ctx.ask({
            kind: 'approve',
            title: copy ? '复制公钥到本机剪贴板' : '保存公钥到文件',
            description:
              localLabel(item.name) +
              ' · ' +
              item.type +
              (copy ? '\n此操作将替换剪贴板内容。' : '\n请在本机选择保存位置。'),
            confirmText: copy ? '复制公钥' : '另存为'
          })
          await ctx.checkpoint()
          const win = desktop.window('main')
          if (!sameKey(item, keyById(item.id)) || !win || win.isDestroyed()) return stale()
          if (copy) {
            await clipboard.writeText(item.publicKey)
            return ok('已复制公钥到本机剪贴板')
          }
          return (await exportPublicKey(win, item, ctx.signal)) ? ok('公钥已保存') : cancelled()
        }
      },
      delete: {
        title: '删除 SSH 密钥',
        access: 'confirm',
        fields: { keyRefs: list(ref) },
        required: ['keyRefs'],
        async run(ctx, args) {
          const items: KeyInfo[] = []
          for (const ref of args.keyRefs as string[]) {
            const key = get(ctx, ref)
            if (!key) return stale()
            items.push(key)
          }
          const revision = store.catalogRevision()
          const inUse = store.getConnections().some((c) => items.some((k) => k.id === c.keyId))
          if (inUse) return denied('密钥仍被会话引用，请先修改关联会话。')
          const selected = await ctx.ask({
            kind: 'batch',
            title: '删除本机密钥？',
            description: '这会删除对应私钥，无法撤销。请确认已经妥善备份。',
            items: items.map((k, i) => ({
              id: String(i),
              label: localLabel(k.name),
              description: k.type + ' · ' + new Date(k.createdAt).toLocaleString()
            })),
            confirmText: '确认删除'
          })
          await ctx.checkpoint()
          const chosen = items.filter((_k, i) => selected.includes(String(i)))
          if (
            !chosen.length ||
            chosen.length !== selected.length ||
            chosen.some((k) => !sameKey(k, keyById(k.id)))
          )
            return stale()
          if (
            !store.applyCatalogChange(revision, () => chosen.forEach((k) => store.deleteKey(k.id)))
          )
            return stale()
          for (const key of chosen) ctx.refs.revoke('key', key.id)
          changed()
          return ok('已删除 ' + chosen.length + ' 个本机密钥', { count: chosen.length })
        }
      }
    }
  }
}
