import type { WindowRole } from '../../../shared/store'
import type { StoreService } from '../../services/store.service'
import {
  catalog,
  expired,
  invalid,
  localLabel,
  ref,
  sessionLabel,
  validLabel
} from './catalog-common'
import type { AiDesktop } from './index'
import {
  choice,
  flag,
  list,
  ok,
  fail,
  str,
  type ToolGroups,
  type ActionContext,
  type ActionResult
} from './registry'

/** 解析 app.state 颁发的窗口引用。关闭后原引用不能被另一个新窗口沿用。 */
function viewRole(ctx: ActionContext, desktop: AiDesktop, ref: unknown): WindowRole | undefined {
  const id = ctx.refs.resolve('window', ref)
  if (!id) return
  return (['main', 'manager', 'files'] as const).find(
    (role) => String(desktop.window(role)?.id) === id
  )
}

export function addCatalogViews(groups: ToolGroups, store: StoreService, desktop: AiDesktop): void {
  const picker = (ctx: ActionContext, windowRef: unknown): WindowRole | undefined => {
    if (!windowRef) {
      desktop.openManager()
      return 'manager'
    }
    const role = viewRole(ctx, desktop, windowRef)
    if (role === 'main' || !role) return
    const win = desktop.window(role)
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    return role
  }
  groups.sessions.actions.select = {
    title: '在窗口定位会话',
    access: 'ui',
    fields: { windowRef: ref, sessionRef: ref, query: str() },
    async run(ctx, args) {
      const sessionId = ctx.refs.resolve('session', args.sessionRef)
      if (args.sessionRef && (!sessionId || !store.getConnectionSummary(sessionId)))
        return expired()
      if (args.query && args.sessionRef) return invalid('请指定搜索词或具体会话中的一项')
      const role = picker(ctx, args.windowRef)
      if (!role) return expired()
      const done = await ctx.ui(
        { type: 'catalog', action: 'select', sessionId, query: args.query as string | undefined },
        role
      )
      return done === true ? ok('已定位会话，未发起登录') : fail('窗口不在会话选择界面')
    }
  }
  groups.sessions.actions.refresh = {
    title: '刷新会话目录',
    access: 'ui',
    fields: { windowRef: ref },
    async run(ctx, args) {
      const role = args.windowRef ? viewRole(ctx, desktop, args.windowRef) : 'main'
      if (!role) return expired()
      return (await ctx.ui({ type: 'catalog', action: 'refresh' }, role)) === true
        ? ok('会话目录已刷新')
        : fail('无法刷新目录')
    }
  }
  groups.groups.actions.expand = {
    title: '展开或收起分组',
    access: 'ui',
    fields: { windowRef: ref, groupRefs: list(ref), expanded: flag },
    required: ['groupRefs', 'expanded'],
    async run(ctx, args) {
      const current = store.getGroups()
      const ids: string[] = []
      for (const ref of args.groupRefs as string[]) {
        const id = ctx.refs.resolve('group', ref)
        if (!id || !current.some((g) => g.id === id)) return expired()
        ids.push(id)
      }
      const role = picker(ctx, args.windowRef)
      if (!role) return expired()
      const done = await ctx.ui(
        { type: 'catalog', action: 'expand', groupIds: ids, expanded: args.expanded === true },
        role
      )
      return done === true
        ? ok(args.expanded ? '已展开分组' : '已收起分组')
        : fail('请先返回会话选择界面')
    }
  }
  groups.sessions.actions.login_options = {
    title: '设置会话登录方式',
    access: 'local',
    fields: {
      sessionRef: ref,
      mode: choice('ask', 'password_form', 'key'),
      keyRef: ref,
      user: str()
    },
    required: ['sessionRef', 'mode'],
    async run(ctx, args): Promise<ActionResult> {
      const id = ctx.refs.resolve('session', args.sessionRef)
      const data = catalog(store)
      const connection = data.sessions.find((item) => item.id === id)
      if (!connection || !id) return expired()
      const username = String(args.user ?? connection.username).trim()
      if (args.user && !validLabel(username)) return invalid('用户名无效')
      const keyId = ctx.refs.resolve('key', args.keyRef)
      const key = keyId ? store.getKeys().find((k) => k.id === keyId) : undefined
      if ((args.keyRef && !key) || (key && args.mode !== 'key'))
        return invalid('请确认登录方式和密钥选择')
      const target = sessionLabel(data, connection)
      if (args.mode === 'ask') {
        await ctx.ask({
          kind: 'approve',
          title: '改为连接时询问',
          description: target + '\n清除已保存的密码、密钥关联与口令。密钥管理器中的密钥将保留。',
          detail: '用户名 ' + (localLabel(username) || '连接时输入'),
          confirmText: '确认更改'
        })
        await ctx.checkpoint()
        if (!store.applyCatalogChange(data.revision, () => store.forgetLogin(id, username)))
          return expired()
        desktop.notify('connections')
      } else {
        const userMode = args.mode === 'key' ? 'key' : 'password_form'
        await ctx.ask({
          kind: 'approve',
          title: '打开本机凭据编辑器',
          description: target + '\n请在编辑器中核对用户名和凭据后手动保存。密码和口令不会交给 AI。',
          detail:
            '用户名 ' +
            (localLabel(username) || '连接时输入') +
            '\n' +
            (userMode === 'key'
              ? '密钥 ' + (key ? localLabel(key.name) : '在编辑器选择')
              : '密码登录'),
          confirmText: '打开编辑器'
        })
        await ctx.checkpoint()
        if (store.catalogRevision() !== data.revision || !desktop.editSession({ editingId: id }))
          return expired()
        ctx.progress('等待在本机编辑器中保存登录方式', target)
        const saved = await ctx
          .ui(
            {
              type: 'catalog',
              action: 'login_form',
              sessionId: id,
              username,
              mode: userMode,
              keyId
            },
            'editor',
            180000
          )
          .catch(() => false)
        if (saved !== true)
          return { status: 'cancelled', summary: '编辑未保存或已由用户接管，请在本机检查' }
      }
      ctx.refs.revoke('session', id)
      return ok('已在本机保存登录方式', { sessionRef: ctx.refs.bind('session', id) })
    }
  }
}
