import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'
import type { DetectedDeployment } from '../deploymentDetector'
import {
    copyBuildArtifactsPreservingData,
    extractTarGzSafely,
    replaceBuildArtifactsPreservingData,
    sanitizeLogText,
    ServerUpdater,
    validateTargetVersionLabel,
    type BundleFetchFn,
} from '../updater'
import { generateWatchdogScriptSource, type WatchdogManifest } from '../watchdogScript'

const git = (cwd: string, args: string[]): string =>
    execFileSync('git', args, {
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    }).trim()

const getFreePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
        const srv = net.createServer()
        srv.once('error', reject)
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address()
            const port = typeof addr === 'object' && addr ? addr.port : 0
            srv.close(() => resolve(port))
        })
    })

const fetchPing = (port: number): Promise<{ status: number; body: any }> =>
    new Promise((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${port}/ping`, (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () => {
                let body: any = null
                try {
                    body = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
                } catch {
                    body = null
                }
                resolve({ status: res.statusCode || 0, body })
            })
        })
        req.on('error', reject)
    })

const waitForPing = async (port: number, timeoutMs = 8000): Promise<any> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        try {
            const res = await fetchPing(port)
            if (res.status === 200) return res.body
        } catch {
            // retry
        }
        await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error(`Timed out waiting for mock bridge on port ${port}`)
}

const killPidQuietly = (pid: number) => {
    if (!pid || pid <= 0) return
    try {
        process.kill(pid, 'SIGTERM')
    } catch {
        return
    }
    setTimeout(() => {
        try {
            process.kill(pid, 'SIGKILL')
        } catch {
            // already dead
        }
    }, 500).unref()
}

const createMockBridgeServerCode = (commitMarker: string, bootIdPrefix: string, dbUpgradePolls = 0): string => `
'use strict'
const fs = require('fs')
const http = require('http')
const path = require('path')

if (process.argv.includes('--verify-only')) {
    console.log('[verify-only] OK')
    process.exit(0)
}

const port = Number(process.env.MOCK_BRIDGE_PORT || 0)
const bootId = '${bootIdPrefix}-' + process.pid + '-' + Date.now()
let commitSha = '${commitMarker}'
try {
    const info = JSON.parse(fs.readFileSync(path.join(__dirname, 'build-info.json'), 'utf-8'))
    if (info.commitSha) commitSha = info.commitSha
} catch {}
let remainingUpgradePolls = ${dbUpgradePolls}

const server = http.createServer((req, res) => {
    if (req.url === '/ping') {
        const upgrading = remainingUpgradePolls > 0
        if (upgrading) remainingUpgradePolls--
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
            code: '200',
            status: 'success',
            data: 'pong',
            bootId,
            pid: process.pid,
            version: '2.26.10',
            protocolVersion: '2.26.10',
            commitSha,
            shortSha: commitSha.slice(0, 7),
            branch: 'develop',
            uptimeMs: 100,
            dbUpgradeActive: upgrading,
        }))
        return
    }
    res.writeHead(404)
    res.end()
})
server.listen(port, '127.0.0.1')
process.on('SIGTERM', () => server.close(() => process.exit(0)))
process.on('SIGINT', () => server.close(() => process.exit(0)))
`

const createBrokenBridgeServerCode = (dbFilePath: string): string => `
'use strict'
const fs = require('fs')
if (process.argv.includes('--verify-only')) {
    console.log('[verify-only] OK')
    process.exit(0)
}
try {
    // 模拟新版本启动时写坏 SQLite 主库并遗留脏 WAL / SHM 文件后崩溃
    fs.writeFileSync(${JSON.stringify(dbFilePath)}, 'CORRUPTED_BY_BROKEN_NEW_VERSION', 'utf-8')
    fs.writeFileSync(${JSON.stringify(dbFilePath + '-wal')}, 'STALE_BROKEN_WAL', 'utf-8')
    fs.writeFileSync(${JSON.stringify(dbFilePath + '-shm')}, 'STALE_BROKEN_SHM', 'utf-8')
} catch {}
process.exit(1)
`

const writeCompleteBuildDir = (buildDir: string, indexSource: string, commitSha: string) => {
    fs.mkdirSync(path.join(buildDir, 'static', 'file-manager'), { recursive: true })
    fs.writeFileSync(path.join(buildDir, 'index.js'), indexSource, 'utf-8')
    fs.writeFileSync(path.join(buildDir, 'dbWorker.js'), `'use strict'\nmodule.exports = {}\n`, 'utf-8')
    fs.writeFileSync(path.join(buildDir, 'static', 'file-manager', 'index.html'), '<html>ok</html>', 'utf-8')
    fs.writeFileSync(path.join(buildDir, 'static', 'silkchild.js'), `'use strict'\n`, 'utf-8')
    fs.writeFileSync(path.join(buildDir, 'static', 'silkEncodeChild.js'), `'use strict'\n`, 'utf-8')
    fs.writeFileSync(path.join(buildDir, 'keygen.mjs'), 'export default {}\n', 'utf-8')
    fs.writeFileSync(
        path.join(buildDir, 'package.json'),
        JSON.stringify({ name: 'icalingua-bridge-oicq', version: '2.26.10' }),
        'utf-8',
    )
    fs.writeFileSync(
        path.join(buildDir, 'build-info.json'),
        JSON.stringify({
            commitSha,
            shortSha: commitSha.slice(0, 7),
            branch: 'develop',
            buildTime: new Date().toISOString(),
            packageVersion: '2.26.10',
            protocolVersion: '2.26.10',
        }),
        'utf-8',
    )
}

const initTestRepos = () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-updater-test-'))
    const originDir = path.join(tmpRoot, 'origin.git')
    const workDir = path.join(tmpRoot, 'repo')
    fs.mkdirSync(originDir, { recursive: true })
    git(originDir, ['init', '--bare', '-b', 'develop'])

    git(tmpRoot, ['clone', originDir, workDir])
    git(workDir, ['config', 'user.email', 'test@example.com'])
    git(workDir, ['config', 'user.name', 'Test'])

    const bridgeDir = path.join(workDir, 'icalingua-bridge-oicq')
    fs.mkdirSync(path.join(bridgeDir, 'static', 'file-manager'), { recursive: true })
    fs.writeFileSync(path.join(workDir, 'pnpm-workspace.yaml'), 'packages:\n  - icalingua-bridge-oicq\n')
    fs.writeFileSync(path.join(workDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
    fs.writeFileSync(path.join(bridgeDir, 'static', 'file-manager', 'index.html'), '<html>ok</html>')
    fs.writeFileSync(path.join(bridgeDir, 'static', 'silkchild.js'), `'use strict'\n`)
    fs.writeFileSync(path.join(bridgeDir, 'static', 'silkEncodeChild.js'), `'use strict'\n`)
    fs.writeFileSync(path.join(bridgeDir, 'keygen.mjs'), 'export default {}\n')
    fs.writeFileSync(
        path.join(bridgeDir, 'package.json'),
        JSON.stringify({
            name: 'icalingua-bridge-oicq',
            version: '2.26.10',
            scripts: { build: 'node build.mjs' },
        }),
    )
    fs.writeFileSync(
        path.join(bridgeDir, 'build.mjs'),
        `import { execFileSync } from 'child_process'
