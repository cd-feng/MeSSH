import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { verifyHostKey, type HostKeyPromptInfo } from './host-key-verification'
import { readKnownHosts, writeKnownHosts } from './known-hosts'

/**
 * 主机密钥验证的决策流程。
 *
 * 全部使用临时目录里的 known_hosts，**不触碰用户真实的 `~/.ssh/known_hosts`**。
 */

const GITHUB_KEY_BASE64 = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
const GITHUB_FINGERPRINT = 'SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU'
const OTHER_KEY_BASE64 = 'AAAAC3NzaC1lZDI1NTE5AAAAIB0Zq0e6dQnBq0Q0mHqXkUoQ3v2oQdQ0mQ0mQ0mQ0mQ0'

const HOST = 'example.com'
const PORT = 22

describe('verifyHostKey', () => {
  let directory: string
  let knownHostsPath: string

  beforeAll(async () => {
    directory = await fs.mkdtemp(join(process.cwd(), '.host-key-verify-test-'))
  })

  afterAll(async () => {
    await fs.rm(directory, { recursive: true, force: true })
  })

  beforeEach(async () => {
    // 每个用例一个独立文件，避免相互影响
    knownHostsPath = join(directory, `known_hosts-${Math.random().toString(36).slice(2)}`)
  })

  const neverAsk = (): Promise<'accept' | 'reject'> => {
    throw new Error('不应该询问用户')
  }

  it('已记录且一致 → 直接放行，不询问用户', async () => {
    await writeKnownHosts(knownHostsPath, `${HOST} ssh-ed25519 ${GITHUB_KEY_BASE64}\n`)
    const askUser = vi.fn(neverAsk)

    const outcome = await verifyHostKey({
      knownHostsPath,
      host: HOST,
      port: PORT,
      hostKey: Buffer.from(GITHUB_KEY_BASE64, 'base64'),
      askUser
    })

    expect(outcome).toEqual({ permitted: true })
    expect(askUser).not.toHaveBeenCalled()
  })

  it('未知主机 → 询问用户，并把指纹与原样传给 UI', async () => {
    const prompts: HostKeyPromptInfo[] = []
    const askUser = vi.fn(async (prompt: HostKeyPromptInfo) => {
      prompts.push(prompt)
      return 'accept' as const
    })

    const outcome = await verifyHostKey({
      knownHostsPath,
      host: HOST,
      port: PORT,
      hostKey: Buffer.from(GITHUB_KEY_BASE64, 'base64'),
      askUser
    })

    expect(outcome).toEqual({ permitted: true })
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toMatchObject({
      host: HOST,
      port: PORT,
      keyType: 'ssh-ed25519',
      status: 'unknown',
      fingerprint: GITHUB_FINGERPRINT,
      knownHostsPath
    })
    expect(prompts[0].previousFingerprint).toBeUndefined()
  })

  it('用户接受后写入 known_hosts，下次连接不再询问', async () => {
    await verifyHostKey({
      knownHostsPath,
      host: HOST,
      port: PORT,
      hostKey: Buffer.from(GITHUB_KEY_BASE64, 'base64'),
      askUser: async () => 'accept'
    })

    expect(await readKnownHosts(knownHostsPath)).toBe(`${HOST} ssh-ed25519 ${GITHUB_KEY_BASE64}\n`)

    const askUser = vi.fn(neverAsk)
    const second = await verifyHostKey({
      knownHostsPath,
      host: HOST,
      port: PORT,
      hostKey: Buffer.from(GITHUB_KEY_BASE64, 'base64'),
      askUser
    })

    expect(second).toEqual({ permitted: true })
    expect(askUser).not.toHaveBeenCalled()
  })

  it('用户拒绝 → 不放行，且绝不写入 known_hosts', async () => {
    const outcome = await verifyHostKey({
      knownHostsPath,
      host: HOST,
      port: PORT,
      hostKey: Buffer.from(GITHUB_KEY_BASE64, 'base64'),
      askUser: async () => 'reject'
    })

    expect(outcome.permitted).toBe(false)
    expect(outcome.reason).toContain('已拒绝')
    expect(await readKnownHosts(knownHostsPath)).toBe('')
  })

  it('密钥变更 → 同时给出新旧指纹，接受后覆盖旧记录', async () => {
    await writeKnownHosts(knownHostsPath, `${HOST} ssh-ed25519 ${GITHUB_KEY_BASE64}\n`)

    const prompts: HostKeyPromptInfo[] = []
    const outcome = await verifyHostKey({
      knownHostsPath,
      host: HOST,
      port: PORT,
      hostKey: Buffer.from(OTHER_KEY_BASE64, 'base64'),
      askUser: async (prompt) => {
        prompts.push(prompt)
        return 'accept'
      }
    })

    expect(outcome).toEqual({ permitted: true })
    expect(prompts[0].status).toBe('changed')
    expect(prompts[0].fingerprint).not.toBe(GITHUB_FINGERPRINT)
    expect(prompts[0].previousFingerprint).toBe(GITHUB_FINGERPRINT)

    const content = await readKnownHosts(knownHostsPath)
    expect(content).toBe(`${HOST} ssh-ed25519 ${OTHER_KEY_BASE64}\n`)
  })

  it('密钥变更时选择拒绝 → 保留旧记录不变', async () => {
    const original = `${HOST} ssh-ed25519 ${GITHUB_KEY_BASE64}\n`
    await writeKnownHosts(knownHostsPath, original)

    const outcome = await verifyHostKey({
      knownHostsPath,
      host: HOST,
      port: PORT,
      hostKey: Buffer.from(OTHER_KEY_BASE64, 'base64'),
      askUser: async () => 'reject'
    })

    expect(outcome.permitted).toBe(false)
    expect(await readKnownHosts(knownHostsPath)).toBe(original)
  })

  it('同一地址新增密钥类型时，带上已有指纹并保留旧类型', async () => {
    const original = `${HOST} ssh-rsa ${GITHUB_KEY_BASE64}\n`
    await writeKnownHosts(knownHostsPath, original)
    const result = await verifyHostKey({
      knownHostsPath,
      host: HOST,
      port: PORT,
      hostKey: Buffer.from(OTHER_KEY_BASE64, 'base64'),
      askUser: async (prompt) => {
        expect(prompt).toMatchObject({
          status: 'unknown',
          previousKeyType: 'ssh-rsa',
          previousFingerprint: GITHUB_FINGERPRINT
        })
        return 'accept'
      }
    })
    expect(result.permitted).toBe(true)
    expect(await readKnownHosts(knownHostsPath)).toBe(
      original + `${HOST} ssh-ed25519 ${OTHER_KEY_BASE64}\n`
    )
  })

  it.each(['@revoked ', ''])(
    '核对期间其它窗口已更新记录，不覆盖或静默放行（%s）',
    async (marker) => {
      const latest = `${marker}${HOST} ssh-ed25519 ${GITHUB_KEY_BASE64}\n`
      const outcome = await verifyHostKey({
        knownHostsPath,
        host: HOST,
        port: PORT,
        hostKey: Buffer.from(OTHER_KEY_BASE64, 'base64'),
        askUser: async () => {
          await writeKnownHosts(knownHostsPath, latest)
          return 'accept'
        }
      })
      expect(outcome.permitted).toBe(false)
      expect(await readKnownHosts(knownHostsPath)).toBe(latest)
    }
  )

  it('@revoked 直接拒绝，不给用户"接受"的机会（不询问）', async () => {
    await writeKnownHosts(knownHostsPath, `@revoked ${HOST} ssh-ed25519 ${GITHUB_KEY_BASE64}\n`)
    const askUser = vi.fn(neverAsk)

    const outcome = await verifyHostKey({
      knownHostsPath,
      host: HOST,
      port: PORT,
      hostKey: Buffer.from(GITHUB_KEY_BASE64, 'base64'),
      askUser
    })

    expect(outcome.permitted).toBe(false)
    expect(outcome.reason).toContain('@revoked')
    expect(askUser).not.toHaveBeenCalled()
  })

  it('known_hosts 读取失败 → 按未知主机处理，仍然询问用户（不静默放行）', async () => {
    // 把目录本身当文件读，制造读取错误
    const warnings: string[] = []
    const askUser = vi.fn(async () => 'accept' as const)

    const outcome = await verifyHostKey({
      knownHostsPath: directory,
      host: HOST,
      port: PORT,
      hostKey: Buffer.from(GITHUB_KEY_BASE64, 'base64'),
      askUser,
      warn: (message) => warnings.push(message)
    })

    expect(askUser).toHaveBeenCalledTimes(1)
    expect(warnings.some((message) => message.includes('读取 known_hosts 失败'))).toBe(true)
    // 之后的写入也会失败，但用户已经接受，因此仍放行并如实报告
    expect(outcome.permitted).toBe(true)
    expect(outcome.saveError).toBeTruthy()
  })

  it('写入失败 → 尊重用户选择放行，但如实返回 saveError', async () => {
    // 用一个"父路径是文件"的位置，使 mkdir 必然失败
    const blocker = join(directory, 'blocker')
    await fs.writeFile(blocker, 'not a directory')

    const warnings: string[] = []
    const outcome = await verifyHostKey({
      knownHostsPath: join(blocker, 'known_hosts'),
      host: HOST,
      port: PORT,
      hostKey: Buffer.from(GITHUB_KEY_BASE64, 'base64'),
      askUser: async () => 'accept',
      warn: (message) => warnings.push(message)
    })

    expect(outcome.permitted).toBe(true)
    expect(outcome.saveError).toBeTruthy()
    expect(warnings.some((message) => message.includes('写入 known_hosts 失败'))).toBe(true)
  })
})
