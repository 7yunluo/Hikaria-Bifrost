import type { RoomNotifyMode } from '@icalingua/types/Room'
import {
    NOTIFY_MODE_BLOCK,
    NOTIFY_MODE_NOTIFY,
    NOTIFY_MODE_RECEIVE_NO_NOTIFY,
    normalizeNotifyMode,
    notifyModeToPriority,
} from './notifyMode'

export const QQ_FRIEND_DND_SNS_FLAG_KEY = 13579
export const QQ_USER_INFO_NICKNAME_KEY = 20002

export interface QQNotificationSyncResult {
    ok: boolean
    syncedGroups: number
    syncedFriends: number
    syncedTotal: number
    error?: string
}

export interface QQNotificationSyncRoomLike {
    roomId: number
    notifyMode?: RoomNotifyMode
    priority?: number
}

export interface QQNotificationSyncStorageLike {
    getAllRooms(): Promise<QQNotificationSyncRoomLike[]>
    updateRoom(roomId: number, room: Partial<QQNotificationSyncRoomLike>): Promise<unknown>
}

export interface QQNotificationRoomCreateStorageLike<TRoom extends QQNotificationSyncRoomLike> {
    getRoom(roomId: number): Promise<TRoom | null | undefined>
    addRoom(room: TRoom): Promise<unknown>
}

export interface QQNotificationSyncBotLike {
    uin: number
    seq_id?: number
    isOnline(): boolean
    sendUni(cmd: string, body: Uint8Array, timeout?: number): Promise<Buffer>
    sendOidbSvcTrpcTcp?: (cmd: string, body: Uint8Array, isUint?: boolean) => Promise<any>
}

export interface QQNotificationSyncDeps {
    getBot: () => QQNotificationSyncBotLike | null | undefined
    jce: {
        encodeStruct: (nested: any[], struct?: any) => any
        encodeWrapper: (map: Record<string, any>, extra: Record<string, any>) => Buffer
        decode: (blob: Buffer) => any
    }
    pb: {
        encode: (obj: Record<string | number, any>) => Uint8Array
        decode?: (buf: Buffer | Uint8Array) => any
    }
    cacheTtlMs?: number
    missRetryCooldownMs?: number
    liveFetchTimeoutMs?: number
    now?: () => number
    logger?: {
        log?: (...args: unknown[]) => void
        warn?: (...args: unknown[]) => void
        error?: (...args: unknown[]) => void
    }
}

export interface ResolveInitialNotifyModeOptions {
    fallbackBlock?: boolean
    forceRefresh?: boolean
}

const DEFAULT_CACHE_TTL_MS = 60_000
const DEFAULT_MISS_RETRY_COOLDOWN_MS = 5_000
const DEFAULT_LIVE_FETCH_TIMEOUT_MS = 4_000
const MAX_TROOP_LIST_PAGES = 20
const MAX_FRIEND_LIST_PAGES = 50
const FRIEND_LIST_PAGE_SIZE = 300

const toPbArray = (val: any): any[] => (Array.isArray(val) ? val : val !== undefined && val !== null ? [val] : [])

const toFinitePositiveNumber = (val: any): number => {
    if (val && typeof val === 'object' && typeof val.toNumber === 'function') {
        const num = Number(val.toNumber())
        return Number.isFinite(num) && num > 0 ? num : 0
    }
    const num = Number(val)
    return Number.isFinite(num) && num > 0 ? num : 0
}

const pbValueToBuffer = (val: any): Buffer => {
    if (Buffer.isBuffer(val)) return val
    if (val && typeof val.toBuffer === 'function') {
        const raw = val.toBuffer()
        return Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    }
    if (val instanceof Uint8Array) return Buffer.from(val)
    if (typeof val === 'string') return Buffer.from(val, 'utf8')
    return Buffer.alloc(0)
}

/**
 * Encodes non-negative integers as a Protobuf packed varint byte buffer.
 * On the wire, a length-delimited bytes field containing packed varints is
 * byte-for-byte identical to a `@ProtoPacked` repeated uint32/int32 field.
 */
export const encodePackedVarints = (values: readonly number[]): Buffer => {
    const bytes: number[] = []
    for (const raw of values) {
        let v = Math.trunc(Number(raw))
        if (!Number.isFinite(v) || v < 0) continue
        while (v >= 0x80) {
            bytes.push((v & 0x7f) | 0x80)
            v = Math.floor(v / 128)
        }
        bytes.push(v & 0x7f)
    }
    return Buffer.from(bytes)
}

