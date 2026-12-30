import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import type SendMessageParams from '@icalingua/types/SendMessageParams'
import type { ImageAttachment } from '@icalingua/types/SendMessageParams'
import type AtCacheItem from '@icalingua/types/AtCacheElem'
import {
    acquireUploadedFile,
    importCompletedUploadFile,
    isValidUploadHash,
    releaseUploadedFile,
} from './uploadFileManager'

export type ScheduledMessageStatus = 'pending' | 'sending' | 'failed'

export type ScheduledMediaKind = 'image' | 'audio' | 'video' | 'file' | 'mixed'

export type ScheduledReplyMessage = {
    _id: string
    content?: string
    senderId?: number
    username?: string
}

export type PersistedScheduledMedia = {
    storageFile?: string
    url?: string
    type?: string
    fid?: string
    order?: number
    summary?: string
    original?: boolean
    size?: number
}

export type PersistedScheduledFile = {
    hash: string
    storageFile: string
    type: string
    size: number
    name?: string
    asVideo?: boolean
    width?: number
    height?: number
    duration?: number
}

export type ScheduledMessageRecord = {
    id: string
    roomId: number
    scheduledAt: number
    createdAt: number
    updatedAt: number
    status: ScheduledMessageStatus
    lastError?: string | null
    content: string
    at: AtCacheItem[]
    replyMessage?: ScheduledReplyMessage | null
    sticker?: boolean
    messageType?: string
    imageSummary?: string
    media?: PersistedScheduledMedia[]
    file?: PersistedScheduledFile | null
}

export type ScheduledMediaSummary = {
    count: number
    kind: ScheduledMediaKind
    fileName?: string
    fileSize?: number
    original?: boolean
}

export type ScheduledMessageClientItem = {
    id: string
    roomId: number
    scheduledAt: number
    createdAt: number
    updatedAt: number
    status: ScheduledMessageStatus
    lastError?: string | null
    content: string
    at: AtCacheItem[]
    replyMessage?: ScheduledReplyMessage | null
    mediaSummary?: ScheduledMediaSummary | null
}

export type ScheduledMessagesSnapshot = {
    revision: number
    serverTime: number
    items: ScheduledMessageClientItem[]
}

export type ScheduledMessagesUpdateEvent =
    | {
          action: 'upsert'
          revision: number
          item: ScheduledMessageClientItem
      }
    | {
          action: 'remove'
          revision: number
          id: string
          roomId: number
          reason: 'sent' | 'cancelled'
      }

export type ScheduledMessageCreateInput = {
    roomId: number
    scheduledAt: number
    content?: string
    at?: AtCacheItem[]
    replyMessage?: ScheduledReplyMessage | null
    media?: ImageAttachment[]
    file?: SendMessageParams['file'] | null
    sticker?: boolean
    messageType?: string
    imageSummary?: string
}

export type ScheduledMessageUpdateInput = {
    id: string
    scheduledAt?: number
    content?: string
    at?: AtCacheItem[]
}

export type ScheduledMessageDispatchFn = (params: SendMessageParams) => Promise<void> | void
export type ScheduledMessageReadyFn = () => boolean
export type ScheduledMessageBroadcastFn = (event: ScheduledMessagesUpdateEvent) => void

export type ScheduledMessageManagerOptions = {
    filePath: string
    mediaDir: string
    nowFn?: () => number
    maxTimerDelayMs?: number
    offlineRetryDelayMs?: number
}

type PersistedScheduledStore = {
    version: number
    revision: number
    items: ScheduledMessageRecord[]
}

const STORE_VERSION = 1
const MAX_CONTENT_LENGTH = 16_000
const MAX_REPLY_ID_LENGTH = 256
const MAX_REPLY_CONTENT_LENGTH = 2_000
const MAX_USERNAME_LENGTH = 256
const MAX_MENTION_TEXT_LENGTH = 256
const MAX_MENTIONS_PER_MSG = 100
const MAX_SUMMARY_LENGTH = 120
const MAX_MEDIA_ITEMS_PER_MSG = 20
const MAX_SINGLE_MEDIA_BYTES = 50 * 1024 * 1024
const MAX_TOTAL_SCHEDULED = 500
const MAX_SCHEDULED_PER_ROOM = 50
const MAX_SCHEDULE_HORIZON_MS = 365 * 24 * 60 * 60 * 1000
const MIN_FUTURE_LEAD_MS = 1_000
const DEFAULT_MAX_TIMER_DELAY_MS = 30_000
const DEFAULT_OFFLINE_RETRY_DELAY_MS = 3_000

const normalizeRoomId = (raw: unknown): number => {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN
    if (!Number.isSafeInteger(n) || n === 0) {
        throw new Error('定时消息会话 ID 无效')
    }
    return n
}

const normalizeScheduledAt = (raw: unknown, now: number): number => {
    const ts = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN
    if (!Number.isFinite(ts)) {
        throw new Error('定时发送时间无效')
    }
    const floored = Math.floor(ts)
    if (floored < now + MIN_FUTURE_LEAD_MS) {
        throw new Error('定时发送时间必须晚于当前时间')
    }
    if (floored > now + MAX_SCHEDULE_HORIZON_MS) {
        throw new Error('定时发送时间不能超过 1 年')
    }
    return floored
}

