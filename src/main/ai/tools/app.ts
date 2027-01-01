import {
  AI_PAGES,
  AI_SECTIONS,
  type AiConfig,
  type AiPage,
  type AiSection
} from '../../../shared/ai'
import type { AppSettings, KeyInfo, ThemeMode } from '../../../shared/store'
import { redactSecrets } from '../privacy'
import { choice, flag, integer, ok, type Args, type ToolGroup } from './registry'

const THEMES: ThemeMode[] = ['light', 'dark', 'cyberpunk', 'sakura']

interface AppToolAccess {
  platform: NodeJS.Platform
  version: string
  config: () => AiConfig
  settings: () => AppSettings
  saveSettings: (patch: Partial<AppSettings>) => void
  keys: () => Pick<KeyInfo, 'id' | 'name' | 'type' | 'createdAt'>[]
  openManager: () => void
  openFiles: () => void
}

export function appTool(access: AppToolAccess): ToolGroup {
  return {
    description:
      '查看或调整 MeSSH 应用信息、主题与终端偏好、本机 SSH 密钥列表，或打开指定应用窗口。',
    actions: {
      info: {
        title: '查看应用信息',
        access: 'read',
        run: () => {
          const cfg = access.config()
          return ok('已读取应用信息', {
            version: access.version,
            platform: access.platform,
            aiMode: cfg.mode,
            confirmCommands: cfg.confirmCommands,
            readOnlyCommands: cfg.readOnlyCommands,
            streamRetries: cfg.streamRetries,
            maxContextTokens: cfg.maxContextTokens,
            maxToolCalls: cfg.maxToolCalls
          })
        }
      },

      get_settings: {
        title: '查看应用设置',
        access: 'read',
        run: () => {
          const s = access.settings()
          return ok('已读取应用设置', {
            theme: s.theme,
            fontSize: s.fontSize,
            scrollback: s.scrollback,
            cursorBlink: s.cursorBlink,
            rememberWindowSize: s.rememberWindowSize,
            connectionTimeout: s.connectionTimeout,
            keepaliveInterval: s.keepaliveInterval
          })
        }
      },

      update_settings: {
        title: '修改应用设置',
        access: 'write',
        fields: {
          theme: choice(...THEMES),
          fontSize: integer(10, 28),
          scrollback: integer(500, 50000),
          cursorBlink: flag,
          rememberWindowSize: flag,
          connectionTimeout: integer(5, 120),
          keepaliveInterval: integer(0, 300)
        },
        run: (_ctx, args) => {
          const patch: Partial<AppSettings> = {}
          if (typeof args.theme === 'string') patch.theme = args.theme as ThemeMode
          if (typeof args.fontSize === 'number') patch.fontSize = args.fontSize
          if (typeof args.scrollback === 'number') patch.scrollback = args.scrollback
          if (typeof args.cursorBlink === 'boolean') patch.cursorBlink = args.cursorBlink
          if (typeof args.rememberWindowSize === 'boolean') {
            patch.rememberWindowSize = args.rememberWindowSize
          }
          if (typeof args.connectionTimeout === 'number') {
            patch.connectionTimeout = args.connectionTimeout
          }
          if (typeof args.keepaliveInterval === 'number') {
            patch.keepaliveInterval = args.keepaliveInterval
          }
          access.saveSettings(patch)
          return ok('已更新应用设置', patch as Args)
        }
      },

      list_keys: {
        title: '查询本机托管密钥的 ID 和名称等元数据',
        access: 'read',
        run: () => {
          const keys = access.keys()
          return ok(`找到 ${keys.length} 个密钥`, {
            keys: keys.map((k) => ({
              id: k.id,
              name: redactSecrets(k.name),
              type: k.type,
              createdAt: k.createdAt
            }))
          })
        }
      },

      open_page: {
        title: '打开应用页面',
        access: 'write',
        fields: {
          page: choice(...AI_PAGES),
          section: choice(...AI_SECTIONS)
        },
        required: ['page'],
        run: async (ctx, args) => {
          const page = args.page as AiPage
          if (page === 'manager') {
            access.openManager()
            return ok('已打开会话管理窗口')
          }
          if (page === 'files') {
            access.openFiles()
            return ok('已打开文件管理窗口')
          }
          await ctx.ui({
            type: 'open',
            page,
            ...(args.section ? { section: args.section as AiSection } : {})
          })
          return ok(`已打开页面 ${page}`)
        }
      }
    }
  }
}
