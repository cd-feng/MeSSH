import type { Model } from '@earendil-works/pi-ai'
import { ANTHROPIC_MODELS } from '@earendil-works/pi-ai/providers/anthropic.models'
import { AZURE_MODELS } from '@earendil-works/pi-ai/providers/azure.models'
import { GOOGLE_MODELS } from '@earendil-works/pi-ai/providers/google.models'
import { GOOGLE_VERTEX_MODELS } from '@earendil-works/pi-ai/providers/google-vertex.models'
import { MISTRAL_MODELS } from '@earendil-works/pi-ai/providers/mistral.models'
import { OPENAI_MODELS } from '@earendil-works/pi-ai/providers/openai.models'
import { AI_REASONING, type AiModelCapabilities } from '../../shared/ai'
import type { AiProtocol } from '../../shared/ai-protocol'

interface PiModelCapabilities extends AiModelCapabilities {
  thinkingLevelMap?: Model<AiProtocol>['thinkingLevelMap']
  compat?: Model<AiProtocol>['compat']
}

interface PiModelLimits {
  contextWindow: number
  maxTokens: number
}

// 只引入目录数据。Chat Completions 兼容网关和 Pi Messages 没有唯一对应的厂商目录。
const catalogs: Partial<Record<AiProtocol, Record<string, Model<AiProtocol>>>> = {
  'openai-responses': OPENAI_MODELS,
  'azure-openai-responses': AZURE_MODELS,
  'anthropic-messages': ANTHROPIC_MODELS,
  'google-generative-ai': GOOGLE_MODELS,
  'google-vertex': GOOGLE_VERTEX_MODELS,
  'mistral-conversations': MISTRAL_MODELS
}

/** 读取官方目录中登记的上下文与输出上限，未登记的兼容模型由调用方采用高默认上限。 */
export function getModelLimits(protocol: AiProtocol, id: string): PiModelLimits | undefined {
  const catalog = catalogs[protocol]
  if (!catalog) return undefined
  const google = protocol === 'google-generative-ai' || protocol === 'google-vertex'
  const key = google ? id.trim().replace(/^models\//, '') : id.trim()
  if (!Object.hasOwn(catalog, key)) return undefined
  const model = catalog[key]
  if (model.api !== protocol) return undefined
  return { contextWindow: model.contextWindow, maxTokens: model.maxTokens }
}

/** 只复制输入和推理相关选项。地址、身份、工具协议等仍由用户的网关配置决定。 */
export function getModelCapabilities(
  protocol: AiProtocol,
  id: string
): PiModelCapabilities | undefined {
  const catalog = catalogs[protocol]
  if (!catalog) return
  const google = protocol === 'google-generative-ai' || protocol === 'google-vertex'
  const key = google ? id.trim().replace(/^models\//, '') : id.trim()
  if (!Object.hasOwn(catalog, key)) return
  const model = catalog[key]
  if (model.api !== protocol) return
  const supportsImages = model.input.includes('image')
  if (!model.reasoning)
    return { levels: ['default'], supportsImages, contextWindow: model.contextWindow }

  const map = model.thinkingLevelMap
  const compat = model.compat
  const adaptive = compat && 'forceAdaptiveThinking' in compat && compat.forceAdaptiveThinking
  const thinkingConfig = google && compat && 'thinkingConfig' in compat && compat.thinkingConfig
  const levels = AI_REASONING.filter((level) => {
    if (level === 'default') return true
    // Pi 1.12 的 Deep Research 预览模型所有正档都发送动态预算 -1，没有固定强度。
    if (thinkingConfig === 'budget' && key.startsWith('deep-research-') && level !== 'off')
      return false
    // Pi 将自适应 Claude 的 minimal 也映射为 low，仅展示一个实际档位。
    if (adaptive && level === 'minimal' && !map?.minimal) return false
    // 与 Pi getSupportedThinkingLevels 一致。null 明确禁用，扩展档位必须显式声明。
    const value = map?.[level]
    if (level === 'xhigh' || level === 'max') return typeof value === 'string'
    return value !== null
  })
  const result: PiModelCapabilities = {
    levels,
    supportsImages,
    contextWindow: model.contextWindow
  }
  if (map) result.thinkingLevelMap = { ...map }
  if (adaptive) result.compat = { forceAdaptiveThinking: true }
  if (thinkingConfig) result.compat = { thinkingConfig }
  return result
}
