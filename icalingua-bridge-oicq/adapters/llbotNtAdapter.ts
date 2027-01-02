/**
 * LuckyLilliaBot NTQQ 协议直连适配器
 *
 * - 直接复用 ctx.nt*Api / ctx.qqProtocol / ctx.store / ctx.app 与可选 ctx.ffmpeg，绕过 OneBot shortId 与 Milky spec 限制
 * - 消息 _id 严格沿用 milkyMessageId.ts 编码（random=0, time=0），与既有 Milky PostgreSQL 数据字节级兼容
 * - 无模块级死单例，支持 Cordis 热重载与完整 dispose() 释放
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { fileURLToPath } from 'url'
import type { Socket } from 'socket.io'
import type oicqAdapter from './oicqAdapter'
import StorageProvider from '@icalingua/types/StorageProvider'
import SQLStorageProvider from '@icalingua/storage-providers/SQLStorageProvider'
import MongoStorageProvider from '@icalingua/storage-providers/MongoStorageProvider'
import RedisStorageProvider from '@icalingua/storage-providers/RedisStorageProvider'
import Room, { RoomNotifyMode } from '@icalingua/types/Room'
import Message, { MessageReaction } from '@icalingua/types/Message'
import IgnoreChatInfo from '@icalingua/types/IgnoreChatInfo'
import LoginForm from '@icalingua/types/LoginForm'
import SendMessageParams, { type SendMessageAck } from '@icalingua/types/SendMessageParams'
import type { SelfProfileActionResult, SelfProfileResponse } from '@icalingua/types/SelfProfile'
import type {
    MessageReactionRequest,
    MessageReactionUsersRequest,
    MessageReactionUsersResponse,
} from '@icalingua/types/Message'
import type MessagePageOptions from '@icalingua/types/MessagePage'
import type { MessagePagination, MessageSearchPagination } from '@icalingua/types/MessagePage'
import { executeMultiKeywordSearch, type MultiKeywordSearchRequest } from '../utils/multiKeywordSearch'

type GroupEssenceActionResult = { ok: boolean; error?: string }
type GroupEssenceListResult = { ok: boolean; messages?: any[]; isEnd?: boolean; error?: string }
type GroupManagementResult = { ok: boolean; error?: string }

export type LlbotLoginForm = Omit<LoginForm, 'storageType'> & {
    storageType?: LoginForm['storageType'] | 'mongodb'
    rdsPort?: number
    rdsPassword?: string
    rdsDb?: number
}
import type { MessageCalendarDay } from '@icalingua/types/MessageCalendar'
import { applyReactionUserIdChange, normalizeReactionUserIds } from '@icalingua/storage-providers/MessageReactions'
import { normalizeCalendarTzOffsetMinutes } from '@icalingua/storage-providers/MessageCalendar'
import type { Fetch7DaysHistoryOptions, FetchRoomHistoryResult } from '../utils/historySync'
import {
    buildRoomLastMessageFromMessage,
    prioritizeSyncTargets,
    shouldUpdateRoomLastMessage,
} from '../utils/historySync'
import createProcessMessage, { registerSilkDecodeCompleter } from '../utils/processMessage'
import createRoom from '../utils/createRoom'
import formatDate from '../utils/formatDate'
import clients from '../utils/clients'
import getSysInfo from '../utils/getSysInfo'
import { createGroupMembersFetcher } from '../utils/groupMembersFetch'
import { createSelfRecallTracker, handleSelfRecalledMessage, isRecalledBySelf } from '../utils/selfRecallHelper'
import { encodeGroupMessageId, encodePrivateMessageId, decodeMessageId } from '../utils/milkyMessageId'
import { buildClaimAck, extractMessageIdFromResult, sendMessageDedup } from '../utils/sendMessageDedup'
import { removeMessagesFromStorage } from '../utils/removeMessagesHelper'
import { inferNotifyMode, normalizeNotifyMode, notifyModeToPriority, priorityToNotifyMode } from '../utils/notifyMode'
import { pickUsableAtName } from '../utils/mentionDisplay'
import { acquireUploadedFile, isValidUploadHash, releaseUploadedFile } from '../utils/uploadFileManager'
import { setSilkRecordsDir, setSilkExternalDecoder } from '../utils/silkDecode'
import { encodeAudioBufferToSilk, setSilkExternalEncoder } from '../utils/silkEncode'
import { config } from '../providers/configManager'
import { broadcast, broadcastDatabaseUpgradeProgress } from '../providers/socketIoProvider'
import {
    decodeFriendDndIncPullResponse,
    decodeFriendNudgePush,
    decodeOidbBase,
    encodeFriendDndIncPullRequest,
} from '../utils/oidbPbMini'
import {
    addFlashFilesV2,
    applyFlashUploadV2,
    completeFlashFileV2,
    createFlashFileSetV2,
    sendFlashTransferNativeV2,
    submitFlashUploadV2,
} from '../utils/llbotFlashTransfer'
import {
    NT_AT_TYPE,
    NT_CHAT_TYPE,
    NT_ELEMENT_TYPE,
    NtForwardNodeInput,
    NtMessageLike,
    NtSendElementBuilders,
    applyPcmVolumeGain,
    assignForwardNodeSeqs,
    defaultNtSendElementBuilders,
    groupMsgMaskToNotifyMode,
    normalizeNtImageSummary,
    notifyModeToGroupMsgMask,
    ntElementsToOicqSegments,
    parseTextContentToNtElements,
} from '../utils/ntSegmentConverter'
import { extractReplySourceFromRawPb } from '../utils/ntForwardReplyPb'
import { buildHikariaMiraiSegment } from '../utils/hikariaPrivateProtocol'
import {
    NT_LONGMSG_AUTO_TEXT_BYTES,
    NtLongMsgSendError,
    canSendElementsUseLongMsg,
    downloadNtLongMsgInnerMessage,
    estimateSendElementsTextBytes,
    extractLongMsgResIdFromRawPb,
    mergeExpandedLongMsg,
    sendNtLongMsg,
} from '../utils/llbotLongMsg'

export interface LlbotFFmpegApi {
    version(): string
    silkVersion?(): string
    probe(inputPath: string): Promise<{ width: number; height: number; duration: number; format: string; size: number }>
    decodeAudio(inputPath: string, options: { sampleRate: number; channels: number }): Promise<Buffer>
    encodeAudio(
        pcm: Buffer,
        outputPath: string,
        options: { sampleRate: number; channels: number; format: string },
    ): Promise<void>
    transcodeAudio(inputPath: string, outputPath: string, options: { format: string }): Promise<void>
    thumbnail(inputPath: string, options?: { maxWidth?: number; maxHeight?: number; time?: number }): Promise<Buffer>
}

export interface LlbotNtFileCacheEntry {
    fileUuid?: string
    fileName?: string
    peerUid?: string
}

export interface LlbotNtContext {
    qqProtocol: {
        selfInfo: { uin: number | string; uid: string; nick?: string }
        sendPB?(cmd: string, pb: Buffer | Uint8Array): Promise<{ cmd: string; pb: Buffer | Uint8Array }>
    }
    app: {
        sendMessage(
            ctx: any,
            peer: { chatType: number; peerUid: string; guildId?: string },
            elements: any[],
            deleteAfterSentFiles?: string[],
        ): Promise<NtMessageLike>
    }
    store: {
        getMsgBySeq(peerUid: string, msgSeq: number): NtMessageLike | undefined
        getMsgByRandom?(peerUid: string, msgRandom: number): NtMessageLike | undefined
        getFileCacheById?(fileId: string): Promise<LlbotNtFileCacheEntry[]> | LlbotNtFileCacheEntry[]
        getTempChatInfo?(peerUid: string): Promise<{ groupCode: number } | undefined>
    }
    ntUserApi: any
    ntFriendApi: any
    ntGroupApi: any
    ntMsgApi: any
    ntFileApi: any
    ntSystemApi?: any
    ntWebApi?: any
    on(event: string, listener: (...args: any[]) => any): () => void
    get?(service: string): any
}

export interface LlbotNtAdapterOptions {
    ctx: LlbotNtContext
    loginForm: LlbotLoginForm
    dataDir: string
    audioGain?: number
    /** 收到语音消息时是否自动异步调用 translatePtt2Text 并附加结果到消息 content（默认 true） */
    autoTranscribeVoice?: boolean
    getFFmpeg?: () => LlbotFFmpegApi | undefined
    sendElementBuilders?: Partial<NtSendElementBuilders>
    /** 协议层构建图片/视频/语音元素的可选回调（在插件中可注入 plugin-nt-protocol 的 SendElement） */
    createPicElement?: (filePath: string, subType: number, summary: string) => Promise<any>
    createVideoElement?: (filePath: string, thumbPath?: string) => Promise<any>
    createPttElement?: (filePath: string) => Promise<any>
    logger?: {
        log?: (...args: unknown[]) => void
        warn?: (...args: unknown[]) => void
        error?: (...args: unknown[]) => void
    }
}

export type LlbotNtAdapterInstance = typeof oicqAdapter & {
    start(): Promise<void>
    stop(): Promise<void>
    readonly isRunning: boolean
}

const MEMBER_CACHE_TTL = 5 * 60 * 1000
const GROUP_LIST_CACHE_TTL = 60 * 1000

const safeCall = (cb: unknown, ...args: any[]) => {
    if (typeof cb === 'function') {
        ;(cb as (...a: any[]) => any)(...args)
    }
}

const mapGroupRole = (role: number | undefined): 'owner' | 'admin' | 'member' => {
    // NTQQ GroupMemberRole: 4=Owner, 3=Admin, 2=Normal
    if (role === 4) return 'owner'
    if (role === 3) return 'admin'
    return 'member'
}

const mapSex = (sex: number | string | undefined): 'male' | 'female' | 'unknown' => {
    if (sex === 1 || sex === 'male') return 'male'
    if (sex === 2 || sex === 'female') return 'female'
    return 'unknown'
}

const parseBknFromSkey = (skey: string): number => {
    if (!skey) return 0
    let hash = 5381
    for (let i = 0; i < skey.length; i++) {
        hash += (hash << 5) + skey.charCodeAt(i)
    }
    return hash & 0x7fffffff
}

const encodeNtMessageId = (msg: NtMessageLike, selfUin: number): string => {
    const isGroup = msg.chatType === NT_CHAT_TYPE.Group
    if (isGroup) {
        return encodeGroupMessageId(Number(msg.peerUin), Number(msg.senderUin), Number(msg.msgSeq), 0)
    }
    const isSelf = Number(msg.senderUin) === selfUin
    return encodePrivateMessageId(Number(msg.peerUin), Number(msg.msgSeq), 0, isSelf)
}

const normalizeDataDir = (dir: string): string => {
    const resolved = path.resolve(dir)
    if (!fs.existsSync(resolved)) fs.mkdirSync(resolved, { recursive: true })
    return resolved
}

const decodeBase64Data = (raw: string): Buffer => {
    const cleaned = raw.replace(/^data:[^;]+;base64,/i, '').replace(/^base64:\/\//i, '')
    return Buffer.from(cleaned, 'base64')
}

const inferImageExtension = (buf: Buffer): string => {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png'
    if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return '.gif'
    if (
        buf.length >= 12 &&
        buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buf.subarray(8, 12).toString('ascii') === 'WEBP'
    )
        return '.webp'
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg'
    return '.bin'
}

const parseImageDimensions = (buf: Buffer): { width: number; height: number } => {
    // PNG
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
    // GIF
    if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
        return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
    }
    // JPEG SOF0/SOF2
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
        let offset = 2
        while (offset + 9 < buf.length) {
            if (buf[offset] !== 0xff) break
            const marker = buf[offset + 1]
            if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
                return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) }
            }
            const len = buf.readUInt16BE(offset + 2)
            if (len < 2) break
            offset += 2 + len
        }
    }
    return { width: 0, height: 0 }
}

