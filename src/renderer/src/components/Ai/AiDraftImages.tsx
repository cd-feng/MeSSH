import { memo, type JSX } from 'react'
import { Image } from 'antd'
import { CloseOutlined, LoadingOutlined } from '@ant-design/icons'
import { useAiStore } from '../../stores/aiStore'
import { removeDraftImage } from './draft-images'

export const AiDraftImages = memo(function AiDraftImages({
  unsupported
}: {
  unsupported: boolean
}): JSX.Element | null {
  const images = useAiStore((s) => s.draftImages)
  const sending = useAiStore((s) => s.sending)
  if (!images.length) return null
  return (
    <div className="ai-draft-images">
      <div className="ai-image-list" aria-label="待发送的图片">
        {images.map(({ id, image }, index) => (
          <div key={id} className="ai-image-tile">
            {image ? (
              <Image
                src={`data:${image.mimeType};base64,${image.data}`}
                alt={`图片 ${index + 1}`}
                width={52}
                height={52}
                draggable={false}
                preview={{ mask: false, destroyOnHidden: true }}
                role="button"
                tabIndex={0}
                aria-label={`预览图片 ${index + 1}`}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    event.currentTarget.click()
                  }
                }}
              />
            ) : (
              <LoadingOutlined aria-label="正在处理图片" />
            )}
            <button
              type="button"
              aria-label={`移除图片 ${index + 1}`}
              disabled={sending}
              onClick={() => removeDraftImage(id)}
            >
              <CloseOutlined />
            </button>
          </div>
        ))}
      </div>
      <div role="status">
        {unsupported
          ? '当前模型不支持图片，请切换模型或移除图片'
          : images.some((item) => !item.image)
            ? '正在处理图片…'
            : `${images.length} 张图片将发给模型，请先遮挡敏感信息`}
      </div>
    </div>
  )
})
