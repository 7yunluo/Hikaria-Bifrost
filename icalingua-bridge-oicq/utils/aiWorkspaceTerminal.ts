import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import { type AiWorkspaceManager, sanitizeWorkspaceAssistantId } from './aiWorkspaceManager'

export type AiTerminalCommandSource = 'assistant' | 'user'
export type AiTerminalCommandStatus = 'running' | 'done' | 'error' | 'timeout' | 'killed'

export type AiTerminalCommandRecord = {
    id: string
    assistantId: string
    command: string
    cwd: string
    shell: string
    source: AiTerminalCommandSource
    status: AiTerminalCommandStatus
    exitCode: number | null
    stdout: string
    stderr: string
    truncated: boolean
    startedAt: number
    finishedAt?: number
    durationMs: number
}

export type AiTerminalStateSnapshot = {
    assistantId: string
    shell: string
    availableTools: string[]
    running: boolean
    runningCommandId?: string
    records: AiTerminalCommandRecord[]
}

export type AiTerminalUpdateEvent = {
    assistantId: string
    running: boolean
    record?: AiTerminalCommandRecord
    records: AiTerminalCommandRecord[]
}

const MAX_COMMAND_CHARS = 16_000
const DEFAULT_TIMEOUT_MS = 20_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 60_000
const MAX_STDOUT_BYTES = 32 * 1024 // 32 KiB captured stdout
const MAX_STDERR_BYTES = 16 * 1024 // 16 KiB captured stderr
const MAX_RAW_OUTPUT_BYTES = 4 * 1024 * 1024 // 4 MiB runaway flood kill threshold
const MAX_HISTORY_PER_ASSISTANT = 40

