import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { ServerUpdateCurrentInfo, ServerUpdateInfo } from '@icalingua/types/ServerUpdate'
import { compareSemver, GithubUpdateChecker, type GithubFetchFn, type GithubFetchResponse } from '../githubChecker'
import { ServerUpdateManager } from '../index'

const makeResponse = (status: number, body: unknown, headers: Record<string, string> = {}): GithubFetchResponse => {
    const lowered = new Map<string, string>()
    for (const [k, v] of Object.entries(headers)) lowered.set(k.toLowerCase(), v)
    return {
        status,
        headers: { get: (name: string) => lowered.get(name.toLowerCase()) ?? null },
        json: async () => body,
        text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    }
}

const withTempDir = async (fn: (dir: string) => Promise<void>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-gh-check-'))
    try {
        await fn(dir)
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
}

const VALID_BUNDLE_SHA256 = 'a'.repeat(64)
const NIGHTLY_MANIFEST_URL =
    'https://github.com/7yunluo/Hikaria-Bifrost/releases/download/nightly/build-meta-bifrost.json'
const NIGHTLY_BUNDLE_URL =
    'https://github.com/7yunluo/Hikaria-Bifrost/releases/download/nightly/hikaria-bifrost-nightly-build.tar.gz'

const baseCurrent: ServerUpdateCurrentInfo = {
    version: '2.26.10',
    protocolVersion: '2.26.10',
    commitSha: '1111111111111111111111111111111111111111',
    shortSha: '1111111',
    branch: 'develop',
    buildTime: '2027-01-01T00:00:00.000Z',
    bootId: 'boot-1',
}

const makeNightlyManifest = (overrides: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    component: 'bifrost',
    versionName: '2.26.10',
    protocolVersion: '2.26.10',
    commitSha: baseCurrent.commitSha,
    shortSha: baseCurrent.shortSha,
    commitEpochSeconds: 1_798_848_000,
    commitTitle: 'feat(update): nightly per-commit CI',
    commitAuthor: '7Yunluo',
    runId: 987654,
    runNumber: 42,
    workflowFile: 'nightly-release.yml',
    branch: 'develop',
    updatedEpochSeconds: 1_798_848_100,
    htmlUrl: 'https://github.com/7yunluo/Hikaria-Bifrost/actions/runs/987654',
    releaseTag: 'nightly',
    assets: [
        {
            name: 'hikaria-bifrost-nightly-build.tar.gz',
            kind: 'bridge_bundle',
            sizeBytes: 1_234_567,
            sha256: VALID_BUNDLE_SHA256,
            downloadUrl: NIGHTLY_BUNDLE_URL,
        },
    ],
    ...overrides,
})

test('compareSemver handles v-prefix and prerelease ordering', () => {
    assert.equal(compareSemver('v2.27.0', '2.26.10'), 1)
    assert.equal(compareSemver('2.26.10', 'v2.26.10'), 0)
    assert.equal(compareSemver('2.26.9', '2.26.10'), -1)
    assert.equal(compareSemver('2.27.0', '2.27.0-rc.1'), 1)
})

test('auto channel checks nightly manifest with ZERO api.github.com calls when up-to-date and honors 304 ETag', async () => {
    await withTempDir(async (dir) => {
        const seenRequests: Array<{ url: string; headers?: Record<string, string> }> = []
        let apiCalls = 0

        const fetchFn: GithubFetchFn = async (url, init) => {
            seenRequests.push({ url, headers: init?.headers })
            if (url.startsWith('https://api.github.com/')) {
                apiCalls++
                throw new Error(`Unexpected api.github.com call when up-to-date: ${url}`)
            }
            if (url === NIGHTLY_MANIFEST_URL) {
                if (init?.headers?.['If-None-Match'] === '"nightly-etag-1"') {
                    return makeResponse(304, null, { etag: '"nightly-etag-1"' })
                }
                return makeResponse(200, makeNightlyManifest(), { etag: '"nightly-etag-1"' })
            }
            throw new Error(`Unexpected URL: ${url}`)
        }

        const checker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'update_config.json'),
            getCurrentInfo: () => baseCurrent,
            fetchFn,
        })

        // Single-flight deduplication
        const [first, second] = await Promise.all([checker.check(false), checker.check(false)])
        assert.equal(apiCalls, 0)
        assert.equal(seenRequests.length, 1)
        assert.equal(seenRequests[0].headers?.Accept, 'application/json')
        assert.equal(seenRequests[0].headers?.['Cache-Control'], 'no-cache')
        assert.equal(first.sourceType, 'nightly')
        assert.equal(first.hasUpdate, false)
        assert.equal(first.aheadBy, 0)
        assert.equal(first.runNumber, 42)
        assert.equal(first.bundleUrl, NIGHTLY_BUNDLE_URL)
        assert.equal(first.bundleSha256, VALID_BUNDLE_SHA256)
        assert.equal(first.error, '')
        assert.equal(second.latestCommitSha, baseCurrent.commitSha)

        // Second check sends If-None-Match and reuses cached nightly state on 304
        const cached = await checker.check(false)
        assert.equal(apiCalls, 0)
        assert.equal(seenRequests.length, 2)
        assert.equal(seenRequests[1].headers?.['If-None-Match'], '"nightly-etag-1"')
        assert.equal(cached.sourceType, 'nightly')
        assert.equal(cached.hasUpdate, false)
        assert.equal(cached.runNumber, 42)
        assert.equal(cached.bundleSha256, VALID_BUNDLE_SHA256)
    })
})

