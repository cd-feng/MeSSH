/**
 * 主机密钥验证的决策编排。
 *
 * 把「读取已知主机 → 判定状态 → 必要时询问用户 → 写回信任」这条安全关键路径
 * 从 `ssh.service.ts` 里独立出来，好处有两点：
 *
 * 1. **可测**：`knownHostsPath` 由调用方注入，测试可以用临时文件完整跑通，
 *    绝不会碰到用户真实的 `~/.ssh/known_hosts`；
 * 2. **单一职责**：service 只负责 IPC、超时与连接生命周期，安全判定逻辑集中在这里。
 *
 * 决策规则（与 OpenSSH 对齐）：
 * - 已记录且一致 → 直接放行，不打扰用户；
 * - 命中 `@revoked` → 直接拒绝，不给"接受"的机会；
 * - 该算法无记录（可能是新主机，也可能是服务器新增算法）→ 询问用户；
 * - 同算法密钥不一致 → 询问用户，并带回旧指纹用于对比；
 * - 读取失败、写入失败都不会静默放行：读失败按未知处理（仍会询问），
 *   写失败如实返回 `saveError` 但仍尊重用户已做出的信任决定。
 */
import {
  fingerprintSha256,
  lookupHostKey,
  parseHostKeyBlob,
  parseKnownHosts,
  readKnownHosts,
  trustHostKey,
  type HostKeyLookup
} from './known-hosts'
import type { HostKeyDecision, HostKeyPromptInfo } from '../../shared/host-key'
export type { HostKeyDecision, HostKeyPromptInfo } from '../../shared/host-key'

export interface VerifyHostKeyInput {
  /** 允许注入，便于测试使用临时文件 */
  knownHostsPath: string
  host: string
  port: number
  /** SSH 握手给出的原始主机公钥块 */
  hostKey: Buffer
  /** 询问用户；实现方需自行处理超时，并把超时视为 reject */
  askUser: (prompt: HostKeyPromptInfo) => Promise<HostKeyDecision>
  /** 可诊断信息（读取失败、写入失败等） */
  warn?: (message: string) => void
}

export interface VerifyHostKeyOutcome {
  permitted: boolean
  /** 拒绝时可直接展示给用户的中文原因 */
  reason?: string
  /** 用户选择接受但写入 known_hosts 失败；连接仍继续，但下次会再问一次 */
  saveError?: string
}

export async function verifyHostKey(input: VerifyHostKeyInput): Promise<VerifyHostKeyOutcome> {
  const { knownHostsPath, host, port, hostKey, askUser, warn } = input

  const { keyType, keyBase64 } = parseHostKeyBlob(hostKey)
  const fingerprint = fingerprintSha256(keyBase64)

  let lookup: HostKeyLookup = { status: 'unknown' }
  try {
    const entries = parseKnownHosts(await readKnownHosts(knownHostsPath))
    lookup = lookupHostKey(entries, host, port, keyType, keyBase64)
  } catch (err) {
    // 读不到就按未知处理：宁可多问用户一次，也绝不静默信任
    warn?.(`读取 known_hosts 失败，本次按未知主机处理：${(err as Error).message}`)
  }

  if (lookup.status === 'match') {
    return { permitted: true }
  }

  if (lookup.status === 'revoked') {
    return {
      permitted: false,
      reason: `${host} 的主机密钥已被 known_hosts 标记为 @revoked，出于安全考虑拒绝连接`
    }
  }

  const decision = await askUser({
    host,
    port,
    keyType,
    fingerprint,
    status: lookup.status,
    previousKeyType: lookup.previousKeyType,
    previousFingerprint: lookup.previousKeyBase64
      ? fingerprintSha256(lookup.previousKeyBase64)
      : undefined,
    knownHostsPath
  })

  if (decision !== 'accept') {
    return { permitted: false, reason: `已拒绝 ${host} 的主机密钥，连接已中止` }
  }

  try {
    const result = await trustHostKey(knownHostsPath, host, port, keyType, keyBase64, lookup)
    if (result === 'revoked') {
      return { permitted: false, reason: `${host} 的主机密钥已被标记为 @revoked，拒绝连接` }
    }
    if (result === 'conflict') {
      return { permitted: false, reason: '核对期间本地记录已变更，请重新连接并核对指纹。' }
    }
  } catch (err) {
    const saveError = (err as Error).message
    warn?.(`写入 known_hosts 失败，本次仍按用户选择放行：${saveError}`)
    return { permitted: true, saveError }
  }

  return { permitted: true }
}
