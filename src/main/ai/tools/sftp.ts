import { realpathSync } from 'node:fs'
import { posix } from 'node:path'
import type { AiTab } from '../../../shared/ai'
import type { AiSftpView } from '../../../shared/ai-sftp'
import type { SSHService } from '../../services/ssh.service'
import { canTransferAttachment } from '../../services/sftp-transfer'
import { cleanText, isCredentialPath, redactSecrets } from '../privacy'
import { listUiTabs, lockWebTarget } from './terminal'
import {
  fail,
  flag,
  integer,
  ok,
  str,
  type ActionContext,
  type ActionResult,
  type ToolGroup
} from './registry'

interface SftpToolAccess {
  service: Pick<
    SSHService,
    'describeSession' | 'sftpHome' | 'sftpList' | 'sftpMkdir' | 'sftpDelete' | 'sftpUpload'
  >
  openFiles: () => void
}

async function resolveConnectedTab(
  ctx: ActionContext,
  service: SftpToolAccess['service'],
  tabIdArg?: unknown
): Promise<{ tab: AiTab } | { error: ActionResult }> {
  const tabs = await listUiTabs(ctx)
  const wanted = typeof tabIdArg === 'string' ? tabIdArg : ctx.tabId
  const tab = wanted
    ? tabs.find((t) => t.id === wanted)
    : (tabs.find((t) => t.active && t.status === 'connected') ??
      tabs.find((t) => t.status === 'connected'))
  if (!tab)
    return {
      error: fail('当前没有可用的已连接终端会话，请先连接服务器。', 'NO_CONNECTED_TERMINAL')
    }
  if (tab.id === ctx.tabId && ctx.tabSessionId && tab.sessionId !== ctx.tabSessionId) {
    return { error: fail('目标终端已重连，请重新选择目标。', 'BINDING_EXPIRED') }
  }
  if (tab.status !== 'connected') {
    return { error: fail(`终端「${cleanText(tab.title)}」尚未连接。`, 'TERMINAL_NOT_READY') }
  }
  const blocked = lockWebTarget(ctx, tab, service)
  if (blocked) return { error: blocked }
  return { tab }
}

function normalizeRemotePath(input: unknown, fallback: string): string | undefined {
  if (input === undefined) return fallback
  if (typeof input !== 'string') return undefined
  const trimmed = input.trim()
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return undefined
  if (trimmed === '~' || trimmed === '.') return fallback
  if (trimmed.startsWith('~/')) return posix.join(fallback, trimmed.slice(2))
  return trimmed.startsWith('/') ? posix.normalize(trimmed) : posix.join(fallback, trimmed)
}

