import { parentPort, workerData } from 'node:worker_threads'
import { extractPage } from './extract'
import { safeText } from './links'
import { extractSearch } from './search'
import { WebError, type SearchEngine, type WebResponse } from './types'

// 只传入公开响应，绝不在解析器中执行网页脚本或为缺失的内容发起补充请求。
async function parse(): Promise<void> {
  const { url, body, engine, ...metadata } = workerData as Omit<WebResponse, 'url' | 'body'> & {
    url: string
    body: Uint8Array
    engine?: SearchEngine
  }
  const response = { ...metadata, url: new URL(url), body: Buffer.from(body) }
  if (engine) {
    parentPort!.postMessage({ data: extractSearch(engine, response) })
  } else {
    const page = await extractPage(response)
    // 脱敏先于分页，避免令牌、私钥块等被分段后漏检。
    page.content = safeText(page.content, response.url)
    parentPort!.postMessage({ data: page })
  }
}

void parse().catch((error) => {
  const safe = error instanceof WebError ? error : new WebError('WEB_PARSE', '无法解析网页内容')
  parentPort!.postMessage({ error: { code: safe.code, message: safe.message } })
})
