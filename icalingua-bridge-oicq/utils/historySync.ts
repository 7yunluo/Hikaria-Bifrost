import { decodeMessageId } from '@icalingua/storage-providers/MessageId'
import LastMessage from '@icalingua/types/LastMessage'
import Message from '@icalingua/types/Message'
import Room from '@icalingua/types/Room'
import formatDate from './formatDate'

export type HistorySyncPhase = 'scanning' | 'syncing' | 'done' | 'stopped' | 'error'
export type HistorySyncReason = 'reconnect' | 'manual' | 'startup'

export interface HistorySyncProgress {
    active: boolean
    phase: HistorySyncPhase
    reason: HistorySyncReason
    completedRooms: number
    totalRooms: number
    syncedMessages: number
    updatedRooms: number
    currentRoomId?: number
    currentRoomName?: string
    error?: string
}

export type RoomHistoryFetchPhase = 'fetching' | 'done' | 'error' | 'stopped'

export interface RoomHistoryFetchProgress {
    roomId: number
    roomName?: string
    active: boolean
    phase: RoomHistoryFetchPhase
    fetchedCount: number
    scannedCount: number
    pages: number
    error?: string
}

export interface Fetch7DaysHistoryOptions {
    priorityRoomId?: number
    reason?: HistorySyncReason
}

export interface Fetch7DaysHistoryResult {
    ok: boolean
    totalRooms: number
    updatedRooms: number
    syncedMessages: number
    joinedExisting?: boolean
    stopped?: boolean
    error?: string
}

export interface FetchRoomHistoryResult {
    ok: boolean
    roomId: number
    fetchedCount: number
    scannedCount: number
    stopped?: boolean
    error?: string
}

export interface PrivateBatchDedupResult {
    toInsert: Message[]
    existingCount: number
    firstMsgExists: boolean
    anyExisting: boolean
}

export type RawHistoryItemAction =
    | { kind: 'skip'; rawId: string; existing?: Message | null }
    | { kind: 'replace'; rawId: string; oldId: string }
    | { kind: 'insert'; rawId: string }

export interface RawHistoryBatchPrecheckResult {
    actions: RawHistoryItemAction[]
    firstMsgExists: boolean
    newCount: number
    replaceCount: number
}

export const shouldSkipGroupHistorySync = (
    localSeq: number | null,
    serverLastSeq: number,
    lastCheckedSeq?: number,
): boolean => {
    if (!Number.isFinite(serverLastSeq) || serverLastSeq <= 0) return true
    if (localSeq !== null && localSeq >= serverLastSeq) return true
    if (lastCheckedSeq !== undefined && Number.isFinite(lastCheckedSeq) && lastCheckedSeq >= serverLastSeq) {
        return true
    }
    return false
}

export const extractGroupSeqFromMessageId = (messageId: unknown): number | null => {
    const parsed = decodeMessageId(messageId)
    if (!parsed || parsed.type !== 'group' || parsed.messageSeq <= 0) return null
    return parsed.messageSeq
}

export const extractLatestGroupSeq = (messages: ReadonlyArray<Pick<Message, '_id'>>): number | null => {
    let latestSeq: number | null = null
    for (const msg of messages) {
        const seq = extractGroupSeqFromMessageId(msg?._id)
        if (seq !== null && (latestSeq === null || seq > latestSeq)) {
            latestSeq = seq
        }
    }
    return latestSeq
}

export const buildPrivateTimeDriftIds = (messageId: string, maxDriftSec = 2): string[] => {
    if (!messageId) return []
    try {
        const buf = Buffer.from(messageId, 'base64')
        if (buf.length !== 17) return [messageId]
        const timestamp = buf.readUInt32BE(12)
        const offsets = [0]
        for (let d = 1; d <= maxDriftSec; d++) {
            offsets.push(-d, d)
        }
        const ids: string[] = []
        for (const offset of offsets) {
            const candidateTs = timestamp + offset
            if (candidateTs < 0) continue
            const copy = Buffer.from(buf)
            copy.writeUInt32BE(candidateTs >>> 0, 12)
            ids.push(copy.toString('base64'))
        }
        return ids
    } catch {
        return [messageId]
    }
}