/**
 * Decodes QQ NT `OidbSvcTrpcTcp.0xfd4_1` `extSnsFlagKey = 13579` value bytes.
 * Bytes 0..3 hold the header/timestamp prefix; any `0xff` byte at index >= 4
 * marks the friend chat as Do Not Disturb (消息免打扰).
 */
export const isFriendDndFlagEnabled = (raw: Buffer | Uint8Array | null | undefined): boolean => {
    if (!raw || raw.length <= 4) return false
    for (let i = 4; i < raw.length; i++) {
        if (raw[i] === 0xff) return true
    }
    return false
}

export const parseOidb0xfd4FriendNotifyModesPage = (
    rsp: any,
): {
    modes: Map<number, RoomNotifyMode>
    nextUin: number
    isEnd: boolean
    rawCount: number
} => {
    const modes = new Map<number, RoomNotifyMode>()
    const list = toPbArray(rsp?.[101])
    for (const friend of list) {
        const uin = toFinitePositiveNumber(friend?.[3])
        if (!uin) continue
        const extFlags = toPbArray(friend?.[10002])
        let dndBuf: Buffer | null = null
        for (const entry of extFlags) {
            if (toFinitePositiveNumber(entry?.[1]) === QQ_FRIEND_DND_SNS_FLAG_KEY) {
                dndBuf = pbValueToBuffer(entry?.[2])
            }
        }
        const mode: RoomNotifyMode = isFriendDndFlagEnabled(dndBuf)
            ? NOTIFY_MODE_RECEIVE_NO_NOTIFY
            : NOTIFY_MODE_NOTIFY
        modes.set(uin, mode)
    }
    const nextUin = toFinitePositiveNumber(rsp?.[2]?.[1])
    const isEnd = Boolean(rsp?.[3])
    return { modes, nextUin, isEnd, rawCount: list.length }
}

export const parseOidb0xfe5GroupMasks = (rsp: any): Map<number, RoomNotifyMode> => {
    const masks = new Map<number, RoomNotifyMode>()
    const list = toPbArray(rsp?.[2])
    for (const group of list) {
        const groupId = toFinitePositiveNumber(group?.[3])
        if (!groupId) continue
        const rawMask = Number(group?.[5]?.[7])
        const mode = normalizeNotifyMode(rawMask, true)
        if (mode !== undefined) {
            masks.set(groupId, mode)
        }
    }
    return masks
}

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<{ timedOut: boolean; value?: T }> => {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return { timedOut: false, value: await promise }
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
        const result = await Promise.race([
            promise.then((value) => ({ timedOut: false, value })),
            new Promise<{ timedOut: boolean }>((resolve) => {
                timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
            }),
        ])
        return result
    } finally {
        if (timer) clearTimeout(timer)
    }
}

