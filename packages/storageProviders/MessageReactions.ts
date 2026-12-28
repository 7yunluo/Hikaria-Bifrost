import type Message from '@icalingua/types/Message'
import type {
    MessageReaction,
    MessageReactionRequest,
    MessageReactionUser,
    MessageReactionUsersRequest,
    MessageReactionUsersResponse,
} from '@icalingua/types/Message'
import type StorageProvider from '@icalingua/types/StorageProvider'
import type { Client, GroupReactionEventData } from 'oicq-icalingua-plus-plus'
import { decodeMessageId } from './MessageId'

const MAX_REACTION_USER_IDS = 500
const OIDB_0X9083_MAX_PAGES = 5
const OIDB_0X9083_PAGE_SIZE = 50
const OIDB_0X9083_TIMEOUT_MS = 5000

const arraysEqual = (a: number[], b: number[]): boolean => {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false
    }
    return true
}

const toPositiveSafeUserId = (raw: unknown): number | null => {
    let num: number
    if (typeof raw === 'number') {
        num = raw
    } else if (typeof raw === 'bigint') {
        num = Number(raw)
    } else if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!/^\d+$/.test(trimmed)) return null
        num = Number(trimmed)
    } else if (raw && typeof (raw as { toNumber?: () => number }).toNumber === 'function') {
        num = (raw as { toNumber: () => number }).toNumber()
    } else if (raw && typeof (raw as { toString?: () => string }).toString === 'function') {
        const str = (raw as { toString: () => string }).toString().trim()
        if (!/^\d+$/.test(str)) return null
        num = Number(str)
    } else {
        return null
    }
    return Number.isSafeInteger(num) && num > 0 ? num : null
}

const decodePbString = (raw: unknown): string => {
    if (raw == null) return ''
    if (typeof raw === 'string') return raw.trim()
    if (Buffer.isBuffer(raw)) return raw.toString('utf8').trim()
    if (raw instanceof Uint8Array) return Buffer.from(raw).toString('utf8').trim()
    if (typeof (raw as { toBuffer?: () => Buffer }).toBuffer === 'function') {
        try {
            return Buffer.from((raw as { toBuffer: () => Buffer }).toBuffer()).toString('utf8').trim()
        } catch {
            return ''
        }
    }
    return ''
}

const toNonEmptyCookie = (raw: unknown): Buffer | string | null => {
    if (raw == null) return null
    if (Buffer.isBuffer(raw)) return raw.length > 0 ? raw : null
    if (raw instanceof Uint8Array) return raw.byteLength > 0 ? Buffer.from(raw) : null
    if (typeof raw === 'string') return raw.length > 0 ? raw : null
    if (typeof (raw as { toBuffer?: () => Buffer }).toBuffer === 'function') {
        try {
            const buf = Buffer.from((raw as { toBuffer: () => Buffer }).toBuffer())
            return buf.length > 0 ? buf : null
        } catch {
            return null
        }
    }
    return null
}

const cookieKey = (cookie: Buffer | string): string =>
    Buffer.isBuffer(cookie) ? cookie.toString('base64') : cookie

export function normalizeReactionUserIds(raw: unknown, maxCount = MAX_REACTION_USER_IDS): number[] {
    if (!Array.isArray(raw) || raw.length === 0) return []
    const out: number[] = []
    const seen = new Set<number>()
    for (const item of raw) {
        const uid = toPositiveSafeUserId(item)
        if (uid === null || seen.has(uid)) continue
        seen.add(uid)
        out.push(uid)
        if (out.length >= maxCount) break
    }
    return out
}

export function applyReactionUserIdChange(
    existing: number[] | undefined,
    userId: number,
    set: boolean,
    selfId: number,
    isClicked: boolean,
): number[] {
    let next = normalizeReactionUserIds(existing)
    const cleanUserId = toPositiveSafeUserId(userId)
    if (cleanUserId !== null) {
        if (set) {
            if (!next.includes(cleanUserId)) {
                next.push(cleanUserId)
            }
        } else {
            next = next.filter((id) => id !== cleanUserId)
        }
    }
    const cleanSelfId = toPositiveSafeUserId(selfId)
    if (cleanSelfId !== null) {
        if (isClicked) {
            if (!next.includes(cleanSelfId)) {
                next.push(cleanSelfId)
            }
        } else {
            next = next.filter((id) => id !== cleanSelfId)
        }
    }
    if (next.length > MAX_REACTION_USER_IDS) {
        next = next.slice(next.length - MAX_REACTION_USER_IDS)
    }
    return next
}

