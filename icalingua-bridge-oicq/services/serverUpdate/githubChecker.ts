import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import type {
    ServerUpdateChannel,
    ServerUpdateCheckInfo,
    ServerUpdateCommitEntry,
    ServerUpdateConfigInfo,
    ServerUpdateCurrentInfo,
    ServerUpdateSourceType,
} from '@icalingua/types/ServerUpdate'
import { DEFAULT_GITHUB_REPO, normalizeGithubRepo } from './deploymentDetector'

const DEFAULT_CHECK_INTERVAL_MINUTES = 15
const MIN_CHECK_INTERVAL_MINUTES = 5
const MAX_CHECK_INTERVAL_MINUTES = 10_080
const MIN_CHECK_INTERVAL_HOURS = 1
const MAX_CHECK_INTERVAL_HOURS = 168
const DEFAULT_STALE_REFRESH_MS = 120_000
const GITHUB_FETCH_TIMEOUT_MS = 10_000
const MAX_REDIRECT_HOPS = 5
const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_COMMITS_SUMMARY = 8
const MAX_RELEASE_NOTES_LEN = 8000
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SHA_PATTERN = /^[0-9a-f]{7,40}$/i
const SHA256_PATTERN = /^[0-9a-f]{64}$/i

export interface PersistedUpdateConfig {
    version: number
    autoCheckEnabled: boolean
    checkIntervalMinutes: number
    checkIntervalHours: number
    channel: ServerUpdateChannel
    etags: {
        nightly?: string
        release?: string
        commit?: string
    }
    lastCheckedAt: number
    rateLimitResetAt: number
    cachedCheck: Omit<ServerUpdateCheckInfo, 'checking'> | null
}

export interface GithubFetchResponse {
    status: number
    headers: { get(name: string): string | null }
    body?:
        | {
              getReader?: () => { read(): Promise<{ done: boolean; value?: Uint8Array }>; releaseLock?: () => void }
              cancel?: () => Promise<void> | void
          }
        | AsyncIterable<Uint8Array>
        | null
    arrayBuffer?: () => Promise<ArrayBuffer>
    json(): Promise<any>
    text(): Promise<string>
}

export type GithubFetchFn = (
    url: string,
    init?: { headers?: Record<string, string>; signal?: AbortSignal; redirect?: 'manual' | 'follow' | 'error' },
) => Promise<GithubFetchResponse>

export interface GithubCheckerOptions {
    configFilePath?: string
    repo?: string
    defaultBranch?: string
    allowRemoteApply?: boolean
    yamlChannel?: ServerUpdateChannel
    githubToken?: string
    getCurrentInfo: () => ServerUpdateCurrentInfo
    onStatusChange?: () => void
    fetchFn?: GithubFetchFn
    nowFn?: () => number
    startupJitterRangeMs?: [number, number]
}

const sanitizeChannel = (raw: unknown, fallback: ServerUpdateChannel = 'auto'): ServerUpdateChannel => {
    if (raw === 'release' || raw === 'branch' || raw === 'auto') return raw
    return fallback
}

const clampIntervalMinutes = (raw: unknown, fallback = DEFAULT_CHECK_INTERVAL_MINUTES): number => {
    const num = typeof raw === 'number' ? raw : Number(raw)
    if (!Number.isFinite(num)) return fallback
    return Math.min(MAX_CHECK_INTERVAL_MINUTES, Math.max(MIN_CHECK_INTERVAL_MINUTES, Math.round(num)))
}

const hoursFromMinutes = (minutes: number): number => Math.max(1, Math.round(minutes / 60))

const clampIntervalHoursToMinutes = (raw: unknown, fallbackMinutes: number): number => {
    const num = typeof raw === 'number' ? raw : Number(raw)
    if (!Number.isFinite(num)) return fallbackMinutes
    const clampedHours = Math.min(MAX_CHECK_INTERVAL_HOURS, Math.max(MIN_CHECK_INTERVAL_HOURS, Math.round(num)))
    return clampIntervalMinutes(clampedHours * 60, fallbackMinutes)
}

const isSameCommitSha = (a?: string, b?: string): boolean => {
    const left = (a || '').trim().toLowerCase()
    const right = (b || '').trim().toLowerCase()
    if (!left || !right) return false
    if (left === right) return true
    if (left.length >= 7 && right.startsWith(left)) return true
    if (right.length >= 7 && left.startsWith(right)) return true
    return false
}

export const compareSemver = (a: string, b: string): number => {
    const parse = (input: string) => {
        const clean = (input || '').trim().replace(/^v/i, '')
        const [core, pre = ''] = clean.split('-', 2)
        const nums = core.split('.').map((n) => {
            const parsed = Number.parseInt(n, 10)
            return Number.isFinite(parsed) ? parsed : 0
        })
        while (nums.length < 3) nums.push(0)
        return { nums: nums.slice(0, 3), pre }
    }
    const pa = parse(a)
    const pb = parse(b)
    for (let i = 0; i < 3; i++) {
        if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1
    }
    if (!pa.pre && pb.pre) return 1
    if (pa.pre && !pb.pre) return -1
    if (pa.pre !== pb.pre) return pa.pre > pb.pre ? 1 : -1
    return 0
}

const emptyCheckInfo = (): ServerUpdateCheckInfo => ({
    checking: false,
    lastCheckedAt: 0,
    hasUpdate: false,
    sourceType: 'none',
    latestVersion: '',
    latestCommitSha: '',
    latestShortSha: '',
    latestBranch: '',
    publishedAt: '',
    releaseUrl: '',
    releaseNotes: '',
    commits: [],
    aheadBy: 0,
    migrationWarning: '',
    error: '',
    runNumber: 0,
    bundleUrl: '',
    bundleSha256: '',
})

