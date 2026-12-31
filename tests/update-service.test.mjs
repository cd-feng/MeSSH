import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadWeb } from './load-web.mjs'

const { compareVersions, isAllowedUpdateUrl, selectReleaseAsset } = loadWeb('src/shared/update.ts')
const { UpdateService } = loadWeb('src/main/services/update.service.ts')
const { buildMacAppMenuTemplate } = loadWeb('src/main/menu-template.ts')

test('macOS 应用菜单在「关于」下方提供「检查更新…」与「设置…」并支持 Command+, 快捷键', () => {
  let checkCalled = 0
  let settingsCalled = 0
  const template = buildMacAppMenuTemplate({
    appName: 'MeSSH',
    isDev: false,
    onCheckUpdates: () => {
      checkCalled++
    },
    onOpenSettings: () => {
      settingsCalled++
    }
  })
  const appSubmenu = template[0].submenu
  assert.equal(appSubmenu[0].label, '关于 MeSSH')
  assert.equal(appSubmenu[1].label, '检查更新…')
  appSubmenu[1].click()
  assert.equal(checkCalled, 1)
  assert.equal(appSubmenu[2].type, 'separator')
  assert.equal(appSubmenu[3].label, '设置…')
  assert.equal(appSubmenu[3].accelerator, 'CmdOrCtrl+,')
  appSubmenu[3].click()
  assert.equal(settingsCalled, 1)
})

test('compareVersions 正确处理多位数补丁号与预发布版本', () => {
  assert.equal(compareVersions('v5.1.10', '5.1.9'), 1)
  assert.equal(compareVersions('5.1.9', '5.1.10'), -1)
  assert.equal(compareVersions('v5.2.0', '5.1.99'), 1)
  assert.equal(compareVersions('5.1.10', 'v5.1.10'), 0)
  assert.equal(compareVersions('5.1.10', '5.1.10-beta.1'), 1)
})

test('selectReleaseAsset 按平台与架构匹配 GitHub 官方安装包并拒绝非信任域名', () => {
  const assets = [
    {
      name: 'messh-5.2.0-arm64.dmg',
      browser_download_url:
        'https://github.com/cd-feng/MeSSH/releases/download/v5.2.0/messh-5.2.0-arm64.dmg',
      size: 150_000_000
    },
    {
      name: 'messh-5.2.0-x64.dmg',
      browser_download_url:
        'https://github.com/cd-feng/MeSSH/releases/download/v5.2.0/messh-5.2.0-x64.dmg',
      size: 155_000_000
    },
    {
      name: 'messh-5.2.0-setup.exe',
      browser_download_url:
        'https://github.com/cd-feng/MeSSH/releases/download/v5.2.0/messh-5.2.0-setup.exe',
      size: 135_000_000
    },
    {
      name: 'messh-5.2.0.AppImage',
      browser_download_url:
        'https://github.com/cd-feng/MeSSH/releases/download/v5.2.0/messh-5.2.0.AppImage',
      size: 140_000_000
    },
    {
      name: 'messh_5.2.0_amd64.deb',
      browser_download_url:
        'https://github.com/cd-feng/MeSSH/releases/download/v5.2.0/messh_5.2.0_amd64.deb',
      size: 115_000_000
    }
  ]

  assert.equal(selectReleaseAsset(assets, 'darwin', 'arm64')?.name, 'messh-5.2.0-arm64.dmg')
  assert.equal(selectReleaseAsset(assets, 'darwin', 'x64')?.name, 'messh-5.2.0-x64.dmg')
  assert.equal(selectReleaseAsset(assets, 'win32', 'x64')?.name, 'messh-5.2.0-setup.exe')
  assert.equal(selectReleaseAsset(assets, 'linux', 'x64')?.name, 'messh-5.2.0.AppImage')

  assert.equal(isAllowedUpdateUrl('https://evil.example.com/messh.dmg'), false)
  assert.equal(
    selectReleaseAsset(
      [
        {
          name: 'messh-5.2.0-arm64.dmg',
          browser_download_url: 'https://evil.example.com/messh-5.2.0-arm64.dmg'
        }
      ],
      'darwin',
      'arm64'
    ),
    undefined
  )
})

test('UpdateService 支持 ETag 缓存、跳过版本、安全重定向下载及同名文件避让', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'messh-update-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // 预先放一个同名文件验证不会覆盖用户已有文件
  writeFileSync(join(dir, 'messh-5.2.0-arm64.dmg'), 'existing')

  let skipped
  let calls = 0
  const fetchImpl = async (url, init) => {
    calls++
    if (String(url).includes('/releases/latest')) {
      if (init?.headers?.['If-None-Match'] === '"etag-520"') {
        return new Response(null, { status: 304 })
      }
      return new Response(
        JSON.stringify({
          tag_name: 'v5.2.0',
          name: 'MeSSH v5.2.0',
          body: '## 更新内容\n- 修复若干问题',
          html_url: 'https://github.com/cd-feng/MeSSH/releases/tag/v5.2.0',
          published_at: '2026-12-30T08:00:00Z',
          assets: [
            {
              name: 'messh-5.2.0-arm64.dmg',
              browser_download_url:
                'https://github.com/cd-feng/MeSSH/releases/download/v5.2.0/messh-5.2.0-arm64.dmg',
              size: 11
            }
          ]
        }),
        { status: 200, headers: { etag: '"etag-520"' } }
      )
    }
    if (String(url).startsWith('https://github.com/')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://objects.githubusercontent.com/file/messh-5.2.0-arm64.dmg' }
      })
    }
    return new Response('hello-messh', {
      status: 200,
      headers: { 'content-length': '11' }
    })
  }

  const service = new UpdateService({
    currentVersion: '5.1.10',
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl,
    getDownloadsDir: () => dir,
    isAutoCheckEnabled: () => true,
    getSkippedVersion: () => skipped,
    saveSkippedVersion: (v) => {
      skipped = v
    }
  })

  const first = await service.check(true)
  assert.equal(first.status, 'available')
  assert.equal(first.release?.version, '5.2.0')
  assert.equal(first.release?.asset?.name, 'messh-5.2.0-arm64.dmg')

  // 第二次检查命中 304 ETag
  const second = await service.check(false)
  assert.equal(second.status, 'available')
  assert.equal(calls, 2)

  service.skipVersion('v5.2.0')
  assert.equal(skipped, '5.2.0')
  assert.equal(service.getState().skippedVersion, '5.2.0')

  const downloaded = await service.download()
  assert.equal(downloaded.status, 'downloaded')
  assert.equal(downloaded.downloadedPath, join(dir, 'messh-5.2.0-arm64 (1).dmg'))
  assert.equal(readFileSync(downloaded.downloadedPath, 'utf8'), 'hello-messh')
  assert.equal(readFileSync(join(dir, 'messh-5.2.0-arm64.dmg'), 'utf8'), 'existing')
  assert.equal(existsSync(`${downloaded.downloadedPath}.messh-download`), false)
})

