import { redactSecrets } from '../privacy'
import { hasUrlCredentials } from './network'
import { WebError, type SearchEngine } from './types'

const URL_PATTERN = /https?:\/\/[^\s<>"`，。；！？、【】「」]+/giu
const TRAILING_PUNCTUATION = /[.,;!?')\]）]+$/u
const ENGINES = {
  bing: 'https://www.bing.com/search',
  duckduckgo: 'https://html.duckduckgo.com/html/'
} satisfies Record<SearchEngine, string>

export function searchUrl(engine: SearchEngine, query: string): URL {
  if (!Object.hasOwn(ENGINES, engine) || !query.trim()) {
    throw new WebError('INVALID_QUERY', '请选择有效的搜索网站并输入公开关键词。')
  }
  const url = new URL(ENGINES[engine])
  url.searchParams.set('q', query.trim())
  return url
}

// 中文请求常紧跟在英文网址后。只分离明确的请求用语，保留网址中的中文路径。
function separateRequest(text: string): string {
  return text.replace(/([\w.~%-])(?=(?:请帮我|帮我|麻烦你|请按|请在)\p{Script=Han})/gu, '$1 ')
}

export function promptLinks(text: string): string[] {
  return (separateRequest(text).match(URL_PATTERN) ?? []).map((raw) =>
    raw.replace(TRAILING_PUNCTUATION, '')
  )
}

export function onlyWebLinks(text: string): boolean {
  if (!/https?:\/\//i.test(text)) return false
  const remaining = separateRequest(text)
    .replace(/\[[^[\]\n]*\]\((https?:\/\/[^\s)]+)\)/giu, '$1')
    .replace(URL_PATTERN, '')
  return !remaining.replace(/[\s<>`'"，。；、！？]+/gu, '')
}

/** 对话和来源只显示公开部分；实际请求不改写原始签名参数。 */
export function displayUrl(url: URL): string {
  const path = new URL(url.origin + url.pathname)
  return hasUrlCredentials(path) ? url.origin + '/' : path.href
}

export function maskPrivateLinks(text: string, substitute: (url: URL) => string): string {
  return text.replace(URL_PATTERN, (raw) => {
    const href = raw.replace(TRAILING_PUNCTUATION, '')
    const url = URL.parse(href)
    return url && hasUrlCredentials(url) ? substitute(url) + raw.slice(href.length) : raw
  })
}

export function safeText(value: string, base?: URL): string {
  if (base) {
    // Markdown 源文档的相对地址也可能含签名，真实地址另由结构化链接列表传给本机工具。
    value = value.replace(/\]\(<?([^\s)<>]+)>?\)/g, (match, href: string) => {
      const url = URL.parse(href, base)
      return url && hasUrlCredentials(url) ? ']([敏感链接已隐藏])' : match
    })
  }
  return redactSecrets(maskPrivateLinks(value, () => '[敏感链接已隐藏]'))
}
