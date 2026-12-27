import type { ProviderStreams } from '@earendil-works/pi-ai'
import { AI_PROTOCOLS, type AiProtocol } from '../../shared/ai-protocol'

/** 协议 ID 与模型目录中的 provider 分开。每种协议调用 Pi 对应的原生序列化和流解析器。 */
export async function protocolStreams(protocol: AiProtocol): Promise<ProviderStreams> {
  switch (protocol) {
    case 'openai-completions':
      return (
        await import('@earendil-works/pi-ai/api/openai-completions.lazy')
      ).openAICompletionsApi()
    case 'openai-responses':
      return (await import('@earendil-works/pi-ai/api/openai-responses.lazy')).openAIResponsesApi()
    case 'anthropic-messages':
      return (
        await import('@earendil-works/pi-ai/api/anthropic-messages.lazy')
      ).anthropicMessagesApi()
    case 'azure-openai-responses':
      return (
        await import('@earendil-works/pi-ai/api/azure-openai-responses.lazy')
      ).azureOpenAIResponsesApi()
    case 'google-generative-ai':
      return (
        await import('@earendil-works/pi-ai/api/google-generative-ai.lazy')
      ).googleGenerativeAIApi()
    case 'google-vertex':
      return (await import('@earendil-works/pi-ai/api/google-vertex.lazy')).googleVertexApi()
    case 'mistral-conversations':
      return (
        await import('@earendil-works/pi-ai/api/mistral-conversations.lazy')
      ).mistralConversationsApi()
    case 'pi-messages':
      return (await import('@earendil-works/pi-ai/api/pi-messages.lazy')).piMessagesApi()
  }
}

export function authHeaders(protocol: AiProtocol, key?: string): Record<string, string> {
  if (protocol === 'anthropic-messages')
    return { 'anthropic-version': '2023-06-01', ...(key ? { 'x-api-key': key } : {}) }
  if (!key) return {}
  switch (protocol) {
    case 'google-generative-ai':
    case 'google-vertex':
      return { 'x-goog-api-key': key }
    case 'azure-openai-responses':
      return { 'api-key': key }
    default:
      return { Authorization: 'Bearer ' + key }
  }
}

export function modelListPath(protocol: AiProtocol): string {
  if (!AI_PROTOCOLS[protocol].models) return ''
  if (protocol === 'azure-openai-responses') return '/models?api-version=v1'
  if (protocol === 'anthropic-messages' || protocol === 'mistral-conversations') return '/v1/models'
  return '/models'
}

export function modelIds(protocol: AiProtocol, body: unknown): string[] | undefined {
  if (!body || typeof body !== 'object') return
  const google = protocol === 'google-generative-ai'
  const items = google ? 'models' in body && body.models : 'data' in body && body.data
  if (!Array.isArray(items)) return
  return items
    .flatMap((item) => {
      const id = google ? item?.name : item?.id
      if (typeof id !== 'string' || id.length > 256 || !id.trim() || /\p{Cc}/u.test(id)) return []
      if (
        google &&
        Array.isArray(item.supportedGenerationMethods) &&
        !item.supportedGenerationMethods.includes('generateContent')
      )
        return []
      return [google ? id.replace(/^models\//, '') : id]
    })
    .slice(0, 2000)
}

export function protocolUrl(protocol: AiProtocol, base: string, model: string): string {
  const url = new URL(
    base + AI_PROTOCOLS[protocol].route.replace('{model}', encodeURIComponent(model))
  )
  if (protocol === 'azure-openai-responses') url.searchParams.set('api-version', 'v1')
  if (protocol === 'google-generative-ai' || protocol === 'google-vertex')
    url.searchParams.set('alt', 'sse')
  return url.toString()
}

/** 不转发 SDK 注入的环境身份或未经校验的重定向。只接受用户指定地址和本次协议生成的路径。 */
export function buildApiRequest(
  url: URL,
  protocol: AiProtocol,
  base: string,
  model: string,
  key?: string,
  source?: HeadersInit
): { url: URL; headers: Headers } | undefined {
  const expected = new URL(protocolUrl(protocol, base, model))
  if (url.origin !== expected.origin || url.username || url.password || url.hash) return
  if (url.pathname !== expected.pathname) return
  const headers = new Headers({
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...authHeaders(protocol, key)
  })
  if (protocol === 'anthropic-messages') {
    const beta = new Headers(source).get('anthropic-beta')
    if (beta) headers.set('anthropic-beta', beta)
    if (url.searchParams.get('beta') === 'true') expected.searchParams.set('beta', 'true')
  }
  return { url: expected, headers }
}