export function mergeGroupReactions(
    incoming: Message['emoji_reactions'] | undefined,
    existing: Message['emoji_reactions'] | undefined,
): Message['emoji_reactions'] | undefined {
    if (!Array.isArray(incoming)) return undefined
    const existingByKey = new Map<string, MessageReaction>()
    if (Array.isArray(existing)) {
        for (const r of existing) {
            existingByKey.set(`${r.type}:${r.id}`, r)
        }
    }
    return incoming
        .filter(({ type, count }) => count > 0 && (type === 1 || type === 2))
        .map((reaction) => {
            const incomingIds = normalizeReactionUserIds(reaction.user_ids)
            const prevIds = normalizeReactionUserIds(existingByKey.get(`${reaction.type}:${reaction.id}`)?.user_ids)
            const mergedIds = normalizeReactionUserIds([...incomingIds, ...prevIds])
            return mergedIds.length > 0
                ? { id: reaction.id, type: reaction.type, count: reaction.count, is_clicked: reaction.is_clicked, user_ids: mergedIds }
                : { id: reaction.id, type: reaction.type, count: reaction.count, is_clicked: reaction.is_clicked }
        })
}

export interface ParsedOidb0x9083User {
    userId?: number
    uid?: string
    nickname?: string
}

export interface ParsedOidb0x9083Result {
    users: ParsedOidb0x9083User[]
    cookie: Buffer | string | null
    isLast: boolean
}

export function parseOidb0x9083ReactionUsersResponse(
    rawRsp: unknown,
    pbDecode?: (buf: Uint8Array) => any,
): ParsedOidb0x9083Result {
    let decoded: any = rawRsp
    if ((Buffer.isBuffer(rawRsp) || rawRsp instanceof Uint8Array) && typeof pbDecode === 'function') {
        try {
            decoded = pbDecode(rawRsp)
        } catch {
            return { users: [], cookie: null, isLast: true }
        }
    }
    if (!decoded || typeof decoded !== 'object') {
        return { users: [], cookie: null, isLast: true }
    }

    const field1 = decoded[1]
    const rawEntries: any[] = []
    if (Array.isArray(field1)) {
        for (const item of field1) {
            if (item && typeof item === 'object' && Array.isArray(item[1])) {
                rawEntries.push(...item[1])
            } else {
                rawEntries.push(item)
            }
        }
    } else if (field1 && typeof field1 === 'object') {
        const nested = field1[1]
        if (Array.isArray(nested)) {
            rawEntries.push(...nested)
        } else if (nested && typeof nested === 'object') {
            rawEntries.push(nested)
        } else {
            rawEntries.push(field1)
        }
    }

    const users: ParsedOidb0x9083User[] = []
    const seenUids = new Set<number>()
    for (const entry of rawEntries) {
        if (!entry || typeof entry !== 'object') continue
        const userId = toPositiveSafeUserId(entry[1])
        const f2Str = decodePbString(entry[2])
        const f3Str = decodePbString(entry[3])
        let uid: string | undefined
        let nickname: string | undefined
        if (f2Str.startsWith('u_')) {
            uid = f2Str
        } else if (f2Str) {
            nickname = f2Str
        }
        if (!nickname && f3Str && !f3Str.startsWith('u_')) {
            nickname = f3Str
        } else if (!uid && f3Str.startsWith('u_')) {
            uid = f3Str
        }
        if (userId === null && !uid) continue
        if (userId !== null) {
            if (seenUids.has(userId)) continue
            seenUids.add(userId)
        }
        users.push({
            ...(userId !== null ? { userId } : {}),
            ...(uid ? { uid } : {}),
            ...(nickname ? { nickname } : {}),
        })
    }

    const cookie = toNonEmptyCookie(decoded[2])
    const isLast = decoded[3] === true || Number(decoded[3]) === 1 || cookie === null
    return { users, cookie, isLast }
}

