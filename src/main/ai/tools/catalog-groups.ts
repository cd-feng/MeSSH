import { randomUUID } from 'node:crypto'
import type { StoredGroup } from '../../../shared/store'
import {
  approve,
  catalog,
  choose,
  expired,
  invalid,
  label,
  localLabel,
  ref,
  validLabel,
  type CatalogAccess
} from './catalog-common'
import {
  choice,
  fail,
  flag,
  integer,
  ok,
  str,
  type ActionContext,
  type Args,
  type ToolGroup
} from './registry'

function publicGroup(ctx: ActionContext, group: StoredGroup): Args {
  return {
    groupRef: ctx.refs.bind('group', group.id),
    name: localLabel(group.name),
    isDefault: group.id === 'default'
  }
}

export function groupTools(access: CatalogAccess): ToolGroup {
  const { store } = access
  return {
    description: '管理会话分组。使用 list 返回的 groupRef，默认组可改名但不能移动、删除。',
    actions: {
      list: {
        title: '查找会话分组',
        access: 'query',
        fields: {
          query: str(),
          includeCounts: flag,
          limit: integer(1, 50),
          cursor: integer(0, 1000000),
          choose: flag
        },
        async run(ctx, args) {
          const data = catalog(store)
          const q = String(args.query ?? '')
            .trim()
            .toLowerCase()
          const limit = Number(args.limit ?? 20)
          let index = Number(args.cursor ?? 0)
          let groups = data.groups.filter((g) => g.name.toLowerCase().includes(q))
          const exact = groups.filter((g) => g.name.toLowerCase() === q)
          if (
            groups.length > 1 &&
            (args.choose === true || (args.choose === undefined && exact.length > 1))
          ) {
            const candidates = args.choose === true ? groups : exact
            if (candidates.length > 50)
              return fail('分组候选过多，请缩小查找范围', 'TARGET_AMBIGUOUS')
            const selected = await choose(
              ctx,
              '选择分组',
              candidates,
              (g) =>
                localLabel(g.name) +
                ' · 第 ' +
                (data.groups.indexOf(g) + 1) +
                ' 组' +
                (g.id === 'default' ? '（默认）' : '')
            )
            if (!selected || data.revision !== store.catalogRevision()) return expired()
            groups = [selected]
            index = 0
          }
          const rows = groups.slice(index, index + limit).map((group) => ({
            ...publicGroup(ctx, group),
            ...(args.includeCounts
              ? { count: data.sessions.filter((s) => s.groupId === group.id).length }
              : {})
          }))
          return ok('找到 ' + groups.length + ' 个分组', {
            groups: rows,
            total: groups.length,
            ...(index + limit < groups.length ? { nextCursor: index + limit } : {})
          })
        }
      },
      create: {
        title: '新建分组',
        access: 'change',
        fields: { name: label },
        required: ['name'],
        async run(ctx, args) {
          const data = catalog(store)
          const name = String(args.name).trim()
          if (!validLabel(name)) return invalid('分组名称不能为空或含控制字符')
          const existing = data.groups.filter((g) => g.name.toLowerCase() === name.toLowerCase())
          if (existing.length)
            return {
              ...fail('已有同名分组，未新增', 'ALREADY_EXISTS'),
              data: { groups: existing.slice(0, 20).map((g) => publicGroup(ctx, g)) }
            }
          const group = {
            name,
            id: randomUUID(),
            order: data.groups.reduce((max, g) => Math.max(max, g.order), 0) + 1
          }
          const issue = await approve(
            access,
            ctx,
            data,
            {
              kind: 'approve',
              title: '新建分组',
              description: '将「' + name + '」添加到分组列表末尾。',
              confirmText: '新建分组'
            },
            () => store.saveGroup(group)
          )
          return issue ?? ok('已新建分组', publicGroup(ctx, group))
        }
      },
      rename: {
        title: '重命名分组',
        access: 'change',
        fields: { groupRef: ref, name: label },
        required: ['groupRef', 'name'],
        async run(ctx, args) {
          const data = catalog(store)
          const id = ctx.refs.resolve('group', args.groupRef)
          const current = data.groups.find((g) => g.id === id)
          if (!current) return expired()
          const name = String(args.name).trim()
          if (!validLabel(name)) return invalid('分组名称不能为空或含控制字符')
          if (current.name === name) return ok('分组名称未变化', publicGroup(ctx, current))
          if (data.groups.some((g) => g.id !== id && g.name.toLowerCase() === name.toLowerCase()))
            return fail('已有同名分组', 'ALREADY_EXISTS')
          const updated = { ...current, name }
          const issue = await approve(
            access,
            ctx,
            data,
            {
              kind: 'approve',
              title: current.id === 'default' ? '重命名默认分组' : '重命名分组',
              description:
                '「' + localLabel(current.name) + '」 → 「' + name + '」。组内会话保持不变。',
              confirmText: '保存名称'
            },
            () => store.saveGroup(updated)
          )
          return issue ?? ok('已重命名分组', publicGroup(ctx, updated))
        }
      },
      move: {
        title: '移动分组',
        access: 'change',
        fields: { groupRef: ref, anchorRef: ref, position: choice('before', 'after') },
        required: ['groupRef', 'anchorRef', 'position'],
        async run(ctx, args) {
          const data = catalog(store)
          const id = ctx.refs.resolve('group', args.groupRef)
          const target = ctx.refs.resolve('group', args.anchorRef)
          const current = data.groups.find((g) => g.id === id)
          const anchor = data.groups.find((g) => g.id === target)
          if (!current || !anchor) return expired()
          const after = args.position === 'after'
          if (id === 'default' || (target === 'default' && !after))
            return invalid('默认分组必须排在第一位')
          if (id === target) return invalid('不能将分组移动到自身')
          const next = data.groups.filter((g) => g !== current)
          next.splice(next.indexOf(anchor) + Number(after), 0, current)
          if (next.every((g, i) => g === data.groups[i]))
            return ok('分组顺序未变化', publicGroup(ctx, current))
          const issue = await approve(
            access,
            ctx,
            data,
            {
              kind: 'approve',
              title: '移动分组',
              description:
                '将「' +
                localLabel(current.name) +
                '」移至「' +
                localLabel(anchor.name) +
                '」' +
                (after ? '之后' : '之前') +
                '。',
              confirmText: '移动'
            },
            () => store.saveGroupOrder(next.map((g) => g.id))
          )
          return issue ?? ok('已调整分组顺序', publicGroup(ctx, current))
        }
      },
      delete: {
        title: '删除分组',
        access: 'confirm',
        fields: { groupRef: ref },
        required: ['groupRef'],
        async run(ctx, args) {
          const data = catalog(store)
          const id = ctx.refs.resolve('group', args.groupRef)
          const group = data.groups.find((g) => g.id === id)
          const fallback = data.groups.find((g) => g.id === 'default')
          if (!group || !fallback) return expired()
          if (group === fallback) return invalid('不能删除默认分组')
          const count = data.sessions.filter((s) => s.groupId === id).length
          const issue = await approve(
            access,
            ctx,
            data,
            {
              kind: 'approve',
              title: '删除分组',
              description:
                '将删除「' +
                localLabel(group.name) +
                '」，其中 ' +
                count +
                ' 个会话移至「' +
                localLabel(fallback.name) +
                '」。保留所有会话。',
              confirmText: '删除分组'
            },
            () => store.deleteGroup(group.id)
          )
          if (issue) return issue
          ctx.refs.revoke('group', group.id)
          return ok('已删除分组，原会话已移至默认分组', {
            moved: count,
            groupRef: ctx.refs.bind('group', fallback.id)
          })
        }
      }
    }
  }
}