const sanitizeReplyMessage = (raw: unknown): ScheduledReplyMessage | null => {
    if (!raw || typeof raw !== 'object') return null
    const obj = raw as Record<string, unknown>
    const rawId =
        typeof obj._id === 'string' ? obj._id.trim() : typeof obj.messageId === 'string' ? obj.messageId.trim() : ''
    if (!rawId) return null
    const _id = rawId.slice(0, MAX_REPLY_ID_LENGTH)
    const content =
        typeof obj.content === 'string' && obj.content.length > 0 ? obj.content.slice(0, MAX_REPLY_CONTENT_LENGTH) : ''
    const senderNum =
        typeof obj.senderId === 'number'
            ? obj.senderId
            : typeof obj.senderId === 'string'
              ? Number(obj.senderId.trim())
              : 0
    const senderId = Number.isSafeInteger(senderNum) && senderNum > 0 ? senderNum : undefined
    const username =
        typeof obj.username === 'string' && obj.username.length > 0 ? obj.username.slice(0, MAX_USERNAME_LENGTH) : ''
    return {
        _id,
        ...(content ? { content } : {}),
        ...(senderId !== undefined ? { senderId } : {}),
        ...(username ? { username } : {}),
    }
}

const sanitizeAtList = (raw: unknown, content: string): AtCacheItem[] => {
    if (!Array.isArray(raw) || raw.length === 0 || content.length === 0) return []
    const result: AtCacheItem[] = []
    const seen = new Set<string>()
    for (const item of raw) {
        if (result.length >= MAX_MENTIONS_PER_MSG) break
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        const text = typeof obj.text === 'string' ? obj.text.slice(0, MAX_MENTION_TEXT_LENGTH) : ''
        if (!text || !content.includes(text)) continue
        const rawId = obj.id
        let id: number | 'all' | null = null
        if (rawId === 'all' || obj.isAll === true) {
            id = 'all'
        } else {
            const num =
                typeof rawId === 'number'
                    ? rawId
                    : typeof rawId === 'string'
                      ? Number(rawId.trim())
                      : typeof obj.userId === 'number'
                        ? obj.userId
                        : NaN
            if (Number.isSafeInteger(num) && num > 0) {
                id = num
            }
        }
        if (id === null) continue
        const dedupKey = `${id}:${text}`
        if (seen.has(dedupKey)) continue
        seen.add(dedupKey)
        result.push({ id, text })
    }
    return result
}

const sanitizeStorageFileName = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim()
    if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
        return undefined
    }
    return trimmed
}

const parseDataUriOrRawBase64 = (raw: string): { mime?: string; buffer: Buffer } => {
    const match = /^data:([^;]+);base64,(.*)$/s.exec(raw)
    const mime = match ? match[1].trim() : undefined
    const b64 = match ? match[2] : raw
    const buffer = Buffer.from(b64, 'base64')
    if (buffer.length === 0) {
        throw new Error('附件数据为空')
    }
    if (buffer.length > MAX_SINGLE_MEDIA_BYTES) {
        throw new Error('单个定时发送附件不能超过 50MB')
    }
    return { mime, buffer }
}

const summarizeMedia = (record: ScheduledMessageRecord): ScheduledMediaSummary | null => {
    if (record.file) {
        const isVideo = Boolean(record.file.asVideo && record.file.type?.toLowerCase().startsWith('video/'))
        return {
            count: 1,
            kind: isVideo ? 'video' : 'file',
            fileName: record.file.name || undefined,
            fileSize: record.file.size,
        }
    }
    const mediaList = record.media || []
    if (mediaList.length === 0) return null
    let hasImage = false
    let hasAudio = false
    let anyOriginal = false
    for (const item of mediaList) {
        if (item.type?.toLowerCase().startsWith('audio/')) {
            hasAudio = true
        } else {
            hasImage = true
            if (item.original) anyOriginal = true
        }
    }
    const kind: ScheduledMediaKind = hasImage && hasAudio ? 'mixed' : hasAudio ? 'audio' : 'image'
    return {
        count: mediaList.length,
        kind,
        ...(anyOriginal ? { original: true } : {}),
    }
}

export const toClientItem = (record: ScheduledMessageRecord): ScheduledMessageClientItem => ({
    id: record.id,
    roomId: record.roomId,
    scheduledAt: record.scheduledAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    status: record.status,
    lastError: record.lastError ?? null,
    content: record.content,
    at: record.at.map((m) => ({ ...m })),
    replyMessage: record.replyMessage ? { ...record.replyMessage } : null,
    mediaSummary: summarizeMedia(record),
})

const sortRecords = (items: ScheduledMessageRecord[]): ScheduledMessageRecord[] =>
    items.sort((a, b) => a.scheduledAt - b.scheduledAt || a.createdAt - b.createdAt || a.id.localeCompare(b.id))

export class ScheduledMessageManager {
    private filePath: string
    private mediaDir: string
    private nowFn: () => number
    private maxTimerDelayMs: number
    private offlineRetryDelayMs: number

