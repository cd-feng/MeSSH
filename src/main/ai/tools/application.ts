import {
  AI_PAGES,
  AI_SECTIONS,
  type AiConfigView,
  type AiPage,
  type AiSection,
  type AiTestResult
} from '../../../shared/ai'
import type { AppSettings } from '../../../shared/store'
import { choice, fail, list, ok, str, type Args, type ToolGroups } from './registry'

export interface ApplicationAccess {
  platform: string
  version: string
  settings: () => AppSettings
  config: () => AiConfigView
  test: (signal: AbortSignal) => Promise<AiTestResult>
  describe: (tool?: string, action?: string) => Args
}

export function applicationTools(app: ApplicationAccess): ToolGroups {
  return {
    app: {
      description: 'MeSSH 版本、界面和功能导航。help 查询可用动作和参数。',
      actions: {
        state: {
          title: '查看应用状态',
          access: 'query',
          fields: {
            include: list(
              choice('version', 'platform', 'windows', 'activeTab', 'panels', 'dialogs')
            )
          },
          async run(ctx, args) {
            const fields = (args.include ?? ['version', 'platform']) as string[]
            const values: Args = { version: app.version, platform: app.platform }
            if (fields.some((key) => !(key in values))) {
              const state = (await ctx.ui({ type: 'state' })) as Args
              for (const key of ['windows', 'activeTab', 'panels', 'dialogs'])
                values[key] = state?.[key]
            }
            return ok('已读取应用状态', Object.fromEntries(fields.map((k) => [k, values[k]])))
          }
        },
        open: {
          title: '打开功能窗口',
          access: 'ui',
          fields: { page: choice(...AI_PAGES), section: choice(...AI_SECTIONS) },
          required: ['page'],
          async run(ctx, args) {
            if (args.section && args.page !== 'settings')
              return fail('仅设置页支持指定分类', 'INVALID_ARGUMENT')
            const shown = await ctx.ui({
              type: 'open',
              page: args.page as AiPage,
              section: args.section as AiSection | undefined
            })
            return shown === true ? ok('已打开所选功能') : fail('未能打开对应界面')
          }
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
      description: '查询 MeSSH 公开偏好和测试当前模型。配置中没有凭据。',
      actions: {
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
              ai: { enabled: ai.enabled, model: ai.model, reasoning: ai.reasoning, mode: ai.mode },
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
