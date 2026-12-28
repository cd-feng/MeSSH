import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AiTab } from '../../../shared/ai'
import {
  ToolRegistry,
  type ActionContext,
  type ActionResult,
  type AiAttachmentRecord
} from './registry'
import { sftpTool, type SftpToolAccess } from './sftp'

interface SftpTestFixture {
  registry: ToolRegistry
  service: SftpToolAccess['service']
  openFiles: ReturnType<typeof vi.fn>
  ask: ReturnType<typeof vi.fn>
  ui: ReturnType<typeof vi.fn>
  attachments: Map<string, AiAttachmentRecord>
  call: (args: Record<string, unknown>) => ActionResult | Promise<ActionResult>
}

function setup(): SftpTestFixture {
  const attachments = new Map<string, AiAttachmentRecord>()
  const tabs: AiTab[] = [
    {
      id: 'tab-1',
      connectionId: 'c1',
      sessionId: 'sess-1',
      title: '测试机',
      status: 'connected',
      active: true
    }
  ]
  const service = {
    describeSession: vi.fn(),
    sftpHome: vi.fn(async () => '/home/ops'),
    sftpList: vi.fn(async () => ({
      success: true,
      data: [
        {
          name: 'app',
          path: '/home/ops/app',
          isDirectory: true,
          size: 0,
          modifyTime: 1,
          permissions: 0o755
        },
        {
          name: 'readme.md',
          path: '/home/ops/readme.md',
          isDirectory: false,
          size: 120,
          modifyTime: 2,
          permissions: 0o644
        }
      ]
    })),
    sftpMkdir: vi.fn(async () => ({ success: true })),
    sftpDelete: vi.fn(async () => ({ success: true })),
    sftpUpload: vi.fn(async () => ({ success: true }))
  }
  const openFiles = vi.fn()
  const registry = new ToolRegistry({ sftp: sftpTool({ service, openFiles }) })
  const ask = vi.fn(async () => [])
  const ui = vi.fn(async (cmd: Record<string, unknown>) => {
    if (cmd.type === 'tabs') return tabs
    if (cmd.type === 'sftp' && cmd.action === 'dock') {
      return {
        sessionId: 'sess-1',
        viewId: 'v1',
        path: '/home/ops',
        revision: 1,
        busy: false
      }
    }
    if (cmd.type === 'sftp' && cmd.action === 'navigate') {
      return {
        sessionId: 'sess-1',
        viewId: 'v1',
        path: cmd.path,
        revision: 2,
        busy: false
      }
    }
    return true
  })
  const ctx: ActionContext = {
    mode: 'full',
    confirmCommands: ['rm', 'mkdir'],
    signal: new AbortController().signal,
    runId: 'r1',
    operationId: 'o1',
    prompt: 'test',
    checkpoint: async () => {},
    ask,
    progress: vi.fn(),
    trackTerminal: vi.fn(),
    setInterrupt: vi.fn(),
    resolveAttachment: (id) => attachments.get(id),
    ui
  }
  const call = (args: Record<string, unknown>): ActionResult | Promise<ActionResult> =>
    registry.lookup('sftp', args)!.run(ctx, args)
  return { registry, service, openFiles, ask, ui, attachments, call }
}

describe('sftp 工具', () => {
  it('只读模式仅允许 list，禁止新建、删除和面板导航', () => {
    const { registry } = setup()
    const ro = registry.tools('readonly', async () => '')
    expect((ro[0].parameters.properties as Record<string, { enum: string[] }>).action.enum).toEqual(
      ['list']
    )
  })

  it('支持列目录、受限 mkdir 确认、删除确认与定位 SFTP 面板', async () => {
    const { call, ask, service, ui } = setup()
    const listed = await call({ action: 'list' })
    expect(listed).toMatchObject({ status: 'ok', data: { path: '/home/ops', total: 2 } })

    const mk = await call({ action: 'mkdir', path: 'logs' })
    expect(mk).toMatchObject({ status: 'ok', data: { path: '/home/ops/logs' } })
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining('受限命令确认') }),
      {
        forceConfirm: true
      }
    )
    expect(service.sftpMkdir).toHaveBeenCalledWith('sess-1', '/home/ops/logs')

    expect((await call({ action: 'delete', path: '/' })).status).toBe('failed')
    const del = await call({ action: 'delete', path: '/home/ops/old.log' })
    expect(del.status).toBe('ok')
    expect(service.sftpDelete).toHaveBeenCalledWith('sess-1', '/home/ops/old.log', false)

    const nav = await call({ action: 'navigate', path: '/var/log' })
    expect(nav.status).toBe('ok')
    expect(ui).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sftp', action: 'navigate', path: '/var/log' })
    )
  })

  it('仅允许上传用户已拖拽附加的本机文件，并自动拼接远端目录与跨平台文件名', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'messh-sftp-upload-'))
    const localFile = join(dir, 'deploy.tar.gz')
    writeFileSync(localFile, 'archive-content')
    try {
      const { call, service, attachments } = setup()
      // 未附加的文件 ID 直接拒绝
      expect((await call({ action: 'upload', attachmentId: 'att_missing' })).errorCode).toBe(
        'ATTACHMENT_NOT_FOUND'
      )

      attachments.set('att_1', {
        id: 'att_1',
        name: 'C:\\temp\\deploy.tar.gz',
        path: localFile,
        size: 15
      })
      const res = await call({ action: 'upload', attachmentId: 'att_1', remotePath: '/opt/app/' })
      expect(res).toMatchObject({
        status: 'ok',
        data: { fileName: 'deploy.tar.gz', remotePath: '/opt/app/deploy.tar.gz', size: 15 }
      })
      expect(service.sftpUpload).toHaveBeenCalledWith(
        'sess-1',
        localFile,
        '/opt/app/deploy.tar.gz',
        'deploy.tar.gz',
        expect.any(Function)
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