    private revision = 1
    private loaded = false
    private started = false
    private stopped = false
    private records = new Map<string, ScheduledMessageRecord>()
    private timer: NodeJS.Timeout | null = null
    private processingDue = false
    private opQueue: Promise<unknown> = Promise.resolve()

    private dispatchHandler: ScheduledMessageDispatchFn | null = null
    private readyHandler: ScheduledMessageReadyFn | null = null
    private broadcastHandler: ScheduledMessageBroadcastFn | null = null

    constructor(opts: ScheduledMessageManagerOptions) {
        this.filePath = path.resolve(opts.filePath)
        this.mediaDir = path.resolve(opts.mediaDir)
        this.nowFn = opts.nowFn ?? (() => Date.now())
        this.maxTimerDelayMs = opts.maxTimerDelayMs ?? DEFAULT_MAX_TIMER_DELAY_MS
        this.offlineRetryDelayMs = opts.offlineRetryDelayMs ?? DEFAULT_OFFLINE_RETRY_DELAY_MS
    }

    configurePaths(filePath?: string, mediaDir?: string): void {
        let changed = false
        if (filePath?.trim()) {
            const resolved = path.resolve(filePath.trim())
            if (resolved !== this.filePath) {
                this.filePath = resolved
                changed = true
            }
        }
        if (mediaDir?.trim()) {
            const resolved = path.resolve(mediaDir.trim())
            if (resolved !== this.mediaDir) {
                this.mediaDir = resolved
                changed = true
            }
        }
        if (changed) {
            this.loaded = false
            this.records.clear()
        }
    }

    setHandlers(handlers: {
        dispatch?: ScheduledMessageDispatchFn | null
        isReady?: ScheduledMessageReadyFn | null
        broadcast?: ScheduledMessageBroadcastFn | null
    }): void {
        if (handlers.dispatch !== undefined) this.dispatchHandler = handlers.dispatch
        if (handlers.isReady !== undefined) this.readyHandler = handlers.isReady
        if (handlers.broadcast !== undefined) this.broadcastHandler = handlers.broadcast
    }

    async start(): Promise<void> {
        this.stopped = false
        this.started = true
        await this.enqueue(async () => {
            await this.ensureLoaded()
            await this.cleanupOrphanMediaFiles()
        })
        this.rescheduleTimer()
    }

    stop(): void {
        this.stopped = true
        this.started = false
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
    }

    triggerCheck(): void {
        if (!this.started || this.stopped) return
        this.rescheduleTimer(0)
    }

    private enqueue<T>(task: () => Promise<T>): Promise<T> {
        const next = this.opQueue.then(task, task)
        this.opQueue = next.then(
            () => undefined,
            () => undefined,
        )
        return next
    }

    private async ensureLoaded(): Promise<void> {
        if (this.loaded) return
        this.loaded = true
        this.records.clear()
        let recoveredSending = false
        try {
            const raw = await fs.promises.readFile(this.filePath, 'utf-8')
            const parsed = JSON.parse(raw) as Partial<PersistedScheduledStore>
            if (typeof parsed.revision === 'number' && Number.isSafeInteger(parsed.revision) && parsed.revision >= 1) {
                this.revision = parsed.revision
            }
            if (Array.isArray(parsed.items)) {
                for (const rawItem of parsed.items) {
                    const sanitized = this.sanitizePersistedRecord(rawItem)
                    if (!sanitized) continue
                    if (sanitized.status === 'sending') {
                        sanitized.status = 'pending'
                        recoveredSending = true
                    }
                    this.records.set(sanitized.id, sanitized)
                }
            }
        } catch (err: any) {
            if (err?.code !== 'ENOENT') {
                console.warn('ScheduledMessageManager: 读取定时消息存储失败，将重新初始化:', err)
            }
        }
        if (recoveredSending) {
            await this.persistToDisk()
        }
    }

