/* eslint-disable @typescript-eslint/explicit-function-return-type -- 此脚本由 Node 直接运行，不能使用 TypeScript 类型标注。 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifests = ['package.json', 'package-lock.json']

/** Git 传输前已确定待推送的提交。先准备版本提交，普通推送交给 Actions 补齐。 */
function git(...args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  }).trim()
}

function versionAt(ref) {
  const read = (file) =>
    JSON.parse(
      ref
        ? git('show', ref + ':' + file)
        : readFileSync(new URL('../' + file, import.meta.url), 'utf8')
    )
  const { version } = read(manifests[0])
  const lock = read(manifests[1])
  if (
    !/^\d+\.\d+\.\d+$/.test(version) ||
    lock.version !== version ||
    lock.packages[''].version !== version
  )
    throw new Error('版本号必须为 x.y.z 且两份清单一致')
  return version
}

function alreadyBumped(before, after) {
  const old = versionAt(before)
  const current = versionAt(after)
  if (current.localeCompare(old, 'en', { numeric: true }) < 0)
    throw new Error('版本号低于远端，请先同步 main')
  return old !== current
}

function bump(source) {
  const old = versionAt('HEAD')
  const [major, minor, patch] = old.split('.')
  const next = [major, minor, Number(patch) + 1].join('.')
  execFileSync(
    process.execPath,
    [process.env.npm_execpath, 'version', 'patch', '--no-git-tag-version', '--ignore-scripts'],
    { cwd: root, stdio: 'inherit' }
  )
  if (versionAt() !== next) throw new Error('版本号写入异常，请检查两份清单')
  git(
    'commit',
    '--only',
    '-m',
    'chore: release v' + next,
    '-m',
    'MeSSH-Push: ' + source,
    '--',
    ...manifests
  )
}

function publish() {
  if (git('branch', '--show-current') !== 'main') throw new Error('自动发布仅适用于 main')
  if (git('status', '--porcelain', '--', ...manifests))
    throw new Error('请先提交两份版本清单的改动')
  const head = git('rev-parse', 'HEAD')
  if (process.argv[2] === '--github') {
    const { GITHUB_SHA: source, MESSH_BEFORE: before } = process.env
    if (![before, source].every((value) => /^[0-9a-f]{40}$/.test(value)))
      throw new Error('无效的推送事件')
    if (/^0+$/.test(before) || alreadyBumped(before, source)) {
      console.log('推送已指定版本 v' + versionAt(source))
      return
    }
    git('merge-base', '--is-ancestor', source, head)
    // 同一事件重跑时不重复发版。若之后已手工升级大版本，也遵循指定版本。
    if (
      git(
        'log',
        '-1',
        '--format=%H',
        '--fixed-strings',
        '--grep=MeSSH-Push: ' + source,
        source + '..HEAD'
      )
    )
      return
    if (
      versionAt(source).split('.').slice(0, 2).join('.') !==
      versionAt(head).split('.').slice(0, 2).join('.')
    )
      return
    bump(source)
  } else {
    git('fetch', '--no-tags', 'origin', 'main')
    const remote = git('rev-parse', 'FETCH_HEAD')
    if (remote === head) {
      console.log('main 已同步，保留 v' + versionAt(head))
      return
    }
    git('merge-base', '--is-ancestor', remote, head)
    if (!alreadyBumped(remote, head)) bump(head)
  }
  execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/main'], { cwd: root, stdio: 'inherit' })
  console.log('已推送 v' + versionAt('HEAD'))
}
publish()