export interface ReactionMemberInfo {
    nickname?: string
    card?: string
    role?: string
    title?: string
}

export interface FetchGroupReactionUsersDeps {
    storage: StorageProvider
    selfId: number
    selfNick?: string
    pb?: {
        encode(obj: Record<number, any>): Uint8Array
        decode(buf: Uint8Array): any
    }
    sendOidbSvcTrpcTcp?: (cmd: string, body: Uint8Array) => Promise<any>
    publish?: (roomId: number, messageId: string, patch: Partial<Message>) => void
    resolveMemberInfo: (groupId: number, userId: number) => ReactionMemberInfo | null | undefined
    oidbTimeoutMs?: number
    logger?: { warn?: (...args: unknown[]) => void }
}

const withTimeout = <T>(promise: Promise<T>, timeoutMs: number): Promise<T> =>
    new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('OIDB timeout')), timeoutMs)
        timer.unref?.()
        promise.then(
            (val) => {
                clearTimeout(timer)
                resolve(val)
            },
            (err) => {
                clearTimeout(timer)
                reject(err)
            },
        )
    })

export async function fetchGroupReactionUsers(
    deps: FetchGroupReactionUsersDeps,
    request: MessageReactionUsersRequest,
): Promise<MessageReactionUsersResponse> {
    const { roomId, messageId, id, type } = request
    const messageParts = decodeMessageId(messageId)
    if (
        !Number.isSafeInteger(roomId) ||
        roomId >= 0 ||
        messageParts?.type !== 'group' ||
        messageParts.groupId !== -roomId ||
        !messageParts.messageSeq
    ) {
        return { users: [], totalCount: 0, isComplete: false, source: 'partial', error: '无法定位群消息' }
    }
    if (typeof id !== 'string' || !id || (type !== 1 && type !== 2)) {
        return { users: [], totalCount: 0, isComplete: false, source: 'partial', error: '无效的表情回应' }
    }

    const groupId = messageParts.groupId
    const message = await deps.storage.getMessage(roomId, messageId)
    const reactions = Array.isArray(message?.emoji_reactions) ? message.emoji_reactions : []
    const reactionIndex = reactions.findIndex((r) => r.type === type && r.id === id)
    const storedReaction = reactionIndex >= 0 ? reactions[reactionIndex] : undefined
    const storedUserIds = normalizeReactionUserIds(storedReaction?.user_ids)

    const oidbUsersById = new Map<number, ParsedOidb0x9083User>()
    const serverUserIds: number[] = []
    if (typeof deps.sendOidbSvcTrpcTcp === 'function' && deps.pb) {
        const timeoutMs = deps.oidbTimeoutMs ?? OIDB_0X9083_TIMEOUT_MS
        const seenCookies = new Set<string>()
        let cookie: Buffer | string | null = null
        try {
            for (let page = 0; page < OIDB_0X9083_MAX_PAGES; page++) {
                const payload: Record<number, any> = {
                    2: groupId,
                    3: messageParts.messageSeq,
                    4: id,
                    5: type,
                    8: OIDB_0X9083_PAGE_SIZE,
                }
                if (cookie !== null) {
                    payload[6] = cookie
                }
                const encoded = deps.pb.encode(payload)
                const rawRsp = await withTimeout(deps.sendOidbSvcTrpcTcp('OidbSvcTrpcTcp.0x9083_1', encoded), timeoutMs)
                const parsed = parseOidb0x9083ReactionUsersResponse(rawRsp, deps.pb.decode)
                for (const u of parsed.users) {
                    if (u.userId && !oidbUsersById.has(u.userId)) {
                        oidbUsersById.set(u.userId, u)
                        serverUserIds.push(u.userId)
                    }
                }
                if (parsed.isLast || !parsed.cookie) break
                const nextKey = cookieKey(parsed.cookie)
                if (seenCookies.has(nextKey)) break
                seenCookies.add(nextKey)
                cookie = parsed.cookie
            }
        } catch (err) {
            deps.logger?.warn?.('fetchGroupReactionUsers 0x9083_1 failed:', err instanceof Error ? err.message : err)
        }
    }

    const selfId = toPositiveSafeUserId(deps.selfId) ?? 0
    const mergedUserIds = normalizeReactionUserIds([
        ...serverUserIds,
        ...storedUserIds,
        ...(storedReaction?.is_clicked && selfId > 0 ? [selfId] : []),
    ])

    if (
        message &&
        !message.deleted &&
        reactionIndex >= 0 &&
        serverUserIds.length > 0 &&
        !arraysEqual(storedUserIds, mergedUserIds)
    ) {
        try {
            const nextReactions = [...reactions]
            nextReactions[reactionIndex] = {
                ...storedReaction!,
                user_ids: mergedUserIds,
            }
            const patch = { emoji_reactions: nextReactions }
            await deps.storage.updateMessage(roomId, message._id, patch)
            deps.publish?.(roomId, String(message._id), patch)
        } catch (err) {
            deps.logger?.warn?.('fetchGroupReactionUsers backfill failed:', err instanceof Error ? err.message : err)
        }
    }

    const users: MessageReactionUser[] = mergedUserIds.map((userId) => {
        const member = deps.resolveMemberInfo(groupId, userId)
        const oidbUser = oidbUsersById.get(userId)
        const isSelf = selfId > 0 && userId === selfId
        const card = member?.card?.trim() || undefined
        const nickname =
            member?.nickname?.trim() ||
            oidbUser?.nickname?.trim() ||
            (isSelf ? deps.selfNick?.trim() : undefined) ||
            String(userId)
        return {
            userId,
            nickname,
            ...(card ? { card } : {}),
            ...(member?.role ? { role: member.role } : {}),
            ...(member?.title?.trim() ? { title: member.title.trim() } : {}),
            ...(isSelf ? { isSelf: true } : {}),
        }
    })

    const totalCount = Math.max(storedReaction?.count ?? 0, users.length)
    const isComplete = totalCount === 0 || users.length >= totalCount
    const serverUsersFound = serverUserIds.length > 0
    const source: MessageReactionUsersResponse['source'] =
        serverUsersFound && isComplete ? 'server' : users.length > 0 && isComplete ? 'cache' : 'partial'
    return { users, totalCount, isComplete, source }
}

