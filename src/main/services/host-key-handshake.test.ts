import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { Client, Server, utils } from 'ssh2'
import { generateVerifiedPair } from './public-key'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { verifyHostKey, type HostKeyPromptInfo } from './host-key-verification'
import { fingerprintSha256, readKnownHosts } from './known-hosts'

/**
 * 用真实 SSH 握手验证主机密钥链路。
 *
 * 前面的单测都基于固定的公钥 blob；这里用 ssh2 起一个本地服务端跑真实 KEX，
 * 确认「线上流量里的主机公钥 → 解析 → 指纹 → 写入 known_hosts」整条链路成立。
 * 只监听 127.0.0.1 的随机端口。
 */
describe('主机密钥验证（真实握手）', () => {
  let directory: string
  let knownHostsPath: string
  let server: Server
  let port: number
  let hostKey: { private: string; public: string }

  beforeAll(async () => {
    directory = await fs.mkdtemp(join(process.cwd(), '.host-key-e2e-'))
    knownHostsPath = join(directory, 'known_hosts')

    hostKey = generateVerifiedPair('ED25519')

    server = new Server({ hostKeys: [hostKey.private] }, (client) => {
      // 主机密钥校验发生在认证之前，这里直接拒绝认证即可
      client.on('authentication', (ctx) => ctx.reject())
      client.on('error', () => undefined)
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        port = typeof address === 'object' && address ? address.port : 0
        resolve()
      })
    })
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await fs.rm(directory, { recursive: true, force: true })
  })

  /** 用服务端公钥独立算出期望指纹，作为交叉校验 */
  function expectedFingerprint(): string {
    const parsed = utils.parseKey(hostKey.public)
    if (!parsed || Array.isArray(parsed) || !('getPublicSSH' in parsed)) {
      throw new Error('无法解析服务端公钥')
    }
    return fingerprintSha256(parsed.getPublicSSH().toString('base64'))
  }

  /** 发起一次连接，把握手给出的主机公钥交给被测逻辑处理 */
  function connect(askUser: (prompt: HostKeyPromptInfo) => Promise<'accept' | 'reject'>): {
    done: Promise<void>
    prompts: HostKeyPromptInfo[]
    warnings: string[]
  } {
    const prompts: HostKeyPromptInfo[] = []
    const warnings: string[] = []

    const client = new Client()
    const done = new Promise<void>((resolve) => {
      client
        .on('ready', () => {
          client.end()
          resolve()
        })
        .on('error', () => resolve())
        .on('close', () => resolve())
        .connect({
          host: '127.0.0.1',
          port,
          username: 'tester',
          password: 'irrelevant',
          readyTimeout: 5000,
          hostVerifier: (key: Buffer, verify: (permitted: boolean) => void): void => {
            void verifyHostKey({
              knownHostsPath,
              host: '127.0.0.1',
              port,
              hostKey: key,
              askUser: async (prompt) => {
                prompts.push(prompt)
                return askUser(prompt)
              },
              warn: (message) => warnings.push(message)
            }).then((outcome) => verify(outcome.permitted))
          }
        })
    })

    return { done, prompts, warnings }
  }

  it('首次连接：提示的指纹与用服务端公钥独立算出的指纹一致', async () => {
    const { done, prompts } = connect(async () => 'accept')
    await done

    expect(prompts).toHaveLength(1)
    expect(prompts[0].status).toBe('unknown')
    expect(prompts[0].keyType).toBe('ssh-ed25519')
    expect(prompts[0].fingerprint).toBe(expectedFingerprint())
    expect(prompts[0].fingerprint.startsWith('SHA256:')).toBe(true)
  })

  it('接受后写入标准 known_hosts 条目（非 22 端口用方括号形式）', async () => {
    const content = await readKnownHosts(knownHostsPath)

    // 服务端监听随机端口，按 OpenSSH 规范必须写成 [host]:port
    expect(content).toMatch(
      new RegExp(`^\\[127\\.0\\.0\\.1\\]:${port} ssh-ed25519 [A-Za-z0-9+/=]+\\n$`)
    )
  })

  it('第二次连接命中已知条目：直接放行，不再询问用户', async () => {
    let asked = false
    const { done, prompts } = connect(async () => {
      asked = true
      return 'accept'
    })
    await done

    expect(asked).toBe(false)
    expect(prompts).toHaveLength(0)
  })

  it('拒绝时握手被中止，且不写入信任记录', async () => {
    const freshPath = join(directory, 'known_hosts-reject')
    const original = knownHostsPath
    knownHostsPath = freshPath

    try {
      const client = new Client()
      const result = await new Promise<string>((resolve) => {
        client
          .on('ready', () => {
            client.end()
            resolve('ready')
          })
          .on('error', (err) => resolve(err.message))
          .connect({
            host: '127.0.0.1',
            port,
            username: 'tester',
            password: 'irrelevant',
            readyTimeout: 5000,
            hostVerifier: (key: Buffer, verify: (permitted: boolean) => void): void => {
              void verifyHostKey({
                knownHostsPath: freshPath,
                host: '127.0.0.1',
                port,
                hostKey: key,
                askUser: async () => 'reject'
              }).then((outcome) => verify(outcome.permitted))
            }
          })
      })

      expect(result).not.toBe('ready')
      expect(await readKnownHosts(freshPath)).toBe('')
    } finally {
      knownHostsPath = original
    }
  })
})
