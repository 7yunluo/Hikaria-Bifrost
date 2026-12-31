import type Message from '@icalingua/types/Message'
import type Room from '@icalingua/types/Room'
import type { MessageSearchPagination } from '@icalingua/types/MessagePage'

export interface MultiKeywordSearchStorage {
    searchMessages(
        roomId: number,
        keyword: string,
        pagination: MessageSearchPagination,
        limit: number,
        senderId?: string,
        startTime?: number,
        endTime?: number,
    ): Promise<Message[]>
    fetchMessagesAround(roomId: number, messageId: string, before: number, after: number): Promise<Message[]>
    getAllRooms?(): Promise<Room[]>
    getRoom?(roomId: number): Promise<Room | undefined>
    isMessageSearchIndexReady?(): boolean
}

export interface MultiKeywordSearchRequest {
    keywords?: string[]
    roomIds?: number[]
    senderIds?: number[]
    startTime?: number
    endTime?: number
    perKeywordLimit?: number
    maxClusters?: number
    contextBefore?: number
    contextAfter?: number
}

export interface MultiKeywordSearchCluster {
    roomId: number
    roomName: string
    anchorMessageId: string
    anchorTime: number
    score: number
    matchedKeywords: string[]
    hitMessageIds: string[]
    messages: Message[]
}

export interface MultiKeywordSearchResponse {
    ok: boolean
    indexReady: boolean
    totalHits: number
    elapsedMs: number
    clusters: MultiKeywordSearchCluster[]
    error?: string
}

interface HitRecord {
    roomId: number
    message: Message
    messageId: string
    time: number
    matchedKeywords: Set<string>
}

interface InternalCluster {
    roomId: number
    hits: HitRecord[]
    matchedKeywords: Set<string>
    startTime: number
    endTime: number
    score: number
    anchor: HitRecord
}

const CLUSTER_GAP_MS = 15 * 60 * 1000
const CLUSTER_MAX_SPAN_MS = 45 * 60 * 1000
const MAX_CLUSTER_MESSAGES = 12
const TIME_BUDGET_INDEX_READY_MS = 6000
const TIME_BUDGET_FALLBACK_MS = 4000

const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
    const num = Number(value)
    if (!Number.isFinite(num)) return fallback
    return Math.min(max, Math.max(min, Math.trunc(num)))
}

const normalizeKeywords = (raw: unknown, maxCount: number): string[] => {
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of raw) {
        if (typeof item !== 'string') continue
        const clean = item.trim().replace(/\s+/g, ' ')
        if (!clean || clean.length > 48) continue
        const key = clean.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        out.push(clean)
        if (out.length >= maxCount) break
    }
    return out
}

const normalizeIds = (raw: unknown, maxCount: number): number[] => {
    if (!Array.isArray(raw)) return []
    const seen = new Set<number>()
    const out: number[] = []
    for (const item of raw) {
        const num = Number(item)
        if (!Number.isSafeInteger(num) || num === 0) continue
        if (seen.has(num)) continue
        seen.add(num)
        out.push(num)
        if (out.length >= maxCount) break
    }
    return out
}

const normalizeTimestamp = (raw: unknown): number | undefined => {
    if (raw === null || raw === undefined) return undefined
    const num = Number(raw)
    if (!Number.isFinite(num) || num <= 0) return undefined
    return Math.trunc(num)
}

const keywordSpecificityWeight = (keyword: string): number => {
    const len = Array.from(keyword).length
    if (len <= 1) return 0.55
    return 1 + Math.min(len - 1, 7) * 0.16
}

const extractSearchableText = (message: Message): string => {
    const parts: string[] = []
    if (typeof message.content === 'string' && message.content) {
        parts.push(message.content)
    }
    if (typeof message.username === 'string' && message.username) {
        parts.push(message.username)
    }
    if (message.replyMessage?.content) {
        parts.push(String(message.replyMessage.content))
    }
    return parts.join(' ').toLowerCase()
}

const sanitizeMessageForCluster = (message: Message, roomId: number): Message => ({
    ...message,
    roomId,
})

const dedupeAndSortMessages = (messages: Message[], roomId: number): Message[] => {
    const byId = new Map<string, Message>()
    for (const msg of messages) {
        if (!msg || msg.deleted || msg.system) continue
        const id = String(msg._id ?? '').trim()
        if (!id) continue
        if (!byId.has(id)) {
            byId.set(id, sanitizeMessageForCluster(msg, roomId))
        }
    }
    return Array.from(byId.values()).sort((a, b) => {
        const ta = Number(a.time || 0)
        const tb = Number(b.time || 0)
        if (ta !== tb) return ta - tb
        return String(a._id ?? '').localeCompare(String(b._id ?? ''))
    })
}

