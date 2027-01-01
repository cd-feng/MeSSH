import { create } from 'zustand'
import {
  DEFAULT_AI_CONFIG,
  type AiConfigView,
  type AiConversation,
  type AiImageInput,
  type AiMessage,
  type AiState,
  type AiStateEvent,
  type AiStep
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
  update: (event: AiStateEvent) => boolean
}

function entryKey(item: AiMessage | AiStep): string {
  return item.kind === 'step' ? `step:${item.operationId}` : `msg:${item.id}`
}

function applyEntryPatch(
  conversations: AiConversation[],
  patch: NonNullable<Extract<AiStateEvent, { kind: 'delta' }>['entryPatch']>
): AiConversation[] | null {
  const index = conversations.findIndex((c) => c.id === patch.conversationId)
  if (index < 0) return null
  const target = conversations[index]
  const key = entryKey(patch.entry)
  const existingIdx = target.entries.findIndex((item) => entryKey(item) === key)
  const nextEntries =
    existingIdx >= 0
      ? target.entries.map((item, i) => (i === existingIdx ? patch.entry : item))
      : [...target.entries, patch.entry]
  const nextConv: AiConversation = {
    ...target,
    entries: nextEntries,
    updatedAt: patch.updatedAt,
    ...(patch.contextUsage ? { contextUsage: patch.contextUsage } : {})
  }
  return conversations.map((c, i) => (i === index ? nextConv : c))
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
  update: (event) => {
    let missingBase = false
    set((old) => {
      if (event.seq <= old.state.seq) return old
      let nextState: AiState
      if ('kind' in event) {
        // 尚未拿到首份全量快照前不接收增量，避免增量拉高 seq 导致首份 getState() 被丢弃。
        if (old.state.seq < 0) {
          missingBase = true
          return old
        }
        let conversations = old.state.conversations
        if (event.conversation) {
          const idx = conversations.findIndex((c) => c.id === event.conversation!.id)
          conversations =
            idx >= 0
              ? conversations.map((c, i) => (i === idx ? event.conversation! : c))
              : [event.conversation, ...conversations]
        } else if (event.entryPatch) {
          const patched = applyEntryPatch(conversations, event.entryPatch)
          if (!patched) {
            missingBase = true
            return old
          }
          conversations = patched
        } else if (event.usagePatch) {
          const idx = conversations.findIndex((c) => c.id === event.usagePatch!.conversationId)
          if (idx < 0) {
            missingBase = true
            return old
          }
          conversations = conversations.map((c, i) =>
            i === idx ? { ...c, contextUsage: event.usagePatch!.contextUsage } : c
          )
        }
        nextState = {
          seq: event.seq,
          conversations,
          run: event.run
        }
      } else {
        nextState = event
      }
      const threadStillExists = nextState.conversations.some((c) => c.id === old.thread)
      const newApproval =
        nextState.run?.approval && nextState.run.approval.id !== old.state.run?.approval?.id
      const newRun = nextState.run && nextState.run.id !== old.state.run?.id
      const thread =
        newApproval || newRun
          ? nextState.run?.conversationId
          : threadStillExists
            ? old.thread
            : undefined
      return {
        state: nextState,
        open: newApproval ? true : old.open,
        thread,
        draftImages: thread === old.thread ? old.draftImages : []
      }
    })
    return !missingBase
  }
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
  const state = (value: AiStateEvent): void => {
    if (!active) return
    const applied = useAiStore.getState().update(value)
    if (!applied) {
      void api
        .getState()
        .then((full) => {
          if (active) useAiStore.getState().update(full)
        })
        .catch(() => {})
    }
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