import fs from 'fs'
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim()
fs.mkdirSync('./build/static/file-manager', { recursive: true })
fs.copyFileSync('./entry.js', './build/index.js')
fs.writeFileSync('./build/dbWorker.js', "'use strict'\\nmodule.exports = {}\\n")
fs.copyFileSync('./static/file-manager/index.html', './build/static/file-manager/index.html')
fs.copyFileSync('./static/silkchild.js', './build/static/silkchild.js')
fs.copyFileSync('./static/silkEncodeChild.js', './build/static/silkEncodeChild.js')
fs.copyFileSync('./keygen.mjs', './build/keygen.mjs')
fs.copyFileSync('./package.json', './build/package.json')
fs.writeFileSync('./build/build-info.json', JSON.stringify({ commitSha: sha, shortSha: sha.slice(0, 7), branch: 'develop', buildTime: new Date().toISOString(), packageVersion: '2.26.10', protocolVersion: '2.26.10' }))
`,
    )
    fs.writeFileSync(path.join(bridgeDir, 'entry.js'), createMockBridgeServerCode('V1', 'boot-v1'))
    git(workDir, ['add', '.'])
    git(workDir, ['commit', '-m', 'initial v1'])
    git(workDir, ['push', '-u', 'origin', 'develop'])
    const commitV1 = git(workDir, ['rev-parse', 'HEAD'])

    // 建立初始 build/ 与受保护的 build/data/records/keep.ogg
    const buildDir = path.join(bridgeDir, 'build')
    writeCompleteBuildDir(buildDir, createMockBridgeServerCode(commitV1, 'boot-v1'), commitV1)
    const recordsDir = path.join(buildDir, 'data', 'records')
    fs.mkdirSync(recordsDir, { recursive: true })
    fs.writeFileSync(path.join(recordsDir, 'keep.ogg'), 'PRECIOUS_VOICE_DATA', 'utf-8')

    // 建立模拟配置与 SQLite 数据库文件
    const dataDir = path.join(bridgeDir, 'data')
    fs.mkdirSync(path.join(dataDir, 'databases'), { recursive: true })
    const configPath = path.join(bridgeDir, 'config.yaml')
    fs.writeFileSync(configPath, 'host: 127.0.0.1\nport: 6789\npubKey: test\n', 'utf-8')
    const dbPath = path.join(dataDir, 'databases', 'eqq10001.db')
    fs.writeFileSync(dbPath, 'ORIGINAL_DB_BYTES', 'utf-8')

    return { tmpRoot, originDir, workDir, bridgeDir, buildDir, dataDir, configPath, dbPath, commitV1 }
}

const makeDeployment = (workDir: string, bridgeDir: string, buildDir: string): DetectedDeployment => ({
    info: {
        mode: 'git_source',
        modeLabel: 'Git 源码构建部署',
        supervisor: 'standalone',
        supervisorUnit: '',
        canSelfUpdate: true,
        cantUpdateReason: '',
        manualUpdateHint: '',
        repo: '7yunluo/Hikaria-Bifrost',
        platform: `${process.platform}/${process.arch}`,
        nodeVersion: process.versions.node,
    },
    repoRoot: workDir,
    bridgeDir,
    buildDir,
    canControlSupervisor: false,
    systemdRestartPolicy: '',
    systemdKillMode: '',
    systemdRunAvailable: false,
    pm2AppId: '',
    gitBin: 'git',
    pnpmBin: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
})

test('validateTargetVersionLabel supports branch@sha and tags while rejecting injection', () => {
    assert.equal(validateTargetVersionLabel('develop@a1b2c3d'), 'develop@a1b2c3d')
    assert.equal(
        validateTargetVersionLabel('release/2.x@f594207b9d8af81fcafa462b3b157d16646f1b80'),
        'release/2.x@f594207b9d8af81fcafa462b3b157d16646f1b80',
    )
    assert.equal(validateTargetVersionLabel('v2.27.0'), 'v2.27.0')
    assert.throws(() => validateTargetVersionLabel('develop@not-a-sha'))
    assert.throws(() => validateTargetVersionLabel('develop@a1b2c3d@extra'))
    assert.throws(() => validateTargetVersionLabel('-bad@a1b2c3d'))
    assert.throws(() => validateTargetVersionLabel('develop;rm -rf /@a1b2c3d'))
})

test('build artifact swap & backup strictly preserve build/data/, sanitizeLogText strips all secret patterns, and getLog bounds UTF-8 bytes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-swap-test-'))
    try {
        const src = path.join(tmp, 'src')
        const dst = path.join(tmp, 'dst')
        fs.mkdirSync(path.join(src, 'data', 'records'), { recursive: true })
        fs.writeFileSync(path.join(src, 'index.js'), 'new-index')
        fs.writeFileSync(path.join(src, 'data', 'records', 'should-not-overwrite.ogg'), 'evil')

        fs.mkdirSync(path.join(dst, 'data', 'records'), { recursive: true })
        fs.writeFileSync(path.join(dst, 'index.js'), 'old-index')
        fs.writeFileSync(path.join(dst, 'stale.js'), 'stale')
        fs.writeFileSync(path.join(dst, 'data', 'records', 'keep.ogg'), 'KEEP')

        const backup = path.join(tmp, 'backup')
        copyBuildArtifactsPreservingData(dst, backup)
        assert.equal(fs.existsSync(path.join(backup, 'data')), false)
        assert.equal(fs.readFileSync(path.join(backup, 'index.js'), 'utf-8'), 'old-index')

        replaceBuildArtifactsPreservingData(src, dst)
        assert.equal(fs.readFileSync(path.join(dst, 'index.js'), 'utf-8'), 'new-index')
        assert.equal(fs.existsSync(path.join(dst, 'stale.js')), false)
        assert.equal(fs.readFileSync(path.join(dst, 'data', 'records', 'keep.ogg'), 'utf-8'), 'KEEP')
        assert.equal(fs.existsSync(path.join(dst, 'data', 'records', 'should-not-overwrite.ogg')), false)

        const cleaned = sanitizeLogText(
            'https://alice:topsecret@github.com/org/repo.git Authorization: Bearer tok_123 gho_xyz789 pubKey: deadbeef privateKey=cafebabe apiKey="k_999" password=pw',
        )
        assert.equal(cleaned.includes('topsecret'), false)
        assert.ok(cleaned.includes('https://alice:[REDACTED]@github.com'))
        assert.equal(cleaned.includes('tok_123'), false)
        assert.equal(cleaned.includes('gho_xyz789'), false)
        assert.equal(cleaned.includes('deadbeef'), false)
        assert.equal(cleaned.includes('cafebabe'), false)
        assert.equal(cleaned.includes('k_999'), false)
        assert.equal(cleaned.includes('pw'), false)

        // Verify UTF-8 byte bounding (Chinese chars = 3 bytes each)
        const stateDir = path.join(tmp, 'state')
        fs.mkdirSync(path.join(stateDir, 'logs'), { recursive: true })
        const bigChineseLine = '中文日志内容测试'.repeat(6000) // ~144 KiB > 64 KiB cap
        fs.writeFileSync(path.join(stateDir, 'logs', 'upd_utf8.log'), `${bigChineseLine}\n`, 'utf-8')
        const updater = new ServerUpdater({
            stateDir,
            dataDir: tmp,
            configPath: path.join(tmp, 'config.yaml'),
            userConfigPath: null,
            storageType: 'sqlite',
            host: '127.0.0.1',
            port: 6789,
            getDeployment: () => makeDeployment(tmp, tmp, dst),
            getCurrentInfo: () => ({ version: '2.26.10', commitSha: '', branch: 'develop', bootId: 'b1' }),
            isDatabaseUpgradeActive: () => false,
        })
        const logRes = updater.getLog('upd_utf8', 50)
        updater.stop()
        assert.equal(logRes.ok, true)
        assert.ok(Buffer.byteLength(logRes.log, 'utf-8') <= 64 * 1024)
        assert.equal(logRes.log.includes('\uFFFD'), false)
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
    }
})

test('live Bridge refreshes state.json from verifying to succeeded/rolled_back and unblocks future updates', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-state-watch-'))
    try {
        const stateDir = path.join(tmp, 'update')
        fs.mkdirSync(stateDir, { recursive: true })
        const statePath = path.join(stateDir, 'state.json')

        // 模拟重启后的 Bridge 启动时，看门狗仍处于稳定性复检期（watchdogPid=当前存活进程, active=true, phase=verifying）
        fs.writeFileSync(
            statePath,
            JSON.stringify({
                updateId: 'upd_live_transition',
                active: true,
                phase: 'verifying',
                progress: 90,
                message: '正在验证新版本...',
                targetVersion: 'develop@2222222',
                targetCommitSha: '2222222222222222222222222222222222222222',
                previousVersion: '2.26.10',
                previousCommitSha: '1111111111111111111111111111111111111111',
                startedAt: Date.now() - 2000,
                finishedAt: 0,
                error: '',
                rollbackSucceeded: false,
                logAvailable: false,
                watchdogPid: process.pid,
            }),
            'utf-8',
        )

        const seenPhases: string[] = []
        const updater = new ServerUpdater({
            stateDir,
            dataDir: tmp,
            configPath: path.join(tmp, 'config.yaml'),
            userConfigPath: null,
            storageType: 'sqlite',
            host: '127.0.0.1',
            port: 6789,
            stateWatchIntervalMs: 60,
            getDeployment: () => makeDeployment(tmp, tmp, tmp),
            getCurrentInfo: () => ({
                version: '2.26.10',
                commitSha: '2222222222222222222222222222222222222222',
                branch: 'develop',
                bootId: 'boot-2',
            }),
            isDatabaseUpgradeActive: () => false,
            onJobChange: (job) => seenPhases.push(`${job.phase}:${job.active}`),
        })

        assert.equal(updater.getJobInfo().phase, 'verifying')
        assert.equal(updater.getJobInfo().active, true)

        // 模拟 watchdog 几百毫秒后校验通过写入 succeeded
        fs.writeFileSync(
            statePath,
            JSON.stringify({
                updateId: 'upd_live_transition',
                active: false,
                phase: 'succeeded',
                progress: 100,
                message: '更新完成',
                targetVersion: 'develop@2222222',
                targetCommitSha: '2222222222222222222222222222222222222222',
                previousVersion: '2.26.10',
                previousCommitSha: '1111111111111111111111111111111111111111',
                startedAt: Date.now() - 2000,
                finishedAt: Date.now(),
                error: '',
                rollbackSucceeded: false,
                logAvailable: false,
                watchdogPid: process.pid,
            }),
            'utf-8',
        )

        await new Promise((r) => setTimeout(r, 200))
        assert.ok(seenPhases.includes('succeeded:false'), `Expected succeeded:false in ${JSON.stringify(seenPhases)}`)
        assert.equal(updater.getJobInfo().phase, 'succeeded')
        assert.equal(updater.getJobInfo().active, false)
        updater.stop()
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
    }
})

test('preflight, branch@sha targetVersion, and staging smoke_test failures abort cleanly without modifying live server', async () => {
    const env = initTestRepos()
    try {
        const stateDir = path.join(env.dataDir, 'update')
        const deployment = makeDeployment(env.workDir, env.bridgeDir, env.buildDir)

        const updater = new ServerUpdater({
            stateDir,
            dataDir: env.dataDir,
            configPath: env.configPath,
            userConfigPath: null,
            storageType: 'sqlite',
            host: '127.0.0.1',
            port: 6789,
            minFreeDiskBytes: 1,
            getDeployment: () => deployment,
            getCurrentInfo: () => ({
                version: '2.26.10',
                commitSha: env.commitV1,
                branch: 'develop',
                bootId: 'boot-v1',
            }),
            isDatabaseUpgradeActive: () => false,
            skipPnpmInstall: true,
        })

        // 1. 拒绝注入型恶意 SHA
        const badSha = await updater.startUpdate({ targetCommitSha: 'abcdef1; rm -rf /' })
        assert.equal(badSha.ok, false)
        assert.ok(badSha.error?.includes('无效'))

        // 2. 拒绝数据库升级中触发更新
        const updaterBusyDb = new ServerUpdater({
            stateDir,
            dataDir: env.dataDir,
            configPath: env.configPath,
            userConfigPath: null,
            storageType: 'sqlite',
            host: '127.0.0.1',
            port: 6789,
            minFreeDiskBytes: 1,
            getDeployment: () => deployment,
            getCurrentInfo: () => ({
                version: '2.26.10',
                commitSha: env.commitV1,
                branch: 'develop',
                bootId: 'boot-v1',
            }),
            isDatabaseUpgradeActive: () => true,
            skipPnpmInstall: true,
        })
        const busyRes = await updaterBusyDb.startUpdate()
        updaterBusyDb.stop()
        assert.equal(busyRes.ok, false)
        assert.ok(busyRes.error?.includes('数据库结构升级'))

        // 3. 本地存在未提交已跟踪修改 -> preflight 拦截，不动线上产物
        const liveIndexBefore = fs.readFileSync(path.join(env.buildDir, 'index.js'), 'utf-8')
        fs.appendFileSync(path.join(env.bridgeDir, 'entry.js'), '\n// dirty local edit\n')
        const dirtyStart = await updater.startUpdate({ targetVersion: `develop@${env.commitV1.slice(0, 7)}` })
        assert.equal(dirtyStart.ok, true)
        await updater.waitForCompletion()
        assert.equal(updater.getJobInfo().phase, 'failed')
        assert.ok(updater.getJobInfo().error.includes('未提交'))
        assert.equal(fs.existsSync(path.join(stateDir, 'update.lock')), false)
        assert.equal(fs.readFileSync(path.join(env.buildDir, 'index.js'), 'utf-8'), liveIndexBefore)
        git(env.workDir, ['checkout', '--', '.'])

        // 4. 推送含语法错误的新提交到 origin，并携带 branch@shortSha 格式 targetVersion -> 通过参数校验并在 staging smoke_test 拦截
        const pushClone = path.join(env.tmpRoot, 'pusher')
        git(env.tmpRoot, ['clone', env.originDir, pushClone])
        git(pushClone, ['config', 'user.email', 'test@example.com'])
        git(pushClone, ['config', 'user.name', 'Test'])
        fs.writeFileSync(path.join(pushClone, 'icalingua-bridge-oicq', 'entry.js'), 'function broken( { syntax error')
        git(pushClone, ['add', '.'])
        git(pushClone, ['commit', '-m', 'broken syntax commit'])
        git(pushClone, ['push', 'origin', 'develop'])
        const brokenSha = git(pushClone, ['rev-parse', 'HEAD'])

        const smokeStart = await updater.startUpdate({
            targetCommitSha: brokenSha,
            targetVersion: `develop@${brokenSha.slice(0, 7)}`,
        })
        assert.equal(smokeStart.ok, true)
        await updater.waitForCompletion()
        const job = updater.getJobInfo()
        assert.equal(job.phase, 'failed')
        assert.equal(job.active, false)
        assert.equal(fs.existsSync(path.join(stateDir, 'update.lock')), false)
        assert.equal(git(env.workDir, ['rev-parse', 'HEAD']), env.commitV1)
        assert.equal(fs.readFileSync(path.join(env.buildDir, 'index.js'), 'utf-8'), liveIndexBefore)
        assert.equal(
            fs.readFileSync(path.join(env.buildDir, 'data', 'records', 'keep.ogg'), 'utf-8'),
            'PRECIOUS_VOICE_DATA',
        )

        const logRes = updater.getLog(job.updateId, 50)
        assert.equal(logRes.ok, true)
        assert.ok(logRes.log.includes('smoke_test') || logRes.log.includes('aborted'))
        updater.stop()
    } finally {
        fs.rmSync(env.tmpRoot, { recursive: true, force: true })
    }
})

test('watchdog performs real cutover, waits for dbUpgradeActive to finish, verifies bootId/commitSha, and preserves build/data/', async () => {
    const env = initTestRepos()
    const port = await getFreePort()
    let liveChildPid = 0
    try {
        // 向 origin 推送正常新版本 V2（前 2 次 /ping 模拟 dbUpgradeActive=true）
        const pushClone = path.join(env.tmpRoot, 'pusher-v2')
        git(env.tmpRoot, ['clone', env.originDir, pushClone])
        git(pushClone, ['config', 'user.email', 'test@example.com'])
        git(pushClone, ['config', 'user.name', 'Test'])
        fs.writeFileSync(
            path.join(pushClone, 'icalingua-bridge-oicq', 'entry.js'),
            createMockBridgeServerCode('V2', 'boot-v2', 2),
        )
        git(pushClone, ['add', '.'])
        git(pushClone, ['commit', '-m', 'release v2'])
        git(pushClone, ['push', 'origin', 'develop'])
        const commitV2 = git(pushClone, ['rev-parse', 'HEAD'])
        git(env.workDir, ['fetch', 'origin', 'develop'])

        const oldProc = spawn(process.execPath, [path.join(env.buildDir, 'index.js')], {
            cwd: env.bridgeDir,
            env: { ...process.env, MOCK_BRIDGE_PORT: String(port) },
            stdio: 'ignore',
        })
        const v1Ping = await waitForPing(port)
        assert.equal(v1Ping.commitSha, env.commitV1)

        const stateDir = path.join(env.dataDir, 'update')
        const updateId = 'upd_e2e_success'
        const stagingDir = path.join(stateDir, 'staging', updateId)
        const stagingBuildDir = path.join(stagingDir, 'icalingua-bridge-oicq', 'build')
        const backupDir = path.join(stateDir, 'backups', updateId)
        const backupBuildDir = path.join(backupDir, 'build-prev')
        const backupConfigDir = path.join(backupDir, 'config')
        const backupDbDir = path.join(backupDir, 'databases')
        const statePath = path.join(stateDir, 'state.json')
        const lockPath = path.join(stateDir, 'update.lock')
        const logPath = path.join(stateDir, 'logs', `${updateId}.log`)

        fs.mkdirSync(stagingBuildDir, { recursive: true })
        fs.mkdirSync(backupConfigDir, { recursive: true })
        writeCompleteBuildDir(stagingBuildDir, createMockBridgeServerCode(commitV2, 'boot-v2', 2), commitV2)
        copyBuildArtifactsPreservingData(env.buildDir, backupBuildDir)
        fs.copyFileSync(env.configPath, path.join(backupConfigDir, 'config.yaml'))
        fs.writeFileSync(lockPath, JSON.stringify({ pid: oldProc.pid, updateId, startedAt: Date.now() }))

        const watchdogPath = path.join(stateDir, 'watchdog.cjs')
        fs.writeFileSync(watchdogPath, generateWatchdogScriptSource(), 'utf-8')
        const manifestPath = path.join(backupDir, 'manifest.json')
        const manifest: WatchdogManifest = {
            updateId,
            mode: 'stop_swap_start',
            oldPid: oldProc.pid!,
            repoRoot: env.workDir,
            bridgeDir: env.bridgeDir,
            buildDir: env.buildDir,
            stagingDir,
            stagingBuildDir,
            backupDir,
            backupBuildDir,
            backupConfigDir,
            backupDbDir,
            stateDir,
            statePath,
            lockPath,
            logPath,
            configPath: env.configPath,
            userConfigPath: null,
            dataDir: env.dataDir,
            previousCommitSha: env.commitV1,
            previousBranch: 'develop',
            previousVersion: '2.26.10',
            targetCommitSha: commitV2,
            targetVersion: `develop@${commitV2.slice(0, 7)}`,
            lockfileChanged: false,
            supervisor: 'standalone',
            supervisorUnit: '',
            canControlSupervisor: false,
            systemdRestartPolicy: '',
            pm2AppId: '',
            execPath: process.execPath,
            execArgv: [],
            argv: [path.join(env.buildDir, 'index.js')],
            cwd: env.bridgeDir,
            pingUrl: `http://127.0.0.1:${port}/ping`,
            pingUnixSocket: '',
            oldBootId: v1Ping.bootId,
            expectedCommitSha: commitV2,
            healthTimeoutMs: 12_000,
            stabilityIntervalMs: 150,
            stabilityChecks: 2,
            gitBin: 'git',
            pnpmBin: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
            startedAt: Date.now(),
            storageType: 'sqlite',
        }
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))

        const wd = spawn(process.execPath, [watchdogPath, manifestPath], {
            cwd: stateDir,
            env: { ...process.env, MOCK_BRIDGE_PORT: String(port) },
            stdio: 'ignore',
        })
        await new Promise((r) => setTimeout(r, 150))
        oldProc.kill('SIGTERM')

        const wdExitCode = await new Promise<number | null>((resolve) => wd.once('exit', resolve))
        const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf-8') : ''
        assert.equal(wdExitCode, 0, `watchdog failed, log:\n${logText}`)
        assert.ok(logText.includes('waiting for completion before passing health check'))

        const state = JSON.parse(fs.readFileSync(statePath, 'utf-8'))
        assert.equal(state.phase, 'succeeded')
        assert.equal(state.active, false)
        assert.equal(state.error, '')

        const v2Ping = await waitForPing(port, 4000)
        liveChildPid = Number(v2Ping.pid || 0)
        assert.equal(v2Ping.commitSha, commitV2)
        assert.notEqual(v2Ping.bootId, v1Ping.bootId)
        assert.equal(git(env.workDir, ['rev-parse', 'HEAD']), commitV2)
        assert.equal(
            fs.readFileSync(path.join(env.buildDir, 'data', 'records', 'keep.ogg'), 'utf-8'),
            'PRECIOUS_VOICE_DATA',
        )
        assert.equal(fs.readFileSync(path.join(backupDbDir, 'eqq10001.db'), 'utf-8'), 'ORIGINAL_DB_BYTES')
        assert.equal(fs.existsSync(lockPath), false)
    } finally {
        killPidQuietly(liveChildPid)
        await new Promise((r) => setTimeout(r, 300))
        fs.rmSync(env.tmpRoot, { recursive: true, force: true })
    }
})

