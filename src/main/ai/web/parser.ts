import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { WebError, type SearchEngine, type WebLink, type WebPage, type WebResponse } from './types'

/** DOM 解析为 CPU 密集型工作，异常页面不能卡住主进程的 SSH、窗口和取消操作。 */
export function parseWeb(response: WebResponse, signal: AbortSignal): Promise<WebPage>
export function parseWeb(
  response: WebResponse,
  signal: AbortSignal,
  engine: SearchEngine
): Promise<WebLink[]>
export async function parseWeb(
  response: WebResponse,
  signal: AbortSignal,
  engine?: SearchEngine
): Promise<WebPage | WebLink[]> {
  signal.throwIfAborted()
  const worker = new Worker(join(__dirname, 'web-parser.js'), {
    env: {},
    execArgv: [],
    workerData: { ...response, url: response.url.href, engine },
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16 }
  })
  const result = Promise.withResolvers<WebPage | WebLink[]>()
  const stop = (): void => result.reject(signal.reason)
  const failed = (): void => result.reject(new WebError('WEB_PARSE', '网页过于复杂或无法解析'))
  const timer = setTimeout(() => result.reject(new WebError('WEB_TIMEOUT', '网页解析超时')), 5000)
  signal.addEventListener('abort', stop, { once: true })
  worker.once('error', failed)
  worker.once('exit', failed)
  worker.once('message', ({ data, error }) => {
    if (error) result.reject(new WebError(error.code, error.message))
    else result.resolve(data)
  })
  try {
    return await result.promise
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    void worker.terminate()
  }
}