    private sanitizePersistedRecord(raw: unknown): ScheduledMessageRecord | null {
        if (!raw || typeof raw !== 'object') return null
        const obj = raw as Record<string, unknown>
        const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 128) : ''
        if (!id) return null
        let roomId: number
        try {
            roomId = normalizeRoomId(obj.roomId)
        } catch {
            return null
        }
        const scheduledAt =
            typeof obj.scheduledAt === 'number' && Number.isFinite(obj.scheduledAt) && obj.scheduledAt > 0
                ? Math.floor(obj.scheduledAt)
                : 0
        if (scheduledAt <= 0) return null
        const createdAt =
            typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) && obj.createdAt > 0
                ? Math.floor(obj.createdAt)
                : scheduledAt
        const updatedAt =
            typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
                ? Math.floor(obj.updatedAt)
                : createdAt
        const status: ScheduledMessageStatus =
            obj.status === 'failed' || obj.status === 'sending' || obj.status === 'pending' ? obj.status : 'pending'
        const content = typeof obj.content === 'string' ? obj.content.slice(0, MAX_CONTENT_LENGTH) : ''
        const at = sanitizeAtList(obj.at, content)
        const replyMessage = sanitizeReplyMessage(obj.replyMessage)
        const sticker = obj.sticker === true ? true : undefined
        const messageType =
            typeof obj.messageType === 'string' && obj.messageType.trim() ? obj.messageType.trim() : undefined
        const imageSummary =
            typeof obj.imageSummary === 'string' && obj.imageSummary.trim()
                ? obj.imageSummary.trim().slice(0, MAX_SUMMARY_LENGTH)
                : undefined
        const lastError = typeof obj.lastError === 'string' && obj.lastError.trim() ? obj.lastError.trim() : null

        const media: PersistedScheduledMedia[] = []
        if (Array.isArray(obj.media)) {
            for (const m of obj.media) {
                if (!m || typeof m !== 'object') continue
                const mo = m as Record<string, unknown>
                const storageFile = sanitizeStorageFileName(mo.storageFile)
                const url = typeof mo.url === 'string' && mo.url.trim() ? mo.url.trim() : undefined
                const fid = typeof mo.fid === 'string' && mo.fid.trim() ? mo.fid.trim() : undefined
                if (!storageFile && !url && !fid) continue
                media.push({
                    ...(storageFile ? { storageFile } : {}),
                    ...(url ? { url } : {}),
                    ...(typeof mo.type === 'string' && mo.type.trim() ? { type: mo.type.trim() } : {}),
                    ...(fid ? { fid } : {}),
                    ...(typeof mo.order === 'number' && Number.isFinite(mo.order)
                        ? { order: Math.floor(mo.order) }
                        : {}),
                    ...(typeof mo.summary === 'string' && mo.summary.trim()
                        ? { summary: mo.summary.trim().slice(0, MAX_SUMMARY_LENGTH) }
                        : {}),
                    ...(mo.original === true ? { original: true } : {}),
                    ...(typeof mo.size === 'number' && Number.isFinite(mo.size) && mo.size >= 0
                        ? { size: Math.floor(mo.size) }
                        : {}),
                })
            }
        }

        let file: PersistedScheduledFile | null = null
        if (obj.file && typeof obj.file === 'object') {
            const fo = obj.file as Record<string, unknown>
            const storageFile = sanitizeStorageFileName(fo.storageFile)
            const hash = typeof fo.hash === 'string' && isValidUploadHash(fo.hash) ? fo.hash : ''
            const type = typeof fo.type === 'string' ? fo.type.trim() : ''
            const size =
                typeof fo.size === 'number' && Number.isFinite(fo.size) && fo.size >= 0 ? Math.floor(fo.size) : 0
            if (storageFile && hash) {
                file = {
                    hash,
                    storageFile,
                    type,
                    size,
                    ...(typeof fo.name === 'string' && fo.name.trim() ? { name: fo.name.trim() } : {}),
                    ...(fo.asVideo === true ? { asVideo: true } : {}),
                    ...(typeof fo.width === 'number' && Number.isFinite(fo.width) && fo.width > 0
                        ? { width: Math.floor(fo.width) }
                        : {}),
                    ...(typeof fo.height === 'number' && Number.isFinite(fo.height) && fo.height > 0
                        ? { height: Math.floor(fo.height) }
                        : {}),
                    ...(typeof fo.duration === 'number' && Number.isFinite(fo.duration) && fo.duration > 0
                        ? { duration: Math.floor(fo.duration) }
                        : {}),
                }
            }
        }

        if (!content.trim() && media.length === 0 && !file) {
            return null
        }

        return {
            id,
            roomId,
            scheduledAt,
            createdAt,
            updatedAt,
            status,
            lastError,
            content,
            at,
            replyMessage,
            ...(sticker ? { sticker } : {}),
            ...(messageType ? { messageType } : {}),
            ...(imageSummary ? { imageSummary } : {}),
            ...(media.length > 0 ? { media } : {}),
            ...(file ? { file } : {}),
        }
    }

    private async persistToDisk(): Promise<void> {
        const dir = path.dirname(this.filePath)
        await fs.promises.mkdir(dir, { recursive: true })
        const payload: PersistedScheduledStore = {
            version: STORE_VERSION,
            revision: this.revision,
            items: sortRecords(Array.from(this.records.values())),
        }
        const tmpPath = path.join(dir, `.scheduled_messages_${crypto.randomBytes(6).toString('hex')}.tmp`)
        try {
            await fs.promises.writeFile(tmpPath, JSON.stringify(payload), 'utf-8')
            await fs.promises.rename(tmpPath, this.filePath)
        } catch (err) {
            await fs.promises.unlink(tmpPath).catch(() => {})
            throw err
        }
    }

    private async deleteRecordMediaFiles(record: ScheduledMessageRecord): Promise<void> {
        const filesToRemove: string[] = []
        if (record.media) {
            for (const m of record.media) {
                if (m.storageFile) filesToRemove.push(path.join(this.mediaDir, m.storageFile))
            }
        }
        if (record.file?.storageFile) {
            filesToRemove.push(path.join(this.mediaDir, record.file.storageFile))
        }
        for (const p of filesToRemove) {
            await fs.promises.unlink(p).catch(() => {})
        }
    }

    private async cleanupOrphanMediaFiles(): Promise<void> {
        const referenced = new Set<string>()
        for (const rec of this.records.values()) {
            if (rec.media) {
                for (const m of rec.media) {
                    if (m.storageFile) referenced.add(m.storageFile)
                }
            }
            if (rec.file?.storageFile) {
                referenced.add(rec.file.storageFile)
            }
        }
        try {
            const entries = await fs.promises.readdir(this.mediaDir)
            for (const name of entries) {
                if (!referenced.has(name)) {
                    await fs.promises.unlink(path.join(this.mediaDir, name)).catch(() => {})
                }
            }
        } catch (err: any) {
            if (err?.code !== 'ENOENT') {
                console.warn('ScheduledMessageManager: 清理孤立附件失败:', err)
            }
        }
    }

    async list(roomId?: number | null): Promise<ScheduledMessagesSnapshot> {
        return this.enqueue(async () => {
            await this.ensureLoaded()
            const filterRoomId =
                roomId !== undefined && roomId !== null && Number.isSafeInteger(roomId) && roomId !== 0 ? roomId : null
            const list = sortRecords(
                Array.from(this.records.values()).filter((rec) =>
                    filterRoomId === null ? true : rec.roomId === filterRoomId,
                ),
            ).map(toClientItem)
            return {
                revision: this.revision,
                serverTime: this.nowFn(),
                items: list,
            }
        })
    }

    async create(input: ScheduledMessageCreateInput): Promise<{ revision: number; item: ScheduledMessageClientItem }> {
        const result = await this.enqueue(async () => {
            await this.ensureLoaded()
            const now = this.nowFn()
            const roomId = normalizeRoomId(input?.roomId)
            const scheduledAt = normalizeScheduledAt(input?.scheduledAt, now)

            if (this.records.size >= MAX_TOTAL_SCHEDULED) {
                throw new Error(`定时消息总数已达上限（最多 ${MAX_TOTAL_SCHEDULED} 条）`)
            }
            let roomCount = 0
            for (const rec of this.records.values()) {
                if (rec.roomId === roomId) roomCount += 1
            }
            if (roomCount >= MAX_SCHEDULED_PER_ROOM) {
                throw new Error(`当前会话定时消息数量已达上限（最多 ${MAX_SCHEDULED_PER_ROOM} 条）`)
            }

            const content = typeof input?.content === 'string' ? input.content.slice(0, MAX_CONTENT_LENGTH) : ''
            const at = sanitizeAtList(input?.at, content)
            const replyMessage = sanitizeReplyMessage(input?.replyMessage)
            const sticker = input?.sticker === true ? true : undefined
            const messageType =
                typeof input?.messageType === 'string' && input.messageType.trim()
                    ? input.messageType.trim()
                    : undefined
            const imageSummary =
                typeof input?.imageSummary === 'string' && input.imageSummary.trim()
                    ? input.imageSummary.trim().slice(0, MAX_SUMMARY_LENGTH)
                    : undefined

            const id = `sched_${now}_${crypto.randomBytes(6).toString('hex')}`
            const writtenMediaPaths: string[] = []
            const persistedMedia: PersistedScheduledMedia[] = []
            let persistedFile: PersistedScheduledFile | null = null

            try {
                const rawMedia = Array.isArray(input?.media) ? input.media : []
                if (rawMedia.length > MAX_MEDIA_ITEMS_PER_MSG) {
                    throw new Error(`单条定时消息最多包含 ${MAX_MEDIA_ITEMS_PER_MSG} 个媒体附件`)
                }
                if (rawMedia.length > 0) {
                    await fs.promises.mkdir(this.mediaDir, { recursive: true })
                    for (let i = 0; i < rawMedia.length; i++) {
                        const m = rawMedia[i]
                        if (!m || typeof m !== 'object') continue
                        if (typeof m.b64 === 'string' && m.b64.trim()) {
                            const parsed = parseDataUriOrRawBase64(m.b64.trim())
                            const storageFile = `${id}_m${i}.bin`
                            const fullPath = path.join(this.mediaDir, storageFile)
                            await fs.promises.writeFile(fullPath, parsed.buffer)
                            writtenMediaPaths.push(fullPath)
                            persistedMedia.push({
                                storageFile,
                                type: (typeof m.type === 'string' && m.type.trim()) || parsed.mime || 'image/jpeg',
                                ...(typeof m.url === 'string' && m.url.trim() ? { url: m.url.trim() } : {}),
                                ...(typeof m.fid === 'string' && m.fid.trim() ? { fid: m.fid.trim() } : {}),
                                ...(typeof m.order === 'number' && Number.isFinite(m.order)
                                    ? { order: Math.floor(m.order) }
                                    : {}),
                                ...(typeof m.summary === 'string' && m.summary.trim()
                                    ? { summary: m.summary.trim().slice(0, MAX_SUMMARY_LENGTH) }
                                    : {}),
                                ...(m.original === true ? { original: true } : {}),
                                size: parsed.buffer.length,
                            })
                        } else if (
                            (typeof m.url === 'string' && m.url.trim()) ||
                            (typeof m.fid === 'string' && m.fid.trim())
                        ) {
                            persistedMedia.push({
                                ...(typeof m.url === 'string' && m.url.trim() ? { url: m.url.trim() } : {}),
                                ...(typeof m.fid === 'string' && m.fid.trim() ? { fid: m.fid.trim() } : {}),
                                ...(typeof m.type === 'string' && m.type.trim() ? { type: m.type.trim() } : {}),
                                ...(typeof m.order === 'number' && Number.isFinite(m.order)
                                    ? { order: Math.floor(m.order) }
                                    : {}),
                                ...(typeof m.summary === 'string' && m.summary.trim()
                                    ? { summary: m.summary.trim().slice(0, MAX_SUMMARY_LENGTH) }
                                    : {}),
                                ...(m.original === true ? { original: true } : {}),
                            })
                        }
                    }
                }

                const rawFile = input?.file
                if (
                    rawFile &&
                    typeof rawFile === 'object' &&
                    isValidUploadHash(rawFile.path) &&
                    persistedMedia.length === 0
                ) {
                    const acquired = acquireUploadedFile(rawFile.path)
                    if (!acquired) {
                        throw new Error('找不到已上传的文件，请重新上传后再定时发送')
                    }
                    try {
                        await fs.promises.mkdir(this.mediaDir, { recursive: true })
                        const storageFile = `${id}_file.bin`
                        const fullPath = path.join(this.mediaDir, storageFile)
                        await fs.promises.copyFile(acquired.filePath, fullPath)
                        writtenMediaPaths.push(fullPath)
                        persistedFile = {
                            hash: rawFile.path,
                            storageFile,
                            type:
                                typeof rawFile.type === 'string' && rawFile.type.trim()
                                    ? rawFile.type.trim()
                                    : 'application/octet-stream',
                            size: acquired.size,
                            name:
                                (typeof rawFile.name === 'string' && rawFile.name.trim()) ||
                                acquired.fileName ||
                                'file',
                            ...(rawFile.asVideo === true ? { asVideo: true } : {}),
                            ...(typeof rawFile.width === 'number' && Number.isFinite(rawFile.width) && rawFile.width > 0
                                ? { width: Math.floor(rawFile.width) }
                                : {}),
                            ...(typeof rawFile.height === 'number' &&
                            Number.isFinite(rawFile.height) &&
                            rawFile.height > 0
                                ? { height: Math.floor(rawFile.height) }
                                : {}),
                            ...(typeof rawFile.duration === 'number' &&
                            Number.isFinite(rawFile.duration) &&
                            rawFile.duration > 0
                                ? { duration: Math.floor(rawFile.duration) }
                                : {}),
                        }
                    } finally {
                        releaseUploadedFile(rawFile.path)
                    }
                }

                if (!content.trim() && persistedMedia.length === 0 && !persistedFile) {
                    throw new Error('定时消息内容不能为空')
                }

                const record: ScheduledMessageRecord = {
                    id,
                    roomId,
                    scheduledAt,
                    createdAt: now,
                    updatedAt: now,
                    status: 'pending',
                    lastError: null,
                    content,
                    at,
                    replyMessage,
                    ...(sticker ? { sticker } : {}),
                    ...(messageType ? { messageType } : {}),
                    ...(imageSummary ? { imageSummary } : {}),
                    ...(persistedMedia.length > 0 ? { media: persistedMedia } : {}),
                    ...(persistedFile ? { file: persistedFile } : {}),
                }

                this.records.set(id, record)
                this.revision += 1
                await this.persistToDisk()
                const clientItem = toClientItem(record)
                this.broadcastHandler?.({
                    action: 'upsert',
                    revision: this.revision,
                    item: clientItem,
                })
                return {
                    revision: this.revision,
                    item: clientItem,
                }
            } catch (err) {
                for (const p of writtenMediaPaths) {
                    await fs.promises.unlink(p).catch(() => {})
                }
                throw err
            }
        })
        this.rescheduleTimer()
        return result
    }

    async update(input: ScheduledMessageUpdateInput): Promise<{ revision: number; item: ScheduledMessageClientItem }> {
        const result = await this.enqueue(async () => {
            await this.ensureLoaded()
            const id = typeof input?.id === 'string' ? input.id.trim() : ''
            if (!id) throw new Error('缺少定时消息 ID')
            const existing = this.records.get(id)
            if (!existing) throw new Error('未找到该定时消息（可能已发送或已取消）')
            if (existing.status === 'sending') throw new Error('该定时消息正在发送中，无法修改')

            const now = this.nowFn()
            const nextScheduledAt =
                input.scheduledAt !== undefined ? normalizeScheduledAt(input.scheduledAt, now) : existing.scheduledAt
            const nextContent =
                input.content !== undefined ? String(input.content).slice(0, MAX_CONTENT_LENGTH) : existing.content
            const nextAt =
                input.at !== undefined
                    ? sanitizeAtList(input.at, nextContent)
                    : sanitizeAtList(existing.at, nextContent)

            if (!nextContent.trim() && (!existing.media || existing.media.length === 0) && !existing.file) {
                throw new Error('定时消息内容不能为空')
            }

            const updated: ScheduledMessageRecord = {
                ...existing,
                scheduledAt: nextScheduledAt,
                content: nextContent,
                at: nextAt,
                status: 'pending',
                lastError: null,
                updatedAt: now,
            }
            this.records.set(id, updated)
            this.revision += 1
            await this.persistToDisk()
            const clientItem = toClientItem(updated)
            this.broadcastHandler?.({
                action: 'upsert',
                revision: this.revision,
                item: clientItem,
            })
            return {
                revision: this.revision,
                item: clientItem,
            }
        })
        this.rescheduleTimer()
        return result
    }

    async cancel(id: string): Promise<{ revision: number; id: string; roomId: number }> {
        const result = await this.enqueue(async () => {
            await this.ensureLoaded()
            const cleanId = typeof id === 'string' ? id.trim() : ''
            if (!cleanId) throw new Error('缺少定时消息 ID')
            const existing = this.records.get(cleanId)
            if (!existing) throw new Error('未找到该定时消息')
            if (existing.status === 'sending') throw new Error('该定时消息正在发送中，无法取消')

            this.records.delete(cleanId)
            this.revision += 1
            await this.persistToDisk()
            await this.deleteRecordMediaFiles(existing)
            this.broadcastHandler?.({
                action: 'remove',
                revision: this.revision,
                id: cleanId,
                roomId: existing.roomId,
                reason: 'cancelled',
            })
            return {
                revision: this.revision,
                id: cleanId,
                roomId: existing.roomId,
            }
        })
        this.rescheduleTimer()
        return result
    }

    async sendNow(id: string): Promise<{ revision: number; id: string; roomId: number }> {
        const cleanId = typeof id === 'string' ? id.trim() : ''
        if (!cleanId) throw new Error('缺少定时消息 ID')
        const claimed = await this.enqueue(async () => {
            await this.ensureLoaded()
            const existing = this.records.get(cleanId)
            if (!existing) throw new Error('未找到该定时消息')
            if (existing.status === 'sending') throw new Error('该定时消息正在发送中')
            if (this.readyHandler && !this.readyHandler()) {
                throw new Error('QQ 尚未登录上线，暂时无法立即发送')
            }
            if (!this.dispatchHandler) {
                throw new Error('Bridge 发送器未就绪')
            }
            const sending: ScheduledMessageRecord = {
                ...existing,
                status: 'sending',
                lastError: null,
                updatedAt: this.nowFn(),
            }
            this.records.set(cleanId, sending)
            this.revision += 1
            await this.persistToDisk()
            this.broadcastHandler?.({
                action: 'upsert',
                revision: this.revision,
                item: toClientItem(sending),
            })
            return sending
        })
        const roomId = claimed.roomId
        const outcome = await this.executeClaimedRecord(claimed)
        this.rescheduleTimer()
        if (!outcome.ok) {
            throw new Error(outcome.error)
        }
        return {
            revision: this.revision,
            id: cleanId,
            roomId,
        }
    }

    private async buildSendParams(record: ScheduledMessageRecord): Promise<SendMessageParams> {
        const media: ImageAttachment[] = []
        if (record.media && record.media.length > 0) {
            for (const m of record.media) {
                if (m.storageFile) {
                    const fullPath = path.join(this.mediaDir, m.storageFile)
                    const bytes = await fs.promises.readFile(fullPath)
                    const mime = m.type || 'image/jpeg'
                    media.push({
                        b64: `data:${mime};base64,${bytes.toString('base64')}`,
                        type: mime,
                        ...(m.url ? { url: m.url } : {}),
                        ...(m.fid ? { fid: m.fid } : {}),
                        ...(m.order !== undefined ? { order: m.order } : {}),
                        ...(m.summary ? { summary: m.summary } : {}),
                        ...(m.original ? { original: true } : {}),
                    })
                } else {
                    media.push({
                        ...(m.url ? { url: m.url } : {}),
                        ...(m.type ? { type: m.type } : {}),
                        ...(m.fid ? { fid: m.fid } : {}),
                        ...(m.order !== undefined ? { order: m.order } : {}),
                        ...(m.summary ? { summary: m.summary } : {}),
                        ...(m.original ? { original: true } : {}),
                    })
                }
            }
        }

        let fileParam: SendMessageParams['file'] | undefined
        if (record.file) {
            const fullPath = path.join(this.mediaDir, record.file.storageFile)
            const imported = importCompletedUploadFile(record.file.name || 'file', record.file.hash, fullPath)
            if (!imported) {
                throw new Error('定时发送附件文件已丢失或损坏')
            }
            fileParam = {
                path: record.file.hash,
                type: record.file.type,
                size: record.file.size,
                ...(record.file.name ? { name: record.file.name } : {}),
                ...(record.file.asVideo ? { asVideo: true } : {}),
                ...(record.file.width ? { width: record.file.width } : {}),
                ...(record.file.height ? { height: record.file.height } : {}),
                ...(record.file.duration ? { duration: record.file.duration } : {}),
            }
        } else if (media.length === 1 && media[0].type?.toLowerCase().startsWith('audio/')) {
            const audioSize = record.media?.[0]?.size ?? 0
            fileParam = {
                path: '',
                type: media[0].type,
                size: audioSize,
            }
        }

        return {
            roomId: record.roomId,
            content: record.content,
            at: record.at.map((m) => ({ ...m })),
            ...(record.replyMessage ? { replyMessage: { ...record.replyMessage } } : {}),
            ...(media.length > 0 ? { media } : {}),
            ...(fileParam ? { file: fileParam } : {}),
            ...(record.sticker ? { sticker: true } : {}),
            ...(record.messageType ? { messageType: record.messageType } : {}),
            ...(record.imageSummary ? { imageSummary: record.imageSummary } : {}),
        }
    }

    private async executeClaimedRecord(
        record: ScheduledMessageRecord,
    ): Promise<{ ok: true } | { ok: false; error: string }> {
        try {
            if (!this.dispatchHandler) {
                throw new Error('Bridge 发送器未就绪')
            }
            const sendParams = await this.buildSendParams(record)
            await Promise.resolve(this.dispatchHandler(sendParams))
            await this.enqueue(async () => {
                const current = this.records.get(record.id)
                if (!current) return
                this.records.delete(record.id)
                this.revision += 1
                await this.persistToDisk()
                await this.deleteRecordMediaFiles(current)
                this.broadcastHandler?.({
                    action: 'remove',
                    revision: this.revision,
                    id: record.id,
                    roomId: record.roomId,
                    reason: 'sent',
                })
            })
            return { ok: true }
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err)
            console.error(`ScheduledMessageManager: 发送定时消息失败 (${record.id}):`, err)
            await this.enqueue(async () => {
                const current = this.records.get(record.id)
                if (!current) return
                const failed: ScheduledMessageRecord = {
                    ...current,
                    status: 'failed',
                    lastError: errMsg || '定时发送失败',
                    updatedAt: this.nowFn(),
                }
                this.records.set(record.id, failed)
                this.revision += 1
                await this.persistToDisk()
                this.broadcastHandler?.({
                    action: 'upsert',
                    revision: this.revision,
                    item: toClientItem(failed),
                })
            })
            return { ok: false, error: errMsg || '定时发送失败' }
        }
    }

    async processDueMessages(): Promise<number> {
        if (this.processingDue || this.stopped) return 0
        this.processingDue = true
        let processed = 0
        try {
            while (!this.stopped) {
                if (this.readyHandler && !this.readyHandler()) {
                    break
                }
                if (!this.dispatchHandler) {
                    break
                }
                const nextDue = await this.enqueue(async () => {
                    await this.ensureLoaded()
                    const now = this.nowFn()
                    const pendingDue = sortRecords(
                        Array.from(this.records.values()).filter(
                            (rec) => rec.status === 'pending' && rec.scheduledAt <= now,
                        ),
                    )
                    if (pendingDue.length === 0) return null
                    const target = pendingDue[0]
                    const sending: ScheduledMessageRecord = {
                        ...target,
                        status: 'sending',
                        lastError: null,
                        updatedAt: now,
                    }
                    this.records.set(target.id, sending)
                    this.revision += 1
                    await this.persistToDisk()
                    this.broadcastHandler?.({
                        action: 'upsert',
                        revision: this.revision,
                        item: toClientItem(sending),
                    })
                    return sending
                })
                if (!nextDue) break
                await this.executeClaimedRecord(nextDue)
                processed += 1
            }
        } finally {
            this.processingDue = false
            if (this.started && !this.stopped) {
                this.rescheduleTimer()
            }
        }
        return processed
    }

    private rescheduleTimer(overrideDelayMs?: number): void {
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
        if (!this.started || this.stopped) return

        let delayMs: number | null = null
        if (overrideDelayMs !== undefined) {
            delayMs = Math.max(0, overrideDelayMs)
        } else {
            const now = this.nowFn()
            let earliestDue = Infinity
            for (const rec of this.records.values()) {
                if (rec.status === 'pending' && rec.scheduledAt < earliestDue) {
                    earliestDue = rec.scheduledAt
                }
            }
            if (!Number.isFinite(earliestDue)) {
                return
            }
            if (earliestDue <= now) {
                delayMs = this.readyHandler && !this.readyHandler() ? this.offlineRetryDelayMs : 0
            } else {
                delayMs = Math.min(earliestDue - now, this.maxTimerDelayMs)
            }
        }

        this.timer = setTimeout(() => {
            this.timer = null
            void this.processDueMessages()
        }, delayMs)
        this.timer.unref?.()
    }
}

let defaultInstance: ScheduledMessageManager | null = null

export const getScheduledMessageManager = (
    configuredFile?: string,
    configuredMediaDir?: string,
): ScheduledMessageManager => {
    if (!defaultInstance) {
        const resolvedFile = configuredFile?.trim()
            ? path.resolve(configuredFile.trim())
            : path.resolve('data', 'scheduled_messages.json')
        const resolvedMediaDir = configuredMediaDir?.trim()
            ? path.resolve(configuredMediaDir.trim())
            : path.resolve('data', 'scheduled_media')
        defaultInstance = new ScheduledMessageManager({
            filePath: resolvedFile,
            mediaDir: resolvedMediaDir,
        })
    } else if (configuredFile?.trim() || configuredMediaDir?.trim()) {
        defaultInstance.configurePaths(configuredFile, configuredMediaDir)
    }
    return defaultInstance
}

export const resetScheduledMessageManager = (): void => {
    if (defaultInstance) {
        defaultInstance.stop()
    }
    defaultInstance = null
}
