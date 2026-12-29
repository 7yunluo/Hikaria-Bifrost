import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import os from 'os'

const CHUNK_SIZE = 512 * 1024
const VALID_HASH_RE = /^[a-f0-9]{64}$/i

export const isValidUploadHash = (hash: unknown): hash is string => typeof hash === 'string' && VALID_HASH_RE.test(hash)

type UploadingFile = {
    fileName: string
    filePath: string
    size: number
    uploadedOffsets: Set<number>
    fd: number | null
    lastActivity: number
    completed: boolean
    verified: boolean
    completedAt: number | null
    activeRefs: number
    deleteOnRelease: boolean
    verifyPromise?: Promise<boolean>
}

export type RequestUploadResponse = {
    allSuccess: boolean
    uploaded: number[]
    cached?: boolean
}

export type AcquiredUploadedFile = {
    filePath: string
    fileUri: string
    fileName: string
    size: number
}

export type UploadCacheOptions = {
    maxBytes?: number
    ttlMs?: number
    maxEntries?: number
    incompleteTimeoutMs?: number
}

const fileMap = new Map<string, UploadingFile>()

// 临时文件目录，可通过 setTempDir 配置
let tempDir = path.join(os.tmpdir(), 'icalingua-uploads')

const DEFAULT_INCOMPLETE_TIMEOUT_MS = 30 * 60 * 1000
const DEFAULT_COMPLETED_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_CACHE_BYTES = 512 * 1024 * 1024
const DEFAULT_MAX_CACHE_ENTRIES = 128

let incompleteTimeoutMs = DEFAULT_INCOMPLETE_TIMEOUT_MS
let completedTtlMs = DEFAULT_COMPLETED_TTL_MS
let maxCacheBytes = DEFAULT_MAX_CACHE_BYTES
let maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES

// 清理定时器
let cleanupTimer: NodeJS.Timeout | null = null

export const configureUploadCache = (opts: UploadCacheOptions) => {
    if (typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 0) {
        maxCacheBytes = opts.maxBytes
    }
    if (typeof opts.ttlMs === 'number' && Number.isFinite(opts.ttlMs) && opts.ttlMs >= 0) {
        completedTtlMs = opts.ttlMs
    }
    if (typeof opts.maxEntries === 'number' && Number.isFinite(opts.maxEntries) && opts.maxEntries >= 0) {
        maxCacheEntries = opts.maxEntries
    }
    if (
        typeof opts.incompleteTimeoutMs === 'number' &&
        Number.isFinite(opts.incompleteTimeoutMs) &&
        opts.incompleteTimeoutMs > 0
    ) {
        incompleteTimeoutMs = opts.incompleteTimeoutMs
    }
}

export const resetUploadCacheForTest = () => {
    for (const [hash, file] of fileMap.entries()) {
        removeEntryAndFile(hash, file)
    }
    incompleteTimeoutMs = DEFAULT_INCOMPLETE_TIMEOUT_MS
    completedTtlMs = DEFAULT_COMPLETED_TTL_MS
    maxCacheBytes = DEFAULT_MAX_CACHE_BYTES
    maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES
}

/**
 * 设置临时文件目录
 */
export const setTempDir = (dir: string) => {
    tempDir = dir
    ensureTempDir()
}

/**
 * 获取临时文件目录
 */
export const getTempDir = () => tempDir

/**
 * 确保临时目录存在
 */
const ensureTempDir = () => {
    if (!fs.existsSync(tempDir)) {
        fs.mkdirSync(tempDir, { recursive: true })
    }
}

const getTotalChunks = (size: number): number => {
    if (size <= 0) return 0
    return Math.ceil(size / CHUNK_SIZE)
}

const closeFdQuietly = (file: UploadingFile) => {
    if (file.fd === null) return
    try {
        fs.closeSync(file.fd)
    } catch {
        // fd may already be closed
    }
    file.fd = null
}

const unlinkQuietly = (filePath: string) => {
    try {
        fs.unlinkSync(filePath)
    } catch (e: any) {
        if (e?.code !== 'ENOENT') {
            console.error('Failed to delete uploaded file:', e)
        }
    }
}

const removeEntryAndFile = (hash: string, file: UploadingFile) => {
    closeFdQuietly(file)
    unlinkQuietly(file.filePath)
    fileMap.delete(hash)
}

const touchEntry = (hash: string, file: UploadingFile, now = Date.now()) => {
    file.lastActivity = now
    if (fileMap.get(hash) === file) {
        fileMap.delete(hash)
        fileMap.set(hash, file)
    }
}

