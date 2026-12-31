/** 应用检查更新与安装包下载的跨进程契约及纯工具函数。 */

const UPDATE_REPO_OWNER = 'cd-feng'
const UPDATE_REPO_NAME = 'MeSSH'
export const UPDATE_REPO_URL = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}`
export const UPDATE_RELEASES_URL = `${UPDATE_REPO_URL}/releases`
export const UPDATE_LATEST_PAGE_URL = `${UPDATE_RELEASES_URL}/latest`
export const UPDATE_LATEST_MANIFEST_URL = `${UPDATE_RELEASES_URL}/latest/download/latest.json`
export const UPDATE_EXPANDED_ASSETS_BASE_URL = `${UPDATE_RELEASES_URL}/expanded_assets`
export const UPDATE_LATEST_API_URL = `https://api.github.com/repos/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/latest`

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloading'
  | 'downloaded'
  | 'error'

export interface UpdateAsset {
  name: string
  url: string
  size: number
}

export interface UpdateRelease {
  version: string
  tag: string
  title: string
  notes: string
  publishedAt?: string
  releaseUrl: string
  asset?: UpdateAsset
}

export interface UpdateProgress {
  received: number
  total: number
  percent: number
}

export interface UpdateState {
  status: UpdateStatus
  currentVersion: string
  checkedAt?: number
  release?: UpdateRelease
  skippedVersion?: string
  progress?: UpdateProgress
  downloadedPath?: string
  error?: string
  manual?: boolean
}

export interface UpdateApi {
  getState: () => Promise<UpdateState>
  check: () => Promise<UpdateState>
  download: () => Promise<UpdateState>
  cancelDownload: () => Promise<void>
  openDownloaded: () => Promise<boolean>
  revealDownloaded: () => Promise<void>
  openReleasePage: () => Promise<void>
  skipVersion: (version: string) => Promise<void>
  onState: (callback: (state: UpdateState) => void) => () => void
  onOpenModal: (callback: () => void) => () => void
}

export interface ReleaseAssetCandidate {
  name: string
  browser_download_url: string
  size?: number
}

const ALLOWED_UPDATE_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com'
])

/** 仅允许访问 GitHub 官方 HTTPS 域名，防止下载或跳转被重定向到不受信任的地址。 */
export function isAllowedUpdateUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase()
    return ALLOWED_UPDATE_HOSTS.has(host) || host.endsWith('.githubusercontent.com')
  } catch {
    return false
  }
}

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '')
}

function parseVersion(raw: string): { core: [number, number, number]; prerelease: string } | null {
  const cleaned = normalizeVersion(raw)
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned)
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ?? ''
  }
}

/** 语义化版本对比：a > b 返回 1，a < b 返回 -1，相等或不可解析返回 0。 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return 0
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] > right.core[i] ? 1 : -1
  }
  if (!left.prerelease && right.prerelease) return 1
  if (left.prerelease && !right.prerelease) return -1
  if (left.prerelease === right.prerelease) return 0
  return left.prerelease.localeCompare(right.prerelease, 'en', { numeric: true }) > 0 ? 1 : -1
}

function toAsset(candidate: ReleaseAssetCandidate | undefined): UpdateAsset | undefined {
  if (!candidate) return undefined
  if (!candidate.name || !isAllowedUpdateUrl(candidate.browser_download_url)) return undefined
  return {
    name: candidate.name,
    url: candidate.browser_download_url,
    size: typeof candidate.size === 'number' && candidate.size > 0 ? candidate.size : 0
  }
}

/** 按当前平台和 CPU 架构匹配对应的安装包附件。 */
export function selectReleaseAsset(
  assets: ReadonlyArray<ReleaseAssetCandidate>,
  platform: string,
  arch: string
): UpdateAsset | undefined {
  const valid = assets.filter(
    (item) =>
      typeof item?.name === 'string' &&
      typeof item?.browser_download_url === 'string' &&
      isAllowedUpdateUrl(item.browser_download_url)
  )
  const find = (predicate: (lowerName: string) => boolean): UpdateAsset | undefined =>
    toAsset(valid.find((item) => predicate(item.name.toLowerCase())))

  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return (
        find((name) => name.endsWith('-arm64.dmg')) ??
        find((name) => name.endsWith('.dmg') && !name.includes('x64') && !name.includes('intel'))
      )
    }
    return (
      find((name) => name.endsWith('-x64.dmg') || name.endsWith('-intel.dmg')) ??
      find((name) => name.endsWith('.dmg') && !name.includes('arm64'))
    )
  }

  if (platform === 'win32') {
    return (
      find((name) => name.endsWith('-setup.exe')) ??
      find((name) => name.endsWith('.exe') && !name.includes('blockmap'))
    )
  }

  if (platform === 'linux') {
    return find((name) => name.endsWith('.appimage')) ?? find((name) => name.endsWith('.deb'))
  }

  return undefined
}
