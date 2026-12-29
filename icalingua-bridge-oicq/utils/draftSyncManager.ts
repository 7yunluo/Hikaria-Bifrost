import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

export type DraftReplyRef = {
    messageId: string
    content?: string
    senderId?: number
    username?: string
}

export type DraftAtMention = {
    text: string
    userId?: number
    isAll?: boolean
}

export type SyncedDraftRecord = {
    roomId: number
    text: string
    replyTo?: DraftReplyRef | null
    atMentions?: DraftAtMention[]
    updatedAt: number
    deleted: boolean
}

export type DraftSyncSnapshot = {
    revision: number
    serverTime: number
    drafts: SyncedDraftRecord[]
}

export type DraftSyncUpdateEvent =
    | {
          revision: number
          record: SyncedDraftRecord
          clearedAll?: false
      }
    | {
          revision: number
          clearedAll: true
          updatedAt: number
      }

export type DraftSyncSetInput = {
    roomId: number
    text?: string
    replyTo?: DraftReplyRef | null
    atMentions?: DraftAtMention[]
    updatedAt?: number
    deleted?: boolean
    force?: boolean
}

export type DraftSyncSetResult = {
    applied: boolean
    revision: number
    record: SyncedDraftRecord
}

export type DraftSyncBroadcastFn = (event: DraftSyncUpdateEvent, sourceSocketId?: string) => void

const STORE_VERSION = 1
const MAX_DRAFT_TEXT_LENGTH = 16_000
const MAX_REPLY_ID_LENGTH = 256
const MAX_REPLY_CONTENT_LENGTH = 2_000
const MAX_USERNAME_LENGTH = 256
const MAX_MENTION_TEXT_LENGTH = 256
const MAX_MENTIONS_PER_DRAFT = 100
const MAX_STORED_RECORDS = 2_000
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000

const normalizeRoomId = (raw: unknown): number => {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN
    if (!Number.isSafeInteger(n) || n === 0) {
        throw new Error('草稿会话 ID 无效')
    }
    return n
}

const sanitizeReplyRef = (raw: unknown): DraftReplyRef | null => {
    if (!raw || typeof raw !== 'object') return null
    const obj = raw as Record<string, unknown>
    const rawId = typeof obj.messageId === 'string' ? obj.messageId.trim() : ''
    if (!rawId) return null
    const messageId = rawId.slice(0, MAX_REPLY_ID_LENGTH)
    const content =
        typeof obj.content === 'string' && obj.content.length > 0 ? obj.content.slice(0, MAX_REPLY_CONTENT_LENGTH) : ''
    const senderNum =
        typeof obj.senderId === 'number'
            ? obj.senderId
            : typeof obj.senderId === 'string'
              ? Number(obj.senderId.trim())
              : 0
    const senderId = Number.isSafeInteger(senderNum) && senderNum > 0 ? senderNum : 0
    const username =
        typeof obj.username === 'string' && obj.username.length > 0 ? obj.username.slice(0, MAX_USERNAME_LENGTH) : ''
    return {
        messageId,
        content,
        senderId,
        username,
    }
}

const sanitizeMentions = (raw: unknown, text: string): DraftAtMention[] => {
    if (!Array.isArray(raw) || raw.length === 0 || text.length === 0) return []
    const result: DraftAtMention[] = []
    const seen = new Set<string>()
    for (const item of raw) {
        if (result.length >= MAX_MENTIONS_PER_DRAFT) break
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        const mentionText = typeof obj.text === 'string' ? obj.text.slice(0, MAX_MENTION_TEXT_LENGTH) : ''
        if (!mentionText || !text.includes(mentionText)) continue
        const isAll = obj.isAll === true
        const rawUid =
            typeof obj.userId === 'number'
                ? obj.userId
                : typeof obj.userId === 'string'
                  ? Number(obj.userId.trim())
                  : NaN
        const userId = !isAll && Number.isSafeInteger(rawUid) && rawUid > 0 ? rawUid : undefined
        if (!isAll && userId === undefined) continue
        const dedupKey = `${isAll ? 'all' : userId}:${mentionText}`
        if (seen.has(dedupKey)) continue
        seen.add(dedupKey)
        result.push(isAll ? { text: mentionText, isAll: true } : { text: mentionText, userId, isAll: false })
    }
    return result
}

