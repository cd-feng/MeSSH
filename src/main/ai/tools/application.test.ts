import type { BrowserWindow } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AI_CONFIG, type AiUiCommand } from '../../../shared/ai'
import { DEFAULT_SETTINGS, type WindowRole, type AppSettings } from '../../../shared/store'
import { ConversationRefs } from '../references'
import { applicationTools } from './application'
import { ToolRegistry, type ActionContext, type ActionResult, type Args } from './registry'

vi.mock('electron', () => ({
  screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }) }
}))

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 保留各个窗口方法的 Mock 类型。
function fakeWindow(id: number) {
  return {
    id,
    isDestroyed: vi.fn(() => false),
    isVisible: () => true,
    isMaximized: () => false,
    isMinimized: () => false,
    isFullScreen: () => false,
    getBounds: () => ({ x: 30, y: 50, width: 800, height: 600 }),
    getMinimumSize: () => [450, 400],
    setBounds: vi.fn(),
    show: vi.fn(),
    restore: vi.fn(),
    hide: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(),
    moveTop: vi.fn(),
    maximize: vi.fn(),
    minimize: vi.fn(),
    setFullScreen: vi.fn()
  }
}

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 返回类型用于下方测试夹具的 ReturnType。
function setup() {
  const windows = {
    main: fakeWindow(1),
    manager: fakeWindow(2),
    files: fakeWindow(3),
    editor: fakeWindow(4)
  }
  const prefs: AppSettings = { ...DEFAULT_SETTINGS, theme: 'sakura' }
  const saveSettings = vi.fn((patch: Partial<AppSettings>) => {
    Object.assign(prefs, patch)
  })
  const openExternal = vi.fn(async () => {})
  const quit = vi.fn()
  const editSession = vi.fn(() => true)
  const tools = new ToolRegistry(
    applicationTools({
      platform: 'win32',
      version: '5.0.2',
      config: () => DEFAULT_AI_CONFIG,
      settings: () => prefs,
      describe: () => ({}),
      test: async () => ({ text: true, tools: true, reasoning: true }),
      window: (role) => windows[role] as unknown as BrowserWindow,
      saveSettings,
      openExternal,
      quit,
      editSession
    })
  )
  const status = {
    mode: 'sakura',
    busy: false,
    draft: undefined as string | undefined,
    blocked: false,
    dialog: false,
    url: 'https://portal.example/test'
  }
  const ui = vi.fn(async (cmd: AiUiCommand, role?: WindowRole): Promise<unknown> => {
    if (cmd.type === 'open') {
      if (cmd.page === 'settings') status.dialog = true
      return true
    }
    if (cmd.type === 'state')
      return {
        activeTab: { status: 'connected', text: 'confidential' },
        panels: { ai: true, body: 'confidential' }
      }
    if (cmd.type === 'tabs')
      return [
        {
          id: 't',
          sessionId: 's',
          connectionId: 'c',
          title: 'test',
          status: 'connected',
          active: true
        }
      ]
    if (cmd.type === 'terminal' && cmd.action === 'link') return { ok: true, url: status.url }
    if (cmd.type !== 'application') return false
    if (cmd.action === 'inspect')
      return {
        blocked: status.blocked,
        transfer: false,
        ...(role === 'main' && status.dialog ? { dialog: { id: 'dialog', dirty: false } } : {}),
        ...(role === 'manager'
          ? { field: { id: 'search', kind: 'sessionSearch', value: 'confidential' } }
          : {})
      }
    if (cmd.action === 'preferences') return status
    if (cmd.action === 'preview') status.draft = cmd.draft
    if (cmd.action === 'cancel' || cmd.action === 'saved') status.draft = undefined
    return true
  })
  const allowed = new Set<string>()
  const ask = vi.fn<ActionContext['ask']>(async () => [])
  const ctx: ActionContext = {
    refs: new ConversationRefs(),
    signal: new AbortController().signal,
    mode: 'confirm',
    runId: 'run',
    operationId: 'op',
    prompt: '测试',
    ask,
    ui,
    authorize: (kind, id) => {
      allowed.add(kind + id)
    },
    isAuthorized: (kind, id) => allowed.has(kind + id),
    checkpoint: async () => {},
    progress: () => {},
    onFinish: () => {}
  }
  const call = async (name: string, args: Args = {}): Promise<ActionResult> => {
    const [group, action] = name.split('.')
    const input = { ...args, action }
    const tool = tools.lookup(group, input)
    if (!tool) throw new Error(name + ' 测试参数不合法')
    return tool.run(ctx, input)
  }
  const reference = (role: WindowRole): string => ctx.refs.bind('window', String(windows[role].id))
  return {
    windows,
    prefs,
    status,
    ui,
    ask,
    call,
    ctx,
    allowed,
    tools,
    saveSettings,
    openExternal,
    quit,
    editSession,
    reference
  }
}