const BLOCKED_COMMAND_PATTERNS: Array<{ re: RegExp; reason: string }> = [
    { re: /(?:^|[\s"'`=:(;])\/app\/data(?:\/|$|[\s"'`);&|])/i, reason: '禁止访问 Bifröst 数据目录（/app/data）' },
    { re: /(?:^|[\s"'`=:(;])\/app\/build(?:\/|$|[\s"'`);&|])/i, reason: '禁止访问 Bifröst 程序目录（/app/build）' },
    { re: /ai_config\.json/i, reason: '禁止访问 AI 密钥配置文件' },
    { re: /ai_assistant_state/i, reason: '禁止访问助手内部状态文件' },
    { re: /(?:^|[\s"'`=:(;])\/proc(?:\/|$|[\s"'`);&|])/i, reason: '禁止访问系统 /proc 目录' },
    { re: /(?:^|[\s"'`=:(;])\/sys(?:\/|$|[\s"'`);&|])/i, reason: '禁止访问系统 /sys 目录' },
    { re: /\/etc\/shadow\b/i, reason: '禁止访问系统敏感文件' },
    { re: /docker\.sock/i, reason: '禁止访问 Docker 控制套接字' },
    { re: /:\s*\(\s*\)\s*\{/, reason: '禁止执行 Fork 炸弹' },
    {
        re: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(?:\s*--no-preserve-root\s+)?\/(?:\s|$|[;&|])/i,
        reason: '禁止针对根目录执行危险删除操作',
    },
    {
        re: /\b(?:mkfs(?:\.[a-z0-9]+)?|fdisk|parted|shutdown|reboot|poweroff|halt|init\s+0)\b/i,
        reason: '禁止执行系统级危险指令',
    },
    { re: /\bdd\b[^\n]*\bof=\/dev\//i, reason: '禁止直接写入设备节点' },
    { re: /\b(?:mount|umount|chroot|nsenter|iptables|nft|docker|podman)\b/i, reason: '禁止执行特权或容器逃逸命令' },
    { re: /\bkill\s+(?:-9|-KILL|-SIGKILL)\s+(?:1|-1)\b/i, reason: '禁止终止宿主主进程' },
]

const normalizeTokenForEscapeCheck = (raw: string): string =>
    raw
        .replace(/^["'`(]+/, '')
        .replace(/["'`),;&|]+$/, '')
        .replace(/\\/g, '/')

export const validateWorkspaceCommand = (
    rawCommand: string,
    options: { workspaceRoot: string; relCwd: string; forbiddenAbsPrefixes?: string[] },
): string => {
    const command = String(rawCommand || '').trim()
    if (!command) {
        throw new Error('命令不能为空')
    }
    if (command.includes('\0')) {
        throw new Error('命令包含非法空字符')
    }
    if (command.length > MAX_COMMAND_CHARS) {
        throw new Error(`命令过长（最多 ${MAX_COMMAND_CHARS} 字符）`)
    }
    for (const rule of BLOCKED_COMMAND_PATTERNS) {
        if (rule.re.test(command)) {
            throw new Error(`安全拦截：${rule.reason}`)
        }
    }

    // Block explicit references to Bifröst parent/data directories
    const wsParent = path.dirname(path.resolve(options.workspaceRoot))
    const dataParent = path.dirname(wsParent)
    const forbiddenPrefixes = new Set<string>(
        [wsParent, dataParent, ...(options.forbiddenAbsPrefixes || [])]
            .map((p) => path.resolve(p).replace(/\\/g, '/').toLowerCase())
            .filter((p) => p.length > 4 && p !== '/tmp' && p !== '/var/tmp'),
    )
    const normalizedWsRoot = path.resolve(options.workspaceRoot).replace(/\\/g, '/').toLowerCase()
    const lowerCmd = command.replace(/\\/g, '/').toLowerCase()
    for (const prefix of forbiddenPrefixes) {
        if (prefix === normalizedWsRoot) continue
        // Allow paths inside workspaceRoot itself, reject paths directly targeting parent dirs
        const idx = lowerCmd.indexOf(prefix)
        if (idx >= 0) {
            const after = lowerCmd.slice(idx)
            if (!after.startsWith(normalizedWsRoot)) {
                throw new Error('安全拦截：禁止访问工作区之外的宿主目录')
            }
        }
    }

    // Reject relative `..` paths that escape above workspace root from current cwd depth
    const baseDepth = options.relCwd ? options.relCwd.split('/').filter(Boolean).length : 0
    const tokens = command.split(/[\s;&|()<>]+/)
    for (const rawTok of tokens) {
        const tok = normalizeTokenForEscapeCheck(rawTok)
        if (!tok || !tok.includes('..')) continue
        // Skip string-like ellipses (`...`) or numeric ranges (`1..10`)
        if (tok === '...' || (/^[^/]*\.\.[^/]*$/.test(tok) && tok !== '..')) {
            if (!tok.startsWith('../') && !tok.endsWith('/..') && tok !== '..') continue
        }
        const parts = tok.split('/').filter((s) => s.length > 0 && s !== '.')
        let depth = baseDepth
        for (const seg of parts) {
            if (seg === '..') {
                depth -= 1
                if (depth < 0) {
                    throw new Error('安全拦截：不允许通过 .. 越出助手工作区根目录')
                }
            } else {
                depth += 1
            }
        }
    }

    return command
}

type ShellSpec = {
    label: string
    executable: string
    argsFor: (command: string) => string[]
    isPosix: boolean
}

let cachedShellSpec: ShellSpec | null = null
let cachedAvailableTools: string[] | null = null

const isExecutableAvailable = (bin: string): boolean => {
    if (path.isAbsolute(bin)) {
        try {
            fs.accessSync(bin, fs.constants.X_OK)
            return true
        } catch {
            return false
        }
    }
    const probe = process.platform === 'win32' ? 'where' : 'which'
    try {
        const res = spawnSync(probe, [bin], { stdio: 'ignore', timeout: 1500, windowsHide: true })
        return res.status === 0
    } catch {
        return false
    }
}

export const resolveWorkspaceShell = (): ShellSpec => {
    if (cachedShellSpec) return cachedShellSpec
    if (process.platform !== 'win32') {
        if (isExecutableAvailable('/bin/bash')) {
            cachedShellSpec = { label: 'bash', executable: '/bin/bash', argsFor: (c) => ['-c', c], isPosix: true }
            return cachedShellSpec
        }
        if (isExecutableAvailable('bash')) {
            cachedShellSpec = { label: 'bash', executable: 'bash', argsFor: (c) => ['-c', c], isPosix: true }
            return cachedShellSpec
        }
        cachedShellSpec = { label: 'sh', executable: '/bin/sh', argsFor: (c) => ['-c', c], isPosix: true }
        return cachedShellSpec
    }
    // Windows development environment fallback (prefer Git Bash if available, else cmd.exe)
    const gitBashCandidates = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']
    for (const candidate of gitBashCandidates) {
        if (fs.existsSync(candidate)) {
            cachedShellSpec = { label: 'bash', executable: candidate, argsFor: (c) => ['-c', c], isPosix: false }
            return cachedShellSpec
        }
    }
    if (isExecutableAvailable('bash')) {
        cachedShellSpec = { label: 'bash', executable: 'bash', argsFor: (c) => ['-c', c], isPosix: false }
        return cachedShellSpec
    }
    cachedShellSpec = {
        label: 'cmd',
        executable: process.env.ComSpec || 'cmd.exe',
        argsFor: (c) => ['/d', '/s', '/c', c],
        isPosix: false,
    }
    return cachedShellSpec
}

export const detectWorkspaceTools = (): string[] => {
    if (cachedAvailableTools) return cachedAvailableTools
    const candidates = ['bash', 'sh', 'python3', 'node', 'jq', 'ffmpeg', 'curl', 'git', 'zip', 'unzip']
    const found: string[] = []
    for (const bin of candidates) {
        if (bin === 'bash' && process.platform === 'win32') {
            if (resolveWorkspaceShell().label === 'bash') found.push('bash')
            continue
        }
        if (isExecutableAvailable(bin)) {
            found.push(bin)
        }
    }
    cachedAvailableTools = found
    return found
}

const killChildTree = (child: ChildProcess, isPosix: boolean) => {
    const pid = child.pid
    if (!pid) {
        try {
            child.kill('SIGKILL')
        } catch {
            // ignore
        }
        return
    }
    if (isPosix) {
        try {
            process.kill(-pid, 'SIGKILL')
            return
        } catch {
            // fallback to direct kill
        }
    } else if (process.platform === 'win32') {
        try {
            spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
                stdio: 'ignore',
                timeout: 2000,
                windowsHide: true,
            })
            return
        } catch {
            // fallback
        }
    }
    try {
        child.kill('SIGKILL')
    } catch {
        // ignore
    }
}

export class AiWorkspaceTerminal {
    private readonly workspace: AiWorkspaceManager
    private readonly recordsByAssistant = new Map<string, AiTerminalCommandRecord[]>()
    private readonly activeProcessByAssistant = new Map<
        string,
        { record: AiTerminalCommandRecord; child: ChildProcess; isPosix: boolean; killedByUser: boolean }
    >()
    private readonly queueTailByAssistant = new Map<string, Promise<unknown>>()
    private broadcastHandler?: (event: AiTerminalUpdateEvent) => void

    constructor(workspace: AiWorkspaceManager) {
        this.workspace = workspace
    }

    setBroadcastHandler(handler?: (event: AiTerminalUpdateEvent) => void) {
        this.broadcastHandler = handler
    }

    getState(assistantId?: string): AiTerminalStateSnapshot {
        const aid = sanitizeWorkspaceAssistantId(assistantId)
        const active = this.activeProcessByAssistant.get(aid)
        const records = [...(this.recordsByAssistant.get(aid) || [])]
        return {
            assistantId: aid,
            shell: resolveWorkspaceShell().label,
            availableTools: detectWorkspaceTools(),
            running: Boolean(active),
            runningCommandId: active?.record.id,
            records,
        }
    }

    clearHistory(assistantId?: string): AiTerminalStateSnapshot {
        const aid = sanitizeWorkspaceAssistantId(assistantId)
        const active = this.activeProcessByAssistant.get(aid)
        this.recordsByAssistant.set(aid, active ? [active.record] : [])
        const snap = this.getState(aid)
        this.emitUpdate(aid, undefined)
        return snap
    }

    killRunning(assistantId?: string): boolean {
        const aid = sanitizeWorkspaceAssistantId(assistantId)
        const active = this.activeProcessByAssistant.get(aid)
        if (!active) return false
        active.killedByUser = true
        killChildTree(active.child, active.isPosix)
        return true
    }

    async exec(params: {
        assistantId?: string
        command: string
        cwd?: string
        timeoutMs?: number
        source?: AiTerminalCommandSource
    }): Promise<AiTerminalCommandRecord> {
        const aid = sanitizeWorkspaceAssistantId(params.assistantId)
        const prev = this.queueTailByAssistant.get(aid) || Promise.resolve()
        const runPromise = prev.catch(() => undefined).then(() => this.execSerialized(aid, params))
        this.queueTailByAssistant.set(aid, runPromise)
        try {
            return await runPromise
        } finally {
            if (this.queueTailByAssistant.get(aid) === runPromise) {
                this.queueTailByAssistant.delete(aid)
            }
        }
    }

    private emitUpdate(aid: string, record?: AiTerminalCommandRecord) {
        const active = this.activeProcessByAssistant.get(aid)
        this.broadcastHandler?.({
            assistantId: aid,
            running: Boolean(active),
            record: record ? { ...record } : undefined,
            records: [...(this.recordsByAssistant.get(aid) || [])],
        })
    }

    private pushRecord(aid: string, record: AiTerminalCommandRecord) {
        const list = this.recordsByAssistant.get(aid) || []
        const existingIdx = list.findIndex((r) => r.id === record.id)
        if (existingIdx >= 0) {
            list[existingIdx] = record
        } else {
            list.push(record)
        }
        if (list.length > MAX_HISTORY_PER_ASSISTANT) {
            list.splice(0, list.length - MAX_HISTORY_PER_ASSISTANT)
        }
        this.recordsByAssistant.set(aid, list)
    }

    private async execSerialized(
        aid: string,
        params: {
            command: string
            cwd?: string
            timeoutMs?: number
            source?: AiTerminalCommandSource
        },
    ): Promise<AiTerminalCommandRecord> {
        const { root, relCwd, absCwd } = this.workspace.ensureWorkspaceDirForExec(aid, params.cwd || '')
        const cleanCommand = validateWorkspaceCommand(params.command, {
            workspaceRoot: root,
            relCwd,
        })
        const shell = resolveWorkspaceShell()
        const timeoutMs = Math.min(
            MAX_TIMEOUT_MS,
            Math.max(MIN_TIMEOUT_MS, Math.round(Number(params.timeoutMs) || DEFAULT_TIMEOUT_MS)),
        )

        const tmpDir = path.join(root, '.tmp')
        if (!fs.existsSync(tmpDir)) {
            fs.mkdirSync(tmpDir, { recursive: true })
        }

        const sanitizedEnv: Record<string, string> = {
            PATH:
                process.env.PATH ||
                (process.platform === 'win32'
                    ? 'C:\\Windows\\System32;C:\\Windows'
                    : '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'),
            HOME: root,
            PWD: absCwd,
            TMPDIR: tmpDir,
            TEMP: tmpDir,
            TMP: tmpDir,
            LANG: 'C.UTF-8',
            LC_ALL: 'C.UTF-8',
            TERM: 'dumb',
            NO_COLOR: '1',
            HIKARIA_WORKSPACE: root,
        }
        if (process.platform === 'win32' && process.env.SystemRoot) {
            sanitizedEnv.SystemRoot = process.env.SystemRoot
        }

        const startedAt = Date.now()
        const record: AiTerminalCommandRecord = {
            id: `term_${startedAt}_${crypto.randomBytes(3).toString('hex')}`,
            assistantId: aid,
            command: cleanCommand,
            cwd: relCwd,
            shell: shell.label,
            source: params.source || 'assistant',
            status: 'running',
            exitCode: null,
            stdout: '',
            stderr: '',
            truncated: false,
            startedAt,
            durationMs: 0,
        }
        this.pushRecord(aid, record)
        this.emitUpdate(aid, record)

        return await new Promise<AiTerminalCommandRecord>((resolve) => {
            const stdoutChunks: Buffer[] = []
            const stderrChunks: Buffer[] = []
            let stdoutBytes = 0
            let stderrBytes = 0
            let rawTotalBytes = 0
            let stdoutTruncated = false
            let stderrTruncated = false
            let timedOut = false
            let floodKilled = false
            let settled = false

            const child = spawn(shell.executable, shell.argsFor(cleanCommand), {
                cwd: absCwd,
                env: sanitizedEnv,
                detached: shell.isPosix,
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            })

            const activeEntry = { record, child, isPosix: shell.isPosix, killedByUser: false }
            this.activeProcessByAssistant.set(aid, activeEntry)

            const timer = setTimeout(() => {
                timedOut = true
                killChildTree(child, shell.isPosix)
            }, timeoutMs)

            const appendChunk = (
                chunk: Buffer,
                targetChunks: Buffer[],
                currentBytes: number,
                maxBytes: number,
            ): { nextBytes: number; didTruncate: boolean } => {
                rawTotalBytes += chunk.length
                if (rawTotalBytes > MAX_RAW_OUTPUT_BYTES && !floodKilled) {
                    floodKilled = true
                    killChildTree(child, shell.isPosix)
                }
                if (currentBytes >= maxBytes) {
                    return { nextBytes: currentBytes, didTruncate: true }
                }
                const remaining = maxBytes - currentBytes
                if (chunk.length <= remaining) {
                    targetChunks.push(chunk)
                    return { nextBytes: currentBytes + chunk.length, didTruncate: false }
                }
                targetChunks.push(chunk.subarray(0, remaining))
                return { nextBytes: maxBytes, didTruncate: true }
            }

            child.stdout?.on('data', (chunk: Buffer) => {
                const res = appendChunk(chunk, stdoutChunks, stdoutBytes, MAX_STDOUT_BYTES)
                stdoutBytes = res.nextBytes
                if (res.didTruncate) stdoutTruncated = true
            })

            child.stderr?.on('data', (chunk: Buffer) => {
                const res = appendChunk(chunk, stderrChunks, stderrBytes, MAX_STDERR_BYTES)
                stderrBytes = res.nextBytes
                if (res.didTruncate) stderrTruncated = true
            })

            const finish = (exitCode: number | null, spawnError?: Error) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                if (this.activeProcessByAssistant.get(aid) === activeEntry) {
                    this.activeProcessByAssistant.delete(aid)
                }

                // Post-exec hygiene: prune any created symlinks & notify clients if files changed
                const hygiene = this.workspace.pruneSymlinksAndRefresh(aid)

                let stdoutText = Buffer.concat(stdoutChunks).toString('utf-8')
                let stderrText = Buffer.concat(stderrChunks).toString('utf-8')
                if (stdoutTruncated) {
                    stdoutText += '\n...[stdout 输出超过 32KB 已截断]'
                }
                if (stderrTruncated) {
                    stderrText += '\n...[stderr 输出超过 16KB 已截断]'
                }
                if (spawnError) {
                    stderrText = [stderrText, `启动终端失败：${spawnError.message}`].filter(Boolean).join('\n')
                }
                if (floodKilled) {
                    stderrText = [stderrText, '输出量超过 4MB 安全上限，进程已强制终止'].filter(Boolean).join('\n')
                }
                if (timedOut) {
                    stderrText = [stderrText, `命令执行超时（>${Math.round(timeoutMs / 1000)} 秒），已自动终止`]
                        .filter(Boolean)
                        .join('\n')
                }
                if (activeEntry.killedByUser) {
                    stderrText = [stderrText, '命令已被用户手动中止'].filter(Boolean).join('\n')
                }
                if (hygiene.removedSymlinks > 0) {
                    stderrText = [stderrText, `安全清理：已移除工作区内 ${hygiene.removedSymlinks} 个符号链接`]
                        .filter(Boolean)
                        .join('\n')
                }
                if (hygiene.quotaExceeded) {
                    stderrText = [stderrText, '警告：工作区文件数或总容量已接近/超出配额上限，请及时清理无用临时文件']
                        .filter(Boolean)
                        .join('\n')
                }

                const finishedAt = Date.now()
                const status: AiTerminalCommandStatus = activeEntry.killedByUser
                    ? 'killed'
                    : timedOut
                      ? 'timeout'
                      : spawnError || floodKilled || (exitCode !== null && exitCode !== 0)
                        ? 'error'
                        : 'done'

                const completed: AiTerminalCommandRecord = {
                    ...record,
                    status,
                    exitCode: typeof exitCode === 'number' ? exitCode : null,
                    stdout: stdoutText,
                    stderr: stderrText,
                    truncated: stdoutTruncated || stderrTruncated || floodKilled,
                    finishedAt,
                    durationMs: Math.max(0, finishedAt - startedAt),
                }
                this.pushRecord(aid, completed)
                this.emitUpdate(aid, completed)
                resolve(completed)
            }

            child.on('error', (err) => finish(null, err))
            child.on('close', (code) => finish(code))
        })
    }
}

let singletonTerminal: AiWorkspaceTerminal | null = null
let singletonTerminalWorkspace: AiWorkspaceManager | null = null

export const getAiWorkspaceTerminal = (workspace: AiWorkspaceManager): AiWorkspaceTerminal => {
    if (!singletonTerminal || singletonTerminalWorkspace !== workspace) {
        singletonTerminal = new AiWorkspaceTerminal(workspace)
        singletonTerminalWorkspace = workspace
    }
    return singletonTerminal
}

export const resetAiWorkspaceTerminal = () => {
    singletonTerminal = null
    singletonTerminalWorkspace = null
}
