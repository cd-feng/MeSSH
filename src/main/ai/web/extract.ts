import { parseHTML } from 'linkedom'
import { isWebTextType, publicUrl } from './network'
import { WebError, type WebLink, type WebPage, type WebResponse } from './types'

const MAX_LINKS = 30
const BLOCKED_TITLE =
  /^(?:access denied|forbidden|too many requests|just a moment|one last step|attention required|captcha|security check|验证码|验证身份|安全验证|人机验证|访问受限|拒绝访问)(?:[\s。.！…|:：-]|$)/i
const BLOCKED_TEXT =
  /please (?:solve|complete) the (?:challenge|captcha)|verify (?:that )?you(?:'re| are) (?:a )?human|unusual traffic from your|bots use duckduckgo too|请(?:完成|通过|进行)(?:下方|以下)?(?:安全验证|人机验证|验证码)|访问过于频繁/i
const PLACEHOLDER =
  /^(?:(?:please )?(?:wait|loading)|正在加载|加载中|请稍候)[\s.。…!！]*$|^(?:you (?:need to|must) |please )?enable javascript\b|^(?:请|需要)(?:开启|启用)\s*javascript/i

function decode(response: WebResponse, html: boolean): string {
  const { body, contentType } = response
  const charset = /\bcharset\s*=\s*["']?([\w.-]+)/i.exec(contentType)?.[1]
  const meta =
    html &&
    !charset &&
    /<meta\s[^>]*?charset\s*=\s*["']?([\w.-]+)/i.exec(
      body.subarray(0, 1024).toString('latin1')
    )?.[1]
  let text: string
  try {
    text = new TextDecoder(charset || meta || 'utf-8', { fatal: true }).decode(body)
  } catch {
    throw new WebError('WEB_UNSUPPORTED', '无法按网页声明的字符编码读取内容。')
  }
  if (/(?![\t\n\f\r])\p{Cc}/u.test(text) || /^%PDF-|^GIF8[79]a/.test(text)) {
    throw new WebError('WEB_UNSUPPORTED', '不支持读取二进制内容。')
  }
  return text
}

/** 只构造内存 DOM，不运行脚本，也不加载页面内的资源。搜索页与正文使用相同的限制检查。 */
export function parseResponse(response: WebResponse): Document | string {
  const blocked = new WebError('WEB_BLOCKED', '网站限制访问或要求完成验证，无法读取内容。')
  if (
    [202, 401, 403, 429].includes(response.status) ||
    response.headers['cf-mitigated'] === 'challenge'
  ) {
    throw blocked
  }
  const type = response.contentType.split(';', 1)[0].trim().toLowerCase()
  if (type && !isWebTextType(type)) {
    throw new WebError('WEB_UNSUPPORTED', '只支持读取 HTML、纯文本、Markdown、代码等文本内容。')
  }
  const html = type === 'text/html' || type === 'application/xhtml+xml'
  const text = decode(response, html || !type)
  if (!html && (type || !/^\s*<(?:!doctype html|html|head|body|main|article)\b/i.test(text)))
    return text

  // linkedom 不会为片段自动补全 html/body，缺少容器时正文会被当成文档根节点。
  const { document } = parseHTML(/<html[\s>]/i.test(text) ? text : `<html>${text}</html>`)
  const head = document.head
  const title = document.querySelector('title')
  if (title && !head.contains(title)) head.append(title)
  const body = document.querySelector('body')
  if (!body) {
    const container = document.createElement('body')
    while (head.nextSibling) container.append(head.nextSibling)
    head.after(container)
  } else if (head.nextElementSibling !== body) {
    head.after(body)
  }
  if (
    document.querySelector(
      '#challenge-form, #challenge-stage, .anomaly-modal, #b_captcha, #b_captchaFrame, #b_captchaContainer, #b_challenge, form[action*="/captcha"]'
    )
  )
    throw blocked
  const widget = document.querySelector(
    '#captcha, .g-recaptcha, .h-captcha, .cf-turnstile, iframe[src*="captcha"]'
  )
  for (const node of document.querySelectorAll(
    'script, style, noscript, iframe, object, embed, [hidden], [aria-hidden="true"]'
  )) {
    node.remove()
  }
  const visible = document.body.textContent?.trim() ?? ''
  if (
    visible.length < 1500 &&
    (BLOCKED_TITLE.test(document.title.trim()) ||
      BLOCKED_TEXT.test(visible) ||
      (visible.length < 250 && (widget || BLOCKED_TITLE.test(visible))))
  )
    throw blocked
  return document
}

/** 过滤不支持的协议和非公网地址，含签名的参数留给本机任务处理。 */
export function linkUrl(href: string, base?: string): URL | undefined {
  if (!href.trim() || href.trimStart().startsWith('#')) return undefined
  try {
    return publicUrl(href, base)
  } catch (error) {
    if (error instanceof WebError) return undefined
    throw new WebError('WEB_PARSE', '无法解析网页链接。')
  }
}

function pageLinks(source: Document | string, url: URL): WebLink[] {
  const links = new Map<string, WebLink>()
  function add(title: string, href: string): void {
    const target = linkUrl(href, url.href)
    const label = title.replace(/\s+/g, ' ').trim()
    if (target && target.href !== url.href && label && !links.has(target.href)) {
      links.set(target.href, { title: label.slice(0, 300), url: target.href })
    }
  }
  if (typeof source === 'string') {
    for (const [, title, href] of source.matchAll(
      /(?<!!)\[([^\]\n]{1,300})\]\(<?([^\s)<>]+)>?\)/g
    )) {
      add(title, href)
      if (links.size === MAX_LINKS) break
    }
  } else {
    for (const anchor of source.querySelectorAll('a[href]')) {
      add(anchor.textContent ?? '', anchor.getAttribute('href') ?? '')
      if (links.size === MAX_LINKS) break
    }
  }
  return [...links.values()]
}

