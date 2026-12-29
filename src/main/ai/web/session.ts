import { randomUUID } from 'node:crypto'
import { cleanText } from '../privacy'
import { fail, ok, type ActionContext, type ActionResult, type Args } from '../tools/registry'
import type { WebBrowser } from './browser'
import { displayUrl, maskPrivateLinks, promptLinks, safeText, searchUrl } from './links'
import { fetchPublic, hasUrlCredentials, publicUrl } from './network'
import { parseWeb } from './parser'
import { WebError, type SearchEngine, type WebLink, type WebPage, type WebResponse } from './types'

const PAGE_BYTES = 24 * 1024
const TASK_BYTES = 96 * 1024
const MAX_PAGES = 5
const MAX_CALLS = 12
const MAX_DEPTH = 3

interface Page extends WebPage {
  url: string
  headings: string[]
}

interface Fragment {
  page: Page
  offset: number
  end: number
}

// 按实际 JSON 字节计费；游标使用同一份已脱敏正文的 UTF-16 偏移，不拆开多字节字符。
function fragmentText({ page, offset, end }: Fragment, bytes: number): string {
  let next = offset
  for (const char of page.content.slice(offset, end)) {
    bytes -= /["\\\n\t]/.test(char) ? 2 : Buffer.byteLength(char)
    if (bytes < 0) break
    next += char.length
  }
  if (next < end) {
    const line = page.content.lastIndexOf('\n', next - 1) + 1
    if (line > offset + (next - offset) * 0.8) next = line
  }
  return page.content.slice(offset, next)
}

function label(value: string): string {
  return safeText(value).replace(/\s+/g, ' ').trim().slice(0, 160)
}

function sectionRange(page: Page, section?: string): Fragment {
  const full = { page, offset: 0, end: page.content.length }
  if (!section) return full
  const wanted = section.trim().toLowerCase()
  if (!wanted) throw new WebError('INVALID_ARGUMENT', '请指定有效章节名称')
  let level = 0
  for (const match of page.content.matchAll(/^ {0,3}(#{1,6})[ \t]+(.+)$/gm)) {
    if (level && match[1].length <= level) return { ...full, end: match.index }
    if (!level && match[2].toLowerCase().includes(wanted)) {
      full.offset = match.index
      level = match[1].length
    }
  }
  if (!level) throw new WebError('SECTION_NOT_FOUND', '未找到此章节，请先阅读正文查看目录')
  return full
}

/** 联网由设置统一授权，临时链接、游标、页面及缓存只在当次任务中有效。 */
export class WebSession {
  readonly prompt: string
  private readonly depths = new Map<string, number>()
  private readonly originals = new Map<string, string>()
  private readonly references = new Map<string, string>()
  private readonly pages = new Map<string, Page>()
  private readonly searches = new Map<string, WebLink[]>()
  private readonly cursors = new Map<string, Fragment>()
  private browser?: WebBrowser
  private calls = 0
  private visits = 0
  private remaining = TASK_BYTES

  constructor(
    private readonly engine: SearchEngine,
    prompt: string,
    private readonly request = fetchPublic
  ) {
    this.prompt = maskPrivateLinks(prompt, (url) => this.reference(url))
    for (const raw of promptLinks(prompt)) {
      const url = URL.parse(raw)
      if (!url) continue
      url.hash = ''
      this.depths.set(url.href, 0)
    }
  }

  /** 将带签名的链接交给模型时只传临时引用。同一路径的不同签名也不能互相覆盖。 */
  private reference(url: URL): string {
    const existing = this.references.get(url.href)
    if (existing) return existing
    const ref = `${displayUrl(url)}#messh-link-${randomUUID()}`
    this.originals.set(ref, url.href)
    this.references.set(url.href, ref)
    return ref
  }

  close(): void {
    this.remaining = 0
    this.browser?.close()
    this.browser = undefined
    this.depths.clear()
    this.originals.clear()
    this.references.clear()
    this.pages.clear()
    this.searches.clear()
    this.cursors.clear()
  }

  private visit(): void {
    if (++this.visits > MAX_PAGES) throw new WebError('WEB_LIMIT', '已达到本次任务的网页访问上限')
  }

  private links(items: WebLink[], from: URL | undefined, depth: number): WebLink[] {
    const links: WebLink[] = []
    for (const item of items) {
      let url: URL
      try {
        url = publicUrl(item.url, from?.href)
      } catch (error) {
        if (error instanceof WebError) continue
        throw error
      }
      if (url.href === from?.href) continue
      const href = hasUrlCredentials(url) ? this.reference(url) : url.href
      if (href.length > 2048 || links.some((link) => link.url === href)) continue
      this.depths.set(url.href, Math.min(this.depths.get(url.href) ?? depth, depth))
      links.push({
        url: href,
        title: label(item.title),
        ...(item.snippet && { snippet: label(item.snippet) })
      })
      if (links.length >= 30) break
    }
    return links
  }

  private async search(ctx: ActionContext, args: Args): Promise<ActionResult> {
    const query = String(args.query).trim()
    if (!query || cleanText(query) !== query || /[\r\n]/.test(query) || safeText(query) !== query) {
      throw new WebError('INVALID_QUERY', '搜索词无效或包含敏感信息，请改用公开关键词')
    }
    const name = this.engine === 'duckduckgo' ? 'DuckDuckGo' : 'Bing'
    let matches = this.searches.get(query)
    if (!matches) {
      this.visit()
      await ctx.checkpoint()
      ctx.progress(`正在访问 ${name} 搜索页`)
      const response = await this.request(searchUrl(this.engine, query), { signal: ctx.signal })
      await ctx.checkpoint()
      matches = this.links(await parseWeb(response, ctx.signal, this.engine), undefined, 0)
      this.searches.set(query, matches)
    }
    const results = matches.slice(0, Number(args.limit ?? 5))
    return ok(`${name} · 找到 ${results.length} 条结果`, { results })
  }

  private async load(ctx: ActionContext, url: URL, args: Args): Promise<Page> {
    const cache = this.pages.get(url.href)
    if (args.action === 'read' && cache) return cache
    const operation = args.operation ?? 'open'
    if (operation === 'open') this.visit()
    const depth = this.depths.get(url.href) ?? 0
    if (depth > MAX_DEPTH) throw new WebError('WEB_LIMIT', '已达到关联网页阅读深度上限')
    await ctx.checkpoint()
    let response: WebResponse
    if (args.action === 'browse') {
      ctx.progress(`正在浏览 ${url.hostname}`)
      if (!this.browser) {
        const { WebBrowser } = await import('./browser')
        ctx.signal.throwIfAborted()
        this.browser = new WebBrowser(this.request)
      }
      response = await this.browser.browse(
        url,
        operation as 'open' | 'scroll' | 'expand',
        ctx.signal
      )
    } else {
      ctx.progress(`正在读取 ${url.hostname}`)
      response = await this.request(url, {
        signal: ctx.signal,
        onRedirect: async (_, to) => {
          await ctx.checkpoint()
          ctx.progress(`正在读取 ${to.hostname}`)
        }
      })
    }
    await ctx.checkpoint()
    const parsed = await parseWeb(response, ctx.signal)
    await ctx.checkpoint()
    const headings: string[] = []
    for (const match of parsed.content.matchAll(/^ {0,3}#{1,6}[ \t]+(.+)$/gm)) {
      headings.push(match[1].slice(0, 128))
      if (headings.length === 30) break
    }
    const page = {
      url: hasUrlCredentials(response.url) ? this.reference(response.url) : response.url.href,
      title: label(parsed.title),
      content: parsed.content,
      headings,
      links: this.links(parsed.links, response.url, depth + 1)
    }
    this.pages.set(url.href, page)
    this.pages.set(response.url.href, page)
    this.depths.set(response.url.href, depth)
    return page
  }

  private async read(ctx: ActionContext, args: Args): Promise<ActionResult> {
    let fragment: Fragment
    if (typeof args.cursor === 'string') {
      const saved = this.cursors.get(args.cursor)
      if (!saved || args.url || args.section)
        throw new WebError('INVALID_CURSOR', '续读时仅传本次任务返回的 nextCursor')
      fragment = saved
    } else {
      if (typeof args.url !== 'string')
        throw new WebError('INVALID_ARGUMENT', '请输入公开 HTTPS 网址或有效的续读游标')
      const original = this.originals.get(args.url)
      if (!original && /#messh-link-[\da-f-]{36}$/.test(args.url))
        throw new WebError('URL_EXPIRED', '临时链接已失效，请重新发送原始网址')
      const page = await this.load(ctx, publicUrl(original ?? args.url), args)
      fragment = sectionRange(page, args.section as string | undefined)
    }
    const { page, offset, end } = fragment
    const { title, url, links, headings } = page
    const source = new URL(url)
    const metadata = { url, title, ...(!args.cursor && { links, headings }) }
    const available = this.remaining - Buffer.byteLength(JSON.stringify(metadata)) - 128
    if (available < 4) throw new WebError('WEB_LIMIT', '本次任务的联网内容已达上限，请分次查询')
    const content = fragmentText(fragment, Math.min(PAGE_BYTES, available))
    const truncated = offset + content.length < end
    const nextCursor = truncated && available > PAGE_BYTES + 1024 ? randomUUID() : undefined
    if (nextCursor) this.cursors.set(nextCursor, { page, offset: offset + content.length, end })
    const data = { ...metadata, content, truncated, nextCursor }
    return {
      ...ok(
        `${source.hostname} · ${nextCursor ? '已读取部分正文，可继续阅读' : truncated ? '已达本次阅读上限，内容已截断' : '已读取正文'}`,
        data
      ),
      detail: `来源：${displayUrl(source)}\n${title}`
    }
  }

  async execute(ctx: ActionContext, args: Args): Promise<ActionResult> {
    if (++this.calls > MAX_CALLS || this.remaining < 1024)
      return fail('已达到本次任务的联网阅读上限', 'WEB_LIMIT')
    try {
      await ctx.checkpoint()
      const result =
        args.action === 'search' ? await this.search(ctx, args) : await this.read(ctx, args)
      await ctx.checkpoint()
      this.remaining -= Buffer.byteLength(JSON.stringify(result.data))
      if (this.remaining < 0) return fail('本次任务的联网内容已达上限，请分次查询', 'WEB_LIMIT')
      return result
    } catch (error) {
      if (error instanceof WebError) return fail(error.message, error.code)
      throw error
    }
  }
}
