import type { AppSettings, ThemeMode } from './store'

export const WINDOW_ACTIONS = [
  'focus',
  'minimize',
  'maximize',
  'restore',
  'fullscreen',
  'move',
  'resize',
  'hide',
  'show',
  'front',
  'close'
] as const
export const DIALOG_ACTIONS = ['focus', 'move', 'cancel'] as const
export const FIELD_ACTIONS = ['undo', 'redo', 'cut', 'copy', 'paste', 'select_all'] as const

export const PREFERENCE_FIELDS = [
  'theme',
  'fontSize',
  'scrollback',
  'cursorBlink',
  'rememberWindowSize',
  'connectionTimeout',
  'keepaliveInterval'
] as const
export type AiPreferencePatch = Partial<Pick<AppSettings, (typeof PREFERENCE_FIELDS)[number]>>

export interface AiPreferenceView {
  mode: ThemeMode
  busy: boolean
  draft?: string
}

/** 只公开普通控件的瞬时标识，不携带标题、表单值或剪贴板内容。 */
export interface ApplicationSurface {
  blocked: boolean
  transfer: boolean
  dialog?: { id: string; dirty: boolean }
  field?: { id: string; kind: 'sessionName' | 'sessionSearch' }
}

export type AiApplicationUiCommand =
  | { type: 'application'; action: 'inspect'; waitForSettings?: boolean }
  | {
      type: 'application'
      action: 'dialog'
      id: string
      operation: (typeof DIALOG_ACTIONS)[number]
      position?: { x: number; y: number }
    }
  | { type: 'application'; action: 'edit'; id: string; operation: (typeof FIELD_ACTIONS)[number] }
  | { type: 'application'; action: 'preferences' }
  | { type: 'application'; action: 'preview'; draft: string; patch: AiPreferencePatch }
  | { type: 'application'; action: 'cancel'; draft: string }
  | { type: 'application'; action: 'saved'; patch: AiPreferencePatch; draft?: string }
