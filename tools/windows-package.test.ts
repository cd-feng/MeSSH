import { describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { packageWindows } from './package.mjs'

function fixture(test: (dir: string, out: string) => void): void {
  const base = realpathSync(tmpdir())
  const dir = mkdtempSync(join(base, 'messh-package-test-'))
  const out = join(dir, 'dist')
  mkdirSync(out)
  try {
    test(dir, out)
  } finally {
    if (dirname(realpathSync(dir)) === base && basename(dir).startsWith('messh-package-test-')) {
      rmSync(dir, { recursive: true, maxRetries: 3 })
    }
  }
}

function writeOutput(dir: string, version: string): void {
  const app = join(dir, 'win-unpacked')
  mkdirSync(join(app, 'resources'), { recursive: true })
  writeFileSync(join(app, 'MeSSH.exe'), version)
  writeFileSync(join(app, 'resources', 'app.asar'), version)
  writeFileSync(join(dir, 'messh-setup.exe'), version)
  writeFileSync(join(dir, 'latest.yml'), version)
}

describe('Windows 打包输出', () => {
  it('在临时目录构建，同卷改名保留原文件身份，并保留其他版本', () => {
    fixture((dir, out) => {
      writeOutput(out, 'old')
      writeFileSync(join(out, 'historical.exe'), 'keep')
      let staged = ''
      let inode = 0n
      packageWindows(
        out,
        (stage: string) => {
          staged = stage
          expect(dirname(stage)).toBe(dir)
          expect(stage).not.toBe(out)
          writeOutput(stage, 'new')
          inode = statSync(join(stage, 'messh-setup.exe'), { bigint: true }).ino
        },
        dir
      )
      expect(statSync(join(out, 'messh-setup.exe'), { bigint: true }).ino).toBe(inode)
      expect(readFileSync(join(out, 'win-unpacked', 'MeSSH.exe'), 'utf8')).toBe('new')
      expect(readFileSync(join(out, 'latest.yml'), 'utf8')).toBe('new')
      expect(readFileSync(join(out, 'historical.exe'), 'utf8')).toBe('keep')
      expect(existsSync(staged)).toBe(false)
    })
  })

  it('构建失败时保留原安装包和解包程序', () => {
    fixture((dir, out) => {
      writeOutput(out, 'old')
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        expect(() =>
          packageWindows(
            out,
            (stage: string) => {
              writeOutput(stage, 'partial')
              throw new Error('failed')
            },
            dir
          )
        ).toThrow('failed')
      } finally {
        log.mockRestore()
      }
      expect(readFileSync(join(out, 'messh-setup.exe'), 'utf8')).toBe('old')
      expect(readFileSync(join(out, 'win-unpacked', 'MeSSH.exe'), 'utf8')).toBe('old')
    })
  })

  it('不覆盖同名的非构建目录', () => {
    fixture((dir, out) => {
      const other = join(out, 'win-unpacked')
      mkdirSync(other)
      writeFileSync(join(other, 'personal.txt'), 'keep')
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        expect(() =>
          packageWindows(out, (stage: string) => writeOutput(stage, 'new'), dir)
        ).toThrow('无法识别')
      } finally {
        log.mockRestore()
      }
      expect(readFileSync(join(other, 'personal.txt'), 'utf8')).toBe('keep')
    })
  })
})