const mapCommitItem = (item: any, repo: string): ServerUpdateCommitEntry | null => {
    const sha = typeof item?.sha === 'string' ? item.sha.trim() : ''
    if (!sha) return null
    const rawMsg = typeof item?.commit?.message === 'string' ? item.commit.message : ''
    const firstLine = rawMsg.split(/\r?\n/, 1)[0].trim().slice(0, 200)
    const author =
        (typeof item?.commit?.author?.name === 'string' && item.commit.author.name.trim()) ||
        (typeof item?.author?.login === 'string' && item.author.login.trim()) ||
        ''
    const date =
        (typeof item?.commit?.committer?.date === 'string' && item.commit.committer.date) ||
        (typeof item?.commit?.author?.date === 'string' && item.commit.author.date) ||
        ''
    const url = typeof item?.html_url === 'string' ? item.html_url : `https://github.com/${repo}/commit/${sha}`
    return {
        sha,
        shortSha: sha.slice(0, 7),
        message: firstLine,
        author,
        date,
        url,
    }
}

const buildCommitNotes = (commits: ServerUpdateCommitEntry[]): string =>
    commits
        .slice(0, MAX_COMMITS_SUMMARY)
        .map((c) => `- \`${c.shortSha}\` ${c.message}${c.author ? ` (${c.author})` : ''}`)
        .join('\n')

const detectMigrationWarningFromFiles = (files: unknown): string => {
    if (!Array.isArray(files)) return ''
    const migrationFiles = files
        .map((f) => (typeof (f as any)?.filename === 'string' ? String((f as any).filename) : ''))
        .filter((name) => name.includes('packages/storageProviders/SQLUpgradeScript/'))
    if (!migrationFiles.length) return ''
    return `目标版本包含新的数据库迁移脚本（${migrationFiles.length} 个文件）。SQLite 将自动备份并在回滚时恢复；如使用外部 PostgreSQL / MySQL，建议先手动备份数据库。`
}

const isValidReleaseAssetUrl = (rawUrl: unknown, repo: string): rawUrl is string => {
    if (typeof rawUrl !== 'string') return false
    const trimmed = rawUrl.trim()
    const expectedPrefix = `https://github.com/${repo}/releases/download/`
    if (!trimmed.startsWith(expectedPrefix)) return false
    try {
        const parsed = new URL(trimmed)
        if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return false
        if (parsed.pathname.includes('..') || parsed.pathname.includes('\\')) return false
        return parsed.pathname.startsWith(`/${repo}/releases/download/`)
    } catch {
        return false
    }
}

export class GithubUpdateChecker {
    private readonly filePath: string
    private readonly repo: string
    private readonly defaultBranch: string
    private readonly allowRemoteApply: boolean
    private readonly githubToken: string
    private readonly getCurrentInfo: () => ServerUpdateCurrentInfo
    private readonly onStatusChange?: () => void
    private readonly fetchFn: GithubFetchFn
    private readonly nowFn: () => number
    private readonly startupJitterRangeMs: [number, number]

    private persisted: PersistedUpdateConfig
    private checkState: ServerUpdateCheckInfo
    private inFlight: Promise<ServerUpdateCheckInfo> | null = null
    private timer: NodeJS.Timeout | null = null
    private lastAttemptAt = 0
    private stopped = false

    constructor(options: GithubCheckerOptions) {
        this.filePath = path.resolve(options.configFilePath || path.join('data', 'update_config.json'))
        const normalizedRepo = normalizeGithubRepo(options.repo || DEFAULT_GITHUB_REPO)
        this.repo = REPO_PATTERN.test(normalizedRepo) ? normalizedRepo : DEFAULT_GITHUB_REPO
        this.defaultBranch = (options.defaultBranch || 'develop').trim() || 'develop'
        this.allowRemoteApply = options.allowRemoteApply !== false
        this.githubToken = (options.githubToken || process.env.GITHUB_TOKEN || '').trim()
        this.getCurrentInfo = options.getCurrentInfo
        this.onStatusChange = options.onStatusChange
        this.fetchFn = options.fetchFn || ((url, init) => fetch(url, init) as unknown as Promise<GithubFetchResponse>)
        this.nowFn = options.nowFn || (() => Date.now())
        this.startupJitterRangeMs = options.startupJitterRangeMs || [30_000, 120_000]

        this.persisted = this.loadFromDisk(options.yamlChannel)
        this.checkState = this.persisted.cachedCheck
            ? { ...emptyCheckInfo(), ...this.persisted.cachedCheck, checking: false }
            : emptyCheckInfo()
        this.reconcileCachedWithCurrent()
    }

    private loadFromDisk(yamlChannel?: ServerUpdateChannel): PersistedUpdateConfig {
        const defaults: PersistedUpdateConfig = {
            version: 2,
            autoCheckEnabled: true,
            checkIntervalMinutes: DEFAULT_CHECK_INTERVAL_MINUTES,
            checkIntervalHours: hoursFromMinutes(DEFAULT_CHECK_INTERVAL_MINUTES),
            channel: sanitizeChannel(yamlChannel, 'auto'),
            etags: {},
            lastCheckedAt: 0,
            rateLimitResetAt: 0,
            cachedCheck: null,
        }
        try {
            if (!fs.existsSync(this.filePath)) return defaults
            const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as Partial<PersistedUpdateConfig>
            let checkIntervalMinutes = DEFAULT_CHECK_INTERVAL_MINUTES
            if (parsed.checkIntervalMinutes !== undefined && parsed.checkIntervalMinutes !== null) {
                checkIntervalMinutes = clampIntervalMinutes(parsed.checkIntervalMinutes, DEFAULT_CHECK_INTERVAL_MINUTES)
            } else if (parsed.checkIntervalHours !== undefined && parsed.checkIntervalHours !== null) {
                checkIntervalMinutes = clampIntervalHoursToMinutes(
                    parsed.checkIntervalHours,
                    DEFAULT_CHECK_INTERVAL_MINUTES,
                )
            }
            return {
                version: 2,
                autoCheckEnabled: parsed.autoCheckEnabled !== false,
                checkIntervalMinutes,
                checkIntervalHours: hoursFromMinutes(checkIntervalMinutes),
                channel: sanitizeChannel(parsed.channel, defaults.channel),
                etags: parsed.etags && typeof parsed.etags === 'object' ? { ...parsed.etags } : {},
                lastCheckedAt:
                    typeof parsed.lastCheckedAt === 'number' && Number.isFinite(parsed.lastCheckedAt)
                        ? parsed.lastCheckedAt
                        : 0,
                rateLimitResetAt:
                    typeof parsed.rateLimitResetAt === 'number' && Number.isFinite(parsed.rateLimitResetAt)
                        ? parsed.rateLimitResetAt
                        : 0,
                cachedCheck:
                    parsed.cachedCheck && typeof parsed.cachedCheck === 'object' ? { ...parsed.cachedCheck } : null,
            }
        } catch {
            return defaults
        }
    }