test('auto channel detects per-commit nightly update, enriches migrationWarning, and falls back cleanly when API is rate-limited', async () => {
    await withTempDir(async (dir) => {
        const newSha = '2222222222222222222222222222222222222222'
        let rateLimitCompare = false
        let now = 1_798_900_000_000

        const fetchFn: GithubFetchFn = async (url) => {
            if (url === NIGHTLY_MANIFEST_URL) {
                return makeResponse(
                    200,
                    makeNightlyManifest({
                        commitSha: newSha,
                        shortSha: '2222222',
                        runNumber: 43,
                        commitTitle: 'feat(update): safe prebuilt bundle updater',
                        commitAuthor: '7Yunluo',
                    }),
                )
            }
            if (url.includes(`/compare/${baseCurrent.commitSha}...${newSha}`)) {
                if (rateLimitCompare) {
                    return makeResponse(
                        403,
                        { message: 'API rate limit exceeded' },
                        {
                            'x-ratelimit-remaining': '0',
                            'x-ratelimit-reset': String(Math.floor((now + 900_000) / 1000)),
                        },
                    )
                }
                return makeResponse(200, {
                    status: 'ahead',
                    ahead_by: 2,
                    commits: [
                        {
                            sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                            html_url: 'https://github.com/7yunluo/Hikaria-Bifrost/commit/aaaaaaa',
                            commit: { message: 'fix: cleanup', author: { name: 'Dev', date: '2027-01-02T07:00:00Z' } },
                        },
                        {
                            sha: newSha,
                            html_url: `https://github.com/7yunluo/Hikaria-Bifrost/commit/${newSha}`,
                            commit: {
                                message: 'feat(update): safe prebuilt bundle updater',
                                author: { name: '7Yunluo', date: '2027-01-02T08:00:00Z' },
                            },
                        },
                    ],
                    files: [{ filename: 'packages/storageProviders/SQLUpgradeScript/27to28.ts' }],
                })
            }
            throw new Error(`Unexpected URL: ${url}`)
        }

        // 1. With API available: enriched commits + migrationWarning
        const checker1 = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'cfg1.json'),
            getCurrentInfo: () => baseCurrent,
            fetchFn,
            nowFn: () => now,
        })
        const enriched = await checker1.check(true)
        assert.equal(enriched.sourceType, 'nightly')
        assert.equal(enriched.hasUpdate, true)
        assert.equal(enriched.latestVersion, 'develop@2222222')
        assert.equal(enriched.runNumber, 43)
        assert.equal(enriched.aheadBy, 2)
        assert.equal(enriched.commits.length, 2)
        assert.ok(enriched.migrationWarning.includes('数据库迁移脚本'))
        assert.equal(enriched.bundleUrl, NIGHTLY_BUNDLE_URL)
        assert.equal(enriched.bundleSha256, VALID_BUNDLE_SHA256)
        assert.equal(enriched.error, '')

        // 2. With API rate-limited (403): NEVER fails check, falls back cleanly to manifest commitTitle + commitAuthor!
        rateLimitCompare = true
        const checker2 = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'cfg2.json'),
            getCurrentInfo: () => baseCurrent,
            fetchFn,
            nowFn: () => now,
        })
        const resilient = await checker2.check(false)
        assert.equal(resilient.sourceType, 'nightly')
        assert.equal(resilient.hasUpdate, true)
        assert.equal(resilient.error, '')
        assert.equal(resilient.runNumber, 43)
        assert.equal(resilient.commits.length, 1)
        assert.equal(resilient.commits[0].message, 'feat(update): safe prebuilt bundle updater')
        assert.equal(resilient.commits[0].author, '7Yunluo')
        assert.ok(resilient.releaseNotes.includes('safe prebuilt bundle updater'))
        assert.ok(resilient.releaseNotes.includes('7Yunluo'))

        // Subsequent non-forced check while API is in rate-limit backoff STILL succeeds via zero-rate-limit manifest!
        const resilientAgain = await checker2.check(false)
        assert.equal(resilientAgain.sourceType, 'nightly')
        assert.equal(resilientAgain.hasUpdate, true)
        assert.equal(resilientAgain.error, '')
    })
})