export async function extractPage(response: WebResponse): Promise<WebPage> {
  const { url } = response
  const empty = new WebError('WEB_EMPTY', '未找到可读正文，页面可能需要 JavaScript 渲染。')
  try {
    const source = parseResponse(response)
    if (typeof source === 'string') {
      if (!source.trim()) throw empty
      const markdown =
        /markdown/i.test(response.contentType) || /\.(?:md(?:own)?|markdown)$/i.test(url.pathname)
      const title =
        (markdown && /^#[ \t]+(.+)$/m.exec(source)?.[1]) ||
        url.pathname.split('/').at(-1) ||
        url.hostname
      return { title, content: source, links: markdown ? pageLinks(source, url) : [] }
    }
    const visible = source.body.textContent?.trim()
    if (!visible || (visible.length < 250 && PLACEHOLDER.test(visible))) throw empty

    // 在转 Markdown 之前移除不允许访问的地址，同时保留锚文本和页内引用。
    const base =
      URL.parse(source.querySelector('base[href]')?.getAttribute('href') ?? '', url) ?? url
    for (const anchor of source.querySelectorAll('a[href]')) {
      const href = anchor.getAttribute('href')?.trim() ?? ''
      if (!href.startsWith('#') && !linkUrl(href, base.href)) anchor.removeAttribute('href')
    }

    // 必须传 Document；Defuddle 的字符串兼容层会经 linkedom.defaultView 写入 Node 全局变量。
    const { Defuddle } = await import('defuddle/node')
    const result = await Defuddle(source, url.href, {
      useAsync: false,
      fetch: () => {
        throw new WebError('WEB_BLOCKED', '正文解析期间禁止发起网络请求。')
      },
      separateMarkdown: true,
      includeReplies: false,
      removeImages: true
    })
    const content = result.contentMarkdown?.trim()
    if (!content || (content.length < 250 && PLACEHOLDER.test(content))) throw empty
    if (content.startsWith('Partial conversion completed with errors. Original HTML:')) {
      throw new WebError('WEB_PARSE', '无法将网页正文转换为 Markdown。')
    }
    return {
      title: result.title || source.title || url.hostname,
      content,
      links: pageLinks(parseHTML(result.content).document, url)
    }
  } catch (error) {
    if (error instanceof WebError) throw error
    throw new WebError('WEB_PARSE', '无法解析网页正文。')
  }
}
