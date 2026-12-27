import type { KnownApi } from '@earendil-works/pi-ai'

export const DEFAULT_PROTOCOL = 'openai-completions'
/** 直接使用 Pi 的 API 标识。这里只列可从用户明确配置的接口及密钥建立连接的对话协议。 */
export const AI_PROTOCOLS = {
  'openai-completions': {
    label: 'OpenAI · Chat Completions',
    example: 'https://api.openai.com/v1',
    route: '/chat/completions',
    models: true
  },
  'openai-responses': {
    label: 'OpenAI · Responses',
    example: 'https://api.openai.com/v1',
    route: '/responses',
    models: true
  },
  'anthropic-messages': {
    label: 'Anthropic · Messages',
    example: 'https://api.anthropic.com',
    route: '/v1/messages',
    models: true
  },
  'google-generative-ai': {
    label: 'Google · Gemini',
    example: 'https://generativelanguage.googleapis.com/v1beta',
    route: '/models/{model}:streamGenerateContent',
    models: true
  },
  'azure-openai-responses': {
    label: 'Azure OpenAI · Responses',
    example: 'https://my-resource.openai.azure.com/openai/v1',
    route: '/responses',
    models: true
  },
  'mistral-conversations': {
    label: 'Mistral · Chat Completions',
    example: 'https://api.mistral.ai',
    route: '/v1/chat/completions',
    models: true
  },
  'google-vertex': {
    label: 'Google Vertex AI · Express',
    example: 'https://aiplatform.googleapis.com/v1',
    route: '/publishers/google/models/{model}:streamGenerateContent',
    models: false
  },
  'pi-messages': {
    label: 'Pi · Messages',
    example: 'https://gateway.example.com',
    route: '/messages',
    models: false
  }
} as const satisfies Partial<
  Record<KnownApi, { label: string; example: string; route: string; models: boolean }>
>

export type AiProtocol = keyof typeof AI_PROTOCOLS
export const PROTOCOL_IDS = Object.keys(AI_PROTOCOLS) as AiProtocol[]
export function isAiProtocol(value: unknown): value is AiProtocol {
  return typeof value === 'string' && Object.hasOwn(AI_PROTOCOLS, value)
}

/** 清理请求路径和末尾斜线。保留网关的路径前缀，避免重复追加厂商约定的版本段。 */
export function aiEndpoint(value: string, protocol: AiProtocol): string | undefined {
  if (!isAiProtocol(protocol) || typeof value !== 'string' || /\p{Cc}/u.test(value)) return
  const url = URL.parse(value.trim())
  if (
    !url ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.includes('?') ||
    url.href.includes('#')
  )
    return
  let path = url.pathname.replace(/\/+$/, '')
  if (protocol === 'google-generative-ai' || protocol === 'google-vertex') {
    path = path
      .replace(
        /(?:\/publishers\/google)?\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/i,
        ''
      )
      .replace(/(?:\/publishers\/google)?\/models$/i, '')
    if (!path) path = protocol === 'google-vertex' ? '/v1' : '/v1beta'
    if (
      protocol === 'google-vertex' &&
      !path.split('/').some((segment) => /^v\d+(?:beta\d*)?$/.test(segment))
    )
      path += '/v1'
  } else if (protocol === 'anthropic-messages' || protocol === 'mistral-conversations') {
    if (protocol === 'mistral-conversations') path = path.replace(/\/v1\/conversations$/i, '')
    path = path
      .replace(/\/(?:v1\/)?(?:chat\/completions|messages|models)$/i, '')
      .replace(/\/v1$/i, '')
  } else if (protocol === 'pi-messages') {
    path = path.replace(/\/messages$/i, '')
  } else {
    path = path.replace(/\/(?:chat\/completions|responses|models)$/i, '')
    if (protocol === 'azure-openai-responses' && (!path || path === '/openai')) path = '/openai/v1'
    if (!path && url.hostname === 'api.openai.com') path = '/v1'
  }
  return url.origin + path.replace(/\/+$/, '')
}

export function sameApiKeyScope(a: AiProtocol, b: AiProtocol): boolean {
  return a === b || [a, b].every((p) => p === 'openai-completions' || p === 'openai-responses')
}