test('UpdateService 拒绝下载重定向到非 GitHub 域名', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'messh-update-evil-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const service = new UpdateService({
    currentVersion: '5.1.10',
    platform: 'win32',
    arch: 'x64',
    fetchImpl: async (url) => {
      if (String(url).includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v5.2.0',
            html_url: 'https://github.com/cd-feng/MeSSH/releases/tag/v5.2.0',
            assets: [
              {
                name: 'messh-5.2.0-setup.exe',
                browser_download_url:
                  'https://github.com/cd-feng/MeSSH/releases/download/v5.2.0/messh-5.2.0-setup.exe',
                size: 100
              }
            ]
          }),
          { status: 200 }
        )
      }
      return new Response(null, {
        status: 302,
        headers: { location: 'https://untrusted.example.org/payload.exe' }
      })
    },
    getDownloadsDir: () => dir,
    isAutoCheckEnabled: () => true,
    getSkippedVersion: () => undefined,
    saveSkippedVersion: () => {}
  })

  await service.check(true)
  const result = await service.download()
  assert.equal(result.status, 'available')
  assert.match(result.error ?? '', /不受信任/)
})

test('UpdateService 优先读取 latest.json 静态清单（支持 302 跳转，零 API 调用）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'messh-update-manifest-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const requested = []
  const service = new UpdateService({
    currentVersion: '5.1.14',
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl: async (url) => {
      const target = String(url)
      requested.push(target)
      if (target.endsWith('/releases/latest/download/latest.json')) {
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://release-assets.githubusercontent.com/assets/latest.json'
          }
        })
      }
      if (target.includes('release-assets.githubusercontent.com')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v5.1.16',
            name: 'MeSSH v5.1.16',
            body: '## 更新内容\n- 免限流清单检查',
            html_url: 'https://github.com/cd-feng/MeSSH/releases/tag/v5.1.16',
            published_at: '2026-12-31T02:00:00Z',
            assets: [
              {
                name: 'messh-5.1.16-arm64.dmg',
                browser_download_url:
                  'https://github.com/cd-feng/MeSSH/releases/download/v5.1.16/messh-5.1.16-arm64.dmg',
                size: 145_000_000
              }
            ]
          }),
          { status: 200 }
        )
      }
      assert.fail(`不应回退请求: ${target}`)
    },
    getDownloadsDir: () => dir,
    isAutoCheckEnabled: () => true,
    getSkippedVersion: () => undefined,
    saveSkippedVersion: () => {}
  })

  const state = await service.check(true)
  assert.equal(state.status, 'available')
  assert.equal(state.release?.version, '5.1.16')
  assert.equal(state.release?.asset?.name, 'messh-5.1.16-arm64.dmg')
  assert.equal(
    requested.some((u) => u.includes('api.github.com')),
    false
  )
})

test('UpdateService 在 latest.json 404 且 GitHub API 403 限流时自动降级到 Releases 网页跳转', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'messh-update-fallback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const service = new UpdateService({
    currentVersion: '5.1.14',
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl: async (url) => {
      const target = String(url)
      if (target.endsWith('/releases/latest/download/latest.json')) {
        return new Response(null, { status: 404 })
      }
      if (target.includes('api.github.com/repos/')) {
        return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 403
        })
      }
      if (target.endsWith('/releases/latest')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://github.com/cd-feng/MeSSH/releases/tag/v5.1.15' }
        })
      }
      if (target.endsWith('/releases/expanded_assets/v5.1.15')) {
        return new Response(
          `<ul>
            <li><a href="/cd-feng/MeSSH/releases/download/v5.1.15/messh-5.1.15-arm64.dmg">arm64</a></li>
            <li><a href="/cd-feng/MeSSH/releases/download/v5.1.15/messh-5.1.15-x64.dmg">x64</a></li>
          </ul>`,
          { status: 200, headers: { 'content-type': 'text/html' } }
        )
      }
      assert.fail(`意外请求: ${target}`)
    },
    getDownloadsDir: () => dir,
    isAutoCheckEnabled: () => true,
    getSkippedVersion: () => undefined,
    saveSkippedVersion: () => {}
  })

  const state = await service.check(true)
  assert.equal(state.status, 'available')
  assert.equal(state.release?.version, '5.1.15')
  assert.equal(
    state.release?.asset?.url,
    'https://github.com/cd-feng/MeSSH/releases/download/v5.1.15/messh-5.1.15-arm64.dmg'
  )
})
