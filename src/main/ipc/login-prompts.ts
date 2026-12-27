import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import type { LoginAnswer, LoginPrompt } from '../../shared/store'
import { CANCEL_LOGIN } from '../services/session-login'

interface Pending {
  sender: WebContents
  sessionId: string
  owner?: symbol
  finish: (value: LoginAnswer | null, error?: string) => void
}

const pending = new Map<string, Pending>()

export function askLogin(
  sender: WebContents,
  sessionId: string,
  prompt: Omit<LoginPrompt, 'requestId'>,
  owner?: symbol
): Promise<LoginAnswer> {
  return new Promise((resolve, reject) => {
    const requestId = randomUUID()
    const cancel = (): void => finish(null)
    const timer = setTimeout(() => finish(null, '登录等待超时，请重新连接'), 150000)
    const finish = (answer: LoginAnswer | null, error?: string): void => {
      if (!pending.delete(requestId)) return
      clearTimeout(timer)
      sender.removeListener('destroyed', cancel)
      if (!sender.isDestroyed()) sender.send('ssh:loginClosed', requestId)
      if (answer) resolve(answer)
      else reject(new Error(error ?? CANCEL_LOGIN))
    }
    pending.set(requestId, { sender, sessionId, owner, finish })
    if (sender.isDestroyed()) return cancel()
    sender.once('destroyed', cancel)
    sender.send('ssh:loginPrompt', { ...prompt, requestId })
  })
}

export function answerLogin(sender: WebContents, id: string, answer: LoginAnswer | null): void {
  const prompt = pending.get(id)
  if (prompt?.sender === sender) prompt.finish(answer)
}
export function cancelLogin(sender: WebContents, sessionId: string, owner?: symbol): void {
  for (const request of pending.values()) {
    if (
      request.sender === sender &&
      request.sessionId === sessionId &&
      (!owner || request.owner === owner)
    )
      request.finish(null)
  }
}