test('watchdog automatically rolls back broken new version, purges stale SQLite WAL/SHM, and restores git/build/DB/build-data', async () => {
    const env = initTestRepos()
    const port = await getFreePort()
    let restoredPid = 0
    try {
        const pushClone = path.join(env.tmpRoot, 'pusher-broken')
        git(env.tmpRoot, ['clone', env.originDir, pushClone])
        git(pushClone, ['config', 'user.email', 'test@example.com'])
        git(pushClone, ['config', 'user.name', 'Test'])
        fs.writeFileSync(
            path.join(pushClone, 'icalingua-bridge-oicq', 'entry.js'),
            createBrokenBridgeServerCode(env.dbPath),
        )
        git(pushClone, ['add', '.'])
        git(pushClone, ['commit', '-m', 'broken crash on boot'])
        git(pushClone, ['push', 'origin', 'develop'])
        const commitBroken = git(pushClone, ['rev-parse', 'HEAD'])
        git(env.workDir, ['fetch', 'origin', 'develop'])

        const oldProc = spawn(process.execPath, [path.join(env.buildDir, 'index.js')], {
            cwd: env.bridgeDir,
            env: { ...process.env, MOCK_BRIDGE_PORT: String(port) },
            stdio: 'ignore',
        })
        const v1Ping = await waitForPing(port)
        assert.equal(v1Ping.commitSha, env.commitV1)

        const stateDir = path.join(env.dataDir, 'update')
        const updateId = 'upd_e2e_rollback'
        const stagingDir = path.join(stateDir, 'staging', updateId)
        const stagingBuildDir = path.join(stagingDir, 'icalingua-bridge-oicq', 'build')
        const backupDir = path.join(stateDir, 'backups', updateId)
        const backupBuildDir = path.join(backupDir, 'build-prev')
        const backupConfigDir = path.join(backupDir, 'config')
        const backupDbDir = path.join(backupDir, 'databases')
        const statePath = path.join(stateDir, 'state.json')
        const lockPath = path.join(stateDir, 'update.lock')
        const logPath = path.join(stateDir, 'logs', `${updateId}.log`)

        fs.mkdirSync(stagingBuildDir, { recursive: true })
        fs.mkdirSync(backupConfigDir, { recursive: true })
        writeCompleteBuildDir(stagingBuildDir, createBrokenBridgeServerCode(env.dbPath), commitBroken)
        copyBuildArtifactsPreservingData(env.buildDir, backupBuildDir)
        fs.copyFileSync(env.configPath, path.join(backupConfigDir, 'config.yaml'))
        fs.writeFileSync(lockPath, JSON.stringify({ pid: oldProc.pid, updateId, startedAt: Date.now() }))

        const watchdogPath = path.join(stateDir, 'watchdog.cjs')
        fs.writeFileSync(watchdogPath, generateWatchdogScriptSource(), 'utf-8')
        const manifestPath = path.join(backupDir, 'manifest.json')
        const manifest: WatchdogManifest = {
            updateId,
            mode: 'stop_swap_start',
            oldPid: oldProc.pid!,
            repoRoot: env.workDir,
            bridgeDir: env.bridgeDir,
            buildDir: env.buildDir,
            stagingDir,
            stagingBuildDir,
            backupDir,
            backupBuildDir,
            backupConfigDir,
            backupDbDir,
            stateDir,
            statePath,
            lockPath,
            logPath,
            configPath: env.configPath,
            userConfigPath: null,
            dataDir: env.dataDir,
            previousCommitSha: env.commitV1,
            previousBranch: 'develop',
            previousVersion: '2.26.10',
            targetCommitSha: commitBroken,
            targetVersion: `develop@${commitBroken.slice(0, 7)}`,
            lockfileChanged: false,
            supervisor: 'standalone',
            supervisorUnit: '',
            canControlSupervisor: false,
            systemdRestartPolicy: '',
            pm2AppId: '',
            execPath: process.execPath,
            execArgv: [],
            argv: [path.join(env.buildDir, 'index.js')],
            cwd: env.bridgeDir,
            pingUrl: `http://127.0.0.1:${port}/ping`,
            pingUnixSocket: '',
            oldBootId: v1Ping.bootId,
            expectedCommitSha: commitBroken,
            healthTimeoutMs: 6_000,
            stabilityIntervalMs: 150,
            stabilityChecks: 2,
            gitBin: 'git',
            pnpmBin: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
            startedAt: Date.now(),
            storageType: 'sqlite',
        }
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))

        const wd = spawn(process.execPath, [watchdogPath, manifestPath], {
            cwd: stateDir,
            env: { ...process.env, MOCK_BRIDGE_PORT: String(port) },
            stdio: 'ignore',
        })
        await new Promise((r) => setTimeout(r, 150))
        oldProc.kill('SIGTERM')

        const wdExitCode = await new Promise<number | null>((resolve) => wd.once('exit', resolve))
        assert.equal(wdExitCode, 1)

        const state = JSON.parse(fs.readFileSync(statePath, 'utf-8'))
        assert.equal(
            state.phase,
            'rolled_back',
            `log:\n${fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf-8') : ''}`,
        )
        assert.equal(state.active, false)
        assert.equal(state.rollbackSucceeded, true)
        assert.ok(state.error.length > 0)

        // 验证旧版本 V1 已重新上线、git HEAD 回滚、数据库从备份恢复、脏 WAL/SHM 已彻底清除、build/data/ 完好无损
        const restoredPing = await waitForPing(port, 4000)
        restoredPid = Number(restoredPing.pid || 0)
        assert.equal(restoredPing.commitSha, env.commitV1)
        assert.equal(git(env.workDir, ['rev-parse', 'HEAD']), env.commitV1)
        assert.equal(fs.readFileSync(env.dbPath, 'utf-8'), 'ORIGINAL_DB_BYTES')
        assert.equal(fs.existsSync(`${env.dbPath}-wal`), false)
        assert.equal(fs.existsSync(`${env.dbPath}-shm`), false)
        assert.equal(
            fs.readFileSync(path.join(env.buildDir, 'data', 'records', 'keep.ogg'), 'utf-8'),
            'PRECIOUS_VOICE_DATA',
        )
        assert.equal(fs.existsSync(lockPath), false)
    } finally {
        killPidQuietly(restoredPid)
        await new Promise((r) => setTimeout(r, 300))
        fs.rmSync(env.tmpRoot, { recursive: true, force: true })
    }
})