test('auto channel rejects tampered nightly manifest URLs or invalid sha256', async () => {
    await withTempDir(async (dir) => {
        const badUrlChecker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'bad-url.json'),
            getCurrentInfo: () => baseCurrent,
            fetchFn: async () =>
                makeResponse(
                    200,
                    makeNightlyManifest({
                        assets: [
                            {
                                name: 'hikaria-bifrost-nightly-build.tar.gz',
                                kind: 'bridge_bundle',
                                sizeBytes: 100,
                                sha256: VALID_BUNDLE_SHA256,
                                downloadUrl: 'https://evil.example.com/payload.tar.gz',
                            },
                        ],
                    }),
                ),
        })
        const badUrlRes = await badUrlChecker.check(true)
        assert.equal(badUrlRes.hasUpdate, false)
        assert.ok(badUrlRes.error.includes('不受信任'))

        const badShaChecker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'bad-sha.json'),
            getCurrentInfo: () => baseCurrent,
            fetchFn: async () =>
                makeResponse(
                    200,
                    makeNightlyManifest({
                        assets: [
                            {
                                name: 'hikaria-bifrost-nightly-build.tar.gz',
                                kind: 'bridge_bundle',
                                sizeBytes: 100,
                                sha256: 'not-a-valid-sha256',
                                downloadUrl: NIGHTLY_BUNDLE_URL,
                            },
                        ],
                    }),
                ),
        })
        const badShaRes = await badShaChecker.check(true)
        assert.equal(badShaRes.hasUpdate, false)
        assert.ok(badShaRes.error.includes('SHA-256'))
    })
})

test('auto channel falls back cleanly from 404 nightly manifest to branch track with migrationWarning and 304 ETag', async () => {
    await withTempDir(async (dir) => {
        const seenHeaders: Array<{ url: string; etag?: string }> = []
        let commitCalls = 0
        const newSha = '3333333333333333333333333333333333333333'

        const fetchFn: GithubFetchFn = async (url, init) => {
            seenHeaders.push({ url, etag: init?.headers?.['If-None-Match'] })
            if (url === NIGHTLY_MANIFEST_URL) {
                return makeResponse(404, { message: 'Not Found' })
            }
            if (url.endsWith('/commits/develop')) {
                commitCalls++
                if (init?.headers?.['If-None-Match'] === '"etag-dev-1"') {
                    return makeResponse(304, null, { etag: '"etag-dev-1"' })
                }
                return makeResponse(
                    200,
                    {
                        sha: newSha,
                        html_url: `https://github.com/7yunluo/Hikaria-Bifrost/commit/${newSha}`,
                        commit: {
                            message: 'feat(update): add server self-update',
                            author: { name: '7Yunluo', date: '2027-01-02T08:00:00Z' },
                        },
                    },
                    { etag: '"etag-dev-1"' },
                )
            }
            if (url.includes(`/compare/${baseCurrent.commitSha}...${newSha}`)) {
                return makeResponse(200, {
                    status: 'ahead',
                    ahead_by: 2,
                    commits: [
                        {
                            sha: newSha,
                            html_url: `https://github.com/7yunluo/Hikaria-Bifrost/commit/${newSha}`,
                            commit: {
                                message: 'feat(update): add server self-update',
                                author: { name: '7Yunluo', date: '2027-01-02T08:00:00Z' },
                            },
                        },
                    ],
                    files: [{ filename: 'packages/storageProviders/SQLUpgradeScript/27to28.ts' }],
                })
            }
            throw new Error(`Unexpected URL: ${url}`)
        }

        const checker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'update_config.json'),
            getCurrentInfo: () => baseCurrent,
            fetchFn,
        })

        const first = await checker.check(false)
        assert.equal(commitCalls, 1)
        assert.equal(first.sourceType, 'branch')
        assert.equal(first.hasUpdate, true)
        assert.equal(first.latestCommitSha, newSha)
        assert.equal(first.runNumber, 0)
        assert.equal(first.bundleUrl, '')
        assert.ok(first.migrationWarning.includes('数据库迁移脚本'))

        const cached = await checker.check(false)
        assert.equal(commitCalls, 2)
        const secondCommitReq = seenHeaders.filter((h) => h.url.endsWith('/commits/develop'))[1]
        assert.equal(secondCommitReq.etag, '"etag-dev-1"')
        assert.equal(cached.sourceType, 'branch')
        assert.equal(cached.hasUpdate, true)
        assert.equal(cached.error, '')
    })
})