const isDiskFileValid = (file: UploadingFile): boolean => {
    try {
        const stat = fs.statSync(file.filePath)
        return stat.isFile() && stat.size === file.size
    } catch {
        return false
    }
}

const computeFileSha256 = (filePath: string): Promise<string> =>
    new Promise((resolve, reject) => {
        const stream = fs.createReadStream(filePath)
        const hashCompute = crypto.createHash('sha256')
        stream.on('data', (chunk) => hashCompute.update(chunk))
        stream.on('end', () => resolve(hashCompute.digest('hex')))
        stream.on('error', reject)
    })

const verifyFileIntegrityOnce = (hash: string, file: UploadingFile): Promise<boolean> => {
    if (file.verified) return Promise.resolve(true)
    if (file.verifyPromise) return file.verifyPromise
    file.verifyPromise = computeFileSha256(file.filePath)
        .then((actualHash) => {
            if (fileMap.get(hash) !== file) return false
            if (actualHash === hash) {
                file.verified = true
                return true
            }
            file.verified = false
            return false
        })
        .catch((e: any) => {
            if (e?.code !== 'ENOENT' && fileMap.get(hash) === file) {
                console.error('Failed to verify file:', e)
            }
            file.verified = false
            return false
        })
        .finally(() => {
            file.verifyPromise = undefined
        })
    return file.verifyPromise
}

export const evictCompletedCacheIfNeeded = (now = Date.now(), protectedHash?: string) => {
    for (const [hash, file] of Array.from(fileMap.entries())) {
        if (!file.completed || file.activeRefs > 0) continue
        if (!isDiskFileValid(file)) {
            removeEntryAndFile(hash, file)
            continue
        }
        if (hash !== protectedHash && file.completedAt !== null && now - file.completedAt > completedTtlMs) {
            removeEntryAndFile(hash, file)
        }
    }

    let totalBytes = 0
    let completedCount = 0
    for (const file of fileMap.values()) {
        if (file.completed) {
            totalBytes += file.size
            completedCount += 1
        }
    }

    if (totalBytes <= maxCacheBytes && completedCount <= maxCacheEntries) {
        return
    }

    for (const [hash, file] of Array.from(fileMap.entries())) {
        if (totalBytes <= maxCacheBytes && completedCount <= maxCacheEntries) break
        if (!file.completed || file.activeRefs > 0 || hash === protectedHash) continue
        removeEntryAndFile(hash, file)
        totalBytes -= file.size
        completedCount -= 1
    }
}

/**
 * 启动时清理残留的临时文件
 */
export const cleanupOnStartup = () => {
    ensureTempDir()
    try {
        const files = fs.readdirSync(tempDir)
        for (const file of files) {
            if (file.startsWith('upload-')) {
                unlinkQuietly(path.join(tempDir, file))
            }
        }
    } catch (e) {
        console.error('Failed to cleanup temp directory:', e)
    }

    if (!cleanupTimer) {
        cleanupTimer = setInterval(cleanupStaleUploads, 5 * 60 * 1000)
        cleanupTimer.unref?.()
    }
}

export const stopCleanupTimer = () => {
    if (cleanupTimer) {
        clearInterval(cleanupTimer)
        cleanupTimer = null
    }
}

/**
 * 清理超时的未完成上传和过期缓存
 */
export const cleanupStaleUploads = (now = Date.now()) => {
    for (const [hash, file] of Array.from(fileMap.entries())) {
        if (file.activeRefs > 0) continue
        if (!file.completed) {
            if (now - file.lastActivity > incompleteTimeoutMs) {
                console.log('Cleaning up stale incomplete upload:', hash)
                removeEntryAndFile(hash, file)
            }
        }
    }
    evictCompletedCacheIfNeeded(now)
}

const createFreshUploadEntry = (fileName: string, hash: string, fileSize: number): RequestUploadResponse => {
    const filePath = path.join(tempDir, `upload-${hash}`)
    let fd: number | null = null
    try {
        fd = fs.openSync(filePath, 'w+')
        fs.ftruncateSync(fd, fileSize)

        const entry: UploadingFile = {
            fileName,
            filePath,
            size: fileSize,
            uploadedOffsets: new Set(),
            fd: fileSize === 0 ? null : fd,
            lastActivity: Date.now(),
            completed: fileSize === 0,
            verified: false,
            completedAt: fileSize === 0 ? Date.now() : null,
            activeRefs: 0,
            deleteOnRelease: false,
        }
        if (fileSize === 0) {
            try {
                fs.closeSync(fd)
            } catch {
                // ignore
            }
            fd = null
        }

        fileMap.set(hash, entry)
        return { allSuccess: false, uploaded: [] }
    } catch (e) {
        if (fd !== null) {
            try {
                fs.closeSync(fd)
            } catch {
                // ignore
            }
        }
        unlinkQuietly(filePath)
        console.error('Failed to create temp file:', e)
        return { allSuccess: false, uploaded: [] }
    }
}

