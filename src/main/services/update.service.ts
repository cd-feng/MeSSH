import { createWriteStream, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { Readable } from 'node:stream'
import {
  UPDATE_EXPANDED_ASSETS_BASE_URL,
  UPDATE_LATEST_API_URL,
  UPDATE_LATEST_MANIFEST_URL,
  UPDATE_LATEST_PAGE_URL,
  UPDATE_RELEASES_URL,
  compareVersions,
  isAllowedUpdateUrl,
  normalizeVersion,
  selectReleaseAsset,
  type ReleaseAssetCandidate,
  type UpdateRelease,
  type UpdateState
} from '../../shared/update'

const INITIAL_CHECK_DELAY_MS = 15_000
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const METADATA_TIMEOUT_MS = 15_000
const PROGRESS_THROTTLE_MS = 120
const MAX_REDIRECTS = 5

interface GitHubReleasePayload {
  tag_name?: unknown
  name?: unknown
  body?: unknown
  html_url?: unknown
  published_at?: unknown
  draft?: unknown
  prerelease?: unknown
  assets?: unknown
}

export interface UpdateServiceDeps {
  currentVersion: string
  platform?: string
  arch?: string
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>
  getDownloadsDir: () => string
  isAutoCheckEnabled: () => boolean
  getSkippedVersion: () => string | undefined
  saveSkippedVersion: (version: string | undefined) => void
  onStateChange?: (state: UpdateState) => void
}

function sanitizeFileName(raw: string): string {
  const base = basename(raw).replace(/[^\w.-]/g, '_')
  return base && base !== '.' && base !== '..' ? base : 'messh-update'
}

function allocateDownloadPath(dir: string, fileName: string): string {
  const safe = sanitizeFileName(fileName)
  const ext = extname(safe)
  const stem = ext ? safe.slice(0, -ext.length) : safe
  let candidate = join(dir, safe)
  let index = 1
  while (existsSync(candidate) && index < 1000) {
    candidate = join(dir, `${stem} (${index})${ext}`)
    index++
  }
  return candidate
}

function formatFetchError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return '检查更新超时，请稍后重试'
    return error.message || '网络请求失败'
  }
  return '网络请求失败'
}

/**
 * 轻量更新服务：定时或手动查询 GitHub Releases，匹配当前平台安装包并支持应用内流式下载。
 * 所有网络请求通过注入的 fetch（默认 Electron net.fetch）自动跟随系统代理。
 */
export class UpdateService {
  private state: UpdateState
  private checkPromise?: Promise<UpdateState>
  private checkManual = false
  private downloadPromise?: Promise<UpdateState>
  private downloadAbort?: AbortController
  private initialTimer?: NodeJS.Timeout
  private intervalTimer?: NodeJS.Timeout
  private lastEtag?: string
  private lastRelease?: UpdateRelease
  private disposed = false

  constructor(private readonly deps: UpdateServiceDeps) {
    this.state = {
      status: 'idle',
      currentVersion: normalizeVersion(deps.currentVersion),
      skippedVersion: deps.getSkippedVersion()
    }
  }

  getState(): UpdateState {
    return this.state
  }