test('explicit release and branch channels query their respective endpoints only', async () => {
    await withTempDir(async (dir) => {
        const tagSha = '4444444444444444444444444444444444444444'
        const seenReleaseUrls: string[] = []
        const releaseChecker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'release.json'),
            yamlChannel: 'release',
            getCurrentInfo: () => baseCurrent,
            fetchFn: async (url) => {
                seenReleaseUrls.push(url)
                if (url.endsWith('/releases/latest')) {
                    return makeResponse(200, {
                        tag_name: 'v2.27.0',
                        html_url: 'https://github.com/7yunluo/Hikaria-Bifrost/releases/tag/v2.27.0',
                        published_at: '2027-01-02T09:00:00Z',
                        target_commitish: 'develop',
                        body: '## Highlights\n- Safe one-click update',
                    })
                }
                if (url.endsWith('/commits/v2.27.0')) {
                    return makeResponse(200, { sha: tagSha })
                }
                if (url.includes('/compare/')) {
                    return makeResponse(200, { status: 'ahead', ahead_by: 3, commits: [], files: [] })
                }
                throw new Error(`Unexpected URL: ${url}`)
            },
        })

        const relInfo = await releaseChecker.check(true)
        assert.equal(relInfo.sourceType, 'release')
        assert.equal(relInfo.hasUpdate, true)
        assert.equal(relInfo.latestVersion, 'v2.27.0')
        assert.ok(seenReleaseUrls.every((u) => !u.includes('build-meta-bifrost.json')))

        // Release 404 reports clear Chinese guidance
        const checker404 = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'release404.json'),
            yamlChannel: 'release',
            getCurrentInfo: () => baseCurrent,
            fetchFn: async () => makeResponse(404, { message: 'Not Found' }),
        })
        const info404 = await checker404.check(true)
        assert.equal(info404.sourceType, 'none')
        assert.equal(info404.hasUpdate, false)
        assert.ok(info404.error.includes('Release'))

        // Branch channel hits /commits/develop directly without nightly or releases
        const seenBranchUrls: string[] = []
        const branchChecker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'branch.json'),
            yamlChannel: 'branch',
            getCurrentInfo: () => baseCurrent,
            fetchFn: async (url) => {
                seenBranchUrls.push(url)
                if (url.endsWith('/commits/develop')) {
                    return makeResponse(200, {
                        sha: baseCurrent.commitSha,
                        html_url: `https://github.com/7yunluo/Hikaria-Bifrost/commit/${baseCurrent.commitSha}`,
                        commit: { message: 'same', author: { name: '7Yunluo', date: '2027-01-02T09:00:00Z' } },
                    })
                }
                throw new Error(`Unexpected URL: ${url}`)
            },
        })
        const brInfo = await branchChecker.check(true)
        assert.equal(brInfo.sourceType, 'branch')
        assert.equal(brInfo.hasUpdate, false)
        assert.deepEqual(seenBranchUrls, ['https://api.github.com/repos/7yunluo/Hikaria-Bifrost/commits/develop'])
    })
})

