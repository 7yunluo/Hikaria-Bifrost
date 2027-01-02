import { execFile, spawn } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import zlib from 'zlib'
import type { ServerUpdateJobInfo, ServerUpdateJobPhase } from '@icalingua/types/ServerUpdate'
import type { DetectedDeployment } from './deploymentDetector'
import { generateWatchdogScriptSource, type WatchdogManifest, type WatchdogUpdateStrategy } from './watchdogScript'

const SHA_REGEX = /^[0-9a-f]{7,40}$/i
const SHA256_REGEX = /^[0-9a-f]{64}$/i
const GIT_REF_REGEX = /^[A-Za-z0-9._/-]{1,128}$/
const WINDOWS_CMD_UNSAFE_REGEX = /[\r\n"&|<>^%!]/
const DEFAULT_MIN_FREE_DISK_BYTES = 512 * 1024 * 1024
const DEFAULT_HEALTH_TIMEOUT_MS = 60_000
const STALE_LOCK_MAX_AGE_MS = 30 * 60_000
const STATE_WATCH_INTERVAL_MS = 500
const MAX_LOG_RETURN_BYTES = 64 * 1024
const DEFAULT_MAX_BUNDLE_BYTES = 128 * 1024 * 1024
const DEFAULT_MAX_EXPANDED_BYTES = 256 * 1024 * 1024
const DEFAULT_BUNDLE_TIMEOUT_MS = 60_000
const MAX_REDIRECT_HOPS = 5
const MAX_TAR_ENTRIES = 10_000

export const PRESERVED_BUILD_ENTRIES = new Set([
    'data',
    'node_modules',
    'config.yaml',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
])

const FORBIDDEN_TAR_ROOT_ENTRIES = new Set(['data', 'node_modules', '.git', 'config.yaml'])

export const REQUIRED_BUILD_ARTIFACTS = [
    'index.js',
    'dbWorker.js',
    'static/file-manager/index.html',
    'static/silkchild.js',
    'static/silkEncodeChild.js',
    'keygen.mjs',
    'package.json',
    'build-info.json',
] as const

export interface BundleFetchResponse {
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
}

export type BundleFetchFn = (
    url: string,
    init?: { headers?: Record<string, string>; signal?: AbortSignal; redirect?: 'manual' | 'follow' | 'error' },
) => Promise<BundleFetchResponse>

export interface UpdaterOptions {
    stateDir: string
    dataDir: string
    configPath: string
    userConfigPath: string | null
    storageType: string
    host: string
    port: number
    unix?: string
    healthTimeoutMs?: number
    minFreeDiskBytes?: number
    maxBundleBytes?: number
    bundleTimeoutMs?: number
    stabilityIntervalMs?: number
    stabilityChecks?: number
    stateWatchIntervalMs?: number
    getDeployment: () => DetectedDeployment
    getCurrentInfo: () => { version: string; commitSha: string; branch: string; bootId: string }
    isDatabaseUpgradeActive: () => boolean
    onJobChange?: (job: ServerUpdateJobInfo) => void
    onRequestShutdown?: (exitCode: number) => Promise<void> | void
    bundleFetchFn?: BundleFetchFn
    skipPnpmInstall?: boolean
    skipVerifyOnly?: boolean
}

export interface ApplyUpdateRequest {
    targetCommitSha?: string
    targetVersion?: string
    targetBranch?: string
    bundleUrl?: string
    bundleSha256?: string
}

export interface PersistedJobState extends ServerUpdateJobInfo {
    watchdogPid?: number
}

export const validateGitSha = (value?: string): string => {
    const trimmed = (value || '').trim()
    if (!trimmed) return ''
    if (!SHA_REGEX.test(trimmed)) {
        throw new Error(`目标提交哈希格式无效：${trimmed}`)
    }
    return trimmed
}

export const validateGitRef = (value?: string): string => {
    const trimmed = (value || '').trim()
    if (!trimmed) return ''
    if (
        !GIT_REF_REGEX.test(trimmed) ||
        trimmed.startsWith('-') ||
        trimmed.startsWith('/') ||
        trimmed.endsWith('/') ||
        trimmed.includes('..') ||
        trimmed.includes('//')
    ) {
        throw new Error(`目标分支或标签名格式无效：${trimmed}`)
    }
    return trimmed
}

/**
 * 校验目标版本展示标签：允许标准 git 标签/分支名（如 v2.27.0）或分支跟踪展示格式（如 develop@a1b2c3d）
 */
export const validateTargetVersionLabel = (value?: string): string => {
    const trimmed = (value || '').trim()
    if (!trimmed) return ''
    const atIdx = trimmed.indexOf('@')
    if (atIdx !== -1) {
        if (trimmed.indexOf('@', atIdx + 1) !== -1) {
            throw new Error(`目标版本格式无效：${trimmed}`)
        }
        const branchPart = trimmed.slice(0, atIdx)
        const shaPart = trimmed.slice(atIdx + 1)
        validateGitRef(branchPart)
        validateGitSha(shaPart)
        return trimmed
    }
    return validateGitRef(trimmed)
}

export const validateBundleDownloadUrl = (rawUrl: string | undefined, repo: string): string => {
    const trimmed = (rawUrl || '').trim()
    const expectedPrefix = `https://github.com/${repo}/releases/download/`
    if (!trimmed || !trimmed.startsWith(expectedPrefix)) {
        throw new Error(`预构建包下载地址不受信任（必须位于 ${expectedPrefix}）`)
    }
    let parsed: URL
    try {
        parsed = new URL(trimmed)
    } catch {
        throw new Error('预构建包下载地址格式无效')
    }
    if (
        parsed.protocol !== 'https:' ||
        parsed.hostname !== 'github.com' ||
        !parsed.pathname.startsWith(`/${repo}/releases/download/`) ||
        parsed.pathname.includes('..') ||
        parsed.pathname.includes('\\')
    ) {
        throw new Error(`预构建包下载地址校验失败：${trimmed}`)
    }
    return trimmed
}

export const validateSha256Hex = (rawSha: string | undefined): string => {
    const trimmed = (rawSha || '').trim().toLowerCase()
    if (!SHA256_REGEX.test(trimmed)) {
        throw new Error('预构建包 SHA-256 校验值缺失或格式无效（需为 64 位十六进制）')
    }
    return trimmed
}

export const sanitizeLogText = (raw: string): string =>
    String(raw || '')
        .replace(/(https?:\/\/[^/\s:@]+:)[^/\s@]+@/gi, '$1[REDACTED]@')
        .replace(/(gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)/gi, '[REDACTED]')
        .replace(/(Authorization\s*:\s*(?:Bearer|Basic|token)\s+)[^\s\r\n]+/gi, '$1[REDACTED]')
        .replace(/(\bBearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
        .replace(
            /((?:pubKey|privateKey|apiKey|password|secret|token|accessToken|githubToken)\s*[:=]\s*['"]?)[^\s'",}\r\n]+/gi,
            '$1[REDACTED]',
        )

const sliceTailUtf8Bytes = (text: string, maxBytes: number): string => {
    const buf = Buffer.from(text, 'utf-8')
    if (buf.length <= maxBytes) return text
    let start = buf.length - maxBytes
    // 跳过位于起始位置的 UTF-8 续字节（10xxxxxx），避免切出乱码替换字符
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
        start++
    }
    return buf.subarray(start).toString('utf-8')
}

export const copyBuildArtifactsPreservingData = (srcBuildDir: string, destBuildDir: string): void => {
    fs.mkdirSync(destBuildDir, { recursive: true })
    for (const entry of fs.readdirSync(srcBuildDir)) {
        if (PRESERVED_BUILD_ENTRIES.has(entry)) continue
        fs.cpSync(path.join(srcBuildDir, entry), path.join(destBuildDir, entry), {
            recursive: true,
            force: true,
        })
    }
}

export const replaceBuildArtifactsPreservingData = (srcBuildDir: string, destBuildDir: string): void => {
    fs.mkdirSync(destBuildDir, { recursive: true })
    for (const entry of fs.readdirSync(destBuildDir)) {
        if (PRESERVED_BUILD_ENTRIES.has(entry)) continue
        fs.rmSync(path.join(destBuildDir, entry), { recursive: true, force: true })
    }
    copyBuildArtifactsPreservingData(srcBuildDir, destBuildDir)
}

export const buildLiveNodePathEnv = (
    buildDir: string,
    cwd: string,
    baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => {
    const candidates = [
        path.join(buildDir, 'node_modules'),
        path.join(path.dirname(buildDir), 'node_modules'),
        path.join(path.dirname(path.dirname(buildDir)), 'node_modules'),
        path.join(cwd, 'node_modules'),
    ]
    const existing = new Set<string>()
    const resolved: string[] = []
    for (const candidate of candidates) {
        const abs = path.resolve(candidate)
        if (existing.has(abs)) continue
        if (fs.existsSync(abs)) {
            existing.add(abs)
            resolved.push(abs)
        }
    }
    if (baseEnv.NODE_PATH) {
        for (const item of baseEnv.NODE_PATH.split(path.delimiter)) {
            const trimmed = item.trim()
            if (trimmed && !existing.has(trimmed)) {
                existing.add(trimmed)
                resolved.push(trimmed)
            }
        }
    }
    return {
        ...baseEnv,
        ...(resolved.length ? { NODE_PATH: resolved.join(path.delimiter) } : {}),
    }
}

const readNullTerminatedUtf8 = (buf: Buffer, start: number, end: number): string => {
    let nul = buf.indexOf(0, start)
    if (nul === -1 || nul > end) nul = end
    return buf.subarray(start, nul).toString('utf-8')
}

const parseTarNumber = (buf: Buffer, start: number, end: number): number => {
    // GNU base-256 编码（大整数或特殊字段）
    if ((buf[start] & 0x80) !== 0) {
        let val = 0
        for (let i = start + 1; i < end; i++) {
            val = val * 256 + buf[i]
        }
        return val
    }
    const raw = readNullTerminatedUtf8(buf, start, end).trim()
    if (!raw) return 0
    if (!/^[0-7]+$/.test(raw)) {
        throw new Error(`tar 头部数值字段无效：${raw}`)
    }
    return Number.parseInt(raw, 8)
}

const isAllZeroBlock = (buf: Buffer, offset: number): boolean => {
    for (let i = offset; i < offset + 512; i++) {
        if (buf[i] !== 0) return false
    }
    return true
}

const verifyTarHeaderChecksum = (buf: Buffer, offset: number): void => {
    const stored = parseTarNumber(buf, offset + 148, offset + 156)
    let unsignedSum = 0
    let signedSum = 0
    for (let i = 0; i < 512; i++) {
        const b = i >= 148 && i < 156 ? 0x20 : buf[offset + i]
        unsignedSum += b
        signedSum += b < 128 ? b : b - 256
    }
    if (stored !== unsignedSum && stored !== signedSum) {
        throw new Error('tar 头部校验和无效，归档文件可能已损坏')
    }
}

const parsePaxHeader = (data: Buffer): Record<string, string> => {
    const result: Record<string, string> = {}
    let pos = 0
    while (pos < data.length) {
        const spaceIdx = data.indexOf(0x20, pos)
        if (spaceIdx === -1) break
        const lenStr = data.subarray(pos, spaceIdx).toString('ascii')
        if (!/^\d+$/.test(lenStr)) {
            throw new Error('tar PAX 扩展头长度字段无效')
        }
        const recLen = Number.parseInt(lenStr, 10)
        if (!Number.isFinite(recLen) || recLen <= 0 || spaceIdx >= pos + recLen || pos + recLen > data.length) {
            throw new Error('tar PAX 扩展头格式无效')
        }
        const record = data.subarray(spaceIdx + 1, pos + recLen).toString('utf-8')
        const eqIdx = record.indexOf('=')
        if (eqIdx > 0) {
            const key = record.slice(0, eqIdx)
            const val = record.slice(eqIdx + 1).replace(/\n$/, '')
            result[key] = val
        }
        pos += recLen
    }
    return result
}

const sanitizeAndValidateTarEntryPath = (rawPath: string, isDir: boolean, resolvedDest: string): string | null => {
    if (!rawPath) {
        throw new Error('预构建包包含空路径条目')
    }
    if (rawPath.includes('\0') || /[\x00-\x1f]/.test(rawPath)) {
        throw new Error(`预构建包包含非法控制字符路径：${rawPath}`)
    }
    if (rawPath.includes('\\')) {
        throw new Error(`预构建包包含非法反斜杠路径：${rawPath}`)
    }
    if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
        throw new Error(`预构建包包含禁止的绝对路径条目：${rawPath}`)
    }

    let cleaned = rawPath
    while (cleaned.startsWith('./')) {
        cleaned = cleaned.slice(2)
    }
    if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) {
        throw new Error(`预构建包包含禁止的绝对路径条目：${rawPath}`)
    }
    if (isDir) {
        while (cleaned.endsWith('/')) {
            cleaned = cleaned.slice(0, -1)
        }
    }
    if (!cleaned || cleaned === '.') {
        if (isDir) return null
        throw new Error(`预构建包包含非法根路径文件条目：${rawPath}`)
    }

    const segments = cleaned.split('/')
    for (const seg of segments) {
        if (!seg || seg === '.' || seg === '..') {
            throw new Error(`预构建包包含禁止的路径穿越条目：${rawPath}`)
        }
    }

    const rootSeg = segments[0].toLowerCase()
    if (FORBIDDEN_TAR_ROOT_ENTRIES.has(rootSeg)) {
        throw new Error(`预构建包包含禁止写入的目录/文件条目：${rawPath}`)
    }

    const normalizedRel = segments.join('/')
    const resolvedTarget = path.resolve(resolvedDest, normalizedRel)
    const destPrefix = resolvedDest.endsWith(path.sep) ? resolvedDest : `${resolvedDest}${path.sep}`
    if (!resolvedTarget.startsWith(destPrefix)) {
        throw new Error(`预构建包条目越界目标目录：${rawPath}`)
    }
    return normalizedRel
}

interface ValidatedTarEntry {
    type: 'dir' | 'file'
    relPath: string
    data?: Buffer
}

/**
 * 零外部命令依赖的安全 tar.gz 预检与解压：
 * Pass 1 在内存中完整校验全部条目（拒绝路径穿越 ..、绝对路径、符号/硬链接、设备节点与 data/ 条目）；
 * 仅在全部条目通过安全审计后，Pass 2 才写入目标目录。
 */
export const extractTarGzSafely = (
    archivePath: string,
    destDir: string,
    options: { maxCompressedBytes?: number; maxExpandedBytes?: number } = {},
): string[] => {
    const maxCompressed = options.maxCompressedBytes ?? DEFAULT_MAX_BUNDLE_BYTES
    const maxExpanded = options.maxExpandedBytes ?? DEFAULT_MAX_EXPANDED_BYTES
    const st = fs.statSync(archivePath)
    if (!st.isFile() || st.size === 0) {
        throw new Error('预构建包文件为空或不存在')
    }
    if (st.size > maxCompressed) {
        throw new Error(`预构建包压缩体积超过限制（${Math.round(maxCompressed / 1024 / 1024)} MiB）`)
    }

    let tarBuf: Buffer
    try {
        tarBuf = zlib.gunzipSync(fs.readFileSync(archivePath), { maxOutputLength: maxExpanded })
    } catch (err: any) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength/i.test(String(err?.message || ''))) {
            throw new Error(`预构建包解压后体积超过安全上限（${Math.round(maxExpanded / 1024 / 1024)} MiB）`)
        }
        throw new Error(`预构建包 gzip 解压失败：${err instanceof Error ? err.message : String(err)}`)
    }

    const resolvedDest = path.resolve(destDir)
    const entries: ValidatedTarEntry[] = []
    let paxNext: Record<string, string> = {}
    let gnuNextName = ''
    let totalExtractedBytes = 0
    let entryCount = 0
    let offset = 0

    // Pass 1: 全量只读审计
    while (offset + 512 <= tarBuf.length) {
        if (isAllZeroBlock(tarBuf, offset)) {
            break
        }
        verifyTarHeaderChecksum(tarBuf, offset)

        const rawHeaderName = readNullTerminatedUtf8(tarBuf, offset, offset + 100)
        const headerSize = parseTarNumber(tarBuf, offset + 124, offset + 136)
        const typeChar = tarBuf[offset + 156] === 0 ? '0' : String.fromCharCode(tarBuf[offset + 156])
        const magic = readNullTerminatedUtf8(tarBuf, offset + 257, offset + 263)
        const prefix = magic.startsWith('ustar') ? readNullTerminatedUtf8(tarBuf, offset + 345, offset + 500) : ''

        offset += 512

        let effectiveSize = headerSize
        if (paxNext.size !== undefined && typeChar !== 'x' && typeChar !== 'g' && typeChar !== 'L') {
            const parsedPaxSize = Number.parseInt(paxNext.size, 10)
            if (!Number.isFinite(parsedPaxSize) || parsedPaxSize < 0) {
                throw new Error('tar PAX size 字段无效')
            }
            effectiveSize = parsedPaxSize
        }

        const paddedSize = Math.ceil(effectiveSize / 512) * 512
        if (offset + effectiveSize > tarBuf.length || offset + paddedSize > tarBuf.length) {
            throw new Error('预构建包 tar 归档被截断或长度异常')
        }

        const dataSlice = tarBuf.subarray(offset, offset + effectiveSize)
        offset += paddedSize

        if (typeChar === 'x') {
            paxNext = { ...paxNext, ...parsePaxHeader(dataSlice) }
            continue
        }
        if (typeChar === 'g') {
            // 仅校验语法，不允许全局 PAX 覆盖条目路径
            parsePaxHeader(dataSlice)
            continue
        }
        if (typeChar === 'L') {
            gnuNextName = readNullTerminatedUtf8(dataSlice, 0, dataSlice.length)
            continue
        }
        if (typeChar === 'K') {
            throw new Error('预构建包包含禁止的链接条目（GNU LongLink）')
        }

        const combinedDefaultName = prefix ? `${prefix}/${rawHeaderName}` : rawHeaderName
        const rawPath = paxNext.path || gnuNextName || combinedDefaultName
        paxNext = {}
        gnuNextName = ''

        if (typeChar === '1') {
            throw new Error(`预构建包包含禁止的硬链接条目：${rawPath}`)
        }
        if (typeChar === '2') {
            throw new Error(`预构建包包含禁止的符号链接条目：${rawPath}`)
        }
        if (typeChar !== '0' && typeChar !== '5') {
            throw new Error(`预构建包包含不支持的特殊 tar 条目类型（${typeChar}）：${rawPath}`)
        }

        entryCount++
        if (entryCount > MAX_TAR_ENTRIES) {
            throw new Error(`预构建包条目数超过安全上限（${MAX_TAR_ENTRIES}）`)
        }

        const isDir = typeChar === '5'
        const normalizedRel = sanitizeAndValidateTarEntryPath(rawPath, isDir, resolvedDest)
        if (!normalizedRel) continue

        if (isDir) {
            entries.push({ type: 'dir', relPath: normalizedRel })
        } else {
            totalExtractedBytes += effectiveSize
            if (totalExtractedBytes > maxExpanded) {
                throw new Error(`预构建包总文件大小超过安全上限（${Math.round(maxExpanded / 1024 / 1024)} MiB）`)
            }
            entries.push({ type: 'file', relPath: normalizedRel, data: dataSlice })
        }
    }

    const fileEntries = entries.filter((e) => e.type === 'file')
    if (fileEntries.length === 0) {
        throw new Error('预构建包归档内未包含任何有效文件')
    }

    // Pass 2: 安全写入目标目录
    fs.mkdirSync(resolvedDest, { recursive: true })
    const extractedFiles: string[] = []
    for (const entry of entries) {
        const targetPath = path.resolve(resolvedDest, entry.relPath)
        if (entry.type === 'dir') {
            fs.mkdirSync(targetPath, { recursive: true })
        } else {
            fs.mkdirSync(path.dirname(targetPath), { recursive: true })
            fs.writeFileSync(targetPath, entry.data!)
            extractedFiles.push(entry.relPath)
        }
    }
    return extractedFiles
}

const fileSha256 = (filePath: string): string => {
    if (!fs.existsSync(filePath)) return ''
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

export const isSameCommitSha = (a?: string, b?: string): boolean => {
    const left = (a || '').trim().toLowerCase()
    const right = (b || '').trim().toLowerCase()
    if (!left || !right) return false
    if (left === right) return true
    if (left.length >= 7 && right.startsWith(left)) return true
    if (right.length >= 7 && left.startsWith(right)) return true
    return false
}

const isPidAlive = (pid: number): boolean => {
    if (!pid || pid <= 0) return false
    try {
        process.kill(pid, 0)
        return true
    } catch (err: any) {
        return err?.code === 'EPERM'
    }
}

const runExecNoShell = (
    bin: string,
    args: string[],
    options: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; stderr: string }> =>
    new Promise((resolve, reject) => {
        const timeout = options.timeoutMs ?? 300_000
        const execOpts = {
            cwd: options.cwd,
            env: options.env ?? process.env,
            timeout,
            maxBuffer: 16 * 1024 * 1024,
            windowsHide: true,
        }

        // Windows 下 .cmd/.bat 经由 ComSpec 调用前严格拒绝任何 shell 元字符，绝不拼接不受信任字符
        if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
            if (WINDOWS_CMD_UNSAFE_REGEX.test(bin) || args.some((arg) => WINDOWS_CMD_UNSAFE_REGEX.test(arg))) {
                reject(new Error(`拒绝执行包含不安全字符的 Windows 命令参数：${bin}`))
                return
            }
            const comspec = process.env.ComSpec || 'cmd.exe'
            const cmdLine = [bin, ...args].map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(' ')
            execFile(comspec, ['/d', '/s', '/c', cmdLine], execOpts, (err, stdout, stderr) => {
                if (err) {
                    const detail = [stderr, stdout, err.message].filter(Boolean).join('\n').trim()
                    reject(new Error(detail || `${bin} exited with error`))
                    return
                }
                resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
            })
            return
        }

        execFile(bin, args, execOpts, (err, stdout, stderr) => {
            if (err) {
                const detail = [stderr, stdout, err.message].filter(Boolean).join('\n').trim()
                reject(new Error(detail || `${bin} exited with error`))
                return
            }
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
        })
    })

export const emptyJobInfo = (): ServerUpdateJobInfo => ({
    updateId: '',
    active: false,
    phase: 'idle',
    progress: 0,
    message: '',
    targetVersion: '',
    targetCommitSha: '',
    previousVersion: '',
    previousCommitSha: '',
    startedAt: 0,
    finishedAt: 0,
    error: '',
    rollbackSucceeded: false,
    logAvailable: false,
})

const buildLocalPingTarget = (
    host: string,
    port: number,
    unix?: string,
): { pingUrl: string; pingUnixSocket: string } => {
    if (unix && unix.trim()) {
        return { pingUrl: 'http://localhost/ping', pingUnixSocket: unix.trim() }
    }
    const cleanHost = (host || '127.0.0.1').trim()
    let connectHost = cleanHost
    if (!cleanHost || cleanHost === '0.0.0.0' || cleanHost === '*') {
        connectHost = '127.0.0.1'
    } else if (cleanHost === '::' || cleanHost === '[::]') {
        connectHost = '[::1]'
    } else if (cleanHost.includes(':') && !cleanHost.startsWith('[')) {
        connectHost = `[${cleanHost}]`
    }
    return { pingUrl: `http://${connectHost}:${port || 6789}/ping`, pingUnixSocket: '' }
}

const stripInternalFields = (persisted: Partial<PersistedJobState>, logExists: boolean): ServerUpdateJobInfo => ({
    ...emptyJobInfo(),
    updateId: typeof persisted.updateId === 'string' ? persisted.updateId : '',
    active: persisted.active === true,
    phase: (persisted.phase || 'idle') as ServerUpdateJobPhase,
    progress: typeof persisted.progress === 'number' && Number.isFinite(persisted.progress) ? persisted.progress : 0,
    message: typeof persisted.message === 'string' ? persisted.message : '',
    targetVersion: typeof persisted.targetVersion === 'string' ? persisted.targetVersion : '',
    targetCommitSha: typeof persisted.targetCommitSha === 'string' ? persisted.targetCommitSha : '',
    previousVersion: typeof persisted.previousVersion === 'string' ? persisted.previousVersion : '',
    previousCommitSha: typeof persisted.previousCommitSha === 'string' ? persisted.previousCommitSha : '',
    startedAt:
        typeof persisted.startedAt === 'number' && Number.isFinite(persisted.startedAt) ? persisted.startedAt : 0,
    finishedAt:
        typeof persisted.finishedAt === 'number' && Number.isFinite(persisted.finishedAt) ? persisted.finishedAt : 0,
    error: typeof persisted.error === 'string' ? persisted.error : '',
    rollbackSucceeded: persisted.rollbackSucceeded === true,
    logAvailable: logExists,
})

export class ServerUpdater {
    private readonly options: UpdaterOptions
    private readonly statePath: string
    private readonly lockPath: string
    private readonly logsDir: string
    private readonly stagingRoot: string
    private readonly backupsRoot: string
    private readonly watchdogPath: string

    private job: ServerUpdateJobInfo = emptyJobInfo()
    private runningPromise: Promise<void> | null = null
    private stateWatchTimer: NodeJS.Timeout | null = null
    private stopped = false

    constructor(options: UpdaterOptions) {
        this.options = options
        const stateDir = path.resolve(options.stateDir)
        this.statePath = path.join(stateDir, 'state.json')
        this.lockPath = path.join(stateDir, 'update.lock')
        this.logsDir = path.join(stateDir, 'logs')
        this.stagingRoot = path.join(stateDir, 'staging')
        this.backupsRoot = path.join(stateDir, 'backups')
        this.watchdogPath = path.join(stateDir, 'watchdog.cjs')
        this.reconcileStateOnStartup()
    }

    stop(): void {
        this.stopped = true
        this.stopStateWatch()
    }

    private stopStateWatch(): void {
        if (this.stateWatchTimer) {
            clearInterval(this.stateWatchTimer)
            this.stateWatchTimer = null
        }
    }

    private ensureStateWatch(): void {
        if (this.stopped || this.runningPromise || !this.job.active || this.stateWatchTimer) return
        const intervalMs = Math.max(50, this.options.stateWatchIntervalMs ?? STATE_WATCH_INTERVAL_MS)
        this.stateWatchTimer = setInterval(() => {
            if (this.stopped || this.runningPromise) {
                this.stopStateWatch()
                return
            }
            this.refreshStateFromDisk(true)
            if (!this.job.active) {
                this.stopStateWatch()
            }
        }, intervalMs)
        this.stateWatchTimer.unref?.()
    }

    /**
     * 同步读取 watchdog 更新后的 state.json，解决新进程在看门狗稳定性观察期内启动后
     * 永远卡在 verifying/active=true 的问题。
     */
    private refreshStateFromDisk(notifyOnChange: boolean): void {
        if (this.runningPromise) return
        if (!fs.existsSync(this.statePath)) {
            this.stopStateWatch()
            return
        }
        try {
            const persisted = JSON.parse(fs.readFileSync(this.statePath, 'utf-8')) as Partial<PersistedJobState>
            const logExists = Boolean(persisted.updateId) && fs.existsSync(this.getLogPath(String(persisted.updateId)))
            const loaded = stripInternalFields(persisted, logExists)
            const watchdogAlive = typeof persisted.watchdogPid === 'number' && isPidAlive(persisted.watchdogPid)
            let needPersist = false

            if (loaded.active && !watchdogAlive) {
                const current = this.options.getCurrentInfo()
                if (isSameCommitSha(loaded.targetCommitSha, current.commitSha)) {
                    loaded.active = false
                    loaded.phase = 'succeeded'
                    loaded.progress = 100
                    loaded.message = '更新完成，新版本已正常运行'
                    loaded.finishedAt = loaded.finishedAt || Date.now()
                } else {
                    loaded.active = false
                    loaded.phase = 'failed'
                    loaded.progress = 100
                    loaded.message = '上次更新未能完成（看门狗进程已结束），当前服务端保持可用'
                    loaded.error = loaded.error || '看门狗进程意外退出'
                    loaded.finishedAt = loaded.finishedAt || Date.now()
                }
                needPersist = true
                this.clearStaleLockIfDead()
            }

            const prevSerialized = JSON.stringify(this.job)
            this.job = loaded
            if (needPersist) {
                this.persistJobState()
            }
            if (!this.job.active) {
                this.stopStateWatch()
            } else {
                this.ensureStateWatch()
            }
            if (notifyOnChange && JSON.stringify(this.job) !== prevSerialized) {
                this.options.onJobChange?.(this.getJobInfo())
            }
        } catch {
            // 忽略并发写半成品，等待下一次刷新
        }
    }

    getJobInfo(): ServerUpdateJobInfo {
        if (!this.runningPromise) {
            this.refreshStateFromDisk(true)
        }
        return { ...this.job }
    }

    private getLogPath(updateId: string): string {
        const safeId = updateId.replace(/[^A-Za-z0-9_-]/g, '')
        return path.join(this.logsDir, `${safeId}.log`)
    }

    private appendLog(updateId: string, line: string): void {
        if (!updateId) return
        try {
            fs.mkdirSync(this.logsDir, { recursive: true })
            const formatted = `[${new Date().toISOString()}] ${sanitizeLogText(line)}\n`
            fs.appendFileSync(this.getLogPath(updateId), formatted, 'utf-8')
        } catch {
            // 日志写入失败不应阻塞主流程
        }
    }

    private persistJobState(watchdogPid?: number): void {
        try {
            fs.mkdirSync(path.dirname(this.statePath), { recursive: true })
            const payload: PersistedJobState = {
                ...this.job,
                ...(watchdogPid ? { watchdogPid } : {}),
            }
            const tmp = `${this.statePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
            fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8')
            fs.renameSync(tmp, this.statePath)
        } catch (err) {
            console.warn(
                '[serverUpdate] failed to persist state.json:',
                err instanceof Error ? err.message : String(err),
            )
        }
    }

    private setJobPhase(
        phase: ServerUpdateJobPhase,
        progress: number,
        message: string,
        extra: Partial<ServerUpdateJobInfo> = {},
    ): void {
        const terminal = phase === 'idle' || phase === 'succeeded' || phase === 'failed' || phase === 'rolled_back'
        this.job = {
            ...this.job,
            phase,
            progress,
            message,
            active: !terminal,
            ...extra,
        }
        if (this.job.updateId) {
            this.appendLog(
                this.job.updateId,
                `[${phase} ${progress}%] ${message}${extra.error ? ` | ${extra.error}` : ''}`,
            )
        }
        this.persistJobState()
        this.options.onJobChange?.(this.getJobInfo())
    }

    private reconcileStateOnStartup(): void {
        this.refreshStateFromDisk(false)
        this.clearStaleLockIfDead()
        if (this.job.active) {
            this.ensureStateWatch()
        }
    }

    private clearStaleLockIfDead(): boolean {
        if (!fs.existsSync(this.lockPath)) return true
        try {
            const raw = JSON.parse(fs.readFileSync(this.lockPath, 'utf-8')) as {
                pid?: number
                watchdogPid?: number
                startedAt?: number
            }
            const mainAlive = typeof raw.pid === 'number' && isPidAlive(raw.pid)
            const wdAlive = typeof raw.watchdogPid === 'number' && isPidAlive(raw.watchdogPid)
            const age = Date.now() - Number(raw.startedAt || 0)
            if (!mainAlive && !wdAlive) {
                fs.rmSync(this.lockPath, { force: true })
                return true
            }
            if (age > STALE_LOCK_MAX_AGE_MS && !wdAlive) {
                fs.rmSync(this.lockPath, { force: true })
                return true
            }
            return false
        } catch {
            fs.rmSync(this.lockPath, { force: true })
            return true
        }
    }

    private acquireLock(updateId: string): void {
        fs.mkdirSync(path.dirname(this.lockPath), { recursive: true })
        const payload = JSON.stringify({ pid: process.pid, updateId, startedAt: Date.now() })
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const fd = fs.openSync(this.lockPath, 'wx', 0o600)
                try {
                    fs.writeFileSync(fd, payload, 'utf-8')
                } finally {
                    fs.closeSync(fd)
                }
                return
            } catch (err: any) {
                if (err?.code === 'EEXIST' && attempt === 0 && this.clearStaleLockIfDead()) {
                    continue
                }
                throw new Error('已有服务端更新任务正在执行中，请等待其完成')
            }
        }
    }

    private updateLockWithWatchdog(updateId: string, watchdogPid: number): void {
        try {
            fs.writeFileSync(
                this.lockPath,
                JSON.stringify({ pid: process.pid, watchdogPid, updateId, startedAt: Date.now() }),
                'utf-8',
            )
        } catch {
            // ignore
        }
    }

    private releaseLock(): void {
        try {
            if (fs.existsSync(this.lockPath)) fs.rmSync(this.lockPath, { force: true })
        } catch {
            // ignore
        }
    }

    getLog(updateId?: string, maxLines = 200): { ok: boolean; updateId: string; log: string; error?: string } {
        const clampedLines = Math.min(1000, Math.max(10, Math.round(Number(maxLines) || 200)))
        let targetId = (updateId || this.job.updateId || '').trim()
        if (!targetId && fs.existsSync(this.logsDir)) {
            const files = fs
                .readdirSync(this.logsDir)
                .filter((f) => f.endsWith('.log'))
                .map((f) => ({
                    id: f.slice(0, -4),
                    mtime: fs.statSync(path.join(this.logsDir, f)).mtimeMs,
                }))
                .sort((a, b) => b.mtime - a.mtime)
            if (files[0]) targetId = files[0].id
        }
        if (!targetId) {
            return { ok: true, updateId: '', log: '' }
        }
        const logPath = this.getLogPath(targetId)
        if (!fs.existsSync(logPath)) {
            return { ok: false, updateId: targetId, log: '', error: '未找到对应的更新日志文件' }
        }
        try {
            const raw = fs.readFileSync(logPath, 'utf-8')
            const lines = raw.split(/\r?\n/)
            const tail = lines.slice(-clampedLines).join('\n')
            const sanitized = sanitizeLogText(tail)
            const bounded = sliceTailUtf8Bytes(sanitized, MAX_LOG_RETURN_BYTES)
            return {
                ok: true,
                updateId: targetId,
                log: bounded,
            }
        } catch (err) {
            return {
                ok: false,
                updateId: targetId,
                log: '',
                error: err instanceof Error ? err.message : String(err),
            }
        }
    }

    async startUpdate(req: ApplyUpdateRequest = {}): Promise<{ ok: boolean; updateId?: string; error?: string }> {
        if (!this.runningPromise) {
            this.refreshStateFromDisk(true)
        }
        if (this.runningPromise || this.job.active) {
            return { ok: false, error: '当前已有更新任务正在执行，请勿重复触发' }
        }

        const deployment = this.options.getDeployment()
        if (!deployment.info.canSelfUpdate) {
            return {
                ok: false,
                error: deployment.info.cantUpdateReason || '当前部署方式不支持一键自更新',
            }
        }

        let strategy: WatchdogUpdateStrategy
        if (deployment.info.mode === 'git_source') {
            if (!deployment.repoRoot || !deployment.bridgeDir || !deployment.buildDir) {
                return { ok: false, error: '未检测到有效的 Git 仓库与构建目录，已中止更新' }
            }
            strategy = 'git'
        } else if (deployment.info.mode === 'prebuilt_bundle') {
            if (!deployment.buildDir) {
                return { ok: false, error: '未检测到有效的预构建目录，已中止更新' }
            }
            strategy = 'bundle'
        } else {
            return { ok: false, error: deployment.info.cantUpdateReason || '当前部署方式不支持一键自更新' }
        }

        if (this.options.isDatabaseUpgradeActive()) {
            return { ok: false, error: '当前正在执行数据库结构升级，请等待升级完成后再更新服务端' }
        }

        let validatedSha = ''
        let validatedVersion = ''
        let validatedBranch = ''
        let validatedBundleUrl = ''
        let validatedBundleSha256 = ''
        try {
            if (req.targetCommitSha) validatedSha = validateGitSha(req.targetCommitSha)
            if (req.targetVersion) validatedVersion = validateTargetVersionLabel(req.targetVersion)
            if (req.targetBranch) validatedBranch = validateGitRef(req.targetBranch)
            if (strategy === 'bundle') {
                if (!req.bundleUrl || !req.bundleSha256) {
                    return {
                        ok: false,
                        error: '未获取到已校验的 Nightly 预构建包地址或 SHA-256，请先在「自动」通道执行检查更新后重试',
                    }
                }
                validatedBundleUrl = validateBundleDownloadUrl(req.bundleUrl, deployment.info.repo)
                validatedBundleSha256 = validateSha256Hex(req.bundleSha256)
            }
        } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }

        const updateId = `upd_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`
        try {
            this.acquireLock(updateId)
        } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }

        this.stopStateWatch()
        const current = this.options.getCurrentInfo()
        this.job = {
            updateId,
            active: true,
            phase: 'preflight',
            progress: 5,
            message: '正在执行更新前置安全检查...',
            targetVersion: validatedVersion || (validatedSha ? validatedSha.slice(0, 7) : ''),
            targetCommitSha: validatedSha,
            previousVersion: current.version,
            previousCommitSha: current.commitSha,
            startedAt: Date.now(),
            finishedAt: 0,
            error: '',
            rollbackSucceeded: false,
            logAvailable: true,
        }
        this.persistJobState()
        this.options.onJobChange?.(this.getJobInfo())

        const run = this.executePipeline(updateId, strategy, deployment, {
            targetCommitSha: validatedSha,
            targetVersion: validatedVersion,
            targetBranch: validatedBranch,
            bundleUrl: validatedBundleUrl,
            bundleSha256: validatedBundleSha256,
        }).finally(() => {
            if (this.runningPromise === run) this.runningPromise = null
        })
        this.runningPromise = run

        return { ok: true, updateId }
    }

    /** 供测试等待后台流水线结束 */
    waitForCompletion(): Promise<void> {
        return this.runningPromise || Promise.resolve()
    }

    private async cleanupStagingDir(
        strategy: WatchdogUpdateStrategy,
        gitBin: string,
        repoRoot: string,
        stagingDir: string,
    ): Promise<void> {
        if (!stagingDir || !fs.existsSync(stagingDir)) return
        if (strategy === 'git' && repoRoot) {
            try {
                await runExecNoShell(gitBin, ['worktree', 'remove', '--force', stagingDir], {
                    cwd: repoRoot,
                    timeoutMs: 30_000,
                })
            } catch {
                // fallback rm
            }
        }
        try {
            fs.rmSync(stagingDir, { recursive: true, force: true })
        } catch {
            // ignore
        }
        if (strategy === 'git' && repoRoot) {
            try {
                await runExecNoShell(gitBin, ['worktree', 'prune'], { cwd: repoRoot, timeoutMs: 15_000 })
            } catch {
                // ignore
            }
        }
    }

    private async downloadAndVerifyBundle(
        updateId: string,
        bundleUrl: string,
        expectedSha256: string,
        destArchivePath: string,
    ): Promise<{ sizeBytes: number; sha256: string }> {
        const maxBytes = this.options.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES
        const timeoutMs = this.options.bundleTimeoutMs ?? DEFAULT_BUNDLE_TIMEOUT_MS
        const fetchFn: BundleFetchFn =
            this.options.bundleFetchFn || ((url, init) => fetch(url, init) as unknown as Promise<BundleFetchResponse>)

        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        timer.unref?.()

        fs.mkdirSync(path.dirname(destArchivePath), { recursive: true })
        let fd: number | null = null
        let totalBytes = 0
        const hash = crypto.createHash('sha256')

        try {
            let currentUrl = bundleUrl
            let res: BundleFetchResponse | null = null

            for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
                // 显式手动跟踪重定向（最多 5 跳），强制 HTTPS 且绝不发送/透传 Authorization
                const hopRes = await fetchFn(currentUrl, {
                    headers: {
                        'User-Agent': 'Hikaria-Bifrost-Updater',
                        Accept: 'application/octet-stream',
                    },
                    signal: controller.signal,
                    redirect: 'manual',
                })

                if (
                    hopRes.status === 301 ||
                    hopRes.status === 302 ||
                    hopRes.status === 303 ||
                    hopRes.status === 307 ||
                    hopRes.status === 308
                ) {
                    const hopBody = hopRes.body as any
                    if (hopBody && typeof hopBody.cancel === 'function') {
                        void Promise.resolve(hopBody.cancel()).catch(() => {})
                    }
                    if (hop === MAX_REDIRECT_HOPS) {
                        throw new Error(`预构建包下载重定向次数超过安全上限（${MAX_REDIRECT_HOPS} 次）`)
                    }
                    const location = hopRes.headers.get('location')?.trim()
                    if (!location) {
                        throw new Error('预构建包下载重定向响应缺少 Location 头')
                    }
                    let nextUrl: URL
                    try {
                        nextUrl = new URL(location, currentUrl)
                    } catch {
                        throw new Error('预构建包下载重定向目标 URL 格式无效')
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

                res = hopRes
                break
            }

            if (!res) {
                throw new Error(`预构建包下载重定向次数超过安全上限（${MAX_REDIRECT_HOPS} 次）`)
            }

            if (res.status < 200 || res.status >= 300) {
                throw new Error(`下载 Nightly 预构建包失败（HTTP ${res.status}）`)
            }

            const contentLengthRaw = res.headers.get('content-length')
            const contentLength = contentLengthRaw ? Number(contentLengthRaw) : 0
            if (Number.isFinite(contentLength) && contentLength > maxBytes) {
                throw new Error(
                    `预构建包声明体积（${Math.round(contentLength / 1024 / 1024)} MiB）超过安全上限（${Math.round(maxBytes / 1024 / 1024)} MiB）`,
                )
            }

            fd = fs.openSync(destArchivePath, 'w', 0o600)
            const writeChunk = (chunk: Uint8Array) => {
                if (!chunk.byteLength) return
                totalBytes += chunk.byteLength
                if (totalBytes > maxBytes) {
                    throw new Error(`预构建包下载体积超过安全上限（${Math.round(maxBytes / 1024 / 1024)} MiB）`)
                }
                const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                hash.update(buf)
                fs.writeSync(fd!, buf)
            }

            const body = res.body as any
            if (body && typeof body.getReader === 'function') {
                const reader = body.getReader()
                try {
                    while (true) {
                        const { done, value } = await reader.read()
                        if (done) break
                        if (value) writeChunk(value)
                    }
                } finally {
                    reader.releaseLock?.()
                }
            } else if (body && typeof body[Symbol.asyncIterator] === 'function') {
                for await (const chunk of body as AsyncIterable<Uint8Array>) {
                    writeChunk(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk))
                }
            } else if (typeof res.arrayBuffer === 'function') {
                const ab = await res.arrayBuffer()
                writeChunk(new Uint8Array(ab))
            } else {
                throw new Error('预构建包响应体不可读取')
            }

            fs.closeSync(fd)
            fd = null

            if (totalBytes === 0) {
                throw new Error('下载的预构建包内容为空')
            }

            const actualSha256 = hash.digest('hex').toLowerCase()
            this.appendLog(updateId, `Downloaded bundle (${totalBytes} bytes, sha256=${actualSha256})`)
            if (actualSha256 !== expectedSha256.toLowerCase()) {
                throw new Error(
                    `预构建包 SHA-256 校验失败（期望 ${expectedSha256.toLowerCase()}，实际 ${actualSha256}），已拒绝应用`,
                )
            }

            return { sizeBytes: totalBytes, sha256: actualSha256 }
        } catch (err) {
            if (fd !== null) {
                try {
                    fs.closeSync(fd)
                } catch {
                    // ignore
                }
            }
            try {
                if (fs.existsSync(destArchivePath)) fs.rmSync(destArchivePath, { force: true })
            } catch {
                // ignore
            }
            if (err instanceof Error && err.name === 'AbortError') {
                throw new Error(`下载 Nightly 预构建包超时（${Math.round(timeoutMs / 1000)} 秒）`)
            }
            throw err
        } finally {
            clearTimeout(timer)
        }
    }

    private spawnDetachedWatchdog(
        updateId: string,
        deployment: DetectedDeployment,
        manifestPath: string,
    ): { pid: number } {
        const stateDir = path.resolve(this.options.stateDir)
        const env = { ...process.env, ICALINGUA_UPDATE_WATCHDOG: '1' }

        const isSystemd =
            deployment.info.supervisor === 'systemd_user' || deployment.info.supervisor === 'systemd_system'
        const needsExternalScope =
            isSystemd && deployment.systemdKillMode !== 'process' && deployment.systemdKillMode !== 'none'

        if (needsExternalScope) {
            // 使用 systemd-run --scope 将 watchdog.cjs 放入独立 transient .scope cgroup，
            // 防止 systemctl stop <bridge>.service 在 KillMode=control-group 下把 watchdog 自己杀掉！
            const scopeUnit = `bifrost-updater-${updateId.replace(/[^A-Za-z0-9_-]/g, '')}`
            const args = [
                ...(deployment.info.supervisor === 'systemd_user' ? ['--user'] : []),
                '--scope',
                '--quiet',
                `--unit=${scopeUnit}`,
                '--',
                process.execPath,
                this.watchdogPath,
                manifestPath,
            ]
            const child = spawn('systemd-run', args, {
                cwd: stateDir,
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
                env,
            })
            if (!child.pid) {
                throw new Error('通过 systemd-run 启动独立看门狗 scope 失败')
            }
            child.unref()
            return { pid: child.pid }
        }

        const child = spawn(process.execPath, [this.watchdogPath, manifestPath], {
            cwd: stateDir,
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env,
        })
        if (!child.pid) {
            throw new Error('启动独立看门狗进程失败')
        }
        child.unref()
        return { pid: child.pid }
    }

    private checkFreeDiskSpace(updateId: string, targetPath: string): void {
        const minDisk = this.options.minFreeDiskBytes ?? DEFAULT_MIN_FREE_DISK_BYTES
        if (typeof fs.statfsSync === 'function' && minDisk > 0) {
            const probePath = fs.existsSync(targetPath) ? targetPath : path.dirname(targetPath)
            const stats = fs.statfsSync(probePath)
            const freeBytes = Number(stats.bavail) * Number(stats.bsize)
            this.appendLog(updateId, `Free disk space: ${Math.round(freeBytes / 1024 / 1024)} MiB`)
            if (Number.isFinite(freeBytes) && freeBytes < minDisk) {
                throw new Error(
                    `可用磁盘空间不足（当前约 ${Math.round(freeBytes / 1024 / 1024)} MiB，至少需要 ${Math.round(minDisk / 1024 / 1024)} MiB）`,
                )
            }
        }
    }

    private async executePipeline(
        updateId: string,
        strategy: WatchdogUpdateStrategy,
        deployment: DetectedDeployment,
        req: {
            targetCommitSha: string
            targetVersion: string
            targetBranch: string
            bundleUrl: string
            bundleSha256: string
        },
    ): Promise<void> {
        const repoRoot = deployment.repoRoot || ''
        const buildDir = deployment.buildDir!
        const bridgeDir = deployment.bridgeDir || path.dirname(buildDir)
        const gitBin = deployment.gitBin
        const pnpmBin = deployment.pnpmBin
        const stagingDir = path.join(this.stagingRoot, updateId)
        const backupDir = path.join(this.backupsRoot, updateId)
        const backupBuildDir = path.join(backupDir, 'build-prev')
        const backupConfigDir = path.join(backupDir, 'config')
        const backupDbDir = path.join(backupDir, 'databases')
        let handedOffToWatchdog = false

        try {
            const currentInfo = this.options.getCurrentInfo()
            let previousCommitSha = currentInfo.commitSha
            let previousBranch = currentInfo.branch || 'develop'
            let targetCommitSha = req.targetCommitSha
            let stagingBuildDir = ''
            let verifyCwd = process.cwd()
            let verifyEnv: NodeJS.ProcessEnv = process.env
            let lockfileChanged = false

            if (strategy === 'git') {
                // ============ Phase 0: Preflight (git_source) ============
                this.appendLog(updateId, `Starting git_source preflight in repoRoot=${repoRoot}`)
                this.checkFreeDiskSpace(updateId, repoRoot)

                // 检查已跟踪文件是否干净，绝不强制覆盖本地未提交改动
                const dirtyStatus = await runExecNoShell(gitBin, ['status', '--porcelain', '--untracked-files=no'], {
                    cwd: repoRoot,
                    timeoutMs: 15_000,
                })
                if (dirtyStatus.stdout.trim()) {
                    const sample = dirtyStatus.stdout.trim().split(/\r?\n/).slice(0, 5).join(', ')
                    throw new Error(`检测到仓库存在未提交的本地修改，为避免数据丢失已中止更新（${sample}）`)
                }

                const prevHeadRes = await runExecNoShell(gitBin, ['rev-parse', 'HEAD'], {
                    cwd: repoRoot,
                    timeoutMs: 10_000,
                })
                previousCommitSha = prevHeadRes.stdout.trim()
                const prevBranchRes = await runExecNoShell(gitBin, ['rev-parse', '--abbrev-ref', 'HEAD'], {
                    cwd: repoRoot,
                    timeoutMs: 10_000,
                })
                const rawPrevBranch = prevBranchRes.stdout.trim()
                previousBranch = rawPrevBranch && rawPrevBranch !== 'HEAD' ? rawPrevBranch : ''
                const parsedVersionBranch = req.targetVersion.includes('@')
                    ? req.targetVersion.slice(0, req.targetVersion.indexOf('@'))
                    : ''
                const parsedVersionSha = req.targetVersion.includes('@')
                    ? req.targetVersion.slice(req.targetVersion.indexOf('@') + 1)
                    : ''
                const targetBranch = req.targetBranch || parsedVersionBranch || previousBranch || 'develop'
                this.job.previousCommitSha = previousCommitSha

                // ============ Phase 1: Fetch + Shadow Staging (git_source) ============
                this.setJobPhase('fetching', 18, `正在从远程仓库拉取最新代码（分支 ${targetBranch}）...`)
                await runExecNoShell(gitBin, ['fetch', 'origin', targetBranch, '--tags'], {
                    cwd: repoRoot,
                    timeoutMs: 120_000,
                })

                const requestedSha = req.targetCommitSha || parsedVersionSha
                if (requestedSha) {
                    const resolved = await runExecNoShell(
                        gitBin,
                        ['rev-parse', '--verify', `${requestedSha}^{commit}`],
                        {
                            cwd: repoRoot,
                            timeoutMs: 10_000,
                        },
                    )
                    targetCommitSha = resolved.stdout.trim()
                } else if (req.targetVersion && !req.targetVersion.includes('@')) {
                    const resolved = await runExecNoShell(
                        gitBin,
                        ['rev-parse', '--verify', `refs/tags/${validateGitRef(req.targetVersion)}^{commit}`],
                        {
                            cwd: repoRoot,
                            timeoutMs: 10_000,
                        },
                    )
                    targetCommitSha = resolved.stdout.trim()
                } else {
                    const resolved = await runExecNoShell(
                        gitBin,
                        ['rev-parse', '--verify', `refs/remotes/origin/${validateGitRef(targetBranch)}^{commit}`],
                        {
                            cwd: repoRoot,
                            timeoutMs: 10_000,
                        },
                    )
                    targetCommitSha = resolved.stdout.trim()
                }

                if (!SHA_REGEX.test(targetCommitSha)) {
                    throw new Error(`无法解析有效的目标提交哈希：${targetCommitSha}`)
                }
                if (isSameCommitSha(targetCommitSha, previousCommitSha)) {
                    throw new Error('当前运行版本已是目标提交，无需重复更新')
                }

                this.job.targetCommitSha = targetCommitSha
                if (!this.job.targetVersion) {
                    this.job.targetVersion = `${targetBranch}@${targetCommitSha.slice(0, 7)}`
                }

                this.setJobPhase('staging_build', 32, '正在隔离工作区中检出并构建新版本（不影响当前在线服务）...')
                fs.mkdirSync(this.stagingRoot, { recursive: true })
                try {
                    await runExecNoShell(gitBin, ['worktree', 'add', '--detach', stagingDir, targetCommitSha], {
                        cwd: repoRoot,
                        timeoutMs: 120_000,
                    })
                } catch (wtErr) {
                    this.appendLog(
                        updateId,
                        `git worktree add failed, trying shared clone fallback: ${wtErr instanceof Error ? wtErr.message : String(wtErr)}`,
                    )
                    fs.rmSync(stagingDir, { recursive: true, force: true })
                    await runExecNoShell(gitBin, ['clone', '--shared', '--no-checkout', repoRoot, stagingDir], {
                        cwd: repoRoot,
                        timeoutMs: 120_000,
                    })
                    await runExecNoShell(gitBin, ['checkout', '--detach', targetCommitSha], {
                        cwd: stagingDir,
                        timeoutMs: 60_000,
                    })
                }

                const stagingBridgeDir = path.join(stagingDir, 'icalingua-bridge-oicq')
                stagingBuildDir = path.join(stagingBridgeDir, 'build')

                if (!this.options.skipPnpmInstall) {
                    this.setJobPhase(
                        'staging_build',
                        44,
                        '正在隔离工作区中安装依赖（pnpm install --frozen-lockfile）...',
                    )
                    const installOut = await runExecNoShell(pnpmBin, ['install', '--frozen-lockfile'], {
                        cwd: stagingDir,
                        timeoutMs: 360_000,
                    })
                    if (installOut.stdout) this.appendLog(updateId, installOut.stdout.slice(-2000))
                }

                this.setJobPhase('staging_build', 58, '正在隔离工作区中编译构建新版本（node build.mjs）...')
                const buildScriptPath = path.join(stagingBridgeDir, 'build.mjs')
                const buildOut = fs.existsSync(buildScriptPath)
                    ? await runExecNoShell(process.execPath, ['build.mjs'], {
                          cwd: stagingBridgeDir,
                          timeoutMs: 180_000,
                      })
                    : await runExecNoShell(pnpmBin, ['build'], {
                          cwd: stagingBridgeDir,
                          timeoutMs: 180_000,
                      })
                if (buildOut.stdout) this.appendLog(updateId, buildOut.stdout.slice(-2000))

                const liveLockHash = fileSha256(path.join(repoRoot, 'pnpm-lock.yaml'))
                const stagingLockHash = fileSha256(path.join(stagingDir, 'pnpm-lock.yaml'))
                lockfileChanged =
                    Boolean(liveLockHash && stagingLockHash && liveLockHash !== stagingLockHash) &&
                    !this.options.skipPnpmInstall
                verifyCwd = process.cwd()
                verifyEnv = process.env
            } else {
                // ============ Phase 0: Preflight (prebuilt_bundle) ============
                this.appendLog(updateId, `Starting prebuilt_bundle preflight in buildDir=${buildDir}`)
                this.checkFreeDiskSpace(updateId, buildDir)

                if (targetCommitSha && previousCommitSha && isSameCommitSha(targetCommitSha, previousCommitSha)) {
                    throw new Error('当前运行版本已是目标提交，无需重复更新')
                }

                // ============ Phase 1: Download + SHA-256 + Safe Tar Extract ============
                this.setJobPhase('fetching', 20, '正在下载 CI Nightly 预构建包并校验 SHA-256...')
                fs.mkdirSync(stagingDir, { recursive: true })
                const archivePath = path.join(stagingDir, 'bundle.tar.gz')
                await this.downloadAndVerifyBundle(updateId, req.bundleUrl, req.bundleSha256, archivePath)

                this.setJobPhase('staging_build', 45, '正在安全审计并解压预构建包至隔离暂存目录...')
                stagingBuildDir = path.join(stagingDir, 'build')
                const extracted = extractTarGzSafely(archivePath, stagingBuildDir, {
                    maxCompressedBytes: this.options.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES,
                })
                this.appendLog(updateId, `Safely extracted ${extracted.length} files into ${stagingBuildDir}`)
                try {
                    fs.rmSync(archivePath, { force: true })
                } catch {
                    // ignore
                }

                // 读取预构建包中的 build-info.json 强制校验目标提交一致性
                const buildInfoPath = path.join(stagingBuildDir, 'build-info.json')
                if (!fs.existsSync(buildInfoPath)) {
                    throw new Error('新版本构建产物缺失关键文件：build-info.json')
                }
                let parsedMeta: { commitSha?: string; branch?: string }
                try {
                    parsedMeta = JSON.parse(fs.readFileSync(buildInfoPath, 'utf-8')) as {
                        commitSha?: string
                        branch?: string
                    }
                } catch {
                    throw new Error('预构建包内 build-info.json 解析失败')
                }
                const bundleSha = typeof parsedMeta?.commitSha === 'string' ? parsedMeta.commitSha.trim() : ''
                if (targetCommitSha) {
                    if (!bundleSha || !SHA_REGEX.test(bundleSha)) {
                        throw new Error(
                            '预构建包内 build-info.json 缺少有效的 commitSha，无法校验目标版本一致性，已中止',
                        )
                    }
                    if (!isSameCommitSha(targetCommitSha, bundleSha)) {
                        throw new Error(
                            `预构建包内 build-info.json 的 commitSha（${bundleSha.slice(0, 7)}）与目标提交（${targetCommitSha.slice(0, 7)}）不一致，已中止`,
                        )
                    }
                    targetCommitSha = bundleSha
                } else if (bundleSha && SHA_REGEX.test(bundleSha)) {
                    targetCommitSha = bundleSha
                }

                if (targetCommitSha && previousCommitSha && isSameCommitSha(targetCommitSha, previousCommitSha)) {
                    throw new Error('当前运行版本已是目标提交，无需重复更新')
                }

                this.job.targetCommitSha = targetCommitSha
                if (!this.job.targetVersion && targetCommitSha) {
                    this.job.targetVersion = `${req.targetBranch || previousBranch || 'develop'}@${targetCommitSha.slice(0, 7)}`
                }

                verifyCwd = process.cwd()
                verifyEnv = buildLiveNodePathEnv(buildDir, process.cwd(), process.env)
            }

            // ============ Smoke Test (Live still 100% untouched!) ============
            this.setJobPhase('smoke_test', 68, '正在对新构建产物执行完整性与启动自检...')
            for (const rel of REQUIRED_BUILD_ARTIFACTS) {
                const full = path.join(stagingBuildDir, rel)
                if (!fs.existsSync(full)) {
                    throw new Error(`新版本构建产物缺失关键文件：${rel}`)
                }
                const stat = fs.statSync(full)
                if (!stat.isFile() || stat.size === 0) {
                    throw new Error(`新版本构建产物异常（文件为空）：${rel}`)
                }
            }

            await runExecNoShell(process.execPath, ['--check', path.join(stagingBuildDir, 'index.js')], {
                cwd: stagingBuildDir,
                timeoutMs: 15_000,
            })
            await runExecNoShell(process.execPath, ['--check', path.join(stagingBuildDir, 'dbWorker.js')], {
                cwd: stagingBuildDir,
                timeoutMs: 15_000,
            })

            if (!this.options.skipVerifyOnly) {
                const verifyArgs = [path.join(stagingBuildDir, 'index.js'), '--verify-only']
                if (this.options.configPath && fs.existsSync(this.options.configPath)) {
                    verifyArgs.push('-c', this.options.configPath)
                }
                if (this.options.userConfigPath && fs.existsSync(this.options.userConfigPath)) {
                    verifyArgs.push('-d', this.options.userConfigPath)
                }
                const verifyOut = await runExecNoShell(process.execPath, verifyArgs, {
                    cwd: verifyCwd,
                    env: verifyEnv,
                    timeoutMs: 20_000,
                })
                this.appendLog(updateId, `verify-only output: ${verifyOut.stdout.trim()}`)
            }

            // ============ Phase 2: Pre-Switch Snapshot ============
            this.setJobPhase('backing_up', 76, '正在备份当前运行版本与关键配置文件（保留语音与数据目录）...')
            fs.mkdirSync(backupBuildDir, { recursive: true })
            fs.mkdirSync(backupConfigDir, { recursive: true })
            fs.mkdirSync(backupDbDir, { recursive: true })

            if (fs.existsSync(buildDir)) {
                copyBuildArtifactsPreservingData(buildDir, backupBuildDir)
            }
            if (this.options.configPath && fs.existsSync(this.options.configPath)) {
                fs.copyFileSync(this.options.configPath, path.join(backupConfigDir, 'config.yaml'))
            }
            if (this.options.userConfigPath && fs.existsSync(this.options.userConfigPath)) {
                fs.copyFileSync(this.options.userConfigPath, path.join(backupConfigDir, 'user_config.json'))
            }
            for (const jsonName of [
                'ai_config.json',
                'drafts.json',
                'scheduled_messages.json',
                'ai_assistant.json',
                'update_config.json',
            ]) {
                const src = path.join(this.options.dataDir, jsonName)
                if (fs.existsSync(src)) {
                    fs.copyFileSync(src, path.join(backupConfigDir, jsonName))
                }
            }

            // ============ Phase 3: Spawn Detached Watchdog & Initiate Controlled Cutover ============
            const { pingUrl, pingUnixSocket } = buildLocalPingTarget(
                this.options.host,
                this.options.port,
                this.options.unix,
            )
            const manifest: WatchdogManifest = {
                updateId,
                mode: 'stop_swap_start',
                updateStrategy: strategy,
                oldPid: process.pid,
                repoRoot,
                bridgeDir,
                buildDir,
                stagingDir,
                stagingBuildDir,
                backupDir,
                backupBuildDir,
                backupConfigDir,
                backupDbDir,
                stateDir: path.resolve(this.options.stateDir),
                statePath: this.statePath,
                lockPath: this.lockPath,
                logPath: this.getLogPath(updateId),
                configPath: this.options.configPath,
                userConfigPath: this.options.userConfigPath,
                dataDir: this.options.dataDir,
                previousCommitSha,
                previousBranch,
                previousVersion: currentInfo.version,
                targetCommitSha,
                targetVersion: this.job.targetVersion,
                lockfileChanged,
                supervisor: deployment.info.supervisor,
                supervisorUnit: deployment.info.supervisorUnit,
                canControlSupervisor: deployment.canControlSupervisor,
                systemdRestartPolicy: deployment.systemdRestartPolicy,
                pm2AppId: deployment.pm2AppId,
                execPath: process.execPath,
                execArgv: process.execArgv,
                argv: process.argv.slice(1),
                cwd: process.cwd(),
                pingUrl,
                pingUnixSocket,
                oldBootId: currentInfo.bootId,
                expectedCommitSha: targetCommitSha,
                healthTimeoutMs: this.options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
                stabilityIntervalMs: this.options.stabilityIntervalMs ?? 2500,
                stabilityChecks: this.options.stabilityChecks ?? 2,
                gitBin,
                pnpmBin,
                startedAt: this.job.startedAt,
                storageType: this.options.storageType,
            }

            fs.mkdirSync(path.dirname(this.watchdogPath), { recursive: true })
            fs.writeFileSync(this.watchdogPath, generateWatchdogScriptSource(), 'utf-8')
            const manifestPath = path.join(backupDir, 'manifest.json')
            fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8')

            this.setJobPhase('restarting', 80, '构建自检全部通过，正在移交看门狗重启并验证新版本...')

            const watchdog = this.spawnDetachedWatchdog(updateId, deployment, manifestPath)
            this.updateLockWithWatchdog(updateId, watchdog.pid)
            this.persistJobState(watchdog.pid)
            handedOffToWatchdog = true
            this.appendLog(
                updateId,
                `Watchdog spawned (PID=${watchdog.pid}, strategy=${strategy}), handing off cutover`,
            )

            // 留出短暂窗口让 restarting 广播帧刷出到已连接客户端
            await new Promise((resolve) => setTimeout(resolve, 250))

            // 若由可控 systemd / pm2 托管，交由看门狗调用 systemctl stop / pm2 stop 发送 SIGTERM，
            // 避免主进程先自退出触发 supervisor 在 stop 前瞬时拉起旧版 V1。
            const watchdogStopsService =
                deployment.canControlSupervisor &&
                (deployment.info.supervisor === 'systemd_user' ||
                    deployment.info.supervisor === 'systemd_system' ||
                    deployment.info.supervisor === 'pm2')

            if (!watchdogStopsService) {
                if (this.options.onRequestShutdown) {
                    await this.options.onRequestShutdown(0)
                } else {
                    process.exit(0)
                }
            }
        } catch (err) {
            const msg = sanitizeLogText(err instanceof Error ? err.message : String(err))
            this.appendLog(updateId, `Pipeline aborted safely before cutover: ${msg}`)
            if (!handedOffToWatchdog) {
                await this.cleanupStagingDir(strategy, gitBin, repoRoot, stagingDir)
                this.setJobPhase('failed', 100, '更新前校验或隔离构建失败，当前服务端未受任何影响', {
                    error: msg,
                    finishedAt: Date.now(),
                })
                this.releaseLock()
            }
        }
    }
}
