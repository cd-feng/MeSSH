import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  readFileSync,
  rmSync,
  writeFileSync,
  realpathSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename, dirname, resolve } from 'node:path'
import { expect, it } from 'vitest'

// 全程只操作一次性的本地 bare 仓库。清除父进程可能传下来的 Git 工作区定位。
it('每批推送只升级一次，两份清单一致，显式升级及重试不重复升号', () => {
  const temp = realpathSync(tmpdir())
  const root = mkdtempSync(join(temp, 'messh-push-'))
  const work = join(root, 'work')
  const origin = join(root, 'origin.git')
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig'),
    GIT_ALLOW_PROTOCOL: 'file'
  }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'])
    delete (env as NodeJS.ProcessEnv)[key]
  const npm = process.env.npm_execpath
  if (!npm) throw new Error('请用 npm test 运行此测试')
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: work, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  const push = (event?: { before: string; after: string }, fail = false): void => {
    const result = spawnSync(
      process.execPath,
      [npm, '--ignore-scripts', 'run', 'push', ...(event ? ['--', '--github'] : [])],
      {
        cwd: work,
        env: { ...env, GITHUB_SHA: event?.after, MESSH_BEFORE: event?.before },
        encoding: 'utf8'
      }
    )
    expect(result.status === 0, result.stdout + result.stderr).toBe(!fail)
  }
  const change = (name: string): string => {
    writeFileSync(join(work, 'demo.txt'), name)
    git('add', 'demo.txt')
    git('commit', '-m', name)
    return git('rev-parse', 'HEAD')
  }
  function verify(expected: string): void {
    const pkg = JSON.parse(git('--git-dir=' + origin, 'show', 'main:package.json'))
    const lock = JSON.parse(git('--git-dir=' + origin, 'show', 'main:package-lock.json'))
    expect([pkg.version, lock.version, lock.packages[''].version]).toEqual([
      expected,
      expected,
      expected
    ])
    expect(git('tag', '--list')).toBe('')
  }
  try {
    mkdirSync(join(work, 'tools'), { recursive: true })
    copyFileSync(resolve('tools/push.mjs'), join(work, 'tools', 'push.mjs'))
    const setVersion = (version: string): void => {
      const { scripts } = JSON.parse(readFileSync(resolve('package.json'), 'utf8'))
      const manifest = { name: 'fixture', version, scripts: { push: scripts.push } }
      writeFileSync(join(work, 'package.json'), JSON.stringify(manifest, null, 2))
      writeFileSync(
        join(work, 'package-lock.json'),
        JSON.stringify(
          {
            name: 'fixture',
            version,
            lockfileVersion: 3,
            packages: { '': { name: 'fixture', version } }
          },
          null,
          2
        )
      )
      git('add', 'package.json', 'package-lock.json')
    }
    git('init', '-b', 'main')
    git('config', 'user.name', 'MeSSH Test')
    git('config', 'user.email', 'fixture@example.invalid')
    git('init', '--bare', '-b', 'main', origin)
    git('remote', 'add', 'origin', origin)
    setVersion('4.2.2')
    const before = change('base')
    git('push', 'origin', 'main')
    setVersion('5.0.0')
    const release = change('manual')
    push()
    push({ before, after: release })
    verify('5.0.0')
    change('one')
    change('two')
    git('config', 'remote.origin.pushurl', join(root, 'unavailable.git'))
    push(undefined, true)
    expect(JSON.parse(git('show', 'HEAD:package.json')).version).toBe('5.0.1')
    git('config', '--unset', 'remote.origin.pushurl')
    push()
    push()
    verify('5.0.1')
    const prev = git('rev-parse', 'HEAD')
    const after = change('regular git push')
    git('push', 'origin', 'main')
    push({ before: prev, after })
    push({ before: prev, after })
    verify('5.0.2')
  } finally {
    if (dirname(realpathSync(root)) === temp && basename(root).startsWith('messh-push-'))
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30000)