test('supports triggerRefreshIfStale, ServerUpdateManager.getInfo() async refresh, rate limit backoff, and minute-level config clamping/migration', async () => {
    await withTempDir(async (dir) => {
        let now = 1_700_000_000_000
        let manifestRequests = 0
        let statusNotifications = 0

        const checker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'stale.json'),
            getCurrentInfo: () => baseCurrent,
            nowFn: () => now,
            onStatusChange: () => {
                statusNotifications++
            },
            fetchFn: async (url) => {
                if (url === NIGHTLY_MANIFEST_URL) {
                    manifestRequests++
                    return makeResponse(200, makeNightlyManifest({ runNumber: 50 + manifestRequests }))
                }
                throw new Error(`Unexpected URL: ${url}`)
            },
        })

        // Default config: 15 minutes (compat checkIntervalHours: 1)
        assert.equal(checker.getConfig().checkIntervalMinutes, 15)
        assert.equal(checker.getConfig().checkIntervalHours, 1)

        // Initial stale trigger fires async check
        assert.equal(checker.triggerRefreshIfStale(120_000), true)
        await new Promise((r) => setTimeout(r, 40))
        assert.equal(manifestRequests, 1)
        assert.ok(statusNotifications >= 1)

        // Within 120s window -> does NOT trigger
        now += 60_000
        assert.equal(checker.triggerRefreshIfStale(120_000), false)
        assert.equal(manifestRequests, 1)

        // Past 120s window -> triggers async refresh
        now += 70_000
        assert.equal(checker.triggerRefreshIfStale(120_000), true)
        await new Promise((r) => setTimeout(r, 40))
        assert.equal(manifestRequests, 2)
        assert.equal(checker.getCheckInfo().runNumber, 52)

        // Disabled autoCheckEnabled -> does NOT trigger
        checker.updateConfig({ autoCheckEnabled: false })
        now += 300_000
        assert.equal(checker.triggerRefreshIfStale(120_000), false)
        assert.equal(manifestRequests, 2)

        // Minute-level clamping & backward-compat hours
        assert.equal(checker.updateConfig({ checkIntervalMinutes: 1 }).checkIntervalMinutes, 5)
        assert.equal(checker.getConfig().checkIntervalHours, 1)
        assert.equal(checker.updateConfig({ checkIntervalMinutes: 99_999 }).checkIntervalMinutes, 10_080)
        assert.equal(checker.getConfig().checkIntervalHours, 168)

        // Prefer checkIntervalMinutes when BOTH checkIntervalMinutes and checkIntervalHours are provided
        const both = checker.updateConfig({ checkIntervalMinutes: 30, checkIntervalHours: 12 })
        assert.equal(both.checkIntervalMinutes, 30)
        assert.equal(both.checkIntervalHours, 1)

        // Legacy checkIntervalHours-only update still works
        const hoursOnly = checker.updateConfig({ checkIntervalHours: 6 })
        assert.equal(hoursOnly.checkIntervalMinutes, 360)
        assert.equal(hoursOnly.checkIntervalHours, 6)

        // Persistence & reload
        const reloaded = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'stale.json'),
            getCurrentInfo: () => baseCurrent,
            fetchFn: async () => makeResponse(404, {}),
        })
        assert.equal(reloaded.getConfig().autoCheckEnabled, false)
        assert.equal(reloaded.getConfig().checkIntervalMinutes, 360)
        assert.equal(reloaded.getConfig().checkIntervalHours, 6)

        // Legacy file migration (only checkIntervalHours on disk)
        const legacyPath = path.join(dir, 'legacy.json')
        fs.writeFileSync(
            legacyPath,
            JSON.stringify({ version: 1, autoCheckEnabled: true, checkIntervalHours: 4, channel: 'auto', etags: {} }),
        )
        const migrated = new GithubUpdateChecker({
            configFilePath: legacyPath,
            getCurrentInfo: () => baseCurrent,
            fetchFn: async () => makeResponse(404, {}),
        })
        assert.equal(migrated.getConfig().checkIntervalMinutes, 240)
        assert.equal(migrated.getConfig().checkIntervalHours, 4)

        // Rate limit backoff on branch channel
        let apiRequests = 0
        const rlChecker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'rl.json'),
            yamlChannel: 'branch',
            getCurrentInfo: () => baseCurrent,
            nowFn: () => now,
            fetchFn: async () => {
                apiRequests++
                return makeResponse(
                    403,
                    { message: 'API rate limit exceeded' },
                    {
                        'x-ratelimit-remaining': '0',
                        'x-ratelimit-reset': String(Math.floor((now + 600_000) / 1000)),
                    },
                )
            },
        })
        const rl1 = await rlChecker.check(false)
        assert.equal(apiRequests, 1)
        assert.ok(rl1.error.includes('速率限制'))
        const rl2 = await rlChecker.check(false)
        assert.equal(apiRequests, 1)
        assert.ok(rl2.error.includes('速率受限'))

        // ServerUpdateManager.getInfo() triggers non-blocking stale refresh and broadcasts status when complete
        const broadcasts: ServerUpdateInfo[] = []
        const mgr = new ServerUpdateManager({
            explicitMode: 'docker',
            dataDir: path.join(dir, 'mgr-data'),
            onBroadcastStatus: (info) => broadcasts.push(info),
            fetchFn: async (url) => {
                if (url === NIGHTLY_MANIFEST_URL) {
                    return makeResponse(
                        200,
                        makeNightlyManifest({
                            commitSha: '9999999999999999999999999999999999999999',
                            shortSha: '9999999',
                            runNumber: 77,
                        }),
                    )
                }
                return makeResponse(404, {})
            },
        })
        const immediate = mgr.getInfo()
        assert.equal(immediate.check.sourceType, 'none')
        await new Promise((r) => setTimeout(r, 60))
        mgr.stop()
        assert.ok(
            broadcasts.some((b) => b.check.sourceType === 'nightly' && b.check.runNumber === 77),
            'Expected ServerUpdateManager.getInfo() to push serverUpdate:status asynchronously',
        )
    })
})

