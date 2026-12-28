import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'

/** 仅在实际上传前由本机检查文件头，避免无扩展名或改名的私钥被作为普通附件传走。 */
export async function canTransferAttachment(path: string, size: number): Promise<boolean> {
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== size) return false
    const header = Buffer.alloc(4096)
    const { bytesRead } = await file.read(header, 0, header.length, 0)
    return !/-----\s*BEGIN [^-]*PRIVATE KEY\s*-----|PuTTY-User-Key-File-\d+:|BEGIN SSH2 ENCRYPTED PRIVATE KEY/i.test(
      header.toString('latin1', 0, bytesRead)
    )
  } finally {
    await file.close()
  }
}

export type TransferOutcome = 'ok' | 'failed' | 'partial' | 'cancelled' | 'unknown'
export interface Transfer {
  id: string
  direction: 'upload' | 'download'
  state: 'pending' | 'running' | TransferOutcome
  transferred: number
  total: number
  percent: number
  completed: number
  count: number
  abort: AbortController
}

/** 手动和助手传输共用互斥状态，记录不含文件名、本机路径或文件内容。 */
const transfers = new WeakMap<object, Map<string, Transfer>>()

export function latestTransfer(owner: object, id: string): Transfer | undefined {
  return transfers.get(owner)?.get(id)
}

export function transferBusy(owner: object, id: string): boolean {
  const state = latestTransfer(owner, id)?.state
  return state === 'pending' || state === 'running'
}

export function reserveTransfer(
  owner: object,
  id: string,
  direction: Transfer['direction']
): Transfer | undefined {
  if (transferBusy(owner, id)) return
  const current = transfers.get(owner) ?? new Map<string, Transfer>()
  current.delete(id)
  if (current.size >= 128) {
    for (const key of current.keys()) {
      if (!transferBusy(owner, key)) current.delete(key)
      if (current.size < 128) break
    }
  }
  const transfer: Transfer = {
    id: randomUUID(),
    direction,
    state: 'pending',
    transferred: 0,
    total: 0,
    percent: 0,
    completed: 0,
    count: 1,
    abort: new AbortController()
  }
  current.set(id, transfer)
  transfers.set(owner, current)
  return transfer
}

export function onProgress(transfer: Transfer): (done: number, total: number) => void {
  const completed = transfer.completed
  transfer.state = 'running'
  transfer.transferred = 0
  transfer.total = 0
  return (done, total) => {
    if (transfer.state !== 'running' || completed !== transfer.completed) return
    transfer.transferred = done
    transfer.total = total
    transfer.percent = Math.min(
      100,
      Math.floor((100 * (completed + (total > 0 ? done / total : 0))) / transfer.count)
    )
  }
}

export function finishTransfer(transfer: Transfer, state: TransferOutcome): void {
  transfer.state = state
  if (state === 'ok') {
    transfer.percent = 100
    transfer.completed = transfer.count
  }
}

export function cancelTransfer(owner: object, id: string): void {
  if (!transferBusy(owner, id)) return
  latestTransfer(owner, id)?.abort.abort()
}
