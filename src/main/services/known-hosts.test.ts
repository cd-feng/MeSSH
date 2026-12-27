import { createHmac } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  entryMatchesHost,
  fingerprintSha256,
  formatKnownHostsHost,
  hostPatternMatches,
  lookupHostKey,
  parseHostKeyBlob,
  parseKnownHosts,
  readKnownHosts,
  trustHostKey,
  upsertKnownHostsEntry,
  writeKnownHosts
} from './known-hosts'

/**
 * GitHub 公开的 ed25519 主机密钥与其官方公布的 SHA256 指纹。
 * 用作**外部已知答案**：如果这里的实现把哈希方式、填充或 base64 处理写错，就会与公布值不符。
 * 参考：GitHub 文档 "SSH key fingerprints"。
 */
const GITHUB_KEY_BASE64 = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
const GITHUB_FINGERPRINT = 'SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU'

/** 另一把 ed25519 公钥，仅用于制造"密钥不同"的场景 */
const OTHER_KEY_BASE64 = 'AAAAC3NzaC1lZDI1NTE5AAAAIB0Zq0e6dQnBq0Q0mHqXkUoQ3v2oQdQ0mQ0mQ0mQ0mQ0'

describe('parseHostKeyBlob', () => {
  it('从公钥块中取出算法名，并保持 base64 与 known_hosts 第三字段一致', () => {
    const blob = Buffer.from(GITHUB_KEY_BASE64, 'base64')
    const parsed = parseHostKeyBlob(blob)

    expect(parsed.keyType).toBe('ssh-ed25519')
    expect(parsed.keyBase64).toBe(GITHUB_KEY_BASE64)
  })

  it('结构异常时不抛错，仍给出 base64 以便继续比对', () => {
    for (const blob of [Buffer.alloc(0), Buffer.from([1, 2]), Buffer.from([0, 0, 0, 99, 97])]) {
      const parsed = parseHostKeyBlob(blob)
      expect(parsed.keyType).toBe('')
      expect(parsed.keyBase64).toBe(blob.toString('base64'))
    }
  })
})

describe('fingerprintSha256', () => {
  it('与 GitHub 官方公布的主机密钥指纹一致（外部已知答案）', () => {
    expect(fingerprintSha256(GITHUB_KEY_BASE64)).toBe(GITHUB_FINGERPRINT)
  })

  it('base64 无填充（与 ssh-keygen 输出格式一致）', () => {
    expect(fingerprintSha256(GITHUB_KEY_BASE64)).not.toContain('=')
  })

  it('不同密钥得到不同指纹', () => {
    expect(fingerprintSha256(OTHER_KEY_BASE64)).not.toBe(GITHUB_FINGERPRINT)
  })
})

describe('formatKnownHostsHost', () => {
  it('22 端口写裸主机名，其它端口写方括号形式', () => {
    expect(formatKnownHostsHost('Example.COM', 22)).toBe('example.com')
    expect(formatKnownHostsHost('example.com', 2222)).toBe('[example.com]:2222')
  })
})

describe('parseKnownHosts', () => {
  const content = [
    '# 注释行',
    '',
    'plain.example.com ssh-ed25519 AAAAKEY1',
    '[tunnel.example.com]:2222 ssh-rsa AAAAKEY2',
    '@revoked bad.example.com ssh-ed25519 AAAAKEY3',
    '@cert-authority ca.example.com ssh-ed25519 AAAAKEY4',
    'a.example.com,b.example.com ssh-ed25519 AAAAKEY5',
    'commented.example.com ssh-ed25519 AAAAKEY6 trailing comment',
    'broken-line',
    '   '
  ].join('\n')

  it('解析有效条目并跳过注释、空行与残缺行', () => {
    const entries = parseKnownHosts(content)

    expect(entries.map((entry) => entry.hostPatterns[0])).toEqual([
      'plain.example.com',
      '[tunnel.example.com]:2222',
      'bad.example.com',
      'ca.example.com',
      'a.example.com',
      'commented.example.com'
    ])
    expect(entries[1].keyType).toBe('ssh-rsa')
    expect(entries[3].marker).toBe('cert-authority')
    expect(entries[4].hostPatterns).toEqual(['a.example.com', 'b.example.com'])
    expect(entries[5].keyBase64).toBe('AAAAKEY6')
  })

  it('兼容 CRLF 行尾', () => {
    const entries = parseKnownHosts('crlf.example.com ssh-ed25519 AAAAKEY\r\n')

    expect(entries).toHaveLength(1)
    expect(entries[0].keyBase64).toBe('AAAAKEY')
  })
})