export async function sendGroupReaction(bot: Pick<Client, 'setEmojiReaction'>, request: MessageReactionRequest) {
    const { roomId, messageId, id, type, set } = request
    const message = decodeMessageId(messageId)
    if (message?.type !== 'group' || message.groupId !== -roomId || !message.messageSeq)
        throw new Error('无法定位群消息')
    if (typeof id !== 'string' || !id || (type !== 1 && type !== 2) || typeof set !== 'boolean')
        throw new Error('无效的表情回应')

    const result = await bot.setEmojiReaction(message.groupId, message.messageSeq, id, type, set)
    if (result.error) throw new Error(result.error.message || '表情回应发送失败')
}

const pendingUpdates = new WeakMap<StorageProvider, Map<string, Promise<void>>>()
const messageSaveWaiters = new WeakMap<StorageProvider, Map<string, () => void>>()
const reactionMessageWaitMs = 30000

export function readGroupReactions(
    data: object,
    existingReactions?: Message['emoji_reactions'],
): Pick<Message, 'emoji_reactions'> {
    const group = data as { group_id?: number; emoji_reactions?: Message['emoji_reactions'] }
    if (!group?.group_id || !Array.isArray(group.emoji_reactions)) return {}
    const merged = mergeGroupReactions(group.emoji_reactions, existingReactions)
    return merged ? { emoji_reactions: merged } : {}
}

export function notifyGroupMessageSave(
    storage: StorageProvider,
    groupId: number,
    seq: number,
    write: Promise<unknown>,
) {
    return write.finally(() => messageSaveWaiters.get(storage)?.get(`${groupId}:${seq}`)?.())
}

