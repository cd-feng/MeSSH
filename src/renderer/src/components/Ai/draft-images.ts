import {
  AI_IMAGE_TYPES,
  MAX_AI_IMAGE_BYTES,
  MAX_AI_IMAGES,
  type AiImageInput
} from '../../../../shared/ai'
import { useAiStore } from '../../stores/aiStore'

const MAX_SOURCE_BYTES = 20 * 1024 * 1024
const MAX_EDGE = 2560

/** 本地重新编码，去掉文件元数据。小图标和截图优先保留透明度和文字锐度。 */
async function prepareImage(file: File): Promise<AiImageInput> {
  const mimeType = AI_IMAGE_TYPES.find((type) => type === file.type)
  if (!mimeType) {
    throw new Error('请选择 PNG、JPEG 或 WebP 图片')
  }
  if (file.size > MAX_SOURCE_BYTES) throw new Error('原图不能超过 20 MB，请先裁剪或压缩')
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('无法读取图片，请检查文件是否损坏')
  })
  const canvas = document.createElement('canvas')
  try {
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height))
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法处理图片，请重试')
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  } finally {
    bitmap.close()
  }
  const encode = (type: AiImageInput['mimeType'], quality?: number): Promise<Blob> =>
    new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('图片编码失败'))),
        type,
        quality
      )
    })
  let blob = await encode(mimeType, 0.94)
  if (blob.size > MAX_AI_IMAGE_BYTES) blob = await encode('image/webp', 0.85)
  if (blob.size > MAX_AI_IMAGE_BYTES) throw new Error('压缩后图片仍超过 4 MB，请先裁剪')
  const outputType = AI_IMAGE_TYPES.find((type) => type === blob.type)
  if (!outputType) throw new Error('图片编码格式不受支持')
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('图片读取失败，请重试'))
    reader.onload = () => {
      const url = String(reader.result)
      resolve({ mimeType: outputType, data: url.slice(url.indexOf(',') + 1) })
    }
    reader.readAsDataURL(blob)
  })
}

export function removeDraftImage(id: string): void {
  useAiStore.setState(({ draftImages }) => ({
    draftImages: draftImages.filter((item) => item.id !== id)
  }))
}

export async function addDraftImages(
  files: File[],
  report: (error: string) => void
): Promise<void> {
  const { draftImages, sending, state } = useAiStore.getState()
  if (!files.length || sending || state.run?.terminalInput) return
  if (draftImages.length + files.length > MAX_AI_IMAGES) {
    report(`每条消息最多添加 ${MAX_AI_IMAGES} 张图片`)
    return
  }
  // 先占位再逐张解码。移除、切换对话或更换服务后，迟到的结果不能回填到新草稿。
  const items = files.map(() => ({ id: crypto.randomUUID() }))
  useAiStore.setState({ draftImages: [...draftImages, ...items] })
  for (const [index, item] of items.entries()) {
    if (!useAiStore.getState().draftImages.includes(item)) continue
    try {
      const image = await prepareImage(files[index])
      useAiStore.setState((state) => ({
        draftImages: state.draftImages.map((entry) => (entry === item ? { ...item, image } : entry))
      }))
    } catch (error) {
      if (!useAiStore.getState().draftImages.includes(item)) continue
      removeDraftImage(item.id)
      report(error instanceof Error ? error.message : '图片处理失败，请重试')
    }
  }
}