describe('hostPatternMatches', () => {
  it('精确匹配且大小写不敏感', () => {
    expect(hostPatternMatches('example.com', 'example.com')).toBe(true)
    expect(hostPatternMatches('Example.com', 'example.com')).toBe(true)
    expect(hostPatternMatches('example.com', 'other.com')).toBe(false)
  })

  it('支持 * 与 ? 通配符', () => {
    expect(hostPatternMatches('*.internal', 'db.internal')).toBe(true)
    expect(hostPatternMatches('*.internal', 'a.b.internal')).toBe(true)
    expect(hostPatternMatches('*.internal', 'internal')).toBe(false)
    expect(hostPatternMatches('db?.internal', 'db1.internal')).toBe(true)
    expect(hostPatternMatches('db?.internal', 'db12.internal')).toBe(false)
  })

  it('正则元字符按字面处理，不会被当作模式', () => {
    expect(hostPatternMatches('a.example.com', 'aXexample.com')).toBe(false)
  })

  it('识别 HashKnownHosts 生成的 |1|salt|hmac 条目', () => {
    const salt = Buffer.from('0123456789abcdef')
    const digest = createHmac('sha1', salt).update('hashed.example.com').digest()
    const hashed = `|1|${salt.toString('base64')}|${digest.toString('base64')}`

    expect(hostPatternMatches(hashed, 'hashed.example.com')).toBe(true)
    expect(hostPatternMatches(hashed, 'other.example.com')).toBe(false)
    expect(hostPatternMatches(hashed, '')).toBe(false)
  })
})

describe('entryMatchesHost', () => {
  it('任一取反模式命中则整条不适用', () => {
    const entry = parseKnownHosts('*.example.com,!bad.example.com ssh-ed25519 AAAAKEY')[0]

    expect(entryMatchesHost(entry, 'ok.example.com')).toBe(true)
    expect(entryMatchesHost(entry, 'bad.example.com')).toBe(false)
  })
})

describe('lookupHostKey', () => {
  const matching = `${GITHUB_KEY_BASE64}`

  it('同算法同密钥 → match（无需打扰用户）', () => {
    const entries = parseKnownHosts(`github.com ssh-ed25519 ${matching}`)

    expect(lookupHostKey(entries, 'github.com', 22, 'ssh-ed25519', matching)).toEqual({
      status: 'match'
    })
  })

  it('同算法但密钥不同 → changed，并带回旧密钥用于展示对比', () => {
    const entries = parseKnownHosts(`github.com ssh-ed25519 ${matching}`)
    const result = lookupHostKey(entries, 'github.com', 22, 'ssh-ed25519', OTHER_KEY_BASE64)

    expect(result.status).toBe('changed')
    expect(result.previousKeyBase64).toBe(matching)
  })

  it('服务器新增算法（已有 rsa、来的是 ed25519）→ unknown，不误报变更', () => {
    const entries = parseKnownHosts(`github.com ssh-rsa ${matching}`)

    expect(lookupHostKey(entries, 'github.com', 22, 'ssh-ed25519', OTHER_KEY_BASE64)).toEqual({
      status: 'unknown',
      previousKeyType: 'ssh-rsa',
      previousKeyBase64: matching
    })
  })

  it('@revoked 优先于一切，即使密钥一致也拒绝', () => {
    const entries = parseKnownHosts(
      [
        `@revoked bad.example.com ssh-ed25519 ${matching}`,
        `bad.example.com ssh-ed25519 ${matching}`
      ].join('\n')
    )

    expect(lookupHostKey(entries, 'bad.example.com', 22, 'ssh-ed25519', matching)).toEqual({
      status: 'revoked'
    })
  })

  it('@cert-authority 不当作已信任（本应用不做证书校验）', () => {
    const entries = parseKnownHosts(`@cert-authority ca.example.com ssh-ed25519 ${matching}`)

    expect(lookupHostKey(entries, 'ca.example.com', 22, 'ssh-ed25519', matching)).toEqual({
      status: 'unknown'
    })
  })

  it('非 22 端口只认同端口下的条目', () => {
    const entries = parseKnownHosts(`[github.com]:2222 ssh-ed25519 ${matching}`)

    expect(lookupHostKey(entries, 'github.com', 2222, 'ssh-ed25519', matching).status).toBe('match')
    expect(lookupHostKey(entries, 'github.com', 22, 'ssh-ed25519', matching).status).toBe('unknown')
  })

  it('通配符条目同样参与信任判定', () => {
    const entries = parseKnownHosts(`*.internal ssh-ed25519 ${matching}`)

    expect(lookupHostKey(entries, 'db.internal', 22, 'ssh-ed25519', matching).status).toBe('match')
    expect(lookupHostKey(entries, 'db.internal', 22, 'ssh-ed25519', OTHER_KEY_BASE64).status).toBe(
      'changed'
    )
  })

  it('hashed 条目参与信任判定', () => {
    const salt = Buffer.from('fedcba9876543210')
    const digest = createHmac('sha1', salt).update('secret.example.com').digest()
    const entries = parseKnownHosts(
      `|1|${salt.toString('base64')}|${digest.toString('base64')} ssh-ed25519 ${matching}`
    )

    expect(lookupHostKey(entries, 'secret.example.com', 22, 'ssh-ed25519', matching).status).toBe(
      'match'
    )
    expect(
      lookupHostKey(entries, 'secret.example.com', 22, 'ssh-ed25519', OTHER_KEY_BASE64).status
    ).toBe('changed')
    expect(lookupHostKey(entries, 'other.example.com', 22, 'ssh-ed25519', matching).status).toBe(
      'unknown'
    )
  })
})