let f: ReturnType<typeof setup>
beforeEach(() => {
  f = setup()
})

describe('应用动作及窗口作用域', () => {
  it('外部工具定义可以合并多种操作，实际运行对每种操作单独校验', () => {
    const tools = f.tools.tools('confirm', async () => '')
    expect(tools.map((t) => t.name)).toEqual(['app', 'settings'])
    expect(Object.keys(f.tools.groups.app.actions)).toHaveLength(8)
    expect(Object.keys(f.tools.groups.settings.actions)).toHaveLength(6)
    expect(
      f.tools.lookup('app', { action: 'window', windowRef: 'x', operation: 'paste' })
    ).toBeUndefined()
    expect(
      f.tools.lookup('app', { action: 'edit', fieldRef: 'x', operation: 'confirm' })
    ).toBeUndefined()
    expect(f.tools.lookup('app', { action: 'quit', approved: true })).toBeUndefined()
    expect(
      f.tools.lookup('app', { action: 'open_link', url: 'https://portal.example' })
    ).toBeUndefined()
  })
  it('仅向模型返回允许字段及不透明引用', async () => {
    const result = await f.call('app.state', {
      include: ['windows', 'fields', 'dialogs', 'panels', 'activeTab']
    })
    expect(result.data).toMatchObject({
      fields: [{ role: 'manager', kind: 'sessionSearch', fieldRef: expect.any(String) }],
      dialogs: [],
      activeTab: { status: 'connected' },
      panels: { ai: true, sftp: false }
    })
    expect(JSON.stringify(result.data)).not.toContain('confidential')
  })
  it('打开指定编辑器要求同一对话内有效的会话或分组引用', async () => {
    const sessionRef = f.ctx.refs.bind('session', 'dbid')
    await f.call('app.open', { page: 'editor', sessionRef })
    expect(f.editSession).toHaveBeenCalledWith({ editingId: 'dbid', groupId: undefined })
    f.ctx.refs.revoke('session', 'dbid')
    expect((await f.call('app.open', { page: 'editor', sessionRef })).status).toBe('denied')
    expect((await f.call('app.open', { page: 'manager', sessionRef })).status).toBe('failed')
    expect(f.editSession).toHaveBeenCalledTimes(1)
  })
  it('不允许跨窗口关闭、旧窗口引用或未确认就丢弃编辑', async () => {
    const windowRef = f.reference('editor')
    const old = f.windows.editor
    f.ask.mockImplementation(async () => {
      f.windows.editor = fakeWindow(5)
      return []
    })
    const args = { windowRef, operation: 'close' }
    expect((await f.call('app.window', args)).status).toBe('denied')
    expect((await f.call('app.window', args)).status).toBe('denied')
    expect(old.close).not.toHaveBeenCalled()
    expect(f.windows.editor.close).not.toHaveBeenCalled()
    expect(f.ask).toHaveBeenCalledOnce()
  })
  it('窗口移动和调整大小受工作区和最小尺寸限制', async () => {
    const windowRef = f.reference('manager')
    await f.call('app.window', { windowRef, operation: 'move', bounds: { x: -1000, y: 3000 } })
    expect(f.windows.manager.setBounds).toHaveBeenCalledWith({
      x: 0,
      y: 200,
      width: 800,
      height: 600
    })
    await f.call('app.window', {
      windowRef,
      operation: 'resize',
      bounds: { width: 150, height: 1300 }
    })
    expect(f.windows.manager.setBounds).toHaveBeenLastCalledWith({
      x: 30,
      y: 0,
      width: 450,
      height: 800
    })
    expect(
      (await f.call('app.window', { windowRef, operation: 'move', bounds: { x: 1 } })).status
    ).toBe('failed')
    expect(
      (await f.call('app.window', { windowRef, operation: 'fullscreen', enabled: true })).status
    ).toBe('failed')
  })
  it.each([
    'focus',
    'maximize',
    'minimize',
    'show',
    'hide',
    'front',
    'restore',
    'fullscreen',
    'close'
  ])('可操作主窗口 %s 但不代替用户确认退出', async (operation) => {
    const result = await f.call('app.window', {
      windowRef: f.reference('main'),
      operation,
      ...(operation === 'fullscreen' ? { enabled: true } : {})
    })
    expect(result.status).toBe('ok')
    expect(f.quit).not.toHaveBeenCalled()
  })
  it('存在受保护弹窗时不能隐藏或关闭窗口', async () => {
    f.status.blocked = true
    for (const operation of ['minimize', 'hide', 'close'])
      expect(
        (await f.call('app.window', { windowRef: f.reference('files'), operation })).status
      ).toBe('denied')
    expect(f.windows.files.hide).not.toHaveBeenCalled()
    expect(f.windows.files.close).not.toHaveBeenCalled()
  })
  it('弹窗只能由发起打开的同一任务定位和取消', async () => {
    const initial = await f.call('app.open', { page: 'settings', section: 'terminal' })
    const { dialogRef } = initial.data as Args
    expect(
      (await f.call('app.dialog', { operation: 'move', dialogRef, position: { x: 0, y: 20 } }))
        .status
    ).toBe('ok')
    f.allowed.clear()
    expect((await f.call('app.dialog', { operation: 'cancel', dialogRef })).status).toBe('denied')
    const next = await f.call('app.open', { page: 'settings' })
    expect(next.data).toBeUndefined()
  })
  it('普通字段不存在、敏感弹窗遮挡时不允许编辑', async () => {
    const fieldRef = f.ctx.refs.bind('field', '2:search')
    await f.call('app.edit', { fieldRef, operation: 'select_all' })
    expect(f.ui).toHaveBeenLastCalledWith(
      { type: 'application', action: 'edit', id: 'search', operation: 'select_all' },
      'manager',
      3000
    )
    f.status.blocked = true
    expect((await f.call('app.edit', { fieldRef, operation: 'undo' })).status).toBe('denied')
    expect((await f.call('app.edit', { fieldRef: 'x', operation: 'copy' })).status).toBe('denied')
  })
  it.each(['cut', 'copy', 'paste'])('剪贴板 %s 只在本机交互，不返回原文', async (operation) => {
    const fieldRef = f.ctx.refs.bind('field', '2:search')
    const result = await f.call('app.edit', { fieldRef, operation })
    expect(f.ask).toHaveBeenCalledOnce()
    expect(result.data).toBeUndefined()
    expect(f.ui).toHaveBeenLastCalledWith(
      { type: 'application', action: 'edit', id: 'search', operation },
      'manager',
      32000
    )
  })
  it('退出只触发原生确认，不伪造退出成功', async () => {
    const result = await f.call('app.quit')
    expect(result.data).toEqual({ requested: true })
    expect(f.quit).toHaveBeenCalledOnce()
  })
})