  startSchedule(): void {
    if (this.disposed || this.initialTimer || this.intervalTimer) return
    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined
      if (!this.disposed && this.deps.isAutoCheckEnabled()) {
        void this.check(false)
      }
    }, INITIAL_CHECK_DELAY_MS)
    this.intervalTimer = setInterval(() => {
      if (!this.disposed && this.deps.isAutoCheckEnabled()) {
        void this.check(false)
      }
    }, CHECK_INTERVAL_MS)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.initialTimer) clearTimeout(this.initialTimer)
    if (this.intervalTimer) clearInterval(this.intervalTimer)
    this.initialTimer = undefined
    this.intervalTimer = undefined
    this.downloadAbort?.abort()
    this.downloadAbort = undefined
  }

  private setState(next: UpdateState): UpdateState {
    this.state = next
    if (!this.disposed) this.deps.onStateChange?.(next)
    return next
  }

  async check(manual = true): Promise<UpdateState> {
    if (this.disposed) return this.state
    // 下载中或已就绪时，静默定时检查不打断当前下载态。
    if (!manual && (this.state.status === 'downloading' || this.state.status === 'downloaded')) {
      return this.state
    }
    if (this.downloadPromise) return this.state
    if (this.checkPromise) {
      if (manual) this.checkManual = true
      return this.checkPromise
    }

    this.checkManual = manual
    const skippedVersion = this.deps.getSkippedVersion()
    if (manual) {
      this.setState({
        ...this.state,
        status: 'checking',
        skippedVersion,
        error: undefined,
        manual: true
      })
    }

    const task = this.runCheck(skippedVersion).finally(() => {
      if (this.checkPromise === task) this.checkPromise = undefined
      this.checkManual = false
    })
    this.checkPromise = task
    return task
  }

  private parseReleasePayload(payload: GitHubReleasePayload): UpdateRelease | null {
    if (payload.draft === true || payload.prerelease === true) return null
    const tag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : ''
    const version = normalizeVersion(tag)
    if (!version) throw new Error('未能解析最新版本号')

    const rawUrl = typeof payload.html_url === 'string' ? payload.html_url : UPDATE_RELEASES_URL
    const releaseUrl = isAllowedUpdateUrl(rawUrl) ? rawUrl : UPDATE_RELEASES_URL
    const rawAssets = Array.isArray(payload.assets)
      ? (payload.assets as ReleaseAssetCandidate[])
      : []
    const asset = selectReleaseAsset(
      rawAssets,
      this.deps.platform ?? process.platform,
      this.deps.arch ?? process.arch
    )
    return {
      version,
      tag,
      title:
        typeof payload.name === 'string' && payload.name.trim()
          ? payload.name.trim()
          : `MeSSH ${tag}`,
      notes: typeof payload.body === 'string' ? payload.body.trim() : '',
      ...(typeof payload.published_at === 'string' ? { publishedAt: payload.published_at } : {}),
      releaseUrl,
      ...(asset ? { asset } : {})
    }
  }

  /**
   * 绕过 api.github.com 60 次/小时未认证限流：
   * 通过 github.com/releases/latest 的 302 跳转获取最新 tag，再从 expanded_assets 页面解析安装包链接。
   */
  private async fetchReleaseViaWeb(signal: AbortSignal): Promise<UpdateRelease | null> {
    const headers = { 'User-Agent': `MeSSH/${this.state.currentVersion}` }
    const redirectRes = await this.deps.fetchImpl(UPDATE_LATEST_PAGE_URL, {
      headers,
      redirect: 'manual',
      signal
    })
    if (redirectRes.status === 404) return null
    if (redirectRes.status < 300 || redirectRes.status >= 400) {
      throw new Error(`检查更新失败（HTTP ${redirectRes.status}）`)
    }
    const location = redirectRes.headers.get('location')
    if (!location) throw new Error('未能获取最新版本跳转地址')
    const targetUrl = new URL(location, UPDATE_LATEST_PAGE_URL).href
    if (!isAllowedUpdateUrl(targetUrl)) throw new Error('更新页面地址不受信任')

    const tagMatch = /\/releases\/tag\/([^/?#]+)/.exec(targetUrl)
    if (!tagMatch) return null
    const tag = decodeURIComponent(tagMatch[1])
    const version = normalizeVersion(tag)
    if (!version) throw new Error('未能解析最新版本号')

    const assets: ReleaseAssetCandidate[] = []
    try {
      const assetsUrl = `${UPDATE_EXPANDED_ASSETS_BASE_URL}/${encodeURIComponent(tag)}`
      const assetsRes = await this.fetchWithSafeRedirects(assetsUrl, signal)
      if (assetsRes.ok) {
        const html = await assetsRes.text()
        const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const linkRe = new RegExp(
          `href="(/[^"]+/releases/download/(?:${escapedTag}|${encodeURIComponent(tag)})/([^"?#]+))"`,
          'g'
        )
        const seen = new Set<string>()
        for (const match of html.matchAll(linkRe)) {
          const fullUrl = new URL(match[1], 'https://github.com').href
          if (!isAllowedUpdateUrl(fullUrl) || seen.has(fullUrl)) continue
          seen.add(fullUrl)
          const name = decodeURIComponent(match[2])
          assets.push({ name, browser_download_url: fullUrl })
        }
      }
    } catch {
      // 附件列表获取失败时仍保留版本提示与 Releases 页面跳转入口
    }

    const asset = selectReleaseAsset(
      assets,
      this.deps.platform ?? process.platform,
      this.deps.arch ?? process.arch
    )
    return {
      version,
      tag,
      title: `MeSSH ${tag}`,
      notes: '已通过 GitHub Releases 页面检测到新版本，可点击「前往 Releases」查看完整更新日志。',
      releaseUrl: targetUrl,
      ...(asset ? { asset } : {})
    }
  }

  private async runCheck(skippedVersion?: string): Promise<UpdateState> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), METADATA_TIMEOUT_MS)
    try {
      // 1. 优先读取随 Release 发布的 latest.json（走 GitHub 静态下载链路，无 60 次/小时 API 限流）
      const manifestHeaders: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': `MeSSH/${this.state.currentVersion}`
      }
      if (this.lastEtag) manifestHeaders['If-None-Match'] = this.lastEtag

      const manifestRes = await this.fetchWithSafeRedirects(
        UPDATE_LATEST_MANIFEST_URL,
        controller.signal,
        manifestHeaders
      )
      if (manifestRes.status === 304 && this.lastRelease) {
        return this.applyRelease(this.lastRelease, this.checkManual, skippedVersion)
      }
      if (manifestRes.ok) {
        const etag = manifestRes.headers.get('etag')
        if (etag) this.lastEtag = etag
        const payload = (await manifestRes.json()) as GitHubReleasePayload
        const release = this.parseReleasePayload(payload)
        if (!release) {
          return this.setState({
            status: 'up-to-date',
            currentVersion: this.state.currentVersion,
            checkedAt: Date.now(),
            skippedVersion,
            manual: this.checkManual
          })
        }
        this.lastRelease = release
        return this.applyRelease(release, this.checkManual, skippedVersion)
      }

      // 2. 兼容尚未包含 latest.json 的旧版本：先尝试 GitHub API，遇 403/429 限流时自动降级到 Releases 网页跳转
      const apiHeaders: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': `MeSSH/${this.state.currentVersion}`
      }
      if (this.lastEtag) apiHeaders['If-None-Match'] = this.lastEtag

      const response = await this.deps.fetchImpl(UPDATE_LATEST_API_URL, {
        headers: apiHeaders,
        signal: controller.signal
      })

      if (response.status === 304 && this.lastRelease) {
        return this.applyRelease(this.lastRelease, this.checkManual, skippedVersion)
      }
      if (response.status === 404) {
        return this.setState({
          status: 'up-to-date',
          currentVersion: this.state.currentVersion,
          checkedAt: Date.now(),
          skippedVersion,
          manual: this.checkManual
        })
      }
      if (response.status === 403 || response.status === 429) {
        const webRelease = await this.fetchReleaseViaWeb(controller.signal)
        if (!webRelease) {
          return this.setState({
            status: 'up-to-date',
            currentVersion: this.state.currentVersion,
            checkedAt: Date.now(),
            skippedVersion,
            manual: this.checkManual
          })
        }
        this.lastRelease = webRelease
        return this.applyRelease(webRelease, this.checkManual, skippedVersion)
      }
      if (!response.ok) {
        throw new Error(`检查更新失败（HTTP ${response.status}）`)
      }

      const etag = response.headers.get('etag')
      if (etag) this.lastEtag = etag

      const payload = (await response.json()) as GitHubReleasePayload
      const release = this.parseReleasePayload(payload)
      if (!release) {
        return this.setState({
          status: 'up-to-date',
          currentVersion: this.state.currentVersion,
          checkedAt: Date.now(),
          skippedVersion,
          manual: this.checkManual
        })
      }
      this.lastRelease = release
      return this.applyRelease(release, this.checkManual, skippedVersion)
    } catch (error) {
      const manual = this.checkManual
      if (!manual && this.state.status === 'available' && this.state.release) {
        return this.state
      }
      return this.setState({
        ...this.state,
        status: manual ? 'error' : this.state.status === 'idle' ? 'idle' : this.state.status,
        checkedAt: Date.now(),
        skippedVersion,
        error: manual ? formatFetchError(error) : undefined,
        manual
      })
    } finally {
      clearTimeout(timer)
    }
  }

  private applyRelease(
    release: UpdateRelease,
    manual: boolean,
    skippedVersion?: string
  ): UpdateState {
    const hasUpdate = compareVersions(release.version, this.state.currentVersion) > 0
    if (!hasUpdate) {
      return this.setState({
        status: 'up-to-date',
        currentVersion: this.state.currentVersion,
        checkedAt: Date.now(),
        skippedVersion,
        manual
      })
    }
    const alreadyDownloaded =
      this.state.release?.version === release.version &&
      this.state.downloadedPath &&
      existsSync(this.state.downloadedPath)
        ? this.state.downloadedPath
        : undefined
    return this.setState({
      status: alreadyDownloaded ? 'downloaded' : 'available',
      currentVersion: this.state.currentVersion,
      checkedAt: Date.now(),
      release,
      skippedVersion,
      ...(alreadyDownloaded ? { downloadedPath: alreadyDownloaded } : {}),
      manual
    })
  }

  skipVersion(version: string): void {
    const cleaned = normalizeVersion(version)
    if (!cleaned || cleaned.length > 64) throw new Error('无效的版本号')
    this.deps.saveSkippedVersion(cleaned)
    this.setState({
      ...this.state,
      skippedVersion: cleaned
    })
  }

  private async fetchWithSafeRedirects(
    startUrl: string,
    signal: AbortSignal,
    extraHeaders?: Record<string, string>
  ): Promise<Response> {
    let current = startUrl
    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      if (!isAllowedUpdateUrl(current)) {
        throw new Error('更新下载地址不受信任，已拒绝下载')
      }
      const response = await this.deps.fetchImpl(current, {
        headers: { 'User-Agent': `MeSSH/${this.state.currentVersion}`, ...extraHeaders },
        redirect: 'manual',
        signal
      })
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        if (!location) throw new Error('下载重定向地址无效')
        current = new URL(location, current).href
        continue
      }
      return response
    }
    throw new Error('更新下载重定向次数过多')
  }

  async download(): Promise<UpdateState> {
    if (this.disposed) return this.state
    if (this.downloadPromise) return this.downloadPromise
    const release = this.state.release
    const asset = release?.asset
    if (!release || !asset || !isAllowedUpdateUrl(asset.url)) {
      throw new Error('当前平台没有可直接下载的安装包，请前往 GitHub Releases 页面手动下载')
    }
    if (this.state.downloadedPath && existsSync(this.state.downloadedPath)) {
      return this.setState({
        ...this.state,
        status: 'downloaded',
        error: undefined
      })
    }

    const abort = new AbortController()
    this.downloadAbort = abort
    const task = this.runDownload(release, asset.name, asset.url, asset.size, abort.signal).finally(
      () => {
        if (this.downloadAbort === abort) this.downloadAbort = undefined
        if (this.downloadPromise === task) this.downloadPromise = undefined
      }
    )
    this.downloadPromise = task
    return task
  }

  cancelDownload(): void {
    this.downloadAbort?.abort()
  }

  /** 本地安装包被用户手动删除后回退状态，便于重新下载。 */
  invalidateDownloaded(): void {
    if (this.state.status !== 'downloaded' && !this.state.downloadedPath) return
    this.setState({
      ...this.state,
      status: this.state.release ? 'available' : 'idle',
      downloadedPath: undefined,
      progress: undefined
    })
  }

  private async runDownload(
    release: UpdateRelease,
    fileName: string,
    url: string,
    expectedSize: number,
    signal: AbortSignal
  ): Promise<UpdateState> {
    const downloadsDir = this.deps.getDownloadsDir()
    mkdirSync(downloadsDir, { recursive: true })
    const targetPath = allocateDownloadPath(downloadsDir, fileName)
    const tempPath = `${targetPath}.messh-download`

    this.setState({
      ...this.state,
      status: 'downloading',
      release,
      progress: { received: 0, total: expectedSize, percent: 0 },
      error: undefined
    })

    try {
      const response = await this.fetchWithSafeRedirects(url, signal)
      if (!response.ok || !response.body) {
        throw new Error(`下载失败（HTTP ${response.status}）`)
      }
      const headerTotal = Number(response.headers.get('content-length') || 0)
      const total = headerTotal > 0 ? headerTotal : expectedSize
      let received = 0
      let lastPush = 0

      const writer = createWriteStream(tempPath)
      const reader = Readable.fromWeb(
        response.body as unknown as Parameters<typeof Readable.fromWeb>[0]
      )
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const done = (err?: unknown): void => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          if (err !== undefined) reject(err)
          else resolve()
        }
        const failWrite = (err: unknown): void => {
          reader.destroy()
          if (writer.closed) {
            done(err)
            return
          }
          // 等文件句柄关闭后再清理临时文件，避免 Windows 上立刻 unlink 报 EBUSY。
          writer.once('close', () => done(err))
          writer.destroy()
        }
        const onAbort = (): void => {
          const err = new Error('已取消下载')
          err.name = 'AbortError'
          failWrite(err)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        reader.on('data', (chunk: Buffer) => {
          received += chunk.length
          const now = Date.now()
          if (now - lastPush >= PROGRESS_THROTTLE_MS) {
            lastPush = now
            const percent = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0
            this.setState({
              ...this.state,
              status: 'downloading',
              progress: { received, total, percent }
            })
          }
        })
        reader.on('error', failWrite)
        writer.on('error', failWrite)
        writer.on('finish', () => done())
        reader.pipe(writer)
      })

      if (signal.aborted) {
        const err = new Error('已取消下载')
        err.name = 'AbortError'
        throw err
      }

      renameSync(tempPath, targetPath)
      return this.setState({
        ...this.state,
        status: 'downloaded',
        release,
        downloadedPath: targetPath,
        progress: { received, total: total || received, percent: 100 },
        error: undefined
      })
    } catch (error) {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath)
      } catch {
        // 忽略清理失败
      }
      const cancelled = signal.aborted || (error instanceof Error && error.name === 'AbortError')
      return this.setState({
        ...this.state,
        status: 'available',
        release,
        progress: undefined,
        error: cancelled ? undefined : formatFetchError(error)
      })
    }
  }
}