describe('upsertKnownHostsEntry', () => {
  it('重置信任时保留通配符覆盖的其它主机、排除规则和特殊标记', () => {
    const kept = [
      '@cert-authority *.example ssh-ed25519 CA',
      '@revoked elsewhere.example ssh-ed25519 REVOKED',
      '!one.example,*.example ssh-ed25519 SKIP'
    ]
    const content = [...kept, '*.example ssh-ed25519 OLD'].join('\n')
    const updated = upsertKnownHostsEntry(content, 'one.example', 22, 'ssh-ed25519', 'NEW')
    expect(updated).toContain(kept.join('\n'))
    const entries = parseKnownHosts(updated)
    expect(lookupHostKey(entries, 'one.example', 22, 'ssh-ed25519', 'OLD').status).toBe('changed')
    expect(lookupHostKey(entries, 'two.example', 22, 'ssh-ed25519', 'OLD').status).toBe('match')
  })

  it('全新主机追加一行', () => {
    const result = upsertKnownHostsEntry('', 'new.example.com', 22, 'ssh-ed25519', 'KEYA')

    expect(result).toBe('new.example.com ssh-ed25519 KEYA\n')
  })

  it('密钥变更时覆盖同算法旧记录，不留下互相冲突的两行', () => {
    const content = `example.com ssh-ed25519 KEYOLD\nexample.com ssh-rsa RSARSA\n`
    const result = upsertKnownHostsEntry(content, 'example.com', 22, 'ssh-ed25519', 'KEYNEW')

    expect(result).toContain('example.com ssh-ed25519 KEYNEW')
    expect(result).not.toContain('KEYOLD')
    // 其它算法的信任必须保留
    expect(result).toContain('example.com ssh-rsa RSARSA')
    expect(result.split('\n').filter(Boolean)).toHaveLength(2)
  })

  it('多主机共用一行时只摘掉目标主机，保留其余主机的信任', () => {
    const content = 'a.example.com,b.example.com ssh-ed25519 KEYOLD\n'
    const result = upsertKnownHostsEntry(content, 'a.example.com', 22, 'ssh-ed25519', 'KEYNEW')

    // 原共用行被拆开：b 仍指向旧密钥（它的信任不该被牵连），a 指向新密钥
    expect(result).not.toContain('a.example.com,b.example.com')
    expect(result).toContain('b.example.com ssh-ed25519 KEYOLD')
    expect(result).toContain('a.example.com ssh-ed25519 KEYNEW')
    expect(result).not.toContain('a.example.com ssh-ed25519 KEYOLD')
  })

  it('非 22 端口使用方括号形式写入，且不影响同主机的 22 端口记录', () => {
    const content = 'example.com ssh-ed25519 KEY22\n'
    const result = upsertKnownHostsEntry(content, 'example.com', 2222, 'ssh-ed25519', 'KEY2222')

    expect(result).toContain('example.com ssh-ed25519 KEY22')
    expect(result).toContain('[example.com]:2222 ssh-ed25519 KEY2222')
  })

  it('保留注释行，且不为空文件插入多余空行', () => {
    const result = upsertKnownHostsEntry(
      '# 我的主机\n',
      'new.example.com',
      22,
      'ssh-ed25519',
      'KEYA'
    )

    expect(result).toBe('# 我的主机\nnew.example.com ssh-ed25519 KEYA\n')
  })

  it('覆盖 hashed 旧记录（密钥变更场景）', () => {
    const salt = Buffer.from('0123456789abcdef')
    const digest = createHmac('sha1', salt).update('secret.example.com').digest()
    const hashed = `|1|${salt.toString('base64')}|${digest.toString('base64')}`
    const content = `${hashed} ssh-ed25519 KEYOLD\n`

    const result = upsertKnownHostsEntry(content, 'secret.example.com', 22, 'ssh-ed25519', 'KEYNEW')

    expect(result).not.toContain('KEYOLD')
    expect(result).toBe('secret.example.com ssh-ed25519 KEYNEW\n')
  })
})