const cloneRecord = (record: SyncedDraftRecord): SyncedDraftRecord => ({
    roomId: record.roomId,
    text: record.text,
    replyTo: record.replyTo ? { ...record.replyTo } : null,
    atMentions: record.atMentions ? record.atMentions.map((m) => ({ ...m })) : [],
    updatedAt: record.updatedAt,
    deleted: record.deleted,
})

const areReplyRefsEqual = (a: DraftReplyRef | null | undefined, b: DraftReplyRef | null | undefined): boolean => {
    if (!a && !b) return true
    if (!a || !b) return false
    return (
        a.messageId === b.messageId &&
        (a.content || '') === (b.content || '') &&
        (a.senderId || 0) === (b.senderId || 0) &&
        (a.username || '') === (b.username || '')
    )
}

const areMentionsEqual = (a: DraftAtMention[] | undefined, b: DraftAtMention[] | undefined): boolean => {
    const listA = a || []
    const listB = b || []
    if (listA.length !== listB.length) return false
    for (let i = 0; i < listA.length; i++) {
        const ma = listA[i]
        const mb = listB[i]
        if (ma.text !== mb.text || Boolean(ma.isAll) !== Boolean(mb.isAll) || (ma.userId ?? 0) !== (mb.userId ?? 0)) {
            return false
        }
    }
    return true
}

const areDraftContentsEqual = (a: SyncedDraftRecord, b: SyncedDraftRecord): boolean =>
    a.deleted === b.deleted &&
    a.text === b.text &&
    areReplyRefsEqual(a.replyTo, b.replyTo) &&
    areMentionsEqual(a.atMentions, b.atMentions)

type PersistedDraftStore = {
    version: number
    revision: number
    drafts: SyncedDraftRecord[]
}

export class DraftSyncManager {
    private filePath: string
    private revision = 1
    private loaded = false
    private records = new Map<number, SyncedDraftRecord>()
    private broadcastHandler: DraftSyncBroadcastFn | null = null
    private opQueue: Promise<unknown> = Promise.resolve()

    constructor(filePath: string) {
        this.filePath = path.resolve(filePath)
    }

    getFilePath(): string {
        return this.filePath
    }

    setFilePath(nextPath: string): void {
        const resolved = path.resolve(nextPath)
        if (resolved !== this.filePath) {
            this.filePath = resolved
            this.loaded = false
            this.records.clear()
        }
    }

    setBroadcastHandler(handler: DraftSyncBroadcastFn | null): void {
        this.broadcastHandler = handler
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
        try {
            const raw = await fs.promises.readFile(this.filePath, 'utf-8')
            const parsed = JSON.parse(raw) as Partial<PersistedDraftStore>
            if (typeof parsed.revision === 'number' && Number.isSafeInteger(parsed.revision) && parsed.revision >= 1) {
                this.revision = parsed.revision
            }
            if (Array.isArray(parsed.drafts)) {
                for (const item of parsed.drafts) {
                    const normalized = this.sanitizePersistedRecord(item)
                    if (normalized) {
                        this.records.set(normalized.roomId, normalized)
                    }
                }
            }
            this.pruneRecords(Date.now())
        } catch (err: any) {
            if (err?.code !== 'ENOENT') {
                console.warn('DraftSyncManager: 读取草稿存储失败，将重新初始化:', err)
            }
        }
    }