    private persistToDisk(): void {
        try {
            const dir = path.dirname(this.filePath)
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
            const tmpPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
            fs.writeFileSync(tmpPath, JSON.stringify(this.persisted, null, 2), { encoding: 'utf-8', mode: 0o600 })
            fs.renameSync(tmpPath, this.filePath)
            try {
                fs.chmodSync(this.filePath, 0o600)
            } catch {
                // Windows 或只读挂载忽略 chmod
            }
        } catch (err) {
            console.warn(
                '[serverUpdate] failed to persist update_config.json:',
                err instanceof Error ? err.message : String(err),
            )
        }
    }

    private reconcileCachedWithCurrent(): void {
        const current = this.getCurrentInfo()
        if (isSameCommitSha(this.checkState.latestCommitSha, current.commitSha)) {
            this.checkState.hasUpdate = false
            this.checkState.aheadBy = 0
        }
    }

    getConfig(): ServerUpdateConfigInfo {
        return {
            autoCheckEnabled: this.persisted.autoCheckEnabled,
            checkIntervalMinutes: this.persisted.checkIntervalMinutes,
            checkIntervalHours: hoursFromMinutes(this.persisted.checkIntervalMinutes),
            channel: this.persisted.channel,
            allowRemoteApply: this.allowRemoteApply,
        }
    }

    getCheckInfo(): ServerUpdateCheckInfo {
        this.reconcileCachedWithCurrent()
        return {
            ...this.checkState,
            commits: this.checkState.commits.map((c) => ({ ...c })),
        }
    }

    updateConfig(patch: {
        autoCheckEnabled?: boolean
        checkIntervalMinutes?: number
        checkIntervalHours?: number
        channel?: ServerUpdateChannel
    }): ServerUpdateConfigInfo {
        const channelChanged =
            patch.channel !== undefined &&
            sanitizeChannel(patch.channel, this.persisted.channel) !== this.persisted.channel

        if (typeof patch.autoCheckEnabled === 'boolean') {
            this.persisted.autoCheckEnabled = patch.autoCheckEnabled
        }
        if (patch.checkIntervalMinutes !== undefined) {
            this.persisted.checkIntervalMinutes = clampIntervalMinutes(
                patch.checkIntervalMinutes,
                this.persisted.checkIntervalMinutes,
            )
        } else if (patch.checkIntervalHours !== undefined) {
            this.persisted.checkIntervalMinutes = clampIntervalHoursToMinutes(
                patch.checkIntervalHours,
                this.persisted.checkIntervalMinutes,
            )
        }
        this.persisted.checkIntervalHours = hoursFromMinutes(this.persisted.checkIntervalMinutes)

        if (patch.channel !== undefined) {
            this.persisted.channel = sanitizeChannel(patch.channel, this.persisted.channel)
        }
        if (channelChanged) {
            this.persisted.etags = {}
        }

        this.persistToDisk()
        if (!this.stopped) {
            this.rescheduleBackground(false)
        }
        return this.getConfig()
    }

    start(): void {
        this.stopped = false
        this.rescheduleBackground(true)
    }

    stop(): void {
        this.stopped = true
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
    }

    private rescheduleBackground(isStartup: boolean): void {
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
        if (this.stopped || !this.persisted.autoCheckEnabled) return

        const intervalMs = this.persisted.checkIntervalMinutes * 60_000
        let delayMs = intervalMs
        if (isStartup) {
            const [minJ, maxJ] = this.startupJitterRangeMs
            const jitter = minJ + Math.floor(Math.random() * Math.max(1, maxJ - minJ))
            const elapsed = this.persisted.lastCheckedAt > 0 ? this.nowFn() - this.persisted.lastCheckedAt : intervalMs
            delayMs = elapsed >= intervalMs ? jitter : Math.max(jitter, intervalMs - elapsed)
        }
        this.timer = setTimeout(() => {
            this.timer = null
            if (this.stopped || !this.persisted.autoCheckEnabled) return
            void this.check(false)
                .catch(() => {})
                .finally(() => {
                    if (!this.stopped) this.rescheduleBackground(false)
                })
        }, delayMs)
        this.timer.unref?.()
    }

    triggerRefreshIfStale(maxAgeMs = DEFAULT_STALE_REFRESH_MS): boolean {
        if (!this.persisted.autoCheckEnabled) return false
        if (this.inFlight) return false
        const now = this.nowFn()
        const lastRef = Math.max(this.persisted.lastCheckedAt, this.lastAttemptAt)
        if (lastRef > 0 && now - lastRef < maxAgeMs) return false
        void this.check(false).catch(() => {})
        return true
    }

    triggerInitialCheckIfNeeded(): void {
        this.triggerRefreshIfStale(DEFAULT_STALE_REFRESH_MS)
    }

    async check(force = false): Promise<ServerUpdateCheckInfo> {
        if (this.inFlight) return this.inFlight
        const run = this.performCheck(force).finally(() => {
            if (this.inFlight === run) this.inFlight = null
        })
        this.inFlight = run
        return run
    }

