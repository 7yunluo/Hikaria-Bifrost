import type { ServerUpdateSupervisor } from '@icalingua/types/ServerUpdate'

export type WatchdogUpdateStrategy = 'git' | 'bundle'

export interface WatchdogManifest {
    updateId: string
    mode: 'stop_swap_start'
    updateStrategy?: WatchdogUpdateStrategy
    oldPid: number
    repoRoot: string
    bridgeDir: string
    buildDir: string
    stagingDir: string
    stagingBuildDir: string
    backupDir: string
    backupBuildDir: string
    backupConfigDir: string
    backupDbDir: string
    stateDir: string
    statePath: string
    lockPath: string
    logPath: string
    configPath: string
    userConfigPath: string | null
    dataDir: string
    previousCommitSha: string
    previousBranch: string
    previousVersion: string
    targetCommitSha: string
    targetVersion: string
    lockfileChanged: boolean
    supervisor: ServerUpdateSupervisor
    supervisorUnit: string
    canControlSupervisor: boolean
    systemdRestartPolicy: string
    pm2AppId: string
    execPath: string
    execArgv: string[]
    argv: string[]
    cwd: string
    pingUrl: string
    pingUnixSocket: string
    oldBootId: string
    expectedCommitSha: string
    healthTimeoutMs: number
    stabilityIntervalMs: number
    stabilityChecks: number
    gitBin: string
    pnpmBin: string
    startedAt: number
    storageType: string
    maxBackupsToKeep?: number
}

/**
 * 生成完全独立、零外部依赖的纯 Node.js 看门狗脚本（写入 data/update/watchdog.cjs）。
 * 负责等待旧进程优雅退出、备份 SQLite、原子替换构建产物（严格保留 build/data/）、
 * 拉起新进程、执行健康与稳定性校验，以及在任何异常下自动回滚到先前可工作版本。
 */
