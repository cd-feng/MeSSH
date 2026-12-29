import { create } from 'zustand'
import {
  DEFAULT_AI_CONFIG,
  type AiConfigView,
  type AiImageInput,
  type AiState
} from '../../../shared/ai'

interface AssistantState {
  open: boolean
  history: boolean
  sending: boolean
  thread?: string
  target?: { key: string; label: string; binding: string }
  draft: string
  draftImages: Array<{ id: string; image?: AiImageInput }>
  config: AiConfigView
  state: AiState
  width: number
  show: (open: boolean) => void
  setHistory: (history: boolean) => void
  select: (thread?: string) => void
  update: (state: AiState) => void
}

export const useAiStore = create<AssistantState>((set) => ({
  open: false,
  history: false,
  sending: false,
  config: DEFAULT_AI_CONFIG,
  state: { seq: -1, conversations: [] },
  draft: '',
  draftImages: [],
  width: 380,
  show: (open) => set({ open, history: false }),
  setHistory: (history) => set({ history }),
  select: (thread) => set({ thread, draft: '', draftImages: [], target: undefined }),
  update: (state) =>
    set((old) => {
      if (state.seq <= old.state.seq) return old
      const threadStillExists = state.conversations.some((c) => c.id === old.thread)
      const newApproval =
        state.run?.approval && state.run.approval.id !== old.state.run?.approval?.id
      const newRun = state.run && state.run.id !== old.state.run?.id
      const thread =
        newApproval || newRun
          ? state.run?.conversationId
          : threadStillExists
            ? old.thread
            : undefined
      return {
        state,
        open: newApproval ? true : old.open,
        thread,
        draftImages: thread === old.thread ? old.draftImages : []
      }
    })
}))

export function listenForAssistant(): () => void {
  const api = window.api.ai
  let active = true
  const config = (value: AiConfigView): void => {
    if (!active || value.revision < useAiStore.getState().config.revision) return
    useAiStore.setState((old) => ({
      config: value,
      ...(!value.enabled ||
      old.config.baseUrl !== value.baseUrl ||
      old.config.protocol !== value.protocol
        ? {
            draft: '',
            draftImages: [],
            // 从终端入口首次配置助手后保留目标。切换已有模型端点时仍清空上下文。
            target:
              !old.config.enabled && value.enabled && old.target?.key.startsWith('tab:')
                ? old.target
                : undefined
          }
        : {})
    }))
  }
  const state = (value: AiState): void => {
    if (active) useAiStore.getState().update(value)
  }
  const clean = [api.onState(state), api.onConfigChanged(config)]
  void api
    .getConfig()
    .then(config)
    .catch(() => {})
  void api
    .getState()
    .then(state)
    .catch(() => {})
  return () => {
    active = false
    clean.forEach((fn) => fn())
  }
}

export function aiError(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:\w+Error: |Error: )?/, '')
    : '操作未能完成'
}