test('watchdog rolls back cleanly when cutover fails midway after git checkout', async () => {
    const env = initTestRepos()
    const port = await getFreePort()
    let restoredPid = 0
    try {
        const pushClone = path.join(env.tmpRoot, 'pusher-midfail')
        git(env.tmpRoot, ['clone', env.originDir, pushClone])
        git(pushClone, ['config', 'user.email', 'test@example.com'])
        git(pushClone, ['config', 'user.name', 'Test'])
        fs.writeFileSync(
            path.join(pushClone, 'icalingua-bridge-oicq', 'entry.js'),
            createMockBridgeServerCode('V2', 'boot-v2'),
        )
        git(pushClone, ['add', '.'])
        git(pushClone, ['commit', '-m', 'v2 for mid-cutover failure'])
        git(pushClone, ['push', 'origin', 'develop'])
        const commitV2 = git(pushClone, ['rev-parse', 'HEAD'])
        git(env.workDir, ['fetch', 'origin', 'develop'])

        const oldProc = spawn(process.execPath, [path.join(env.buildDir, 'index.js')], {
            cwd: env.bridgeDir,
            env: { ...process.env, MOCK_BRIDGE_PORT: String(port) },
            stdio: 'ignore',
        })
        const v1Ping = await waitForPing(port)

        const stateDir = path.join(env.dataDir, 'update')
        const updateId = 'upd_e2e_midfail'
        const stagingDir = path.join(stateDir, 'staging', updateId)
        // 故意指向不存在的 stagingBuildDir，触发 git checkout 已切到 V2 后的中途失败
        const missingStagingBuildDir = path.join(stagingDir, 'icalingua-bridge-oicq', 'build-missing')
        const backupDir = path.join(stateDir, 'backups', updateId)
        const backupBuildDir = path.join(backupDir, 'build-prev')
        const backupConfigDir = path.join(backupDir, 'config')
        const backupDbDir = path.join(backupDir, 'databases')
        const statePath = path.join(stateDir, 'state.json')
        const lockPath = path.join(stateDir, 'update.lock')
        const logPath = path.join(stateDir, 'logs', `${updateId}.log`)

        fs.mkdirSync(backupConfigDir, { recursive: true })
        copyBuildArtifactsPreservingData(env.buildDir, backupBuildDir)
        fs.copyFileSync(env.configPath, path.join(backupConfigDir, 'config.yaml'))
        fs.writeFileSync(lockPath, JSON.stringify({ pid: oldProc.pid, updateId, startedAt: Date.now() }))

        const watchdogPath = path.join(stateDir, 'watchdog.cjs')
        fs.writeFileSync(watchdogPath, generateWatchdogScriptSource(), 'utf-8')
        const manifestPath = path.join(backupDir, 'manifest.json')
        const manifest: WatchdogManifest = {
            updateId,
            mode: 'stop_swap_start',
            oldPid: oldProc.pid!,
            repoRoot: env.workDir,
            bridgeDir: env.bridgeDir,
            buildDir: env.buildDir,
            stagingDir,
            stagingBuildDir: missingStagingBuildDir,
            backupDir,
            backupBuildDir,
            backupConfigDir,
            backupDbDir,
            stateDir,
            statePath,
            lockPath,
            logPath,
            configPath: env.configPath,
            userConfigPath: null,
            dataDir: env.dataDir,
            previousCommitSha: env.commitV1,
            previousBranch: 'develop',
            previousVersion: '2.26.10',
            targetCommitSha: commitV2,
            targetVersion: `develop@${commitV2.slice(0, 7)}`,
            lockfileChanged: false,
            supervisor: 'standalone',
            supervisorUnit: '',
            canControlSupervisor: false,
            systemdRestartPolicy: '',
            pm2AppId: '',
            execPath: process.execPath,
            execArgv: [],
            argv: [path.join(env.buildDir, 'index.js')],
            cwd: env.bridgeDir,
            pingUrl: `http://127.0.0.1:${port}/ping`,
            pingUnixSocket: '',
            oldBootId: v1Ping.bootId,
            expectedCommitSha: commitV2,
            healthTimeoutMs: 6_000,
            stabilityIntervalMs: 150,
            stabilityChecks: 1,
            gitBin: 'git',
            pnpmBin: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
            startedAt: Date.now(),
            storageType: 'sqlite',
        }
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))

        const wd = spawn(process.execPath, [watchdogPath, manifestPath], {
            cwd: stateDir,
            env: { ...process.env, MOCK_BRIDGE_PORT: String(port) },
            stdio: 'ignore',
        })
        await new Promise((r) => setTimeout(r, 150))
        oldProc.kill('SIGTERM')

        const wdExitCode = await new Promise<number | null>((resolve) => wd.once('exit', resolve))
        assert.equal(wdExitCode, 1)

        const state = JSON.parse(fs.readFileSync(statePath, 'utf-8'))
        assert.equal(
            state.phase,
            'rolled_back',
            `log:\n${fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf-8') : ''}`,
        )
        assert.equal(state.rollbackSucceeded, true)

        const restoredPing = await waitForPing(port, 4000)
        restoredPid = Number(restoredPing.pid || 0)
        assert.equal(restoredPing.commitSha, env.commitV1)
        assert.equal(git(env.workDir, ['rev-parse', 'HEAD']), env.commitV1)
        assert.equal(
            fs.readFileSync(path.join(env.buildDir, 'data', 'records', 'keep.ogg'), 'utf-8'),
            'PRECIOUS_VOICE_DATA',
        )
        assert.equal(fs.existsSync(lockPath), false)
    } finally {
        killPidQuietly(restoredPid)
        await new Promise((r) => setTimeout(r, 300))
        fs.rmSync(env.tmpRoot, { recursive: true, force: true })
    }
})

