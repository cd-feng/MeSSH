/* eslint-disable @typescript-eslint/explicit-function-return-type -- 使用 Node 直接运行的构建入口。 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync
} from 'node:fs'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))
const builder = require.resolve('electron-builder/cli.js')

function runBuilder(args) {
  execFileSync(process.execPath, [builder, ...args], { cwd: root, stdio: 'inherit' })
}

// 只替换 electron-builder 的解包产物，保留 dist 中的其他版本和用户文件。
function publishDirectory(source, target, stage) {
  const name = basename(target)
  if (!/^win(?:-(?:x64|arm64))?-unpacked$/.test(name) || lstatSync(source).isSymbolicLink()) {
    throw new Error('意外的打包目录：' + source)
  }
  if (!existsSync(target)) return renameSync(source, target)
  if (lstatSync(target).isSymbolicLink() || !statSync(target).isDirectory()) {
    throw new Error('无法替换链接或普通文件：' + target)
  }
  if (
    readdirSync(target).length &&
    (!existsSync(join(target, 'MeSSH.exe')) || !existsSync(join(target, 'resources', 'app.asar')))
  ) {
    throw new Error('请先移走无法识别的旧解包目录：' + target)
  }
  const previous = join(stage, 'previous-' + name)
  renameSync(target, previous)
  try {
    renameSync(source, target)
  } catch (error) {
    renameSync(previous, target)
    throw error
  }
  if (realpathSync(previous) !== previous || dirname(previous) !== stage) {
    throw new Error('旧解包目录不在预期的暂存位置')
  }
  rmSync(previous, { recursive: true, maxRetries: 3 })
}

/** Windows 在用户临时目录生成整套文件，再在同卷内发布，防止源目录的低完整性标记传给安装器。 */
export function packageWindows(output, build, temp = tmpdir()) {
  mkdirSync(output, { recursive: true })
  const destination = realpathSync(output)
  const base = realpathSync(temp)
  if (statSync(destination).dev !== statSync(base).dev) {
    // 跨卷不能原子改名，使用 electron-builder 的常规输出路径。
    return build(destination)
  }
  const stage = mkdtempSync(join(base, 'messh-build-'))
  try {
    build(stage)
    const entries = readdirSync(stage, { withFileTypes: true })
    for (const entry of entries.filter((item) => item.isDirectory())) {
      publishDirectory(join(stage, entry.name), join(destination, entry.name), stage)
    }
    for (const entry of entries.filter((item) => item.isFile())) {
      renameSync(join(stage, entry.name), join(destination, entry.name))
    }
    rmdirSync(stage)
    console.log('Windows 打包完成：' + destination)
  } catch (error) {
    console.error('构建未完成，暂存文件保留在：' + stage)
    throw error
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const customOutput = args.some((arg) => /^--?(?:c|config)\.directories\.output(?:=|$)/.test(arg))
  if (
    process.platform === 'win32' &&
    !customOutput &&
    !args.includes('--mac') &&
    !args.includes('--linux')
  ) {
    packageWindows(join(root, 'dist'), (dir) =>
      runBuilder([...args, '-c.directories.output=' + dir])
    )
  } else {
    runBuilder(args)
  }
}