describe('所选链接', () => {
  function link(): string {
    const ref = f.ctx.refs.bind('terminal', 's')
    return f.ctx.refs.bind('link', JSON.stringify(['t', 's', ref, 'selection']))
  }
  it.each([
    'file:///example',
    'javascript:void(0)',
    'https://u:p@portal.example',
    'https://bad target'
  ])('拒绝非法网页 %s', async (url) => {
    f.status.url = url
    expect((await f.call('app.open_link', { linkRef: link() })).status).toBe('denied')
    expect(f.ask).not.toHaveBeenCalled()
    expect(f.openExternal).not.toHaveBeenCalled()
  })
  it('先本机展示地址并复核再交给系统，结果没有地址', async () => {
    const result = await f.call('app.open_link', { linkRef: link() })
    expect(f.ask).toHaveBeenCalledWith(expect.objectContaining({ detail: f.status.url }))
    expect(f.openExternal).toHaveBeenCalledWith(f.status.url)
    expect(JSON.stringify(result)).not.toContain(f.status.url)
  })
  it('审批期间选区改变则中止', async () => {
    f.ask.mockImplementation(async () => {
      f.status.url = 'https://other.example/'
      return []
    })
    expect((await f.call('app.open_link', { linkRef: link() })).status).toBe('denied')
    expect(f.openExternal).not.toHaveBeenCalled()
  })
})