    private sanitizePersistedRecord(raw: unknown): SyncedDraftRecord | null {
        if (!raw || typeof raw !== 'object') return null
        const obj = raw as Record<string, unknown>
        let roomId: number
        try {
            roomId = normalizeRoomId(obj.roomId)
        } catch {
            return null
        }
        const updatedAt =
            typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
                ? Math.floor(obj.updatedAt)
                : 0
        if (updatedAt <= 0) return null
        const rawText = typeof obj.text === 'string' ? obj.text.slice(0, MAX_DRAFT_TEXT_LENGTH) : ''
        const replyTo = sanitizeReplyRef(obj.replyTo)
        const deleted = obj.deleted === true || (rawText.length === 0 && replyTo === null)
        if (deleted) {
            return {
                roomId,
                text: '',
                replyTo: null,
                atMentions: [],
                updatedAt,
                deleted: true,
            }
        }
        return {
            roomId,
            text: rawText,
            replyTo,
            atMentions: sanitizeMentions(obj.atMentions, rawText),
            updatedAt,
            deleted: false,
        }
    }

    private pruneRecords(now: number): boolean {
        let changed = false
        for (const [roomId, rec] of this.records.entries()) {
            if (rec.deleted && now - rec.updatedAt > TOMBSTONE_TTL_MS) {
                this.records.delete(roomId)
                changed = true
            }
        }
        if (this.records.size > MAX_STORED_RECORDS) {
            const ordered = Array.from(this.records.values()).sort((a, b) => {
                if (a.deleted !== b.deleted) return a.deleted ? -1 : 1
                return a.updatedAt - b.updatedAt
            })
            const toDrop = this.records.size - MAX_STORED_RECORDS
            for (let i = 0; i < toDrop; i++) {
                this.records.delete(ordered[i].roomId)
                changed = true
            }
        }
        return changed
    }

    private async persistToDisk(): Promise<void> {
        const dir = path.dirname(this.filePath)
        await fs.promises.mkdir(dir, { recursive: true })
        const payload: PersistedDraftStore = {
            version: STORE_VERSION,
            revision: this.revision,
            drafts: Array.from(this.records.values()).sort((a, b) => b.updatedAt - a.updatedAt),
        }
        const tmpPath = path.join(dir, `.draft_sync_${crypto.randomBytes(6).toString('hex')}.tmp`)
        try {
            await fs.promises.writeFile(tmpPath, JSON.stringify(payload), 'utf-8')
            await fs.promises.rename(tmpPath, this.filePath)
        } catch (err) {
            await fs.promises.unlink(tmpPath).catch(() => {})
            throw err
        }
    }

    async getAll(): Promise<DraftSyncSnapshot> {
        return this.enqueue(async () => {
            await this.ensureLoaded()
            const now = Date.now()
            if (this.pruneRecords(now)) {
                await this.persistToDisk()
            }
            const drafts = Array.from(this.records.values())
                .sort((a, b) => b.updatedAt - a.updatedAt)
                .map(cloneRecord)
            return {
                revision: this.revision,
                serverTime: now,
                drafts,
            }
        })
    }

