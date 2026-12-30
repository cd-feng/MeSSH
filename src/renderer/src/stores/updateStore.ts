import { create } from 'zustand'
import type { UpdateState } from '../../../shared/update'

interface UpdateStore {
  state: UpdateState
  modalOpen: boolean
  setState: (state: UpdateState) => void
  openModal: () => void
  closeModal: () => void
}

const INITIAL_STATE: UpdateState = {
  status: 'idle',
  currentVersion: ''
}

export const useUpdateStore = create<UpdateStore>((set) => ({
  state: INITIAL_STATE,
  modalOpen: false,
  setState: (state) => set({ state }),
  openModal: () => set({ modalOpen: true }),
  closeModal: () => set({ modalOpen: false })
}))

/** 仅在存在未跳过的新版本（或正在下载/已下载）时展示入口徽标。 */
export function hasVisibleUpdate(state: UpdateState): boolean {
  if (!state.release) return false
  if (state.status === 'downloading' || state.status === 'downloaded') return true
  return state.status === 'available' && state.release.version !== state.skippedVersion
}

export function listenForUpdates(): () => void {
  const api = window.api?.update
  if (!api) return () => {}
  let active = true
  const apply = (next: UpdateState): void => {
    if (active) useUpdateStore.getState().setState(next)
  }
  const unsubscribeState = api.onState(apply)
  const unsubscribeOpen = api.onOpenModal(() => {
    if (active) useUpdateStore.getState().openModal()
  })
  void api.getState().then(apply, () => {})
  return () => {
    active = false
    unsubscribeState()
    unsubscribeOpen()
  }
}