export const dedupePrivateBatchBeforeInsert = async (
    roomId: number,
    batch: Message[],
    seenIds: Set<string>,
    lookupExisting: (mid: string) => Promise<Message | null | undefined>,
    onReplaceDrifted: (oldId: string, replacement: Message) => Promise<void>,
): Promise<PrivateBatchDedupResult> => {
    const toInsert: Message[] = []
    let existingCount = 0
    let firstMsgExists = false
    let anyExisting = false

    for (let i = 0; i < batch.length; i++) {
        const msg = batch[i]
        const rawId = String(msg._id ?? '')
        const candidates = roomId > 0 ? buildPrivateTimeDriftIds(rawId) : [rawId]
        let matchedId: string | null = null

        for (const candidate of candidates) {
            if (seenIds.has(candidate)) {
                matchedId = candidate
                break
            }
        }

        if (!matchedId) {
            for (const candidate of candidates) {
                const existing = await lookupExisting(candidate)
                if (existing) {
                    matchedId = candidate
                    if (candidate !== rawId) {
                        await onReplaceDrifted(candidate, msg)
                    }
                    break
                }
            }
        }

        if (matchedId) {
            existingCount++
            anyExisting = true
            if (i === 0) firstMsgExists = true
            if (rawId) seenIds.add(rawId)
            seenIds.add(matchedId)
        } else {
            if (rawId) seenIds.add(rawId)
            toInsert.push(msg)
        }
    }

    return { toInsert, existingCount, firstMsgExists, anyExisting }
}

export const classifyRawHistoryBatch = async <T extends { message_id?: unknown }>(
    roomId: number,
    rawBatch: ReadonlyArray<T>,
    seenIds: Set<string>,
    lookupExisting: (mid: string) => Promise<Message | null | undefined>,
): Promise<RawHistoryBatchPrecheckResult> => {
    const actions: RawHistoryItemAction[] = []
    let firstMsgExists = false
    let newCount = 0
    let replaceCount = 0

    if (rawBatch.length === 0) {
        return { actions, firstMsgExists, newCount, replaceCount }
    }

    if (roomId > 0) {
        for (let i = 0; i < rawBatch.length; i++) {
            const rawId = String(rawBatch[i]?.message_id ?? '')
            if (!rawId) {
                if (i === 0) firstMsgExists = true
                actions.push({ kind: 'skip', rawId })
                continue
            }
            const candidates = buildPrivateTimeDriftIds(rawId)
            let matchedId: string | null = null
            let existingMsg: Message | null | undefined = null
            let matchedFromSeen = false

            for (const candidate of candidates) {
                if (seenIds.has(candidate)) {
                    matchedId = candidate
                    matchedFromSeen = true
                    break
                }
            }

            if (!matchedId) {
                for (const candidate of candidates) {
                    const found = await lookupExisting(candidate)
                    if (found) {
                        matchedId = candidate
                        existingMsg = found
                        break
                    }
                }
            }

            let action: RawHistoryItemAction
            if (matchedId) {
                if (!matchedFromSeen && matchedId !== rawId) {
                    action = { kind: 'replace', rawId, oldId: matchedId }
                    replaceCount++
                } else {
                    action = { kind: 'skip', rawId, existing: existingMsg }
                }
                seenIds.add(rawId)
                seenIds.add(matchedId)
            } else {
                action = { kind: 'insert', rawId }
                newCount++
                seenIds.add(rawId)
            }

            if (i === 0 && action.kind !== 'insert') {
                firstMsgExists = true
            }
            actions.push(action)
        }
        return { actions, firstMsgExists, newCount, replaceCount }
    }

    const uniqueLookupIds: string[] = []
    const uniqueLookupSet = new Set<string>()
    for (const item of rawBatch) {
        const rawId = String(item?.message_id ?? '')
        if (!rawId || seenIds.has(rawId) || uniqueLookupSet.has(rawId)) continue
        uniqueLookupSet.add(rawId)
        uniqueLookupIds.push(rawId)
    }

    const fetchedEntries = await Promise.all(uniqueLookupIds.map(async (id) => [id, await lookupExisting(id)] as const))
    const fetchedMap = new Map<string, Message | null | undefined>(fetchedEntries)

    for (let i = 0; i < rawBatch.length; i++) {
        const rawId = String(rawBatch[i]?.message_id ?? '')
        if (!rawId || seenIds.has(rawId)) {
            if (i === 0) firstMsgExists = true
            actions.push({ kind: 'skip', rawId, existing: rawId ? (fetchedMap.get(rawId) ?? null) : null })
            continue
        }
        const existing = fetchedMap.get(rawId) ?? null
        seenIds.add(rawId)
        const action: RawHistoryItemAction = existing ? { kind: 'skip', rawId, existing } : { kind: 'insert', rawId }
        if (action.kind === 'insert') {
            newCount++
        } else if (i === 0) {
            firstMsgExists = true
        }
        actions.push(action)
    }

    return { actions, firstMsgExists, newCount, replaceCount }
}