describe('known_hosts 读写', () => {
  let directory: string
  let filePath: string

  beforeAll(async () => {
    directory = await fs.mkdtemp(join(process.cwd(), '.known-hosts-test-'))
    filePath = join(directory, 'known_hosts')
  })

  afterAll(async () => {
    await fs.rm(directory, { recursive: true, force: true })
  })

  it('文件不存在时返回空串（首次使用属正常情况）', async () => {
    expect(await readKnownHosts(filePath)).toBe('')
  })

  // Windows stat 只反映只读属性，不表示 NTFS ACL。仍验证真实写入、请求的权限和重写行为。
  it.runIf(process.platform === 'win32')(
    'Windows 新建时请求 0600，重写时沿用已有模式并替换内容',
    async () => {
      const chmod = vi.spyOn(fs, 'chmod')
      try {
        await writeKnownHosts(filePath, 'example.com ssh-ed25519 KEYA\n')
        expect(chmod).toHaveBeenCalledWith(expect.stringMatching(/\.tmp$/), 0o600)
        const existing = (await fs.stat(filePath)).mode & 0o777
        await writeKnownHosts(filePath, 'example.com ssh-ed25519 KEYB\n')
        expect(chmod).toHaveBeenLastCalledWith(expect.stringMatching(/\.tmp$/), existing)
        expect((await fs.stat(filePath)).mode & 0o777).toBe(existing)
        expect(await readKnownHosts(filePath)).toBe('example.com ssh-ed25519 KEYB\n')
      } finally {
        chmod.mockRestore()
      }
    }
  )

  it.skipIf(process.platform === 'win32')('写入后权限为 0600，且不会因为重写而放宽', async () => {
    await writeKnownHosts(filePath, 'example.com ssh-ed25519 KEYA\n')

    const stats = await fs.stat(filePath)
    expect(stats.mode & 0o777).toBe(0o600)

    await fs.chmod(filePath, 0o644)
    await writeKnownHosts(filePath, 'example.com ssh-ed25519 KEYB\n')
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o644)
  })

  it('trustHostKey 完成"读取 → 合并 → 写回"，同算法只保留最新密钥', async () => {
    await writeKnownHosts(filePath, 'example.com ssh-ed25519 KEYOLD\n')
    await trustHostKey(filePath, 'example.com', 22, 'ssh-ed25519', 'KEYNEW')

    const content = await readKnownHosts(filePath)
    expect(content).toContain('KEYNEW')
    expect(content).not.toContain('KEYOLD')
  })

  it('不留下临时文件', async () => {
    const leftovers = (await fs.readdir(directory)).filter((name) => name.includes('.tmp'))

    expect(leftovers).toEqual([])
  })

  it('并行确认不同主机时保留两份信任', async () => {
    const path = join(directory, 'two-windows')
    await Promise.all([
      trustHostKey(path, 'first.example', 22, 'ssh-ed25519', 'FIRST'),
      trustHostKey(path, 'second.example', 22, 'ssh-ed25519', 'SECOND')
    ])
    const content = await readKnownHosts(path)
    expect(content).toContain('first.example ssh-ed25519 FIRST')
    expect(content).toContain('second.example ssh-ed25519 SECOND')
  })
})