export const generateWatchdogScriptSource = (): string => `'use strict'
const fs = require('fs')
const path = require('path')
const http = require('http')
const { spawn, execFileSync } = require('child_process')

const manifestPath = process.argv[2]
if (!manifestPath) {
    process.stderr.write('Missing manifest path\\n')
    process.exit(2)
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'))

const SYSTEMD_UNIT_REGEX = /^[A-Za-z0-9@._:-]+\\.service$/
const PM2_APP_ID_REGEX = /^[A-Za-z0-9_.-]+$/
const WINDOWS_CMD_UNSAFE_REGEX = /[\\r\\n"&|<>^%!]/

const sanitizeLogLine = (text) =>
    String(text || '')
        .replace(/(https?:\\/\\/[^/\\s:@]+:)[^/\\s@]+@/gi, '$1[REDACTED]@')
        .replace(/(gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)/gi, '[REDACTED]')
        .replace(/(Authorization\\s*:\\s*(?:Bearer|Basic|token)\\s+)[^\\s\\r\\n]+/gi, '$1[REDACTED]')
        .replace(/(\\bBearer\\s+)[A-Za-z0-9._~+\\/-]+=*/gi, '$1[REDACTED]')
        .replace(
            /((?:pubKey|privateKey|apiKey|password|secret|token|accessToken|githubToken)\\s*[:=]\\s*['"]?)[^\\s'",}\\r\\n]+/gi,
            '$1[REDACTED]',
        )

const log = (msg) => {
    const line = '[' + new Date().toISOString() + '] ' + sanitizeLogLine(msg) + '\\n'
    try {
        fs.mkdirSync(path.dirname(manifest.logPath), { recursive: true })
        fs.appendFileSync(manifest.logPath, line, 'utf-8')
    } catch {
        // 日志写入失败不应中断恢复流程
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const writeStateAtomic = (jobPatch) => {
    const payload = {
        updateId: manifest.updateId,
        active: false,
        phase: 'idle',
        progress: 0,
        message: '',
        targetVersion: manifest.targetVersion || '',
        targetCommitSha: manifest.targetCommitSha || '',
        previousVersion: manifest.previousVersion || '',
        previousCommitSha: manifest.previousCommitSha || '',
        startedAt: manifest.startedAt || Date.now(),
        finishedAt: 0,
        error: '',
        rollbackSucceeded: false,
        logAvailable: true,
        watchdogPid: process.pid,
        ...jobPatch,
    }
    try {
        fs.mkdirSync(path.dirname(manifest.statePath), { recursive: true })
        const tmp = manifest.statePath + '.tmp.' + process.pid + '.' + Date.now()
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8')
        fs.renameSync(tmp, manifest.statePath)
    } catch (e) {
        log('WARN writeStateAtomic failed: ' + (e && e.message ? e.message : String(e)))
    }
}

const isPidAlive = (pid) => {
    if (!pid || pid <= 0) return false
    try {
        process.kill(pid, 0)
        return true
    } catch (e) {
        return e && e.code === 'EPERM'
    }
}

const waitForPidExit = async (pid, softTimeoutMs, killTimeoutMs) => {
    if (!isPidAlive(pid)) return true
    const softDeadline = Date.now() + softTimeoutMs
    while (Date.now() < softDeadline) {
        if (!isPidAlive(pid)) return true
        await sleep(200)
    }
    log('Process ' + pid + ' still running after ' + softTimeoutMs + 'ms, sending SIGTERM')
    try {
        process.kill(pid, 'SIGTERM')
    } catch {
        // 进程可能刚好退出
    }
    const hardDeadline = Date.now() + killTimeoutMs
    while (Date.now() < hardDeadline) {
        if (!isPidAlive(pid)) return true
        await sleep(200)
    }
    return !isPidAlive(pid)
}

const execCmd = (bin, args, cwd, timeoutMs) => {
    const opts = {
        cwd: cwd || manifest.repoRoot || manifest.cwd,
        encoding: 'utf-8',
        timeout: timeoutMs || 180000,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    }
    if (process.platform === 'win32' && /\\.(cmd|bat)$/i.test(bin)) {
        if (WINDOWS_CMD_UNSAFE_REGEX.test(bin) || args.some((a) => WINDOWS_CMD_UNSAFE_REGEX.test(String(a)))) {
            throw new Error('Refused unsafe Windows command argument for ' + bin)
        }
        const comspec = process.env.ComSpec || 'cmd.exe'
        const cmdLine = [bin, ...args].map((a) => (/\\s/.test(a) ? '"' + a + '"' : a)).join(' ')
        return execFileSync(comspec, ['/d', '/s', '/c', cmdLine], opts)
    }
    return execFileSync(bin, args, opts)
}

const PRESERVED_BUILD_ENTRIES = new Set([
    'data',
    'node_modules',
    'config.yaml',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
])

/**
 * 严格保留 destBuildDir/data/ 与 node_modules/ 等运行时目录/配置，仅替换构建产物文件/子目录
 */
const replaceBuildArtifactsPreservingData = (srcBuildDir, destBuildDir) => {
    if (!srcBuildDir || !fs.existsSync(srcBuildDir)) {
        throw new Error('Build artifact source directory missing: ' + srcBuildDir)
    }
    fs.mkdirSync(destBuildDir, { recursive: true })
    const existing = fs.readdirSync(destBuildDir)
    for (const entry of existing) {
        if (PRESERVED_BUILD_ENTRIES.has(entry)) continue
        fs.rmSync(path.join(destBuildDir, entry), { recursive: true, force: true })
    }
    const incoming = fs.readdirSync(srcBuildDir)
    for (const entry of incoming) {
        if (PRESERVED_BUILD_ENTRIES.has(entry)) continue
        const srcPath = path.join(srcBuildDir, entry)
        const dstPath = path.join(destBuildDir, entry)
        fs.cpSync(srcPath, dstPath, { recursive: true, force: true })
    }
}

const backupSqliteDatabases = () => {
    try {
        const dbDir = path.join(manifest.dataDir, 'databases')
        if (!fs.existsSync(dbDir)) return
        fs.mkdirSync(manifest.backupDbDir, { recursive: true })
        for (const name of fs.readdirSync(dbDir)) {
            if (!name.startsWith('eqq')) continue
            if (/_search\\.db/i.test(name)) continue
            // 仅备份 .db 主库与 .db-wal 日志，刻意不备份 .db-shm（SQLite 恢复时自动重建，旧 shm 易损坏）
            if (!/\\.db(?:-wal)?$/i.test(name)) continue
            const src = path.join(dbDir, name)
            const st = fs.statSync(src)
            if (!st.isFile()) continue
            fs.copyFileSync(src, path.join(manifest.backupDbDir, name))
            log('Backed up SQLite file: ' + name + ' (' + st.size + ' bytes)')
        }
    } catch (e) {
        log('WARN backupSqliteDatabases failed: ' + (e && e.message ? e.message : String(e)))
    }
}

/**
 * 两阶段 SQLite 回滚恢复：
 * 阶段 1：针对每个已备份的 .db 文件，先彻底清理异常新版本遗留的 -wal / -shm / -journal；
 * 阶段 2：先复制 .db 主库，再复制（如存在的）.db-wal，绝不复制旧 .db-shm，避免跨序删除或 WAL 损坏。
 */
const restoreSqliteDatabases = () => {
    try {
        if (!fs.existsSync(manifest.backupDbDir)) return
        const files = fs.readdirSync(manifest.backupDbDir)
        if (!files.length) return
        const dbDir = path.join(manifest.dataDir, 'databases')
        fs.mkdirSync(dbDir, { recursive: true })

        const dbFiles = files.filter((name) => /\\.db$/i.test(name))
        const walFiles = files.filter((name) => /\\.db-wal$/i.test(name))

        // Pass 1: 清理所有受影响的 WAL / SHM / journal 副作用文件
        for (const name of dbFiles) {
            const dst = path.join(dbDir, name)
            fs.rmSync(dst + '-wal', { force: true })
            fs.rmSync(dst + '-shm', { force: true })
            fs.rmSync(dst + '-journal', { force: true })
        }

        // Pass 2: 恢复 .db 主库与备份时的 .db-wal（跳过 -shm）
        for (const name of dbFiles) {
            fs.copyFileSync(path.join(manifest.backupDbDir, name), path.join(dbDir, name))
            log('Restored SQLite DB: ' + name)
        }
        for (const name of walFiles) {
            fs.copyFileSync(path.join(manifest.backupDbDir, name), path.join(dbDir, name))
            log('Restored SQLite WAL: ' + name)
        }
    } catch (e) {
        log('WARN restoreSqliteDatabases failed: ' + (e && e.message ? e.message : String(e)))
    }
}

const restoreBackedUpConfigs = () => {
    try {
        if (!manifest.backupConfigDir || !fs.existsSync(manifest.backupConfigDir)) return
        const cfgBackup = path.join(manifest.backupConfigDir, 'config.yaml')
        if (manifest.configPath && fs.existsSync(cfgBackup) && !fs.existsSync(manifest.configPath)) {
            fs.copyFileSync(cfgBackup, manifest.configPath)
            log('Restored missing config.yaml')
        }
        const userCfgBackup = path.join(manifest.backupConfigDir, 'user_config.json')
        if (manifest.userConfigPath && fs.existsSync(userCfgBackup) && !fs.existsSync(manifest.userConfigPath)) {
            fs.copyFileSync(userCfgBackup, manifest.userConfigPath)
            log('Restored missing user config')
        }
    } catch (e) {
        log('WARN restoreBackedUpConfigs failed: ' + (e && e.message ? e.message : String(e)))
    }
}

const probeHealth = () =>
    new Promise((resolve) => {
        const timeoutMs = 4000
        let reqOpts
        if (manifest.pingUnixSocket) {
            reqOpts = {
                socketPath: manifest.pingUnixSocket,
                path: '/ping',
                method: 'GET',
                timeout: timeoutMs,
            }
        } else {
            const parsed = new URL(manifest.pingUrl)
            reqOpts = {
                hostname: parsed.hostname,
                port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
                path: parsed.pathname + parsed.search,
                method: 'GET',
                timeout: timeoutMs,
            }
        }
        const req = http.request(reqOpts, (res) => {
            const chunks = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf-8')
                let body = null
                try {
                    body = JSON.parse(raw)
                } catch {
                    body = null
                }
                resolve({
                    ok: res.statusCode === 200 && body && body.status === 'success' && body.data === 'pong',
                    statusCode: res.statusCode || 0,
                    body,
                })
            })
        })
        req.on('timeout', () => {
            req.destroy()
            resolve({ ok: false, statusCode: 0, body: null, error: 'timeout' })
        })
        req.on('error', (err) => {
            resolve({ ok: false, statusCode: 0, body: null, error: err.message })
        })
        req.end()
    })

const stopSupervisorOrPid = async (pidToStop) => {
    try {
        if (
            manifest.canControlSupervisor &&
            manifest.supervisor === 'systemd_user' &&
            SYSTEMD_UNIT_REGEX.test(manifest.supervisorUnit || '')
        ) {
            execCmd('systemctl', ['--user', 'stop', '--', manifest.supervisorUnit], manifest.cwd, 30000)
            return
        }
        if (
            manifest.canControlSupervisor &&
            manifest.supervisor === 'systemd_system' &&
            SYSTEMD_UNIT_REGEX.test(manifest.supervisorUnit || '')
        ) {
            execCmd('systemctl', ['stop', '--', manifest.supervisorUnit], manifest.cwd, 30000)
            return
        }
        if (
            manifest.canControlSupervisor &&
            manifest.supervisor === 'pm2' &&
            PM2_APP_ID_REGEX.test(manifest.pm2AppId || '')
        ) {
            const pm2Bin = process.platform === 'win32' ? 'pm2.cmd' : 'pm2'
            execCmd(pm2Bin, ['stop', manifest.pm2AppId], manifest.cwd, 30000)
            return
        }
    } catch (e) {
        log('WARN supervisor stop failed: ' + (e && e.message ? e.message : String(e)))
    }
    if (pidToStop && isPidAlive(pidToStop)) {
        const exited = await waitForPidExit(pidToStop, 5000, 5000)
        if (!exited) {
            try {
                process.kill(pidToStop, 'SIGKILL')
            } catch {
                // ignore
            }
            await sleep(500)
        }
    }
}

const resetSystemdFailedIfNeeded = () => {
    if (!manifest.canControlSupervisor || !SYSTEMD_UNIT_REGEX.test(manifest.supervisorUnit || '')) return
    try {
        if (manifest.supervisor === 'systemd_user') {
            execCmd('systemctl', ['--user', 'reset-failed', '--', manifest.supervisorUnit], manifest.cwd, 15000)
        } else if (manifest.supervisor === 'systemd_system') {
            execCmd('systemctl', ['reset-failed', '--', manifest.supervisorUnit], manifest.cwd, 15000)
        }
    } catch (e) {
        log('WARN systemctl reset-failed ignored: ' + (e && e.message ? e.message : String(e)))
    }
}

const startSupervisorOrSpawn = () => {
    if (
        manifest.canControlSupervisor &&
        manifest.supervisor === 'systemd_user' &&
        SYSTEMD_UNIT_REGEX.test(manifest.supervisorUnit || '')
    ) {
        execCmd('systemctl', ['--user', 'start', '--', manifest.supervisorUnit], manifest.cwd, 30000)
        return { pid: 0 }
    }
    if (
        manifest.canControlSupervisor &&
        manifest.supervisor === 'systemd_system' &&
        SYSTEMD_UNIT_REGEX.test(manifest.supervisorUnit || '')
    ) {
        execCmd('systemctl', ['start', '--', manifest.supervisorUnit], manifest.cwd, 30000)
        return { pid: 0 }
    }
    if (
        manifest.canControlSupervisor &&
        manifest.supervisor === 'pm2' &&
        PM2_APP_ID_REGEX.test(manifest.pm2AppId || '')
    ) {
        const pm2Bin = process.platform === 'win32' ? 'pm2.cmd' : 'pm2'
        execCmd(pm2Bin, ['start', manifest.pm2AppId], manifest.cwd, 30000)
        return { pid: 0 }
    }
    const env = { ...process.env }
    delete env.ICALINGUA_UPDATE_WATCHDOG
    const child = spawn(manifest.execPath, [...(manifest.execArgv || []), ...(manifest.argv || [])], {
        cwd: manifest.cwd,
        env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
    })
    child.unref()
    log('Spawned detached Bridge process PID=' + child.pid)
    return { pid: child.pid || 0 }
}

const checkoutGitCommit = (commitSha, branch) => {
    if (!manifest.repoRoot || !fs.existsSync(path.join(manifest.repoRoot, '.git'))) return
    if (branch && branch !== 'HEAD') {
        try {
            execCmd(manifest.gitBin, ['checkout', '-B', branch, commitSha], manifest.repoRoot, 60000)
            return
        } catch (e) {
            log('WARN git checkout -B failed, falling back to detached checkout: ' + (e && e.message ? e.message : String(e)))
        }
    }
    execCmd(manifest.gitBin, ['checkout', '--detach', '--force', commitSha], manifest.repoRoot, 60000)
}

const verifyHealth = async (options) => {
    const baseTimeoutMs = options.timeoutMs || manifest.healthTimeoutMs || 60000
    const maxExtendedDeadline = Date.now() + Math.max(baseTimeoutMs, 300000)
    let deadline = Date.now() + baseTimeoutMs
    const stabilityChecks = Math.max(1, options.stabilityChecks ?? manifest.stabilityChecks ?? 2)
    const stabilityIntervalMs = Math.max(100, options.stabilityIntervalMs ?? manifest.stabilityIntervalMs ?? 2500)

    let firstGoodBootId = ''
    let lastPid = options.spawnedPid || 0
    let lastErr = '健康检查超时'

    while (Date.now() < deadline) {
        if (options.spawnedPid && !isPidAlive(options.spawnedPid)) {
            return { ok: false, pid: options.spawnedPid, error: '新启动的进程已意外退出' }
        }
        const res = await probeHealth()
        if (res.ok && res.body) {
            const bootId = String(res.body.bootId || '')
            const pid = Number(res.body.pid || 0)
            const commitSha = String(res.body.commitSha || '')
            const dbUpgradeActive = res.body.dbUpgradeActive === true
            if (pid > 0) lastPid = pid

            if (dbUpgradeActive) {
                if (Date.now() + 15000 > deadline && deadline < maxExtendedDeadline) {
                    deadline = Math.min(maxExtendedDeadline, Date.now() + 30000)
                }
                lastErr = '数据库升级仍在进行中，等待升级完成'
                log('Database upgrade active during boot, waiting for completion before passing health check')
                await sleep(500)
                continue
            }

            const bootChanged = !options.rejectBootId || (bootId && bootId !== options.rejectBootId)
            const shaMatches = options.expectedCommitSha
                ? Boolean(commitSha)
                    ? commitSha.toLowerCase().startsWith(options.expectedCommitSha.toLowerCase().slice(0, 7))
                    : options.requireCommitSha !== true
                : true

            if (bootChanged && shaMatches) {
                firstGoodBootId = bootId
                log('Initial health check passed (pid=' + pid + ', bootId=' + bootId + ', commit=' + commitSha + ')')
                // 持续稳定性复检，防止启动后秒崩或崩溃循环
                let stable = true
                for (let i = 0; i < stabilityChecks; i++) {
                    await sleep(stabilityIntervalMs)
                    if (options.spawnedPid && !isPidAlive(options.spawnedPid)) {
                        return { ok: false, pid: options.spawnedPid, error: '新进程在稳定性观察期内崩溃退出' }
                    }
                    const recheck = await probeHealth()
                    if (!recheck.ok || !recheck.body) {
                        stable = false
                        lastErr = '稳定性复检失败: ' + (recheck.error || ('HTTP ' + recheck.statusCode))
                        break
                    }
                    if (recheck.body.dbUpgradeActive === true) {
                        stable = false
                        lastErr = '观察期内检测到数据库升级仍未完成'
                        break
                    }
                    if (firstGoodBootId && recheck.body.bootId && recheck.body.bootId !== firstGoodBootId) {
                        stable = false
                        lastErr = '检测到新进程在观察期内发生重启循环（bootId 变化）'
                        break
                    }
                }
                if (stable) {
                    return { ok: true, pid: lastPid, bootId: firstGoodBootId }
                }
                if (lastErr === '观察期内检测到数据库升级仍未完成') {
                    await sleep(500)
                    continue
                }
                return { ok: false, pid: lastPid, error: lastErr }
            }
            if (!bootChanged) {
                lastErr = '检测到仍是旧进程在响应 /ping（bootId 未更新）'
            } else if (!shaMatches) {
                lastErr = '响应的 commitSha(' + (commitSha || '<empty>') + ') 与目标版本不一致'
            }
        } else {
            lastErr = res.error ? ('/ping 请求失败: ' + res.error) : ('/ping 返回 HTTP ' + res.statusCode)
        }
        await sleep(500)
    }

    return { ok: false, pid: lastPid, error: lastErr }
}

const cleanupStagingAndOldBackups = () => {
    const strategy = manifest.updateStrategy || 'git'
    try {
        if (manifest.stagingDir && fs.existsSync(manifest.stagingDir)) {
            if (strategy === 'git' && manifest.repoRoot) {
                try {
                    execCmd(manifest.gitBin, ['worktree', 'remove', '--force', manifest.stagingDir], manifest.repoRoot, 30000)
                } catch {
                    // fallback rm
                }
            }
            fs.rmSync(manifest.stagingDir, { recursive: true, force: true })
        }
        if (strategy === 'git' && manifest.repoRoot) {
            try {
                execCmd(manifest.gitBin, ['worktree', 'prune'], manifest.repoRoot, 15000)
            } catch {
                // ignore
            }
        }
    } catch (e) {
        log('WARN staging cleanup failed: ' + (e && e.message ? e.message : String(e)))
    }

    try {
        const backupsRoot = path.dirname(manifest.backupDir)
        const maxKeep = Math.max(1, manifest.maxBackupsToKeep || 2)
        if (fs.existsSync(backupsRoot)) {
            const entries = fs
                .readdirSync(backupsRoot)
                .map((name) => {
                    const full = path.join(backupsRoot, name)
                    try {
                        return { name, full, mtime: fs.statSync(full).mtimeMs }
                    } catch {
                        return null
                    }
                })
                .filter(Boolean)
                .sort((a, b) => b.mtime - a.mtime)
            for (const stale of entries.slice(maxKeep)) {
                fs.rmSync(stale.full, { recursive: true, force: true })
            }
        }
    } catch (e) {
        log('WARN backup pruning failed: ' + (e && e.message ? e.message : String(e)))
    }

    try {
        if (manifest.lockPath && fs.existsSync(manifest.lockPath)) {
            fs.rmSync(manifest.lockPath, { force: true })
        }
    } catch {
        // ignore
    }
}

const performRollback = async (reason, brokenPid) => {
    const strategy = manifest.updateStrategy || 'git'
    log('!!! TRIGGERING AUTOMATIC ROLLBACK (' + strategy + '): ' + reason)
    let rollbackSucceeded = false
    try {
        await stopSupervisorOrPid(brokenPid)
        log('Restoring previous build artifacts from ' + manifest.backupBuildDir)
        replaceBuildArtifactsPreservingData(manifest.backupBuildDir, manifest.buildDir)

        if (strategy === 'git') {
            if (manifest.previousCommitSha) {
                log('Restoring git working tree to ' + manifest.previousCommitSha)
                try {
                    checkoutGitCommit(manifest.previousCommitSha, manifest.previousBranch)
                } catch (e) {
                    log('WARN git rollback error: ' + (e && e.message ? e.message : String(e)))
                }
            }

            if (manifest.lockfileChanged) {
                log('Restoring node_modules for previous lockfile (--offline)')
                try {
                    execCmd(manifest.pnpmBin, ['install', '--frozen-lockfile', '--offline'], manifest.repoRoot, 180000)
                } catch (e) {
                    log('WARN offline pnpm restore failed: ' + (e && e.message ? e.message : String(e)))
                }
            }
        }

        restoreBackedUpConfigs()
        restoreSqliteDatabases()

        // 防止 systemd 因新版本崩溃循环触发 StartLimitBurst 拦截回滚后的重启
        resetSystemdFailedIfNeeded()
        startSupervisorOrSpawn()

        const verifyRes = await verifyHealth({
            timeoutMs: Math.min(manifest.healthTimeoutMs || 60000, 45000),
            stabilityChecks: 1,
            stabilityIntervalMs: Math.min(manifest.stabilityIntervalMs || 2500, 1500),
            rejectBootId: '',
            expectedCommitSha: manifest.previousCommitSha || '',
            requireCommitSha: false,
        })
        rollbackSucceeded = verifyRes.ok
        log('Rollback verification result: ok=' + verifyRes.ok + (verifyRes.error ? ' (' + verifyRes.error + ')' : ''))
    } catch (rbErr) {
        log('ERROR during rollback: ' + (rbErr && rbErr.stack ? rbErr.stack : String(rbErr)))
        rollbackSucceeded = false
    }

    writeStateAtomic({
        active: false,
        phase: 'rolled_back',
        progress: 100,
        message: rollbackSucceeded
            ? '新版本启动验证失败，已自动安全回滚至先前可运行版本'
            : '新版本启动失败且自动回滚未能确认恢复，请检查服务端更新日志',
        error: reason,
        rollbackSucceeded,
        finishedAt: Date.now(),
    })
}

;(async () => {
    const strategy = manifest.updateStrategy || 'git'
    log('Watchdog started (updateId=' + manifest.updateId + ', mode=' + manifest.mode + ', strategy=' + strategy + ', oldPid=' + manifest.oldPid + ')')
    let spawnedPid = 0
    let liveMutated = false

    try {
        if (manifest.canControlSupervisor && manifest.supervisor !== 'standalone') {
            log('Stopping supervised service before swap: ' + manifest.supervisor + ' ' + (manifest.supervisorUnit || manifest.pm2AppId))
            await stopSupervisorOrPid(manifest.oldPid)
        }
        const oldExited = await waitForPidExit(manifest.oldPid, 12000, 8000)
        if (!oldExited) {
            throw new Error('旧 Bridge 进程未能在预期时间内退出，为保障安全已中止切换（当前服务保持原状）')
        }
        log('Old Bridge process exited cleanly')

        // SQLite 已优雅关闭，此时执行干净文件备份
        backupSqliteDatabases()

        writeStateAtomic({
            active: true,
            phase: 'restarting',
            progress: 82,
            message: '正在替换构建产物并切换版本...',
        })

        // 任何对线上仓库、node_modules 或 build 的首次变更前立即置 liveMutated = true，
        // 确保哪怕中途失败也会进入完整回滚流程，绝不遗留半切换状态。
        liveMutated = true

        if (strategy === 'git') {
            log('Switching git working tree to ' + manifest.targetCommitSha)
            checkoutGitCommit(manifest.targetCommitSha, manifest.previousBranch)

            if (manifest.lockfileChanged) {
                log('pnpm-lock.yaml changed; running pnpm install --frozen-lockfile --offline')
                execCmd(manifest.pnpmBin, ['install', '--frozen-lockfile', '--offline'], manifest.repoRoot, 240000)
            }
        } else {
            log('Prebuilt bundle strategy: swapping build artifacts directly without git/pnpm')
        }

        log('Swapping build artifacts (preserving build/data/ and node_modules/)')
        replaceBuildArtifactsPreservingData(manifest.stagingBuildDir, manifest.buildDir)

        writeStateAtomic({
            active: true,
            phase: 'verifying',
            progress: 90,
            message: '正在启动新版本并执行健康与稳定性验证...',
        })

        const started = startSupervisorOrSpawn()
        spawnedPid = started.pid

        const verifyRes = await verifyHealth({
            spawnedPid,
            timeoutMs: manifest.healthTimeoutMs || 60000,
            stabilityChecks: manifest.stabilityChecks ?? 2,
            stabilityIntervalMs: manifest.stabilityIntervalMs ?? 2500,
            rejectBootId: manifest.oldBootId,
            expectedCommitSha: manifest.expectedCommitSha,
            requireCommitSha: true,
        })

        if (!verifyRes.ok) {
            await performRollback(verifyRes.error || '新版本健康检查失败', verifyRes.pid || spawnedPid)
            cleanupStagingAndOldBackups()
            process.exit(1)
        }

        log('Update verified successfully! New bootId=' + verifyRes.bootId + ', pid=' + verifyRes.pid)
        writeStateAtomic({
            active: false,
            phase: 'succeeded',
            progress: 100,
            message: '更新完成，新版本已通过健康与稳定性校验',
            error: '',
            rollbackSucceeded: false,
            finishedAt: Date.now(),
        })
        cleanupStagingAndOldBackups()
        process.exit(0)
    } catch (err) {
        const reason = err && err.message ? err.message : String(err)
        log('ERROR in watchdog flow: ' + (err && err.stack ? err.stack : reason))
        if (liveMutated) {
            await performRollback(reason, spawnedPid)
        } else {
            // 尚未变更线上文件，若旧进程已经退出则立即重新拉起旧进程确保零中断
            if (!isPidAlive(manifest.oldPid)) {
                log('Old process already exited before swap; restarting previous version')
                try {
                    resetSystemdFailedIfNeeded()
                    startSupervisorOrSpawn()
                } catch (restartErr) {
                    log('ERROR restarting previous version: ' + (restartErr && restartErr.message ? restartErr.message : String(restartErr)))
                }
            }
            writeStateAtomic({
                active: false,
                phase: 'failed',
                progress: 100,
                message: '更新中止，先前版本保持完整',
                error: reason,
                rollbackSucceeded: false,
                finishedAt: Date.now(),
            })
        }
        cleanupStagingAndOldBackups()
        process.exit(1)
    }
})()
`