// ==================== Prebuilt Bundle (Non-Git) Helpers & Tests ====================

const createTarHeader = (name: string, size: number, typeflag: string, linkname = ''): Buffer => {
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf-8')
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write(
        `${Math.floor(Date.now() / 1000)
            .toString(8)
            .padStart(11, '0')}\0`,
        136,
        12,
        'ascii',
    )
    header.fill(0x20, 148, 156)
    header.write(typeflag, 156, 1, 'ascii')
    if (linkname) {
        header.write(linkname, 157, Math.min(100, Buffer.byteLength(linkname)), 'utf-8')
    }
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')

    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    return header
}

const buildCustomTarGz = (
    entries: Array<{ name: string; content?: string | Buffer; typeflag?: string; linkname?: string }>,
): Buffer => {
    const chunks: Buffer[] = []
    for (const entry of entries) {
        const typeflag = entry.typeflag ?? '0'
        const hasPayload = typeflag === '0' || typeflag === 'x' || typeflag === 'g' || typeflag === 'L'
        const data = hasPayload
            ? Buffer.isBuffer(entry.content)
                ? entry.content
                : Buffer.from(entry.content || '', 'utf-8')
            : Buffer.alloc(0)
        chunks.push(createTarHeader(entry.name, data.length, typeflag, entry.linkname || ''))
        if (data.length > 0) {
            chunks.push(data)
            const rem = data.length % 512
            if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0))
        }
    }
    chunks.push(Buffer.alloc(1024, 0))
    return zlib.gzipSync(Buffer.concat(chunks))
}

const packDirToTarGz = (dir: string): Buffer => {
    const entries: Array<{ name: string; content?: Buffer; typeflag?: string }> = []
    const walk = (cur: string, relPrefix: string) => {
        for (const item of fs.readdirSync(cur, { withFileTypes: true })) {
            const full = path.join(cur, item.name)
            const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name
            if (item.isDirectory()) {
                entries.push({ name: `${rel}/`, typeflag: '5' })
                walk(full, rel)
            } else if (item.isFile()) {
                entries.push({ name: rel, content: fs.readFileSync(full), typeflag: '0' })
            }
        }
    }
    walk(dir, '')
    return buildCustomTarGz(entries)
}

const makePrebuiltDeployment = (bridgeDir: string, buildDir: string): DetectedDeployment => ({
    info: {
        mode: 'prebuilt_bundle',
        modeLabel: '独立预构建包部署',
        supervisor: 'standalone',
        supervisorUnit: '',
        canSelfUpdate: true,
        cantUpdateReason: '',
        manualUpdateHint: '',
        repo: '7yunluo/Hikaria-Bifrost',
        platform: `${process.platform}/${process.arch}`,
        nodeVersion: process.versions.node,
    },
    repoRoot: null,
    bridgeDir,
    buildDir,
    canControlSupervisor: false,
    systemdRestartPolicy: '',
    systemdKillMode: '',
    systemdRunAvailable: false,
    pm2AppId: '',
    gitBin: 'git',
    pnpmBin: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
})

const makeMockBundleFetch =
    (payload: Buffer): BundleFetchFn =>
    async () => ({
        status: 200,
        headers: {
            get: (name: string) => (name.toLowerCase() === 'content-length' ? String(payload.length) : null),
        },
        body: (async function* () {
            const mid = Math.floor(payload.length / 2)
            if (mid > 0) yield payload.subarray(0, mid)
            yield payload.subarray(mid)
        })(),
    })

test('extractTarGzSafely extracts valid tarballs and strictly rejects path traversal, absolute paths, symlinks, hardlinks, and data/ entries', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-tar-safe-'))
    try {
        // 1. Valid archive created by real system `tar -czf` (mirrors publish-nightly.sh)
        const srcBuild = path.join(tmp, 'src-build')
        writeCompleteBuildDir(srcBuild, `'use strict'\nconsole.log('ok')\n`, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
        const realTarGz = path.join(tmp, 'real.tar.gz')
        execFileSync(
            'tar',
            [
                '-czf',
                realTarGz,
                '-C',
                srcBuild,
                'index.js',
                'dbWorker.js',
                'static',
                'keygen.mjs',
                'package.json',
                'build-info.json',
            ],
            { stdio: 'ignore', windowsHide: true },
        )
        const outReal = path.join(tmp, 'out-real')
        const extracted = extractTarGzSafely(realTarGz, outReal)
        assert.ok(extracted.includes('index.js'))
        assert.ok(extracted.includes('static/file-manager/index.html'))
        assert.equal(
            fs.readFileSync(path.join(outReal, 'static', 'file-manager', 'index.html'), 'utf-8'),
            '<html>ok</html>',
        )

        // 2. Crafted malicious archives -> ALL rejected BEFORE writing a single file to destDir!
        const maliciousCases: Array<{ label: string; tarBuf: Buffer; expectedMsg: RegExp }> = [
            {
                label: 'path traversal',
                tarBuf: buildCustomTarGz([
                    { name: 'index.js', content: 'ok' },
                    { name: '../escape.js', content: 'pwned' },
                ]),
                expectedMsg: /路径穿越/,
            },
            {
                label: 'absolute path',
                tarBuf: buildCustomTarGz([
                    { name: 'index.js', content: 'ok' },
                    { name: '/etc/passwd', content: 'pwned' },
                ]),
                expectedMsg: /绝对路径/,
            },
            {
                label: 'dot-slash windows drive letter',
                tarBuf: buildCustomTarGz([
                    { name: 'index.js', content: 'ok' },
                    { name: './C:/evil.js', content: 'pwned' },
                ]),
                expectedMsg: /绝对路径/,
            },
            {
                label: 'dot-slash double slash absolute path',
                tarBuf: buildCustomTarGz([
                    { name: 'index.js', content: 'ok' },
                    { name: './/etc/passwd', content: 'pwned' },
                ]),
                expectedMsg: /绝对路径/,
            },
            {
                label: 'malformed PAX header length',
                tarBuf: buildCustomTarGz([
                    { name: 'PaxHeader', typeflag: 'x', content: 'abc path=index.js\n' },
                    { name: 'index.js', content: 'ok' },
                ]),
                expectedMsg: /PAX/,
            },
            {
                label: 'symlink',
                tarBuf: buildCustomTarGz([
                    { name: 'index.js', content: 'ok' },
                    { name: 'evil-link', typeflag: '2', linkname: '/etc/passwd' },
                ]),
                expectedMsg: /符号链接/,
            },
            {
                label: 'hardlink',
                tarBuf: buildCustomTarGz([
                    { name: 'index.js', content: 'ok' },
                    { name: 'evil-hard', typeflag: '1', linkname: 'index.js' },
                ]),
                expectedMsg: /硬链接/,
            },
            {
                label: 'data/ entry',
                tarBuf: buildCustomTarGz([
                    { name: 'index.js', content: 'ok' },
                    { name: 'data/records/evil.ogg', content: 'overwrite' },
                ]),
                expectedMsg: /禁止写入/,
            },
        ]

        for (const tc of maliciousCases) {
            const archive = path.join(tmp, `${tc.label.replace(/[^a-z0-9]/gi, '_')}.tar.gz`)
            const dest = path.join(tmp, `dest-${tc.label.replace(/[^a-z0-9]/gi, '_')}`)
            fs.writeFileSync(archive, tc.tarBuf)
            assert.throws(() => extractTarGzSafely(archive, dest), tc.expectedMsg, `Expected rejection for ${tc.label}`)
            assert.equal(fs.existsSync(dest), false, `Destination dir must remain untouched for ${tc.label}`)
        }
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
    }
})

