import type { BrowserWindow } from 'electron'
import { AI_PAGES, AI_SECTIONS, type AiConfigView, type AiTestResult } from '../../../shared/ai'
import type { AppSettings, SessionEditorTarget, WindowRole } from '../../../shared/store'
import { choice, fail, list, ok, str, type Args, type ToolGroups } from './registry'
import { appState, openPage, windowActions } from './application-windows'
import { preferenceActions } from './application-settings'

export interface ApplicationAccess {
  platform: string
  version: string
  settings: () => AppSettings
  config: () => AiConfigView
  test: (signal: AbortSignal) => Promise<AiTestResult>
  describe: (tool?: string, action?: string) => Args
  window?: (role: WindowRole) => BrowserWindow | null | undefined
  saveSettings?: (patch: Partial<AppSettings>) => void
  editSession?: (target: SessionEditorTarget) => boolean
  quit?: () => void
  openExternal?: (url: string) => Promise<void>
}

export function applicationTools(app: ApplicationAccess): ToolGroups {
  return {
    app: {
      description:
        '用 state 的 include=[windows,dialogs,fields] 查询窗口、弹窗、可编辑字段引用。help 查询可用动作和参数。',
      actions: {
        ...windowActions(app),
        state: {
          title: '查看应用状态',
          access: 'query',
          fields: {
            include: list(
              choice('version', 'platform', 'windows', 'activeTab', 'panels', 'dialogs', 'fields')
            )
          },
          async run(ctx, args) {
            const fields = (args.include ?? ['version', 'platform']) as string[]
            return ok('已读取应用状态', await appState(app, ctx, fields))
          }
        },
        open: {
          title: '打开功能窗口',
          access: 'ui',
          fields: {
            page: choice(...AI_PAGES),
            section: choice(...AI_SECTIONS),
            sessionRef: str(64),
            groupRef: str(64)
          },
          required: ['page'],
          run: (ctx, args) => openPage(app, ctx, args)
        },
        help: {
          title: '查看可用操作',
          access: 'query',
          fields: { tool: str(64), verb: str(64) },
          run: (_ctx, args) =>
            ok(
              '已列出工具用法',
              app.describe(args.tool as string | undefined, args.verb as string | undefined)
            )
        }
      }
    },
    settings: {
      description:
        '查询或调整普通偏好，预览后用 draftRef 保存或还原。模型、权限与密钥配置只能请用户在本机设置中修改。',
      actions: {
        ...preferenceActions(app),
        read: {
          title: '查看应用偏好',
          access: 'query',
          fields: { section: choice(...AI_SECTIONS), fields: list(str(40), 16) },
          run(_ctx, args) {
            const settings = app.settings()
            const ai = app.config()
            const sections: Record<string, Args> = {
              appearance: {
                theme: settings.theme ?? 'system',
                rememberWindowSize: settings.rememberWindowSize
              },
              terminal: {
                fontSize: settings.fontSize,
                scrollback: settings.scrollback,
                cursorBlink: settings.cursorBlink
              },
              connection: {
                connectionTimeout: settings.connectionTimeout,
                keepaliveInterval: settings.keepaliveInterval
              },
              ai: {
                enabled: ai.enabled,
                protocol: ai.protocol,
                model: ai.model,
                reasoning: ai.reasoning,
                mode: ai.mode
              },
              about: { version: app.version }
            }
            const values = args.section
              ? sections[String(args.section)]
              : Object.assign({}, ...Object.values(sections))
            const fields = args.fields as string[] | undefined
            if (fields?.some((key) => !Object.hasOwn(values, key)))
              return fail('指定的设置字段不可读取', 'INVALID_ARGUMENT')
            return ok(
              '已读取偏好设置',
              fields ? Object.fromEntries(fields.map((k) => [k, values[k]])) : values
            )
          }
        },
        test_ai: {
          title: '测试当前模型',
          access: 'local',
          async run(ctx) {
            await ctx.ask({
              kind: 'approve',
              title: '测试模型连接',
              description: '将向当前配置的模型发送合成测试内容，最多三次请求，可能产生费用。',
              confirmText: '开始测试'
            })
            await ctx.checkpoint()
            const result = await app.test(ctx.signal)
            return ok(result.warning ?? '对话和工具调用测试通过', result)
          }
        }
      }
    }
  }
}