async function getReactionMessage(
    storage: StorageProvider,
    roomId: number,
    key: string,
    messageId: string,
    deadline: number,
) {
    let waiters = messageSaveWaiters.get(storage)
    if (!waiters) {
        waiters = new Map()
        messageSaveWaiters.set(storage, waiters)
    }
    // Register before reading so a save that finishes during the lookup still wakes this reaction.
    const saved = new Promise<void>((resolve) => {
        waiters.set(key, resolve)
    })
    let timer: NodeJS.Timeout | undefined
    try {
        const message = await storage.getMessage(roomId, messageId)
        const remaining = deadline - Date.now()
        if (message || remaining <= 0) return message

        timer = setTimeout(() => waiters.get(key)?.(), remaining).unref()
        await saved
        return await storage.getMessage(roomId, messageId)
    } finally {
        clearTimeout(timer)
        waiters.delete(key)
    }
}

function enqueueReactionUpdate(storage: StorageProvider, key: string, update: () => Promise<void>): Promise<void> {
    let updates = pendingUpdates.get(storage)
    if (!updates) {
        updates = new Map()
        pendingUpdates.set(storage, updates)
    }

    const previous = updates.get(key) ?? Promise.resolve()
    const next = previous
        .catch(() => {})
        .then(update)
        .finally(() => {
            if (updates.get(key) === next) updates.delete(key)
        })
    updates.set(key, next)
    return next
}

export function applyGroupReaction(
    storage: StorageProvider,
    selfId: number,
    event: GroupReactionEventData,
    publish: (roomId: number, messageId: string, patch: Partial<Message>) => void,
    fetchMessage: (messageId: string) => Promise<{ data?: { group_id?: number; seqid?: number; message_id: string } }>,
): Promise<void> {
    if (event.type !== 1 && event.type !== 2) return Promise.resolve()

    const key = `${event.group_id}:${event.seq}`
    const deadline = Date.now() + reactionMessageWaitMs
    return enqueueReactionUpdate(storage, key, async () => {
        const roomId = -event.group_id
        let messageId = event.message_id
        if (!messageId) {
            // Older oicq events provide only the sequence. getMsg reads the group and sequence from the ID.
            const probe = Buffer.alloc(21)
            probe.writeUInt32BE(event.group_id, 0)
            probe.writeUInt32BE(event.seq, 8)
            probe[20] = 1
            const { data } = await fetchMessage(probe.toString('base64'))
            if (data?.group_id !== event.group_id || data.seqid !== event.seq) return
            messageId = data.message_id
        }
        const message = await getReactionMessage(storage, roomId, key, messageId, deadline)
        if (!message || message.deleted) return

        const reactions = [...(message.emoji_reactions ?? [])]
        const index = reactions.findIndex((reaction) => reaction.type === event.type && reaction.id === event.id)
        const current = reactions[index]
        const bySelf = event.user_id === selfId
        const is_clicked = bySelf ? event.set : (current?.is_clicked ?? false)
        const delta = bySelf && !!current?.is_clicked === event.set ? 0 : event.set ? 1 : -1
        const count = Number.isSafeInteger(event.count) ? Number(event.count) : (current?.count ?? 0) + delta
        const prevUserIds = normalizeReactionUserIds(current?.user_ids)
        const nextUserIds = applyReactionUserIdChange(prevUserIds, event.user_id, event.set, selfId, is_clicked)
        if (count <= 0) {
            if (index < 0) return
            reactions.splice(index, 1)
        } else {
            if (
                current?.count === count &&
                current.is_clicked === is_clicked &&
                arraysEqual(prevUserIds, nextUserIds)
            ) {
                return
            }
            reactions[index < 0 ? reactions.length : index] = {
                id: event.id,
                type: event.type,
                count,
                is_clicked,
                ...(nextUserIds.length > 0 ? { user_ids: nextUserIds } : {}),
            }
        }

        const patch = { emoji_reactions: reactions }
        await storage.updateMessage(roomId, message._id, patch)
        publish(roomId, String(message._id), patch)
    })
}
