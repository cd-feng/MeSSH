import { randomUUID } from 'node:crypto'
import { isThemeMode, THEME_CYCLE, type AppSettings, type ThemeMode } from '../../../shared/store'
import {
  PREFERENCE_FIELDS,
  type AiPreferencePatch,
  type AiPreferenceView
} from '../../../shared/ai-application'
import type { References } from '../references'
import {
  choice,
  denied,
  denyTarget,
  fail,
  flag,
  integer,
  object,
  ok,
  str,
  type Action,
  type ActionContext,
  type ActionResult,
  type Args
} from './registry'
import type { ApplicationAccess } from './application'

const patch = {
  ...object({
    theme: choice(...THEME_CYCLE),
    fontSize: integer(10, 24),
    scrollback: integer(1000, 100000),
    cursorBlink: flag,
    rememberWindowSize: flag,
    connectionTimeout: integer(5, 60),
    keepaliveInterval: integer(10, 120)
  }),
  minProperties: 1
}
const draftRef = str(64)
const labels: Record<(typeof PREFERENCE_FIELDS)[number], string> = {
  theme: '主题',
  fontSize: '终端字号',
  scrollback: '滚屏行数',
  cursorBlink: '光标闪烁',
  rememberWindowSize: '记住窗口位置和大小',
  connectionTimeout: '连接超时（秒）',
  keepaliveInterval: '保活间隔（秒）'
}
const themes: Record<ThemeMode, string> = {
  light: '浅色模式',
  dark: '深色模式',
  cyberpunk: '赛博朋克',
  sakura: '樱花粉'
}
function display(value: unknown): string {
  if (typeof value === 'boolean') return value ? '开' : '关'
  if (isThemeMode(value)) return themes[value]
  return String(value ?? '跟随系统')
}
function diff(settings: AppSettings, next: AiPreferencePatch): string {
  return PREFERENCE_FIELDS.filter((k) => Object.hasOwn(next, k) && settings[k] !== next[k])
    .map((k) => labels[k] + '　' + display(settings[k]) + ' → ' + display(next[k]))
    .join('\n')
}

interface Draft {
  token: string
  patch: AiPreferencePatch
  original: AppSettings
}

async function view(ctx: ActionContext): Promise<AiPreferenceView | undefined> {
  const state = (await ctx.ui({ type: 'application', action: 'preferences' })) as AiPreferenceView
  return isThemeMode(state?.mode) && state.busy === false ? state : undefined
}

export function preferenceActions(app: ApplicationAccess): Record<string, Action> {
  const drafts = new WeakMap<References, Draft>()
  const busy = (): ActionResult => denied('已有偏好预览或设置窗口打开，请先处理当前修改。')
  const resolve = (ctx: ActionContext, ref: unknown): Draft | undefined => {
    const draft = drafts.get(ctx.refs)
    if (draft && ctx.refs.resolve('draft', ref) === draft.token) return draft
    return undefined
  }
  function forget(ctx: ActionContext, draft: Draft): void {
    ctx.refs.revoke('draft', draft.token)
    drafts.delete(ctx.refs)
  }

  async function save(ctx: ActionContext, args: Args): Promise<ActionResult> {
    if (!app.saveSettings) return fail('当前无法保存偏好。')
    const cycle = args.action === 'cycle_theme'
    if (!cycle && (args.draftRef === undefined) === (args.patch === undefined))
      return fail('请提供一份预览引用或一组新设置。', 'INVALID_ARGUMENT')
    const current = await view(ctx)
    if (!current) return busy()
    const draft = resolve(ctx, args.draftRef)
    if (args.draftRef && (!draft || draft.token !== current.draft)) return denyTarget()
    if (!draft && current.draft) return busy()
    const next: AiPreferencePatch = cycle
      ? { theme: THEME_CYCLE[(THEME_CYCLE.indexOf(current.mode) + 1) % THEME_CYCLE.length] }
      : (draft?.patch ?? (args.patch as AiPreferencePatch))
    const initial = draft?.original ?? { ...app.settings() }
    const unchanged = (): boolean => {
      const live = app.settings()
      return PREFERENCE_FIELDS.every((k) => !Object.hasOwn(next, k) || initial[k] === live[k])
    }
    if (!unchanged()) return denyTarget()
    const detail = diff(initial, next)
    if (!detail) return ok('偏好没有变化。')
    const shrinking = next.scrollback !== undefined && next.scrollback < initial.scrollback
    await ctx.ask({
      kind: 'approve',
      title: cycle ? '切换主题？' : '保存偏好设置？',
      description:
        '只保存下方列出的更改。' +
        (shrinking ? '减少滚屏行数可能丢失较早的终端内容。' : '') +
        (next.connectionTimeout !== undefined || next.keepaliveInterval !== undefined
          ? '连接参数在下次连接时生效。'
          : ''),
      detail,
      confirmText: cycle ? '切换并保存' : '保存设置'
    })
    await ctx.checkpoint()
    const latest = await view(ctx)
    if (!latest || latest.mode !== current.mode || latest.draft !== current.draft || !unchanged())
      return denyTarget()
    ctx.signal.throwIfAborted()
    app.saveSettings(next)
    if (draft) forget(ctx, draft)
    const applied = await ctx
      .ui({ type: 'application', action: 'saved', patch: next, draft: draft?.token })
      .catch(() => false)
    return {
      ...ok(applied === true ? '已保存偏好设置。' : '偏好已保存，请重新打开应用查看。', {
        changes: next
      }),
      detail
    }
  }
  return {
    preview: {
      title: '预览偏好修改',
      access: 'ui',
      fields: { patch },
      required: ['patch'],
      async run(ctx, args) {
        const current = await view(ctx)
        if (!current || current.draft) return busy()
        const original = { ...app.settings() }
        const next = args.patch as AiPreferencePatch
        const detail = diff(original, next)
        if (!detail) return ok('偏好没有变化。')
        const draft = { token: randomUUID(), original, patch: next }
        if (
          (await ctx.ui({
            type: 'application',
            action: 'preview',
            draft: draft.token,
            patch: next
          })) !== true
        )
          return busy()
        const old = drafts.get(ctx.refs)
        if (old) forget(ctx, old)
        drafts.set(ctx.refs, draft)
        const key = ctx.refs.bind('draft', draft.token)
        return {
          ...ok('预览尚未保存。仅主题、字号、光标即时预览，其余在保存后生效。', {
            draftRef: key,
            changes: next
          }),
          detail
        }
      }
    },
    save: { title: '确认并保存偏好', access: 'change', fields: { draftRef, patch }, run: save },
    cancel: {
      title: '还原本次偏好预览',
      access: 'ui',
      fields: { draftRef },
      required: ['draftRef'],
      async run(ctx, args) {
        const draft = resolve(ctx, args.draftRef)
        if (!draft) return denyTarget()
        const cancelled = await ctx.ui({
          type: 'application',
          action: 'cancel',
          draft: draft.token
        })
        forget(ctx, draft)
        return cancelled === true ? ok('已还原预览。') : denyTarget()
      }
    },
    cycle_theme: { title: '按标题栏顺序切换主题', access: 'change', run: save }
  }
}