export function sftpTool(access: SftpToolAccess): ToolGroup {
  const { service } = access

  return {
    description:
      '通过 SFTP 操作已连接服务器文件（省略 tabId 默认活动终端；省略 path 默认主目录）。upload 需传本地附件 attachmentId 与 remotePath（目录或完整路径）。',
    actions: {
      list: {
        title: '查看远端目录',
        access: 'read',
        fields: {
          tabId: str(128),
          path: str(2048),
          limit: integer(1, 200)
        },
        run: async (ctx, args) => {
          const resolved = await resolveConnectedTab(ctx, service, args.tabId)
          if ('error' in resolved) return resolved.error
          const { tab } = resolved
          const home = await service.sftpHome(tab.sessionId)
          const remotePath = normalizeRemotePath(args.path, home)
          if (!remotePath) return fail('远端路径格式无效。', 'INVALID_ARGUMENT')
          const listed = await service.sftpList(tab.sessionId, remotePath)
          if (!listed.success) {
            return fail(listed.error ?? '读取远端目录失败。', 'SFTP_ERROR')
          }
          const items = listed.data ?? []
          const limit = typeof args.limit === 'number' ? args.limit : 100
          return ok(`已读取目录 ${remotePath}（共 ${items.length} 项）`, {
            tabId: tab.id,
            path: remotePath,
            total: items.length,
            entries: items.slice(0, limit).map((item) => ({
              name: redactSecrets(item.name),
              type: item.isDirectory ? 'directory' : 'file',
              size: item.size,
              modifyTime: item.modifyTime
            }))
          })
        }
      },

      mkdir: {
        title: '新建远端目录',
        access: 'write',
        fields: {
          tabId: str(128),
          path: str(2048)
        },
        required: ['path'],
        run: async (ctx, args) => {
          const resolved = await resolveConnectedTab(ctx, service, args.tabId)
          if ('error' in resolved) return resolved.error
          const { tab } = resolved
          const home = await service.sftpHome(tab.sessionId)
          const remotePath = normalizeRemotePath(args.path, home)
          if (!remotePath || remotePath === '/') return fail('目录路径无效。', 'INVALID_ARGUMENT')
          if (ctx.confirmCommands.includes('mkdir')) {
            await ctx.ask(
              {
                kind: 'approve',
                title: '受限命令确认 · 新建远端目录',
                description: `${cleanText(tab.title)}\n命中受限命令（mkdir），请确认创建目录。`,
                detail: remotePath,
                confirmText: '创建目录'
              },
              { forceConfirm: true }
            )
          }
          await ctx.checkpoint()
          const res = await service.sftpMkdir(tab.sessionId, remotePath)
          if (!res.success) return fail(res.error ?? '创建目录失败。', 'SFTP_ERROR')
          return ok(`已创建远端目录 ${remotePath}`, { tabId: tab.id, path: remotePath })
        }
      },

      delete: {
        title: '删除远端文件或目录',
        access: 'write',
        fields: {
          tabId: str(128),
          path: str(2048),
          isDirectory: flag
        },
        required: ['path'],
        run: async (ctx, args) => {
          const resolved = await resolveConnectedTab(ctx, service, args.tabId)
          if ('error' in resolved) return resolved.error
          const { tab } = resolved
          const home = await service.sftpHome(tab.sessionId)
          const remotePath = normalizeRemotePath(args.path, home)
          if (!remotePath || remotePath === '/')
            return fail('不能删除根目录或无效路径。', 'INVALID_ARGUMENT')
          const isDir = args.isDirectory === true
          await ctx.ask(
            {
              kind: 'approve',
              title: '确认删除远端项',
              description: `${cleanText(tab.title)}\n即将永久删除远端${isDir ? '目录' : '文件'}，此操作不可撤销。`,
              detail: remotePath,
              confirmText: '确认删除'
            },
            { forceConfirm: true }
          )
          await ctx.checkpoint()
          const res = await service.sftpDelete(tab.sessionId, remotePath, isDir)
          if (!res.success) return fail(res.error ?? '删除失败。', 'SFTP_ERROR')
          return ok(`已删除 ${remotePath}`, { tabId: tab.id, path: remotePath })
        }
      },

      upload: {
        title: '上传附加文件到服务器',
        access: 'write',
        fields: {
          tabId: str(128),
          attachmentId: str(64),
          remotePath: {
            ...str(2048),
            description:
              '远端目标目录或完整文件路径（字段名是 remotePath，不要传 path；省略默认主目录）。'
          }
        },
        required: ['attachmentId'],
        run: async (ctx, args) => {
          const attachment = ctx.resolveAttachment?.(String(args.attachmentId))
          if (!attachment) {
            return fail(
              '未找到对应的附加文件，请让用户重新拖拽文件到输入框。',
              'ATTACHMENT_NOT_FOUND'
            )
          }
          const resolved = await resolveConnectedTab(ctx, service, args.tabId)
          if ('error' in resolved) return resolved.error
          const { tab } = resolved
          const home = await service.sftpHome(tab.sessionId)
          // 跨平台提取安全文件名，避免 Windows/POSIX 路径分隔符混入远端路径。
          const baseName = attachment.name.replace(/^.*[/\\]/, '') || 'file'
          const rawTarget = typeof args.remotePath === 'string' ? args.remotePath.trim() : ''
          let targetPath: string
          if (!rawTarget || rawTarget === '.' || rawTarget === '~') {
            targetPath = posix.join(home, baseName)
          } else {
            const normalized = normalizeRemotePath(rawTarget, home)
            if (!normalized) return fail('远端目标路径格式无效。', 'INVALID_ARGUMENT')
            if (rawTarget.endsWith('/')) {
              targetPath = posix.join(normalized, baseName)
            } else {
              // 若目标已存在且为目录，自动拼接文件名上传到该目录内
              const probe = await service.sftpList(tab.sessionId, normalized)
              targetPath = probe.success ? posix.join(normalized, baseName) : normalized
            }
          }
          await ctx.checkpoint()
          try {
            if (
              realpathSync(attachment.path) !== attachment.path ||
              isCredentialPath(attachment.path) ||
              !(await canTransferAttachment(attachment.path, attachment.size))
            ) {
              return fail('附件已变化或包含私钥，已阻止上传。', 'INVALID_ATTACHMENT')
            }
          } catch {
            return fail('本机附加文件已不存在或无法读取。', 'ATTACHMENT_UNREADABLE')
          }
          ctx.signal.throwIfAborted()
          ctx.progress(`正在上传 ${baseName} → ${targetPath}`, cleanText(tab.title))
          const uploaded = await service.sftpUpload(
            tab.sessionId,
            attachment.path,
            targetPath,
            baseName,
            (transferred, total) => {
              const pct = total > 0 ? Math.round((transferred / total) * 100) : 0
              ctx.progress(`正在上传 ${baseName}（${pct}%）`, cleanText(tab.title))
            }
          )
          if (!uploaded.success) {
            return fail(uploaded.error ?? '文件上传失败。', 'SFTP_UPLOAD_FAILED')
          }
          return ok(`已上传 ${baseName} 到 ${targetPath}`, {
            tabId: tab.id,
            fileName: baseName,
            remotePath: targetPath,
            size: attachment.size
          })
        }
      },

      navigate: {
        title: '定位 SFTP 文件面板路径',
        access: 'write',
        fields: {
          tabId: str(128),
          path: str(2048)
        },
        required: ['path'],
        run: async (ctx, args) => {
          const resolved = await resolveConnectedTab(ctx, service, args.tabId)
          if ('error' in resolved) return resolved.error
          const { tab } = resolved
          const home = await service.sftpHome(tab.sessionId)
          const remotePath = normalizeRemotePath(args.path, home)
          if (!remotePath) return fail('远端路径格式无效。', 'INVALID_ARGUMENT')
          await ctx.ui({ type: 'activate', tabId: tab.id })
          const view = (await ctx.ui({
            type: 'sftp',
            action: 'dock',
            sessionId: tab.sessionId
          })) as AiSftpView | null | false
          if (!view || typeof view !== 'object' || !('viewId' in view)) {
            return fail('无法打开该终端的 SFTP 文件面板。', 'SFTP_PANEL_UNAVAILABLE')
          }
          const navigated = await ctx.ui({
            type: 'sftp',
            action: 'navigate',
            view,
            path: remotePath
          })
          if (!navigated) {
            return fail(`SFTP 面板无法定位到 ${remotePath}。`, 'SFTP_NAVIGATE_FAILED')
          }
          return ok(`已在 SFTP 面板定位到 ${remotePath}`, { tabId: tab.id, path: remotePath })
        }
      },

      open_window: {
        title: '打开独立文件管理窗口',
        access: 'write',
        run: () => {
          access.openFiles()
          return ok('已打开独立文件管理窗口')
        }
      }
    }
  }
}