    private async readBoundedJson(res: GithubFetchResponse, maxBytes: number): Promise<any> {
        const contentLengthRaw = res.headers.get('content-length')
        const contentLength = contentLengthRaw ? Number(contentLengthRaw) : 0
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
            throw new Error(`Nightly 更新清单响应体积超过安全上限（${Math.round(maxBytes / 1024)} KiB）`)
        }

        const body = res.body as any
        if (body && typeof body.getReader === 'function') {
            const reader = body.getReader()
            const chunks: Buffer[] = []
            let total = 0
            try {
                while (true) {
                    const { done, value } = await reader.read()
                    if (done) break
                    if (!value || !value.byteLength) continue
                    total += value.byteLength
                    if (total > maxBytes) {
                        void body.cancel?.()
                        throw new Error(`Nightly 更新清单响应体积超过安全上限（${Math.round(maxBytes / 1024)} KiB）`)
                    }
                    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
                }
            } finally {
                reader.releaseLock?.()
            }
            const raw = Buffer.concat(chunks).toString('utf-8')
            return raw ? JSON.parse(raw) : null
        }

        if (body && typeof body[Symbol.asyncIterator] === 'function') {
            const chunks: Buffer[] = []
            let total = 0
            for await (const chunk of body as AsyncIterable<Uint8Array>) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
                total += buf.byteLength
                if (total > maxBytes) {
                    throw new Error(`Nightly 更新清单响应体积超过安全上限（${Math.round(maxBytes / 1024)} KiB）`)
                }
                chunks.push(buf)
            }
            const raw = Buffer.concat(chunks).toString('utf-8')
            return raw ? JSON.parse(raw) : null
        }

        if (typeof res.arrayBuffer === 'function') {
            const ab = await res.arrayBuffer()
            if (ab.byteLength > maxBytes) {
                throw new Error(`Nightly 更新清单响应体积超过安全上限（${Math.round(maxBytes / 1024)} KiB）`)
            }
            const raw = Buffer.from(ab).toString('utf-8')
            return raw ? JSON.parse(raw) : null
        }

        if (typeof res.text === 'function') {
            const raw = await res.text()
            if (Buffer.byteLength(raw, 'utf-8') > maxBytes) {
                throw new Error(`Nightly 更新清单响应体积超过安全上限（${Math.round(maxBytes / 1024)} KiB）`)
            }
            return raw ? JSON.parse(raw) : null
        }

        return res.json()
    }

    private async nightlyManifestRequest(etag?: string): Promise<{ status: number; data: any; etag: string }> {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), GITHUB_FETCH_TIMEOUT_MS)
        timeout.unref?.()
        try {
            let currentUrl = `https://github.com/${this.repo}/releases/download/nightly/build-meta-bifrost.json`
            let finalRes: GithubFetchResponse | null = null

            for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
                // 绝不向下载域名或跨源重定向目标发送 Authorization 请求头
                const headers: Record<string, string> = {
                    'User-Agent': 'Hikaria-Bifrost-Updater',
                    Accept: 'application/json',
                    'Cache-Control': 'no-cache',
                }
                if (etag) {
                    headers['If-None-Match'] = etag
                }
                const res = await this.fetchFn(currentUrl, {
                    headers,
                    signal: controller.signal,
                    redirect: 'manual',
                })

                if (
                    res.status === 301 ||
                    res.status === 302 ||
                    res.status === 303 ||
                    res.status === 307 ||
                    res.status === 308
                ) {
                    const body = res.body as any
                    if (body && typeof body.cancel === 'function') {
                        void Promise.resolve(body.cancel()).catch(() => {})
                    }
                    if (hop === MAX_REDIRECT_HOPS) {
                        throw new Error(`Nightly 更新清单重定向次数超过安全上限（${MAX_REDIRECT_HOPS} 次）`)
                    }
                    const location = res.headers.get('location')?.trim()
                    if (!location) {
                        throw new Error('Nightly 更新清单重定向响应缺少 Location 头')
                    }
                    let nextUrl: URL
                    try {
                        nextUrl = new URL(location, currentUrl)
                    } catch {
                        throw new Error('Nightly 更新清单重定向目标 URL 格式无效')
                    }
                    if (nextUrl.protocol !== 'https:') {
                        throw new Error(`拒绝不安全的非 HTTPS 重定向目标：${nextUrl.protocol}`)
                    }
                    if (nextUrl.username || nextUrl.password) {
                        throw new Error('拒绝包含内嵌凭据的重定向目标')
                    }
                    currentUrl = nextUrl.toString()
                    continue
                }

                finalRes = res
                break
            }

            if (!finalRes) {
                throw new Error(`Nightly 更新清单重定向次数超过安全上限（${MAX_REDIRECT_HOPS} 次）`)
            }

            const nextEtag = finalRes.headers.get('etag') || ''
            if (finalRes.status === 304 || finalRes.status === 204) {
                return { status: finalRes.status, data: null, etag: nextEtag }
            }
            if (finalRes.status < 200 || finalRes.status >= 300) {
                return { status: finalRes.status, data: null, etag: nextEtag }
            }

            let data: any = null
            try {
                data = await this.readBoundedJson(finalRes, MAX_MANIFEST_BYTES)
            } catch (parseErr) {
                if (parseErr instanceof Error && parseErr.message.includes('超过安全上限')) {
                    throw parseErr
                }
                data = null
            }
            return { status: finalRes.status, data, etag: nextEtag }
        } finally {
            clearTimeout(timeout)
        }
    }

    private async githubRequest(
        endpoint: string,
        etag?: string,
    ): Promise<{ status: number; data: any; etag: string; rateLimitResetAt: number; rateLimited: boolean }> {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), GITHUB_FETCH_TIMEOUT_MS)
        timeout.unref?.()
        try {
            const headers: Record<string, string> = {
                'User-Agent': 'Hikaria-Bifrost-Updater',
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
            }
            if (this.githubToken) {
                headers.Authorization = `Bearer ${this.githubToken}`
            }
            if (etag) {
                headers['If-None-Match'] = etag
            }
            const url = `https://api.github.com${endpoint}`
            const res = await this.fetchFn(url, { headers, signal: controller.signal })
            const remainingRaw = res.headers.get('x-ratelimit-remaining')
            const resetRaw = res.headers.get('x-ratelimit-reset')
            const rateLimitResetAt = resetRaw && Number.isFinite(Number(resetRaw)) ? Number(resetRaw) * 1000 : 0
            const rateLimited = res.status === 429 || (res.status === 403 && remainingRaw === '0')
            const nextEtag = res.headers.get('etag') || ''
            let data: any = null
            if (res.status !== 304 && res.status !== 204) {
                try {
                    data = await res.json()
                } catch {
                    data = null
                }
            }
            return { status: res.status, data, etag: nextEtag, rateLimitResetAt, rateLimited }
        } finally {
            clearTimeout(timeout)
        }
    }

    private recordApiRateLimitQuietly(resetAt: number): void {
        const now = this.nowFn()
        const effectiveReset = resetAt > now ? resetAt : now + 15 * 60_000
        this.persisted.rateLimitResetAt = effectiveReset
        this.persistToDisk()
    }

    private isApiRateLimited(now: number, force: boolean): boolean {
        if (force || this.persisted.rateLimitResetAt <= now) return false
        const waitMin = Math.max(1, Math.ceil((this.persisted.rateLimitResetAt - now) / 60_000))
        this.checkState = {
            ...this.checkState,
            checking: false,
            error: `GitHub API 速率受限，约 ${waitMin} 分钟后恢复`,
        }
        return true
    }

    private async performCheck(force: boolean): Promise<ServerUpdateCheckInfo> {
        const now = this.nowFn()
        this.lastAttemptAt = now
        const channel = this.persisted.channel

        // channel === 'release' 或 'branch' 依赖 api.github.com，在非强制模式下遵守速率限制退避；
        // channel === 'auto' 首选零限流的 Nightly 清单直链，不受 api.github.com 限流阻塞！
        if (channel !== 'auto' && this.isApiRateLimited(now, force)) {
            return this.getCheckInfo()
        }

        const prevSnapshot = JSON.stringify(this.checkState)
        this.checkState = { ...this.checkState, checking: true, error: '' }
        this.onStatusChange?.()

        const current = this.getCurrentInfo()
        const targetBranch = current.branch || this.defaultBranch
        const allowEtag = !force || (!this.checkState.error && this.checkState.sourceType !== 'none')

        try {
            let next: ServerUpdateCheckInfo | null = null
            let usedGithubApiSuccessfully = false

            if (channel === 'auto') {
                const nightlyResult = await this.checkNightlyTrack(current, targetBranch, allowEtag)
                if (nightlyResult.info) {
                    next = nightlyResult.info
                } else if (nightlyResult.notFound) {
                    if (this.isApiRateLimited(now, force)) {
                        return this.finishCheck(prevSnapshot)
                    }
                    const branchResult = await this.checkBranchTrack(current, targetBranch, allowEtag)
                    if (branchResult.rateLimited) {
                        this.handleRateLimit(branchResult.rateLimitResetAt || 0)
                        return this.finishCheck(prevSnapshot)
                    }
                    if (branchResult.info) {
                        next = branchResult.info
                        usedGithubApiSuccessfully = true
                    } else {
                        next = {
                            ...this.checkState,
                            checking: false,
                            lastCheckedAt: now,
                            error: branchResult.error || '查询 GitHub 分支提交失败',
                        }
                    }
                } else {
                    next = {
                        ...this.checkState,
                        checking: false,
                        lastCheckedAt: now,
                        error: nightlyResult.error || '查询 Nightly 更新清单失败',
                    }
                }
            } else if (channel === 'release') {
                const releaseResult = await this.checkReleaseTrack(current, targetBranch, allowEtag)
                if (releaseResult.rateLimited) {
                    this.handleRateLimit(releaseResult.rateLimitResetAt || 0)
                    return this.finishCheck(prevSnapshot)
                }
                if (releaseResult.info) {
                    next = releaseResult.info
                    usedGithubApiSuccessfully = true
                } else {
                    next = {
                        ...emptyCheckInfo(),
                        lastCheckedAt: now,
                        sourceType: 'none',
                        error: releaseResult.notFound
                            ? 'GitHub 仓库尚未发布正式 Release（可将更新通道切换为「自动」或「分支」）'
                            : releaseResult.error || '查询 GitHub Release 失败',
                    }
                }
            } else if (channel === 'branch') {
                const branchResult = await this.checkBranchTrack(current, targetBranch, allowEtag)
                if (branchResult.rateLimited) {
                    this.handleRateLimit(branchResult.rateLimitResetAt || 0)
                    return this.finishCheck(prevSnapshot)
                }
                if (branchResult.info) {
                    next = branchResult.info
                    usedGithubApiSuccessfully = true
                } else {
                    next = {
                        ...this.checkState,
                        checking: false,
                        lastCheckedAt: now,
                        error: branchResult.error || '查询 GitHub 分支提交失败',
                    }
                }
            }

            if (next) {
                next.checking = false
                next.lastCheckedAt = now
                this.checkState = next
                this.persisted.lastCheckedAt = now
                if (usedGithubApiSuccessfully) {
                    this.persisted.rateLimitResetAt = 0
                }
                const { checking: _c, ...cacheable } = next
                this.persisted.cachedCheck = cacheable
                this.persistToDisk()
            }
        } catch (err) {
            const msg =
                err instanceof Error && err.name === 'AbortError'
                    ? '连接 GitHub 超时（10 秒）'
                    : `检查更新失败：${err instanceof Error ? err.message : String(err)}`
            this.checkState = {
                ...this.checkState,
                checking: false,
                lastCheckedAt: now,
                error: msg,
            }
        }

        return this.finishCheck(prevSnapshot)
    }

    private handleRateLimit(resetAt: number): void {
        const now = this.nowFn()
        const effectiveReset = resetAt > now ? resetAt : now + 15 * 60_000
        this.persisted.rateLimitResetAt = effectiveReset
        this.persistToDisk()
        const waitMin = Math.max(1, Math.ceil((effectiveReset - now) / 60_000))
        this.checkState = {
            ...this.checkState,
            checking: false,
            error: `GitHub API 达到速率限制，请约 ${waitMin} 分钟后重试`,
        }
    }

    private finishCheck(prevSnapshot: string): ServerUpdateCheckInfo {
        this.reconcileCachedWithCurrent()
        const info = this.getCheckInfo()
        if (JSON.stringify(info) !== prevSnapshot) {
            this.onStatusChange?.()
        }
        return info
    }

    private async checkNightlyTrack(
        current: ServerUpdateCurrentInfo,
        fallbackBranch: string,
        allowEtag: boolean,
    ): Promise<{
        info?: ServerUpdateCheckInfo
        notFound?: boolean
        error?: string
    }> {
        const etag =
            allowEtag && this.persisted.cachedCheck?.sourceType === 'nightly' ? this.persisted.etags.nightly : undefined
        const res = await this.nightlyManifestRequest(etag)
        if (res.status === 404) return { notFound: true }
        if (res.status === 304 && this.persisted.cachedCheck?.sourceType === 'nightly') {
            const cached: ServerUpdateCheckInfo = {
                ...emptyCheckInfo(),
                ...this.persisted.cachedCheck,
                checking: false,
                error: '',
            }
            if (isSameCommitSha(cached.latestCommitSha, current.commitSha)) {
                cached.hasUpdate = false
                cached.aheadBy = 0
            }
            return { info: cached }
        }
        if (res.status < 200 || res.status >= 300 || !res.data || typeof res.data !== 'object') {
            return { error: `Nightly 更新清单接口返回异常（HTTP ${res.status}）` }
        }

        const data = res.data as Record<string, any>
        const latestCommitSha = typeof data.commitSha === 'string' ? data.commitSha.trim() : ''
        if (!SHA_PATTERN.test(latestCommitSha)) {
            return { error: 'Nightly 更新清单缺少有效的 commitSha 字段，已拒绝使用' }
        }

        let bundleUrl = ''
        let bundleSha256 = ''
        if (data.assets !== undefined) {
            if (!Array.isArray(data.assets)) {
                return { error: 'Nightly 更新清单 assets 字段格式无效，已拒绝使用' }
            }
            for (const asset of data.assets) {
                if (!asset || typeof asset !== 'object') {
                    return { error: 'Nightly 更新清单包含无效的资产条目，已拒绝使用' }
                }
                if (!isValidReleaseAssetUrl(asset.downloadUrl, this.repo)) {
                    return { error: 'Nightly 更新清单包含不受信任的资产下载地址，已拒绝使用' }
                }
                if (typeof asset.sha256 !== 'string' || !SHA256_PATTERN.test(asset.sha256.trim())) {
                    return { error: 'Nightly 更新清单包含无效的资产 SHA-256 校验值，已拒绝使用' }
                }
                const kind = typeof asset.kind === 'string' ? asset.kind.trim() : ''
                const name = typeof asset.name === 'string' ? asset.name.trim() : ''
                if (!bundleUrl && (kind === 'bridge_bundle' || name === 'hikaria-bifrost-nightly-build.tar.gz')) {
                    bundleUrl = asset.downloadUrl.trim()
                    bundleSha256 = asset.sha256.trim().toLowerCase()
                }
            }
        }

        if (res.etag) this.persisted.etags.nightly = res.etag

        const latestShortSha =
            (typeof data.shortSha === 'string' && data.shortSha.trim()) || latestCommitSha.slice(0, 7)
        const latestBranch =
            (typeof data.branch === 'string' && data.branch.trim()) || fallbackBranch || this.defaultBranch
        const runNumber =
            typeof data.runNumber === 'number' && Number.isFinite(data.runNumber) && data.runNumber > 0
                ? Math.floor(data.runNumber)
                : 0
        const commitEpoch =
            typeof data.commitEpochSeconds === 'number' && Number.isFinite(data.commitEpochSeconds)
                ? data.commitEpochSeconds
                : 0
        const updatedEpoch =
            typeof data.updatedEpochSeconds === 'number' && Number.isFinite(data.updatedEpochSeconds)
                ? data.updatedEpochSeconds
                : 0
        const effectiveEpoch = commitEpoch > 0 ? commitEpoch : updatedEpoch
        const publishedAt = effectiveEpoch > 0 ? new Date(effectiveEpoch * 1000).toISOString() : ''
        const commitTitle = typeof data.commitTitle === 'string' ? data.commitTitle.trim().slice(0, 200) : ''
        const commitAuthor = typeof data.commitAuthor === 'string' ? data.commitAuthor.trim().slice(0, 100) : ''
        const rawHtmlUrl = typeof data.htmlUrl === 'string' ? data.htmlUrl.trim() : ''
        const releaseUrl = rawHtmlUrl.startsWith(`https://github.com/${this.repo}/`)
            ? rawHtmlUrl
            : `https://github.com/${this.repo}/releases/tag/nightly`

        const manifestCommit: ServerUpdateCommitEntry = {
            sha: latestCommitSha,
            shortSha: latestShortSha,
            message: commitTitle || (runNumber > 0 ? `CI Nightly #${runNumber}` : `Nightly ${latestShortSha}`),
            author: commitAuthor,
            date: publishedAt,
            url: `https://github.com/${this.repo}/commit/${latestCommitSha}`,
        }

        let hasUpdate = false
        let aheadBy = 0
        let commits: ServerUpdateCommitEntry[] = [manifestCommit]
        let migrationWarning = ''

        if (current.commitSha && SHA_PATTERN.test(current.commitSha)) {
            if (isSameCommitSha(current.commitSha, latestCommitSha)) {
                // 已是最新提交：零 api.github.com 调用！
                hasUpdate = false
                aheadBy = 0
            } else {
                hasUpdate = true
                aheadBy = 1
                // 仅在存在更新且 API 未处于限流退避窗口时，尽力补充提交历史与数据库迁移提示；
                // 无论 API 限流或报错，绝不让 Nightly 检测失败，优雅回退至 manifest 中的 commitTitle + commitAuthor。
                if (this.persisted.rateLimitResetAt <= this.nowFn()) {
                    const cmp = await this.fetchCompareDetails(current.commitSha, latestCommitSha)
                    if (cmp?.rateLimited) {
                        this.recordApiRateLimitQuietly(cmp.rateLimitResetAt || 0)
                    } else if (cmp && !cmp.failed) {
                        aheadBy = cmp.aheadBy
                        if (cmp.commits.length) commits = cmp.commits
                        migrationWarning = cmp.migrationWarning
                        if (cmp.status === 'behind' || cmp.status === 'identical') {
                            hasUpdate = false
                            aheadBy = 0
                        }
                    }
                }
            }
        } else {
            const remoteTime = Date.parse(publishedAt)
            const localTime = Date.parse(current.buildTime)
            if (Number.isFinite(remoteTime) && Number.isFinite(localTime)) {
                hasUpdate = remoteTime > localTime + 60_000
            } else {
                hasUpdate = true
            }
            if (hasUpdate && this.persisted.rateLimitResetAt <= this.nowFn()) {
                commits = await this.fetchRecentBranchCommits(latestBranch, commits)
            }
            aheadBy = hasUpdate ? commits.length || 1 : 0
        }

        const latestVersion = `${latestBranch}@${latestShortSha}`
        const releaseNotes = buildCommitNotes(commits)

        return {
            info: {
                checking: false,
                lastCheckedAt: this.nowFn(),
                hasUpdate,
                sourceType: 'nightly',
                latestVersion,
                latestCommitSha,
                latestShortSha,
                latestBranch,
                publishedAt,
                releaseUrl,
                releaseNotes,
                commits,
                aheadBy,
                migrationWarning,
                error: '',
                runNumber,
                bundleUrl,
                bundleSha256,
            },
        }
    }

    private async checkReleaseTrack(
        current: ServerUpdateCurrentInfo,
        fallbackBranch: string,
        allowEtag: boolean,
    ): Promise<{
        info?: ServerUpdateCheckInfo
        notFound?: boolean
        rateLimited?: boolean
        rateLimitResetAt?: number
        error?: string
    }> {
        const etag =
            allowEtag && this.persisted.cachedCheck?.sourceType === 'release' ? this.persisted.etags.release : undefined
        const res = await this.githubRequest(`/repos/${this.repo}/releases/latest`, etag)
        if (res.rateLimited) return { rateLimited: true, rateLimitResetAt: res.rateLimitResetAt }
        if (res.status === 404) return { notFound: true }
        if (res.status === 304 && this.persisted.cachedCheck?.sourceType === 'release') {
            return {
                info: {
                    ...emptyCheckInfo(),
                    ...this.persisted.cachedCheck,
                    checking: false,
                    error: '',
                },
            }
        }
        if (res.status < 200 || res.status >= 300 || !res.data) {
            return { error: `GitHub Release 接口返回 HTTP ${res.status}` }
        }

        if (res.etag) this.persisted.etags.release = res.etag
        const tagName = String(res.data.tag_name || '').trim()
        const releaseUrl = String(res.data.html_url || `https://github.com/${this.repo}/releases`).trim()
        const publishedAt = String(res.data.published_at || res.data.created_at || '').trim()
        const releaseNotes = String(res.data.body || '')
            .trim()
            .slice(0, MAX_RELEASE_NOTES_LEN)
        const latestBranch = String(res.data.target_commitish || fallbackBranch).trim()

        let latestCommitSha = ''
        if (tagName) {
            const commitRes = await this.githubRequest(`/repos/${this.repo}/commits/${encodeURIComponent(tagName)}`)
            if (commitRes.status === 200 && typeof commitRes.data?.sha === 'string') {
                latestCommitSha = commitRes.data.sha.trim()
            }
        }
        const latestShortSha = latestCommitSha ? latestCommitSha.slice(0, 7) : ''

        let hasUpdate = false
        const semverCmp = tagName && current.version ? compareSemver(tagName, current.version) : 0
        if (semverCmp > 0) {
            hasUpdate = true
        } else if (semverCmp === 0 && latestCommitSha && current.commitSha) {
            hasUpdate = !isSameCommitSha(latestCommitSha, current.commitSha)
        }

        let migrationWarning = ''
        let aheadBy = hasUpdate ? 1 : 0
        let commits: ServerUpdateCommitEntry[] = []
        if (hasUpdate && latestCommitSha && current.commitSha && SHA_PATTERN.test(current.commitSha)) {
            const cmp = await this.fetchCompareDetails(current.commitSha, latestCommitSha)
            if (cmp && !cmp.failed && !cmp.rateLimited) {
                aheadBy = cmp.aheadBy
                commits = cmp.commits
                migrationWarning = cmp.migrationWarning
                if (cmp.status === 'behind' || cmp.status === 'identical') {
                    hasUpdate = false
                }
            }
        }

        return {
            info: {
                checking: false,
                lastCheckedAt: this.nowFn(),
                hasUpdate,
                sourceType: 'release' as ServerUpdateSourceType,
                latestVersion: tagName || latestShortSha,
                latestCommitSha,
                latestShortSha,
                latestBranch,
                publishedAt,
                releaseUrl,
                releaseNotes,
                commits,
                aheadBy,
                migrationWarning,
                error: '',
                runNumber: 0,
                bundleUrl: '',
                bundleSha256: '',
            },
        }
    }

    private async checkBranchTrack(
        current: ServerUpdateCurrentInfo,
        branch: string,
        allowEtag: boolean,
    ): Promise<{
        info?: ServerUpdateCheckInfo
        rateLimited?: boolean
        rateLimitResetAt?: number
        error?: string
    }> {
        const etag =
            allowEtag && this.persisted.cachedCheck?.sourceType === 'branch' ? this.persisted.etags.commit : undefined
        const res = await this.githubRequest(`/repos/${this.repo}/commits/${encodeURIComponent(branch)}`, etag)
        if (res.rateLimited) return { rateLimited: true, rateLimitResetAt: res.rateLimitResetAt }
        if (res.status === 304 && this.persisted.cachedCheck?.sourceType === 'branch') {
            const cached: ServerUpdateCheckInfo = {
                ...emptyCheckInfo(),
                ...this.persisted.cachedCheck,
                checking: false,
                error: '',
            }
            if (isSameCommitSha(cached.latestCommitSha, current.commitSha)) {
                cached.hasUpdate = false
                cached.aheadBy = 0
            }
            return { info: cached }
        }
        if (res.status < 200 || res.status >= 300 || !res.data?.sha) {
            return { error: `GitHub 分支 ${branch} 查询返回 HTTP ${res.status}` }
        }

        if (res.etag) this.persisted.etags.commit = res.etag
        const latestCommitSha = String(res.data.sha).trim()
        const latestShortSha = latestCommitSha.slice(0, 7)
        const publishedAt = String(res.data.commit?.committer?.date || res.data.commit?.author?.date || '').trim()
        const releaseUrl = String(res.data.html_url || `https://github.com/${this.repo}/commits/${branch}`).trim()
        const headCommit = mapCommitItem(res.data, this.repo)

        let hasUpdate = false
        let aheadBy = 0
        let commits: ServerUpdateCommitEntry[] = headCommit ? [headCommit] : []
        let migrationWarning = ''

        if (current.commitSha && SHA_PATTERN.test(current.commitSha)) {
            if (isSameCommitSha(current.commitSha, latestCommitSha)) {
                hasUpdate = false
                aheadBy = 0
            } else {
                const cmp = await this.fetchCompareDetails(current.commitSha, latestCommitSha)
                if (cmp && !cmp.failed && !cmp.rateLimited) {
                    aheadBy = cmp.aheadBy
                    if (cmp.commits.length) commits = cmp.commits
                    migrationWarning = cmp.migrationWarning
                    hasUpdate = cmp.status === 'ahead' || (cmp.status === 'diverged' && cmp.aheadBy > 0)
                } else {
                    hasUpdate = true
                    aheadBy = 1
                    commits = await this.fetchRecentBranchCommits(branch, commits)
                }
            }
        } else {
            commits = await this.fetchRecentBranchCommits(branch, commits)
            const remoteTime = Date.parse(publishedAt)
            const localTime = Date.parse(current.buildTime)
            if (Number.isFinite(remoteTime) && Number.isFinite(localTime)) {
                hasUpdate = remoteTime > localTime + 60_000
            } else {
                hasUpdate = true
            }
            aheadBy = hasUpdate ? commits.length || 1 : 0
        }

        const latestVersion = `${branch}@${latestShortSha}`
        const releaseNotes = buildCommitNotes(commits)

        return {
            info: {
                checking: false,
                lastCheckedAt: this.nowFn(),
                hasUpdate,
                sourceType: 'branch',
                latestVersion,
                latestCommitSha,
                latestShortSha,
                latestBranch: branch,
                publishedAt,
                releaseUrl,
                releaseNotes,
                commits,
                aheadBy,
                migrationWarning,
                error: '',
                runNumber: 0,
                bundleUrl: '',
                bundleSha256: '',
            },
        }
    }

    private async fetchCompareDetails(
        baseSha: string,
        headSha: string,
    ): Promise<{
        status: string
        aheadBy: number
        commits: ServerUpdateCommitEntry[]
        migrationWarning: string
        rateLimited?: boolean
        rateLimitResetAt?: number
        failed?: boolean
    }> {
        try {
            const res = await this.githubRequest(
                `/repos/${this.repo}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`,
            )
            if (res.rateLimited) {
                return {
                    status: '',
                    aheadBy: 0,
                    commits: [],
                    migrationWarning: '',
                    rateLimited: true,
                    rateLimitResetAt: res.rateLimitResetAt,
                }
            }
            if (res.status !== 200 || !res.data) {
                return { status: '', aheadBy: 0, commits: [], migrationWarning: '', failed: true }
            }
            const rawCommits = Array.isArray(res.data.commits) ? res.data.commits : []
            const commits = rawCommits
                .slice(-MAX_COMMITS_SUMMARY)
                .reverse()
                .map((item: any) => mapCommitItem(item, this.repo))
                .filter((item: ServerUpdateCommitEntry | null): item is ServerUpdateCommitEntry => item !== null)
            return {
                status: String(res.data.status || ''),
                aheadBy: typeof res.data.ahead_by === 'number' ? res.data.ahead_by : commits.length,
                commits,
                migrationWarning: detectMigrationWarningFromFiles(res.data.files),
            }
        } catch {
            return { status: '', aheadBy: 0, commits: [], migrationWarning: '', failed: true }
        }
    }

    private async fetchRecentBranchCommits(
        branch: string,
        fallback: ServerUpdateCommitEntry[],
    ): Promise<ServerUpdateCommitEntry[]> {
        try {
            const res = await this.githubRequest(
                `/repos/${this.repo}/commits?sha=${encodeURIComponent(branch)}&per_page=${MAX_COMMITS_SUMMARY}`,
            )
            if (res.rateLimited) {
                this.recordApiRateLimitQuietly(res.rateLimitResetAt)
                return fallback
            }
            if (res.status !== 200 || !Array.isArray(res.data)) return fallback
            const mapped = res.data
                .map((item: any) => mapCommitItem(item, this.repo))
                .filter((item: ServerUpdateCommitEntry | null): item is ServerUpdateCommitEntry => item !== null)
            return mapped.length ? mapped : fallback
        } catch {
            return fallback
        }
    }
}