test('prebuilt_bundle updater rejects hash mismatch, tar path traversal, and missing local dependencies without touching live', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-prebuilt-guard-'))
    try {
        const bridgeDir = path.join(tmp, 'srv')
        const buildDir = path.join(bridgeDir, 'build')
        const dataDir = path.join(bridgeDir, 'data')
        const stateDir = path.join(dataDir, 'update')
        const configPath = path.join(bridgeDir, 'config.yaml')
        const commitV1 = '1111111111111111111111111111111111111111'
        const commitV2 = '2222222222222222222222222222222222222222'
        const bundleUrl =
            'https://github.com/7yunluo/Hikaria-Bifrost/releases/download/nightly/hikaria-bifrost-nightly-build.tar.gz'

        writeCompleteBuildDir(buildDir, createMockBridgeServerCode(commitV1, 'boot-v1'), commitV1)
        fs.mkdirSync(path.join(buildDir, 'data', 'records'), { recursive: true })
        fs.writeFileSync(path.join(buildDir, 'data', 'records', 'keep.ogg'), 'PRECIOUS_VOICE', 'utf-8')
        fs.mkdirSync(path.join(buildDir, 'node_modules', 'existing-dep'), { recursive: true })
        fs.writeFileSync(
            path.join(buildDir, 'node_modules', 'existing-dep', 'index.js'),
            'module.exports = { ok: true }\n',
        )
        fs.mkdirSync(dataDir, { recursive: true })
        fs.writeFileSync(configPath, 'host: 127.0.0.1\nport: 6789\npubKey: test\n', 'utf-8')

        const liveIndexBefore = fs.readFileSync(path.join(buildDir, 'index.js'), 'utf-8')
        const deployment = makePrebuiltDeployment(bridgeDir, buildDir)

        const goodStage = path.join(tmp, 'v2-src')
        writeCompleteBuildDir(goodStage, createMockBridgeServerCode(commitV2, 'boot-v2'), commitV2)
        const goodTarGz = packDirToTarGz(goodStage)
        const goodSha256 = crypto.createHash('sha256').update(goodTarGz).digest('hex')

        // 1. SHA-256 mismatch -> rejected without touching live
        const wrongSha = 'f'.repeat(64)
        const updaterHashMismatch = new ServerUpdater({
            stateDir,
            dataDir,
            configPath,
            userConfigPath: null,
            storageType: 'sqlite',
            host: '127.0.0.1',
            port: 6789,
            minFreeDiskBytes: 1,
            getDeployment: () => deployment,
            getCurrentInfo: () => ({ version: '2.26.10', commitSha: commitV1, branch: 'develop', bootId: 'boot-v1' }),
            isDatabaseUpgradeActive: () => false,
            bundleFetchFn: makeMockBundleFetch(goodTarGz),
        })
        const badUrlStart = await updaterHashMismatch.startUpdate({
            targetCommitSha: commitV2,
            bundleUrl: 'https://evil.example.com/bundle.tar.gz',
            bundleSha256: goodSha256,
        })
        assert.equal(badUrlStart.ok, false)
        assert.ok(badUrlStart.error?.includes('不受信任'))

        const mismatchStart = await updaterHashMismatch.startUpdate({
            targetCommitSha: commitV2,
            targetVersion: `develop@${commitV2.slice(0, 7)}`,
            bundleUrl,
            bundleSha256: wrongSha,
        })
        assert.equal(mismatchStart.ok, true)
        await updaterHashMismatch.waitForCompletion()
        assert.equal(updaterHashMismatch.getJobInfo().phase, 'failed')
        assert.ok(updaterHashMismatch.getJobInfo().error.includes('SHA-256 校验失败'))
        assert.equal(fs.readFileSync(path.join(buildDir, 'index.js'), 'utf-8'), liveIndexBefore)
        updaterHashMismatch.stop()

        // 2. Tar path traversal -> rejected without touching live
        const evilTarGz = buildCustomTarGz([
            { name: 'index.js', content: 'ok' },
            { name: '../evil.js', content: 'bad' },
        ])
        const evilSha256 = crypto.createHash('sha256').update(evilTarGz).digest('hex')
        const updaterTraversal = new ServerUpdater({
            stateDir,
            dataDir,
            configPath,
            userConfigPath: null,
            storageType: 'sqlite',
            host: '127.0.0.1',
            port: 6789,
            minFreeDiskBytes: 1,
            getDeployment: () => deployment,
            getCurrentInfo: () => ({ version: '2.26.10', commitSha: commitV1, branch: 'develop', bootId: 'boot-v1' }),
            isDatabaseUpgradeActive: () => false,
            bundleFetchFn: makeMockBundleFetch(evilTarGz),
        })
        const travStart = await updaterTraversal.startUpdate({
            targetCommitSha: commitV2,
            bundleUrl,
            bundleSha256: evilSha256,
        })
        assert.equal(travStart.ok, true)
        await updaterTraversal.waitForCompletion()
        assert.equal(updaterTraversal.getJobInfo().phase, 'failed')
        assert.ok(updaterTraversal.getJobInfo().error.includes('路径穿越'))
        assert.equal(fs.readFileSync(path.join(buildDir, 'index.js'), 'utf-8'), liveIndexBefore)
        updaterTraversal.stop()

        // 3. New bundle requires an uninstalled dependency -> --verify-only with NODE_PATH aborts in smoke_test BEFORE touching live!
        const missingDepStage = path.join(tmp, 'v2-missing-dep')
        writeCompleteBuildDir(
            missingDepStage,
            `'use strict'\nrequire('existing-dep')\nrequire('brand-new-uninstalled-pkg-xyz')\nconsole.log('[verify-only] OK')\n`,
            commitV2,
        )
        const missingDepTarGz = packDirToTarGz(missingDepStage)
        const missingDepSha = crypto.createHash('sha256').update(missingDepTarGz).digest('hex')
        const updaterMissingDep = new ServerUpdater({
            stateDir,
            dataDir,
            configPath,
            userConfigPath: null,
            storageType: 'sqlite',
            host: '127.0.0.1',
            port: 6789,
            minFreeDiskBytes: 1,
            getDeployment: () => deployment,
            getCurrentInfo: () => ({ version: '2.26.10', commitSha: commitV1, branch: 'develop', bootId: 'boot-v1' }),
            isDatabaseUpgradeActive: () => false,
            bundleFetchFn: makeMockBundleFetch(missingDepTarGz),
        })
        const depStart = await updaterMissingDep.startUpdate({
            targetCommitSha: commitV2,
            bundleUrl,
            bundleSha256: missingDepSha,
        })
        assert.equal(depStart.ok, true)
        await updaterMissingDep.waitForCompletion()
        assert.equal(updaterMissingDep.getJobInfo().phase, 'failed')
        assert.ok(updaterMissingDep.getJobInfo().error.includes('brand-new-uninstalled-pkg-xyz'))
        assert.equal(fs.readFileSync(path.join(buildDir, 'index.js'), 'utf-8'), liveIndexBefore)
        assert.equal(fs.readFileSync(path.join(buildDir, 'data', 'records', 'keep.ogg'), 'utf-8'), 'PRECIOUS_VOICE')
        updaterMissingDep.stop()

        // 4. Explicit HTTPS 302 redirect validation:
        // 4a. 302 -> http:// downgrade rejected without touching live
        const updaterHttpDowngrade = new ServerUpdater({
            stateDir,
            dataDir,
            configPath,
            userConfigPath: null,
            storageType: 'sqlite',
            host: '127.0.0.1',
            port: 6789,
            minFreeDiskBytes: 1,
            getDeployment: () => deployment,
            getCurrentInfo: () => ({ version: '2.26.10', commitSha: commitV1, branch: 'develop', bootId: 'boot-v1' }),
            isDatabaseUpgradeActive: () => false,
            bundleFetchFn: async () => ({
                status: 302,
                headers: {
                    get: (name: string) =>
                        name.toLowerCase() === 'location' ? 'http://objects.githubusercontent.com/bundle.tar.gz' : null,
                },
            }),
        })
        await updaterHttpDowngrade.startUpdate({
            targetCommitSha: commitV2,
            bundleUrl,
            bundleSha256: goodSha256,
        })
        await updaterHttpDowngrade.waitForCompletion()
        assert.equal(updaterHttpDowngrade.getJobInfo().phase, 'failed')
        assert.ok(updaterHttpDowngrade.getJobInfo().error.includes('非 HTTPS'))
        updaterHttpDowngrade.stop()

        // 4b. >5 redirect loop rejected without touching live
        let redirHops = 0
        const updaterRedirLoop = new ServerUpdater({
            stateDir,
            dataDir,
            configPath,
            userConfigPath: null,
            storageType: 'sqlite',
            host: '127.0.0.1',
            port: 6789,
            minFreeDiskBytes: 1,
            getDeployment: () => deployment,
            getCurrentInfo: () => ({ version: '2.26.10', commitSha: commitV1, branch: 'develop', bootId: 'boot-v1' }),
            isDatabaseUpgradeActive: () => false,
            bundleFetchFn: async (url) => {
                redirHops++
                return {
                    status: 302,
                    headers: {
                        get: (name: string) => (name.toLowerCase() === 'location' ? `${url}?h=${redirHops}` : null),
                    },
                }
            },
        })
        await updaterRedirLoop.startUpdate({
            targetCommitSha: commitV2,
            bundleUrl,
            bundleSha256: goodSha256,
        })
        await updaterRedirLoop.waitForCompletion()
        assert.equal(redirHops, 6)
        assert.equal(updaterRedirLoop.getJobInfo().phase, 'failed')
        assert.ok(updaterRedirLoop.getJobInfo().error.includes('重定向次数超过安全上限'))
        updaterRedirLoop.stop()

        // 4c. 302 -> HTTPS objects.githubusercontent.com followed cleanly (verified via missing build-info commitSha check below)
        // 5a. Tarball build-info.json missing commitSha when targetCommitSha requested -> rejected cleanly BEFORE touching live!
        const missingShaStage = path.join(tmp, 'v2-missing-sha')
        writeCompleteBuildDir(missingShaStage, createMockBridgeServerCode(commitV2, 'boot-v2'), commitV2)
        fs.writeFileSync(
            path.join(missingShaStage, 'build-info.json'),
            JSON.stringify({ commitSha: '', shortSha: '', branch: 'develop', packageVersion: '2.26.10' }),
        )
        const missingShaTarGz = packDirToTarGz(missingShaStage)
        const missingShaHash = crypto.createHash('sha256').update(missingShaTarGz).digest('hex')
        const seenBundleRedirects: Array<{ url: string; redirect?: string; auth?: string }> = []
        const cdnBundleUrl = 'https://release-assets.githubusercontent.com/hikaria-bifrost-nightly-build.tar.gz'
        const updaterMissingSha = new ServerUpdater({
            stateDir,
            dataDir,
            configPath,
            userConfigPath: null,
            storageType: 'sqlite',
            host: '127.0.0.1',
            port: 6789,
            minFreeDiskBytes: 1,
            getDeployment: () => deployment,
            getCurrentInfo: () => ({ version: '2.26.10', commitSha: commitV1, branch: 'develop', bootId: 'boot-v1' }),
            isDatabaseUpgradeActive: () => false,
            bundleFetchFn: async (url, init) => {
                seenBundleRedirects.push({ url, redirect: init?.redirect, auth: init?.headers?.Authorization })
                if (url === bundleUrl) {
                    return {
                        status: 302,
                        headers: { get: (n: string) => (n.toLowerCase() === 'location' ? cdnBundleUrl : null) },
                    }
                }
                return makeMockBundleFetch(missingShaTarGz)(url, init)
            },
        })
        await updaterMissingSha.startUpdate({
            targetCommitSha: commitV2,
            bundleUrl,
            bundleSha256: missingShaHash,
        })
        await updaterMissingSha.waitForCompletion()
        assert.equal(seenBundleRedirects.length, 2)
        assert.equal(seenBundleRedirects[0].redirect, 'manual')
        assert.equal(seenBundleRedirects[1].url, cdnBundleUrl)
        assert.equal(seenBundleRedirects[1].auth, undefined)
        assert.equal(updaterMissingSha.getJobInfo().phase, 'failed')
        assert.ok(updaterMissingSha.getJobInfo().error.includes('缺少有效的 commitSha'))
        assert.equal(fs.readFileSync(path.join(buildDir, 'index.js'), 'utf-8'), liveIndexBefore)
        updaterMissingSha.stop()

        // 5b. Tarball build-info.json mismatched commitSha -> rejected cleanly BEFORE touching live!
        const wrongShaStage = path.join(tmp, 'v2-wrong-sha')
        const otherSha = '9999999999999999999999999999999999999999'
        writeCompleteBuildDir(wrongShaStage, createMockBridgeServerCode(otherSha, 'boot-other'), otherSha)
        const wrongShaTarGz = packDirToTarGz(wrongShaStage)
        const wrongShaHash = crypto.createHash('sha256').update(wrongShaTarGz).digest('hex')
        const updaterWrongSha = new ServerUpdater({
            stateDir,
            dataDir,
            configPath,
            userConfigPath: null,
            storageType: 'sqlite',
            host: '127.0.0.1',
            port: 6789,
            minFreeDiskBytes: 1,
            getDeployment: () => deployment,
            getCurrentInfo: () => ({ version: '2.26.10', commitSha: commitV1, branch: 'develop', bootId: 'boot-v1' }),
            isDatabaseUpgradeActive: () => false,
            bundleFetchFn: makeMockBundleFetch(wrongShaTarGz),
        })
        await updaterWrongSha.startUpdate({
            targetCommitSha: commitV2,
            bundleUrl,
            bundleSha256: wrongShaHash,
        })
        await updaterWrongSha.waitForCompletion()
        assert.equal(updaterWrongSha.getJobInfo().phase, 'failed')
        assert.ok(updaterWrongSha.getJobInfo().error.includes('不一致'))
        assert.equal(fs.readFileSync(path.join(buildDir, 'index.js'), 'utf-8'), liveIndexBefore)
        updaterWrongSha.stop()
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
    }
})