test('nightlyManifestRequest enforces HTTPS-only manual redirects (<=5 hops), strips cross-origin headers, and bounds manifest size', async () => {
    await withTempDir(async (dir) => {
        const assetHostUrl =
            'https://objects.githubusercontent.com/github-production-release-asset/build-meta-bifrost.json'
        const seenCalls: Array<{ url: string; headers?: Record<string, string>; redirect?: string }> = []

        // 1. 302 -> HTTPS asset host succeeds, passes redirect:'manual', forwards If-None-Match on hop 1 for 304, never sends Authorization
        const okChecker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'redir-ok.json'),
            githubToken: 'ghp_secret_should_never_leak',
            getCurrentInfo: () => baseCurrent,
            fetchFn: async (url, init) => {
                seenCalls.push({ url, headers: init?.headers, redirect: init?.redirect })
                if (url === NIGHTLY_MANIFEST_URL) {
                    return makeResponse(302, '', { location: assetHostUrl })
                }
                if (url === assetHostUrl) {
                    if (init?.headers?.['If-None-Match'] === '"cdn-etag-88"') {
                        return makeResponse(304, '', { etag: '"cdn-etag-88"' })
                    }
                    return makeResponse(200, makeNightlyManifest({ runNumber: 88 }), { etag: '"cdn-etag-88"' })
                }
                throw new Error(`Unexpected URL: ${url}`)
            },
        })
        const okRes = await okChecker.check(true)
        assert.equal(okRes.sourceType, 'nightly')
        assert.equal(okRes.runNumber, 88)
        assert.equal(okRes.error, '')
        assert.equal(seenCalls.length, 2)
        assert.equal(seenCalls[0].redirect, 'manual')
        assert.equal(seenCalls[1].redirect, 'manual')
        assert.equal(seenCalls[0].headers?.Authorization, undefined)
        assert.equal(seenCalls[1].headers?.Authorization, undefined)

        // Second check after 302 forwards If-None-Match to asset host and receives 304 cleanly
        const ok304 = await okChecker.check(false)
        assert.equal(ok304.sourceType, 'nightly')
        assert.equal(ok304.runNumber, 88)
        assert.equal(ok304.error, '')
        assert.equal(seenCalls.length, 4)
        assert.equal(seenCalls[3].url, assetHostUrl)
        assert.equal(seenCalls[3].headers?.['If-None-Match'], '"cdn-etag-88"')
        assert.equal(seenCalls[3].headers?.Authorization, undefined)

        // 2. 302 -> http:// downgrade rejected
        const downgradeChecker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'redir-http.json'),
            getCurrentInfo: () => baseCurrent,
            fetchFn: async (url) => {
                if (url === NIGHTLY_MANIFEST_URL) {
                    return makeResponse(302, '', { location: 'http://objects.githubusercontent.com/evil.json' })
                }
                throw new Error(`Should never follow HTTP downgrade: ${url}`)
            },
        })
        const downRes = await downgradeChecker.check(true)
        assert.equal(downRes.hasUpdate, false)
        assert.ok(downRes.error.includes('非 HTTPS'))

        // 3. 302 with embedded credentials rejected
        const credChecker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'redir-cred.json'),
            getCurrentInfo: () => baseCurrent,
            fetchFn: async () =>
                makeResponse(302, '', { location: 'https://user:pass@objects.githubusercontent.com/meta.json' }),
        })
        const credRes = await credChecker.check(true)
        assert.ok(credRes.error.includes('凭据'))

        // 4. >5 redirect hops rejected
        let hopCount = 0
        const loopChecker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'redir-loop.json'),
            getCurrentInfo: () => baseCurrent,
            fetchFn: async (url) => {
                hopCount++
                return makeResponse(302, '', { location: `${url}?hop=${hopCount}` })
            },
        })
        const loopRes = await loopChecker.check(true)
        assert.equal(hopCount, 6)
        assert.ok(loopRes.error.includes('重定向次数超过安全上限'))

        // 5. Oversized manifest (> 1 MiB) rejected before JSON.parse
        const bigChecker = new GithubUpdateChecker({
            configFilePath: path.join(dir, 'big-manifest.json'),
            getCurrentInfo: () => baseCurrent,
            fetchFn: async () => makeResponse(200, { huge: 'x' }, { 'content-length': String(2 * 1024 * 1024) }),
        })
        const bigRes = await bigChecker.check(true)
        assert.ok(bigRes.error.includes('超过安全上限'))
    })
})