export const buildRedisConnStr = (loginForm: {
    rdsHost?: string
    rdsPort?: number
    rdsPassword?: string
    rdsDb?: number
}): string => {
    const rawHost = String(loginForm.rdsHost || '127.0.0.1').trim()
    if (/^rediss?:\/\//i.test(rawHost)) return rawHost
    const hasPort = /:\d+$/.test(rawHost)
    const port = Number(loginForm.rdsPort)
    const hostPart = hasPort ? rawHost : `${rawHost}:${Number.isFinite(port) && port > 0 ? Math.trunc(port) : 6379}`
    const authPart = loginForm.rdsPassword ? `:${encodeURIComponent(String(loginForm.rdsPassword))}@` : ''
    const dbNum = Number(loginForm.rdsDb)
    const dbPart = Number.isInteger(dbNum) && dbNum >= 0 ? `/${dbNum}` : ''
    return `redis://${authPart}${hostPart}${dbPart}`
}

export const createStorageInstance = (uin: number, loginForm: LlbotLoginForm, dataDir: string): StorageProvider => {
    const type: string = loginForm.storageType || 'sqlite'
    if (type === 'mongodb' || type === 'mdb') {
        const mongo = new MongoStorageProvider(loginForm.mdbConnStr || 'mongodb://localhost', String(uin), dataDir)
        mongo.onUpgradeProgress = (progress) => broadcastDatabaseUpgradeProgress(progress)
        return mongo
    }
    if (type === 'redis') {
        const redis = new RedisStorageProvider(buildRedisConnStr(loginForm), String(uin), dataDir)
        redis.onUpgradeProgress = (progress) => broadcastDatabaseUpgradeProgress(progress)
        return redis
    }
    if (type === 'pg' || type === 'mysql') {
        const sqlProvider = new SQLStorageProvider(
            String(uin),
            type,
            {
                host: loginForm.sqlHost || '127.0.0.1',
                user: loginForm.sqlUsername || '',
                password: loginForm.sqlPassword || '',
                database: loginForm.sqlDatabase || '',
                searchDataPath: dataDir,
            },
            console.error,
        )
        sqlProvider.onUpgradeProgress = (progress) => broadcastDatabaseUpgradeProgress(progress)
        return sqlProvider
    }
    const sqlProvider = new SQLStorageProvider(
        String(uin),
        'sqlite3',
        {
            dataPath: dataDir,
            searchDataPath: dataDir,
        },
        console.error,
    )
    sqlProvider.onUpgradeProgress = (progress) => broadcastDatabaseUpgradeProgress(progress)
    return sqlProvider
}

const isUsablePttBuffer = (buf: Buffer): boolean => {
    const head = buf.subarray(0, 10).toString('latin1')
    return head.startsWith('#!SILK_V3') || head.startsWith('\x02#!SILK_V3') || head.startsWith('#!AMR')
}

export const appendVoiceTranscriptToContent = (existingContent: string | undefined, transcript: string): string => {
    const normalized = transcript.trim()
    if (!normalized) return existingContent || ''
    const current = existingContent || ''
    if (!current.trim()) return normalized
    if (current.includes(normalized)) return current
    return `${current.replace(/\n+$/, '')}\n${normalized}`
}

export function createLlbotNtAdapter(options: LlbotNtAdapterOptions): LlbotNtAdapterInstance {
    const { ctx, loginForm } = options
    const dataDir = normalizeDataDir(options.dataDir)
    const audioGain =
        Number.isFinite(Number(options.audioGain)) && Number(options.audioGain) > 0 ? Number(options.audioGain) : 1
    const autoTranscribeVoice = options.autoTranscribeVoice !== false
    const logger = options.logger || console
    const builders: NtSendElementBuilders = {
        ...defaultNtSendElementBuilders,
        ...(options.sendElementBuilders || {}),
    }

    const uin = Number(ctx.qqProtocol.selfInfo.uin)
    const selfUid = ctx.qqProtocol.selfInfo.uid
    let nickname = ctx.qqProtocol.selfInfo.nick || String(uin)
    let bkn = 0
    let running = false
    let storage: StorageProvider | null = null
    let sendOnlineDataInterval: ReturnType<typeof setInterval> | null = null
    let bknInterval: ReturnType<typeof setInterval> | null = null
    let backendInfo = '\nBackend: LuckyLilliaBot NTQQ (direct plugin)'
    let historySyncStopRequested = false
    let historySyncRunning = false
    const disposers: Array<() => void> = []
    const activeRoomFetches = new Map<number, { promise: Promise<FetchRoomHistoryResult>; stopRequested: boolean }>()
    // 串行化同一消息的并发回写（如 SILK 解码与语音转写），避免读改写互相覆盖
    const messageMutationLocks = new Map<string, Promise<void>>()
    const withMessageMutationLock = async <T>(roomId: number, messageId: string, fn: () => Promise<T>): Promise<T> => {
        const key = `${roomId}:${messageId}`
        const prev = messageMutationLocks.get(key) || Promise.resolve()
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const chain = prev.then(() => gate)
        messageMutationLocks.set(key, chain)
        await prev
        try {
            return await fn()
        } finally {
            release()
            if (messageMutationLocks.get(key) === chain) {
                messageMutationLocks.delete(key)
            }
        }
    }
    const selfRecallTracker = createSelfRecallTracker()
    let lastReceivedMessageInfo = { timestamp: 0, id: 0 }
    const memberInfoCache = new Map<string, { info: any; timestamp: number }>()
    const groupMaskCache = new Map<number, { mode: RoomNotifyMode; timestamp: number }>()
    const friendModeCache = new Map<number, { mode: RoomNotifyMode; timestamp: number }>()
    let friendModeCacheFetchedAt = 0
    let groupListCache: { groups: any[]; timestamp: number } | null = null
    // 缓存群文件元信息（是否目录、所在目录、busId），避免用 fid.startsWith('/') 误判群文件
    const gfsEntryCache = new Map<number, Map<string, { isDir: boolean; pid: string; busid: number }>>()
    const LONGMSG_CACHE_LIMIT = 128
    const LONGMSG_ECHO_TIMEOUT_MS = 5000
    const HANDLED_LOCAL_SENT_TTL_MS = 60_000
    const longMsgCache = new Map<string, Buffer>()
    const inFlightLongMsgs = new Map<string, Promise<Buffer | null>>()
    const handledLocalSentRandoms = new Map<string, number>()

    const setLongMsgCache = (resId: string, bytes: Buffer) => {
        if (longMsgCache.has(resId)) {
            longMsgCache.delete(resId)
        }
        longMsgCache.set(resId, bytes)
        while (longMsgCache.size > LONGMSG_CACHE_LIMIT) {
            const oldestKey = longMsgCache.keys().next().value
            if (oldestKey === undefined) break
            longMsgCache.delete(oldestKey)
        }
    }

    const getLongMsgCache = (resId: string): Buffer | undefined => {
        const hit = longMsgCache.get(resId)
        if (!hit) return undefined
        // 刷新 LRU 顺序
        longMsgCache.delete(resId)
        longMsgCache.set(resId, hit)
        return hit
    }

    const pruneHandledLocalSentRandoms = (now = Date.now()) => {
        for (const [key, expiresAt] of handledLocalSentRandoms) {
            if (expiresAt <= now) {
                handledLocalSentRandoms.delete(key)
            }
        }
    }

    const markLocalSentRandomHandled = (peerUid: string, random: number) => {
        pruneHandledLocalSentRandoms()
        handledLocalSentRandoms.set(`${peerUid}:${random >>> 0}`, Date.now() + HANDLED_LOCAL_SENT_TTL_MS)
    }

    const consumeLocalSentRandomHandled = (peerUid: string, random: number): boolean => {
        pruneHandledLocalSentRandoms()
        const key = `${peerUid}:${random >>> 0}`
        if (!handledLocalSentRandoms.has(key)) return false
        handledLocalSentRandoms.delete(key)
        return true
    }

    const expandIncomingNtLongMsg = async (ntMsg: NtMessageLike): Promise<NtMessageLike> => {
        if (!ntMsg?.rawPb) return ntMsg
        const resId = extractLongMsgResIdFromRawPb(ntMsg.rawPb)
        if (!resId) return ntMsg

        const cached = getLongMsgCache(resId)
        if (cached) {
            try {
                return mergeExpandedLongMsg(ntMsg, cached)
            } catch (err) {
                logger.warn?.('[llbot-nt] merge cached longmsg failed:', err)
                return ntMsg
            }
        }

        if (typeof ctx.qqProtocol.sendPB !== 'function') return ntMsg
        const sendPB = ctx.qqProtocol.sendPB.bind(ctx.qqProtocol)
        let pending = inFlightLongMsgs.get(resId)
        if (!pending) {
            pending = downloadNtLongMsgInnerMessage(sendPB, selfUid, resId)
                .then((bytes) => {
                    if (bytes) setLongMsgCache(resId, bytes)
                    return bytes
                })
                .catch((err) => {
                    logger.warn?.('[llbot-nt] download longmsg failed:', err)
                    return null
                })
                .finally(() => {
                    inFlightLongMsgs.delete(resId)
                })
            inFlightLongMsgs.set(resId, pending)
        }
        const innerBytes = await pending
        if (!innerBytes) return ntMsg
        try {
            return mergeExpandedLongMsg(ntMsg, innerBytes)
        } catch (err) {
            logger.warn?.('[llbot-nt] merge downloaded longmsg failed:', err)
            return ntMsg
        }
    }
    // 强制刷新 rkey 冷却时间，避免多张过期图片同时 onImageError 时反复发包
    const FORCED_RKEY_REFRESH_COOLDOWN_MS = 15_000
    let lastForcedRkeyRefreshAt = 0
    let fallbackRkeyCache: { private_rkey: string; group_rkey: string; expired_time: number } | null = null
    const NUDGE_PEER_CACHE_TTL_MS = 10_000
    const recentRawFriendNudgePeers: Array<{ peerUin: number; action: string; suffix: string; at: number }> = []
    const recentSentFriendPokes: Array<{ peerUin: number; isSelf: boolean; at: number }> = []

    const pruneNudgeCaches = (now = Date.now()) => {
        while (recentRawFriendNudgePeers.length && now - recentRawFriendNudgePeers[0].at > NUDGE_PEER_CACHE_TTL_MS) {
            recentRawFriendNudgePeers.shift()
        }
        while (recentSentFriendPokes.length && now - recentSentFriendPokes[0].at > NUDGE_PEER_CACHE_TTL_MS) {
            recentSentFriendPokes.shift()
        }
    }

    const consumeRecentFriendNudgePeer = (action: string, suffix: string): number => {
        pruneNudgeCaches()
        for (let i = recentRawFriendNudgePeers.length - 1; i >= 0; i--) {
            const entry = recentRawFriendNudgePeers[i]
            if (entry.action === action && entry.suffix === suffix) {
                recentRawFriendNudgePeers.splice(i, 1)
                return entry.peerUin
            }
        }
        if (recentRawFriendNudgePeers.length > 0) {
            return recentRawFriendNudgePeers.pop()!.peerUin
        }
        if (recentSentFriendPokes.length > 0) {
            return recentSentFriendPokes.pop()!.peerUin
        }
        return 0
    }

    const getGroupMemberDisplayName = async (groupId: number, memberUin: number): Promise<string> => {
        if (!memberUin) return ''
        const cacheKey = `${groupId}:${memberUin}`
        const cached = memberInfoCache.get(cacheKey)
        if (cached && Date.now() - cached.timestamp < MEMBER_CACHE_TTL) {
            return cached.info?.card || cached.info?.nickname || String(memberUin)
        }
        try {
            const m = await ctx.ntGroupApi.getGroupMemberByUin?.(groupId, memberUin, false)
            if (m) {
                return m.cardName || m.nick || String(memberUin)
            }
        } catch {
            // 查成员失败时退回 QQ 号
        }
        return String(memberUin)
    }

    const notifyPokeResultError = (res: any) => {
        const code = Number(res?.errorCode || 0)
        if (!code) return
        if (code === 1002) {
            clients.messageError('对方已关闭头像双击功能')
        } else {
            clients.messageError(res?.errorMsg || `戳一戳失败 (${code})`)
        }
    }

    const sendPrivatePokeWithCheck = async (friendUin: number, isSelf: boolean) => {
        pruneNudgeCaches()
        recentSentFriendPokes.push({ peerUin: friendUin, isSelf, at: Date.now() })
        const res = await ctx.ntFriendApi.sendFriendNudge(friendUin, isSelf)
        notifyPokeResultError(res)
        return res
    }

    const sendGroupPokeWithCheck = async (groupId: number, targetUin: number) => {
        const res = await ctx.ntGroupApi.sendGroupNudge(groupId, targetUin)
        notifyPokeResultError(res)
        return res
    }

    const normalizeRkeyValue = (rawRkey?: string): string => {
        if (!rawRkey) return ''
        return rawRkey
            .trim()
            .replace(/^[?&]+/, '')
            .replace(/^rkey=/, '')
    }

    const applyRkeyToNtUrl = (rawUrl: string, rawRkey?: string): string => {
        const value = normalizeRkeyValue(rawRkey)
        if (!value) return rawUrl
        if (/[?&]rkey=/i.test(rawUrl)) {
            return rawUrl.replace(/([?&])rkey=[^&#]*/i, `$1rkey=${value}`)
        }
        const hashIdx = rawUrl.indexOf('#')
        const base = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl
        const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : ''
        const sep = base.includes('?') ? '&' : '?'
        return `${base}${sep}rkey=${value}${hash}`
    }

    const isEmptyMd5LegacyPicUrl = (url: string): boolean =>
        /^https?:\/\/[^/]+\/gchatpic_new\/0\/0-0-\/0(?:$|[?#])/i.test(url)

    const getFreshRkeyData = async (
        forceRefresh = false,
    ): Promise<{ private_rkey: string; group_rkey: string } | null> => {
        const nowMs = Date.now()
        const shouldForce = forceRefresh && nowMs - lastForcedRkeyRefreshAt >= FORCED_RKEY_REFRESH_COOLDOWN_MS
        const rkeyManager = ctx.ntFileApi?.rkeyManager
        if (rkeyManager && typeof rkeyManager.getRkey === 'function') {
            if (shouldForce) lastForcedRkeyRefreshAt = nowMs
            try {
                const data = await rkeyManager.getRkey(shouldForce)
                if (data && (data.private_rkey || data.group_rkey)) {
                    return {
                        private_rkey: data.private_rkey || '',
                        group_rkey: data.group_rkey || '',
                    }
                }
            } catch {
                // rkey 刷新失败时继续尝试回退 getRKey
            }
        }
        const nowSec = nowMs / 1000
        if (
            !shouldForce &&
            fallbackRkeyCache &&
            (fallbackRkeyCache.private_rkey || fallbackRkeyCache.group_rkey) &&
            nowSec < fallbackRkeyCache.expired_time
        ) {
            return fallbackRkeyCache
        }
        if (typeof ctx.ntFileApi?.getRKey === 'function') {
            if (shouldForce) lastForcedRkeyRefreshAt = nowMs
            try {
                const res = await ctx.ntFileApi.getRKey()
                if (res && (res.privateRKey || res.groupRKey || res.private_rkey || res.group_rkey)) {
                    fallbackRkeyCache = {
                        private_rkey: res.privateRKey || res.private_rkey || '',
                        group_rkey: res.groupRKey || res.group_rkey || '',
                        expired_time: Number(res.expiredTime || res.expired_time || nowSec + 3600),
                    }
                    return fallbackRkeyCache
                }
            } catch {
                return fallbackRkeyCache
            }
        }
        return fallbackRkeyCache
    }

    const extractValidFileUrl = (res: any, fallbackFileName?: string): string => {
        if (!res || (typeof res.retCode === 'number' && res.retCode !== 0)) return ''
        const rawUrl = typeof res.url === 'string' ? res.url.trim() : ''
        // WHATWG new URL 会把 https:///ftn_handler//... 的 ftn_handler 误解析为 hostname，先拦截空 host 和空 token
        if (!rawUrl || !/^https?:\/\/[^/]+/i.test(rawUrl) || rawUrl.includes('/ftn_handler//')) return ''
        if (fallbackFileName && rawUrl.endsWith('?fname=')) {
            return `${rawUrl}${encodeURIComponent(fallbackFileName)}`
        }
        return rawUrl
    }

    const resolveGroupFileUrl = async (groupId: number, fid: string, fileName?: string): Promise<string> => {
        if (!groupId || !fid || typeof ctx.ntFileApi?.getFileUrl !== 'function') return ''
        let resolvedName = fileName || ''
        if (!resolvedName && typeof ctx.store?.getFileCacheById === 'function') {
            try {
                const cached = await ctx.store.getFileCacheById(fid)
                resolvedName = cached?.[0]?.fileName || ''
            } catch {
                // 缓存查询失败不影响取下载地址
            }
        }
        const res = await ctx.ntFileApi.getFileUrl(fid, true, String(groupId))
        return extractValidFileUrl(res, resolvedName)
    }

    const resolvePrivateFileUrl = async (fileUuid: string, peerUid?: string, fileName?: string): Promise<string> => {
        if (!fileUuid || typeof ctx.ntFileApi?.getFileUrl !== 'function') return ''
        // 0xe37_1200 取收到的私聊文件需传 selfUid，自己发送的私聊文件才需回退传对方 peerUid
        const candidates = [selfUid, peerUid].filter(
            (uid, idx, arr): uid is string => Boolean(uid) && arr.indexOf(uid) === idx,
        )
        for (const receiverUid of candidates) {
            try {
                const res = await ctx.ntFileApi.getFileUrl(fileUuid, false, receiverUid)
                const url = extractValidFileUrl(res, fileName)
                if (url) return url
            } catch {
                // 尝试下一个 receiverUid 候选
            }
        }
        return ''
    }

    const extractValidHttpUrl = (res: any): string => {
        const raw = typeof res === 'string' ? res : typeof res?.url === 'string' ? res.url : ''
        const trimmed = raw.trim()
        if (!trimmed || !/^https?:\/\/[^/]+/i.test(trimmed)) return ''
        return trimmed
    }

    const resolveNtVideoUrl = async (
        fileUuid: string,
        isGroup: boolean,
        tryAlternateScene = false,
    ): Promise<string> => {
        const normalizedUuid = String(fileUuid || '').trim()
        if (!normalizedUuid || typeof ctx.ntFileApi?.getVideoUrl !== 'function') return ''
        const scenes = tryAlternateScene ? [isGroup, !isGroup] : [isGroup]
        for (const groupScene of scenes) {
            try {
                const res = await ctx.ntFileApi.getVideoUrl(normalizedUuid, groupScene)
                const url = extractValidHttpUrl(res)
                if (url) return url
            } catch {
                // 尝试备用场景
            }
        }
        return ''
    }

    const extractPrivateFileId = (rawFid: string): string => {
        const parts = String(rawFid || '').split('|')
        return parts.length >= 2 && /^\d+$/.test(parts[0]) ? parts[1] : parts[0]
    }

    const replaceNtImageRkey = async (url: string, forceRefresh = false): Promise<string> => {
        if (typeof url !== 'string' || !url.includes('/download')) return url
        try {
            const parsed = new URL(url)
            if (
                (parsed.hostname !== 'multimedia.nt.qq.com.cn' && parsed.hostname !== 'gchat.qpic.cn') ||
                parsed.pathname !== '/download'
            ) {
                return url
            }
            const appid = parsed.searchParams.get('appid')
            if (appid !== '1406' && appid !== '1407') return url
            const rkeyData = await getFreshRkeyData(forceRefresh)
            const rkey = appid === '1406' ? rkeyData?.private_rkey : rkeyData?.group_rkey
            return rkey ? applyRkeyToNtUrl(url, rkey) : url
        } catch {
            return url
        }
    }

    const refreshStoredFileUrl = async (
        storedFile: Message['file'] | undefined,
        isGroup: boolean,
        groupId: number,
        peerUid: string,
    ): Promise<string> => {
        if (!storedFile) return ''
        const mime = typeof storedFile.type === 'string' ? storedFile.type.toLowerCase() : ''
        const fid = typeof storedFile.fid === 'string' ? storedFile.fid.trim() : ''
        const storedUrl = typeof storedFile.url === 'string' ? storedFile.url.trim() : ''
        const hasRealFid = Boolean(fid) && !fid.startsWith('protobuf://')

        if (mime.startsWith('video/')) {
            let candidateUuid = hasRealFid ? fid : ''
            if (!candidateUuid && storedUrl) {
                try {
                    candidateUuid = new URL(storedUrl).searchParams.get('fileid') || ''
                } catch {}
            }
            if (candidateUuid) {
                const videoUrl = await resolveNtVideoUrl(candidateUuid, isGroup, true)
                if (videoUrl) return videoUrl
            }
            if (hasRealFid) {
                const fileUrl = isGroup
                    ? await resolveGroupFileUrl(groupId, fid, storedFile.name)
                    : await resolvePrivateFileUrl(extractPrivateFileId(fid), peerUid, storedFile.name)
                if (fileUrl) return fileUrl
            }
            return ''
        }

        if (mime.startsWith('audio/') && hasRealFid && typeof ctx.ntFileApi?.getPttUrl === 'function') {
            const pttUrl = extractValidHttpUrl(await ctx.ntFileApi.getPttUrl(fid, isGroup).catch(() => ''))
            if (pttUrl) return pttUrl
            return ''
        }

        // 优先按 fid 刷新文件链接（含以文件形式发送的图片 image/png 等），避免被普通图片 rkey 分支截胡
        if (hasRealFid) {
            const fileUrl = isGroup
                ? await resolveGroupFileUrl(groupId, fid, storedFile.name)
                : await resolvePrivateFileUrl(extractPrivateFileId(fid), peerUid, storedFile.name)
            if (fileUrl) return fileUrl
        }

        if (mime.startsWith('image/') && storedUrl && !hasRealFid && !storedUrl.includes('/ftn_handler/')) {
            const refreshedPic = await replaceNtImageRkey(storedUrl, true)
            if (
                refreshedPic &&
                (refreshedPic !== storedUrl || !refreshedPic.includes('/download') || /[?&]rkey=/i.test(refreshedPic))
            ) {
                return refreshedPic
            }
        }

        return ''
    }

    const processMessageRkey = async (message: Message | null | undefined): Promise<void> => {
        if (!message) return
        if (message.file?.url) {
            message.file.url = await replaceNtImageRkey(message.file.url)
        }
        if (Array.isArray(message.files)) {
            for (const file of message.files) {
                if (file?.url) {
                    file.url = await replaceNtImageRkey(file.url)
                }
            }
        }
        if (message.replyMessage?.file?.url) {
            message.replyMessage.file.url = await replaceNtImageRkey(message.replyMessage.file.url)
        }
        if (Array.isArray((message.replyMessage as any)?.files)) {
            for (const file of (message.replyMessage as any).files) {
                if (file?.url) {
                    file.url = await replaceNtImageRkey(file.url)
                }
            }
        }
    }

    // 历史页一次可能包含多张 NT 图片；并发处理但限制凭据刷新请求，避免 Promise.all 瞬间打满接口。
    const RKEY_CONCURRENCY = 4
    const processMessagesRkey = async (messages: Message[]): Promise<void> => {
        let next = 0
        const worker = async () => {
            while (next < messages.length) {
                const index = next++
                await processMessageRkey(messages[index])
            }
        }
        await Promise.all(Array.from({ length: Math.min(RKEY_CONCURRENCY, messages.length) }, () => worker()))
    }

    const reportLatestMessageRead = async (roomId: number, messages?: Message[]) => {
        const list = messages ?? (await storage?.fetchMessages(roomId, {}, 10)) ?? []
        for (let i = list.length - 1; i >= 0; i--) {
            const id = list[i]?._id
            if (typeof id === 'string') {
                const decoded = decodeMessageId(id)
                if (decoded && decoded.messageSeq > 0) {
                    await adapterImpl.reportRead(id)
                    return
                }
            }
        }
    }

    const getFFmpeg = (): LlbotFFmpegApi | undefined => options.getFFmpeg?.() ?? ctx.get?.('ffmpeg')

    const registerListener = (event: string, listener: (...args: any[]) => any) => {
        const dispose = ctx.on(event, (...args: any[]) => {
            if (!running) return
            try {
                const res = listener(...args)
                if (res && typeof res.then === 'function') {
                    return res.catch((err: unknown) => logger.error?.(`[llbot-nt] event ${event} failed:`, err))
                }
                return res
            } catch (err) {
                logger.error?.(`[llbot-nt] event ${event} error:`, err)
            }
        })
        if (typeof dispose === 'function') {
            disposers.push(dispose)
        }
    }

    const sendOnlineState = (target?: Socket) => {
        clients.sendOnlineData(
            {
                online: true,
                canSearchEmoticons: typeof ctx.ntMsgApi?.getRecommendFace === 'function',
                canSetMessageReaction: true,
                nick: nickname,
                uin,
                sysInfo: getSysInfo() + backendInfo,
                bkn,
            },
            target,
        )
    }

    const getCookiesString = async (domain: string): Promise<string> => {
        const raw = await ctx.ntWebApi?.getCookies?.(domain)
        if (!raw) return ''
        if (typeof raw === 'string') return raw
        if (typeof raw === 'object') {
            const cookiesObj: Record<string, any> = { ...raw }
            if (!cookiesObj.p_skey && typeof ctx.ntUserApi?.getPSkey === 'function') {
                try {
                    const psKeys = await ctx.ntUserApi.getPSkey([domain])
                    const pSkey =
                        psKeys instanceof Map
                            ? psKeys.get(domain)
                            : psKeys && typeof psKeys === 'object'
                              ? psKeys[domain]
                              : undefined
                    if (pSkey) cookiesObj.p_skey = pSkey
                } catch {
                    // getPSkey 失败时继续返回已有 cookies
                }
            }
            return Object.entries(cookiesObj)
                .filter(([, v]) => v !== undefined && v !== null && v !== '')
                .map(([k, v]) => `${k}=${v}`)
                .join('; ')
        }
        return ''
    }

    const refreshBkn = async () => {
        try {
            const cookies = await getCookiesString('qun.qq.com')
            const match = cookies ? cookies.match(/(?:^|;\s*)(?:skey|p_skey)=([^;]+)/) : null
            if (match?.[1]) {
                bkn = parseBknFromSkey(match[1])
            }
        } catch {
            // bkn 非关键信息，失败保持原值
        }
    }

    const mapNtGroup = (g: any) => {
        const groupId = Number(g.groupCode)
        const groupName = g.groupName || String(g.groupCode)
        const groupRemark = g.remark || ''
        return {
            group_id: groupId,
            group_name: groupName,
            group_remark: groupRemark,
            member_count: Number(g.memberCount || 0),
            max_member_count: Number(g.maxMemberCount || 0),
            owner_id: Number(g.ownerUin || 0),
            admin_flag: g.memberRole === 3 || g.memberRole === 4,
            last_join_time: 0,
            last_sent_time: 0,
            shutup_time_whole: Number(g.groupShutupExpireTime || 0),
            shutup_time_me: Number(g.personShutupExpireTime || 0),
            create_time: Number(g.createdAt || 0),
            grade: 0,
            active_member_count: 0,
            avatar_flag: 0,
            msgMask: g.msgMask,
            sc: `${groupName}${groupRemark}${groupId}`.toUpperCase(),
        }
    }

    const mapNtMember = (m: any, groupId: number) => ({
        group_id: groupId,
        user_id: Number(m.uin),
        nickname: m.nick || String(m.uin),
        card: m.cardName || '',
        sex: mapSex(m.sex),
        age: Number(m.age || 0),
        area: '',
        level: Number(m.level ?? m.memberLevel ?? 0),
        qq_level: 0,
        join_time: Number(m.joinedAt ?? m.joinTime ?? 0),
        last_sent_time: Number(m.lastSpokeAt ?? m.lastSpeakTime ?? 0),
        title_expire_time: 0,
        shutup_time: Number(m.shutupExpireTime ?? m.shutUpTime ?? 0),
        update_time: 0,
        role: mapGroupRole(m.role),
        title: m.specialTitle || m.memberSpecialTitle || '',
    })

    const resolveGroupNotifyMode = async (groupId: number, forceUpdate = false): Promise<RoomNotifyMode | null> => {
        const cached = groupMaskCache.get(groupId)
        if (!forceUpdate && cached && Date.now() - cached.timestamp < GROUP_LIST_CACHE_TTL) {
            return cached.mode
        }
        try {
            const groups = await ctx.ntGroupApi.getGroups(forceUpdate)
            if (Array.isArray(groups)) {
                groupListCache = { groups, timestamp: Date.now() }
                for (const g of groups) {
                    if (g?.msgMask !== undefined) {
                        groupMaskCache.set(Number(g.groupCode), {
                            mode: groupMsgMaskToNotifyMode(g.msgMask),
                            timestamp: Date.now(),
                        })
                    }
                }
            }
            return groupMaskCache.get(groupId)?.mode ?? null
        } catch {
            return cached?.mode ?? null
        }
    }

    const fetchFriendNotifyModes = async (forceUpdate = false): Promise<Map<number, RoomNotifyMode>> => {
        if (typeof ctx.qqProtocol.sendPB !== 'function') return new Map()
        if (
            !forceUpdate &&
            friendModeCacheFetchedAt > 0 &&
            Date.now() - friendModeCacheFetchedAt < GROUP_LIST_CACHE_TTL
        ) {
            const snap = new Map<number, RoomNotifyMode>()
            for (const [k, v] of friendModeCache) snap.set(k, v.mode)
            return snap
        }
        const modes = new Map<number, RoomNotifyMode>()
        let nextUin = 0
        const seenCookies = new Set<number>()
        for (let page = 0; page < 50; page++) {
            const req = encodeFriendDndIncPullRequest(300, nextUin)
            const rawResp = await ctx.qqProtocol.sendPB('OidbSvcTrpcTcp.0xfd4_1', req)
            const base = decodeOidbBase(rawResp?.pb)
            if (base.errorCode !== 0 || base.body.length === 0) break
            const parsed = decodeFriendDndIncPullResponse(base.body)
            for (const [friendUin, mode] of parsed.modes) {
                modes.set(friendUin, mode)
            }
            if (parsed.isEnd || parsed.rawCount === 0 || parsed.nextUin <= 0 || seenCookies.has(parsed.nextUin)) {
                break
            }
            seenCookies.add(parsed.nextUin)
            nextUin = parsed.nextUin
        }
        if (modes.size > 0) {
            const nowTs = Date.now()
            friendModeCache.clear()
            for (const [friendUin, mode] of modes) {
                friendModeCache.set(friendUin, { mode, timestamp: nowTs })
            }
            friendModeCacheFetchedAt = nowTs
        }
        return modes
    }

    const resolveFriendNotifyMode = async (friendUin: number): Promise<RoomNotifyMode | null> => {
        const cached = friendModeCache.get(friendUin)
        if (cached && Date.now() - cached.timestamp < GROUP_LIST_CACHE_TTL) {
            return cached.mode
        }
        try {
            const modes = await fetchFriendNotifyModes(false)
            return modes.get(friendUin) ?? null
        } catch {
            return cached?.mode ?? null
        }
    }

    const ensureRoomWithNotifyMode = async (roomId: number, fallbackName: string): Promise<Room> => {
        if (!storage) return createRoom(roomId, fallbackName)
        let room = await storage.getRoom(roomId)
        if (!room) {
            room = createRoom(roomId, fallbackName)
            if (roomId < 0) {
                const mode = await resolveGroupNotifyMode(-roomId)
                if (mode !== null) {
                    room.notifyMode = mode
                    room.priority = notifyModeToPriority(mode, true)
                }
            } else if (roomId > 0) {
                const mode = await resolveFriendNotifyMode(roomId)
                if (mode !== null) {
                    room.notifyMode = mode
                    room.priority = notifyModeToPriority(mode, false)
                }
            }
            await storage.addRoom(room)
        } else if (!room.roomName && fallbackName) {
            room.roomName = fallbackName
        }
        return room
    }

    const getPeerForRoom = async (roomId: number): Promise<{ chatType: number; peerUid: string; guildId: string }> => {
        if (roomId < 0) {
            return { chatType: NT_CHAT_TYPE.Group, peerUid: String(-roomId), guildId: '' }
        }
        const uid = await ctx.ntUserApi.getUidByUin(roomId)
        if (!uid) throw new Error(`无法获取用户 ${roomId} 的 UID`)
        const isBuddy = await ctx.ntFriendApi.isFriend(uid)
        return {
            chatType: isBuddy ? NT_CHAT_TYPE.C2C : NT_CHAT_TYPE.TempC2CFromGroup,
            peerUid: uid,
            guildId: '',
        }
    }

    const getPrivateRoomName = async (peerUin: number): Promise<string> => {
        try {
            const friend = await ctx.ntFriendApi.getFriendByUin(peerUin, false)
            if (friend) return friend.remark || friend.nick || String(peerUin)
            const user = await ctx.ntUserApi.getUserByUin(peerUin)
            return user?.nick || String(peerUin)
        } catch {
            return String(peerUin)
        }
    }

    const FORWARD_PLACEHOLDER_GROUP_CODE = 284840486
    const FORWARD_PLACEHOLDER_SENDER_UIN = 1094950020

    const resolveReplySourceFromStoreOrServer = async (replyElement: any, message: NtMessageLike) => {
        const replySeq = Number(replyElement.replyMsgSeq)
        if (!Number.isFinite(replySeq) || replySeq <= 0) return null
        const cached = ctx.store.getMsgBySeq(message.peerUid, replySeq)
        if (cached) return cached
        try {
            const { msgList } = await ctx.ntMsgApi.getSingleMsg(
                { chatType: message.chatType, peerUid: message.peerUid },
                replySeq,
            )
            return msgList?.[0] || null
        } catch {
            return null
        }
    }

    const createSegmentDeps = (forwardSiblingMsgs?: NtMessageLike[]) => ({
        getImageUrl: async (picElement: any, message: NtMessageLike) => {
            const isGroup = message.chatType === NT_CHAT_TYPE.Group
            const url = await ctx.ntFileApi.getImageUrl(picElement.originImageUrl || '', picElement.md5HexStr || '', {
                fileUuid: picElement.fileUuid,
                isGroup,
                peerUid: message.peerUid,
                fileSize: picElement.fileSize,
                fileName: picElement.fileName,
                picWidth: picElement.picWidth,
                picHeight: picElement.picHeight,
                picType: picElement.picType,
            })
            if (isEmptyMd5LegacyPicUrl(url) && picElement.fileUuid && !/^\d+$/.test(String(picElement.fileUuid))) {
                const appid = isGroup ? '1407' : '1406'
                const fallbackBase = `https://multimedia.nt.qq.com.cn/download?appid=${appid}&fileid=${picElement.fileUuid}&spec=0`
                return await replaceNtImageRkey(fallbackBase)
            }
            return url
        },
        getPttUrl: async (pttElement: any, message: NtMessageLike) => {
            return await ctx.ntFileApi.getPttUrl(pttElement.fileUuid, message.chatType === NT_CHAT_TYPE.Group)
        },
        getVideoUrl: async (videoElement: any, message: NtMessageLike) => {
            return await resolveNtVideoUrl(
                videoElement?.fileUuid,
                message.chatType === NT_CHAT_TYPE.Group,
                Boolean(forwardSiblingMsgs),
            )
        },
        getReplySourceMessage: async (replyElement: any, message: NtMessageLike) => {
            const replySeq = Number(replyElement.replyMsgSeq || 0)
            const replyClientSeq = Number(replyElement.replyMsgClientSeq || 0)
            const replySenderUin = Number(replyElement.senderUin || 0)

            // 1. 查看合并转发时优先在同包消息里匹配被引用原消息
            if (Array.isArray(forwardSiblingMsgs) && forwardSiblingMsgs.length > 0) {
                const candidates = forwardSiblingMsgs.filter((candidate) => {
                    if (!candidate || candidate === message) return false
                    if (message.chatType === NT_CHAT_TYPE.Group) {
                        return replySeq > 0 && Number(candidate.msgSeq) === replySeq
                    }
                    return (
                        (replyClientSeq > 0 && Number(candidate.clientSeq) === replyClientSeq) ||
                        (replySeq > 0 && Number(candidate.msgSeq) === replySeq)
                    )
                })
                if (candidates.length > 0) {
                    const matched =
                        (replySenderUin > 0 && candidates.find((c) => Number(c.senderUin) === replySenderUin)) ||
                        candidates[0]
                    return matched
                }
            }

            // 2. 尝试从节点 rawPb / replyElement.srcMsg 解码内嵌原消息
            if (message.rawPb || replyElement.srcMsg) {
                const embedded = extractReplySourceFromRawPb(message.rawPb || '', replyElement, {
                    chatType: message.chatType,
                    peerUid: message.peerUid,
                    peerUin: message.peerUin,
                })
                if (embedded) {
                    if (
                        !embedded.sendMemberName &&
                        !embedded.sendNickName &&
                        embedded.senderUin > 0 &&
                        embedded.senderUin !== FORWARD_PLACEHOLDER_SENDER_UIN &&
                        Array.isArray(forwardSiblingMsgs)
                    ) {
                        const sameSender = forwardSiblingMsgs.find(
                            (m) =>
                                m && Number(m.senderUin) === embedded.senderUin && (m.sendMemberName || m.sendNickName),
                        )
                        if (sameSender) {
                            embedded.sendMemberName = sameSender.sendMemberName || ''
                            embedded.sendNickName = sameSender.sendNickName || ''
                        }
                    }
                    return embedded
                }
            }

            // 3. 回退缓存/服务端查询（跳过合并转发协议占位假群号 284840486）
            if (Number(message.peerUin) === FORWARD_PLACEHOLDER_GROUP_CODE && message.chatType === NT_CHAT_TYPE.Group) {
                return null
            }
            const resolved = await resolveReplySourceFromStoreOrServer(replyElement, message)
            return resolved ? await expandIncomingNtLongMsg(resolved) : null
        },
    })

    const segmentDeps = createSegmentDeps()

    const groupMembersFetcher = createGroupMembersFetcher<any>({
        fetchOnce: async (groupId, attempt) => {
            const members = await ctx.ntGroupApi.getGroupMembers(groupId, attempt > 1)
            const now = Date.now()
            return (members || []).map((m: any) => {
                const mapped = mapNtMember(m, groupId)
                // 同步写入单成员缓存，减少后续单独查成员信息时的重复请求
                if (mapped.user_id > 0) {
                    memberInfoCache.set(`${groupId}:${mapped.user_id}`, { info: mapped, timestamp: now })
                }
                return mapped
            })
        },
        getExpectedCount: (groupId) => {
            const g = groupListCache?.groups?.find((item: any) => Number(item?.groupCode) === groupId)
            return Number(g?.memberCount || 0)
        },
    })

    const convertNtMessageToIca = async (
        rawNtMsg: NtMessageLike,
        roomId: number,
        isHistory = false,
        forwardSiblingMsgs?: NtMessageLike[],
    ): Promise<{ message: Message; lastMessage: { content?: string } }> => {
        const ntMsg = await expandIncomingNtLongMsg(rawNtMsg)
        const isGroup = ntMsg.chatType === NT_CHAT_TYPE.Group
        const senderId = Number(ntMsg.senderUin) || 0
        const isPlaceholderSender = senderId === FORWARD_PLACEHOLDER_SENDER_UIN
        const forwardAvatar = typeof ntMsg.forwardAvatar === 'string' ? ntMsg.forwardAvatar.trim() : ''
        const msgTimeMs = Number(ntMsg.msgTime || Math.floor(Date.now() / 1000)) * 1000
        const dateObj = new Date(msgTimeMs)
        const messageId = encodeNtMessageId(ntMsg, uin)

        let username = ntMsg.sendMemberName || ntMsg.sendNickName || (isPlaceholderSender ? 'QQ用户' : String(senderId))
        if (
            !isGroup &&
            !isPlaceholderSender &&
            senderId > 0 &&
            senderId !== uin &&
            !ntMsg.sendNickName &&
            !ntMsg.sendMemberName
        ) {
            username = await getPrivateRoomName(senderId)
        }

        const message: Message = {
            senderId,
            username,
            content: '',
            timestamp: formatDate('hh:mm:ss', dateObj),
            date: formatDate('yyyy/MM/dd', dateObj),
            _id: messageId,
            time: msgTimeMs,
            role: isGroup ? mapGroupRole(ntMsg.memberRole) : undefined,
            title: '',
            files: [],
            bubble_id: ntMsg.msgStyle?.bubbleId || 0,
            ...(forwardAvatar ? { head_img: forwardAvatar } : {}),
        }

        const deps = forwardSiblingMsgs ? createSegmentDeps(forwardSiblingMsgs) : segmentDeps
        const oicqElems = await ntElementsToOicqSegments(ntMsg, deps)
        // 将 reply 段的原始 seq 编码为 Milky 消息 ID，确保能命中本地存储并支持客户端跳转
        for (const seg of oicqElems as any[]) {
            if (seg?.type === 'reply' && seg.data) {
                const replySeq = Number(seg.data.id)
                if (Number.isFinite(replySeq) && replySeq > 0) {
                    const replySenderId = Number(seg.data._milkyReply?.senderId || 0)
                    seg.data.id = isGroup
                        ? encodeGroupMessageId(Number(ntMsg.peerUin), replySenderId, replySeq, 0)
                        : encodePrivateMessageId(Number(ntMsg.peerUin), replySeq, 0, replySenderId === uin)
                }
            } else if (seg?.type === 'file' && !isGroup && roomId > 0 && seg.data) {
                // 私聊文件 fid 需携带 peerUin 前缀，供后续 getPrivateFileUrl 回退 peerUid 刷新
                const rawFid = String(seg.data.fid || seg.data.file_id || seg.data.fileid || '').trim()
                if (rawFid && !rawFid.includes('|')) {
                    const prefixed = `${roomId}|${rawFid}`
                    seg.data.fid = prefixed
                    seg.data.file_id = prefixed
                    seg.data.fileid = prefixed
                }
            }
        }
        const lastMessage: { content?: string } = { content: '' }
        await processMessage(oicqElems, message, lastMessage, roomId, isHistory)
        if (storage && !isPlaceholderSender && senderId > 0 && (await storage.isChatIgnored(senderId))) {
            message.hide = true
        }
        return { message, lastMessage }
    }

    const emitSystemGrayTip = async (roomId: number, content: string, id: string, roomName?: string) => {
        if (!storage) return
        if (await storage.isChatIgnored(roomId)) return
        const nowMs = Date.now()
        const now = new Date(nowMs)
        const room = await ensureRoomWithNotifyMode(
            roomId,
            roomName || (roomId < 0 ? String(-roomId) : await getPrivateRoomName(roomId)),
        )
        room.utime = Math.max(Number(room.utime || 0), nowMs)
        room.lastMessage = {
            content,
            username: null,
            timestamp: formatDate('hh:mm', now),
            userId: 0,
        }
        const msg: Message = {
            _id: id,
            senderId: 0,
            username: '系统消息',
            content,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            time: nowMs,
            system: true,
            files: [],
        }
        await storage.addMessage(roomId, msg)
        await storage.updateRoom(roomId, room)
        clients.addMessage(roomId, msg)
        clients.updateRoom(room)
    }

    const scheduleAsyncPttTranscribe = (ntMsg: NtMessageLike, roomId: number, messageId: string) => {
        if (!autoTranscribeVoice) return
        if (typeof ctx.ntMsgApi?.translatePtt2Text !== 'function') return
        const msgIdStr = typeof ntMsg?.msgId === 'string' ? ntMsg.msgId.trim() : String(ntMsg?.msgId ?? '').trim()
        // translatePtt2Text 内部会调用 BigInt(msgId)，需确保为纯数字
        if (!/^\d+$/.test(msgIdStr)) return
        const senderUin = Number(ntMsg?.senderUin)
        if (!Number.isSafeInteger(senderUin) || senderUin <= 0) return

        const pttElements = (Array.isArray(ntMsg.elements) ? ntMsg.elements : []).filter(
            (el) =>
                el?.elementType === NT_ELEMENT_TYPE.Ptt &&
                el.pttElement &&
                typeof el.pttElement.fileUuid === 'string' &&
                el.pttElement.fileUuid.length > 0 &&
                typeof el.pttElement.md5HexStr === 'string' &&
                el.pttElement.md5HexStr.length > 0,
        )
        if (pttElements.length === 0) return

        const peer = {
            chatType: ntMsg.chatType,
            peerUid: ntMsg.chatType === NT_CHAT_TYPE.Group ? String(ntMsg.peerUin) : String(ntMsg.peerUid || ''),
        }

        void (async () => {
            const parts: string[] = []
            for (const pttEl of pttElements) {
                if (!running) return
                try {
                    const text = await ctx.ntMsgApi.translatePtt2Text(msgIdStr, peer, senderUin, pttEl)
                    if (typeof text === 'string' && text.trim()) {
                        parts.push(text.trim())
                    }
                } catch (err) {
                    logger.warn?.('[llbot-nt] translatePtt2Text failed:', err)
                }
            }
            const transcript = parts.join('\n').trim()
            if (!transcript || !running || !storage) return

            try {
                await withMessageMutationLock(roomId, messageId, async () => {
                    if (!running || !storage) return
                    const existing = await storage.getMessage(roomId, messageId)
                    if (!existing || existing.deleted) return
                    const nextContent = appendVoiceTranscriptToContent(existing.content, transcript)
                    if (nextContent === (existing.content || '')) return
                    await storage.updateMessage(roomId, messageId, { content: nextContent })
                    clients.renewMessage(roomId, messageId, { content: nextContent })
                })
            } catch (err) {
                logger.warn?.('[llbot-nt] failed to persist voice transcript:', err)
            }
        })()
    }

    const handleIncomingMessage = async (ntMsg: NtMessageLike) => {
        if (!storage) return
        const isGroup = ntMsg.chatType === NT_CHAT_TYPE.Group
        const roomId = isGroup ? -Number(ntMsg.peerUin) : Number(ntMsg.peerUin)
        if (await storage.isChatIgnored(roomId)) return
        const isSelf = Number(ntMsg.senderUin) === uin
        let roomName = ntMsg.peerName || ''
        if (isGroup && !roomName) {
            try {
                const g = await ctx.ntGroupApi.getGroup(Number(ntMsg.peerUin), false)
                roomName = g?.groupName || String(ntMsg.peerUin)
            } catch {
                roomName = String(ntMsg.peerUin)
            }
        } else if (!isGroup && !roomName) {
            roomName = await getPrivateRoomName(Number(ntMsg.peerUin))
        }

        const room = await ensureRoomWithNotifyMode(roomId, roomName)
        const { message, lastMessage } = await convertNtMessageToIca(ntMsg, roomId, false)

        if (!room.priority) {
            room.priority = isGroup ? 2 : 4
        }

        const rawMsgTimeMs = Number(message.time || Date.now())
        const msgTimeSec = Math.floor(rawMsgTimeMs / 1000)
        if (msgTimeSec !== lastReceivedMessageInfo.timestamp) {
            lastReceivedMessageInfo.timestamp = msgTimeSec
            lastReceivedMessageInfo.id = 0
        }
        // 同秒多条消息追加递增毫秒偏移，保证客户端与数据库严格保序
        const msgTimeMs = msgTimeSec * 1000 + Math.min(lastReceivedMessageInfo.id++, 999)
        message.time = msgTimeMs
        // 新建会话时 createRoom 会填入当前毫秒级时间戳，可能略快于秒级 msgTime，需以 !timestamp 兜底更新首条摘要
        if (shouldUpdateRoomLastMessage(room, msgTimeMs, lastMessage.content) || !room.lastMessage?.timestamp) {
            room.utime = Math.max(Number(room.utime || 0), msgTimeMs)
            room.lastMessage = buildRoomLastMessageFromMessage(message, lastMessage.content || '', uin)
        }

        if (message.at && !message.hide) {
            room.at = message.at
            room.atMessageId = String(message._id)
        }

        // 与 oicqAdapter / milkyAdapter 对齐：由服务端下发 notify 事件，由客户端根据通知模式决定是否弹窗
        if (message.system !== true && !message.hide) {
            const notifyImage =
                (message.file?.type?.startsWith('image/') && message.file.url) ||
                message.files?.find((f) => f?.type?.startsWith('image/') && f.url)?.url ||
                undefined
            const previewBody = (lastMessage.content || room.lastMessage?.content || message.content || '').trim()
            broadcast('notify', {
                priority: room.priority,
                notifyMode: inferNotifyMode(room),
                roomId,
                at: message.at || false,
                isSelfMsg: isSelf,
                image: notifyImage,
                data: {
                    title: room.roomName,
                    body: (isGroup ? `${message.username}: ` : '') + previewBody,
                    hasReply: true,
                    replyPlaceholder: 'Reply to ' + room.roomName,
                },
            })
        }

        if (isSelf) {
            room.unreadCount = 0
            room.at = false
        } else if (!message.hide && message.system !== true) {
            room.unreadCount = (room.unreadCount || 0) + 1
        }
        if (!room.at) room.atMessageId = null

        await storage.addMessage(roomId, message)
        await storage.updateRoom(roomId, room)
        clients.addMessage(roomId, message)
        clients.updateRoom(room)

        if (!isSelf) {
            scheduleAsyncPttTranscribe(ntMsg, roomId, String(message._id))
        }
    }

    const encodeAudioToTempSilk = async (audioBuf: Buffer): Promise<{ filePath: string; duration: number }> => {
        const tmpDir = path.join(os.tmpdir(), 'hikaria-llbot-audio')
        await fs.promises.mkdir(tmpDir, { recursive: true })
        const id = crypto.randomUUID()
        const inputPath = path.join(tmpDir, `in-${id}.bin`)
        const outputPath = path.join(tmpDir, `out-${id}.slk`)

        if (isUsablePttBuffer(audioBuf)) {
            await fs.promises.writeFile(outputPath, audioBuf)
            let duration = 1
            const ffmpeg = getFFmpeg()
            if (ffmpeg) {
                try {
                    const info = await ffmpeg.probe(outputPath)
                    if (info.duration > 0) duration = Math.max(1, Math.round(info.duration))
                } catch {}
            }
            await fs.promises.rm(inputPath, { force: true }).catch(() => {})
            return { filePath: outputPath, duration }
        }

        const ffmpeg = getFFmpeg()
        if (ffmpeg && typeof ffmpeg.silkVersion === 'function') {
            try {
                await fs.promises.writeFile(inputPath, audioBuf)
                const pcm = await ffmpeg.decodeAudio(inputPath, { sampleRate: 24000, channels: 1 })
                const gained = applyPcmVolumeGain(pcm, audioGain)
                await ffmpeg.encodeAudio(gained, outputPath, { sampleRate: 24000, channels: 1, format: 'silk' })
                const info = await ffmpeg.probe(outputPath).catch(() => ({ duration: 1 }))
                return { filePath: outputPath, duration: Math.max(1, Math.round(info.duration || 1)) }
            } finally {
                await fs.promises.rm(inputPath, { force: true }).catch(() => {})
            }
        }

        const silkBuf = await encodeAudioBufferToSilk(audioBuf)
        await fs.promises.writeFile(outputPath, silkBuf)
        return { filePath: outputPath, duration: 1 }
    }

    const createVideoSendElement = async (
        filePath: string,
        meta?: { width?: number; height?: number; duration?: number },
    ): Promise<{ element: any; cleanupFiles: string[] }> => {
        const cleanupFiles: string[] = []
        if (options.createVideoElement) {
            const elem = await options.createVideoElement(filePath)
            return { element: elem, cleanupFiles }
        }
        const ffmpeg = getFFmpeg()
        let width = meta?.width || 0
        let height = meta?.height || 0
        let duration = meta?.duration || 1
        let thumbPath = ''
        if (ffmpeg) {
            try {
                const info = await ffmpeg.probe(filePath)
                if (info.width > 0) width = info.width
                if (info.height > 0) height = info.height
                if (info.duration > 0) duration = Math.max(1, Math.trunc(info.duration))
                const thumbBuf = await ffmpeg.thumbnail(filePath, { maxWidth: 640, maxHeight: 640, time: 0 })
                const tmpDir = path.join(os.tmpdir(), 'hikaria-llbot-video')
                await fs.promises.mkdir(tmpDir, { recursive: true })
                thumbPath = path.join(tmpDir, `thumb-${crypto.randomUUID()}.png`)
                await fs.promises.writeFile(thumbPath, thumbBuf)
                cleanupFiles.push(thumbPath)
            } catch (err) {
                logger.warn?.('[llbot-nt] ffmpeg probe/thumbnail failed:', err)
            }
        }
        return {
            element: builders.video(filePath, thumbPath, duration, width, height),
            cleanupFiles,
        }
    }

    const configureSilkHooks = () => {
        setSilkRecordsDir(path.join(dataDir, 'records'))
        setSilkExternalDecoder(async (rawFilePath, outputFilePath) => {
            const ffmpeg = getFFmpeg()
            if (!ffmpeg || typeof ffmpeg.silkVersion !== 'function') {
                throw new Error('未安装或未启用 @luckylillia-dev/plugin-ffmpeg（1.1+），无法解码语音消息')
            }
            await ffmpeg.transcodeAudio(rawFilePath, outputFilePath, { format: 'ogg' })
        })
        setSilkExternalEncoder(async (audioBuf) => {
            const ffmpeg = getFFmpeg()
            if (!ffmpeg || typeof ffmpeg.silkVersion !== 'function') {
                // 交回 silk-ilpp 内置纯 JS 路径
                throw new Error('FFmpeg 插件未启用')
            }
            const tmpDir = path.join(os.tmpdir(), 'hikaria-llbot-audio')
            await fs.promises.mkdir(tmpDir, { recursive: true })
            const id = crypto.randomUUID()
            const inputPath = path.join(tmpDir, `enc-in-${id}.bin`)
            const outputPath = path.join(tmpDir, `enc-out-${id}.slk`)
            try {
                await fs.promises.writeFile(inputPath, audioBuf)
                const pcm = await ffmpeg.decodeAudio(inputPath, { sampleRate: 24000, channels: 1 })
                const gained = applyPcmVolumeGain(pcm, audioGain)
                await ffmpeg.encodeAudio(gained, outputPath, { sampleRate: 24000, channels: 1, format: 'silk' })
                return await fs.promises.readFile(outputPath)
            } finally {
                await Promise.all([
                    fs.promises.rm(inputPath, { force: true }).catch(() => {}),
                    fs.promises.rm(outputPath, { force: true }).catch(() => {}),
                ])
            }
        })
    }

    const attachEventHandlers = () => {
        registerListener('qq/raw', (ev: any) => {
            if (ev?.cmd !== 'trpc.msg.olpush.OlPushService.MsgPush' || !ev?.payload) return
            if (!Buffer.isBuffer(ev.payload) && !(ev.payload instanceof Uint8Array)) return
            const decoded = decodeFriendNudgePush(ev.payload)
            if (!decoded || !decoded.action) return
            // ntqq-protocol 的 nt/friend-nudge 仅透传 fromUin，主动戳好友时需从原始推送补齐对方 QQ 号
            const peerUin =
                decoded.operatorUin && decoded.operatorUin !== uin
                    ? decoded.operatorUin
                    : decoded.targetUin && decoded.targetUin !== uin
                      ? decoded.targetUin
                      : decoded.fromUin && decoded.fromUin !== uin
                        ? decoded.fromUin
                        : decoded.toUin && decoded.toUin !== uin
                          ? decoded.toUin
                          : decoded.fromUin || decoded.toUin
            if (peerUin > 0) {
                pruneNudgeCaches()
                recentRawFriendNudgePeers.push({
                    peerUin,
                    action: decoded.action,
                    suffix: decoded.suffix,
                    at: Date.now(),
                })
            }
        })

        registerListener('nt/message-created', async ({ message }: { message: NtMessageLike }) => {
            await handleIncomingMessage(message)
        })

        registerListener('nt/message-sent', async ({ message }: { message: NtMessageLike }) => {
            if (consumeLocalSentRandomHandled(String(message.peerUid || ''), Number(message.msgRandom || 0))) {
                return
            }
            await handleIncomingMessage(message)
        })

        registerListener('nt/message-deleted', async (data: any) => {
            if (!storage) return
            const isGroup = data.chatType === NT_CHAT_TYPE.Group
            const peerUin = Number(data.peerUin || data.groupCode || data.userUin || 0)
            const roomId = isGroup ? -peerUin : peerUin
            const senderId = Number(data.senderUin || 0)
            const msgSeq = Number(data.msgSeq || 0)
            const messageId = isGroup
                ? encodeGroupMessageId(peerUin, senderId, msgSeq, 0)
                : encodePrivateMessageId(peerUin, msgSeq, 0, senderId === uin)

            if (isRecalledBySelf({ selfUin: uin, operatorId: data.operatorUin })) {
                await handleSelfRecalledMessage(storage, roomId, messageId, selfRecallTracker, {
                    selfUin: uin,
                    fallbackSenderId: senderId,
                })
                return
            }
            clients.deleteMessage(messageId)
            await withMessageMutationLock(roomId, messageId, async () => {
                if (!storage) return
                await storage.updateMessage(roomId, messageId, { deleted: true, reveal: false })
            })
        })

        registerListener('nt/group-message-reaction', async (data: any) => {
            if (!storage) return
            const groupId = Number(data.groupCode)
            const roomId = -groupId
            const msgSeq = Number(data.msgSeq)
            const operatorUin = Number(data.operatorUin || 0)
            const emojiId = String(data.faceId)
            const isAdd = Boolean(data.isAdd)

            let cached = ctx.store.getMsgBySeq(String(groupId), msgSeq)
            // 较老消息可能已从内存缓存过期，回退到服务器拉单条消息获取真实 senderUin
            if (!cached && typeof ctx.ntMsgApi?.getSingleMsg === 'function') {
                const singleRes = await ctx.ntMsgApi
                    .getSingleMsg({ chatType: NT_CHAT_TYPE.Group, peerUid: String(groupId) }, msgSeq)
                    .catch(() => null)
                cached = singleRes?.msgList?.[0]
            }
            const candidateId = cached
                ? encodeGroupMessageId(groupId, Number(cached.senderUin), msgSeq, 0)
                : encodeGroupMessageId(groupId, 0, msgSeq, 0)

            const existing = await storage.getMessage(roomId, candidateId)
            if (!existing) return
            const emojiType = Number(data.type ?? data.faceType ?? 1)
            const list: MessageReaction[] = Array.isArray(existing.emoji_reactions) ? [...existing.emoji_reactions] : []
            const idx = list.findIndex((r) => String(r.id) === emojiId && Number(r.type) === emojiType)
            const prev = idx >= 0 ? list[idx] : undefined
            const nextCount = Number.isFinite(Number(data.count))
                ? Math.max(0, Number(data.count))
                : Math.max(0, (prev?.count || 0) + (isAdd ? 1 : -1))
            const nextClicked = operatorUin === uin ? isAdd : Boolean(prev?.is_clicked)
            const nextUserIds = applyReactionUserIdChange(prev?.user_ids, operatorUin, isAdd, uin, nextClicked)
            if (nextCount <= 0 && nextUserIds.length === 0) {
                if (idx >= 0) list.splice(idx, 1)
            } else {
                const updated: MessageReaction = {
                    id: emojiId,
                    type: emojiType,
                    count: Math.max(nextCount, nextUserIds.length),
                    is_clicked: nextClicked,
                    ...(nextUserIds.length > 0 ? { user_ids: nextUserIds } : {}),
                }
                if (idx >= 0) list[idx] = updated
                else list.push(updated)
            }
            await storage.updateMessage(roomId, String(existing._id), { emoji_reactions: list })
            clients.renewMessage(roomId, String(existing._id), { ...existing, emoji_reactions: list })
        })

        registerListener('nt/group-essence-message-changed', async (data: any) => {
            const groupId = Number(data.groupCode)
            const msgText = data.isSet ? `一条消息被设为精华` : `一条精华消息被移出`
            await emitSystemGrayTip(-groupId, msgText, `essence-${Date.now()}-${groupId}-${data.msgSeq}`)
        })

        registerListener('nt/group-mute', async (data: any) => {
            const groupId = Number(data.groupCode)
            const memberUin = Number(data.memberUin || 0)
            const duration = Number(data.duration || 0)
            const displayName = await getGroupMemberDisplayName(groupId, memberUin)
            const action = duration > 0 ? `被禁言 ${duration} 秒` : '已解除禁言'
            if (memberUin === uin) {
                clients.setShutUp(duration > 0)
            }
            await emitSystemGrayTip(-groupId, `${displayName} ${action}`, `mute-${Date.now()}-${groupId}-${memberUin}`)
        })

        registerListener('nt/group-whole-mute', async (data: any) => {
            const groupId = Number(data.groupCode)
            const isMute = Boolean(data.isMute)
            try {
                const group = await ctx.ntGroupApi?.getGroup?.(groupId, false)
                if (group && Number(group.memberRole ?? 2) < 3) {
                    clients.setShutUp(isMute)
                }
            } catch {
                // 查群角色失败时不影响灰条记录
            }
            await emitSystemGrayTip(
                -groupId,
                isMute ? '已开启全员禁言' : '已关闭全员禁言',
                `wholemute-${Date.now()}-${groupId}`,
            )
        })

        registerListener('nt/group-name-changed', async (data: any) => {
            if (!storage) return
            const groupId = Number(data.groupCode)
            const roomId = -groupId
            const room = await storage.getRoom(roomId)
            if (room && data.newGroupName) {
                room.roomName = data.newGroupName
                await storage.updateRoom(roomId, { roomName: data.newGroupName })
                clients.updateRoom(room)
            }
            groupListCache = null
        })

        registerListener('nt/group-admin-changed', async (data: any) => {
            const groupId = Number(data.groupCode)
            const targetUin = Number(data.targetUin || data.memberUin || 0)
            const isAdmin = Boolean(data.isSet ?? data.isAdmin)
            const displayName = await getGroupMemberDisplayName(groupId, targetUin)
            memberInfoCache.delete(`${groupId}:${targetUin}`)
            groupMembersFetcher.clear(groupId)
            await emitSystemGrayTip(
                -groupId,
                `${displayName} ${isAdmin ? '成为管理员' : '被取消管理员'}`,
                `admin-${Date.now()}-${groupId}-${targetUin}`,
            )
        })

        registerListener('nt/group-added', async () => {
            groupListCache = null
        })

        registerListener('nt/group-removed', async (data: any) => {
            groupListCache = null
            const groupId = Number(data.groupCode || 0)
            if (groupId > 0) {
                groupMembersFetcher.clear(groupId)
                await adapter.removeChat(-groupId).catch(() => {})
            }
        })

        registerListener('nt/group-member-added', async (data: any) => {
            const groupId = Number(data.groupCode)
            const memberUin = Number(data.memberUin || 0)
            groupMembersFetcher.clear(groupId)
            const displayName = await getGroupMemberDisplayName(groupId, memberUin)
            await emitSystemGrayTip(-groupId, `${displayName} 加入了群聊`, `join-${Date.now()}-${groupId}-${memberUin}`)
        })

        registerListener('nt/group-member-removed', async (data: any) => {
            const groupId = Number(data.groupCode)
            const memberUin = Number(data.memberUin || 0)
            groupMembersFetcher.clear(groupId)
            if (memberUin === uin) {
                groupListCache = null
                await adapter.removeChat(-groupId).catch(() => {})
                return
            }
            const displayName = await getGroupMemberDisplayName(groupId, memberUin)
            memberInfoCache.delete(`${groupId}:${memberUin}`)
            await emitSystemGrayTip(
                -groupId,
                `${displayName} 离开了群聊`,
                `leave-${Date.now()}-${groupId}-${memberUin}`,
            )
        })

        registerListener('nt/pin-changed', async (data: any) => {
            if (!storage) return
            const peerUin = Number(data.peerUin || 0)
            if (!peerUin) return
            const roomId = data.chatType === NT_CHAT_TYPE.Group ? -peerUin : peerUin
            const room = await storage.getRoom(roomId)
            const nextIndex = data.isPinned ? 1 : 0
            if (room && Number(room.index || 0) !== nextIndex) {
                await clients.updateRoomSettings(storage, roomId, { index: nextIndex })
            }
        })

        registerListener('nt/group-disband', async (data: any) => {
            const groupId = Number(data.groupCode)
            groupMembersFetcher.clear(groupId)
            await adapter.removeChat(-groupId).catch(() => {})
        })

        registerListener('nt/group-member-card-name-changed', async (data: any) => {
            const groupId = Number(data.groupCode)
            const memberUin = Number(data.uin || data.memberUin || 0)
            memberInfoCache.delete(`${groupId}:${memberUin}`)
            groupMembersFetcher.clear(groupId)
        })

        registerListener('nt/group-member-special-title-changed', async (data: any) => {
            const groupId = Number(data.groupCode)
            const memberUin = Number(data.uin || data.memberUin || 0)
            memberInfoCache.delete(`${groupId}:${memberUin}`)
            groupMembersFetcher.clear(groupId)
        })

        registerListener('nt/friend-added', async (data: any) => {
            const peerUin = Number(data.uin || 0)
            if (peerUin > 0) {
                const name = await getPrivateRoomName(peerUin)
                await emitSystemGrayTip(peerUin, '你们已经成为好友', `friend-add-${Date.now()}-${peerUin}`, name)
            }
        })

        registerListener('nt/friend-removed', async (data: any) => {
            const peerUin = Number(data.uin || 0)
            if (peerUin > 0) {
                await adapter.removeChat(peerUin).catch(() => {})
            }
        })

        registerListener('nt/friend-nudge', async (data: any) => {
            // 让出一次微任务，确保同一事件周期内同步的 qq/raw 监听已完成对方 UIN 提取
            await Promise.resolve()
            const action = String(data.displayAction ?? data.action ?? '').trim()
            if (!action) return
            const suffix = String(data.displaySuffix ?? data.suffix ?? '')
            const rawUin = Number(data.uin || data.friendUin || data.userUin || 0)
            let peerUin = rawUin > 0 && rawUin !== uin ? rawUin : 0
            if (!peerUin) {
                peerUin = consumeRecentFriendNudgePeer(action, suffix) || rawUin
            }
            if (peerUin <= 0) return
            const room = await storage?.getRoom(peerUin)
            const peerName = room?.roomName || (await getPrivateRoomName(peerUin))
            const isSelfSend = Boolean(data.isSelfSend)
            const isSelfReceive = Boolean(data.isSelfReceive)
            const operatorLabel = isSelfSend ? '你' : peerName
            const targetLabel = isSelfSend === isSelfReceive ? '自己' : isSelfReceive ? '你' : peerName
            const text = `${operatorLabel}${action}${targetLabel}${suffix}`
            await emitSystemGrayTip(peerUin, text, `nudge-${Date.now()}-${peerUin}`, peerName)
        })

        registerListener('nt/group-nudge', async (data: any) => {
            const action = String(data.displayAction ?? data.action ?? '').trim()
            if (!action) return
            const suffix = String(data.displaySuffix ?? data.suffix ?? '')
            const groupId = Number(data.groupCode || 0)
            if (groupId <= 0) return
            const senderUin = Number(data.senderUin || 0)
            const receiverUin = Number(data.receiverUin || 0)
            const senderLabel = senderUin === uin ? '你' : await getGroupMemberDisplayName(groupId, senderUin)
            const receiverLabel =
                senderUin === receiverUin
                    ? '自己'
                    : receiverUin === uin
                      ? '你'
                      : await getGroupMemberDisplayName(groupId, receiverUin)
            const text = `${senderLabel}${action}${receiverLabel}${suffix}`
            await emitSystemGrayTip(-groupId, text, `gnudge-${Date.now()}-${groupId}-${senderUin}`)
        })

        registerListener('nt/kicked-offline', async (data: any) => {
            adapter.loggedIn = false
            const message = data?.tipsDesc || data?.reason || '账号在别处登录或被踢下线'
            clients.notifyError({
                title: '账号已下线',
                message,
            })
            clients.setOffline(message)
        })

        registerListener('qq/session-expired', async (reason: any) => {
            adapter.loggedIn = false
            const message = typeof reason === 'string' ? reason : '请重新登录宿主 LLBot'
            clients.notifyError({
                title: '登录已过期',
                message,
            })
            clients.setOffline(message)
        })
    }

    const adapterImpl: Record<string, any> = {
        loggedIn: false,
        uin,
        storage: null as StorageProvider | null,
        supportsNotificationSync: true,
        supportsMiraiPrivateProtocol: true,
        // 保留 OnlineStatus 可用，仅禁用 ICA 登录界面
        disabledFeatures: ['IdLogin'],

        async start() {
            if (running) return
            running = true
            configureSilkHooks()

            storage = createStorageInstance(uin, loginForm, dataDir)
            adapterImpl.storage = storage
            await storage.connect()
            const activeStorage = storage
            // 异步 SILK 解码完成后需回写数据库并通知客户端 renewMessage，否则消息会一直停留在 decoding 占位态
            registerSilkDecodeCompleter({
                replaceMessage: (roomId, messageId, message) =>
                    withMessageMutationLock(roomId, String(messageId), async () => {
                        const latest = await activeStorage.getMessage(roomId, String(messageId))
                        if (!latest) {
                            return activeStorage.replaceMessage(roomId, messageId, message)
                        }
                        let nextContent = message.content || ''
                        if (latest.content) {
                            if (!nextContent) {
                                nextContent = latest.content
                            } else if (!nextContent.includes(latest.content)) {
                                nextContent = `${nextContent.replace(/\n+$/, '')}\n${latest.content}`
                            }
                        }
                        // 仅做局部列更新，避免异步解码回写覆盖并发写入的 deleted、reveal、emoji_reactions、mirai 等字段
                        const patch: Partial<Message> = {
                            file: message.file,
                            files: message.files,
                        }
                        if (nextContent !== (latest.content || '')) {
                            patch.content = nextContent
                        }
                        return activeStorage.updateMessage(roomId, messageId, patch)
                    }),
                renewMessage: (roomId, messageId, message) => clients.renewMessage(roomId, messageId, message),
                getMessage: (roomId, messageId) => activeStorage.getMessage(roomId, messageId),
            })
            adapterImpl.loggedIn = true
            nickname = ctx.qqProtocol.selfInfo.nick || nickname

            await refreshBkn()
            attachEventHandlers()

            // 必须调用 sendOnlineData() 同步下发按 utime DESC 排序的 setAllRooms 快照，避免客户端收到 onlineData 后用未重排缓存覆盖列表
            sendOnlineDataInterval = setInterval(
                () => void adapterImpl.sendOnlineData().catch(console.error),
                60 * 1000,
            )
            sendOnlineDataInterval.unref?.()
            bknInterval = setInterval(() => void refreshBkn(), 30 * 60 * 1000)
            bknInterval.unref?.()

            broadcast('login', { uin, nick: nickname, sysInfo: getSysInfo() + backendInfo })
            await adapterImpl.sendOnlineData()

            if (config.autoSyncNotificationSettings) {
                void adapterImpl.syncNotificationSettings().catch((err: unknown) => {
                    logger.warn?.('[llbot-nt] autoSyncNotificationSettings failed:', err)
                })
            }
        },

        async stop() {
            running = false
            adapterImpl.loggedIn = false
            historySyncStopRequested = true
            lastReceivedMessageInfo = { timestamp: 0, id: 0 }
            for (const entry of activeRoomFetches.values()) {
                entry.stopRequested = true
            }
            activeRoomFetches.clear()

            if (sendOnlineDataInterval) {
                clearInterval(sendOnlineDataInterval)
                sendOnlineDataInterval = null
            }
            if (bknInterval) {
                clearInterval(bknInterval)
                bknInterval = null
            }
            while (disposers.length > 0) {
                const dispose = disposers.pop()
                try {
                    dispose?.()
                } catch {}
            }
            registerSilkDecodeCompleter(null)
            setSilkExternalDecoder(null)
            setSilkExternalEncoder(null)
            messageMutationLocks.clear()
            groupMembersFetcher.clear()
            gfsEntryCache.clear()
            longMsgCache.clear()
            inFlightLongMsgs.clear()
            handledLocalSentRandoms.clear()

            const activeStorage = storage
            storage = null
            adapterImpl.storage = null
            if (activeStorage) {
                await activeStorage.close().catch(() => {})
            }
        },

        get isRunning() {
            return running
        },

        // 托管登录模式下这些账密/扫码方法为空操作
        createBot() {},
        logOut() {
            return adapterImpl.stop()
        },
        randomDevice() {},
        reLogin() {},
        sliderLogin() {},
        submitSmsCode() {},

        async sendOnlineData(target?: Socket) {
            sendOnlineState(target)
            if (storage) {
                await clients.sendRoomSnapshot(storage, target)
            }
        },

        getUin: () => uin,
        getMessageFromStorage: async (roomId: number, msgId: string) => {
            let msg = await storage?.getMessage(roomId, msgId)
            if (!msg && roomId > 0) {
                // 私聊回复构造的 ID isSelf 固定为 false，原消息可能是自己发的，翻转 isSelf 再查一次
                const decoded = decodeMessageId(msgId)
                if (decoded && decoded.type === 'private') {
                    const altId = encodePrivateMessageId(decoded.peerId, decoded.messageSeq, 0, !decoded.isSelf)
                    msg = await storage?.getMessage(roomId, altId)
                }
            }
            await processMessageRkey(msg)
            return msg
        },
        async getMsg(messageId: string) {
            try {
                const decoded = decodeMessageId(String(messageId))
                if (!decoded || decoded.messageSeq <= 0) return { error: { message: 'msg not exists' } }
                const peer =
                    decoded.type === 'group'
                        ? { chatType: NT_CHAT_TYPE.Group, peerUid: String(decoded.groupId) }
                        : { chatType: NT_CHAT_TYPE.C2C, peerUid: await ctx.ntUserApi.getUidByUin(decoded.peerId) }
                const { msgList } = await ctx.ntMsgApi.getSingleMsg(peer, decoded.messageSeq)
                const ntMsg = msgList?.[0]
                if (!ntMsg) return { error: { message: 'msg not exists' } }
                const oicqElems = await ntElementsToOicqSegments(ntMsg, segmentDeps)
                return {
                    data: {
                        message_id: messageId,
                        user_id: Number(ntMsg.senderUin),
                        sender: {
                            user_id: Number(ntMsg.senderUin),
                            nickname: ntMsg.sendNickName || String(ntMsg.senderUin),
                            card: ntMsg.sendMemberName || '',
                        },
                        message: oicqElems,
                        time: Number(ntMsg.msgTime),
                    },
                }
            } catch (err) {
                return { error: { message: err instanceof Error ? err.message : String(err) } }
            }
        },
        async getRoom(roomId: number, resolve?: (room: Room | null | undefined) => void) {
            const room = await storage?.getRoom(roomId)
            safeCall(resolve, room)
            return room
        },
        async getGroups(resolve: (list: any[]) => void) {
            return adapterImpl.getGroupList(resolve)
        },
        async getFriend(targetUin: number, resolve: (info: any) => void) {
            try {
                const f = await ctx.ntFriendApi.getFriendByUin(targetUin, false)
                if (f) {
                    return safeCall(resolve, {
                        user_id: Number(f.uin),
                        nickname: f.nick || String(targetUin),
                        remark: f.remark || '',
                        sex: mapSex(f.gender ?? f.sex),
                        class_id: Number(f.categoryId || 0),
                    })
                }
                const u = await ctx.ntUserApi.getUserByUin(targetUin)
                safeCall(
                    resolve,
                    u
                        ? {
                              user_id: Number(u.uin || targetUin),
                              nickname: u.nick || String(targetUin),
                              remark: u.remark || '',
                              sex: mapSex(u.gender ?? u.sex),
                              class_id: 0,
                          }
                        : null,
                )
            } catch {
                safeCall(resolve, null)
            }
        },
        async getFriendsFallback(cb: (list: any[]) => void) {
            return adapterImpl.getFriendsList(cb)
        },
        async getUnreadCount(priority: any, resolve: (count: number) => void) {
            safeCall(resolve, (await storage?.getUnreadCount(priority)) || 0)
        },
        async getFirstUnreadRoom(priority: any, resolve: (room: Room | null) => void) {
            safeCall(resolve, (await storage?.getFirstUnreadRoom(priority)) || null)
        },
        async addChatGroup(chatGroup: any) {
            if (!storage) return
            await storage.addChatGroup(chatGroup)
            await clients.refreshChatGroups(storage)
        },
        async updateChatGroup(name: string, chatGroup: any) {
            if (!storage) return
            await storage.updateChatGroup(name, chatGroup)
            await clients.refreshChatGroups(storage)
        },
        async removeChatGroup(name: string) {
            if (!storage) return
            await storage.removeChatGroup(name)
            await clients.refreshChatGroups(storage)
        },
        async setRoomPriority(roomId: number, priority: 1 | 2 | 3 | 4 | 5) {
            if (!storage) return
            const room = await storage.getRoom(roomId)
            const notifyMode = priorityToNotifyMode(priority, room?.notifyMode)
            await clients.updateRoomSettings(storage, roomId, { priority, notifyMode })
        },
        async setRoomAutoDownload(roomId: number, autoDownload: boolean) {
            await storage?.updateRoom(roomId, { autoDownload })
        },
        async setRoomAutoDownloadPath(roomId: number, downloadPath: string) {
            await storage?.updateRoom(roomId, { downloadPath })
        },
        async pinRoom(roomId: number, pin: boolean) {
            if (!storage) return
            await clients.updateRoomSettings(storage, roomId, { index: pin ? 1 : 0 })
        },
        async ignoreChat(data: IgnoreChatInfo) {
            await storage?.addIgnoredChat(data)
            await adapterImpl.removeChat(data.id)
        },
        async removeMessages(roomId: number, messageIds: (string | number)[]) {
            if (!storage) return { ok: false, deletedIds: [] }
            return removeMessagesFromStorage(storage, roomId, messageIds)
        },
        async hideMessage(roomId: number, messageId: string) {
            await storage?.updateMessage(roomId, messageId, { hide: true, reveal: false })
        },
        async revealMessage(roomId: number, messageId: string | number) {
            await storage?.updateMessage(roomId, messageId, { hide: false, reveal: true })
        },
        async markMessageUnread(roomId: number, messageId: string, callback: (unreadCount: number) => void) {
            try {
                const room = await storage?.getRoom(roomId)
                if (!room || !storage) return safeCall(callback, 0)
                const unreadCount = await storage.countUnreadMessagesFrom(roomId, messageId)
                await storage.updateRoom(roomId, { unreadCount })
                clients.updateRoom({ ...room, unreadCount })
                safeCall(callback, unreadCount)
            } catch {
                safeCall(callback, 0)
            }
        },
        async renewMessageURL(_roomId: number, messageId: string | number, url: string) {
            clients.renewMessageURL(messageId, url)
        },
        async sendGroupPoke(gin: number, targetUin: number) {
            if (gin === targetUin) {
                await sendPrivatePokeWithCheck(gin, targetUin === uin)
                return
            }
            // 兼容私聊菜单点“戳自己”时客户端传入 (friendUin, selfUin)
            if (targetUin === uin && storage) {
                const privateRoom = await storage.getRoom(gin)
                if (privateRoom) {
                    const groupRoom = await storage.getRoom(-gin)
                    if (!groupRoom) {
                        await sendPrivatePokeWithCheck(gin, true)
                        return
                    }
                }
            }
            await sendGroupPokeWithCheck(gin, targetUin)
        },
        async getNTPicURLbyFileid(fileId: string, appid: string, resolve: (url: string) => void) {
            const normalizedFileId = String(fileId || '').trim()
            if (!normalizedFileId) {
                safeCall(resolve, '')
                return ''
            }
            const normalizedAppid = String(appid || '').trim() || '1407'
            if (normalizedAppid === '1413' || normalizedAppid === '1415') {
                const videoUrl = await resolveNtVideoUrl(normalizedFileId, normalizedAppid === '1415', true)
                safeCall(resolve, videoUrl)
                return videoUrl
            }
            const rawPath = `/download?appid=${normalizedAppid}&fileid=${normalizedFileId}&spec=0`
            const baseUrl = `https://multimedia.nt.qq.com.cn${rawPath}`
            try {
                // 优先直接刷新 rkey 拼装下载 URL，避免空 md5 掉入 ntFileApi.getImageUrl 的 gchatpic_new/0/0-0-/0 兜底
                const refreshedUrl = await replaceNtImageRkey(baseUrl, true)
                if (refreshedUrl !== baseUrl) {
                    safeCall(resolve, refreshedUrl)
                    return refreshedUrl
                }
                const fallbackUrl = await ctx.ntFileApi?.getImageUrl?.(rawPath, '', {
                    fileUuid: normalizedFileId,
                    isGroup: normalizedAppid === '1407',
                    peerUid: '',
                })
                const result = fallbackUrl && !isEmptyMd5LegacyPicUrl(fallbackUrl) ? fallbackUrl : baseUrl
                safeCall(resolve, result)
                return result
            } catch {
                safeCall(resolve, baseUrl)
                return baseUrl
            }
        },
        async validateMessageSearchIndex() {
            return await storage?.validateMessageSearchIndex?.()
        },
        async migrateLegacyAtMessages() {
            return await storage?.migrateLegacyAtMessages?.()
        },
        async makeForward(fakes: any, dm: boolean, origin?: number, target?: number) {
            if (!target) {
                clients.messageError('需要指定目标会话才能发送合并转发消息')
                return
            }
            const rawList: any[] = Array.isArray(fakes)
                ? fakes
                : fakes && typeof fakes === 'object' && typeof fakes.length === 'number'
                  ? Array.from(fakes)
                  : fakes
                    ? [fakes]
                    : []
            if (rawList.length === 0) {
                clients.messageError('合并转发消息为空')
                return
            }

            const roomId = dm ? Math.abs(Number(target)) : -Math.abs(Number(target))
            const isGroup = roomId < 0
            const cleanupFiles: string[] = []
            const tmpPicDir = path.join(os.tmpdir(), 'hikaria-llbot-pic')

            const resolveReplyElementForForward = async (elem: any): Promise<any | null> => {
                const rawId = String(elem.data?.id ?? elem.id ?? '').trim()
                if (!rawId) return null

                const decoded = decodeMessageId(rawId)
                let srcPeer: { chatType: number; peerUid: string; guildId?: string } | null = null
                let replySeq = 0

                if (decoded && decoded.type === 'group' && decoded.groupId > 0 && decoded.messageSeq > 0) {
                    srcPeer = { chatType: NT_CHAT_TYPE.Group, peerUid: String(decoded.groupId), guildId: '' }
                    replySeq = decoded.messageSeq
                } else if (decoded && decoded.type === 'private' && decoded.peerId > 0 && decoded.messageSeq > 0) {
                    try {
                        srcPeer = await getPeerForRoom(decoded.peerId)
                        replySeq = decoded.messageSeq
                    } catch {
                        srcPeer = null
                    }
                } else if (/^\d+$/.test(rawId) && Number(rawId) > 0) {
                    replySeq = Number(rawId)
                    if (origin && Number(origin) > 0) {
                        srcPeer = {
                            chatType: NT_CHAT_TYPE.Group,
                            peerUid: String(Math.abs(Number(origin))),
                            guildId: '',
                        }
                    } else {
                        try {
                            srcPeer = await getPeerForRoom(roomId)
                        } catch {
                            srcPeer = null
                        }
                    }
                }

                if (!srcPeer || replySeq <= 0) {
                    logger.warn?.(`[llbot-nt] makeForward skip invalid reply id: ${rawId}`)
                    return null
                }

                let origMsg: any = ctx.store?.getMsgBySeq?.(srcPeer.peerUid, replySeq)
                let fetchedFromServer = false
                if (!origMsg && typeof ctx.ntMsgApi?.getSingleMsg === 'function') {
                    try {
                        const res = await ctx.ntMsgApi.getSingleMsg(srcPeer, replySeq)
                        origMsg = res?.msgList?.[0]
                        fetchedFromServer = true
                    } catch {
                        origMsg = undefined
                    }
                }
                if (!origMsg) {
                    logger.warn?.(
                        `[llbot-nt] makeForward reply source not found: peer=${srcPeer.peerUid} seq=${replySeq}`,
                    )
                    return null
                }

                // 合并转发节点脱离原会话上下文，必须附带原消息 rawPb（srcMsg）官方客户端才能渲染引用预览
                let rawPb = typeof origMsg.rawPb === 'string' ? origMsg.rawPb.trim() : ''
                if (!rawPb && !fetchedFromServer && typeof ctx.ntMsgApi?.getSingleMsg === 'function') {
                    try {
                        const res = await ctx.ntMsgApi.getSingleMsg(srcPeer, replySeq)
                        const fresh = res?.msgList?.[0]
                        if (fresh) {
                            rawPb = typeof fresh.rawPb === 'string' ? fresh.rawPb.trim() : ''
                            if (!origMsg.senderUid && fresh.senderUid) origMsg.senderUid = fresh.senderUid
                            if (!origMsg.clientSeq && fresh.clientSeq) origMsg.clientSeq = fresh.clientSeq
                            if (!origMsg.msgTime && fresh.msgTime) origMsg.msgTime = fresh.msgTime
                            if (!origMsg.senderUin && fresh.senderUin) origMsg.senderUin = fresh.senderUin
                        }
                    } catch {
                        // 补拉 rawPb 失败时退回不带 srcMsg 的 replyElement
                    }
                }

                const srcMsg = rawPb ? Buffer.from(rawPb, 'hex') : undefined
                return builders.reply(
                    Number(origMsg.msgSeq || replySeq),
                    Number(origMsg.senderUin || 0),
                    String(origMsg.senderUid || ''),
                    Number(origMsg.msgTime || 0),
                    Number(origMsg.clientSeq || 0),
                    srcMsg,
                )
            }

            const convertFakeElemToNt = async (elem: any): Promise<any | null> => {
                if (!elem) return null
                if (typeof elem === 'string') {
                    return elem ? builders.text(elem) : null
                }
                switch (elem.type) {
                    case 'text': {
                        const text = elem.data?.text ?? elem.text ?? ''
                        return text ? builders.text(String(text)) : null
                    }
                    case 'reply':
                        return await resolveReplyElementForForward(elem)
                    case 'at': {
                        const qq = elem.data?.qq ?? elem.qq
                        if (qq === 'all' || qq == 0) {
                            return builders.at(0, NT_AT_TYPE.All, '@全体成员')
                        }
                        const targetUin = Number(qq)
                        const rawName = elem.data?.text ?? elem.text ?? ''
                        const display = pickUsableAtName(rawName, targetUin) || String(targetUin)
                        return builders.at(targetUin, NT_AT_TYPE.One, `@${display}`)
                    }
                    case 'face':
                        return builders.face(Number(elem.data?.id ?? elem.id ?? 0), 1)
                    case 'dice':
                        return builders.dice(elem.data?.id ?? elem.id)
                    case 'rps':
                        return builders.rps(elem.data?.id ?? elem.id)
                    case 'json': {
                        const payload = elem.data?.data ?? elem.data
                        return payload
                            ? builders.ark(typeof payload === 'string' ? payload : JSON.stringify(payload))
                            : null
                    }
                    case 'image': {
                        const src = elem.data?.file ?? elem.file ?? elem.data?.url ?? elem.url
                        let buf: Buffer | null = null
                        if (Buffer.isBuffer(src)) {
                            buf = src
                        } else if (typeof src === 'string') {
                            if (/^(?:base64:\/\/|data:)/i.test(src)) {
                                buf = decodeBase64Data(src)
                            } else if (fs.existsSync(src)) {
                                buf = await fs.promises.readFile(src)
                            } else if (/^file:\/\//i.test(src)) {
                                const filePath = src.replace(/^file:\/\//i, '')
                                if (fs.existsSync(filePath)) buf = await fs.promises.readFile(filePath)
                            }
                        }
                        if (!buf || buf.length === 0) return null
                        await fs.promises.mkdir(tmpPicDir, { recursive: true })
                        const picPath = path.join(tmpPicDir, `fwd-${crypto.randomUUID()}${inferImageExtension(buf)}`)
                        await fs.promises.writeFile(picPath, buf)
                        cleanupFiles.push(picPath)
                        const summary = normalizeNtImageSummary(elem.data?.summary ?? elem.summary) || ''
                        if (options.createPicElement) {
                            return await options.createPicElement(picPath, 0, summary)
                        }
                        const dims = parseImageDimensions(buf)
                        return builders.pic(picPath, 0, summary, dims.width, dims.height)
                    }
                    case 'record': {
                        const src = elem.data?.file ?? elem.file
                        let buf: Buffer | null = null
                        if (Buffer.isBuffer(src)) buf = src
                        else if (typeof src === 'string' && fs.existsSync(src)) buf = await fs.promises.readFile(src)
                        if (!buf || buf.length === 0) return null
                        const { filePath, duration } = await encodeAudioToTempSilk(buf)
                        cleanupFiles.push(filePath)
                        const stat = await fs.promises.stat(filePath)
                        return builders.ptt(filePath, duration, path.basename(filePath), stat.size)
                    }
                    case 'video': {
                        const src = elem.data?.file ?? elem.file
                        if (typeof src === 'string' && fs.existsSync(src)) {
                            const { element, cleanupFiles: videoTmp } = await createVideoSendElement(src)
                            cleanupFiles.push(...videoTmp)
                            return element
                        }
                        return null
                    }
                    default:
                        return null
                }
            }

            try {
                const rawNodes: Array<{
                    senderUin: number
                    senderName: string
                    elements: any[]
                    msgTime?: number
                    rawSeq?: number
                }> = []
                for (const fake of rawList) {
                    const elems: any[] = []
                    if (Array.isArray(fake?.message)) {
                        for (const item of fake.message) {
                            const converted = await convertFakeElemToNt(item)
                            if (converted) elems.push(converted)
                        }
                    } else if (typeof fake?.message === 'string' && fake.message.length > 0) {
                        elems.push(...parseTextContentToNtElements(fake.message, isGroup, [], builders, false))
                    } else if (fake?.message && typeof fake.message === 'object') {
                        const converted = await convertFakeElemToNt(fake.message)
                        if (converted) elems.push(converted)
                    }
                    if (elems.length === 0) continue
                    const explicitSeq = Number(fake?.seq)
                    const idSeq = fake?.id ? decodeMessageId(String(fake.id))?.messageSeq : undefined
                    const rawSeq =
                        Number.isFinite(explicitSeq) && explicitSeq > 0
                            ? explicitSeq
                            : idSeq && Number.isFinite(idSeq) && idSeq > 0
                              ? idSeq
                              : undefined
                    rawNodes.push({
                        senderUin: Number(fake.user_id || origin || uin),
                        senderName: String(fake.nickname || fake.sender_name || fake.user_id || ''),
                        elements: elems,
                        msgTime: fake.time ? Number(fake.time) : undefined,
                        rawSeq,
                    })
                }
                if (rawNodes.length === 0) {
                    clients.messageError('没有可发送的合并转发节点')
                    return
                }
                const assignedSeqs = assignForwardNodeSeqs(rawNodes.map((n) => n.rawSeq))
                const nodes: NtForwardNodeInput[] = rawNodes.map((node, index) => ({
                    senderUin: node.senderUin,
                    senderName: node.senderName,
                    elements: node.elements,
                    msgSeq: assignedSeqs[index],
                    msgTime: node.msgTime,
                }))
                const peer = await getPeerForRoom(roomId)
                const forwardElement = builders.forward(nodes)
                await ctx.app.sendMessage(ctx, peer, [forwardElement], cleanupFiles)
                clients.messageSuccess('转发消息发送成功')
            } catch (err) {
                for (const p of cleanupFiles) {
                    await fs.promises.rm(p, { force: true }).catch(() => {})
                }
                clients.messageError('发送转发消息失败: ' + (err instanceof Error ? err.message : String(err)))
            }
        },

        async getGroupList(resolve: (list: any[]) => void) {
            try {
                const groups = await ctx.ntGroupApi.getGroups(false)
                groupListCache = { groups: groups || [], timestamp: Date.now() }
                safeCall(resolve, (groups || []).map(mapNtGroup))
            } catch (err) {
                logger.error?.('[llbot-nt] getGroupList error:', err)
                safeCall(resolve, [])
            }
        },

        getGroup(gin: number, cb: (group: any) => void) {
            ctx.ntGroupApi
                .getGroup(gin, false)
                .then((g: any) => safeCall(cb, g ? mapNtGroup(g) : null))
                .catch(() => safeCall(cb, null))
        },

        async getGroupMembers(groupId: number, resolve: (members: any[]) => void) {
            try {
                safeCall(resolve, await groupMembersFetcher.fetch(groupId))
            } catch (err) {
                logger.error?.('[llbot-nt] getGroupMembers error:', groupId, err)
                safeCall(resolve, [])
            }
        },

        async _getGroupMemberInfo(groupId: number, memberUin: number, noCache = false) {
            const cacheKey = `${groupId}:${memberUin}`
            const cached = memberInfoCache.get(cacheKey)
            if (!noCache && cached && Date.now() - cached.timestamp < MEMBER_CACHE_TTL) return cached.info
            try {
                const m = await ctx.ntGroupApi.getGroupMemberByUin(groupId, memberUin, noCache)
                if (!m) return null
                const mapped = mapNtMember(m, groupId)
                memberInfoCache.set(cacheKey, { info: mapped, timestamp: Date.now() })
                return mapped
            } catch {
                return null
            }
        },

        async getGroupMemberInfo(
            groupId: number,
            memberUin: number,
            noCacheOrResolve?: boolean | ((info: any) => void),
            maybeResolve?: (info: any) => void,
        ) {
            // 对齐 milkyAdapter 的 (group, member, noCache, resolve) 并兼容 3 参数旧调用
            const noCache = typeof noCacheOrResolve === 'boolean' ? noCacheOrResolve : false
            const resolve = typeof noCacheOrResolve === 'function' ? noCacheOrResolve : maybeResolve
            const info = await adapterImpl._getGroupMemberInfo(groupId, memberUin, noCache)
            safeCall(resolve, info)
            return info
        },

        async getFriendsList(resolve: (friends: any[]) => void) {
            try {
                const res = await ctx.ntFriendApi.getFriends(false)
                // ntFriendApi.getFriends 返回 { friends, categories }，兼容旧 mock 直接返回数组
                const list = Array.isArray(res) ? res : Array.isArray(res?.friends) ? res.friends : []
                safeCall(
                    resolve,
                    list.map((f: any) => {
                        const uinNum = Number(f.uin)
                        const nick = f.nick || String(uinNum)
                        const remark = f.remark || ''
                        return {
                            user_id: uinNum,
                            uin: uinNum,
                            nick,
                            nickname: nick,
                            remark,
                            age: Number(f.age || 0),
                            sex: mapSex(f.gender ?? f.sex),
                            class_id: Number(f.categoryId || 0),
                            sc: (nick + remark + uinNum).toUpperCase(),
                        }
                    }),
                )
            } catch (err) {
                logger.error?.('[llbot-nt] getFriendsList error:', err)
                safeCall(resolve, [])
            }
        },

        async getUserProfile(targetUin: number, resolve: (profile: any) => void) {
            try {
                const [u, friend] = await Promise.all([
                    ctx.ntUserApi.getUserByUin(targetUin),
                    ctx.ntFriendApi?.getFriendByUin?.(targetUin, false)?.catch?.(() => null) ?? null,
                ])
                if (!u) return safeCall(resolve, null)
                const birthday =
                    u.birthdayYear && u.birthdayMonth && u.birthdayDay
                        ? `${u.birthdayYear}-${u.birthdayMonth}-${u.birthdayDay}`
                        : ''
                safeCall(resolve, {
                    user_id: Number(u.uin || targetUin),
                    nickname: u.nick || String(targetUin),
                    remark: friend?.remark || u.remark || '',
                    sex: mapSex(u.gender ?? u.sex),
                    age: Number(u.age || 0),
                    area: [u.country, u.city].filter(Boolean).join(' '),
                    birthday,
                    signature: u.bio ?? u.longNick ?? '',
                    qq_level: Number(u.level ?? u.qqLevel ?? 0),
                    isFriend: Boolean(friend),
                })
            } catch {
                safeCall(resolve, null)
            }
        },

        async sendMessage(params: SendMessageParams, ack?: (res: SendMessageAck) => void) {
            const {
                content = '',
                roomId: rawRoomId,
                room,
                files = [],
                file,
                replyMessage,
                at = [],
                sticker,
                imageSummary,
                media = [],
                b64img,
                messageType,
                clientMsgId,
                hikaria,
            } = params as any
            const roomId = rawRoomId ?? room?.roomId

            const claim = sendMessageDedup.claim(clientMsgId, roomId)
            if (claim.action === 'in_flight' || claim.action === 'already_sent') {
                ack?.(buildClaimAck(claim))
                return
            }
            ack?.(buildClaimAck(claim))

            let settled = false
            const markSent = (messageId?: string) => {
                if (settled) return
                settled = true
                const normalizedRoomId = Number(roomId)
                const validRoomId =
                    Number.isFinite(normalizedRoomId) && normalizedRoomId !== 0 ? normalizedRoomId : undefined
                sendMessageDedup.markSent(claim.clientMsgId, claim.token, messageId, validRoomId)
                if (claim.clientMsgId && validRoomId !== undefined && messageId) {
                    sendMessageDedup.recordOutgoingMessageCorrelation(validRoomId, messageId, claim.clientMsgId)
                    clients.sendMessageConfirmed(claim.clientMsgId, validRoomId, String(messageId))
                }
            }
            const markFailed = (errMsg: string) => {
                if (settled) return
                settled = true
                sendMessageDedup.markFailed(claim.clientMsgId, claim.token, errMsg)
            }
            const extractSentMessageId = (res: unknown, isGroupChat: boolean): string | undefined => {
                if (res && typeof res === 'object') {
                    const obj = res as Record<string, unknown>
                    const nested =
                        obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : undefined
                    const ntMsg = res as Partial<NtMessageLike>
                    const rawSeq = ntMsg.msgSeq ?? obj.message_seq ?? nested?.msgSeq ?? nested?.message_seq
                    if (rawSeq !== undefined && rawSeq !== null) {
                        const seq = Number(rawSeq)
                        if (Number.isFinite(seq) && seq > 0) {
                            const peerUin = Number(ntMsg.peerUin) || Math.abs(Number(roomId) || 0)
                            if (peerUin > 0) {
                                const senderUin = Number(ntMsg.senderUin) || uin
                                return isGroupChat
                                    ? encodeGroupMessageId(peerUin, senderUin, seq, 0)
                                    : encodePrivateMessageId(peerUin, seq, 0, senderUin === uin)
                            }
                        }
                        return undefined
                    }
                }
                return extractMessageIdFromResult(res)
            }

            const sendElements: any[] = []
            const cleanupFiles: string[] = []
            const topLevelSummary = normalizeNtImageSummary(imageSummary)
            const hasMediaPayload = Boolean(Array.isArray(media) && media.length > 0)
            // 客户端分片上传的 SHA-256 哈希放在 file.path，兼容历史 file.hash
            const uploadHash = isValidUploadHash(file?.hash)
                ? file.hash
                : isValidUploadHash(file?.path)
                  ? file.path
                  : ''
            const isChunkedFile = Boolean(uploadHash && !hasMediaPayload)
            const isVoiceFile = Boolean(
                file && typeof file.type === 'string' && file.type.startsWith('audio') && !isChunkedFile,
            )
            const isOrdinaryFileOrVideo = Boolean(
                file &&
                !isVoiceFile &&
                (isChunkedFile || (!hasMediaPayload && (!file.type || !file.type.includes('image')))),
            )

            const loadBufferFromUrlOrPath = async (rawUrl: string): Promise<Buffer> => {
                const trimmed = rawUrl.trim()
                if (/^file:\/\//i.test(trimmed)) {
                    return await fs.promises.readFile(fileURLToPath(trimmed))
                }
                if (/^https?:\/\//i.test(trimmed)) {
                    const targetUrl = await replaceNtImageRkey(trimmed)
                    const resp = await fetch(targetUrl)
                    if (!resp.ok) {
                        throw new Error(`下载媒体失败 (${resp.status})`)
                    }
                    return Buffer.from(await resp.arrayBuffer())
                }
                if (fs.existsSync(trimmed)) {
                    return await fs.promises.readFile(trimmed)
                }
                throw new Error('媒体地址无效或文件不存在')
            }

            const pushAudioBuf = async (buf: Buffer) => {
                const { filePath, duration } = await encodeAudioToTempSilk(buf)
                cleanupFiles.push(filePath)
                const stat = await fs.promises.stat(filePath)
                if (options.createPttElement) {
                    sendElements.push(await options.createPttElement(filePath))
                } else {
                    sendElements.push(builders.ptt(filePath, duration, path.basename(filePath), stat.size))
                }
            }

            try {
                const peer = await getPeerForRoom(roomId)
                const isGroup = peer.chatType === NT_CHAT_TYPE.Group

                if (replyMessage?._id) {
                    const decoded = decodeMessageId(String(replyMessage._id))
                    if (decoded && decoded.messageSeq > 0) {
                        const cached = ctx.store.getMsgBySeq(peer.peerUid, decoded.messageSeq)
                        let srcMsg = cached
                        if (!srcMsg) {
                            const { msgList } = await ctx.ntMsgApi
                                .getSingleMsg(peer, decoded.messageSeq)
                                .catch(() => ({ msgList: [] }))
                            srcMsg = msgList?.[0]
                        }
                        if (srcMsg) {
                            sendElements.push(
                                builders.reply(
                                    Number(srcMsg.msgSeq),
                                    Number(srcMsg.senderUin),
                                    srcMsg.senderUid,
                                    Number(srcMsg.msgTime),
                                    Number(srcMsg.clientSeq || 0),
                                ),
                            )
                        }
                    }
                }

                // 单文件（含原生视频 / 分片上传文件）
                if (isOrdinaryFileOrVideo && file) {
                    let acquired: { filePath: string; fileName: string; size: number } | undefined
                    let localPath = ''
                    if (uploadHash) {
                        acquired = acquireUploadedFile(uploadHash)
                        localPath = acquired?.filePath || ''
                    } else if (typeof file.path === 'string' && fs.existsSync(file.path)) {
                        localPath = file.path
                    }
                    if (!localPath) throw new Error('上传文件已失效或不存在')
                    try {
                        const fileName = file.name || acquired?.fileName || path.basename(localPath)
                        const isVideo = Boolean(
                            file.asVideo && typeof file.type === 'string' && file.type.startsWith('video/'),
                        )
                        if (isVideo) {
                            const { element, cleanupFiles: videoTmp } = await createVideoSendElement(localPath, {
                                width: file.width,
                                height: file.height,
                                duration: file.duration,
                            })
                            cleanupFiles.push(...videoTmp)
                            const sent = await ctx.app.sendMessage(ctx, peer, [element], videoTmp)
                            markSent(extractSentMessageId(sent, isGroup))
                        } else if (isGroup) {
                            const res = await ctx.ntFileApi.uploadGroupFile(Number(-roomId), localPath, fileName, '/')
                            if (!res?.fileId) throw new Error('群文件上传失败')
                            const sendRes = await ctx.ntMsgApi.sendGroupFileMessage(
                                Number(-roomId),
                                res.fileId,
                                res.busId || 102,
                            )
                            if (sendRes?.retCode && sendRes.retCode !== 0) {
                                throw new Error(sendRes.clientWording || `群文件发送失败 (${sendRes.retCode})`)
                            }
                            markSent(extractSentMessageId(sendRes, isGroup))
                        } else {
                            const info = await ctx.ntFileApi.uploadPrivateFile(
                                peer.chatType,
                                peer.peerUid,
                                localPath,
                                fileName,
                            )
                            const sendRes = await ctx.ntMsgApi.sendPrivateFileMessage({
                                toUin: Number(roomId),
                                toUid: peer.peerUid,
                                fileUuid: info.fileId,
                                fileName,
                                fileSize: info.fileSize || acquired?.size || 0,
                                file10MMd5: info.file10MMd5,
                                crcMedia: info.crcMedia,
                            })
                            if (sendRes?.resultCode && sendRes.resultCode !== 0) {
                                throw new Error(sendRes.errMsg || `私聊文件发送失败 (${sendRes.resultCode})`)
                            }
                            markSent(extractSentMessageId(sendRes, isGroup))
                        }
                    } finally {
                        if (acquired && uploadHash) releaseUploadedFile(uploadHash)
                    }
                    return
                }

                // 处理语音 / 图片附件
                const tmpPicDir = path.join(os.tmpdir(), 'hikaria-llbot-pic')
                const pushImageBuf = async (buf: Buffer, subType: number, summary?: string) => {
                    await fs.promises.mkdir(tmpPicDir, { recursive: true })
                    const ext = inferImageExtension(buf)
                    const filePath = path.join(tmpPicDir, `pic-${crypto.randomUUID()}${ext}`)
                    await fs.promises.writeFile(filePath, buf)
                    cleanupFiles.push(filePath)
                    if (options.createPicElement) {
                        sendElements.push(await options.createPicElement(filePath, subType, summary || ''))
                    } else {
                        const dims = parseImageDimensions(buf)
                        sendElements.push(builders.pic(filePath, subType, summary || '', dims.width, dims.height))
                    }
                }

                if (isVoiceFile && !hasMediaPayload && typeof file?.path === 'string' && file.path.trim()) {
                    const buf = await loadBufferFromUrlOrPath(file.path)
                    await pushAudioBuf(buf)
                }

                if (b64img) {
                    const buf = decodeBase64Data(b64img)
                    await pushImageBuf(buf, sticker ? 1 : 0, topLevelSummary)
                }

                for (const item of media) {
                    const isAudio = typeof item?.type === 'string' && item.type.startsWith('audio/')
                    let buf: Buffer | null = null
                    if (item?.b64) {
                        buf = decodeBase64Data(item.b64)
                    } else if (typeof item?.url === 'string' && item.url.trim()) {
                        try {
                            buf = await loadBufferFromUrlOrPath(item.url)
                        } catch (err) {
                            if (isAudio && item.fid && typeof ctx.ntFileApi?.getPttUrl === 'function') {
                                const freshUrl = await ctx.ntFileApi.getPttUrl(item.fid, isGroup)
                                if (freshUrl) buf = await loadBufferFromUrlOrPath(freshUrl)
                                else throw err
                            } else {
                                throw err
                            }
                        }
                    } else if (isAudio && item?.fid && typeof ctx.ntFileApi?.getPttUrl === 'function') {
                        const freshUrl = await ctx.ntFileApi.getPttUrl(item.fid, isGroup)
                        if (freshUrl) buf = await loadBufferFromUrlOrPath(freshUrl)
                    }
                    if (!buf) continue
                    if (isAudio) {
                        await pushAudioBuf(buf)
                    } else {
                        const summary = normalizeNtImageSummary(item.summary) || topLevelSummary
                        await pushImageBuf(buf, sticker || item.sticker ? 1 : 0, summary)
                    }
                }

                for (const f of files) {
                    if (!f?.blob) continue
                    const buf = Buffer.isBuffer(f.blob) ? f.blob : Buffer.from(f.blob)
                    if (typeof f.type === 'string' && f.type.startsWith('audio/')) {
                        await pushAudioBuf(buf)
                    } else if (typeof f.type === 'string' && f.type.startsWith('image/')) {
                        await pushImageBuf(buf, sticker ? 1 : 0, topLevelSummary)
                    }
                }

                // 文本、JSON Ark 卡片、表情与 @ 混排解析
                if (typeof content === 'string' && content.length > 0) {
                    if (messageType === 'json') {
                        sendElements.push(builders.ark(content))
                    } else {
                        sendElements.push(
                            ...parseTextContentToNtElements(content, isGroup, at, builders, sendElements.length === 0),
                        )
                    }
                }

                if (sendElements.length === 0) {
                    throw new Error('消息内容为空')
                }

                const isStandaloneQlottie =
                    typeof content === 'string' &&
                    /^\[QLottie:\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*(\d+))?\]$/i.test(content) &&
                    !hasMediaPayload &&
                    !b64img &&
                    !isVoiceFile &&
                    !files.length &&
                    !replyMessage?._id
                const miraiSeg =
                    messageType !== 'json' && !isStandaloneQlottie && hikaria ? buildHikariaMiraiSegment(hikaria) : null
                const canUseLongMsg =
                    typeof ctx.qqProtocol.sendPB === 'function' && canSendElementsUseLongMsg(sendElements)

                const waitForGroupEcho = (peerUid: string, random: number) => {
                    let timer: ReturnType<typeof setTimeout> | null = null
                    let disposed = false
                    let disposeListener: (() => void) | undefined
                    const cleanup = () => {
                        if (disposed) return
                        disposed = true
                        if (timer) {
                            clearTimeout(timer)
                            timer = null
                        }
                        try {
                            disposeListener?.()
                        } catch {}
                    }
                    const promise = new Promise<NtMessageLike | null>((resolve) => {
                        disposeListener = ctx.on('nt/message-sent', (data: any) => {
                            const msg = data?.message as NtMessageLike | undefined
                            if (!msg) return
                            if (String(msg.peerUid) !== String(peerUid)) return
                            if (Number(msg.msgRandom) >>> 0 !== random >>> 0) return
                            cleanup()
                            resolve(msg)
                        })
                        timer = setTimeout(() => {
                            cleanup()
                            resolve(null)
                        }, LONGMSG_ECHO_TIMEOUT_MS)
                        timer.unref?.()
                    })
                    return { promise, cancel: cleanup }
                }

                const dispatchLongMsg = async (elements: any[], miraiData?: string): Promise<NtMessageLike> => {
                    const sendPB = ctx.qqProtocol.sendPB!.bind(ctx.qqProtocol)
                    let effectiveChatType = peer.chatType
                    let effectiveGroupCode: number | undefined
                    if (isGroup) {
                        effectiveGroupCode = Number(-roomId)
                    } else if (peer.chatType === NT_CHAT_TYPE.TempC2CFromGroup) {
                        const tempInfo = await ctx.store.getTempChatInfo?.(peer.peerUid).catch(() => undefined)
                        if (tempInfo?.groupCode) {
                            effectiveGroupCode = tempInfo.groupCode
                        } else {
                            effectiveChatType = NT_CHAT_TYPE.C2C
                        }
                    }

                    const random = crypto.randomBytes(4).readUInt32BE(0)
                    const echoWaiter = isGroup ? waitForGroupEcho(peer.peerUid, random) : null
                    try {
                        const longRes = await sendNtLongMsg({
                            sendPB,
                            ntFileApi: ctx.ntFileApi,
                            selfUin: uin,
                            selfUid,
                            selfNick: nickname,
                            chatType: effectiveChatType,
                            peerUid: peer.peerUid,
                            peerUin: isGroup ? Number(-roomId) : Number(roomId),
                            groupCode: effectiveGroupCode,
                            sendElements: elements,
                            miraiData,
                            random,
                            onResIdReady: (resId, transmitNodeBytes) => {
                                setLongMsgCache(resId, transmitNodeBytes)
                            },
                        })

                        markSent(extractSentMessageId(longRes.localMessage, isGroup))

                        if (isGroup) {
                            const echoed = await echoWaiter!.promise
                            if (echoed) {
                                return echoed
                            }
                            markLocalSentRandomHandled(peer.peerUid, longRes.random)
                            await handleIncomingMessage(longRes.localMessage).catch((err) => {
                                logger.warn?.('[llbot-nt] persist fallback group longmsg failed:', err)
                            })
                            return longRes.localMessage
                        }

                        // 私聊无服务端回声，直接本地入库并通知客户端
                        await handleIncomingMessage(longRes.localMessage).catch((err) => {
                            logger.warn?.('[llbot-nt] persist private longmsg failed:', err)
                        })
                        return longRes.localMessage
                    } catch (err) {
                        echoWaiter?.cancel()
                        throw err
                    }
                }

                const cleanupTempFiles = async () => {
                    for (const p of cleanupFiles) {
                        await fs.promises.rm(p, { force: true }).catch(() => {})
                    }
                }

                const isLengthRejectionError = (err: unknown): boolean => {
                    if (err instanceof NtLongMsgSendError) {
                        return err.resultCode === 10 || err.resultCode === 34
                    }
                    const msg = err instanceof Error ? err.message : String(err)
                    return /\bcode=(?:10|34)\b/.test(msg)
                }

                let sent: NtMessageLike
                if (miraiSeg && canUseLongMsg) {
                    try {
                        sent = await dispatchLongMsg(sendElements, miraiSeg.data.data)
                    } catch (err) {
                        const errText = err instanceof Error ? err.message : String(err)
                        logger.warn?.(
                            `[llbot-nt] longmsg with hikaria mirai failed (${errText}), retrying without mirai segment`,
                        )
                        const fallbackMarkdown =
                            typeof hikaria?.markdown === 'string' && hikaria.markdown.trim().length > 0
                                ? hikaria.markdown
                                : null
                        const canReplacePureText =
                            Boolean(fallbackMarkdown) &&
                            messageType !== 'json' &&
                            !hasMediaPayload &&
                            !b64img &&
                            !isVoiceFile &&
                            !files.length &&
                            (!Array.isArray(at) || at.length === 0) &&
                            !sendElements.some((el) => el?.elementType === NT_ELEMENT_TYPE.Face)
                        const fallbackElements = canReplacePureText
                            ? [
                                  ...sendElements.filter((el) => el?.elementType === NT_ELEMENT_TYPE.Reply),
                                  builders.text(fallbackMarkdown!),
                              ]
                            : sendElements
                        sent = await ctx.app.sendMessage(ctx, peer, fallbackElements, cleanupFiles)
                        markSent(extractSentMessageId(sent, isGroup))
                        return
                    }
                    await cleanupTempFiles()
                    markSent(extractSentMessageId(sent, isGroup))
                    return
                }

                if (canUseLongMsg && estimateSendElementsTextBytes(sendElements) > NT_LONGMSG_AUTO_TEXT_BYTES) {
                    sent = await dispatchLongMsg(sendElements)
                    await cleanupTempFiles()
                    markSent(extractSentMessageId(sent, isGroup))
                    return
                }

                try {
                    sent = await ctx.app.sendMessage(ctx, peer, sendElements, cleanupFiles)
                } catch (err) {
                    if (canUseLongMsg && isLengthRejectionError(err)) {
                        logger.warn?.('[llbot-nt] sendMessage hit length limit, retrying via native longmsg')
                        sent = await dispatchLongMsg(sendElements)
                        await cleanupTempFiles()
                        markSent(extractSentMessageId(sent, isGroup))
                        return
                    }
                    throw err
                }
                markSent(extractSentMessageId(sent, isGroup))
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err)
                markFailed(msg)
                clients.sendMessageFailed?.({
                    roomId,
                    ...(uploadHash ? { fileHash: uploadHash } : {}),
                    ...(claim.clientMsgId ? { clientMsgId: claim.clientMsgId } : {}),
                    error: msg,
                })
                clients.notifyError({ title: 'Failed to send', message: msg })
                if (content) clients.addMessageText(content)
                for (const p of cleanupFiles) {
                    await fs.promises.rm(p, { force: true }).catch(() => {})
                }
            } finally {
                clients.closeLoading()
            }
        },

        async deleteMessage(roomId: number, messageId: string) {
            const decoded = decodeMessageId(messageId)
            if (!decoded) return
            const peer = await getPeerForRoom(roomId)
            if (roomId < 0) {
                await ctx.ntMsgApi.recallMsg(peer, decoded.messageSeq)
            } else {
                let msg = ctx.store.getMsgBySeq(peer.peerUid, decoded.messageSeq)
                if (!msg) {
                    const { msgList } = await ctx.ntMsgApi.getSingleMsg(peer, decoded.messageSeq)
                    msg = msgList?.[0]
                }
                if (!msg) return
                await ctx.ntMsgApi.recallMsg(peer, msg.msgSeq, msg.clientSeq, msg.msgRandom, msg.msgTime)
            }
            if (storage) {
                await handleSelfRecalledMessage(storage, roomId, messageId, selfRecallTracker, {
                    selfUin: uin,
                    fallbackSenderId: uin,
                })
            }
        },

        async renewMessage(roomId: number, messageId: string, message: Message) {
            if (!storage) return
            const decoded = decodeMessageId(messageId)
            if (!decoded) return
            const isGroup = roomId < 0
            const groupId = isGroup ? -roomId : 0
            const peer = await getPeerForRoom(roomId)
            const existing = (await adapterImpl.getMessageFromStorage(roomId, messageId)) || message
            let ntMsg: NtMessageLike | undefined
            try {
                const { msgList } = await ctx.ntMsgApi.getSingleMsg(peer, decoded.messageSeq)
                ntMsg = msgList?.[0]
            } catch {
                ntMsg = undefined
            }
            if (ntMsg) {
                // 传入 isHistory=false，确保文件消息会触发实时取下载链接而不是把 url 刷成空串
                const { message: refreshed } = await convertNtMessageToIca(ntMsg, roomId, false)
                refreshed._id = messageId
                refreshed.emoji_reactions = message?.emoji_reactions ?? existing?.emoji_reactions
                let hasUnresolvedFile = false
                if (Array.isArray(refreshed.files) && refreshed.files.length > 0) {
                    const oldFiles = Array.isArray(existing?.files) ? existing.files : []
                    for (let i = 0; i < refreshed.files.length; i++) {
                        const f = refreshed.files[i]
                        if (!f) continue
                        if (!f.url && f.fid) {
                            const recovered = await refreshStoredFileUrl(f, isGroup, groupId, peer.peerUid)
                            if (recovered) {
                                f.url = recovered
                            }
                        }
                        if (!f.url) {
                            const matchedOld =
                                (f.fid &&
                                    oldFiles.find(
                                        (old) =>
                                            old &&
                                            old.url &&
                                            old.fid &&
                                            (old.fid === f.fid ||
                                                extractPrivateFileId(old.fid) === extractPrivateFileId(f.fid)),
                                    )) ||
                                (oldFiles[i]?.url ? oldFiles[i] : undefined)
                            if (matchedOld?.url) {
                                f.url = matchedOld.url
                            }
                            if (f.fid) {
                                hasUnresolvedFile = true
                            }
                        }
                    }
                    refreshed.file = refreshed.files[refreshed.files.length - 1]
                }
                await storage.replaceMessage(roomId, messageId, refreshed)
                clients.renewMessage(roomId, messageId, refreshed)
                if (hasUnresolvedFile) {
                    clients.messageError('部分文件链接刷新失败，文件可能已过期')
                }
                return
            }
            // getSingleMsg 超窗或失败时，回退用存储中保留的 fid / URL 刷新文件链接
            if (existing && (existing.files?.length || existing.file)) {
                const refreshed: Message = {
                    ...existing,
                    _id: messageId,
                    files: Array.isArray(existing.files) ? existing.files.map((f) => ({ ...f })) : [],
                }
                if (refreshed.files.length === 0 && existing.file) {
                    refreshed.files.push({ ...existing.file })
                }
                let updated = false
                for (const f of refreshed.files) {
                    const nextUrl = await refreshStoredFileUrl(f, isGroup, groupId, peer.peerUid)
                    if (nextUrl) {
                        f.url = nextUrl
                        updated = true
                    }
                }
                if (updated) {
                    refreshed.file = refreshed.files[refreshed.files.length - 1]
                    await storage.replaceMessage(roomId, messageId, refreshed)
                    clients.renewMessage(roomId, messageId, refreshed)
                    return
                }
                clients.messageError('重新获取消息内容失败：消息或文件已过期')
                return
            }
            clients.messageError('重新获取消息内容失败：该消息不存在')
        },

        async getMsgNewURL(id: string, resolve: (url: string) => void) {
            try {
                const decoded = decodeMessageId(id)
                if (!decoded) return safeCall(resolve, '')
                const isGroup = decoded.type === 'group'
                const roomId = isGroup ? -decoded.groupId : decoded.peerId
                const peerUid = isGroup
                    ? String(decoded.groupId)
                    : await ctx.ntUserApi.getUidByUin(decoded.peerId).catch(() => '')
                const peer = {
                    chatType: isGroup ? NT_CHAT_TYPE.Group : NT_CHAT_TYPE.C2C,
                    peerUid,
                }
                let ntMsg: NtMessageLike | undefined
                if (peerUid) {
                    try {
                        const { msgList } = await ctx.ntMsgApi.getSingleMsg(peer, decoded.messageSeq)
                        ntMsg = msgList?.[0]
                    } catch {
                        ntMsg = undefined
                    }
                }
                if (ntMsg) {
                    const pic = ntMsg.elements?.find((e: any) => e.elementType === NT_ELEMENT_TYPE.Pic)?.picElement
                    if (pic) {
                        const picUrl = await segmentDeps.getImageUrl(pic, ntMsg)
                        if (picUrl) return safeCall(resolve, picUrl)
                    }
                    const video = ntMsg.elements?.find(
                        (e: any) => e.elementType === NT_ELEMENT_TYPE.Video,
                    )?.videoElement
                    if (video) {
                        const videoUrl = await resolveNtVideoUrl(video.fileUuid, isGroup, true)
                        if (videoUrl) return safeCall(resolve, videoUrl)
                    }
                    const ptt = ntMsg.elements?.find((e: any) => e.elementType === NT_ELEMENT_TYPE.Ptt)?.pttElement
                    if (ptt?.fileUuid && typeof ctx.ntFileApi?.getPttUrl === 'function') {
                        const pttUrl = extractValidHttpUrl(
                            await ctx.ntFileApi.getPttUrl(ptt.fileUuid, isGroup).catch(() => ''),
                        )
                        if (pttUrl) return safeCall(resolve, pttUrl)
                    }
                    const file = ntMsg.elements?.find((e: any) => e.elementType === NT_ELEMENT_TYPE.File)?.fileElement
                    if (file?.fileUuid) {
                        const url = isGroup
                            ? await resolveGroupFileUrl(decoded.groupId, file.fileUuid, file.fileName)
                            : await resolvePrivateFileUrl(file.fileUuid, peer.peerUid, file.fileName)
                        if (url) return safeCall(resolve, url)
                    }
                }
                // 回退本地存储：历史老消息可能超出 getSingleMsg 窗口，但存储仍保留 fileUuid / NT URL
                const storedMsg = await adapterImpl.getMessageFromStorage(roomId, id)
                const storedFile = storedMsg?.file || storedMsg?.files?.[0]
                if (storedFile) {
                    const refreshedUrl = await refreshStoredFileUrl(
                        storedFile,
                        isGroup,
                        isGroup ? decoded.groupId : 0,
                        peer.peerUid,
                    )
                    if (refreshedUrl) return safeCall(resolve, refreshedUrl)
                }
                safeCall(resolve, '')
            } catch {
                safeCall(resolve, '')
            }
        },

        async reportRead(messageId: string) {
            try {
                const decoded = decodeMessageId(messageId)
                if (!decoded || decoded.messageSeq <= 0) return
                const roomId = decoded.type === 'group' ? -decoded.groupId : decoded.peerId
                const peer = await getPeerForRoom(roomId)
                await ctx.ntMsgApi.setMsgRead(peer, decoded.messageSeq)
            } catch {}
        },

        // === 表情回应（含查询成员） ===
        async setMessageReaction(request: MessageReactionRequest): Promise<void> {
            const roomId = Number(request.roomId)
            if (roomId >= 0) throw new Error('仅支持对群消息添加表情回应')
            const decoded = decodeMessageId(String(request.messageId))
            if (!decoded || decoded.messageSeq <= 0) throw new Error('无效的群消息 ID')
            const res = await ctx.ntMsgApi.setGroupMsgReaction(
                -roomId,
                decoded.messageSeq,
                String(request.id),
                Boolean(request.set),
                request.type,
            )
            if (res && res.errorCode && res.errorCode !== 0) {
                throw new Error(res.errorMsg || `表情回应失败 (${res.errorCode})`)
            }
        },

        async getMessageReactionUsers(request: MessageReactionUsersRequest): Promise<MessageReactionUsersResponse> {
            const roomId = Number(request.roomId)
            if (roomId >= 0) {
                return {
                    users: [],
                    totalCount: 0,
                    isComplete: true,
                    source: 'server',
                    error: '仅支持查询群消息的表情回应成员',
                }
            }
            const decoded = decodeMessageId(String(request.messageId))
            if (!decoded || decoded.messageSeq <= 0) {
                return {
                    users: [],
                    totalCount: 0,
                    isComplete: false,
                    source: 'cache',
                    error: '无效的群消息 ID',
                }
            }
            const groupId = -roomId
            const peer = { chatType: NT_CHAT_TYPE.Group, peerUid: String(groupId) }
            const collected: Array<{
                userId: number
                nickname: string
                card?: string
                role?: string
                title?: string
                isSelf?: boolean
            }> = []
            const seen = new Set<number>()
            let cookie = ''
            let isLastPage = false

            try {
                for (let page = 0; page < 10; page++) {
                    const res = await ctx.ntMsgApi.getMsgReactionList(
                        peer,
                        decoded.messageSeq,
                        String(request.id),
                        50,
                        cookie,
                    )
                    for (const u of res?.users || []) {
                        const memberUin = Number(u.uin)
                        if (!Number.isFinite(memberUin) || memberUin <= 0 || seen.has(memberUin)) continue
                        seen.add(memberUin)
                        const memberInfo = await adapterImpl._getGroupMemberInfo(groupId, memberUin, false)
                        collected.push({
                            userId: memberUin,
                            nickname: memberInfo?.nickname || u.nick || String(memberUin),
                            card: memberInfo?.card || '',
                            role: memberInfo?.role,
                            title: memberInfo?.title,
                            isSelf: memberUin === uin,
                        })
                    }
                    cookie = res?.cookie || ''
                    isLastPage = Boolean(res?.isLastPage) || !cookie
                    if (isLastPage) break
                }

                // 同步本地缓存的 user_ids
                if (storage && collected.length > 0) {
                    const existing = await storage.getMessage(roomId, String(request.messageId))
                    if (existing) {
                        const nextList: MessageReaction[] = Array.isArray(existing.emoji_reactions)
                            ? [...existing.emoji_reactions]
                            : []
                        const idx = nextList.findIndex(
                            (r) => String(r.id) === String(request.id) && Number(r.type) === Number(request.type),
                        )
                        const userIds = normalizeReactionUserIds(collected.map((u) => u.userId))
                        if (idx >= 0) {
                            nextList[idx] = {
                                ...nextList[idx],
                                count: Math.max(nextList[idx].count, userIds.length),
                                user_ids: userIds,
                                is_clicked: userIds.includes(uin) || Boolean(nextList[idx].is_clicked),
                            }
                            await storage.updateMessage(roomId, String(existing._id), { emoji_reactions: nextList })
                            clients.renewMessage(roomId, String(existing._id), {
                                ...existing,
                                emoji_reactions: nextList,
                            })
                        }
                    }
                }

                return {
                    users: collected,
                    totalCount: collected.length,
                    isComplete: isLastPage,
                    source: isLastPage ? 'server' : 'partial',
                }
            } catch (err) {
                return {
                    users: [],
                    totalCount: 0,
                    isComplete: false,
                    source: 'cache',
                    error: err instanceof Error ? err.message : String(err),
                }
            }
        },

        // === 免打扰同步与写入 ===
        async syncNotificationSettings(
            resolve?: (result: {
                ok: boolean
                syncedGroups: number
                syncedFriends: number
                syncedTotal: number
                error?: string
            }) => void,
        ) {
            if (!storage) {
                const res = {
                    ok: false,
                    syncedGroups: 0,
                    syncedFriends: 0,
                    syncedTotal: 0,
                    error: '存储未初始化',
                }
                safeCall(resolve, res)
                return res
            }
            try {
                const groups = await ctx.ntGroupApi.getGroups(true)
                const rooms = await storage.getAllRooms()
                const roomMap = new Map<number, Room>(rooms.map((r) => [r.roomId, r]))
                let syncedGroups = 0
                for (const g of groups || []) {
                    const groupId = Number(g.groupCode)
                    const mode = groupMsgMaskToNotifyMode(g.msgMask)
                    groupMaskCache.set(groupId, { mode, timestamp: Date.now() })
                    const room = roomMap.get(-groupId)
                    if (room && room.notifyMode !== mode) {
                        const priority = notifyModeToPriority(mode, true)
                        await storage.updateRoom(-groupId, { notifyMode: mode, priority })
                        clients.updateRoom({ ...room, notifyMode: mode, priority })
                        syncedGroups++
                    }
                }
                let syncedFriends = 0
                try {
                    const friendModes = await fetchFriendNotifyModes(true)
                    for (const [friendUin, mode] of friendModes) {
                        const room = roomMap.get(friendUin)
                        if (room && room.notifyMode !== mode) {
                            const priority = notifyModeToPriority(mode, false)
                            await storage.updateRoom(friendUin, { notifyMode: mode, priority })
                            clients.updateRoom({ ...room, notifyMode: mode, priority })
                            syncedFriends++
                        }
                    }
                } catch (friendErr) {
                    logger.warn?.('[llbot-nt] sync friend DND (0xfd4_1) failed:', friendErr)
                }
                const res = {
                    ok: true,
                    syncedGroups,
                    syncedFriends,
                    syncedTotal: syncedGroups + syncedFriends,
                }
                safeCall(resolve, res)
                return res
            } catch (err) {
                const res = {
                    ok: false,
                    syncedGroups: 0,
                    syncedFriends: 0,
                    syncedTotal: 0,
                    error: err instanceof Error ? err.message : String(err),
                }
                safeCall(resolve, res)
                return res
            }
        },

        async setRoomNotifyMode(roomId: number, mode: RoomNotifyMode) {
            if (!storage) return
            const isGroup = roomId < 0
            const normalized = normalizeNotifyMode(mode, isGroup)
            if (normalized === undefined) return
            const priority = notifyModeToPriority(normalized, isGroup)
            await storage.updateRoom(roomId, { notifyMode: normalized, priority })
            const room = await storage.getRoom(roomId)
            if (room) clients.updateRoom({ ...room, notifyMode: normalized, priority })
            if (isGroup) {
                const mask = notifyModeToGroupMsgMask(normalized)
                await ctx.ntGroupApi.setGroupMsgMask(-roomId, mask).catch((err: unknown) => {
                    logger.warn?.('[llbot-nt] setGroupMsgMask failed:', err)
                })
                groupMaskCache.set(-roomId, { mode: normalized, timestamp: Date.now() })
            }
        },

        // === 历史记录（单房 + 7 天批量带 getLatestMsgSeq 快速跳过） ===
        stopFetchingHistory(roomId?: number) {
            if (roomId !== undefined) {
                const entry = activeRoomFetches.get(roomId)
                if (entry) entry.stopRequested = true
                return
            }
            for (const entry of activeRoomFetches.values()) {
                entry.stopRequested = true
            }
        },

        stopHistorySync() {
            historySyncStopRequested = true
        },

        async fetchRoomHistoryInternal(
            messageId: string,
            roomId: number,
            currentLoadedMessagesCount = 0,
            internalOptions?: { minTimeMs?: number; isAuto?: boolean; initialSeq?: number },
        ): Promise<FetchRoomHistoryResult> {
            const existing = activeRoomFetches.get(roomId)
            if (existing) {
                return await existing.promise
            }

            const state = { stopRequested: false, promise: null as unknown as Promise<FetchRoomHistoryResult> }
            const run = async (): Promise<FetchRoomHistoryResult> => {
                if (!storage) {
                    return {
                        ok: false,
                        roomId,
                        fetchedCount: 0,
                        scannedCount: 0,
                        stopped: false,
                        error: '存储未初始化',
                    }
                }
                const room = await storage.getRoom(roomId)
                const roomName = room?.roomName || String(Math.abs(roomId))
                const peer = await getPeerForRoom(roomId)
                const configuredMinDate = config.fetchHistoryMinDate
                    ? new Date(config.fetchHistoryMinDate).getTime()
                    : 0
                const optionMinTime = Number(internalOptions?.minTimeMs || 0)
                const effectiveMinTimeMs = Math.max(
                    Number.isFinite(configuredMinDate) ? configuredMinDate : 0,
                    Number.isFinite(optionMinTime) ? optionMinTime : 0,
                )

                let startSeq = 0
                if (messageId) {
                    const decoded = decodeMessageId(messageId)
                    if (decoded && decoded.messageSeq > 0) startSeq = decoded.messageSeq - 1
                }
                if (startSeq <= 0 && Number(internalOptions?.initialSeq || 0) > 0) {
                    startSeq = Number(internalOptions!.initialSeq)
                }
                if (startSeq <= 0) {
                    startSeq = await ctx.ntMsgApi.getLatestMsgSeq(peer)
                }

                let fetchedCount = 0
                let scannedCount = 0
                let pages = 0
                let fetchError: string | undefined
                const seenIds = new Set<string>()
                let bestTimeMs = 0
                let bestLastMessage: ReturnType<typeof buildRoomLastMessageFromMessage> | null = null

                while (startSeq > 0 && !state.stopRequested) {
                    try {
                        const batchSize = Math.min(30, startSeq)
                        const res = await ctx.ntMsgApi.getMsgsBySeqAndCount(peer, startSeq, batchSize, true)
                        const msgList: NtMessageLike[] = res?.msgList || []
                        pages++
                        if (msgList.length === 0) break

                        const toInsert: Message[] = []
                        let reachedMinDate = false
                        let hitExisting = false
                        let minSeqInBatch = startSeq

                        for (const raw of msgList) {
                            const seq = Number(raw.msgSeq)
                            if (seq > 0 && seq < minSeqInBatch) minSeqInBatch = seq
                            const rawTimeMs = Number(raw.msgTime || 0) * 1000
                            if (effectiveMinTimeMs > 0 && rawTimeMs > 0 && rawTimeMs < effectiveMinTimeMs) {
                                reachedMinDate = true
                                continue
                            }
                            const { message, lastMessage } = await convertNtMessageToIca(raw, roomId, true)
                            scannedCount++
                            const msgId = String(message._id)
                            if (seenIds.has(msgId)) continue
                            seenIds.add(msgId)
                            const exists = await storage.getMessage(roomId, msgId)
                            if (exists) {
                                hitExisting = true
                                continue
                            }
                            toInsert.push(message)
                            const msgTimeMs = Number(message.time || 0)
                            if (msgTimeMs >= bestTimeMs) {
                                bestTimeMs = msgTimeMs
                                bestLastMessage = buildRoomLastMessageFromMessage(
                                    message,
                                    lastMessage.content || '',
                                    uin,
                                )
                            }
                        }

                        if (toInsert.length > 0) {
                            await storage.addMessages(roomId, toInsert)
                            fetchedCount += toInsert.length
                        }
                        clients.roomHistoryProgress({
                            roomId,
                            roomName,
                            active: true,
                            phase: 'fetching',
                            fetchedCount,
                            scannedCount,
                            pages,
                        })
                        if (hitExisting || reachedMinDate || minSeqInBatch <= 1) break
                        startSeq = minSeqInBatch - 1
                    } catch (err) {
                        fetchError = err instanceof Error ? err.message : String(err)
                        break
                    }
                }

                // 拉到比当前会话更新的历史消息时同步更新房间摘要与排序时间
                if (bestTimeMs > 0 && bestLastMessage) {
                    const latestRoom = await storage.getRoom(roomId)
                    if (latestRoom && shouldUpdateRoomLastMessage(latestRoom, bestTimeMs, bestLastMessage.content)) {
                        latestRoom.utime = Math.max(Number(latestRoom.utime || 0), bestTimeMs)
                        latestRoom.lastMessage = bestLastMessage
                        await storage.updateRoom(roomId, {
                            utime: latestRoom.utime,
                            lastMessage: latestRoom.lastMessage,
                        })
                        clients.updateRoom(latestRoom)
                    }
                }

                if (!internalOptions?.isAuto || fetchedCount > 0) {
                    const refreshed =
                        (await storage.fetchMessages(roomId, {}, (Number(currentLoadedMessagesCount) || 0) + 20)) || []
                    await processMessagesRkey(refreshed)
                    clients.setMessages(roomId, refreshed)
                }
                const phase = state.stopRequested ? 'stopped' : fetchError ? 'error' : 'done'
                clients.roomHistoryProgress({
                    roomId,
                    roomName,
                    active: false,
                    phase,
                    fetchedCount,
                    scannedCount,
                    pages,
                    error: fetchError,
                })
                return {
                    ok: !fetchError,
                    roomId,
                    fetchedCount,
                    scannedCount,
                    stopped: state.stopRequested,
                    error: fetchError,
                }
            }

            state.promise = run().finally(() => {
                activeRoomFetches.delete(roomId)
            })
            activeRoomFetches.set(roomId, state)
            return await state.promise
        },

        async fetchHistory(
            messageId: string,
            roomId: number,
            currentLoadedMessagesCount = 0,
            ack?: (res: FetchRoomHistoryResult) => void,
        ): Promise<FetchRoomHistoryResult> {
            const res = await adapterImpl.fetchRoomHistoryInternal(messageId, roomId, currentLoadedMessagesCount)
            ack?.(res)
            return res
        },

        async fetch7DaysHistory(options?: Fetch7DaysHistoryOptions, ack?: (res: any) => void) {
            if (historySyncRunning || !storage) {
                const res = {
                    ok: false,
                    totalRooms: 0,
                    updatedRooms: 0,
                    syncedMessages: 0,
                    error: historySyncRunning ? '已有历史同步任务正在运行' : '存储未初始化',
                }
                ack?.(res)
                return res
            }
            historySyncRunning = true
            historySyncStopRequested = false
            const reason = options?.reason || 'manual'
            try {
                const rooms = await storage.getAllRooms()
                const roomMap = new Map(rooms.map((r) => [r.roomId, r]))
                const targets = prioritizeSyncTargets(
                    rooms.map((r) => ({ roomId: r.roomId, unread: r.unreadCount })),
                    roomMap,
                    options?.priorityRoomId,
                )
                const sevenDaysMinTime = Date.now() - 7 * 24 * 60 * 60 * 1000
                const totalRooms = targets.length
                let completedRooms = 0
                let updatedRooms = 0
                let syncedMessages = 0
                for (const target of targets) {
                    if (historySyncStopRequested) break
                    const room = roomMap.get(target.roomId)!
                    try {
                        const peer = await getPeerForRoom(room.roomId)
                        const latestSeq = await ctx.ntMsgApi.getLatestMsgSeq(peer)
                        const latestLocal = await storage.fetchMessages(room.roomId, {}, 1)
                        const localSeq = latestLocal?.[0]?._id
                            ? decodeMessageId(String(latestLocal[0]._id))?.messageSeq || 0
                            : 0
                        if (latestSeq > 0 && latestSeq > localSeq) {
                            const r = await adapterImpl.fetchRoomHistoryInternal('', room.roomId, 0, {
                                minTimeMs: sevenDaysMinTime,
                                isAuto: true,
                                initialSeq: latestSeq,
                            })
                            if (r?.fetchedCount > 0) {
                                updatedRooms++
                                syncedMessages += r.fetchedCount
                            }
                        }
                    } catch {}
                    completedRooms++
                    clients.historySyncProgress?.({
                        active: !historySyncStopRequested && completedRooms < totalRooms,
                        phase: historySyncStopRequested ? 'stopped' : completedRooms >= totalRooms ? 'done' : 'syncing',
                        reason,
                        completedRooms,
                        totalRooms,
                        syncedMessages,
                        updatedRooms,
                        currentRoomId: room.roomId,
                        currentRoomName: room.roomName || String(room.roomId),
                    })
                }
                const res = {
                    ok: true,
                    totalRooms,
                    updatedRooms,
                    syncedMessages,
                    stopped: historySyncStopRequested,
                }
                ack?.(res)
                return res
            } finally {
                historySyncRunning = false
            }
        },

        // === 完整群文件系统 ===
        acquireGfs(gid: number) {
            const getCache = () => {
                let map = gfsEntryCache.get(gid)
                if (!map) {
                    map = new Map()
                    gfsEntryCache.set(gid, map)
                }
                return map
            }
            const toStat = (f: any, isDir = false, fallbackPid = '/') => {
                if (isDir) {
                    return {
                        fid: f.folderId,
                        name: f.folderName,
                        size: 0,
                        is_dir: true,
                        create_time: Number(f.createTime || 0),
                        modify_time: Number(f.modifyTime || 0),
                        user_id: Number(f.createUin || f.uploaderUin || 0),
                        file_count: Number(f.totalFileCount || 0),
                        pid: f.parentFolderId || fallbackPid || '/',
                    }
                }
                return {
                    fid: f.fileId,
                    name: f.fileName,
                    size: Number(f.fileSize || 0),
                    is_dir: false,
                    create_time: Number(f.uploadedTime ?? f.uploadTime ?? f.createTime ?? 0),
                    modify_time: Number(f.modifiedTime ?? f.modifyTime ?? f.uploadedTime ?? f.uploadTime ?? 0),
                    duration: Number(f.expireTime || 0),
                    download_times: Number(f.downloadedTimes ?? f.downloadTimes ?? 0),
                    user_id: Number(f.uploaderUin || 0),
                    busid: Number(f.busId || 102),
                    pid: f.parentDirectory || f.parentFolderId || fallbackPid || '/',
                }
            }
            const ls = async (pid = '/', start = 0, limit = 100) => {
                const currentPid = pid || '/'
                const res = await ctx.ntGroupApi.getGroupFileList(gid, currentPid, start, limit)
                const cache = getCache()
                let entries: any[]
                if (Array.isArray(res?.items)) {
                    entries = []
                    for (const item of res.items) {
                        if (item?.folderInfo) entries.push(toStat(item.folderInfo, true, currentPid))
                        else if (item?.fileInfo) entries.push(toStat(item.fileInfo, false, currentPid))
                    }
                } else {
                    const folders = (res?.folderList || []).map((f: any) => toStat(f, true, currentPid))
                    const files = (res?.fileList || []).map((f: any) => toStat(f, false, currentPid))
                    entries = [...folders, ...files]
                }
                for (const entry of entries) {
                    if (entry?.fid) {
                        cache.set(String(entry.fid), {
                            isDir: Boolean(entry.is_dir),
                            pid: String(entry.pid || currentPid),
                            busid: Number(entry.busid || 102),
                        })
                    }
                }
                return entries
            }
            const resolveGfsEntryMeta = async (fid: string) => {
                const cache = getCache()
                let meta = cache.get(fid)
                if (!meta) {
                    try {
                        await ls('/')
                        meta = cache.get(fid)
                    } catch {
                        // 拉根目录失败时按文件兜底
                    }
                }
                return meta || { isDir: false, pid: '/', busid: 102 }
            }
            return {
                gid,
                ls,
                async dir(pid = '/', start = 0, limit = 100) {
                    return ls(pid, start, limit)
                },
                async stat(fid: string) {
                    return { fid, url: await resolveGroupFileUrl(gid, fid) }
                },
                async mkdir(name: string) {
                    return await ctx.ntGroupApi.createGroupFolder(gid, name)
                },
                async rm(fid: string) {
                    const meta = await resolveGfsEntryMeta(fid)
                    const res = meta.isDir
                        ? await ctx.ntGroupApi.deleteGroupFolder(gid, fid)
                        : await ctx.ntGroupApi.deleteGroupFile(gid, fid, meta.busid || 102)
                    getCache().delete(fid)
                    return res
                },
                async mv(fid: string, pid: string) {
                    const meta = await resolveGfsEntryMeta(fid)
                    const targetPid = pid || '/'
                    const res = await ctx.ntGroupApi.moveGroupFile(gid, fid, meta.pid || '/', targetPid)
                    if (getCache().has(fid)) {
                        getCache().set(fid, { ...meta, pid: targetPid })
                    }
                    return res
                },
                async rename(fid: string, name: string) {
                    const meta = await resolveGfsEntryMeta(fid)
                    if (meta.isDir) {
                        return await ctx.ntGroupApi.renameGroupFolder(gid, fid, name)
                    }
                    return await ctx.ntGroupApi.renameGroupFile(gid, fid, meta.pid || '/', name)
                },
                async upload(filePath: string, pid = '/', name?: string) {
                    return await ctx.ntFileApi.uploadGroupFile(
                        gid,
                        filePath,
                        name || path.basename(filePath),
                        pid || '/',
                    )
                },
                async download(fid: string) {
                    return { url: await resolveGroupFileUrl(gid, fid) }
                },
            }
        },

        async getPrivateFileUrl(fileId: string, cb: (url: string) => void) {
            try {
                // 兼容 user_id|file_id|file_hash 格式
                const parts = String(fileId).split('|')
                const hasUserPrefix = parts.length >= 2 && /^\d+$/.test(parts[0])
                const peerUin = hasUserPrefix ? Number(parts[0]) : 0
                const realFileId = hasUserPrefix ? parts[1] : parts[0]
                let peerUid = peerUin > 0 ? (await ctx.ntUserApi.getUidByUin(peerUin)) || '' : ''
                // 兼容历史数据库中未带 peerUin 前缀的裸 fileUuid
                if (!peerUid && realFileId && typeof ctx.store?.getFileCacheById === 'function') {
                    try {
                        const cached = await ctx.store.getFileCacheById(realFileId)
                        peerUid = cached?.[0]?.peerUid || ''
                    } catch {
                        // 缓存查询失败不影响继续尝试 selfUid
                    }
                }
                safeCall(cb, await resolvePrivateFileUrl(realFileId, peerUid))
            } catch {
                safeCall(cb, '')
            }
        },

        async getGroupFileMeta(gin: number, fid: string, resolve: (meta: { url: string }) => void) {
            try {
                safeCall(resolve, { url: await resolveGroupFileUrl(gin, fid) })
            } catch {
                safeCall(resolve, { url: '' })
            }
        },

        // === 群管理 / 打卡 / 精华 / 荣誉 ===
        async setGroupNick(gin: number, nick: string): Promise<GroupManagementResult> {
            return adapterImpl.setGroupCard(gin, uin, nick)
        },

        async setGroupCard(gin: number, uinTarget: number, card: string): Promise<GroupManagementResult> {
            try {
                const uid = await ctx.ntUserApi.getUidByUin(uinTarget, gin)
                if (!uid) throw new Error('无法获取成员 UID')
                await ctx.ntGroupApi.setGroupMemberCard(gin, uid, card)
                memberInfoCache.delete(`${gin}:${uinTarget}`)
                groupMembersFetcher.clear(gin)
                return { ok: true }
            } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) }
            }
        },

        async setGroupAdmin(gin: number, uinTarget: number, isSet: boolean): Promise<GroupManagementResult> {
            try {
                const uid = await ctx.ntUserApi.getUidByUin(uinTarget, gin)
                if (!uid) throw new Error('无法获取成员 UID')
                await ctx.ntGroupApi.setGroupMemberAdmin(gin, uid, Boolean(isSet))
                memberInfoCache.delete(`${gin}:${uinTarget}`)
                groupMembersFetcher.clear(gin)
                return { ok: true }
            } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) }
            }
        },

        async setGroupSpecialTitle(gin: number, uinTarget: number, title: string): Promise<GroupManagementResult> {
            try {
                const uid = await ctx.ntUserApi.getUidByUin(uinTarget, gin)
                if (!uid) throw new Error('无法获取成员 UID')
                await ctx.ntGroupApi.setGroupMemberSpecialTitle(gin, uid, title)
                memberInfoCache.delete(`${gin}:${uinTarget}`)
                groupMembersFetcher.clear(gin)
                return { ok: true }
            } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) }
            }
        },

        async setGroupName(
            gin: number,
            name: string,
            resolve?: (res: GroupManagementResult) => void,
        ): Promise<GroupManagementResult> {
            try {
                await ctx.ntGroupApi.setGroupName(gin, name)
                groupListCache = null
                const res = { ok: true }
                safeCall(resolve, res)
                return res
            } catch (err) {
                const res = { ok: false, error: err instanceof Error ? err.message : String(err) }
                safeCall(resolve, res)
                return res
            }
        },

        async setGroupBan(
            gin: number,
            uinTarget: number,
            duration: number,
            resolve?: (res: GroupManagementResult) => void,
        ): Promise<GroupManagementResult> {
            try {
                if (uinTarget === 0) {
                    await ctx.ntGroupApi.muteGroup(gin, duration > 0)
                } else {
                    const uid = await ctx.ntUserApi.getUidByUin(uinTarget, gin)
                    if (!uid) throw new Error('无法获取成员 UID')
                    await ctx.ntGroupApi.muteGroupMember(gin, [{ uid, duration }])
                }
                const res = { ok: true }
                safeCall(resolve, res)
                return res
            } catch (err) {
                const res = { ok: false, error: err instanceof Error ? err.message : String(err) }
                safeCall(resolve, res)
                return res
            }
        },

        async setGroupKick(
            gin: number,
            uinTarget: number,
            rejectAddRequest = false,
            resolve?: (res: GroupManagementResult) => void,
        ): Promise<GroupManagementResult> {
            try {
                const uid = await ctx.ntUserApi.getUidByUin(uinTarget, gin)
                if (!uid) throw new Error('无法获取成员 UID')
                await ctx.ntGroupApi.kickGroupMember(gin, [uid], Boolean(rejectAddRequest))
                memberInfoCache.delete(`${gin}:${uinTarget}`)
                groupMembersFetcher.clear(gin)
                const res = { ok: true }
                safeCall(resolve, res)
                return res
            } catch (err) {
                const res = { ok: false, error: err instanceof Error ? err.message : String(err) }
                safeCall(resolve, res)
                return res
            }
        },

        async setGroupLeave(
            gin: number,
            _isDismiss = false,
            resolve?: (res: GroupManagementResult) => void,
        ): Promise<GroupManagementResult> {
            try {
                await ctx.ntGroupApi.quitGroup(gin)
                await adapterImpl.removeChat(-gin).catch(() => {})
                const res = { ok: true }
                safeCall(resolve, res)
                return res
            } catch (err) {
                const res = { ok: false, error: err instanceof Error ? err.message : String(err) }
                safeCall(resolve, res)
                return res
            }
        },

        async setGroupRemark(gin: number, remark: string) {
            await ctx.ntGroupApi.setGroupRemark(String(gin), remark)
        },

        async setFriendRemark(targetUin: number, remark: string) {
            const uid = await ctx.ntUserApi.getUidByUin(targetUin)
            if (uid) await ctx.ntFriendApi.setFriendRemark(uid, remark)
        },

        async sendGroupSign(gin: number) {
            await ctx.ntGroupApi.groupClockIn(gin)
        },

        async setGroupEssence(
            gin: number,
            messageId: string,
            isSet: boolean,
            msgSeq?: number,
            msgRandom?: number,
        ): Promise<GroupEssenceActionResult> {
            try {
                let seq = msgSeq || 0
                let random = msgRandom || 0
                if (!seq && messageId) {
                    const decoded = decodeMessageId(messageId)
                    seq = decoded?.messageSeq || 0
                    random = decoded?.random || 0
                }
                if (!seq) throw new Error('缺少有效的消息 seq')
                // Milky 编码的 messageId 不含 msgRandom，设为精华时需从本地缓存或服务器回查真实 random
                if (!random) {
                    const cached = ctx.store.getMsgBySeq(String(gin), seq)
                    if (cached?.msgRandom) {
                        random = Number(cached.msgRandom)
                    } else if (typeof ctx.ntMsgApi?.getSingleMsg === 'function') {
                        const res = await ctx.ntMsgApi
                            .getSingleMsg({ chatType: NT_CHAT_TYPE.Group, peerUid: String(gin) }, seq)
                            .catch(() => null)
                        const found = res?.msgList?.[0]
                        if (found?.msgRandom) random = Number(found.msgRandom)
                    }
                }
                if (isSet) {
                    await ctx.ntGroupApi.addGroupEssence(gin, seq, random)
                } else {
                    await ctx.ntGroupApi.removeGroupEssence(gin, seq, random)
                }
                return { ok: true }
            } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) }
            }
        },

        async getGroupEssenceMessages(gin: number, pageIndex = 0, pageSize = 20): Promise<GroupEssenceListResult> {
            try {
                if (typeof ctx.ntWebApi?.getGroupEssenceList !== 'function') {
                    return { ok: false, messages: [], isEnd: true, error: '当前协议不支持群精华查询' }
                }
                const res = await ctx.ntWebApi.getGroupEssenceList(gin, pageIndex, pageSize)
                const list = Array.isArray(res?.data?.msg_list) ? res.data.msg_list : []
                return {
                    ok: true,
                    messages: list.map((item: any) => {
                        const senderId = Number(item.sender_uin || 0)
                        const operatorId = Number(item.add_digest_uin ?? item.operator_uin ?? 0)
                        const operatorNick = item.add_digest_nick ?? item.operator_nick ?? ''
                        const operationTime = Number(item.add_digest_time ?? item.operator_time ?? 0)
                        const msgSeq = Number(item.msg_seq || 0)
                        const msgRandom = Number(item.msg_random || 0)
                        const senderTime = Number(item.sender_time || 0)
                        const messageId = encodeGroupMessageId(gin, senderId, msgSeq, 0)
                        return {
                            sender_id: senderId,
                            senderId,
                            sender_nick: item.sender_nick || '',
                            senderNick: item.sender_nick || '',
                            sender_time: senderTime,
                            senderTime,
                            operator_id: operatorId,
                            operatorId,
                            operator_nick: operatorNick,
                            operatorNick,
                            operator_time: operationTime,
                            operationTime,
                            msg_seq: msgSeq,
                            msgSeq,
                            msg_random: msgRandom,
                            msgRandom,
                            message_id: messageId,
                            messageId,
                            content: item.msg_content ?? item.content ?? [],
                        }
                    }),
                    isEnd: Boolean(res?.data?.is_end ?? true),
                }
            } catch (err) {
                return { ok: false, messages: [], isEnd: true, error: err instanceof Error ? err.message : String(err) }
            }
        },

        async getGroupHonorInfo(gin: number, type = 'all') {
            try {
                const psKeys = await ctx.ntUserApi.getPSkey(['qun.qq.com'])
                const pSkey =
                    psKeys instanceof Map
                        ? psKeys.get('qun.qq.com') || ''
                        : psKeys && typeof psKeys === 'object'
                          ? psKeys['qun.qq.com'] || ''
                          : ''
                const result: Record<string, any> = { group_id: gin }
                if (type === 'all' || type === 'talkative') {
                    const resp = await ctx.ntWebApi.getGroupHonorTalkative(gin, pSkey)
                    if (resp?.retcode && resp.retcode !== 0) throw new Error(resp.msg || '获取龙王荣誉失败')
                    const data = resp?.data || {}
                    if (data.current_talkative) {
                        result.current_talkative = {
                            user_id: data.current_talkative.uin,
                            nickname: data.current_talkative.nick,
                            avatar: data.current_talkative.avatar,
                            day_count: data.current_talkative.day_count,
                        }
                    }
                    result.talkative_list = (data.talkative_list || []).map((t: any) => ({
                        user_id: t.uin,
                        nickname: t.nick,
                        avatar: t.avatar,
                        description: `${t.day_count_history}天，最长蝉联${t.day_count_max}天`,
                    }))
                }
                if (type === 'all' || type === 'performer') {
                    const resp = await ctx.ntWebApi.getGroupHonorContinuous(gin, 2, pSkey)
                    if (resp?.retcode && resp.retcode !== 0) throw new Error(resp.msg || '获取群聊之火荣誉失败')
                    result.performer_list = (resp?.data?.continuous_list || []).map((c: any) => ({
                        user_id: c.uin,
                        nickname: c.nick,
                        avatar: c.avatar,
                        description: `连续发消息${c.day_count}天`,
                    }))
                }
                if (type === 'all' || type === 'legend') {
                    const resp = await ctx.ntWebApi.getGroupHonorContinuous(gin, 3, pSkey)
                    if (resp?.retcode && resp.retcode !== 0) throw new Error(resp.msg || '获取群聊炽焰荣誉失败')
                    result.legend_list = (resp?.data?.continuous_list || []).map((c: any) => ({
                        user_id: c.uin,
                        nickname: c.nick,
                        avatar: c.avatar,
                        description: `连续发消息${c.day_count}天`,
                    }))
                }
                if (type === 'all' || type === 'strong_newbie') {
                    result.strong_newbie_list = []
                }
                if (type === 'all' || type === 'emotion') {
                    const resp = await ctx.ntWebApi.getGroupHonorEmotion(gin, pSkey)
                    if (resp?.retcode && resp.retcode !== 0) throw new Error(resp.msg || '获取快乐源泉荣誉失败')
                    result.emotion_list = (resp?.data?.emotion_list || []).map((e: any) => ({
                        user_id: e.uin,
                        nickname: e.nick,
                        avatar: e.avatar,
                        description: `已连续发送表情包${e.day_count}天`,
                    }))
                }
                return { ok: true, data: result }
            } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) }
            }
        },

        async getGroupNotice(gin: number, resolve: (notices: any[]) => void) {
            try {
                const res = await ctx.ntWebApi?.getGroupBulletinList?.(gin)
                resolve(res?.feeds || res?.inst || [])
            } catch {
                resolve([])
            }
        },

        async sendPoke(roomId: number, targetUin: number) {
            if (roomId < 0) {
                await sendGroupPokeWithCheck(-roomId, targetUin)
            } else {
                await sendPrivatePokeWithCheck(roomId || targetUin, targetUin === uin)
            }
        },

        async sendLike(targetUin: number, times = 1) {
            const uid = await ctx.ntUserApi.getUidByUin(targetUin)
            if (uid) await ctx.ntUserApi.sendProfileLike(uid, times)
        },

        // === 好友操作 ===
        async addFriend() {
            return { ok: false, error: '当前 LLBot NTQQ 协议暂不支持主动发送好友申请' }
        },

        async deleteFriend(memberUin: number, block = false) {
            const cleanUin = Number.isFinite(Number(memberUin)) ? Math.trunc(Number(memberUin)) : 0
            if (cleanUin <= 0) return { ok: false, error: '无效的好友 QQ 号' }
            try {
                const uid = await ctx.ntUserApi.getUidByUin(cleanUin)
                if (!uid) return { ok: false, error: '无法获取好友 UID' }
                await ctx.ntFriendApi.deleteFriend(uid, Boolean(block), true)
                await adapterImpl.removeChat(cleanUin).catch(() => {})
                return { ok: true }
            } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) }
            }
        },

        async inviteFriend() {
            return { ok: false, error: '当前 LLBot NTQQ 协议暂不支持主动邀请好友进群' }
        },

        // === 个人资料与在线状态 ===
        async getSelfProfile(): Promise<SelfProfileResponse> {
            try {
                const u = await ctx.ntUserApi.getUserByUin(uin)
                return {
                    ok: true,
                    profile: {
                        uin,
                        nickname: u?.nick || nickname,
                        signature: u?.bio ?? u?.longNick ?? '',
                    },
                }
            } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) }
            }
        },

        async setSelfNickname(newNick: string): Promise<SelfProfileActionResult> {
            const clean = typeof newNick === 'string' ? newNick.trim() : ''
            if (!clean) return { ok: false, error: '昵称不能为空' }
            try {
                await ctx.ntUserApi.modifySelfProfile({ nick: clean })
                nickname = clean
                sendOnlineState()
                return { ok: true }
            } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) }
            }
        },

        async setSelfSignature(signature: string): Promise<SelfProfileActionResult> {
            try {
                // LLBot modifySelfProfile 接收 bio 字段并在内部映射到协议的 longNick
                await ctx.ntUserApi.modifySelfProfile({ bio: typeof signature === 'string' ? signature : '' })
                return { ok: true }
            } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) }
            }
        },

        async setSelfAvatar(file: Buffer | string): Promise<SelfProfileActionResult> {
            let tempPath = ''
            try {
                if (Buffer.isBuffer(file)) {
                    const tmpDir = path.join(os.tmpdir(), 'hikaria-llbot-avatar')
                    await fs.promises.mkdir(tmpDir, { recursive: true })
                    tempPath = path.join(tmpDir, `avatar-${crypto.randomUUID()}${inferImageExtension(file)}`)
                    await fs.promises.writeFile(tempPath, file)
                    await ctx.ntUserApi.setSelfAvatar(tempPath)
                } else {
                    await ctx.ntUserApi.setSelfAvatar(file)
                }
                return { ok: true }
            } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) }
            } finally {
                if (tempPath) await fs.promises.rm(tempPath, { force: true }).catch(() => {})
            }
        },

        async setOnlineStatus(status: number) {
            try {
                await ctx.ntUserApi.setSelfStatus(Number(status), 0, 0)
            } catch (err) {
                logger.warn?.('[llbot-nt] setOnlineStatus failed:', err)
            }
        },

        // === 系统消息 / 请求处理 ===
        async getSystemMsg(cb: (map: Record<string, any>) => void) {
            const ret: Record<string, any> = {}
            try {
                const resolveUin = async (rawUin: unknown, uid?: string): Promise<number> => {
                    const num = Number(rawUin || 0)
                    if (num > 0) return num
                    if (!uid || typeof ctx.ntUserApi?.getUinByUid !== 'function') return 0
                    return Number((await ctx.ntUserApi.getUinByUid(uid).catch(() => 0)) || 0)
                }

                const appendFriendReqs = async (list: any[], isDoubt: boolean) => {
                    for (const req of list || []) {
                        if (!isDoubt) {
                            if (req.isInitiator === true) continue
                            // FriendReqType.PeerInitiator === 1
                            if (typeof req.state === 'number' && req.state !== 1) continue
                        }
                        const friendUid = req.friendUid || req.requestUid || ''
                        const userId = await resolveUin(req.uin, friendUid)
                        let nickname = String(req.nick || '')
                        if (!nickname && userId > 0 && typeof ctx.ntUserApi?.getUserByUin === 'function') {
                            const userInfo = await ctx.ntUserApi.getUserByUin(userId).catch(() => null)
                            nickname = String(userInfo?.nick || '')
                        }
                        if (!nickname) nickname = String(userId || '')
                        const flag = `llbot_friend:${friendUid}:${isDoubt ? 1 : 0}`
                        ret[flag] = {
                            request_type: 'friend',
                            sub_type: 'add',
                            user_id: userId,
                            nickname,
                            comment: req.comment || req.extWords || '',
                            source: req.source || '',
                            flag,
                        }
                    }
                }

                const friendReqs = await ctx.ntFriendApi.getFriendRequests(50).catch(() => [])
                await appendFriendReqs(friendReqs, false)
                if (typeof ctx.ntFriendApi.getDoubtFriendRequests === 'function') {
                    const doubtReqs = await ctx.ntFriendApi.getDoubtFriendRequests(50).catch(() => [])
                    await appendFriendReqs(doubtReqs, true)
                }

                for (const doubt of [false, true]) {
                    const groupRes = await ctx.ntGroupApi
                        .getGroupNotifications(doubt, 50)
                        .catch(() => ({ notifications: [] }))
                    for (const n of groupRes?.notifications || []) {
                        // RequestState.Unhandle === 1
                        if (typeof n.requestState === 'number' && n.requestState !== 1) continue
                        // 仅保留待审批的入群申请/邀请类型：1=JoinRequest, 2=Invitation, 22=InvitedJoinRequest
                        if (typeof n.type === 'number' && n.type !== 1 && n.type !== 2 && n.type !== 22) continue
                        const userId = await resolveUin(n.user1?.uin || n.initiatorUin, n.user1?.uid)
                        const flag = `llbot_group:${n.group?.groupCode || n.groupCode}:${n.sequence}:${n.type}:${doubt ? 1 : 0}`
                        ret[flag] = {
                            request_type: 'group',
                            sub_type: n.type === 2 ? 'invite' : 'add',
                            group_id: Number(n.group?.groupCode || n.groupCode || 0),
                            group_name: n.group?.groupName || String(n.groupCode || ''),
                            user_id: userId,
                            nickname: n.user1?.nickName || String(userId || ''),
                            comment: n.comment || n.postscript || '',
                            flag,
                        }
                    }
                }
            } catch (err) {
                logger.error?.('[llbot-nt] getSystemMsg error:', err)
            }
            safeCall(cb, ret)
        },

        async handleRequest(
            type: 'friend' | 'group',
            flag: string,
            approve = true,
            cbOrReason?: ((res: { ok: boolean; error?: string }) => void) | string,
            maybeReason = '',
        ) {
            const cb = typeof cbOrReason === 'function' ? cbOrReason : undefined
            const reason = typeof cbOrReason === 'string' ? cbOrReason : maybeReason
            try {
                if (type === 'friend' && flag.startsWith('llbot_friend:')) {
                    const [, uid, filtered] = flag.split(':')
                    if (filtered === '1') {
                        if (approve) await ctx.ntFriendApi.approvalDoubtFriendRequest(uid)
                    } else {
                        await ctx.ntFriendApi.approvalFriendRequest(uid, Boolean(approve))
                    }
                } else if (type === 'group' && flag.startsWith('llbot_group:')) {
                    const [, groupCode, seq, reqType, doubt] = flag.split(':')
                    await ctx.ntGroupApi.setGroupRequest(
                        doubt === '1',
                        Number(groupCode),
                        Number(seq),
                        Number(reqType),
                        Boolean(approve),
                        reason,
                    )
                }
                const res = { ok: true }
                safeCall(cb, res)
                return res
            } catch (err) {
                const res = { ok: false, error: err instanceof Error ? err.message : String(err) }
                safeCall(cb, res)
                return res
            }
        },

        // === QQ 表情搜索 ===
        async searchEmoticons(keyword: string, _cursor = '') {
            if (typeof ctx.ntMsgApi?.getRecommendFace !== 'function') {
                throw new Error('当前协议不支持表情搜索')
            }
            const res = await ctx.ntMsgApi.getRecommendFace(keyword)
            const rawItems: any[] = Array.isArray(res?.info)
                ? res.info
                : Array.isArray(res?.url)
                  ? res.url
                  : Array.isArray(res)
                    ? res
                    : []
            const urls = rawItems
                .map((item) => (typeof item === 'string' ? item : item?.url || ''))
                .filter((u): u is string => Boolean(u))
            return {
                items: urls.map((url, idx) => ({
                    id: `${keyword}-${idx}`,
                    url,
                    thumbUrl: url,
                    description: keyword,
                })),
                nextCursor: '',
                hasMore: false,
            }
        },

        // === 原始 PB 发包 ===
        async sendPacket(_type: string, cmd: string, body: Buffer | Uint8Array, cb?: (res?: Buffer) => void) {
            try {
                if (typeof ctx.qqProtocol.sendPB !== 'function') {
                    safeCall(cb)
                    return
                }
                const res = await ctx.qqProtocol.sendPB(cmd, body)
                const rawPb = res?.pb
                if (typeof rawPb === 'string') {
                    safeCall(cb, Buffer.from(rawPb, 'hex'))
                } else {
                    safeCall(cb, rawPb ? Buffer.from(rawPb) : undefined)
                }
            } catch {
                safeCall(cb)
            }
        },

        // === 存储代理方法 ===
        async getAllRooms(cb: (rooms: Room[]) => void) {
            safeCall(cb, (await storage?.getAllRooms()) || [])
        },
        async addRoom(room: Room, resolve?: (savedRoom: Room | null) => void) {
            if (!storage || !room || !Number.isFinite(Number(room.roomId)) || Number(room.roomId) === 0) {
                safeCall(resolve, null)
                return null
            }
            try {
                const roomId = Number(room.roomId)
                let savedRoom = await storage.getRoom(roomId)
                if (!savedRoom) {
                    const fallbackName =
                        room.roomName || (roomId < 0 ? String(-roomId) : await getPrivateRoomName(roomId))
                    const nextRoom: Room = {
                        ...createRoom(roomId, fallbackName),
                        ...room,
                        roomId,
                        roomName: fallbackName,
                    }
                    if (roomId < 0) {
                        const mode = await resolveGroupNotifyMode(-roomId)
                        if (mode !== null) {
                            nextRoom.notifyMode = mode
                            nextRoom.priority = notifyModeToPriority(mode, true)
                        }
                    } else if (roomId > 0) {
                        const mode = await resolveFriendNotifyMode(roomId)
                        if (mode !== null) {
                            nextRoom.notifyMode = mode
                            nextRoom.priority = notifyModeToPriority(mode, false)
                        }
                    }
                    await storage.addRoom(nextRoom)
                    savedRoom = (await storage.getRoom(roomId)) || nextRoom
                }
                clients.updateRoom(savedRoom)
                safeCall(resolve, savedRoom)
                return savedRoom
            } catch (err) {
                logger.error?.('[llbot-nt] addRoom failed:', err)
                safeCall(resolve, null)
                return null
            }
        },
        updateRoom(roomId: number, room: Partial<Room>) {
            if (room?.unreadCount === 0 && room.at === false && room.atMessageId === null) {
                void reportLatestMessageRead(roomId).catch(console.error)
            }
            return clients.applyRoomUpdate(storage, roomId, room)
        },
        async removeChat(roomId: number) {
            if (!storage) return
            await storage.removeRoom(roomId)
            await clients.refreshRooms(storage)
        },
        async fetchMessages(
            roomId: number,
            options: MessagePageOptions,
            client: Socket,
            callback: (messages: Message[]) => void,
        ) {
            const initialPage = !options?.before && !options?.after
            if (initialPage && storage) {
                void clients.clearRoomUnread(storage, roomId).catch(console.error)
                if (roomId < 0) {
                    try {
                        const group = await ctx.ntGroupApi?.getGroup?.(-roomId, false)
                        if (group) {
                            const nowSec = Math.floor(Date.now() / 1000)
                            const isShutUp =
                                Number(group.personShutupExpireTime || 0) > nowSec ||
                                (Number(group.groupShutupExpireTime || 0) > nowSec && Number(group.memberRole ?? 2) < 3)
                            client?.emit('setShutUp', isShutUp)
                        } else {
                            client?.emit('setShutUp', false)
                        }
                    } catch {
                        client?.emit('setShutUp', true)
                        client?.emit('message', '你已经不是群成员了')
                    }
                } else {
                    client?.emit('setShutUp', false)
                }
            }
            const limit = Number((options as (MessagePageOptions & { limit?: number }) | undefined)?.limit) || 20
            const messages = (await storage?.fetchMessages(roomId, options || {}, limit)) || []
            await processMessagesRkey(messages)
            if (messages.length && initialPage) {
                void reportLatestMessageRead(roomId, messages).catch(console.error)
            }
            safeCall(callback, messages)
        },
        async fetchMessagesAround(
            roomId: number,
            messageId: string,
            before: number,
            after: number,
            _client: Socket,
            callback: (messages: Message[]) => void,
        ) {
            const messages = (await storage?.fetchMessagesAround(roomId, messageId, before, after)) || []
            await processMessagesRkey(messages)
            safeCall(callback, messages)
        },
        async fetchImageMessages(
            roomId: number,
            pagination: MessagePagination,
            endTime: number | undefined,
            _client: Socket,
            callback: (messages: Message[]) => void,
        ) {
            const messages = (await storage?.fetchImageMessages(roomId, pagination, 20, endTime)) || []
            await processMessagesRkey(messages)
            safeCall(callback, messages)
        },
        async fetchMessageCalendar(
            roomId: number,
            tzOffsetMinutes: number | undefined,
            callback: (res: { roomId: number; tzOffsetMinutes: number; days: MessageCalendarDay[] }) => void,
        ) {
            const offset = normalizeCalendarTzOffsetMinutes(tzOffsetMinutes)
            try {
                const days = (await storage?.fetchMessageCalendar?.(roomId, offset)) || []
                for (const day of days) {
                    if (day.previewImageUrl) {
                        day.previewImageUrl = await replaceNtImageRkey(day.previewImageUrl)
                    }
                }
                safeCall(callback, {
                    roomId,
                    tzOffsetMinutes: offset,
                    days: [...days].sort((a, b) => a.epochDay - b.epochDay),
                })
            } catch {
                safeCall(callback, { roomId, tzOffsetMinutes: offset, days: [] })
            }
        },
        async clearUnread(roomId: number, callback: (unreadCount: number) => void) {
            try {
                if (storage) {
                    await clients.clearRoomUnread(storage, roomId)
                }
                safeCall(callback, 0)
            } catch {
                safeCall(callback, 0)
            }
        },
        async resolveUnreadTargetMessageId(roomId: number, unreadCount: number, callback: (id: string | null) => void) {
            safeCall(callback, (await storage?.resolveUnreadTargetMessageId(roomId, unreadCount)) || null)
        },
        async fetchMessagesBySender(
            roomId: number,
            senderId: number,
            pagination: MessagePagination,
            snapshotTime: number | undefined,
            _client: Socket,
            callback: (messages: Message[]) => void,
        ) {
            const messages =
                (await storage?.fetchMessagesBySender(roomId, String(senderId), pagination, 20, snapshotTime)) || []
            await processMessagesRkey(messages)
            safeCall(callback, messages)
        },
        async searchMessages(
            roomId: number,
            keyword: string,
            pagination: MessageSearchPagination,
            senderId: number | undefined,
            startTime: number | undefined,
            endTime: number | undefined,
            _client: Socket,
            callback: (messages: Message[]) => void,
        ) {
            const messages =
                (await storage?.searchMessages(
                    roomId,
                    keyword,
                    pagination,
                    20,
                    senderId === undefined ? undefined : String(senderId),
                    startTime,
                    endTime,
                )) || []
            await processMessagesRkey(messages)
            safeCall(callback, messages)
        },
        async searchMessagesMulti(request: MultiKeywordSearchRequest) {
            return executeMultiKeywordSearch(storage, request)
        },
        getStorage() {
            return storage || null
        },
        updateMessage(roomId: number, messageId: string, message: object) {
            return storage?.updateMessage(roomId, messageId, message)
        },
        async appendSystemMessage(roomId: number, message: Message) {
            if (!storage) return
            const room = await storage.getRoom(roomId)
            if (!room) return
            await storage.addMessage(roomId, message)
        },
        async getIgnoredChats(resolve: (chats: IgnoreChatInfo[]) => void) {
            safeCall(resolve, (await storage?.getIgnoredChats()) || [])
        },
        addIgnoredChat(info: IgnoreChatInfo) {
            return storage?.addIgnoredChat(info)
        },
        removeIgnoredChat(roomId: number) {
            return storage?.removeIgnoredChat(roomId)
        },
        async getForwardMsg(
            resId: string,
            fileNameOrResolve?: string | ((msgs: any[]) => void),
            maybeResolve?: (msgs: any[]) => void,
        ) {
            // 对齐 milkyAdapter 的 (resId, fileName, resolve) 并兼容 2 参数调用
            const resolve = typeof fileNameOrResolve === 'function' ? fileNameOrResolve : maybeResolve
            try {
                const res = await ctx.ntMsgApi.getForwardedMsgs(resId)
                const list: NtMessageLike[] = Array.isArray(res?.msgList)
                    ? res.msgList
                    : Array.isArray(res?.messages)
                      ? res.messages
                      : Array.isArray(res)
                        ? res
                        : []
                const out: any[] = []
                for (const m of list) {
                    const { message } = await convertNtMessageToIca(m, 0, true, list)
                    await processMessageRkey(message)
                    out.push(message)
                }
                safeCall(resolve, out)
            } catch {
                safeCall(resolve, [])
            }
        },
        async getCookies(domain: string, resolve: (cookies: string) => void) {
            try {
                safeCall(resolve, await getCookiesString(domain))
            } catch {
                safeCall(resolve, '')
            }
        },
        async getRoamingStamp(
            noCacheOrCb?: boolean | ((stamps: Array<{ id: number; url: string }>) => void),
            maybeCb?: (stamps: Array<{ id: number; url: string }>) => void,
        ) {
            // 兼容 Socket.IO 的 (no_cache, cb) 与单参数 (cb) 调用
            const cb = typeof noCacheOrCb === 'function' ? noCacheOrCb : maybeCb
            try {
                const res = await ctx.ntMsgApi.getCustomFaceList()
                const rawList = Array.isArray(res?.emojiInfoList)
                    ? res.emojiInfoList
                    : Array.isArray(res?.urls)
                      ? res.urls
                      : Array.isArray(res)
                        ? res
                        : []
                const stamps = rawList
                    .map((item: any, index: number) => ({
                        id: index,
                        url: typeof item === 'string' ? item : item?.url || '',
                    }))
                    .filter((item: { id: number; url: string }) => Boolean(item.url))
                safeCall(cb, stamps)
            } catch {
                safeCall(cb, [])
            }
        },
        async preloadImages() {
            return false
        },
        async flashTransferRequest(request: any, progress?: (percentage: number) => void) {
            const ntFileApi = ctx.ntFileApi
            const sendPB =
                typeof ctx.qqProtocol?.sendPB === 'function'
                    ? (cmd: string, body: Buffer | Uint8Array) => ctx.qqProtocol.sendPB!(cmd, body)
                    : null
            if (!ntFileApi && !sendPB) {
                return { ok: false, error: '当前 LLBot NTQQ 协议未提供 QQ 闪传接口' }
            }
            const requireNtFileApi = () => {
                if (!ntFileApi || typeof ntFileApi.getFlashFileInfo !== 'function') {
                    throw new Error('当前 LLBot NTQQ 协议未提供 QQ 闪传查询接口')
                }
                return ntFileApi
            }
            const requireSendPB = () => {
                if (!sendPB) {
                    throw new Error('当前 LLBot NTQQ 协议未提供 sendPB，不支持闪传客户端直传 v2')
                }
                return sendPB
            }
            const fileset = () => {
                const id = typeof request?.fileset_id === 'string' ? request.fileset_id.trim() : ''
                if (!id) throw new Error('文件集 ID 无效')
                return id
            }
            const extractCode = (input: string): string => {
                const trimmed = input.trim()
                if (!trimmed) throw new Error('请输入分享链接、分享码或文件集 ID')
                if (/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(trimmed)) return trimmed
                try {
                    const u = new URL(trimmed)
                    const directId = u.searchParams.get('fileSetId') || u.searchParams.get('fileset_id')
                    if (directId) return directId
                    const codeParam =
                        u.searchParams.get('k') || u.searchParams.get('code') || u.searchParams.get('share_code')
                    if (codeParam) return codeParam
                    const segs = u.pathname.split('/').filter(Boolean)
                    if (segs.length > 0) return segs[segs.length - 1]
                } catch {
                    // 非 URL 则直接视为分享码
                }
                return trimmed
            }
            const mapFlashFile = (f: any, fallbackFileSetId: string) => ({
                name: String(f.name || ''),
                cli_fileid: String(f.cliFileId || f.fileUuid || f.fileId || ''),
                srv_fileid: f.fileId ? String(f.fileId) : undefined,
                fileset_id: String(f.fileSetId || fallbackFileSetId),
                parent_id: f.parentId ? String(f.parentId) : undefined,
                is_dir: Boolean(f.isDir),
                file_size: String(f.fileSize ?? 0),
                file_type: typeof f.fileType === 'number' ? f.fileType : undefined,
                sha1: f.sha1Hex || f.sha1 || undefined,
                md5: f.md5Hex || f.md5 || undefined,
                physical: f.physical || (f.cliFileId ? { id: String(f.cliFileId), status: 2 } : undefined),
            })

            try {
                switch (request?.action) {
                    case 'capabilities':
                        return {
                            ok: true,
                            data: {
                                available: Boolean(ntFileApi?.getFlashFileInfo || sendPB),
                                uin,
                                client_upload_version: sendPB ? 2 : 0,
                            },
                        }
                    case 'resolve': {
                        const fileApi = requireNtFileApi()
                        const extracted = extractCode(String(request.input || ''))
                        if (/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(extracted)) {
                            return { ok: true, data: extracted }
                        }
                        const res = await fileApi.getFlashFileSetIdByCode(extracted)
                        if (!res?.fileSetId) throw new Error(res?.errMsg || '解析闪传链接失败')
                        return { ok: true, data: res.fileSetId }
                    }
                    case 'stat': {
                        const fileApi = requireNtFileApi()
                        const id = fileset()
                        const info = await fileApi.getFlashFileInfo(id, true)
                        return {
                            ok: true,
                            data: {
                                fileset_id: info.fileSetId || id,
                                name: info.name || '',
                                share_link: info.shareInfo?.shareLink || '',
                                total_file_count: Number(info.totalFileCount || 0),
                                total_file_size: Number(info.totalFileSize || 0),
                                expire_time: Number(info.expireTime || 0),
                                expire_left_time: Number(info.expireLeftTime || 0),
                                status: info.status,
                                upload_status: info.uploadStatus,
                                download_status: info.downloadStatus,
                            },
                        }
                    }
                    case 'list': {
                        const fileApi = requireNtFileApi()
                        const id = fileset()
                        const pages = await fileApi.getFlashFileList(id, true)
                        const list: any[] = []
                        for (const p of pages || []) {
                            const items = Array.isArray(p?.fileList) ? p.fileList : [p]
                            for (const f of items) {
                                if (!f) continue
                                list.push(mapFlashFile(f, id))
                            }
                        }
                        return { ok: true, data: list }
                    }
                    case 'urls': {
                        const fileApi = requireNtFileApi()
                        const id = fileset()
                        const reqFiles = Array.isArray(request.files) ? request.files : []
                        if (reqFiles.length === 0) throw new Error('请选择文件或目录')
                        const downloads: Array<{ path: string; url: string; size: number; sha1?: string }> = []
                        for (const file of reqFiles) {
                            if (file?.is_dir) continue
                            const relPath = request.prefix ? `${request.prefix}/${file.name}` : String(file.name || '')
                            const rawFileSize = Number(file.file_size || 0)
                            const dl = await fileApi.getFlashFileDownloadUrl({
                                fileSetId: id,
                                fileUuid: file.cli_fileid || file.physical?.id || '',
                                fileName: file.name || '',
                                // LLBot 的 FlashFileDownloadPreReq.fileSize 是 uint32，超过 4 GiB 会溢出；服务端允许传 0
                                fileSize:
                                    Number.isSafeInteger(rawFileSize) && rawFileSize > 0 && rawFileSize <= 0xffffffff
                                        ? rawFileSize
                                        : undefined,
                                // 不传 fileSha1Hex/fileMd5Hex：LLBot 会转成原始 bytes 塞进 0x12a9_200，服务端按 UTF-8 string 解码会报 155 invalid UTF-8
                                fileId: file.srv_fileid || undefined,
                            })
                            downloads.push({
                                path: relPath,
                                url: dl.fullUrl || dl.url || '',
                                size: rawFileSize,
                                sha1: file.sha1 || undefined,
                            })
                        }
                        return { ok: true, data: downloads }
                    }
                    case 'upload': {
                        const fileApi = requireNtFileApi()
                        if (typeof fileApi.uploadFlashFile !== 'function') {
                            throw new Error('当前 LLBot NTQQ 协议不支持上传闪传文件')
                        }
                        const entries = Array.isArray(request.entries) ? request.entries : []
                        const filePaths = entries
                            .filter((e: any) => !e?.is_dir && typeof e?.source_path === 'string' && e.source_path)
                            .map((e: any) => e.source_path)
                        if (filePaths.length === 0) throw new Error('请至少添加一个本地文件')
                        const title = String(request.name || '').trim() || path.basename(filePaths[0])
                        progress?.(10)
                        const res = await fileApi.uploadFlashFile(title, filePaths)
                        progress?.(100)
                        const created = res?.createFlashTransferResult || res
                        return {
                            ok: true,
                            data: {
                                fileset_id: created?.fileSetId || '',
                                share_link: created?.shareLink || '',
                                expire_time: Number(created?.expireTime || 0),
                                expire_left_time: Number(created?.expireLeftTime || 0),
                                downloads: res?.downloads || [],
                            },
                        }
                    }
                    case 'create': {
                        const pb = requireSendPB()
                        let uploaderNick = String(ctx.qqProtocol.selfInfo?.nick || '').trim()
                        if (!uploaderNick && typeof ctx.ntUserApi?.getSelfNick === 'function') {
                            try {
                                uploaderNick = String((await ctx.ntUserApi.getSelfNick(true)) || '').trim()
                            } catch {
                                // 获取失败时兜底默认昵称，避免 0x93db_1 因空昵称被拒
                            }
                        }
                        if (!uploaderNick) uploaderNick = 'QQ用户'
                        let uploaderUid = String(ctx.qqProtocol.selfInfo?.uid || '').trim()
                        if (!uploaderUid && typeof ctx.ntUserApi?.getUidByUin === 'function') {
                            try {
                                uploaderUid = String((await ctx.ntUserApi.getUidByUin(uin)) || '').trim()
                            } catch {
                                // 忽略 UID 兜底查询失败
                            }
                        }
                        const data = await createFlashFileSetV2(
                            pb,
                            { uin, nick: uploaderNick, uid: uploaderUid },
                            request.name,
                            request.options,
                        )
                        return { ok: true, data }
                    }
                    case 'add_files': {
                        const data = await addFlashFilesV2(requireSendPB(), request.task, request.metadata)
                        return { ok: true, data }
                    }
                    case 'apply_upload': {
                        const data = await applyFlashUploadV2(
                            requireSendPB(),
                            request.task,
                            request.file,
                            request.source,
                        )
                        return { ok: true, data }
                    }
                    case 'complete_file': {
                        await completeFlashFileV2(requireSendPB(), request.ticket)
                        return { ok: true }
                    }
                    case 'submit': {
                        await submitFlashUploadV2(requireSendPB(), request.task_id)
                        return { ok: true }
                    }
                    case 'release_upload':
                        return { ok: true }
                    case 'send': {
                        const id = fileset()
                        if (typeof request.group !== 'boolean') throw new Error('请选择好友或群聊')
                        const rawTarget = String(request.target || '').trim()
                        if (!rawTarget || !/^(?:[1-9]\d*|u_[\w-]+)$/.test(rawTarget)) {
                            throw new Error('接收方无效')
                        }
                        if (sendPB) {
                            if (request.group) {
                                const data = await sendFlashTransferNativeV2(sendPB, id, {
                                    type: 'group',
                                    target: rawTarget,
                                })
                                return { ok: true, data }
                            }
                            let peerUid = rawTarget.startsWith('u_') ? rawTarget : ''
                            if (!peerUid) {
                                if (Number(rawTarget) === uin && selfUid) {
                                    peerUid = selfUid
                                } else if (typeof ctx.ntUserApi?.getUidByUin === 'function') {
                                    const targetUinNum = Number(rawTarget)
                                    if (Number.isSafeInteger(targetUinNum) && targetUinNum > 0) {
                                        try {
                                            peerUid = String(
                                                (await ctx.ntUserApi.getUidByUin(targetUinNum)) || '',
                                            ).trim()
                                        } catch {
                                            peerUid = ''
                                        }
                                    }
                                }
                            }
                            if (peerUid && peerUid.startsWith('u_')) {
                                const data = await sendFlashTransferNativeV2(sendPB, id, {
                                    type: 'private',
                                    target: peerUid,
                                })
                                return { ok: true, data }
                            }
                            if (!ntFileApi || typeof ntFileApi.getFlashFileInfo !== 'function') {
                                throw new Error('无法解析接收方 UID，发送闪传卡片失败')
                            }
                        }
                        const fileApi = requireNtFileApi()
                        const info = await fileApi.getFlashFileInfo(id, true)
                        const shareLink = info?.shareInfo?.shareLink
                        if (!shareLink) throw new Error('未能获取闪传分享链接')
                        const targetNum = Number(rawTarget)
                        if (!Number.isSafeInteger(targetNum) || targetNum <= 0) throw new Error('接收方无效')
                        const roomId = request.group ? -targetNum : targetNum
                        const peer = await getPeerForRoom(roomId)
                        await ctx.app.sendMessage(ctx, peer, [builders.text(shareLink)])
                        return { ok: true, data: { fileset_id: id, share_link: shareLink } }
                    }
                    default:
                        return { ok: false, error: '无效的闪传操作' }
                }
            } catch (err) {
                return {
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                    code: (err as any)?.code,
                }
            }
        },
        async favoritesRequest() {
            return { ok: false, error: '当前上游协议不支持 QQ 收藏管理，请使用 oicq 模式' }
        },
        async getLoginDevices(cb: (list: any[]) => void) {
            safeCall(cb, [])
        },
        async deleteLoginDevice() {
            return null
        },
        setGroupAnonymousBan() {
            clients.messageError('当前协议不支持匿名禁言')
        },
        sendButtonCallback() {},
    }

    const adapter = adapterImpl as LlbotNtAdapterInstance
    const processMessage = createProcessMessage(adapter)

    return adapter
}

export default createLlbotNtAdapter