    async setDraft(input: DraftSyncSetInput, sourceSocketId?: string): Promise<DraftSyncSetResult> {
        return this.enqueue(async () => {
            await this.ensureLoaded()
            const roomId = normalizeRoomId(input?.roomId)
            const now = Date.now()
            const rawText = typeof input?.text === 'string' ? input.text.slice(0, MAX_DRAFT_TEXT_LENGTH) : ''
            const replyTo = sanitizeReplyRef(input?.replyTo)
            const deleted = input?.deleted === true || (rawText.length === 0 && replyTo === null)
            const force = input?.force !== false

            const existing = this.records.get(roomId)
            const candidate: SyncedDraftRecord = deleted
                ? {
                      roomId,
                      text: '',
                      replyTo: null,
                      atMentions: [],
                      updatedAt: now,
                      deleted: true,
                  }
                : {
                      roomId,
                      text: rawText,
                      replyTo,
                      atMentions: sanitizeMentions(input?.atMentions, rawText),
                      updatedAt: now,
                      deleted: false,
                  }

            if (!force && existing) {
                const rawIncomingTs =
                    typeof input?.updatedAt === 'number' && Number.isFinite(input.updatedAt) && input.updatedAt > 0
                        ? Math.floor(input.updatedAt)
                        : now
                const clampedIncomingTs = Math.min(rawIncomingTs, now + MAX_FUTURE_CLOCK_SKEW_MS)
                if (existing.updatedAt > clampedIncomingTs) {
                    return {
                        applied: false,
                        revision: this.revision,
                        record: cloneRecord(existing),
                    }
                }
                if (areDraftContentsEqual(existing, candidate)) {
                    return {
                        applied: false,
                        revision: this.revision,
                        record: cloneRecord(existing),
                    }
                }
                candidate.updatedAt = Math.max(clampedIncomingTs, existing.updatedAt + 1)
            } else {
                if (existing && areDraftContentsEqual(existing, candidate)) {
                    return {
                        applied: false,
                        revision: this.revision,
                        record: cloneRecord(existing),
                    }
                }
                if (force) {
                    candidate.updatedAt = Math.max(now, existing ? existing.updatedAt + 1 : 0)
                } else {
                    const rawIncomingTs =
                        typeof input?.updatedAt === 'number' && Number.isFinite(input.updatedAt) && input.updatedAt > 0
                            ? Math.floor(input.updatedAt)
                            : now
                    candidate.updatedAt = Math.min(rawIncomingTs, now + MAX_FUTURE_CLOCK_SKEW_MS)
                }
            }

            this.records.set(roomId, candidate)
            this.pruneRecords(now)
            this.revision += 1
            await this.persistToDisk()
            const snapshotRecord = cloneRecord(candidate)
            this.broadcastHandler?.(
                {
                    revision: this.revision,
                    record: snapshotRecord,
                },
                sourceSocketId,
            )
            return {
                applied: true,
                revision: this.revision,
                record: snapshotRecord,
            }
        })
    }

    async clearAll(sourceSocketId?: string): Promise<{ revision: number; updatedAt: number; clearedCount: number }> {
        return this.enqueue(async () => {
            await this.ensureLoaded()
            const now = Date.now()
            let clearedCount = 0
            let maxTs = now
            for (const rec of this.records.values()) {
                if (rec.updatedAt >= maxTs) {
                    maxTs = rec.updatedAt + 1
                }
            }
            for (const [roomId, rec] of this.records.entries()) {
                if (!rec.deleted) {
                    this.records.set(roomId, {
                        roomId,
                        text: '',
                        replyTo: null,
                        atMentions: [],
                        updatedAt: maxTs,
                        deleted: true,
                    })
                    clearedCount += 1
                }
            }
            if (clearedCount > 0) {
                this.pruneRecords(now)
                this.revision += 1
                await this.persistToDisk()
                this.broadcastHandler?.(
                    {
                        revision: this.revision,
                        clearedAll: true,
                        updatedAt: maxTs,
                    },
                    sourceSocketId,
                )
            }
            return {
                revision: this.revision,
                updatedAt: maxTs,
                clearedCount,
            }
        })
    }
}

let defaultInstance: DraftSyncManager | null = null

export const getDraftSyncManager = (configuredFile?: string): DraftSyncManager => {
    if (!defaultInstance) {
        const resolved = configuredFile?.trim()
            ? path.resolve(configuredFile.trim())
            : path.resolve('data', 'drafts.json')
        defaultInstance = new DraftSyncManager(resolved)
    } else if (configuredFile?.trim()) {
        defaultInstance.setFilePath(path.resolve(configuredFile.trim()))
    }
    return defaultInstance
}

export const resetDraftSyncManager = (): void => {
    if (defaultInstance) {
        defaultInstance.setBroadcastHandler(null)
    }
    defaultInstance = null
}
