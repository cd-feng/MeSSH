import type { JSX } from 'react'
import { ReloadOutlined } from '@ant-design/icons'
import { Tooltip } from 'antd'
import { useGpuIndicator } from './use-terminal-gpu'
import './GpuStatus.css'

const LABELS = {
  checking: '检测中',
  hardware: 'GPU',
  compatibility: '兼容渲染',
  unknown: '未确认'
}

export function GpuStatusIndicator(): JSX.Element {
  const { state, reason, retry } = useGpuIndicator()
  const label = LABELS[state]
  const canRetry = retry && (state === 'compatibility' || state === 'unknown')
  return (
    <span className="gpu-status" data-state={state} role="status" aria-atomic="true">
      {canRetry ? (
        <Tooltip title={`${reason}。点击重试硬件加速`} trigger={['hover', 'focus']}>
          <button
            type="button"
            className="gpu-status-retry"
            aria-label={`终端渲染：${label}。${reason}。重试硬件加速`}
            onClick={retry}
          >
            {label}
            <ReloadOutlined aria-hidden="true" />
          </button>
        </Tooltip>
      ) : (
        <span title={reason} aria-label={`终端渲染：${label}。${reason}`}>
          {label}
        </span>
      )}
    </span>
  )
}