describe('偏好草稿', () => {
  it.each([
    {},
    { fontSize: 9 },
    { scrollback: 100001 },
    { cursorBlink: 'false' },
    { connectionTimeout: 61 },
    { keepaliveInterval: 9 },
    { theme: 'invalid' },
    { apiKey: 'invalid' },
    { mode: 'auto' },
    { windowWidth: 1000 }
  ])('不允许修改越界值或额外字段 %j', (patch) => {
    for (const action of ['preview', 'save'])
      expect(f.tools.lookup('settings', { action, patch })).toBeUndefined()
  })
  it('预览和取消均不持久化，失效引用不能重复使用', async () => {
    const initial = await f.call('settings.preview', { patch: { theme: 'light', fontSize: 18 } })
    const { draftRef } = initial.data as Args
    expect((await f.call('settings.cancel', { draftRef })).status).toBe('ok')
    expect((await f.call('settings.save', { draftRef })).status).toBe('denied')
    expect(f.saveSettings).not.toHaveBeenCalled()
  })
  it('保存草稿需要批准且只提交变更字段', async () => {
    const patch = { fontSize: 16, cursorBlink: false }
    const initial = await f.call('settings.preview', { patch })
    const { draftRef } = initial.data as Args
    expect((await f.call('settings.save', { patch, draftRef })).status).toBe('failed')
    expect((await f.call('settings.save', { draftRef })).status).toBe('ok')
    expect(f.ask).toHaveBeenCalledTimes(1)
    expect(f.saveSettings).toHaveBeenCalledWith(patch)
  })
  it('等待批准时用户修改了相关字段，拒绝过期写入', async () => {
    f.ask.mockImplementation(async () => {
      f.prefs.fontSize = 19
      return []
    })
    expect((await f.call('settings.save', { patch: { fontSize: 18 } })).status).toBe('denied')
    expect(f.saveSettings).not.toHaveBeenCalled()
  })
  it('已有普通设置编辑时不覆盖手工草稿', async () => {
    f.status.busy = true
    expect((await f.call('settings.save', { patch: { fontSize: 17 } })).status).toBe('denied')
    expect(f.saveSettings).not.toHaveBeenCalled()
  })
  it('从实际显示的主题循环并保存', async () => {
    expect((await f.call('settings.cycle_theme')).status).toBe('ok')
    expect(f.saveSettings).toHaveBeenCalledWith({ theme: 'light' })
  })
})