export const createQQNotificationSettingsSync = (deps: QQNotificationSyncDeps) => {
    const cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    const missRetryCooldownMs = deps.missRetryCooldownMs ?? DEFAULT_MISS_RETRY_COOLDOWN_MS
    const liveFetchTimeoutMs = deps.liveFetchTimeoutMs ?? DEFAULT_LIVE_FETCH_TIMEOUT_MS
    const now = deps.now ?? (() => Date.now())
    const log = deps.logger?.log ?? ((...args: unknown[]) => console.log(...args))
    const warn = deps.logger?.warn ?? ((...args: unknown[]) => console.warn(...args))
    const logError = deps.logger?.error ?? ((...args: unknown[]) => console.error(...args))

    const groupMaskCache = new Map<number, RoomNotifyMode>()
    const friendModeCache = new Map<number, RoomNotifyMode>()
    const pendingRoomCreations = new Map<number, Promise<QQNotificationSyncRoomLike>>()
    let groupCacheFetchedAt = 0
    let friendCacheFetchedAt = 0
    let groupFetchInFlight: Promise<Map<number, RoomNotifyMode>> | null = null
    let friendFetchInFlight: Promise<Map<number, RoomNotifyMode>> | null = null

    const decodeMaybeBuffer = (rsp: any): any => {
        if ((Buffer.isBuffer(rsp) || rsp instanceof Uint8Array) && typeof deps.pb.decode === 'function') {
            return deps.pb.decode(rsp)
        }
        return rsp
    }

    const fetchGroupMasksOnce = async (): Promise<Map<number, RoomNotifyMode>> => {
        const bot = deps.getBot()
        if (!bot || !bot.isOnline()) return new Map()
        const masks = new Map<number, RoomNotifyMode>()
        let jceError: unknown = null
        try {
            let cookie: Buffer | null = null
            for (let page = 0; page < MAX_TROOP_LIST_PAGES; page++) {
                const GetTroopListReqV2Simplify = deps.jce.encodeStruct(
                    [bot.uin, 0, cookie, [], 1, 8, 0, 1, 1],
                    undefined,
                )
                const extra = {
                    req_id: (bot.seq_id || 0) + 1,
                    service: 'mqq.IMService.FriendListServiceServantObj',
                    method: 'GetTroopListReqV2Simplify',
                }
                const body = deps.jce.encodeWrapper({ GetTroopListReqV2Simplify }, extra)
                const blob = await bot.sendUni('friendlist.GetTroopListReqV2', body, 10)
                const nested = deps.jce.decode(blob)
                const list = Array.isArray(nested?.[5]) ? nested[5] : []
                for (const v of list) {
                    const groupId = Number(v?.[1])
                    const rawMask = Number(v?.[30])
                    if (!Number.isFinite(groupId) || groupId <= 0) continue
                    const mode = normalizeNotifyMode(rawMask, true)
                    if (mode !== undefined) {
                        masks.set(groupId, mode)
                    }
                }
                const nextCookie = nested?.[6]
                if (!Buffer.isBuffer(nextCookie) || nextCookie.length === 0) break
                cookie = nextCookie
            }
        } catch (err) {
            jceError = err
        }

        if (masks.size === 0 && typeof bot.sendOidbSvcTrpcTcp === 'function') {
            try {
                const reqBody = deps.pb.encode({
                    1: {
                        1: { 1: 1, 5: 1 },
                        3: { 5: 1, 6: 1, 7: 1 },
                    },
                })
                const rawRsp = await bot.sendOidbSvcTrpcTcp('OidbSvcTrpcTcp.0xfe5_2', reqBody)
                const parsed = parseOidb0xfe5GroupMasks(decodeMaybeBuffer(rawRsp))
                for (const [groupId, mode] of parsed) {
                    masks.set(groupId, mode)
                }
            } catch (oidbErr) {
                if (jceError) throw jceError
                throw oidbErr
            }
        } else if (masks.size === 0 && jceError) {
            throw jceError
        }

        if (masks.size > 0) {
            groupMaskCache.clear()
            for (const [groupId, mode] of masks) {
                groupMaskCache.set(groupId, mode)
            }
            groupCacheFetchedAt = now()
        }
        return masks
    }

    const fetchFriendModesOnce = async (): Promise<Map<number, RoomNotifyMode>> => {
        const bot = deps.getBot()
        if (!bot || !bot.isOnline() || typeof bot.sendOidbSvcTrpcTcp !== 'function') {
            return new Map()
        }
        const modes = new Map<number, RoomNotifyMode>()
        let nextUin = 0
        const seenCookies = new Set<number>()
        for (let page = 0; page < MAX_FRIEND_LIST_PAGES; page++) {
            const reqBody = deps.pb.encode({
                2: FRIEND_LIST_PAGE_SIZE,
                5: nextUin > 0 ? { 1: nextUin } : {},
                6: 1,
                10001: [
                    {
                        1: 1,
                        2: {
                            1: encodePackedVarints([QQ_USER_INFO_NICKNAME_KEY]),
                        },
                    },
                ],
                10002: encodePackedVarints([QQ_FRIEND_DND_SNS_FLAG_KEY]),
            })
            const rawRsp = await bot.sendOidbSvcTrpcTcp('OidbSvcTrpcTcp.0xfd4_1', reqBody)
            const parsed = parseOidb0xfd4FriendNotifyModesPage(decodeMaybeBuffer(rawRsp))
            for (const [uin, mode] of parsed.modes) {
                modes.set(uin, mode)
            }
            if (parsed.isEnd || parsed.nextUin <= 0 || parsed.rawCount === 0 || seenCookies.has(parsed.nextUin)) {
                break
            }
            seenCookies.add(parsed.nextUin)
            nextUin = parsed.nextUin
        }
        if (modes.size > 0) {
            friendModeCache.clear()
            for (const [uin, mode] of modes) {
                friendModeCache.set(uin, mode)
            }
            friendCacheFetchedAt = now()
        }
        return modes
    }

    const fetchGroupMasks = (force = false): Promise<Map<number, RoomNotifyMode>> => {
        if (!force && groupCacheFetchedAt > 0 && now() - groupCacheFetchedAt < cacheTtlMs) {
            return Promise.resolve(new Map(groupMaskCache))
        }
        if (groupFetchInFlight) return groupFetchInFlight
        const task = fetchGroupMasksOnce().finally(() => {
            if (groupFetchInFlight === task) {
                groupFetchInFlight = null
            }
        })
        groupFetchInFlight = task
        return task
    }

    const fetchFriendModes = (force = false): Promise<Map<number, RoomNotifyMode>> => {
        if (!force && friendCacheFetchedAt > 0 && now() - friendCacheFetchedAt < cacheTtlMs) {
            return Promise.resolve(new Map(friendModeCache))
        }
        if (friendFetchInFlight) return friendFetchInFlight
        const task = fetchFriendModesOnce().finally(() => {
            if (friendFetchInFlight === task) {
                friendFetchInFlight = null
            }
        })
        friendFetchInFlight = task
        return task
    }

    const resolveInitialRoomNotifyMode = async (
        roomId: number,
        options?: ResolveInitialNotifyModeOptions,
    ): Promise<RoomNotifyMode | undefined> => {
        const isGroup = roomId < 0
        const targetId = isGroup ? -roomId : roomId
        if (!Number.isFinite(targetId) || targetId <= 0) return undefined

        const cache = isGroup ? groupMaskCache : friendModeCache
        const fetchedAt = isGroup ? groupCacheFetchedAt : friendCacheFetchedAt
        const ageMs = fetchedAt > 0 ? now() - fetchedAt : Number.POSITIVE_INFINITY
        const cachedMode = cache.get(targetId)
        const shouldRefresh =
            options?.forceRefresh === true ||
            fetchedAt <= 0 ||
            ageMs >= cacheTtlMs ||
            (cachedMode === undefined && ageMs >= missRetryCooldownMs)

        if (!shouldRefresh && cachedMode !== undefined) {
            return cachedMode
        }

        const bot = deps.getBot()
        if (bot && bot.isOnline() && shouldRefresh) {
            try {
                const fetchPromise = isGroup ? fetchGroupMasks(true) : fetchFriendModes(true)
                const raced = await withTimeout(fetchPromise, liveFetchTimeoutMs)
                if (!raced.timedOut && raced.value) {
                    const liveMode = raced.value.get(targetId)
                    if (liveMode !== undefined) {
                        return liveMode
                    }
                } else if (raced.timedOut) {
                    warn(`[qqNotificationSync] 即时拉取 ${isGroup ? '群聊' : '私聊'} ${targetId} 通知设置超时`)
                }
            } catch (error) {
                warn(`[qqNotificationSync] 即时拉取 ${isGroup ? '群聊' : '私聊'} ${targetId} 通知设置失败:`, error)
            }
        }

        const fallbackCached = cache.get(targetId)
        if (fallbackCached !== undefined) return fallbackCached
        if (isGroup && options?.fallbackBlock === true) return NOTIFY_MODE_BLOCK
        return undefined
    }

    const syncAllRooms = async (
        storage: QQNotificationSyncStorageLike | null | undefined,
        onUpdated?: () => Promise<void>,
    ): Promise<QQNotificationSyncResult> => {
        const bot = deps.getBot()
        if (!bot || !bot.isOnline() || !storage) {
            return {
                ok: false,
                syncedGroups: 0,
                syncedFriends: 0,
                syncedTotal: 0,
                error: '当前未登录或存储未就绪',
            }
        }
        try {
            const [groupResult, friendResult] = await Promise.allSettled([
                fetchGroupMasks(true),
                fetchFriendModes(true),
            ])
            const groupMasks = groupResult.status === 'fulfilled' ? groupResult.value : new Map<number, RoomNotifyMode>()
            const friendModes =
                friendResult.status === 'fulfilled' ? friendResult.value : new Map<number, RoomNotifyMode>()

            if (groupResult.status === 'rejected' && friendResult.status === 'rejected') {
                throw groupResult.reason
            }
            if (groupResult.status === 'rejected') {
                warn('[syncQQNotificationSettings] 拉取群通知设置失败:', groupResult.reason)
            }
            if (friendResult.status === 'rejected') {
                warn('[syncQQNotificationSettings] 拉取好友免打扰设置失败:', friendResult.reason)
            }

            const groupDist: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0 }
            for (const mode of groupMasks.values()) {
                groupDist[mode] = (groupDist[mode] || 0) + 1
            }
            const friendDist: Record<number, number> = { 1: 0, 4: 0 }
            for (const mode of friendModes.values()) {
                friendDist[mode] = (friendDist[mode] || 0) + 1
            }

            const rooms = await storage.getAllRooms()
            let syncedGroups = 0
            let syncedFriends = 0
            for (const room of rooms) {
                if (room.roomId < 0) {
                    const groupId = -room.roomId
                    const mask = groupMasks.get(groupId)
                    if (mask !== undefined && room.notifyMode !== mask) {
                        await storage.updateRoom(room.roomId, {
                            notifyMode: mask,
                            priority: notifyModeToPriority(mask, true),
                        })
                        syncedGroups++
                    }
                } else if (room.roomId > 0) {
                    const mode = friendModes.get(room.roomId)
                    if (mode !== undefined && room.notifyMode !== mode) {
                        await storage.updateRoom(room.roomId, {
                            notifyMode: mode,
                            priority: notifyModeToPriority(mode, false),
                        })
                        syncedFriends++
                    }
                }
            }
            const syncedTotal = syncedGroups + syncedFriends
            log(
                `[syncQQNotificationSettings] groups=${groupMasks.size} groupDist=${JSON.stringify(groupDist)} friends=${friendModes.size} friendDist=${JSON.stringify(friendDist)} updatedGroups=${syncedGroups} updatedFriends=${syncedFriends}`,
            )
            if (syncedTotal > 0 && onUpdated) {
                await onUpdated()
            }
            return { ok: true, syncedGroups, syncedFriends, syncedTotal }
        } catch (error) {
            logError('同步 QQ 通知设置失败:', error)
            return {
                ok: false,
                syncedGroups: 0,
                syncedFriends: 0,
                syncedTotal: 0,
                error: error instanceof Error ? error.message : String(error),
            }
        }
    }

    const ensureRoomExists = async <TRoom extends QQNotificationSyncRoomLike>(
        storage: QQNotificationRoomCreateStorageLike<TRoom>,
        roomId: number,
        createDraftRoom: () => TRoom,
        options?: ResolveInitialNotifyModeOptions,
    ): Promise<{ room: TRoom; created: boolean }> => {
        const existing = await storage.getRoom(roomId)
        if (existing) {
            return { room: existing, created: false }
        }
        const pending = pendingRoomCreations.get(roomId)
        if (pending) {
            const createdRoom = (await pending) as TRoom
            const fresh = (await storage.getRoom(roomId)) || ({ ...createdRoom } as TRoom)
            return { room: fresh, created: false }
        }
        let createdHere = false
        const task = (async (): Promise<TRoom> => {
            const resolvedMode = await resolveInitialRoomNotifyMode(roomId, options)
            const existingAfterFetch = await storage.getRoom(roomId)
            if (existingAfterFetch) {
                return existingAfterFetch
            }
            const room = { ...createDraftRoom() }
            if (resolvedMode !== undefined) {
                const isGroup = roomId < 0
                room.notifyMode = resolvedMode
                room.priority = notifyModeToPriority(resolvedMode, isGroup)
            }
            await storage.addRoom(room)
            createdHere = true
            return (await storage.getRoom(roomId)) || room
        })()
        pendingRoomCreations.set(roomId, task)
        try {
            const saved = await task
            return { room: { ...saved }, created: createdHere }
        } finally {
            if (pendingRoomCreations.get(roomId) === task) {
                pendingRoomCreations.delete(roomId)
            }
        }
    }

    const warmCaches = async (): Promise<void> => {
        const bot = deps.getBot()
        if (!bot || !bot.isOnline()) return
        await Promise.allSettled([fetchGroupMasks(true), fetchFriendModes(true)])
    }

    const setCachedMode = (roomId: number, mode: RoomNotifyMode) => {
        if (roomId < 0) {
            groupMaskCache.set(-roomId, mode)
        } else if (roomId > 0) {
            friendModeCache.set(roomId, mode)
        }
    }

    const clear = () => {
        groupMaskCache.clear()
        friendModeCache.clear()
        pendingRoomCreations.clear()
        groupCacheFetchedAt = 0
        friendCacheFetchedAt = 0
        groupFetchInFlight = null
        friendFetchInFlight = null
    }

    return {
        fetchGroupMasks,
        fetchFriendModes,
        resolveInitialRoomNotifyMode,
        ensureRoomExists,
        syncAllRooms,
        warmCaches,
        setCachedMode,
        clear,
    }
}