/**
 * 请求上传文件
 */
export const requestUpload = (
    fileName: string,
    hash: string,
    fileSize: number,
    cb: (response: RequestUploadResponse) => void,
) => {
    if (!isValidUploadHash(hash) || !Number.isSafeInteger(fileSize) || fileSize < 0) {
        cb({ allSuccess: false, uploaded: [] })
        return
    }
    ensureTempDir()

    const existing = fileMap.get(hash)
    if (existing) {
        const diskValid = existing.size === fileSize && isDiskFileValid(existing)
        if (!diskValid) {
            if (existing.activeRefs === 0) {
                removeEntryAndFile(hash, existing)
                cb(createFreshUploadEntry(fileName, hash, fileSize))
                return
            }
            cb({ allSuccess: false, uploaded: [] })
            return
        }

        const now = Date.now()
        if (existing.completed && existing.completedAt !== null && now - existing.completedAt > completedTtlMs) {
            if (existing.activeRefs === 0) {
                removeEntryAndFile(hash, existing)
                cb(createFreshUploadEntry(fileName, hash, fileSize))
                return
            }
        }

        existing.fileName = fileName
        touchEntry(hash, existing, now)

        if (existing.completed && existing.verified) {
            cb({
                allSuccess: true,
                uploaded: Array.from(existing.uploadedOffsets),
                cached: true,
            })
            return
        }

        const totalChunks = getTotalChunks(existing.size)
        const allUploaded = existing.uploadedOffsets.size === totalChunks

        if (allUploaded) {
            closeFdQuietly(existing)
            existing.completed = true
            existing.completedAt = existing.completedAt ?? now
            void verifyFileIntegrityOnce(hash, existing).then((ok) => {
                if (ok) {
                    touchEntry(hash, existing)
                    evictCompletedCacheIfNeeded(Date.now(), hash)
                    cb({
                        allSuccess: true,
                        uploaded: Array.from(existing.uploadedOffsets),
                        cached: true,
                    })
                    return
                }
                if (fileMap.get(hash) === existing && existing.activeRefs === 0) {
                    removeEntryAndFile(hash, existing)
                    cb(createFreshUploadEntry(fileName, hash, fileSize))
                    return
                }
                cb({ allSuccess: false, uploaded: Array.from(existing.uploadedOffsets) })
            })
            return
        }

        cb({ allSuccess: false, uploaded: Array.from(existing.uploadedOffsets) })
        return
    }

    cb(createFreshUploadEntry(fileName, hash, fileSize))
}

/**
 * 上传文件分片
 */
export const uploadFile = (
    fileHash: string,
    offset: number,
    chunk: Buffer | Uint8Array | number[],
    chunkHash: string,
    cb: (success: boolean) => void,
) => {
    if (!isValidUploadHash(fileHash) || !Number.isSafeInteger(offset) || offset < 0) {
        cb(false)
        return
    }
    const file = fileMap.get(fileHash)
    if (!file) {
        cb(false)
        return
    }

    try {
        const chunkData = Array.isArray(chunk) ? Buffer.from(chunk) : chunk
        if (offset + chunkData.length > file.size) {
            cb(false)
            return
        }
        const actualHash = crypto.createHash('sha256').update(chunkData).digest('hex')
        if (actualHash !== chunkHash) {
            cb(false)
            return
        }

        if (file.completed && file.uploadedOffsets.has(offset)) {
            touchEntry(fileHash, file)
            cb(true)
            return
        }

        if (file.fd === null) {
            file.fd = fs.openSync(file.filePath, 'r+')
        }

        fs.writeSync(file.fd, chunkData, 0, chunkData.length, offset)
        file.uploadedOffsets.add(offset)
        const now = Date.now()
        touchEntry(fileHash, file, now)

        if (file.uploadedOffsets.size >= getTotalChunks(file.size)) {
            closeFdQuietly(file)
            file.completed = true
            file.completedAt = file.completedAt ?? now
            evictCompletedCacheIfNeeded(now, fileHash)
            void verifyFileIntegrityOnce(fileHash, file)
        }

        cb(true)
    } catch (e) {
        console.error('Failed to write chunk:', e)
        cb(false)
    }
}

