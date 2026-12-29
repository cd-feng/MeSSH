import type { AiConfig } from '../../../shared/ai'

export type SearchEngine = AiConfig['webSearchEngine']

/** 联网错误只能带可向用户和模型展示的中文信息，不回传原始异常或请求头。 */
export class WebError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'WebError'
  }
}

export interface WebRequestOptions {
  signal: AbortSignal
  maxBytes?: number
  timeoutMs?: number
  onRedirect?: (from: URL, to: URL) => Promise<void>
}

export interface WebResponse {
  url: URL
  body: Buffer
  contentType: string
  status: number
  headers: Record<string, string>
}

export interface WebLink {
  url: string
  title: string
  snippet?: string
}

export interface WebPage {
  title: string
  content: string
  links: WebLink[]
}