export const buildRoomLastMessageFromMessage = (
    message: Pick<Message, 'senderId' | 'username' | 'content' | 'time' | 'file' | 'files'>,
    previewContent: string,
    selfUin: number,
): LastMessage => {
    let content = (previewContent || '').trim()
    if (!content) {
        const firstFile = message.files?.[0] || message.file
        if (firstFile) {
            const mime = (firstFile.type || '').toLowerCase()
            if (mime.startsWith('image/')) {
                content = firstFile.summary?.trim() || (firstFile.isFace ? '[Sticker]' : '[Image]')
            } else if (mime.startsWith('video/')) {
                content = '[Video]'
            } else if (mime.startsWith('audio/')) {
                content = '[Audio]'
            } else {
                content = firstFile.name ? `[File]${firstFile.name}` : '[File]'
            }
        } else {
            content = (message.content || '').trim()
        }
    }

    const timeMs = Number(message.time) > 0 ? Number(message.time) : Date.now()
    return {
        content,
        username: selfUin > 0 && message.senderId === selfUin ? 'You' : message.username,
        timestamp: formatDate('hh:mm', new Date(timeMs)),
        userId: message.senderId,
    }
}

export const shouldUpdateRoomLastMessage = (
    room: Pick<Room, 'utime' | 'lastMessage'> | null | undefined,
    latestTimeMs: number,
    latestContent?: string,
): boolean => {
    if (!Number.isFinite(latestTimeMs) || latestTimeMs <= 0) return false
    if (!room) return true
    const currentUtime = Number(room.utime || 0)
    if (latestTimeMs > currentUtime) return true
    if (Math.floor(latestTimeMs / 1000) === Math.floor(currentUtime / 1000)) {
        const existingContent = room.lastMessage?.content?.trim() || ''
        if (!existingContent && Boolean(latestContent?.trim())) return true
    }
    return false
}

export const prioritizeSyncTargets = <T extends { roomId: number; unread?: number }>(
    targets: ReadonlyArray<T>,
    roomMap: ReadonlyMap<number, Pick<Room, 'index' | 'utime'>>,
    priorityRoomId?: number,
): T[] => {
    return [...targets].sort((a, b) => {
        const aSelected = priorityRoomId && a.roomId === priorityRoomId ? 1 : 0
        const bSelected = priorityRoomId && b.roomId === priorityRoomId ? 1 : 0
        if (aSelected !== bSelected) return bSelected - aSelected

        const aUnread = (a.unread || 0) > 0 ? 1 : 0
        const bUnread = (b.unread || 0) > 0 ? 1 : 0
        if (aUnread !== bUnread) return bUnread - aUnread

        const roomA = roomMap.get(a.roomId)
        const roomB = roomMap.get(b.roomId)
        const aPinned = (roomA?.index || 0) > 0 ? 1 : 0
        const bPinned = (roomB?.index || 0) > 0 ? 1 : 0
        if (aPinned !== bPinned) return bPinned - aPinned

        const utimeDiff = (roomB?.utime || 0) - (roomA?.utime || 0)
        if (utimeDiff !== 0) return utimeDiff
        return a.roomId - b.roomId
    })
}

export const runWithDynamicConcurrency = async <T extends { roomId: number }>(
    items: ReadonlyArray<T>,
    concurrency: number,
    worker: (item: T) => Promise<void>,
    options?: {
        shouldAbort?: () => boolean
        consumePriorityRoomId?: () => number | undefined
    },
): Promise<{ aborted: boolean }> => {
    const queue = [...items]
    const workerCount = Math.max(1, Math.min(concurrency, queue.length || 1))
    let aborted = false

    const nextItem = (): T | undefined => {
        if (options?.shouldAbort?.()) {
            aborted = true
            return undefined
        }
        const priorityId = options?.consumePriorityRoomId?.()
        if (priorityId) {
            const idx = queue.findIndex((item) => item.roomId === priorityId)
            if (idx > 0) {
                const [promoted] = queue.splice(idx, 1)
                queue.unshift(promoted)
            }
        }
        return queue.shift()
    }

    const runners = Array.from({ length: workerCount }, async () => {
        while (true) {
            const item = nextItem()
            if (!item) break
            await worker(item)
        }
    })

    await Promise.all(runners)
    return { aborted }
}
