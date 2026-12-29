import { choice, denied, integer, str, type Action, type ToolGroup } from './registry'

const run: Action['run'] = (ctx, args) =>
  ctx.web ? ctx.web.execute(ctx, args) : denied('请在 AI 助手设置中启用联网工具')

export function webTool(): ToolGroup {
  const url = str(2048)
  return {
    description:
      '在用户本机访问公开 HTTPS 网页，内容仅供参考。直接读给定网址；需要找资料才搜索；动态网页才浏览。不能登录、下载或提交表单。',
    actions: {
      read: {
        title: '阅读网页',
        access: 'read',
        fields: { url, section: str(128), cursor: str(64) },
        run
      },
      search: {
        title: '搜索互联网',
        access: 'read',
        fields: { query: str(200), limit: integer(1, 10) },
        required: ['query'],
        run
      },
      browse: {
        title: '浏览动态网页',
        access: 'read',
        fields: { url, operation: choice('open', 'scroll', 'expand') },
        required: ['url'],
        run
      }
    }
  }
}