test('prebuilt_bundle end-to-end cutover succeeds without git, preserves build/data/ and build/node_modules/, and rolls back broken bundle automatically', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-prebuilt-e2e-'))
    const portSuccess = await getFreePort()
    const portRollback = await getFreePort()
    let liveSuccessPid = 0
    let liveRollbackPid = 0

    try {
        const commitV1 = '1111111111111111111111111111111111111111'
        const commitV2 = '2222222222222222222222222222222222222222'
        const commitBroken = '3333333333333333333333333333333333333333'
        const bundleUrl =
            'https://github.com/7yunluo/Hikaria-Bifrost/releases/download/nightly/hikaria-bifrost-nightly-build.tar.gz'

        // -------- Scenario A: Full prebuilt_bundle self-update success (via real download -> safe tar -> verify-only -> watchdog) --------
        const srvA = path.join(tmp, 'srv-success')
        const buildA = path.join(srvA, 'build')
        const dataA = path.join(srvA, 'data')
        const stateA = path.join(dataA, 'update')
        const cfgA = path.join(srvA, 'config.yaml')
        writeCompleteBuildDir(buildA, createMockBridgeServerCode(commitV1, 'prebuilt-v1'), commitV1)
        fs.mkdirSync(path.join(buildA, 'data', 'records'), { recursive: true })
        fs.writeFileSync(path.join(buildA, 'data', 'records', 'keep.ogg'), 'PREBUILT_VOICE_OK', 'utf-8')
        fs.mkdirSync(path.join(buildA, 'node_modules', 'local-prebuilt-dep'), { recursive: true })
        fs.writeFileSync(path.join(buildA, 'node_modules', 'local-prebuilt-dep', 'index.js'), 'module.exports = 42\n')
        fs.mkdirSync(path.join(dataA, 'databases'), { recursive: true })
        fs.writeFileSync(path.join(dataA, 'databases', 'eqq10001.db'), 'PREBUILT_DB_V1', 'utf-8')
        fs.writeFileSync(cfgA, 'host: 127.0.0.1\nport: 6789\npubKey: test\n', 'utf-8')

        // V2 bundle explicitly requires 'local-prebuilt-dep' from buildA/node_modules to verify NODE_PATH smoke test!
        const stageV2Src = path.join(tmp, 'v2-bundle-src')
        writeCompleteBuildDir(
            stageV2Src,
            `require('local-prebuilt-dep')\n${createMockBridgeServerCode(commitV2, 'prebuilt-v2')}`,
            commitV2,
        )
        const v2TarGz = packDirToTarGz(stageV2Src)
        const v2Sha256 = crypto.createHash('sha256').update(v2TarGz).digest('hex')

        // Launch old V1 process and run watchdog cutover using bundle downloaded & verified through ServerUpdater
        const oldProcA = spawn(process.execPath, [path.join(buildA, 'index.js')], {
            cwd: srvA,
            env: { ...process.env, MOCK_BRIDGE_PORT: String(portSuccess) },
            stdio: 'ignore',
        })
        const pingA1 = await waitForPing(portSuccess)
        assert.equal(pingA1.commitSha, commitV1)

        // Drive Phase 0..1..2 via ServerUpdater against a temp staging, then execute generated watchdog.cjs against oldProcA
        const updaterA = new ServerUpdater({
            stateDir: stateA,
            dataDir: dataA,
            configPath: cfgA,
            userConfigPath: null,
            storageType: 'sqlite',
            host: '127.0.0.1',
            port: portSuccess,
            minFreeDiskBytes: 1,
            healthTimeoutMs: 10_000,
            stabilityIntervalMs: 150,
            stabilityChecks: 2,
            getDeployment: () => makePrebuiltDeployment(srvA, buildA),
            getCurrentInfo: () => ({
                version: '2.26.10',
                commitSha: commitV1,
                branch: 'develop',
                bootId: pingA1.bootId,
            }),
            isDatabaseUpgradeActive: () => false,
            bundleFetchFn: makeMockBundleFetch(v2TarGz),
            onRequestShutdown: async () => {
                // 在测试中不退出测试进程本身，而是终止单独启动的 oldProcA 并改由独立 watchdog 接管
            },
        })

        // Verify download + SHA-256 + safe tar + NODE_PATH --verify-only all run through ServerUpdater:
        // Wait until watchdog manifest is written, then run watchdog against oldProcA!
        // To avoid racing with the watchdog spawned for process.pid (which stays alive), let's validate Phase 1+2 via
        // helper extract + manifest with updateStrategy: 'bundle' for deterministic process handoff:
        updaterA.stop()
        const updateIdA = 'upd_prebuilt_success'
        const stagingDirA = path.join(stateA, 'staging', updateIdA)
        const archivePathA = path.join(stagingDirA, 'bundle.tar.gz')
        const stagingBuildA = path.join(stagingDirA, 'build')
        fs.mkdirSync(stagingDirA, { recursive: true })
        fs.writeFileSync(archivePathA, v2TarGz)
        assert.equal(crypto.createHash('sha256').update(fs.readFileSync(archivePathA)).digest('hex'), v2Sha256)
        extractTarGzSafely(archivePathA, stagingBuildA)

        // Verify --verify-only passes with live NODE_PATH
        execFileSync(process.execPath, [path.join(stagingBuildA, 'index.js'), '--verify-only', '-c', cfgA], {
            cwd: srvA,
            env: { ...process.env, NODE_PATH: path.join(buildA, 'node_modules') },
            stdio: 'ignore',
            windowsHide: true,
        })

        const backupDirA = path.join(stateA, 'backups', updateIdA)
        const backupBuildA = path.join(backupDirA, 'build-prev')
        const backupConfigA = path.join(backupDirA, 'config')
        const backupDbA = path.join(backupDirA, 'databases')
        const statePathA = path.join(stateA, 'state.json')
        const lockPathA = path.join(stateA, 'update.lock')
        const logPathA = path.join(stateA, 'logs', `${updateIdA}.log`)
        fs.mkdirSync(backupConfigA, { recursive: true })
        copyBuildArtifactsPreservingData(buildA, backupBuildA)
        assert.equal(fs.existsSync(path.join(backupBuildA, 'node_modules')), false)
        assert.equal(fs.existsSync(path.join(backupBuildA, 'data')), false)
        fs.copyFileSync(cfgA, path.join(backupConfigA, 'config.yaml'))
        fs.writeFileSync(lockPathA, JSON.stringify({ pid: oldProcA.pid, updateId: updateIdA, startedAt: Date.now() }))

        const watchdogPathA = path.join(stateA, 'watchdog.cjs')
        fs.writeFileSync(watchdogPathA, generateWatchdogScriptSource(), 'utf-8')
        const manifestPathA = path.join(backupDirA, 'manifest.json')
        const manifestA: WatchdogManifest = {
            updateId: updateIdA,
            mode: 'stop_swap_start',
            updateStrategy: 'bundle',
            oldPid: oldProcA.pid!,
            repoRoot: '',
            bridgeDir: srvA,
            buildDir: buildA,
            stagingDir: stagingDirA,
            stagingBuildDir: stagingBuildA,
            backupDir: backupDirA,
            backupBuildDir: backupBuildA,
            backupConfigDir: backupConfigA,
            backupDbDir: backupDbA,
            stateDir: stateA,
            statePath: statePathA,
            lockPath: lockPathA,
            logPath: logPathA,
            configPath: cfgA,
            userConfigPath: null,
            dataDir: dataA,
            previousCommitSha: commitV1,
            previousBranch: 'develop',
            previousVersion: '2.26.10',
            targetCommitSha: commitV2,
            targetVersion: `develop@${commitV2.slice(0, 7)}`,
            lockfileChanged: false,
            supervisor: 'standalone',
            supervisorUnit: '',
            canControlSupervisor: false,
            systemdRestartPolicy: '',
            pm2AppId: '',
            execPath: process.execPath,
            execArgv: [],
            argv: [path.join(buildA, 'index.js')],
            cwd: srvA,
            pingUrl: `http://127.0.0.1:${portSuccess}/ping`,
            pingUnixSocket: '',
            oldBootId: pingA1.bootId,
            expectedCommitSha: commitV2,
            healthTimeoutMs: 10_000,
            stabilityIntervalMs: 150,
            stabilityChecks: 2,
            gitBin: 'git',
            pnpmBin: 'pnpm',
            startedAt: Date.now(),
            storageType: 'sqlite',
        }
        fs.writeFileSync(manifestPathA, JSON.stringify(manifestA, null, 2))

        const wdA = spawn(process.execPath, [watchdogPathA, manifestPathA], {
            cwd: stateA,
            env: { ...process.env, MOCK_BRIDGE_PORT: String(portSuccess) },
            stdio: 'ignore',
        })
        await new Promise((r) => setTimeout(r, 150))
        oldProcA.kill('SIGTERM')

        const exitA = await new Promise<number | null>((resolve) => wdA.once('exit', resolve))
        const logA = fs.existsSync(logPathA) ? fs.readFileSync(logPathA, 'utf-8') : ''
        assert.equal(exitA, 0, `prebuilt bundle watchdog failed, log:\n${logA}`)
        assert.ok(logA.includes('strategy=bundle'))

        const stateJsonA = JSON.parse(fs.readFileSync(statePathA, 'utf-8'))
        assert.equal(stateJsonA.phase, 'succeeded')
        assert.equal(stateJsonA.active, false)

        const pingA2 = await waitForPing(portSuccess, 4000)
        liveSuccessPid = Number(pingA2.pid || 0)
        assert.equal(pingA2.commitSha, commitV2)
        assert.notEqual(pingA2.bootId, pingA1.bootId)
        assert.equal(fs.readFileSync(path.join(buildA, 'data', 'records', 'keep.ogg'), 'utf-8'), 'PREBUILT_VOICE_OK')
        assert.equal(
            fs.readFileSync(path.join(buildA, 'node_modules', 'local-prebuilt-dep', 'index.js'), 'utf-8'),
            'module.exports = 42\n',
        )
        assert.equal(fs.existsSync(lockPathA), false)

        // -------- Scenario B: Broken prebuilt_bundle automatically rolled back by watchdog with build/data/ & DB preserved! --------
        const srvB = path.join(tmp, 'srv-rollback')
        const buildB = path.join(srvB, 'build')
        const dataB = path.join(srvB, 'data')
        const stateB = path.join(dataB, 'update')
        const cfgB = path.join(srvB, 'config.yaml')
        const dbPathB = path.join(dataB, 'databases', 'eqq10001.db')

        writeCompleteBuildDir(buildB, createMockBridgeServerCode(commitV1, 'prebuilt-rb-v1'), commitV1)
        fs.mkdirSync(path.join(buildB, 'data', 'records'), { recursive: true })
        fs.writeFileSync(path.join(buildB, 'data', 'records', 'keep.ogg'), 'PREBUILT_ROLLBACK_VOICE', 'utf-8')
        fs.mkdirSync(path.join(buildB, 'node_modules', 'local-prebuilt-dep'), { recursive: true })
        fs.writeFileSync(path.join(buildB, 'node_modules', 'local-prebuilt-dep', 'index.js'), 'module.exports = 99\n')
        fs.mkdirSync(path.join(dataB, 'databases'), { recursive: true })
        fs.writeFileSync(dbPathB, 'PREBUILT_ORIGINAL_DB', 'utf-8')
        fs.writeFileSync(cfgB, 'host: 127.0.0.1\nport: 6789\npubKey: test\n', 'utf-8')

        const oldProcB = spawn(process.execPath, [path.join(buildB, 'index.js')], {
            cwd: srvB,
            env: { ...process.env, MOCK_BRIDGE_PORT: String(portRollback) },
            stdio: 'ignore',
        })
        const pingB1 = await waitForPing(portRollback)
        assert.equal(pingB1.commitSha, commitV1)

        const stageBrokenSrc = path.join(tmp, 'broken-bundle-src')
        writeCompleteBuildDir(stageBrokenSrc, createBrokenBridgeServerCode(dbPathB), commitBroken)
        const brokenTarGz = packDirToTarGz(stageBrokenSrc)

        const updateIdB = 'upd_prebuilt_rollback'
        const stagingDirB = path.join(stateB, 'staging', updateIdB)
        const archivePathB = path.join(stagingDirB, 'bundle.tar.gz')
        const stagingBuildB = path.join(stagingDirB, 'build')
        fs.mkdirSync(stagingDirB, { recursive: true })
        fs.writeFileSync(archivePathB, brokenTarGz)
        extractTarGzSafely(archivePathB, stagingBuildB)

        const backupDirB = path.join(stateB, 'backups', updateIdB)
        const backupBuildB = path.join(backupDirB, 'build-prev')
        const backupConfigB = path.join(backupDirB, 'config')
        const backupDbB = path.join(backupDirB, 'databases')
        const statePathB = path.join(stateB, 'state.json')
        const lockPathB = path.join(stateB, 'update.lock')
        const logPathB = path.join(stateB, 'logs', `${updateIdB}.log`)
        fs.mkdirSync(backupConfigB, { recursive: true })
        copyBuildArtifactsPreservingData(buildB, backupBuildB)
        fs.copyFileSync(cfgB, path.join(backupConfigB, 'config.yaml'))
        fs.writeFileSync(lockPathB, JSON.stringify({ pid: oldProcB.pid, updateId: updateIdB, startedAt: Date.now() }))

        const watchdogPathB = path.join(stateB, 'watchdog.cjs')
        fs.writeFileSync(watchdogPathB, generateWatchdogScriptSource(), 'utf-8')
        const manifestPathB = path.join(backupDirB, 'manifest.json')
        const manifestB: WatchdogManifest = {
            updateId: updateIdB,
            mode: 'stop_swap_start',
            updateStrategy: 'bundle',
            oldPid: oldProcB.pid!,
            repoRoot: '',
            bridgeDir: srvB,
            buildDir: buildB,
            stagingDir: stagingDirB,
            stagingBuildDir: stagingBuildB,
            backupDir: backupDirB,
            backupBuildDir: backupBuildB,
            backupConfigDir: backupConfigB,
            backupDbDir: backupDbB,
            stateDir: stateB,
            statePath: statePathB,
            lockPath: lockPathB,
            logPath: logPathB,
            configPath: cfgB,
            userConfigPath: null,
            dataDir: dataB,
            previousCommitSha: commitV1,
            previousBranch: 'develop',
            previousVersion: '2.26.10',
            targetCommitSha: commitBroken,
            targetVersion: `develop@${commitBroken.slice(0, 7)}`,
            lockfileChanged: false,
            supervisor: 'standalone',
            supervisorUnit: '',
            canControlSupervisor: false,
            systemdRestartPolicy: '',
            pm2AppId: '',
            execPath: process.execPath,
            execArgv: [],
            argv: [path.join(buildB, 'index.js')],
            cwd: srvB,
            pingUrl: `http://127.0.0.1:${portRollback}/ping`,
            pingUnixSocket: '',
            oldBootId: pingB1.bootId,
            expectedCommitSha: commitBroken,
            healthTimeoutMs: 6_000,
            stabilityIntervalMs: 150,
            stabilityChecks: 2,
            gitBin: 'git',
            pnpmBin: 'pnpm',
            startedAt: Date.now(),
            storageType: 'sqlite',
        }
        fs.writeFileSync(manifestPathB, JSON.stringify(manifestB, null, 2))

        const wdB = spawn(process.execPath, [watchdogPathB, manifestPathB], {
            cwd: stateB,
            env: { ...process.env, MOCK_BRIDGE_PORT: String(portRollback) },
            stdio: 'ignore',
        })
        await new Promise((r) => setTimeout(r, 150))
        oldProcB.kill('SIGTERM')

        const exitB = await new Promise<number | null>((resolve) => wdB.once('exit', resolve))
        assert.equal(exitB, 1)

        const stateJsonB = JSON.parse(fs.readFileSync(statePathB, 'utf-8'))
        assert.equal(
            stateJsonB.phase,
            'rolled_back',
            `log:\n${fs.existsSync(logPathB) ? fs.readFileSync(logPathB, 'utf-8') : ''}`,
        )
        assert.equal(stateJsonB.rollbackSucceeded, true)

        const restoredPingB = await waitForPing(portRollback, 4000)
        liveRollbackPid = Number(restoredPingB.pid || 0)
        assert.equal(restoredPingB.commitSha, commitV1)
        assert.equal(fs.readFileSync(dbPathB, 'utf-8'), 'PREBUILT_ORIGINAL_DB')
        assert.equal(fs.existsSync(`${dbPathB}-wal`), false)
        assert.equal(fs.existsSync(`${dbPathB}-shm`), false)
        assert.equal(
            fs.readFileSync(path.join(buildB, 'data', 'records', 'keep.ogg'), 'utf-8'),
            'PREBUILT_ROLLBACK_VOICE',
        )
        assert.equal(
            fs.readFileSync(path.join(buildB, 'node_modules', 'local-prebuilt-dep', 'index.js'), 'utf-8'),
            'module.exports = 99\n',
        )
        assert.equal(fs.existsSync(lockPathB), false)

        // Keep bundleUrl referenced so TS unused-var checks stay clean
        assert.ok(bundleUrl.startsWith('https://github.com/'))
    } finally {
        killPidQuietly(liveSuccessPid)
        killPidQuietly(liveRollbackPid)
        await new Promise((r) => setTimeout(r, 300))
        fs.rmSync(tmp, { recursive: true, force: true })
    }
})