export const executeMultiKeywordSearch = async (
    storage: MultiKeywordSearchStorage | null | undefined,
    request: MultiKeywordSearchRequest | null | undefined,
    nowMs: number = Date.now(),
): Promise<MultiKeywordSearchResponse> => {
    const startedAt = Date.now()
    if (!storage) {
        return {
            ok: false,
            indexReady: false,
            totalHits: 0,
            elapsedMs: 0,
            clusters: [],
            error: '存储服务尚未就绪',
        }
    }

    const indexReady = storage.isMessageSearchIndexReady?.() === true
    const maxKeywords = indexReady ? 16 : 6
    const keywords = normalizeKeywords(request?.keywords, maxKeywords)
    const roomIds = normalizeIds(request?.roomIds, 6)
    const senderIds = normalizeIds(request?.senderIds, 4)
    const startTime = normalizeTimestamp(request?.startTime)
    const endTime = normalizeTimestamp(request?.endTime)
    const perKeywordLimit = clampInt(request?.perKeywordLimit, indexReady ? 40 : 25, 5, 80)
    const maxClusters = clampInt(request?.maxClusters, 16, 1, 24)
    const contextBefore = clampInt(request?.contextBefore, 3, 0, 8)
    const contextAfter = clampInt(request?.contextAfter, 3, 0, 8)

    if (!keywords.length && !roomIds.length && !senderIds.length && startTime === undefined && endTime === undefined) {
        return {
            ok: true,
            indexReady,
            totalHits: 0,
            elapsedMs: Date.now() - startedAt,
            clusters: [],
        }
    }

    const budgetMs = indexReady ? TIME_BUDGET_INDEX_READY_MS : TIME_BUDGET_FALLBACK_MS
    const targetRooms = roomIds.length ? roomIds : [0]
    const targetSenders: Array<string | undefined> = senderIds.length ? senderIds.map((id) => String(id)) : [undefined]
    const searchTerms = keywords.length ? keywords : ['']
    const lowerKeywords = keywords.map((kw) => ({ raw: kw, lower: kw.toLowerCase() }))
    const hitMap = new Map<string, HitRecord>()

    try {
        outer: for (const term of searchTerms) {
            for (const targetRoomId of targetRooms) {
                for (const targetSenderId of targetSenders) {
                    if (Date.now() - startedAt > budgetMs && hitMap.size > 0) {
                        break outer
                    }
                    const limit = term ? perKeywordLimit : Math.min(perKeywordLimit * 2, 80)
                    const rows =
                        (await storage.searchMessages(
                            targetRoomId,
                            term,
                            0,
                            limit,
                            targetSenderId,
                            startTime,
                            endTime,
                        )) || []
                    for (const row of rows) {
                        if (!row || row.deleted || row.system) continue
                        const resolvedRoomId = targetRoomId !== 0 ? targetRoomId : Number(row.roomId || 0)
                        const messageId = String(row._id ?? '').trim()
                        if (!resolvedRoomId || !messageId) continue
                        const key = `${resolvedRoomId}:${messageId}`
                        let record = hitMap.get(key)
                        if (!record) {
                            record = {
                                roomId: resolvedRoomId,
                                message: sanitizeMessageForCluster(row, resolvedRoomId),
                                messageId,
                                time: Math.trunc(Number(row.time || 0)),
                                matchedKeywords: new Set<string>(),
                            }
                            hitMap.set(key, record)
                            if (lowerKeywords.length > 0) {
                                const text = extractSearchableText(row)
                                for (const item of lowerKeywords) {
                                    if (text.includes(item.lower)) {
                                        record.matchedKeywords.add(item.raw)
                                    }
                                }
                            }
                        }
                        if (term) {
                            record.matchedKeywords.add(term)
                        }
                    }
                }
            }
        }

        if (hitMap.size === 0) {
            return {
                ok: true,
                indexReady,
                totalHits: 0,
                elapsedMs: Date.now() - startedAt,
                clusters: [],
            }
        }

        const hitsByRoom = new Map<number, HitRecord[]>()
        for (const hit of hitMap.values()) {
            const list = hitsByRoom.get(hit.roomId)
            if (list) list.push(hit)
            else hitsByRoom.set(hit.roomId, [hit])
        }

        const clusters: InternalCluster[] = []
        for (const [roomId, roomHits] of hitsByRoom.entries()) {
            roomHits.sort((a, b) => a.time - b.time || a.messageId.localeCompare(b.messageId))
            let bucket: HitRecord[] = []
            const flushBucket = () => {
                if (!bucket.length) return
                const matchedKeywords = new Set<string>()
                for (const hit of bucket) {
                    for (const kw of hit.matchedKeywords) matchedKeywords.add(kw)
                }
                let anchor = bucket[0]
                let anchorScore = -1
                for (const hit of bucket) {
                    let s = 0
                    for (const kw of hit.matchedKeywords) s += keywordSpecificityWeight(kw)
                    if (s > anchorScore) {
                        anchorScore = s
                        anchor = hit
                    }
                }
                let kwScore = 0
                for (const kw of matchedKeywords) {
                    kwScore += keywordSpecificityWeight(kw)
                }
                const multiTermBonus = matchedKeywords.size >= 2 ? (matchedKeywords.size - 1) * 3.5 : 0
                const densityBonus = Math.min(bucket.length, 6) * 0.4
                const latestTime = bucket[bucket.length - 1].time
                const ageDays = latestTime > 0 ? Math.max(0, (nowMs - latestTime) / (24 * 3600 * 1000)) : 365
                const recencyBonus = 0.8 / (1 + ageDays / 30)
                const score = kwScore + multiTermBonus + densityBonus + recencyBonus
                clusters.push({
                    roomId,
                    hits: bucket,
                    matchedKeywords,
                    startTime: bucket[0].time,
                    endTime: latestTime,
                    score,
                    anchor,
                })
                bucket = []
            }

            for (const hit of roomHits) {
                if (!bucket.length) {
                    bucket.push(hit)
                    continue
                }
                const prev = bucket[bucket.length - 1]
                const first = bucket[0]
                const gapOk = Math.abs(hit.time - prev.time) <= CLUSTER_GAP_MS
                const spanOk = Math.abs(hit.time - first.time) <= CLUSTER_MAX_SPAN_MS
                if (gapOk && spanOk) {
                    bucket.push(hit)
                } else {
                    flushBucket()
                    bucket.push(hit)
                }
            }
            flushBucket()
        }

        clusters.sort((a, b) => b.score - a.score || b.endTime - a.endTime)
        const topClusters = clusters.slice(0, maxClusters)

        const roomNameMap = new Map<number, string>()
        if (storage.getAllRooms) {
            try {
                const rooms = (await storage.getAllRooms()) || []
                for (const r of rooms) {
                    if (r && typeof r.roomId === 'number' && r.roomName) {
                        roomNameMap.set(r.roomId, r.roomName)
                    }
                }
            } catch {}
        }

        const outClusters: MultiKeywordSearchCluster[] = []
        for (const cluster of topClusters) {
            let roomName = roomNameMap.get(cluster.roomId) || ''
            if (!roomName && storage.getRoom) {
                try {
                    const room = await storage.getRoom(cluster.roomId)
                    if (room?.roomName) {
                        roomName = room.roomName
                        roomNameMap.set(cluster.roomId, roomName)
                    }
                } catch {}
            }

            let around: Message[] = []
            if (contextBefore > 0 || contextAfter > 0) {
                try {
                    around =
                        (await storage.fetchMessagesAround(
                            cluster.roomId,
                            cluster.anchor.messageId,
                            contextBefore,
                            contextAfter,
                        )) || []
                } catch {}
            }

            const combined = dedupeAndSortMessages([...around, ...cluster.hits.map((h) => h.message)], cluster.roomId)
            let trimmed = combined
            if (trimmed.length > MAX_CLUSTER_MESSAGES) {
                const anchorIdx = trimmed.findIndex((m) => String(m._id ?? '') === cluster.anchor.messageId)
                if (anchorIdx >= 0) {
                    const half = Math.floor(MAX_CLUSTER_MESSAGES / 2)
                    let start = Math.max(0, anchorIdx - half)
                    let end = start + MAX_CLUSTER_MESSAGES
                    if (end > trimmed.length) {
                        end = trimmed.length
                        start = Math.max(0, end - MAX_CLUSTER_MESSAGES)
                    }
                    trimmed = trimmed.slice(start, end)
                } else {
                    trimmed = trimmed.slice(0, MAX_CLUSTER_MESSAGES)
                }
            }

            outClusters.push({
                roomId: cluster.roomId,
                roomName,
                anchorMessageId: cluster.anchor.messageId,
                anchorTime: cluster.anchor.time,
                score: Number(cluster.score.toFixed(3)),
                matchedKeywords: Array.from(cluster.matchedKeywords),
                hitMessageIds: cluster.hits.map((h) => h.messageId),
                messages: trimmed,
            })
        }

        return {
            ok: true,
            indexReady,
            totalHits: hitMap.size,
            elapsedMs: Date.now() - startedAt,
            clusters: outClusters,
        }
    } catch (error) {
        return {
            ok: false,
            indexReady,
            totalHits: hitMap.size,
            elapsedMs: Date.now() - startedAt,
            clusters: [],
            error: error instanceof Error ? error.message : String(error),
        }
    }
}
