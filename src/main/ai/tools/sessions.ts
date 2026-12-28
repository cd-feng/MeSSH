import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import type { ConnectionSummary } from '../../../shared/store'
import type { StoreService } from '../../services/store.service'
import { cleanText } from '../privacy'
import { choice, fail, integer, ok, str, type Args, type ToolGroup } from './registry'

export interface SessionsToolAccess {
  store: Pick<
    StoreService,
    | 'getConnections'
    | 'getConnectionSummary'
    | 'saveConnection'
    | 'updateConnectionMetadata'
    | 'deleteConnection'
    | 'getGroups'
    | 'saveGroup'
    | 'deleteGroup'
  >
  notify: () => void
}

function validHost(value: string): string | undefined {
  let host = value.trim()
  if (host.startsWith('[') && host.endsWith(']') && isIP(host.slice(1, -1)) === 6) {
    host = host.slice(1, -1)
  }
  if (isIP(host)) return host
  if (!host || /[\s/:\\@?#,%*!|]/u.test(host)) return undefined
  const ascii = domainToASCII(host).replace(/\.$/, '')
  return ascii.length <= 253 &&
    ascii
      .split('.')
      .every((part) => /^[a-zA-Z0-9_](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?$/.test(part))
    ? host
    : undefined
}

function summarizeSession(session: ConnectionSummary, groupNames: Map<string, string>): Args {
  const groupId = session.groupId ?? 'default'
  return {
    id: session.id,
    name: cleanText(session.name),
    host: session.host,
    port: session.port,
    username: session.username,
    groupId,
    groupName: cleanText(groupNames.get(groupId) ?? '默认分组'),
    authType: session.authType,
    ...(session.color ? { color: session.color } : {}),
    ...(session.lastConnectedAt ? { lastConnectedAt: session.lastConnectedAt } : {})
  }
}

export function sessionsTool(access: SessionsToolAccess): ToolGroup {
  const { store, notify } = access
  const colorSchema = {
    type: 'string',
    pattern: '^#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$'
  }

  return {
    description:
      '管理本地 SSH 会话与分组（不返回任何密码或私钥）。list 支持 query、groupId 与 order=recent 筛选。',
    actions: {
      list: {
        title: '查询保存的会话',
        access: 'read',
        fields: {
          query: str(128),
          groupId: str(128),
          order: choice('default', 'recent'),
          limit: integer(1, 100)
        },
        run: (_ctx, args) => {
          const groups = store.getGroups()
          const groupNames = new Map(groups.map((g) => [g.id, g.name]))
          const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
          const groupId = typeof args.groupId === 'string' ? args.groupId : undefined
          let items = store.getConnections().filter((s) => {
            if (groupId && (s.groupId ?? 'default') !== groupId) return false
            if (args.order === 'recent' && s.lastConnectedAt === undefined) return false
            if (!q) return true
            return [
              s.name,
              s.host,
              s.username,
              String(s.port),
              groupNames.get(s.groupId ?? 'default')
            ]
              .filter(Boolean)
              .some((v) => String(v).toLowerCase().includes(q))
          })
          if (args.order === 'recent') {
            items = [...items].sort((a, b) => (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0))
          }
          const limit = typeof args.limit === 'number' ? args.limit : 50
          return ok(`找到 ${items.length} 个会话`, {
            total: items.length,
            sessions: items.slice(0, limit).map((s) => summarizeSession(s, groupNames))
          })
        }
      },

      get: {
        title: '查看会话详情',
        access: 'read',
        fields: { id: str(128) },
        required: ['id'],
        run: (_ctx, args) => {
          const session = store.getConnectionSummary(String(args.id))
          if (!session) return fail('未找到指定的会话。', 'NOT_FOUND')
          const groupNames = new Map(store.getGroups().map((g) => [g.id, g.name]))
          return ok('已读取会话信息', summarizeSession(session, groupNames))
        }
      },

      create: {
        title: '新建 SSH 会话',
        access: 'write',
        fields: {
          name: str(120),
          host: str(253),
          port: integer(1, 65535),
          username: str(120),
          groupId: str(128),
          color: colorSchema
        },
        required: ['name', 'host'],
        run: (_ctx, args) => {
          const host = validHost(String(args.host))
          if (!host) return fail('主机地址格式无效。', 'INVALID_ARGUMENT')
          const name = cleanText(String(args.name)).trim()
          if (!name) return fail('会话名称不能为空。', 'INVALID_ARGUMENT')
          const groupId = typeof args.groupId === 'string' ? args.groupId : 'default'
          if (groupId !== 'default' && !store.getGroups().some((g) => g.id === groupId)) {
            return fail('指定的分组不存在。', 'NOT_FOUND')
          }
          const id = randomUUID()
          store.saveConnection({
            id,
            name,
            host,
            port: typeof args.port === 'number' ? args.port : 22,
            username: typeof args.username === 'string' ? cleanText(args.username).trim() : '',
            authType: 'password',
            groupId,
            color: typeof args.color === 'string' ? args.color : undefined,
            createdAt: Date.now()
          })
          notify()
          return ok(`已创建会话「${name}」`, { id, name, host, port: args.port ?? 22, groupId })
        }
      },

      update: {
        title: '修改 SSH 会话',
        access: 'write',
        fields: {
          id: str(128),
          name: str(120),
          host: str(253),
          port: integer(1, 65535),
          groupId: str(128),
          color: colorSchema
        },
        required: ['id'],
        run: (_ctx, args) => {
          const id = String(args.id)
          const existing = store.getConnectionSummary(id)
          if (!existing) return fail('未找到指定的会话。', 'NOT_FOUND')
          let changed = false
          const next = {
            name: existing.name,
            host: existing.host,
            port: existing.port,
            groupId: existing.groupId,
            color: existing.color
          }
          if (args.name !== undefined) {
            const name = cleanText(String(args.name)).trim()
            if (!name) return fail('会话名称不能为空。', 'INVALID_ARGUMENT')
            next.name = name
            changed = true
          }
          if (args.host !== undefined) {
            const host = validHost(String(args.host))
            if (!host) return fail('主机地址格式无效。', 'INVALID_ARGUMENT')
            next.host = host
            changed = true
          }
          if (typeof args.port === 'number') {
            next.port = args.port
            changed = true
          }
          if (typeof args.groupId === 'string') {
            if (
              args.groupId !== 'default' &&
              !store.getGroups().some((g) => g.id === args.groupId)
            ) {
              return fail('指定的分组不存在。', 'NOT_FOUND')
            }
            next.groupId = args.groupId
            changed = true
          }
          if (typeof args.color === 'string') {
            next.color = args.color
            changed = true
          }
          if (!changed) {
            return fail('请提供至少一个需要修改的字段。', 'INVALID_ARGUMENT')
          }
          store.updateConnectionMetadata(id, next)
          notify()
          return ok(`已更新会话「${cleanText(next.name)}」`, { id, ...next })
        }
      },

      delete: {
        title: '删除 SSH 会话',
        access: 'write',
        fields: { id: str(128) },
        required: ['id'],
        run: async (ctx, args) => {
          const id = String(args.id)
          const existing = store.getConnectionSummary(id)
          if (!existing) return fail('未找到指定的会话。', 'NOT_FOUND')
          await ctx.ask(
            {
              kind: 'approve',
              title: '确认删除会话',
              description: `即将从本地配置中删除会话「${cleanText(existing.name)}」（${existing.host}:${existing.port}）。`,
              confirmText: '删除会话'
            },
            { forceConfirm: true }
          )
          store.deleteConnection(id)
          notify()
          return ok(`已删除会话「${cleanText(existing.name)}」`, { id })
        }
      },

      list_groups: {
        title: '查询会话分组',
        access: 'read',
        run: () => {
          const groups = store.getGroups()
          return ok(`找到 ${groups.length} 个分组`, {
            groups: groups.map((g) => ({ id: g.id, name: cleanText(g.name) }))
          })
        }
      },

      create_group: {
        title: '新建会话分组',
        access: 'write',
        fields: { name: str(120) },
        required: ['name'],
        run: (_ctx, args) => {
          const name = cleanText(String(args.name)).trim()
          if (!name) return fail('分组名称不能为空。', 'INVALID_ARGUMENT')
          const id = randomUUID()
          const maxOrder = store.getGroups().reduce((max, g) => Math.max(max, g.order), 0)
          store.saveGroup({ id, name, order: maxOrder + 1 })
          notify()
          return ok(`已创建分组「${name}」`, { id, name })
        }
      },

      rename_group: {
        title: '重命名会话分组',
        access: 'write',
        fields: { id: str(128), name: str(120) },
        required: ['id', 'name'],
        run: (_ctx, args) => {
          const id = String(args.id)
          const name = cleanText(String(args.name)).trim()
          if (!name) return fail('分组名称不能为空。', 'INVALID_ARGUMENT')
          const existing = store.getGroups().find((g) => g.id === id)
          if (!existing) return fail('未找到指定的分组。', 'NOT_FOUND')
          store.saveGroup({ ...existing, name })
          notify()
          return ok(`已将分组重命名为「${name}」`, { id, name })
        }
      },

      delete_group: {
        title: '删除会话分组',
        access: 'write',
        fields: { id: str(128) },
        required: ['id'],
        run: async (ctx, args) => {
          const id = String(args.id)
          if (id === 'default') return fail('默认分组不能删除。', 'INVALID_ARGUMENT')
          const existing = store.getGroups().find((g) => g.id === id)
          if (!existing) return fail('未找到指定的分组。', 'NOT_FOUND')
          await ctx.ask(
            {
              kind: 'approve',
              title: '确认删除分组',
              description: `即将删除分组「${cleanText(existing.name)}」（分组内会话将归回默认分组）。`,
              confirmText: '删除分组'
            },
            { forceConfirm: true }
          )
          store.deleteGroup(id)
          notify()
          return ok(`已删除分组「${cleanText(existing.name)}」`, { id })
        }
      }
    }
  }
}
