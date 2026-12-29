import { linkUrl, parseResponse } from './extract'
import { WebError, type SearchEngine, type WebLink, type WebResponse } from './types'

const ENGINES = {
  bing: {
    card: '.b_algo',
    title: 'h2 a[href]',
    snippet: '.b_caption p, .b_algoSlug, .b_snippet'
  },
  duckduckgo: {
    card: '.result:not(.result--ad), .web-result:not(.result--ad)',
    title: 'a.result__a[href]',
    snippet: '.result__snippet'
  }
} satisfies Record<SearchEngine, Record<string, string>>

/** 仅在搜索引擎自己的跳转地址上读取公开目标，不访问跳转页。 */
function targetUrl(engine: SearchEngine, href: string, base: string): URL | undefined {
  const url = linkUrl(href, base)
  if (!url) return undefined
  if (engine === 'bing' && /(^|\.)bing\.com$/.test(url.hostname)) {
    if (/^\/ck\/a\/?$/.test(url.pathname)) {
      const target = url.searchParams.get('u') ?? ''
      return linkUrl(
        target.startsWith('a1')
          ? Buffer.from(target.slice(2), 'base64url').toString('utf8')
          : target
      )
    }
    if (/^\/(?:search|aclick|ck)\b/.test(url.pathname)) return undefined
  }
  if (engine === 'duckduckgo' && /(^|\.)duckduckgo\.com$/.test(url.hostname)) {
    if (/^\/l\/?$/.test(url.pathname)) return linkUrl(url.searchParams.get('uddg') ?? '')
    if (/^\/(?:html|y\.js)\b/.test(url.pathname)) return undefined
  }
  return /^https?:\/\/|^\/\//i.test(href) ? url : undefined
}

export function extractSearch(engine: SearchEngine, response: WebResponse): WebLink[] {
  const failed = new WebError(
    'SEARCH_PARSE',
    '无法识别搜索结果，搜索网站可能已更改页面或限制访问。'
  )
  try {
    const document = parseResponse(response)
    if (typeof document === 'string') throw failed
    const selectors = ENGINES[engine]
    const links = new Map<string, WebLink>()
    for (const card of document.querySelectorAll(selectors.card)) {
      const anchor = card.querySelector(selectors.title)
      const title = anchor?.textContent?.replace(/\s+/g, ' ').trim()
      if (!anchor || !title) continue
      const url = targetUrl(engine, anchor.getAttribute('href')?.trim() ?? '', response.url.href)
      if (!url || links.has(url.href)) continue
      const summary = card.querySelector(selectors.snippet) ?? card.querySelector('p')
      const snippet = summary?.textContent?.replace(/\s+/g, ' ').trim()
      links.set(url.href, {
        title: title.slice(0, 300),
        url: url.href,
        ...(snippet && { snippet: snippet.slice(0, 600) })
      })
      if (links.size === 10) break
    }
    if (links.size) return [...links.values()]
    if (
      document.querySelector('.b_no, #b_no, .no-results, .no-results__message') ||
      /no results (?:found|for)|没有找到与|未找到相关|找不到与/i.test(
        document.body.textContent ?? ''
      )
    )
      return []
    throw failed
  } catch (error) {
    if (error instanceof WebError) throw error
    throw failed
  }
}