test('ServerUpdateManager.applyUpdate rejects prebuilt_bundle target SHA mismatch and stale-cache errors instead of silently installing', async () => {
    await withTempDir(async (dir) => {
        const buildDir = path.join(dir, 'build')
        const dataDir = path.join(dir, 'data')
        fs.mkdirSync(buildDir, { recursive: true })
        fs.mkdirSync(dataDir, { recursive: true })
        fs.writeFileSync(path.join(buildDir, 'index.js'), 'console.log("ok")\n')
        fs.writeFileSync(
            path.join(buildDir, 'package.json'),
            JSON.stringify({ name: 'icalingua-bridge-oicq', version: '2.26.10' }),
        )

        const shaA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        const shaB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
        let phase: 'shaA' | 'shaB' | 'error' = 'shaA'

        const mgr = new ServerUpdateManager({
            explicitMode: 'prebuilt_bundle',
            buildInfoDir: buildDir,
            dataDir,
            fetchFn: async (url) => {
                if (url === NIGHTLY_MANIFEST_URL) {
                    if (phase === 'error') {
                        return makeResponse(503, { message: 'Service Unavailable' })
                    }
                    const sha = phase === 'shaA' ? shaA : shaB
                    return makeResponse(200, makeNightlyManifest({ commitSha: sha, shortSha: sha.slice(0, 7) }))
                }
                return makeResponse(404, {})
            },
        })

        // Populate initial check with shaA
        await mgr.checkNow(true)
        assert.equal(mgr.getInfo(false).check.latestCommitSha, shaA)

        // Malformed requested SHA rejected immediately
        const badSha = await mgr.applyUpdate({ targetCommitSha: 'not-a-sha;rm' })
        assert.equal(badSha.ok, false)
        assert.ok(badSha.error?.includes('无效'))

        // Rolling nightly moves to shaB while user confirmed shaA -> MUST reject, never silently install shaB!
        phase = 'shaB'
        const mismatchRes = await mgr.applyUpdate({ targetCommitSha: shaA })
        assert.equal(mismatchRes.ok, false)
        assert.ok(mismatchRes.error?.includes('不一致'))
        assert.equal(mismatchRes.info.check.latestCommitSha, shaB)

        // Manifest refresh fails (HTTP 503) -> MUST abort instead of reusing stale bundleUrl/bundleSha256!
        phase = 'error'
        const staleErrRes = await mgr.applyUpdate({ targetCommitSha: shaA })
        assert.equal(staleErrRes.ok, false)
        assert.ok(staleErrRes.error?.includes('刷新 Nightly 更新清单失败'))

        mgr.stop()
    })
})