/**
 * 获取并锁定已上传文件（引用计数 +1，防止发送期间被缓存淘汰或删除）
 */
export const acquireUploadedFile = (hash: string): AcquiredUploadedFile | undefined => {
    if (!isValidUploadHash(hash)) return undefined
    const file = fileMap.get(hash)
    if (!file) return undefined
    const totalChunks = getTotalChunks(file.size)
    const isComplete = file.completed || file.size === 0 || file.uploadedOffsets.size >= totalChunks
    if (!isComplete) {
        return undefined
    }
    if (!isDiskFileValid(file)) {
        if (file.activeRefs === 0) {
            removeEntryAndFile(hash, file)
        }
        return undefined
    }
    closeFdQuietly(file)
    const now = Date.now()
    file.completed = true
    file.completedAt = file.completedAt ?? now
    file.activeRefs += 1
    touchEntry(hash, file, now)
    return {
        filePath: file.filePath,
        fileUri: `file://${file.filePath}`,
        fileName: file.fileName,
        size: file.size,
    }
}

/**
 * 释放已锁定的已上传文件（引用计数 -1，不立即删除以供后续秒传复用）
 */
export const releaseUploadedFile = (hash: string): void => {
    const file = fileMap.get(hash)
    if (!file) return
    file.activeRefs = Math.max(0, file.activeRefs - 1)
    if (file.deleteOnRelease && file.activeRefs === 0) {
        removeEntryAndFile(hash, file)
        return
    }
    const now = Date.now()
    touchEntry(hash, file, now)
    evictCompletedCacheIfNeeded(now)
}

/**
 * 获取已上传文件的路径（供 onebot/milky 使用）
 */
export const getUploadedFilePath = (hash: string): string | undefined => {
    const file = fileMap.get(hash)
    if (!file || !isDiskFileValid(file)) return undefined
    return file.filePath
}

/**
 * 获取已上传文件的 file:// URI（供 milky 使用）
 */
export const getUploadedFileUri = (hash: string): string | undefined => {
    const filePath = getUploadedFilePath(hash)
    if (!filePath) return undefined
    return `file://${filePath}`
}

/**
 * 获取已上传文件的文件名
 */
export const getUploadedFileName = (hash: string): string | undefined => {
    const file = fileMap.get(hash)
    return file?.fileName
}

/**
 * 将已持久化在磁盘上的文件导入上传缓存（供定时发送等跨重启任务复用 adapter.sendMessage）
 */
export const importCompletedUploadFile = (fileName: string, hash: string, sourceFilePath: string): boolean => {
    if (!isValidUploadHash(hash)) return false
    let stat: fs.Stats
    try {
        stat = fs.statSync(sourceFilePath)
        if (!stat.isFile()) return false
    } catch {
        return false
    }
    ensureTempDir()
    const now = Date.now()
    const existing = fileMap.get(hash)
    if (existing && existing.size === stat.size && isDiskFileValid(existing)) {
        existing.fileName = fileName || existing.fileName
        existing.completed = true
        existing.verified = true
        existing.completedAt = now
        existing.deleteOnRelease = false
        touchEntry(hash, existing, now)
        return true
    }
    if (existing && existing.activeRefs === 0) {
        removeEntryAndFile(hash, existing)
    }
    const targetPath = path.join(tempDir, `upload-${hash}`)
    try {
        fs.copyFileSync(sourceFilePath, targetPath)
        const totalChunks = getTotalChunks(stat.size)
        const offsets = new Set<number>()
        for (let i = 0; i < totalChunks; i++) {
            offsets.add(i * CHUNK_SIZE)
        }
        const entry: UploadingFile = {
            fileName: fileName || path.basename(sourceFilePath),
            filePath: targetPath,
            size: stat.size,
            uploadedOffsets: offsets,
            fd: null,
            lastActivity: now,
            completed: true,
            verified: true,
            completedAt: now,
            activeRefs: 0,
            deleteOnRelease: false,
        }
        fileMap.set(hash, entry)
        return true
    } catch (e) {
        unlinkQuietly(targetPath)
        console.error('Failed to import persisted upload file:', e)
        return false
    }
}

/**
 * 显式删除已上传的文件（若正在使用则延迟到最后一个引用释放时删除）
 */
export const deleteUploadedFile = (hash: string) => {
    const file = fileMap.get(hash)
    if (!file) return
    if (file.activeRefs > 0) {
        file.deleteOnRelease = true
        return
    }
    removeEntryAndFile(hash, file)
}
