import type oicqAdapter from './oicqAdapter'
import { config, saveUserConfig, userConfig } from '../providers/configManager'
import LoginForm from '@icalingua/types/LoginForm'
import StorageProvider from '@icalingua/types/StorageProvider'
import MongoStorageProvider from '@icalingua/storage-providers/MongoStorageProvider'
import RedisStorageProvider from '@icalingua/storage-providers/RedisStorageProvider'
import SQLStorageProvider from '@icalingua/storage-providers/SQLStorageProvider'
import { FavoriteRequest, FavoriteResponse } from '@icalingua/types/Favorites'
import { SelfProfileActionResult, SelfProfileResponse } from '@icalingua/types/SelfProfile'
import { broadcast, broadcastDatabaseUpgradeProgress } from '../providers/socketIoProvider'
import MilkyClient, { IncomingMessage } from '../clients/MilkyClient'
import Room, { RoomNotifyMode } from '@icalingua/types/Room'
import { inferNotifyMode, normalizeNotifyMode, notifyModeToPriority, priorityToNotifyMode } from '../utils/notifyMode'
import { cleanProfileText } from '../utils/cleanProfileText'
import axios from 'axios'
import ChatGroup from '@icalingua/types/ChatGroup'
import { executeMultiKeywordSearch, type MultiKeywordSearchRequest } from '../utils/multiKeywordSearch'
import clients from '../utils/clients'
import { removeMessagesFromStorage } from '../utils/removeMessagesHelper'
import { createSelfRecallTracker, handleSelfRecalledMessage, isRecalledBySelf } from '../utils/selfRecallHelper'
import IgnoreChatInfo from '@icalingua/types/IgnoreChatInfo'
import getSysInfo from '../utils/getSysInfo'
import {
    FakeMessage,
    FriendInfo,
    Gender,
    GfsDirStat,
    GfsFileStat,
    GroupInfo,
    GroupMessageEventData,
    GroupRole,
    MemberBaseInfo,
    MemberInfo,
    MessageElem,
    PrivateMessageEventData,
} from 'oicq-icalingua-plus-plus'
import Message from '@icalingua/types/Message'
import { MessageCalendarResponse } from '@icalingua/types/MessageCalendar'
import { normalizeCalendarTzOffsetMinutes } from '@icalingua/storage-providers/MessageCalendar'
import MessagePageOptions, { MessagePagination, MessageSearchPagination } from '@icalingua/types/MessagePage'
import createProcessMessage, { registerSilkDecodeCompleter } from '../utils/processMessage'
import { convertLegacyIcalinguaAt, decodeIcalinguaAtName, findIcalinguaAtMarkup } from '../utils/icalinguaAt'
import {
    getMediaPartIndex,
    shiftMediaOrdersAfterTextReplacement,
    splitContentByMediaOrder,
} from '../utils/messageMediaOrder'
import formatDate from '../utils/formatDate'
import { createGroupMembersFetcher } from '../utils/groupMembersFetch'
import {
    buildRoomLastMessageFromMessage,
    shouldUpdateRoomLastMessage,
    type FetchRoomHistoryResult,
} from '../utils/historySync'
import { Socket } from 'socket.io'
import SendMessageParams, { type SendMessageAck } from '@icalingua/types/SendMessageParams'
import { buildClaimAck, extractMessageIdFromResult, sendMessageDedup } from '../utils/sendMessageDedup'
import SearchableFriend from '@icalingua/types/SearchableFriend'
import { isArrayLike } from 'lodash'
import createRoom from '../utils/createRoom'
import { encodeGroupMessageId, encodePrivateMessageId, decodeMessageId } from '../utils/milkyMessageId'
import { milkySegmentsToOicq, oicqSegmentsToMilky, oicqToMilkySegment } from '../utils/milkySegmentConverter'
import { OutgoingSegment } from '@saltify/milky-types'
import { acquireUploadedFile, isValidUploadHash, releaseUploadedFile, getTempDir } from '../utils/uploadFileManager'
import { normalizeImageSummary } from '../utils/oicqProtocolPatches'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

let bot: MilkyClient
let loginForm: LoginForm
const activeMilkyRoomFetches = new Map<number, { promise: Promise<FetchRoomHistoryResult>; stopRequested: boolean }>()
const selfRecallTracker = createSelfRecallTracker()
let storage: StorageProvider
let sendOnlineDataInterval: ReturnType<typeof setInterval> | null = null
let rkeyInterval: ReturnType<typeof setInterval> | null = null
let uin: number
let bkn: number = 0
let nickname: string
let backendInfo = ''
let loadingBackendInfo = false

const sendOnlineState = (target?: Socket) =>
    clients.sendOnlineData({ online: true, nick: nickname, uin, sysInfo: getSysInfo() + backendInfo, bkn: 0 }, target)
let lastReceivedMessageInfo = {
    timestamp: 0,
    id: 0,
}
const isOwnRoomName = (roomName: string | null): boolean => roomName === nickname || roomName === String(uin)

// 群成员信息缓存
const MEMBER_CACHE_TTL = 5 * 60 * 1000 // 5分钟
const memberInfoCache = new Map<string, { info: MemberInfo; timestamp: number }>()
const debug = process.env.MILKY_DEBUG === 'true' ? console.log : () => {}

const mapMilkyMember = (m: any): MemberInfo => ({
    group_id: m.group_id,
    user_id: m.user_id,
    nickname: m.nickname,
    card: m.card,
    sex: m.sex as Gender,
    age: 0,
    area: '',
    join_time: m.join_time,
    last_sent_time: m.last_sent_time,
    level: m.level,
    role: m.role as GroupRole,
    unfriendly: false,
    title: m.title,
    title_expire_time: 0,
    card_changeable: true,
    shutup_time: m.shut_up_end_time || 0,
    rank: '',
    update_time: 0,
    subid: 0,
})

const milkyGroupMembersFetcher = createGroupMembersFetcher<MemberInfo>({
    fetchOnce: async (groupId, attempt) => {
        try {
            const data = await bot.getGroupMemberList(groupId, true)
            const members = (data?.members || []).map(mapMilkyMember)
            if (members.length > 0) return members
        } catch (e) {
            if (attempt > 1) {
                console.error('获取群成员列表失败', 'group:', groupId, e)
            }
        }
        const fallbackData = await bot.getGroupMemberList(groupId, false)
        return (fallbackData?.members || []).map(mapMilkyMember)
    },
})

// ==================== Rkey 管理 ====================
const RKEY_SERVICES = ['https://ss.xingzhige.com/music_card/rkey', 'https://secret-service.bietiaop.com/rkeys']

interface RkeyResponse {
    readonly private_rkey: string
    readonly group_rkey: string
    readonly expired_time: number
    readonly name?: string
}

type ImageAppId = '1406' | '1407'

interface CachedMilkyRkey {
    readonly value: string
    readonly expiresAt: number
}

const MILKY_RKEY_CACHE_SECONDS = 60
const RKEY_REFRESH_RETRY_SECONDS = 60

let rkeyData: RkeyResponse | null = null
let rkeyRefreshPromise: Promise<void> | null = null
let lastRkeyRefreshAttempt = 0
const milkyRkeyCache = new Map<ImageAppId, CachedMilkyRkey>()
const milkyRkeyRefreshPromises = new Map<ImageAppId, Promise<string | null>>()

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

export const encodeMilkySentMessageId = (result: unknown, roomId: number, selfUin: number): string | undefined => {
    if (!result || typeof result !== 'object' || !Number.isFinite(roomId) || roomId === 0) {
        return undefined
    }
    const obj = result as Record<string, unknown>
    const nested = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : undefined
    const rawSeq = obj.message_seq ?? nested?.message_seq
    if (rawSeq !== undefined && rawSeq !== null) {
        const seq = Number(rawSeq)
        if (!Number.isFinite(seq) || seq <= 0) return undefined
        if (roomId < 0) {
            if (!Number.isFinite(selfUin) || selfUin <= 0) return undefined
            return encodeGroupMessageId(-roomId, selfUin, seq, 0)
        }
        return encodePrivateMessageId(roomId, seq, 0, true)
    }
    return extractMessageIdFromResult(result)
}

const normalizeRkey = (value: string): string => (value.startsWith('&rkey=') ? value.slice('&rkey='.length) : value)

const parseRkeyResponse = (value: unknown): RkeyResponse | null => {
    if (!isRecord(value)) return null
    const privateRkey = value.private_rkey
    const groupRkey = value.group_rkey
    const expiredTime = value.expired_time
    const name = value.name
    if (
        typeof privateRkey !== 'string' ||
        !normalizeRkey(privateRkey) ||
        typeof groupRkey !== 'string' ||
        !normalizeRkey(groupRkey) ||
        typeof expiredTime !== 'number' ||
        !Number.isFinite(expiredTime) ||
        expiredTime <= Math.floor(Date.now() / 1000) ||
        (name !== undefined && typeof name !== 'string')
    ) {
        return null
    }
    return {
        private_rkey: privateRkey,
        group_rkey: groupRkey,
        expired_time: expiredTime,
        name: typeof name === 'string' ? name : undefined,
    }
}

const getErrorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const fetchRkey = async (): Promise<RkeyResponse | null> => {
    const errors: string[] = []
    for (const serviceUrl of RKEY_SERVICES) {
        const serviceName = new URL(serviceUrl).hostname
        try {
            const response = await axios.get<unknown>(serviceUrl, { timeout: 5000 })
            const result = parseRkeyResponse(response.data)
            if (!result) {
                errors.push(`${serviceName}: 响应缺少有效 rkey`)
                continue
            }
            console.log('Rkey 已获取:', result.name || serviceName, {
                expiredTime: result.expired_time,
                expiredAt: new Date(result.expired_time * 1000).toISOString(),
                remainingSeconds: result.expired_time - Math.floor(Date.now() / 1000),
            })
            return result
        } catch (error) {
            errors.push(`${serviceName}: ${getErrorMessage(error)}`)
        }
    }
    console.error('获取 Rkey 失败:', errors.join('; '))
    return null
}

const refreshRkeyIfNeeded = async () => {
    const now = Math.floor(Date.now() / 1000)
    const remainingSeconds = rkeyData ? rkeyData.expired_time - now : null
    const needsRefresh = remainingSeconds === null || remainingSeconds < 600
    const retryAfterSeconds = Math.max(0, lastRkeyRefreshAttempt + RKEY_REFRESH_RETRY_SECONDS - now)
    const shouldRefresh = needsRefresh && (retryAfterSeconds === 0 || rkeyRefreshPromise !== null)
    console.log('Rkey 检查:', {
        remainingSeconds,
        shouldRefresh,
        retryAfterSeconds,
    })
    if (!shouldRefresh) return
    if (!rkeyRefreshPromise) {
        lastRkeyRefreshAttempt = now
        rkeyRefreshPromise = fetchRkey()
            .then((nextRkey) => {
                if (nextRkey) rkeyData = nextRkey
            })
            .finally(() => {
                rkeyRefreshPromise = null
            })
    }
    await rkeyRefreshPromise
}

const getImageAppId = (value: string | null): ImageAppId | null => (value === '1406' || value === '1407' ? value : null)

const applyRkey = (url: URL, rkey: string): string => {
    url.searchParams.set('rkey', normalizeRkey(rkey))
    return url.toString()
}

const getCachedRkey = (appid: ImageAppId): string | null => {
    const now = Math.floor(Date.now() / 1000)
    const milkyRkey = milkyRkeyCache.get(appid)
    if (milkyRkey && milkyRkey.expiresAt > now) return milkyRkey.value
    if (milkyRkey) milkyRkeyCache.delete(appid)
    if (!rkeyData) return null
    return appid === '1406' ? rkeyData.private_rkey : rkeyData.group_rkey
}

const fetchRkeyFromMilky = async (appid: ImageAppId, resourceId: string): Promise<string | null> => {
    const cachedRkey = getCachedRkey(appid)
    if (milkyRkeyCache.has(appid) && cachedRkey) return cachedRkey

    let refreshPromise = milkyRkeyRefreshPromises.get(appid)
    if (!refreshPromise) {
        refreshPromise = bot
            .getResourceTempUrl(resourceId)
            .then((result) => {
                const freshUrl = new URL(result.url)
                const rkey = freshUrl.searchParams.get('rkey')
                if (!rkey) throw new Error('Milky 返回的临时 URL 缺少 rkey')
                milkyRkeyCache.set(appid, {
                    value: rkey,
                    expiresAt: Math.floor(Date.now() / 1000) + MILKY_RKEY_CACHE_SECONDS,
                })
                console.log('已通过 Milky 刷新图片 Rkey:', {
                    appid,
                    cacheSeconds: MILKY_RKEY_CACHE_SECONDS,
                })
                return rkey
            })
            .catch((error) => {
                console.error('通过 Milky 刷新图片 Rkey 失败:', {
                    appid,
                    error: getErrorMessage(error),
                })
                return null
            })
            .finally(() => {
                milkyRkeyRefreshPromises.delete(appid)
            })
        milkyRkeyRefreshPromises.set(appid, refreshPromise)
    }
    return refreshPromise
}

const replaceRkey = async (url: string): Promise<string> => {
    if (!url) return url

    try {
        const u = new URL(url)
        if (
            (u.hostname !== 'multimedia.nt.qq.com.cn' && u.hostname !== 'gchat.qpic.cn') ||
            u.pathname !== '/download'
        ) {
            return url
        }
        const appid = getImageAppId(u.searchParams.get('appid'))
        if (!appid) return url
        const resourceId = u.searchParams.get('fileid')
        const milkyRkey = resourceId ? await fetchRkeyFromMilky(appid, resourceId) : null
        const rkey = milkyRkey || getCachedRkey(appid)
        return rkey ? applyRkey(u, rkey) : url
    } catch {
        return url
    }
}

const processMessageRkey = async (message: Message): Promise<void> => {
    if (message.file?.url) {
        message.file.url = await replaceRkey(message.file.url)
    }
    if (Array.isArray(message.files)) {
        for (const file of message.files) {
            if (file.url) {
                file.url = await replaceRkey(file.url)
            }
        }
    }
    if (message.replyMessage?.file?.url) {
        message.replyMessage.file.url = await replaceRkey(message.replyMessage.file.url)
    }
}

// 历史页一次可能包含多张图片；限制并发刷新，避免批量补凭据时向 Milky/QQ 突发请求。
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

const normalizeMilkyOicqSegments = (
    oicqMessage: MessageElem[],
    roomId: number,
    isGroup: boolean,
    peerId: number,
): MessageElem[] => {
    for (let i = 0; i < oicqMessage.length; i++) {
        const seg = oicqMessage[i]
        if (seg.type === 'reply') {
            const replySeq = Number(seg.data.id)
            const replyMeta = (seg.data as any)._milkyReply
            const replySenderId = Number(replyMeta?.senderId) || 0
            // 保留被回复消息的秒级时间戳以便存储层走时间窗索引，避免触发无时间提示的全表回退扫描
            const replyTime = Number(replyMeta?.time) > 0 ? Math.trunc(Number(replyMeta.time)) : 0
            if (isGroup) {
                seg.data.id = encodeGroupMessageId(peerId, replySenderId, replySeq, replyTime)
            } else {
                const isReplySelf = replySenderId > 0 && replySenderId === uin
                seg.data.id = encodePrivateMessageId(peerId, replySeq, replyTime, isReplySelf)
            }
        } else if (seg.type === 'file' && !isGroup && seg.data.fid && !seg.data.fid.startsWith(`${roomId}|`)) {
            // 私聊文件：在 fid 前面加上 user_id，格式变为 user_id|file_id(|file_hash)
            seg.data.fid = `${roomId}|${seg.data.fid}`
        }
    }
    return oicqMessage
}

const reportLatestMessageRead = async (roomId: number, messages?: Message[]) => {
    const list = messages ?? (await storage.fetchMessages(roomId, {}, 10)) ?? []
    // 系统提示等本地合成消息没有协议 seq，从后往前找最后一条可解码的协议消息上报已读
    for (let i = list.length - 1; i >= 0; i--) {
        const id = list[i]?._id
        if (typeof id === 'string' && decodeMessageId(id)) {
            adapter.reportRead(id)
            return
        }
    }
}

const initStorage = async () => {
    try {
        const storageType = loginForm?.storageType || 'sqlite'
        switch (storageType) {
            case 'mdb':
                storage = new MongoStorageProvider(loginForm.mdbConnStr, loginForm.username)
                break
            case 'redis':
                storage = new RedisStorageProvider(loginForm.rdsHost, `${loginForm.username}`)
                break
            case 'sqlite':
                storage = new SQLStorageProvider(`${loginForm.username}`, 'sqlite3', {
                    dataPath: 'data',
                })
                break
            case 'mysql':
                storage = new SQLStorageProvider(`${loginForm.username}`, 'mysql', {
                    host: loginForm.sqlHost,
                    user: loginForm.sqlUsername,
                    password: loginForm.sqlPassword,
                    database: loginForm.sqlDatabase,
                })
                break
            case 'pg':
                storage = new SQLStorageProvider(`${loginForm.username}`, 'pg', {
                    host: loginForm.sqlHost,
                    user: loginForm.sqlUsername,
                    password: loginForm.sqlPassword,
                    database: loginForm.sqlDatabase,
                })
                break
            default:
                console.warn(`未知存储类型 ${String(storageType)}，回退至 sqlite`)
                storage = new SQLStorageProvider(`${loginForm.username}`, 'sqlite3', {
                    dataPath: 'data',
                })
                break
        }
        storage.onUpgradeProgress = (progress) => broadcastDatabaseUpgradeProgress(progress)
        await storage.connect()
        registerSilkDecodeCompleter({
            replaceMessage: (roomId, messageId, message) => storage.replaceMessage(roomId, messageId, message),
            renewMessage: (roomId, messageId, message) => clients.renewMessage(roomId, messageId, message),
            getMessage: (roomId, messageId) => storage.getMessage(roomId, messageId),
        })
        const rooms = await storage.getAllRooms()
        await Promise.all(
            rooms
                .filter(
                    (room) =>
                        room.roomId > 0 &&
                        room.roomId !== uin &&
                        (!room.roomName || (isOwnRoomName(room.roomName) && Number(room.lastMessage?.userId) === uin)),
                )
                .map(async (room) => {
                    await storage.updateRoom(room.roomId, { roomName: await getPrivateRoomName(room.roomId) })
                }),
        )
        rooms.forEach(async (room) => {
            if (room.roomId > -1) return
            try {
                const group = await bot.getGroupInfo(-room.roomId)
                if (group && group.group.group_name !== room.roomName) {
                    await storage.updateRoom(room.roomId, { roomName: group.group.group_name })
                }
            } catch (error) {
                console.error(error)
            }
        })
    } catch (err) {
        console.log(err)
        console.log('无法连接数据库')
        broadcast('fatal', '无法连接数据库')
        process.exit(2)
    }
}

async function getPrivateRoomName(roomId: number): Promise<string> {
    const info = await adapter.getFriendInfo(roomId)
    return info.remark || info.nickname || String(roomId)
}

const attachEventHandler = () => {
    bot.on('message', async (data) => {
        if (data.time !== lastReceivedMessageInfo.timestamp) {
            lastReceivedMessageInfo.timestamp = data.time
            lastReceivedMessageInfo.id = 0
        }
        const now = new Date(data.time * 1000)
        const isGroup = data.message_scene === 'group'
        const groupId = isGroup ? Number(data.peer_id) : undefined
        const senderId = Number(data.sender_id)
        const isSelfMsg = uin === senderId
        let roomId = groupId ? -groupId : Number(data.peer_id)
        if (await storage.isChatIgnored(roomId)) return

        // 构造消息 ID（time 固定为 0，确保撤回事件能匹配）
        const messageId = isGroup
            ? encodeGroupMessageId(groupId, senderId, Number(data.message_seq), 0)
            : encodePrivateMessageId(Number(data.peer_id), Number(data.message_seq), 0, isSelfMsg)

        let senderName: string
        if (isGroup && isSelfMsg) {
            senderName = 'You'
        } else if (isGroup && data.group_member) {
            senderName = data.group_member.card || data.group_member.nickname || String(senderId)
        } else if (data.friend) {
            senderName = data.friend.remark || data.friend.nickname || String(senderId)
        } else {
            senderName = String(senderId)
        }

        let roomName: string | undefined
        if (isGroup) {
            roomName = data.group?.group_name || String(data.peer_id)
        } else if (!isSelfMsg) {
            roomName = data.friend?.remark || data.friend?.nickname || String(roomId)
        }

        const message: Message = {
            senderId: senderId,
            username: senderName,
            content: '',
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            _id: messageId,
            role: isGroup && data.group_member ? data.group_member.role : undefined,
            title: isGroup && data.group_member ? data.group_member.title : undefined,
            files: [],
        }

        let room = await storage.getRoom(roomId)
        if (!room) {
            room = createRoom(roomId, roomName || (isGroup ? String(data.peer_id) : await getPrivateRoomName(roomId)))
            await storage.addRoom(room)
        } else if (!room.roomName) {
            room.roomName = roomName || (isGroup ? String(data.peer_id) : await getPrivateRoomName(roomId))
        } else if (isSelfMsg && !isGroup && roomId !== uin && isOwnRoomName(room.roomName)) {
            room.roomName = await getPrivateRoomName(roomId)
        } else {
            if (roomName && !room.roomName.startsWith(roomName)) {
                room.roomName = roomName
            }
        }

        // 转换消息段并处理
        debug('segments', data.segments)
        const oicqMessage = normalizeMilkyOicqSegments(
            milkySegmentsToOicq(data.segments),
            roomId,
            isGroup,
            isGroup ? groupId : Number(data.peer_id),
        )
        debug('oicqMessage', oicqMessage)

        const lastMessage = {
            content: '',
            timestamp: formatDate('hh:mm', now),
            username: senderName,
            userId: senderId,
        }

        await processMessage(oicqMessage, message, lastMessage, roomId)
        await processMessageRkey(message)

        const at = message.at
        if (at) {
            room.at = at
            room.atMessageId = String(message._id)
        }

        if (!room.priority) {
            room.priority = groupId ? 2 : 4
        }

        let image
        if (message.file && message.file.type.startsWith('image/')) image = message.file.url
        broadcast('notify', {
            priority: room.priority,
            notifyMode: inferNotifyMode(room),
            roomId,
            at,
            isSelfMsg,
            image,
            data: {
                title: room.roomName,
                body: (groupId ? senderName + ': ' : '') + lastMessage.content,
                hasReply: true,
                replyPlaceholder: 'Reply to ' + room.roomName,
            },
        })

        if (isSelfMsg) {
            room.unreadCount = 0
            room.at = false
        } else room.unreadCount++
        if (!room.at) room.atMessageId = null

        room.utime = data.time * 1000 + lastReceivedMessageInfo.id
        room.lastMessage = lastMessage
        message.time = data.time * 1000 + lastReceivedMessageInfo.id
        lastReceivedMessageInfo.id++
        if (await storage.isChatIgnored(senderId)) message.hide = true
        clients.addMessage(room.roomId, message)
        await storage.updateRoom(roomId, room)
        clients.updateRoom(room)
        storage.addMessage(roomId, message)
    })

    bot.on('messageRecall', async (data) => {
        const isGroup = data.message_scene === 'group'
        const roomId = isGroup ? -Number(data.peer_id) : Number(data.peer_id)
        const isSelf = Number(data.sender_id) === uin
        const messageId = isGroup
            ? encodeGroupMessageId(Number(data.peer_id), Number(data.sender_id), Number(data.message_seq), 0)
            : encodePrivateMessageId(Number(data.peer_id), Number(data.message_seq), 0, isSelf)
        if (isRecalledBySelf({ selfUin: uin, operatorId: data.operator_id })) {
            await handleSelfRecalledMessage(storage, roomId, messageId, selfRecallTracker, {
                selfUin: uin,
                fallbackSenderId: data.sender_id,
            })
            return
        }
        clients.deleteMessage(messageId)
        storage.updateMessage(roomId, messageId, { deleted: true, reveal: false })
    })

    bot.on('friendNudge', async (data) => {
        debug('friendNudge', data)
        const action = typeof data?.display_action === 'string' ? data.display_action.trim() : ''
        if (!action) return
        const suffix = typeof data?.display_suffix === 'string' ? data.display_suffix : ''
        const roomId = data.user_id
        if (await storage.isChatIgnored(roomId)) return
        const room = await storage.getRoom(roomId)
        if (room) {
            room.utime = Date.now()
            let msg = ''
            if (data.is_self_send) msg += '你'
            else msg += room.roomName
            msg += action
            if (data.is_self_receive === data.is_self_send) msg += '自己'
            else if (data.is_self_receive) msg += '你'
            else if (data.is_self_send) msg += room.roomName
            msg += suffix
            room.lastMessage = {
                content: msg,
                username: null,
                timestamp: formatDate('hh:mm'),
                userId: data.is_self_send ? uin : data.user_id,
            }
            const message: Message = {
                username: '',
                content: msg,
                senderId: data.is_self_send ? uin : data.user_id,
                timestamp: formatDate('hh:mm:ss'),
                date: formatDate('yyyy/MM/dd'),
                _id: Date.now(),
                system: true,
                time: Date.now(),
                files: [],
            }
            clients.addMessage(roomId, message)
            clients.updateRoom(room)
            storage.updateRoom(room.roomId, room)
            storage.addMessage(roomId, message)
        }
    })

    bot.on('groupNudge', async (data) => {
        const action = typeof data?.display_action === 'string' ? data.display_action.trim() : ''
        if (!action) return
        const suffix = typeof data?.display_suffix === 'string' ? data.display_suffix : ''
        const roomId = -Number(data.group_id)
        if (await storage.isChatIgnored(roomId)) return
        const room = await storage.getRoom(roomId)
        if (room) {
            room.utime = Date.now()
            const senderId = Number(data.sender_id)
            const receiverId = Number(data.receiver_id)
            let senderName = String(senderId)
            let receiverName = String(receiverId)
            try {
                const senderInfo = await bot.getGroupMemberInfo(Number(data.group_id), senderId)
                senderName = senderInfo.member.card || senderInfo.member.nickname
            } catch {}
            try {
                const receiverInfo = await bot.getGroupMemberInfo(Number(data.group_id), receiverId)
                receiverName = receiverInfo.member.card || receiverInfo.member.nickname
            } catch {}

            let msg = ''
            if (senderId === uin) msg += '你'
            else msg += senderName
            msg += action
            if (receiverId === senderId) msg += '自己'
            else if (receiverId === uin) msg += '你'
            else msg += receiverName
            msg += suffix

            room.lastMessage = {
                content: msg,
                username: null,
                timestamp: formatDate('hh:mm'),
                userId: senderId,
            }
            const message: Message = {
                username: '',
                content: msg,
                senderId: senderId,
                timestamp: formatDate('hh:mm:ss'),
                date: formatDate('yyyy/MM/dd'),
                _id: Date.now(),
                system: true,
                time: Date.now(),
                files: [],
            }
            clients.addMessage(roomId, message)
            clients.updateRoom(room)
            storage.updateRoom(room.roomId, room)
            storage.addMessage(roomId, message)
        }
    })

    bot.on('groupMemberIncrease', async (data) => {
        const now = new Date()
        const groupId = Number(data.group_id)
        const senderId = Number(data.user_id)
        const roomId = -groupId
        if (await storage.isChatIgnored(roomId)) return
        let userDisplay = String(senderId)
        try {
            const userInfo = await bot.getGroupMemberInfo(groupId, senderId)
            userDisplay = userInfo.member.nickname
        } catch {}
        const message: Message = {
            _id: `${now.getTime()}-${groupId}-${senderId}`,
            content: `${userDisplay} 加入了本群`,
            username: userDisplay,
            senderId,
            time: now.getTime(),
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (!room) {
            const group = await bot.getGroupInfo(groupId)
            let roomName = String(groupId)
            if (group && group.group.group_name) {
                roomName = group.group.group_name
            }
            room = createRoom(roomId, roomName)
            await storage.addRoom(room)
        }
        room.utime = now.getTime()
        room.lastMessage = {
            content: message.content,
            username: '',
            timestamp: formatDate('hh:mm', now),
            userId: senderId,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    })

    bot.on('groupMemberDecrease', async (data) => {
        const now = new Date()
        const groupId = Number(data.group_id)
        const senderId = Number(data.user_id)
        const operatorId = data.operator_id ? Number(data.operator_id) : null
        const roomId = -groupId
        if (await storage.isChatIgnored(roomId)) return
        let userDisplay = String(senderId)
        let operatorDisplay = operatorId ? String(operatorId) : null
        try {
            const userInfo = await bot.getUserProfile(senderId)
            userDisplay = `${userInfo.nickname}(${senderId})`
        } catch {}
        if (operatorId) {
            try {
                const opInfo = await bot.getGroupMemberInfo(groupId, operatorId)
                operatorDisplay = opInfo.member.card || opInfo.member.nickname
            } catch {}
        }
        let content: string
        if (operatorId && operatorId !== senderId) {
            content = `${userDisplay} 被 ${operatorDisplay} 移出了本群`
        } else {
            content = `${userDisplay} 退出了本群`
        }
        const message: Message = {
            _id: `${now.getTime()}-${groupId}-${senderId}`,
            content,
            username: userDisplay,
            senderId,
            time: now.getTime(),
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (room) {
            room.utime = now.getTime()
            room.lastMessage = {
                content: message.content,
                username: '',
                timestamp: formatDate('hh:mm', now),
                userId: senderId,
            }
            clients.addMessage(roomId, message)
            clients.updateRoom(room)
            storage.updateRoom(roomId, room)
            storage.addMessage(roomId, message)
        }
    })

    bot.on('groupMute', async (data) => {
        const now = new Date()
        const groupId = Number(data.group_id)
        const roomId = -groupId
        if (await storage.isChatIgnored(roomId)) return
        const room = await storage.getRoom(roomId)
        if (!room) return
        const operatorId = Number(data.operator_id)
        const userId = Number(data.user_id)
        const duration = data.duration
        let operatorName = String(operatorId)
        let userName = String(userId)
        try {
            const opInfo = await bot.getGroupMemberInfo(groupId, operatorId)
            operatorName = opInfo.member.card || opInfo.member.nickname
        } catch {}
        try {
            const userInfo = await bot.getGroupMemberInfo(groupId, userId)
            userName = userInfo.member.card || userInfo.member.nickname
        } catch {}
        let content: string
        if (duration === 0) {
            content = `${operatorName} 解除了 ${userName} 的禁言`
        } else {
            const minutes = Math.floor(duration / 60)
            const hours = Math.floor(minutes / 60)
            const days = Math.floor(hours / 24)
            let durationStr = ''
            if (days > 0) durationStr += `${days}天`
            if (hours % 24 > 0) durationStr += `${hours % 24}小时`
            if (minutes % 60 > 0) durationStr += `${minutes % 60}分钟`
            if (!durationStr) durationStr = `${duration}秒`
            content = `${operatorName} 禁言了 ${userName} ${durationStr}`
        }
        const message: Message = {
            _id: `mute-${now.getTime()}-${groupId}-${userId}`,
            content,
            username: '',
            senderId: operatorId,
            time: now.getTime(),
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        room.utime = now.getTime()
        room.lastMessage = {
            content,
            username: '',
            timestamp: formatDate('hh:mm', now),
            userId: operatorId,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    })

    bot.on('groupWholeMute', async (data) => {
        const now = new Date()
        const groupId = Number(data.group_id)
        const roomId = -groupId
        if (await storage.isChatIgnored(roomId)) return
        const room = await storage.getRoom(roomId)
        if (!room) return
        const operatorId = Number(data.operator_id)
        let operatorName = String(operatorId)
        try {
            const opInfo = await bot.getGroupMemberInfo(groupId, operatorId)
            operatorName = opInfo.member.card || opInfo.member.nickname
        } catch {}
        const content = data.is_mute ? `${operatorName} 开启了全员禁言` : `${operatorName} 关闭了全员禁言`
        const message: Message = {
            _id: `wholemute-${now.getTime()}-${groupId}`,
            content,
            username: '',
            senderId: operatorId,
            time: now.getTime(),
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        room.utime = now.getTime()
        room.lastMessage = {
            content,
            username: '',
            timestamp: formatDate('hh:mm', now),
            userId: operatorId,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    })

    bot.on('groupAdminChange', async (data) => {
        const now = new Date()
        const groupId = Number(data.group_id)
        const roomId = -groupId
        if (await storage.isChatIgnored(roomId)) return
        const room = await storage.getRoom(roomId)
        if (!room) return
        const userId = Number(data.user_id)
        let userName = String(userId)
        try {
            const userInfo = await bot.getGroupMemberInfo(groupId, userId)
            userName = userInfo.member.card || userInfo.member.nickname
        } catch {}
        const content = data.is_set ? `${userName} 成为了管理员` : `${userName} 被取消了管理员`
        const message: Message = {
            _id: `admin-${now.getTime()}-${groupId}-${userId}`,
            content,
            username: '',
            senderId: userId,
            time: now.getTime(),
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        room.utime = now.getTime()
        room.lastMessage = {
            content,
            username: '',
            timestamp: formatDate('hh:mm', now),
            userId,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    })

    bot.on('groupFileUpload', async (data) => {
        const now = new Date()
        const groupId = Number(data.group_id)
        const roomId = -groupId
        if (await storage.isChatIgnored(roomId)) return
        const room = await storage.getRoom(roomId)
        if (!room) return
        const userId = Number(data.user_id)
        let userName = String(userId)
        try {
            const userInfo = await bot.getGroupMemberInfo(groupId, userId)
            userName = userInfo.member.card || userInfo.member.nickname
        } catch {}
        const content = `${userName} 上传了文件 ${data.file_name}`
        const message: Message = {
            _id: `file-${now.getTime()}-${groupId}-${data.file_id}`,
            content,
            username: userName,
            senderId: userId,
            time: now.getTime(),
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        room.utime = now.getTime()
        room.lastMessage = {
            content,
            username: userName,
            timestamp: formatDate('hh:mm', now),
            userId,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    })

    bot.on('friendRequest', async (data) => {
        debug('friendRequest', data)
        const flag = `milky_friend:${data.initiator_uid}:false`
        clients.sendAddRequest({
            sub_type: 'add',
            user_id: data.initiator_id,
            nickname: String(data.initiator_id),
            comment: data.comment,
            source: data.via,
            flag,
            age: 0,
            sex: 'unknown',
        })
    })

    bot.on('groupJoinRequest', async (data) => {
        debug('groupJoinRequest', data)
        const flag = `milky_group_join:${data.notification_seq}:${data.group_id}:${data.is_filtered}`
        let groupName = String(data.group_id)
        try {
            const group = await bot.getGroupInfo(data.group_id)
            groupName = group.group.group_name
        } catch {}
        clients.sendAddRequest({
            sub_type: 'add',
            group_id: data.group_id,
            group_name: groupName,
            user_id: data.initiator_id,
            nickname: String(data.initiator_id),
            comment: data.comment,
            flag,
            role: 'member',
        })
    })

    bot.on('groupInvitedJoinRequest', async (data) => {
        debug('groupInvitedJoinRequest', data)
        const flag = `milky_group_invited:${data.notification_seq}:${data.group_id}:false`
        let groupName = String(data.group_id)
        try {
            const group = await bot.getGroupInfo(data.group_id)
            groupName = group.group.group_name
        } catch {}
        clients.sendAddRequest({
            sub_type: 'add',
            group_id: data.group_id,
            group_name: groupName,
            user_id: data.target_user_id,
            nickname: String(data.target_user_id),
            comment: `由 ${data.initiator_id} 邀请`,
            flag,
            role: 'member',
        })
    })

    bot.on('groupInvitation', async (data) => {
        debug('groupInvitation', data)
        const flag = `milky_group_invitation:${data.invitation_seq}:${data.group_id}`
        let groupName = String(data.group_id)
        try {
            const group = await bot.getGroupInfo(data.group_id)
            groupName = group.group.group_name
        } catch {}
        clients.sendAddRequest({
            sub_type: 'invite',
            group_id: data.group_id,
            group_name: groupName,
            user_id: data.initiator_id,
            nickname: String(data.initiator_id),
            flag,
            role: 'member',
        })
    })

    bot.on('groupNameChange', async (data) => {
        debug('groupNameChange', data)
        const groupId = Number(data.group_id)
        const roomId = -groupId
        const room = await storage.getRoom(roomId)
        if (!room) return
        const operatorId = Number(data.operator_id)
        let operatorName = String(operatorId)
        try {
            const opInfo = await bot.getGroupMemberInfo(groupId, operatorId)
            operatorName = opInfo.member.card || opInfo.member.nickname
        } catch {}
        room.roomName = data.new_group_name
        const now = new Date()
        const content = `${operatorName} 修改了群名为「${data.new_group_name}」`
        const message: Message = {
            _id: `groupname-${now.getTime()}-${groupId}`,
            content,
            username: '',
            senderId: operatorId,
            time: now.getTime(),
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        room.utime = now.getTime()
        room.lastMessage = {
            content,
            username: '',
            timestamp: formatDate('hh:mm', now),
            userId: operatorId,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    })

    bot.on('groupEssenceMessageChange', async (data) => {
        debug('groupEssenceMessageChange', data)
        const groupId = Number(data.group_id)
        const roomId = -groupId
        if (await storage.isChatIgnored(roomId)) return
        const room = await storage.getRoom(roomId)
        if (!room) return
        const operatorId = Number(data.operator_id)
        let operatorName = String(operatorId)
        try {
            const opInfo = await bot.getGroupMemberInfo(groupId, operatorId)
            operatorName = opInfo.member.card || opInfo.member.nickname
        } catch {}
        const now = new Date()
        const content = data.is_set ? `${operatorName} 设置了一条精华消息` : `${operatorName} 移除了一条精华消息`
        const message: Message = {
            _id: `essence-${now.getTime()}-${groupId}-${data.message_seq}`,
            content,
            username: '',
            senderId: operatorId,
            time: now.getTime(),
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        room.utime = now.getTime()
        room.lastMessage = {
            content,
            username: '',
            timestamp: formatDate('hh:mm', now),
            userId: operatorId,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    })

    bot.on('friendFileUpload', async (data) => {
        const now = new Date()
        const roomId = Number(data.user_id)
        if (await storage.isChatIgnored(roomId)) return
        const room = await storage.getRoom(roomId)
        if (!room) return
        const content = `收到文件 ${data.file_name}`
        const message: Message = {
            _id: `file-${now.getTime()}-${roomId}-${data.file_id}`,
            content,
            username: room.roomName,
            senderId: data.is_self ? uin : roomId,
            time: now.getTime(),
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        room.utime = now.getTime()
        room.lastMessage = {
            content,
            username: room.roomName,
            timestamp: formatDate('hh:mm', now),
            userId: data.is_self ? uin : roomId,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    })

    bot.on('botOffline', async (data) => {
        console.log('Milky 断线:', data.reason)
        clients.setOffline(data.reason)
        // 尝试重连
        const reconnect = async () => {
            try {
                console.log('尝试重新连接 Milky...')
                await bot.connect()
                console.log('Milky 重连成功')
                clients.setOnline()
                void adapter.sendOnlineData().catch(console.error)
            } catch (e) {
                console.error('Milky 重连失败:', e.message)
                // 10秒后重试
                setTimeout(reconnect, 10000)
            }
        }
        setTimeout(reconnect, 5000)
    })
}

const adapter: typeof oicqAdapter = {
    isMessageSearchIndexReady: () => storage?.isMessageSearchIndexReady?.() === true,
    validateMessageSearchIndex: () => storage?.validateMessageSearchIndex?.() || Promise.resolve(),
    migrateLegacyAtMessages: () => storage?.migrateLegacyAtMessages?.() || Promise.resolve(),
    loggedIn: false,
    async createBot(form: LoginForm) {
        loginForm = form
        const milkyConfig = config.milky
        const milkyUrl = typeof milkyConfig === 'string' ? milkyConfig : milkyConfig.url
        const milkyAccessToken = typeof milkyConfig === 'string' ? undefined : milkyConfig.accessToken
        bot = new MilkyClient(milkyUrl, milkyAccessToken)
        try {
            await bot.connect()
            uin = bot.uin
            nickname = bot.nickname
        } catch (e) {
            console.error('连接 Milky 服务端失败:', e)
            adapter.loggedIn = false
            const msg = e instanceof Error ? e.message : String(e)
            broadcast('login-error', '连接 Milky 服务端失败: ' + msg)
            return
        }
        console.log(`Milky 已连接，登录账号: ${uin} (${nickname})`)
        userConfig.account = loginForm
        userConfig.account.autologin = true
        userConfig.account.username = String(uin)
        saveUserConfig()
        try {
            await initStorage()
        } catch (e) {
            console.error('Milky 初始化存储失败:', e)
            adapter.loggedIn = false
            const msg = e instanceof Error ? e.message : String(e)
            broadcast('login-error', '初始化存储失败: ' + msg)
            return
        }
        attachEventHandler()
        adapter.loggedIn = true
        if (sendOnlineDataInterval) clearInterval(sendOnlineDataInterval)
        sendOnlineDataInterval = setInterval(() => void adapter.sendOnlineData().catch(console.error), 1000 * 60)
        await adapter.sendOnlineData()
        // 初始化 rkey 并定时刷新
        await refreshRkeyIfNeeded()
        if (rkeyInterval) clearInterval(rkeyInterval)
        rkeyInterval = setInterval(refreshRkeyIfNeeded, 1000 * 60 * 10)
        broadcast('login', { uin, nick: nickname, sysInfo: getSysInfo() })
    },
    async getGroups(resolve) {
        const groups = await bot.getGroupList()
        const groupsAll: Array<GroupInfo & { sc: string }> = groups.groups.map((it) => ({
            group_id: it.group_id,
            group_name: it.group_name,
            group_remark: '',
            shutup_time_me: 0,
            grade: 0,
            create_time: 0,
            active_member_count: 0,
            last_join_time: 0,
            last_sent_time: 0,
            max_admin_count: 0,
            owner_id: 0,
            max_member_count: it.max_member_count,
            member_count: it.member_count,
            shutup_time_whole: 0,
            update_time: 0,
            sc: (it.group_name + it.group_id).toUpperCase(),
        }))
        resolve(groupsAll)
    },
    async sendMessage(
        {
            content,
            roomId,
            file,
            replyMessage,
            room,
            media,
            at,
            sticker,
            messageType,
            imageSummary,
            clientMsgId,
        }: SendMessageParams,
        ack?: (res: SendMessageAck) => void,
    ) {
        const claim = sendMessageDedup.claim(clientMsgId, roomId ?? room?.roomId)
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
        const markFailed = (errMsg: string, failedFileHash?: string) => {
            if (settled) return
            settled = true
            sendMessageDedup.markFailed(claim.clientMsgId, claim.token, errMsg)
            if (roomId && (failedFileHash || claim.clientMsgId)) {
                clients.sendMessageFailed({
                    roomId,
                    ...(failedFileHash ? { fileHash: failedFileHash } : {}),
                    ...(claim.clientMsgId ? { clientMsgId: claim.clientMsgId } : {}),
                    error: errMsg,
                })
            }
        }

        try {
            if (!messageType) {
                messageType = 'text'
            }
            if (!room) room = await storage.getRoom(roomId)
            if (!roomId) roomId = room?.roomId
            if (!roomId) {
                const errMsg = '发送失败：缺少有效的会话 ID'
                clients.notifyError({ title: 'Failed to send', message: errMsg })
                markFailed(errMsg)
                clients.closeLoading()
                return
            }

            const hasMediaPayload = Boolean(media && media.length)
            const isChunkedHash = Boolean(file && isValidUploadHash(file.path) && !hasMediaPayload)

            // 语音消息处理（不含按 SHA-256 分片上传的普通音频文件）
            if (file && file.type && file.type.startsWith('audio') && !isChunkedHash) {
                let tempFilePath: string | null = null
                let audioHash: string | undefined
                try {
                    let audioUri: string

                    if (media && media.length && media[0].b64) {
                        // 从 base64 数据创建临时文件
                        const base64Data = media[0].b64.replace(/^data:.+;base64,/, '')
                        const buffer = Buffer.from(base64Data, 'base64')
                        try {
                            audioHash = crypto.createHash('sha256').update(buffer).digest('hex')
                        } catch {
                            // ignore hash errors
                        }

                        // 生成临时文件名
                        const hash = crypto.createHash('md5').update(buffer).digest('hex')
                        const ext = file.type === 'audio/silk' ? 'slk' : 'audio'
                        tempFilePath = path.join(getTempDir(), `voice-${hash}.${ext}`)

                        // 写入临时文件
                        fs.writeFileSync(tempFilePath, buffer)
                        audioUri = `file://${tempFilePath}`
                    } else if (file.path) {
                        // 直接使用文件路径
                        audioUri = file.path.startsWith('http') ? file.path : `file://${file.path}`
                    } else {
                        throw new Error('语音消息缺少数据')
                    }

                    // 构造语音消息段
                    const chain: OutgoingSegment[] = []
                    chain.push({
                        type: 'record',
                        data: { uri: audioUri },
                    })

                    // 发送消息
                    const res =
                        roomId > 0
                            ? await bot.sendPrivateMessage(roomId, chain)
                            : await bot.sendGroupMessage(-roomId, chain)
                    markSent(encodeMilkySentMessageId(res, roomId, uin))

                    return
                } catch (e) {
                    const errMsg = e instanceof Error ? e.message : String(e)
                    clients.notifyError({
                        title: '语音发送失败',
                        message: errMsg,
                    })
                    markFailed(errMsg, audioHash)
                    return
                } finally {
                    if (tempFilePath && fs.existsSync(tempFilePath)) {
                        try {
                            fs.unlinkSync(tempFilePath)
                        } catch (e) {
                            console.error('清理临时语音文件失败:', e)
                        }
                    }
                    clients.closeLoading()
                }
            }

            // 文件或原生视频上传
            if (file && ((file.type && !file.type.includes('image')) || !file.type || isChunkedHash)) {
                const acquired = acquireUploadedFile(file.path)
                if (!acquired) {
                    const errMsg = '文件上传失败：找不到已上传的文件'
                    clients.messageError(errMsg)
                    markFailed(errMsg, file.path)
                    clients.closeLoading()
                    return
                }
                const fileUri = acquired.fileUri
                const fileName = file.name || acquired.fileName
                const isVideo = Boolean(file.asVideo && file.type?.toLowerCase().startsWith('video/'))
                const sendPromise = isVideo
                    ? roomId > 0
                        ? bot.sendPrivateMessage(roomId, [{ type: 'video', data: { uri: fileUri } }])
                        : bot.sendGroupMessage(-roomId, [{ type: 'video', data: { uri: fileUri } }])
                    : roomId > 0
                      ? bot.uploadPrivateFile(roomId, fileUri, fileName)
                      : bot.uploadGroupFile(-roomId, fileUri, fileName)

                sendPromise
                    .then((res) => {
                        markSent(encodeMilkySentMessageId(res, roomId, uin))
                    })
                    .catch((e) => {
                        const errMsg = (isVideo ? '视频发送失败 ' : '文件上传失败 ') + e.message
                        clients.messageError(errMsg)
                        markFailed(errMsg, file.path)
                        console.error(e)
                    })
                    .finally(() => {
                        clients.closeLoading()
                        releaseUploadedFile(file.path)
                    })
                return
            }

            const chain: OutgoingSegment[] = []
            const consumedMedia = new Set<number>()
            let firstMediaHash: string | undefined
            const rememberMediaHash = (rawB64: string) => {
                if (firstMediaHash) return
                try {
                    firstMediaHash = crypto.createHash('sha256').update(Buffer.from(rawB64, 'base64')).digest('hex')
                } catch {
                    // ignore hash errors
                }
            }
            const appendMedia = (index: number) => {
                const img = media?.[index]
                if (!img || consumedMedia.has(index)) return
                if (img.type?.startsWith('audio/')) {
                    const rawB64 = img.b64 ? img.b64.replace(/^data:.+;base64,/, '') : null
                    if (rawB64) rememberMediaHash(rawB64)
                    const audioUri = rawB64
                        ? 'base64://' + rawB64
                        : img.url
                          ? img.url.startsWith('http')
                              ? img.url
                              : `file://${img.url}`
                          : undefined
                    if (audioUri) {
                        chain.push({
                            type: 'record',
                            data: { uri: audioUri },
                        })
                    }
                } else if (img.b64) {
                    const rawB64 = img.b64.replace(/^data:.+;base64,/, '')
                    rememberMediaHash(rawB64)
                    const summary = normalizeImageSummary(img.summary) ?? normalizeImageSummary(imageSummary)
                    chain.push({
                        type: 'image',
                        data: {
                            uri: 'base64://' + rawB64,
                            sub_type: sticker ? 'sticker' : 'normal',
                            ...(summary ? { summary } : {}),
                        },
                    })
                } else if (img.url) {
                    const summary = normalizeImageSummary(img.summary) ?? normalizeImageSummary(imageSummary)
                    chain.push({
                        type: 'image',
                        data: {
                            uri: img.url.startsWith('http') ? img.url : `file://${img.url}`,
                            sub_type: sticker ? 'sticker' : 'normal',
                            ...(summary ? { summary } : {}),
                        },
                    })
                }
                consumedMedia.add(index)
            }

            if (replyMessage) {
                const decoded = decodeMessageId(replyMessage._id as string)
                if (decoded) {
                    chain.push({
                        type: 'reply',
                        data: { message_seq: decoded.messageSeq },
                    })
                }
            }

            if (content) {
                content = convertLegacyIcalinguaAt(content, (index, replacedLength, replacementLength) => {
                    shiftMediaOrdersAfterTextReplacement(media, index, replacedLength, replacementLength)
                })
                // 转换 @ 标记
                let icalinguaAt = findIcalinguaAtMarkup(content)
                while (icalinguaAt) {
                    const name = decodeIcalinguaAtName(icalinguaAt.encodedName)
                    at.push({
                        id: icalinguaAt.qq === 1 ? 'all' : icalinguaAt.qq,
                        text: name,
                    })
                    shiftMediaOrdersAfterTextReplacement(media, icalinguaAt.index, icalinguaAt.raw.length, name.length)
                    content = content.replace(icalinguaAt.raw, name)
                    icalinguaAt = findIcalinguaAtMarkup(content)
                }
                const FACE_REGEX = /\[Face: (\d+)]/
                let splitContent = messageType === 'text' ? splitContentByMediaOrder(content, media || []) : [content]
                for (const { text } of at) {
                    if (!text) continue
                    const newParts: string[] = []
                    for (let part of splitContent) {
                        while (part.includes(text)) {
                            const index = part.indexOf(text)
                            const before = part.substr(0, index)
                            part = part.substr(index + text.length)
                            before && newParts.push(before)
                            newParts.push(text)
                        }
                        part && newParts.push(part)
                    }
                    splitContent = newParts
                }
                const newParts: string[] = []
                for (let part of splitContent) {
                    if (at.find((e) => e.text === part)) {
                        newParts.push(part)
                        continue
                    }
                    while (FACE_REGEX.test(part)) {
                        const exec = FACE_REGEX.exec(part)
                        const index = exec.index
                        const before = part.substr(0, index)
                        const text = exec[0]
                        part = part.substr(index + text.length)
                        before && newParts.push(before)
                        newParts.push(text)
                    }
                    part && newParts.push(part)
                }
                splitContent = newParts
                for (const part of splitContent) {
                    const mediaIndex = getMediaPartIndex(part)
                    if (mediaIndex !== null) {
                        appendMedia(mediaIndex)
                        continue
                    }
                    const atInfo = at.find((e) => e.text === part)
                    const isFace = FACE_REGEX.test(part)
                    if (atInfo) {
                        if (atInfo.id === 'all') {
                            chain.push({ type: 'mention_all', data: {} })
                        } else {
                            chain.push({ type: 'mention', data: { user_id: Number(atInfo.id) } })
                        }
                    } else if (isFace) {
                        const faceId = FACE_REGEX.exec(part)[1]
                        chain.push({ type: 'face', data: { face_id: faceId, is_large: false } })
                    } else if (messageType === 'text') {
                        chain.push({ type: 'text', data: { text: part } })
                    }
                }
            }

            if (media && media.length) {
                media.forEach((_, index) => appendMedia(index))
            } else if (file) {
                const summary = normalizeImageSummary(imageSummary)
                chain.push({
                    type: 'image',
                    data: {
                        uri: file.path.startsWith('http') ? file.path : `file://${file.path}`,
                        sub_type: sticker ? 'sticker' : 'normal',
                        ...(summary ? { summary } : {}),
                    },
                })
            }

            // 处理 QLottie 表情
            if (messageType === 'text' && content) {
                const idReg = content.match(/\[QLottie: (\d+)\,(\d+)\]/)
                if (idReg && idReg.length >= 3 && content === idReg[0]) {
                    const faceId = idReg[2]
                    chain.length = 0
                    chain.push({
                        type: 'face',
                        data: { face_id: faceId, is_large: false },
                    })
                }
            }

            try {
                const res =
                    roomId > 0
                        ? await bot.sendPrivateMessage(roomId, chain)
                        : await bot.sendGroupMessage(-roomId, chain)
                markSent(encodeMilkySentMessageId(res, roomId, uin))
            } catch (e) {
                const errMsg = e instanceof Error ? e.message : String(e)
                clients.notifyError({
                    title: 'Failed to send',
                    message: errMsg,
                })
                markFailed(errMsg, firstMediaHash)
                clients.addMessageText(content)
            }
            clients.closeLoading()
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err)
            clients.closeLoading()
            clients.notifyError({
                title: 'Failed to send',
                message: errMsg,
            })
            markFailed(errMsg)
        }
    },
    async deleteMessage(roomId: number, messageId: string) {
        const decoded = decodeMessageId(messageId)
        if (!decoded) {
            clients.messageError('无法解析消息 ID')
            return
        }
        try {
            if (decoded.type === 'group') {
                await bot.recallGroupMessage(decoded.groupId, decoded.messageSeq)
            } else {
                await bot.recallPrivateMessage(decoded.peerId, decoded.messageSeq)
            }
            await handleSelfRecalledMessage(storage, roomId, messageId, selfRecallTracker, { selfUin: uin })
        } catch (e) {
            clients.messageError('撤回失败: ' + e.message)
        }
    },
    async getMsg(id: string): Promise<any> {
        const decoded = decodeMessageId(id)
        if (!decoded) {
            return { error: { message: 'Invalid message ID' }, data: null, status: 'failed', retcode: -1 }
        }
        try {
            const scene = decoded.type === 'group' ? 'group' : 'friend'
            const peerId = decoded.type === 'group' ? decoded.groupId : decoded.peerId
            const result = await bot.getMessage(scene, peerId, decoded.messageSeq)
            const msg = result.message
            const msgIsGroup = msg.message_scene === 'group'
            const msgPeerId = Number(msg.peer_id)
            const msgRoomId = msgIsGroup ? -msgPeerId : msgPeerId
            const oicqMessage = normalizeMilkyOicqSegments(
                milkySegmentsToOicq(msg.segments),
                msgRoomId,
                msgIsGroup,
                msgPeerId,
            )
            return {
                data: {
                    message: oicqMessage,
                    message_id: id,
                    message_type: msg.message_scene === 'group' ? 'group' : 'private',
                    sender: {
                        user_id: Number(msg.sender_id),
                        nickname: msg.group_member?.nickname || msg.friend?.nickname || String(msg.sender_id),
                    },
                    time: msg.time,
                    group_id: msg.message_scene === 'group' ? Number(msg.peer_id) : undefined,
                    raw_message: '',
                } as any,
                error: null,
                status: 'ok',
                retcode: 0,
            }
        } catch (e) {
            return { error: { message: e.message }, data: null, status: 'failed', retcode: -1 }
        }
    },
    stopFetchingHistory(roomId?: number) {
        if (typeof roomId === 'number' && Number.isFinite(roomId) && roomId !== 0) {
            const entry = activeMilkyRoomFetches.get(roomId)
            if (entry) entry.stopRequested = true
            return
        }
        for (const entry of activeMilkyRoomFetches.values()) {
            entry.stopRequested = true
        }
    },
    async fetchHistory(
        messageId: string,
        roomId: number,
        currentLoadedMessagesCount: number = 0,
        ack?: (res: FetchRoomHistoryResult) => void,
    ): Promise<FetchRoomHistoryResult> {
        const existing = activeMilkyRoomFetches.get(roomId)
        if (existing) {
            const res = await existing.promise
            ack?.(res)
            return res
        }

        const fetchState = {
            stopRequested: false,
            promise: null as unknown as Promise<FetchRoomHistoryResult>,
        }

        const runFetch = async (): Promise<FetchRoomHistoryResult> => {
            await refreshRkeyIfNeeded()
            console.log(`${roomId} 开始拉取消息`)
            let room = await storage.getRoom(roomId)
            const initialRoomName = room?.roomName || String(Math.abs(roomId))
            clients.messageSuccess('开始拉取消息')

            let totalCount = 0
            let scannedCount = 0
            let pages = 0
            const isGroup = roomId < 0
            const peerId = isGroup ? -roomId : roomId
            const scene = isGroup ? 'group' : 'friend'
            let startSeq: number | undefined
            if (messageId) {
                const decoded = decodeMessageId(messageId)
                if (decoded && decoded.messageSeq > 0) {
                    startSeq = decoded.messageSeq
                }
            }
            debug('startSeq', startSeq)
            const minDate = config.fetchHistoryMinDate ? new Date(config.fetchHistoryMinDate).getTime() : null
            let reachedMinDate = false
            let stopped = false
            let fetchError: string | undefined
            let bestLastMessage: Room['lastMessage'] | null = null
            let bestLastMessageTime = 0
            let lastAppliedRoomTime = Number(room?.utime || 0)

            try {
                while (true) {
                    if (fetchState.stopRequested) {
                        stopped = true
                        break
                    }
                    await refreshRkeyIfNeeded()
                    const history = await bot.getHistoryMessages(scene as any, peerId, startSeq, 30)
                    pages++
                    console.log('history', history.messages.length, history.next_message_seq)
                    if (!history.messages || history.messages.length === 0) {
                        console.log('no messages')
                        break
                    }
                    const batchMessages: Message[] = []
                    let firstRetainedRawMsg: (typeof history.messages)[number] | undefined
                    let batchBestLastMessage: Room['lastMessage'] | null = null
                    let batchBestTime = 0
                    for (const msg of history.messages) {
                        if (minDate && msg.time * 1000 < minDate) {
                            console.log('reached minDate, skipping older message')
                            reachedMinDate = true
                            continue
                        }
                        const senderId = Number(msg.sender_id)
                        const isSelfMsg = senderId === uin
                        const msgId = isGroup
                            ? encodeGroupMessageId(peerId, senderId, Number(msg.message_seq), 0)
                            : encodePrivateMessageId(peerId, Number(msg.message_seq), 0, isSelfMsg)
                        let senderName: string
                        if (isGroup && msg.group_member) {
                            senderName = msg.group_member.card || msg.group_member.nickname || String(senderId)
                        } else if (msg.friend) {
                            senderName = msg.friend.remark || msg.friend.nickname || String(senderId)
                        } else {
                            senderName = String(senderId)
                        }
                        const message: Message = {
                            senderId,
                            username: senderName,
                            content: '',
                            timestamp: formatDate('hh:mm:ss', new Date(msg.time * 1000)),
                            date: formatDate('yyyy/MM/dd', new Date(msg.time * 1000)),
                            _id: msgId,
                            time: msg.time * 1000,
                            role: isGroup && msg.group_member ? msg.group_member.role : undefined,
                            title: isGroup && msg.group_member ? msg.group_member.title : undefined,
                            files: [],
                        }
                        const oicqMessage = normalizeMilkyOicqSegments(
                            milkySegmentsToOicq(msg.segments),
                            roomId,
                            isGroup,
                            peerId,
                        )
                        const lastMsgDraft: { content?: string } = { content: '' }
                        try {
                            await processMessage(oicqMessage, message, lastMsgDraft, roomId, true)
                            await processMessageRkey(message)
                            if (await storage.isChatIgnored(senderId)) message.hide = true
                            if (!firstRetainedRawMsg) firstRetainedRawMsg = msg
                            batchMessages.push(message)
                            const preview = buildRoomLastMessageFromMessage(
                                message,
                                lastMsgDraft.content || '',
                                uin || 0,
                            )
                            if (message.time >= batchBestTime) {
                                batchBestTime = message.time
                                batchBestLastMessage = preview
                            }
                        } catch (e) {
                            console.error(e)
                        }
                    }

                    scannedCount += batchMessages.length
                    const firstMsg = batchMessages[0]
                    const firstRawMsg = firstRetainedRawMsg
                    let firstMsgExists = false
                    if (firstMsg && firstRawMsg) {
                        // 优先传入带真实时间戳的 ID，由存储层一次完成精确变体（含 time=0）与时间窗查询
                        const msgTime = Number(firstRawMsg.time) > 0 ? Math.trunc(Number(firstRawMsg.time)) : 0
                        const lookupId =
                            msgTime > 0
                                ? isGroup
                                    ? encodeGroupMessageId(
                                          peerId,
                                          Number(firstRawMsg.sender_id),
                                          Number(firstRawMsg.message_seq),
                                          msgTime,
                                      )
                                    : encodePrivateMessageId(
                                          peerId,
                                          Number(firstRawMsg.message_seq),
                                          msgTime,
                                          Number(firstRawMsg.sender_id) === uin,
                                      )
                                : (firstMsg._id as string)
                        firstMsgExists = !!(await storage.getMessage(roomId, lookupId))
                    }
                    if (batchMessages.length > 0) {
                        const existingFlags = await Promise.all(
                            batchMessages.map((m) => storage.getMessage(roomId, String(m._id)).then(Boolean)),
                        )
                        const newCountInBatch = existingFlags.filter((exists) => !exists).length
                        await storage.addMessages(roomId, batchMessages)
                        totalCount += newCountInBatch
                    }

                    if (
                        batchBestLastMessage &&
                        batchBestTime > 0 &&
                        (batchBestTime > bestLastMessageTime ||
                            (Math.floor(batchBestTime / 1000) === Math.floor(bestLastMessageTime / 1000) &&
                                !bestLastMessage?.content?.trim() &&
                                Boolean(batchBestLastMessage.content?.trim())))
                    ) {
                        bestLastMessage = batchBestLastMessage
                        bestLastMessageTime = batchBestTime
                    }

                    if (
                        bestLastMessage &&
                        bestLastMessageTime > 0 &&
                        shouldUpdateRoomLastMessage(
                            room || { utime: lastAppliedRoomTime, lastMessage: {} },
                            bestLastMessageTime,
                            bestLastMessage.content,
                        )
                    ) {
                        room = await storage.getRoom(roomId)
                        if (!room) {
                            room = createRoom(roomId, initialRoomName)
                            await storage.addRoom(room)
                        }
                        if (shouldUpdateRoomLastMessage(room, bestLastMessageTime, bestLastMessage.content)) {
                            room.utime = Math.max(Number(room.utime || 0), bestLastMessageTime)
                            room.lastMessage = bestLastMessage
                            lastAppliedRoomTime = room.utime
                            await storage.updateRoom(roomId, {
                                utime: room.utime,
                                lastMessage: room.lastMessage,
                            })
                            clients.updateRoom(room)
                        }
                    }

                    const willStop =
                        reachedMinDate || !history.next_message_seq || firstMsgExists || fetchState.stopRequested
                    if (!willStop && totalCount > 0) {
                        clients.roomHistoryProgress({
                            roomId,
                            roomName: room?.roomName || initialRoomName,
                            active: true,
                            phase: 'fetching',
                            fetchedCount: totalCount,
                            scannedCount,
                            pages,
                        })
                    }

                    if (reachedMinDate) {
                        console.log('reachedMinDate break')
                        break
                    }
                    if (!history.next_message_seq) {
                        console.log('no next message seq break')
                        break
                    }
                    startSeq = Number(history.next_message_seq)
                    if (firstMsgExists) {
                        console.log('firstMsg exists break', firstMsg._id)
                        break
                    }
                    if (fetchState.stopRequested) {
                        stopped = true
                        break
                    }
                }
            } catch (e) {
                console.error(e)
                fetchError = e instanceof Error ? e.message : String(e)
                clients.messageError('拉取消息失败: ' + fetchError)
            }

            console.log(`${roomId} 已拉取 ${totalCount} 条消息`)
            if (!fetchError) {
                clients.messageSuccess(`已拉取 ${totalCount} 条消息`)
            }
            await refreshRkeyIfNeeded()
            const messages =
                (await storage.fetchMessages(roomId, {}, (Number(currentLoadedMessagesCount) || 0) + 20)) || []
            await processMessagesRkey(messages)
            clients.setMessages(roomId, messages)

            const finalPhase = stopped ? 'stopped' : fetchError ? 'error' : 'done'
            clients.roomHistoryProgress({
                roomId,
                roomName: room?.roomName || initialRoomName,
                active: false,
                phase: finalPhase,
                fetchedCount: totalCount,
                scannedCount,
                pages,
                ...(fetchError ? { error: fetchError } : {}),
            })
            const result: FetchRoomHistoryResult = {
                ok: !fetchError,
                roomId,
                fetchedCount: totalCount,
                scannedCount,
                ...(stopped ? { stopped: true } : {}),
                ...(fetchError ? { error: fetchError } : {}),
            }
            ack?.(result)
            return result
        }

        const trackedPromise = runFetch().finally(() => {
            if (activeMilkyRoomFetches.get(roomId) === fetchState) {
                activeMilkyRoomFetches.delete(roomId)
            }
        })
        fetchState.promise = trackedPromise
        activeMilkyRoomFetches.set(roomId, fetchState)
        return trackedPromise
    },
    async getFriendsFallback(cb) {
        const friends = await bot.getFriendList()
        const list: SearchableFriend[] = friends.friends.map((them) => ({
            user_id: them.user_id,
            age: 0,
            sex: them.sex as Gender,
            nickname: them.nickname,
            remark: them.remark,
            uin: them.user_id,
            nick: them.nickname,
            sc: (them.nickname + them.remark + them.user_id).toUpperCase(),
        }))
        cb(list)
    },
    async getFriendInfo(user_id: number): Promise<FriendInfo> {
        try {
            const data = await bot.getUserProfile(user_id)
            return {
                remark: data.remark || data.nickname,
                sex: data.sex as Gender,
                user_id: user_id,
                age: data.age,
                nickname: data.nickname,
            }
        } catch {
            return {
                remark: String(user_id),
                sex: 'unknown',
                user_id: user_id,
                age: 0,
                nickname: String(user_id),
            }
        }
    },
    async _getGroupMemberInfo(group: number, member: number, noCache: boolean) {
        const cacheKey = `${group}:${member}`
        if (!noCache) {
            const cached = memberInfoCache.get(cacheKey)
            if (cached && Date.now() - cached.timestamp < MEMBER_CACHE_TTL) {
                return cached.info
            }
        }
        try {
            const data = await bot.getGroupMemberInfo(group, member, noCache)
            const m = data?.member
            if (!m) return undefined
            const info = {
                group_id: m.group_id,
                user_id: m.user_id,
                nickname: m.nickname,
                card: m.card,
                sex: m.sex as Gender,
                age: 0,
                area: '',
                join_time: m.join_time,
                last_sent_time: m.last_sent_time,
                level: m.level,
                role: m.role as GroupRole,
                unfriendly: false,
                title: m.title,
                title_expire_time: 0,
                card_changeable: true,
                shutup_time: m.shut_up_end_time || 0,
                rank: '',
                update_time: 0,
                subid: 0,
            }
            if (info.card || info.nickname) {
                memberInfoCache.set(cacheKey, { info, timestamp: Date.now() })
            }
            return info
        } catch {
            return undefined
        }
    },
    async getGroupMemberInfo(group: number, member: number, noCache: boolean, resolve) {
        resolve(await adapter._getGroupMemberInfo(group, member, noCache))
    },
    async getGroupMembers(group: number, resolve) {
        try {
            const all = await milkyGroupMembersFetcher.fetch(group)
            resolve(all)
        } catch (e) {
            console.error('获取群成员列表失败', 'group:', group, e)
            resolve([])
        }
    },
    async setGroupNick(group: number, nick: string): Promise<{ ok: boolean; error?: string }> {
        return adapter.setGroupCard(group, uin, nick)
    },
    async setGroupCard(gin: number, memberUin: number, card: string): Promise<{ ok: boolean; error?: string }> {
        try {
            await bot.setGroupMemberCard(gin, memberUin, typeof card === 'string' ? card : '')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupBan(gin: number, memberUin: number, duration = 0): Promise<{ ok: boolean; error?: string }> {
        try {
            if (memberUin === 0) await bot.setGroupWholeMute(gin, duration > 0)
            else await bot.setGroupMemberMute(gin, memberUin, duration || 0)
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupKick(
        gin: number,
        memberUin: number,
        rejectAddRequest = false,
    ): Promise<{ ok: boolean; error?: string }> {
        try {
            await bot.kickGroupMember(gin, memberUin, Boolean(rejectAddRequest))
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupLeave(gin: number, _isDismiss = false): Promise<{ ok: boolean; error?: string }> {
        try {
            await bot.quitGroup(gin)
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupAdmin(gin: number, memberUin: number, enable: boolean): Promise<{ ok: boolean; error?: string }> {
        try {
            await bot.setGroupMemberAdmin(gin, memberUin, Boolean(enable))
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupSpecialTitle(
        gin: number,
        memberUin: number,
        title: string,
    ): Promise<{ ok: boolean; error?: string }> {
        try {
            await bot.setGroupMemberSpecialTitle(gin, memberUin, typeof title === 'string' ? title : '')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupName(gin: number, name: string): Promise<{ ok: boolean; error?: string }> {
        const clean = typeof name === 'string' ? name.trim() : ''
        if (!clean) return { ok: false, error: '群名称不能为空' }
        try {
            await bot.setGroupName(gin, clean)
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupEssence(
        gin: number,
        messageId: string,
        isSet: boolean,
        msgSeq?: number,
    ): Promise<{ ok: boolean; error?: string }> {
        try {
            let seq = typeof msgSeq === 'number' && Number.isFinite(msgSeq) && msgSeq > 0 ? Math.trunc(msgSeq) : 0
            if (seq <= 0) {
                const decoded = decodeMessageId(String(messageId || ''))
                if (decoded && decoded.messageSeq > 0) {
                    seq = decoded.messageSeq
                } else {
                    const numeric = Number(messageId)
                    if (Number.isFinite(numeric) && numeric > 0) {
                        seq = Math.trunc(numeric)
                    }
                }
            }
            if (!Number.isFinite(seq) || seq <= 0) {
                return { ok: false, error: '无法解析消息序号' }
            }
            await bot.setGroupEssenceMessage(Math.abs(gin), seq, Boolean(isSet))
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async getGroupEssenceMessages(
        gin: number,
        pageIndex = 0,
        pageSize = 20,
    ): Promise<{ ok: boolean; messages?: any[]; isEnd?: boolean; error?: string }> {
        try {
            const res: any = await bot.getGroupEssenceMessages(Math.abs(gin), pageIndex, pageSize)
            return {
                ok: true,
                messages: Array.isArray(res?.messages) ? res.messages : [],
                isEnd: Boolean(res?.is_end),
            }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async getGroupHonorInfo(_gin: number, _type = 'all'): Promise<{ ok: boolean; data?: any; error?: string }> {
        return { ok: false, error: '当前 Milky 适配器不支持协议端查询群荣誉' }
    },
    async sendGroupPoke(gin: number, uin: number) {
        if (gin === uin) {
            await bot.sendFriendNudge(uin)
        } else {
            await bot.sendGroupNudge(gin, uin)
        }
    },
    reportRead(messageId: string) {
        const decoded = decodeMessageId(messageId)
        if (!decoded) return
        const scene = decoded.type === 'group' ? 'group' : 'friend'
        const peerId = decoded.type === 'group' ? decoded.groupId : decoded.peerId
        void Promise.resolve(bot.markMessageAsRead(scene as any, peerId, decoded.messageSeq)).catch((e) =>
            console.error('标记已读失败:', e),
        )
    },
    async getCookies(domain: any, resolve) {
        try {
            const res = await bot.getCookies(domain)
            resolve(res.cookies)
        } catch {
            resolve('')
        }
    },
    async getForwardMsg(resId: string, fileName: string, resolve) {
        try {
            const history = await bot.getForwardedMessages(resId)
            debug('history', history.messages)
            debug('history.messages[0].segments', history.messages[0].segments)
            const messages: Message[] = []
            for (let i = 0; i < history.messages.length; i++) {
                const data = history.messages[i]
                const oicqMessage = milkySegmentsToOicq(data.segments)
                const message: Message = {
                    senderId: data.avatar_url as any,
                    mirai: { eqq: { avatarUrl: data.avatar_url } },
                    head_img: data.avatar_url || undefined,
                    username: data.sender_name,
                    content: '',
                    timestamp: formatDate('hh:mm:ss', new Date(data.time * 1000)),
                    date: formatDate('yyyy/MM/dd', new Date(data.time * 1000)),
                    _id: i.toString(),
                    time: data.time * 1000,
                    files: [],
                }
                await processMessage(oicqMessage, message, {}, null, true)
                messages.push(message)
            }
            resolve(messages)
        } catch (e) {
            console.error(e)
            resolve([
                {
                    senderId: 0,
                    username: '错误',
                    content: e.message,
                    timestamp: formatDate('hh:mm:ss'),
                    date: formatDate('yyyy/MM/dd'),
                    _id: 0,
                    time: 0,
                    files: [],
                },
            ])
        }
    },
    async getGroup(gin: number, resolve) {
        const it = await bot.getGroupInfo(gin)
        resolve({
            group_id: it.group.group_id,
            group_name: it.group.group_name,
            group_remark: '',
            shutup_time_me: 0,
            grade: 0,
            create_time: 0,
            active_member_count: 0,
            last_join_time: 0,
            last_sent_time: 0,
            max_admin_count: 0,
            owner_id: 0,
            max_member_count: it.group.max_member_count,
            member_count: it.group.member_count,
            shutup_time_whole: 0,
            update_time: 0,
        })
    },
    async getFriend(uin: number, resolve) {
        try {
            const data = await bot.getFriendInfo(uin)
            resolve({
                user_id: data.friend.user_id,
                nickname: data.friend.nickname,
                remark: data.friend.remark,
                sex: data.friend.sex as Gender,
                age: 0,
            })
        } catch {
            resolve(null)
        }
    },
    async getUserProfile(uin: number, resolve) {
        try {
            const [profile, friend] = await Promise.all([
                bot.getUserProfile(uin).catch(() => null),
                bot.getFriendInfo(uin).catch(() => null),
            ])
            const area = [cleanProfileText(profile?.country), cleanProfileText(profile?.city)].filter(Boolean).join(' ')
            resolve({
                user_id: uin,
                nickname: cleanProfileText(profile?.nickname) || cleanProfileText(friend?.friend?.nickname),
                remark: cleanProfileText(profile?.remark) || cleanProfileText(friend?.friend?.remark),
                sex: cleanProfileText(profile?.sex) || cleanProfileText(friend?.friend?.sex),
                age: Number(profile?.age) > 0 ? Number(profile?.age) : 0,
                birthday: '',
                area,
                signature: cleanProfileText(profile?.bio),
                isFriend: Boolean(friend?.friend),
            })
        } catch {
            resolve(null)
        }
    },

    // 存储相关
    async fetchMessages(
        roomId: number,
        options: MessagePageOptions,
        client: Socket,
        callback: (arg0: Message[]) => void,
    ) {
        const initialPage = !options?.before && !options?.after
        if (initialPage) {
            void clients.clearRoomUnread(storage, roomId).catch(console.error)
            if (roomId < 0) {
                try {
                    await bot.getGroupInfo(-roomId)
                    client.emit('setShutUp', false)
                } catch {
                    client.emit('setShutUp', true)
                    client.emit('message', '你已经不是群成员了')
                }
            } else {
                client.emit('setShutUp', false)
            }
        }
        // 刷新 rkey（如果需要）
        await refreshRkeyIfNeeded()
        const messages = (await storage.fetchMessages(roomId, options || {}, 20)) || []
        // 替换消息中的 rkey
        await processMessagesRkey(messages)
        if (messages.length && initialPage) {
            void reportLatestMessageRead(roomId, messages).catch(console.error)
        }
        callback(messages)
    },
    async fetchImageMessages(
        roomId: number,
        pagination: MessagePagination,
        endTime: number | undefined,
        client: Socket,
        callback: (arg0: Message[]) => void,
    ) {
        // 刷新 rkey（如果需要）
        await refreshRkeyIfNeeded()
        const messages = (await storage.fetchImageMessages(roomId, pagination, 30, endTime)) || []
        // 替换消息中的 rkey
        await processMessagesRkey(messages)
        callback(messages)
    },
    async fetchMessagesAround(
        roomId: number,
        messageId: string,
        before: number,
        after: number,
        client: Socket,
        callback: (arg0: Message[]) => void,
    ) {
        // 刷新 rkey（如果需要）
        await refreshRkeyIfNeeded()
        const messages = (await storage.fetchMessagesAround(roomId, messageId, before, after)) || []
        // 替换消息中的 rkey
        await processMessagesRkey(messages)
        callback(messages)
    },
    async fetchMessageCalendar(
        roomId: number,
        tzOffsetMinutes: number | undefined,
        callback: (res: MessageCalendarResponse) => void,
    ) {
        const offset = normalizeCalendarTzOffsetMinutes(tzOffsetMinutes)
        if (!storage?.fetchMessageCalendar) {
            callback({ roomId, tzOffsetMinutes: offset, days: [] })
            return
        }
        try {
            const days = (await storage.fetchMessageCalendar(roomId, offset)) || []
            for (const day of days) {
                if (day.previewImageUrl) {
                    day.previewImageUrl = await replaceRkey(day.previewImageUrl)
                }
            }
            callback({ roomId, tzOffsetMinutes: offset, days })
        } catch (err) {
            console.error('fetchMessageCalendar error:', err)
            callback({ roomId, tzOffsetMinutes: offset, days: [] })
        }
    },
    async markMessageUnread(roomId: number, messageId: string, callback: (unreadCount: number) => void) {
        try {
            const room = await storage.getRoom(roomId)
            if (!room) return callback(0)
            const unreadCount = await storage.countUnreadMessagesFrom(roomId, messageId)
            if (!unreadCount) return callback(0)
            const updated = await clients.updateRoomSettings(storage, roomId, {
                unreadCount,
                at: false,
                atMessageId: null,
            })
            callback(updated?.unreadCount || 0)
        } catch (error) {
            console.error('Failed to mark message unread', error)
            callback(0)
        }
    },
    async resolveUnreadTargetMessageId(
        roomId: number,
        unreadCount: number,
        callback: (messageId: string | null) => void,
    ) {
        callback(await storage.resolveUnreadTargetMessageId(roomId, unreadCount))
    },
    async fetchMessagesBySender(
        roomId: number,
        senderId: number,
        pagination: MessagePagination,
        snapshotTime: number | undefined,
        client: Socket,
        callback: (arg0: Message[]) => void,
    ) {
        await refreshRkeyIfNeeded()
        const messages =
            (await storage.fetchMessagesBySender(roomId, String(senderId), pagination, 20, snapshotTime)) || []
        await processMessagesRkey(messages)
        callback(messages)
    },
    async searchMessages(
        roomId: number,
        keyword: string,
        pagination: MessageSearchPagination,
        senderId: number | undefined,
        startTime: number | undefined,
        endTime: number | undefined,
        client: Socket,
        callback: (arg0: Message[]) => void,
    ) {
        await refreshRkeyIfNeeded()
        const messages =
            (await storage.searchMessages(
                roomId,
                keyword,
                pagination,
                20,
                senderId === undefined ? undefined : String(senderId),
                startTime,
                endTime,
            )) || []
        await processMessagesRkey(messages)
        callback(messages)
    },
    async searchMessagesMulti(request: MultiKeywordSearchRequest) {
        return executeMultiKeywordSearch(storage, request)
    },
    getStorage() {
        return storage || null
    },
    addRoom(room: Room) {
        return storage.addRoom(room)
    },
    async addChatGroup(chatGroup: ChatGroup) {
        await storage.addChatGroup(chatGroup)
        await clients.refreshChatGroups(storage)
    },
    async setRoomPriority(roomId: number, priority: 1 | 2 | 3 | 4 | 5) {
        const room = await storage.getRoom(roomId)
        const notifyMode = priorityToNotifyMode(priority, room?.notifyMode)
        await clients.updateRoomSettings(storage, roomId, { priority, notifyMode })
    },
    async setRoomNotifyMode(roomId: number, notifyMode: RoomNotifyMode) {
        const isGroup = roomId < 0
        const normalized = normalizeNotifyMode(notifyMode, isGroup)
        if (!normalized) return
        const priority = notifyModeToPriority(normalized, isGroup)
        await clients.updateRoomSettings(storage, roomId, { notifyMode: normalized, priority })
    },
    async syncNotificationSettings(
        resolve?: (result: {
            ok: boolean
            syncedGroups: number
            syncedFriends?: number
            syncedTotal?: number
            error?: string
        }) => void,
    ) {
        resolve?.({
            ok: false,
            syncedGroups: 0,
            syncedFriends: 0,
            syncedTotal: 0,
            error: '当前协议适配器暂不支持同步 QQ 通知设置',
        })
    },
    async setRoomAutoDownload(roomId: number, autoDownload: boolean) {
        await storage.updateRoom(roomId, { autoDownload })
    },
    async setRoomAutoDownloadPath(roomId: number, downloadPath: string) {
        await storage.updateRoom(roomId, { downloadPath })
    },
    async pinRoom(roomId: number, pin: boolean) {
        await clients.updateRoomSettings(storage, roomId, { index: pin ? 1 : 0 })
    },
    async ignoreChat(data: IgnoreChatInfo) {
        await storage.addIgnoredChat(data)
        await adapter.removeChat(data.id)
    },
    async removeChat(roomId: number) {
        await storage.removeRoom(roomId)
        await clients.refreshRooms(storage)
    },
    async removeChatGroup(name: string) {
        await storage.removeChatGroup(name)
        await clients.refreshChatGroups(storage)
    },
    async hideMessage(roomId: number, messageId: string) {
        await storage.updateMessage(roomId, messageId, { hide: true, reveal: false })
    },
    async removeMessages(roomId: number, messageIds: (string | number)[]) {
        return removeMessagesFromStorage(storage, roomId, messageIds)
    },
    async revealMessage(roomId: number, messageId: string | number) {
        await storage.updateMessage(roomId, messageId, { hide: false, reveal: true })
    },
    getUnreadCount: async (priority, resolve) => resolve(await storage.getUnreadCount(priority)),
    getFirstUnreadRoom: async (priority, resolve) => resolve(await storage.getFirstUnreadRoom(priority)),
    getRoom: async (roomId, resolve) => resolve(await storage.getRoom(roomId)),
    getMessageFromStorage: async (roomId, msgId) => {
        let msg = await storage.getMessage(roomId, msgId)
        if (!msg && roomId > 0) {
            // 私聊消息：回复时构造的 ID isSelf 固定为 false，但原消息可能是自己发的（isSelf=true）
            // 翻转 isSelf 标志位再查一次
            const decoded = decodeMessageId(msgId)
            if (decoded && decoded.type === 'private') {
                const altId = encodePrivateMessageId(decoded.peerId, decoded.messageSeq, 0, !decoded.isSelf)
                msg = await storage.getMessage(roomId, altId)
            }
        }
        return msg
    },
    async getIgnoredChats(resolve) {
        resolve(await storage.getIgnoredChats())
    },
    removeIgnoredChat(roomId: number) {
        return storage.removeIgnoredChat(roomId)
    },
    updateRoom(roomId: number, room: Partial<Room>) {
        if (room?.unreadCount === 0 && room.at === false && room.atMessageId === null) {
            void reportLatestMessageRead(roomId).catch(console.error)
        }
        return clients.applyRoomUpdate(storage, roomId, room)
    },
    async updateChatGroup(name: string, chatGroup: ChatGroup) {
        await storage.updateChatGroup(name, chatGroup)
        await clients.refreshChatGroups(storage)
    },
    updateMessage(roomId: number, messageId: string, message: object) {
        return storage.updateMessage(roomId, messageId, message)
    },
    getUin: () => uin,
    getNickname: () => nickname || bot?.nickname || '',
    getBkn: () => bkn,
    async renewMessageURL(roomId: number, messageId: string | number, URL) {
        clients.renewMessageURL(messageId, URL)
    },

    // 群文件系统
    acquireGfs(gid: number) {
        const ls = async (fid?: string) => {
            const res = await bot.getGroupFiles(gid, fid || '/')
            return [
                ...res.folders.map(
                    (it) =>
                        ({
                            fid: it.folder_id,
                            pid: it.parent_folder_id,
                            name: it.folder_name,
                            user_id: it.creator_id,
                            create_time: it.created_time,
                            file_count: it.file_count,
                            is_dir: true,
                        }) satisfies GfsDirStat,
                ),
                ...res.files.map(
                    (it) =>
                        ({
                            fid: it.file_id,
                            pid: it.parent_folder_id,
                            name: it.file_name,
                            user_id: it.uploader_id,
                            create_time: it.uploaded_time,
                            size: it.file_size,
                            duration: it.expire_time || 0,
                            busid: 0,
                            md5: '',
                            sha1: '',
                            download_times: it.downloaded_times,
                        }) satisfies GfsFileStat,
                ),
            ]
        }
        const download = async (fid: string) => {
            const res = await bot.getGroupFileDownloadUrl(gid, fid)
            return { url: res.download_url }
        }
        return {
            gid,
            ls,
            dir: ls,
            stat: download,
            mkdir: (name: string) => bot.createGroupFolder(gid, name),
            upload: async (fileUri: string, pid?: string, fileName?: string) => {
                // fileUri 可能是本地路径或 file:// URI
                const uri = fileUri.startsWith('file://') ? fileUri : `file://${fileUri}`
                const name = fileName || fileUri.split('/').pop() || 'file'
                await bot.uploadGroupFile(gid, uri, name, pid || '/')
            },
            download,
        } as any
    },
    async getPrivateFileUrl(fileId: string, cb) {
        debug('getPrivateFileUrl', fileId)
        // fileId 格式: user_id|file_id|file_hash (由 milkyAdapter 和 milkySegmentConverter 序列化)
        const parts = fileId.split('|')
        if (parts.length < 2) {
            clients.messageError('私聊文件 ID 格式错误')
            cb('')
            return
        }
        const [userId, fid, fileHash] = parts
        try {
            // LLBot 没有 fileHash
            const result = await bot.getPrivateFileDownloadUrl(Number(userId), fid, fileHash || '')
            cb(result.download_url)
        } catch (e) {
            console.error('获取私聊文件下载链接失败:', e)
            clients.messageError('获取私聊文件下载链接失败: ' + e.message)
            cb('')
        }
        debug('getPrivateFileUrl done')
    },

    async sendOnlineData(target?: Socket) {
        sendOnlineState(target)
        if (!target && !backendInfo && !loadingBackendInfo) {
            loadingBackendInfo = true
            void bot
                .getImplInfo()
                .then((info) => {
                    backendInfo =
                        `\n\nMilky Backend: ${info.impl_name} ${info.impl_version}` +
                        `\nProtocol: ${info.qq_protocol_type} ${info.qq_protocol_version}`
                    sendOnlineState()
                })
                .catch(console.error)
                .finally(() => {
                    loadingBackendInfo = false
                })
        }
        if (storage) {
            await clients.sendRoomSnapshot(storage, target)
        }
    },

    // 未实现/不支持的功能
    disabledFeatures: ['IdLogin', 'OnlineStatus'],
    supportsNotificationSync: false,
    async handleRequest(
        type: 'friend' | 'group',
        flag: string,
        accept: boolean = true,
        cb?: (res: { ok: boolean; error?: string }) => void,
    ) {
        const ack = typeof cb === 'function' ? cb : undefined
        try {
            if (flag.startsWith('milky_friend:')) {
                // flag 格式: milky_friend:{initiator_uid}:{is_filtered}
                const parts = flag.split(':')
                const initiatorUid = parts[1]
                const isFiltered = parts[2] === 'true'
                if (accept) {
                    await bot.acceptFriendRequest(initiatorUid, isFiltered)
                } else {
                    await bot.rejectFriendRequest(initiatorUid, isFiltered)
                }
                ack?.({ ok: true })
            } else if (flag.startsWith('milky_group_join:') || flag.startsWith('milky_group_invited:')) {
                // flag 格式: milky_group_join:{notification_seq}:{group_id}:{is_filtered}
                //          milky_group_invited:{notification_seq}:{group_id}:{is_filtered}
                const parts = flag.split(':')
                const notificationSeq = Number(parts[1])
                const groupId = Number(parts[2])
                const isFiltered = parts[3] === 'true'
                const notificationType = flag.startsWith('milky_group_join:')
                    ? ('join_request' as const)
                    : ('invited_join_request' as const)
                if (accept) {
                    await bot.acceptGroupRequest(notificationSeq, notificationType, groupId, isFiltered)
                } else {
                    await bot.rejectGroupRequest(notificationSeq, notificationType, groupId, isFiltered)
                }
                ack?.({ ok: true })
            } else if (flag.startsWith('milky_group_invitation:')) {
                // flag 格式: milky_group_invitation:{invitation_seq}:{group_id}
                const parts = flag.split(':')
                const invitationSeq = Number(parts[1])
                const groupId = Number(parts[2])
                if (accept) {
                    await bot.acceptGroupInvitation(groupId, invitationSeq)
                } else {
                    await bot.rejectGroupInvitation(groupId, invitationSeq)
                }
                ack?.({ ok: true })
            } else {
                const errMsg = '未知的请求标志: ' + flag
                clients.messageError(errMsg)
                ack?.({ ok: false, error: errMsg })
            }
        } catch (e: any) {
            const errMsg = String(e?.message || e)
            console.error('处理请求失败:', e)
            clients.messageError('处理请求失败: ' + errMsg)
            ack?.({ ok: false, error: errMsg })
        }
        return null
    },
    async getGroupFileMeta(gin, fid, resolve) {
        debug('getGroupFileMeta', gin, fid)
        try {
            const res = await bot.getGroupFileDownloadUrl(gin, fid)
            debug('getGroupFileMeta res', res)
            resolve({ url: res.download_url })
        } catch (e) {
            console.error(e)
            clients.messageError('获取群文件元数据失败')
            resolve({ url: '' })
        }
    },
    async sendGroupSign(gin) {
        clients.messageError('Milky 适配器不支持群签到')
    },
    sendButtonCallback(groupId: number, msgSeq: number, appid: number, id: string, data: string): any {
        clients.messageError('暂不支持此功能')
    },
    async renewMessage(roomId, messageId, message) {
        const res = await adapter.getMsg(messageId)
        if (!res.error && res.data) {
            const newMessage: Message = {
                senderId: message.senderId,
                username: message.username,
                content: '',
                timestamp: message.timestamp,
                date: message.date,
                _id: messageId,
                time: message.time,
                role: message.role,
                title: message.title,
                files: [],
            }
            try {
                await processMessage(res.data.message, newMessage, {}, roomId)
                await storage.replaceMessage(roomId, messageId, newMessage)
                clients.renewMessage(roomId, messageId, newMessage)
            } catch (e) {
                console.error(e)
            }
        } else {
            clients.messageError('错误：' + (res.error?.message || '未知错误'))
        }
    },
    async getMsgNewURL(id, resolve): Promise<string> {
        // 从存储中获取消息，找到 resource_id；失败或缺失时回退实时拉取消息
        const decoded = decodeMessageId(id)
        if (!decoded) {
            resolve('error')
            return 'error'
        }
        const roomId = decoded.type === 'group' ? -decoded.groupId : decoded.peerId
        const message = await storage.getMessage(roomId, id)
        const targetFile = message?.file || message?.files?.[0]
        if (targetFile?.fid) {
            try {
                const result = await bot.getResourceTempUrl(targetFile.fid)
                if (result?.url) {
                    resolve(result.url)
                    return result.url
                }
            } catch (e) {
                console.error('获取资源临时 URL 失败:', e)
            }
        }
        try {
            const res = await adapter.getMsg(id)
            if (!res.error && res.data?.message) {
                const refreshed: Message = {
                    senderId: res.data.sender?.user_id || 0,
                    username: res.data.sender?.nickname || '',
                    content: '',
                    timestamp: formatDate('hh:mm:ss', new Date((res.data.time || 0) * 1000)),
                    date: formatDate('yyyy/MM/dd', new Date((res.data.time || 0) * 1000)),
                    _id: id,
                    time: (res.data.time || 0) * 1000,
                    files: [],
                }
                await processMessage(res.data.message, refreshed, {}, roomId)
                const freshUrl = refreshed.file?.url || refreshed.files?.[0]?.url || ''
                if (freshUrl) {
                    resolve(freshUrl)
                    return freshUrl
                }
            }
        } catch (e) {
            console.error('通过 getMsg 刷新资源 URL 失败:', e)
        }
        resolve('error')
        return 'error'
    },
    async getNTPicURLbyFileid(fileId: string, appid: string, resolve): Promise<string> {
        try {
            const result = await bot.getResourceTempUrl(fileId)
            if (result?.url) {
                resolve(result.url)
                return result.url
            }
        } catch (error) {
            console.error('获取资源临时 URL 失败:', getErrorMessage(error))
        }
        // 仅对图片 appid（1406/1407）回退拼装 rkey 链接，且缺少有效 rkey 时返回空避免触发 HTTP 400
        if (getImageAppId(appid)) {
            const baseUrl = `https://multimedia.nt.qq.com.cn/download?appid=${appid}&fileid=${fileId}`
            const fallbackUrl = await replaceRkey(baseUrl)
            if (fallbackUrl !== baseUrl && /[?&]rkey=/i.test(fallbackUrl)) {
                resolve(fallbackUrl)
                return fallbackUrl
            }
        }
        resolve('')
        return ''
    },
    async fetch7DaysHistory(_options?: any, ack?: any) {
        const res = { ok: false, totalRooms: 0, updatedRooms: 0, syncedMessages: 0, error: 'Milky 适配器不支持该操作' }
        clients.messageError('Milky 适配器不支持该操作')
        if (typeof _options === 'function') _options(res)
        else if (typeof ack === 'function') ack(res)
        return res
    },
    async getRoamingStamp(no_cache, cb) {
        try {
            const result = await bot.getCustomFaceUrlList()
            const stamps = (result.urls || []).map((url, index) => ({
                id: index,
                url,
            }))
            cb(stamps)
        } catch (e) {
            debug('获取收藏表情失败:', e.message)
            cb([])
        }
    },
    async makeForward(fakes, dm, origin, target) {
        if (!target) {
            clients.messageError('Milky 适配器需要指定目标才能发送转发消息')
            return
        }
        if (!isArrayLike(fakes)) {
            fakes = [fakes as FakeMessage]
        }
        if (!Array.isArray(fakes)) {
            fakes = Array.from(fakes as Iterable<FakeMessage>)
        }

        // 将 FakeMessage 转换为 Milky OutgoingForwardedMessage 格式
        const messages = (fakes as FakeMessage[]).map((fake) => {
            // 转换消息内容为 Milky segments
            const segments: OutgoingSegment[] = []
            if (Array.isArray(fake.message)) {
                for (const elem of fake.message) {
                    const converted = oicqToMilkySegment(elem as any)
                    if (converted) {
                        segments.push(converted)
                    }
                }
            } else if (typeof fake.message === 'string') {
                segments.push({ type: 'text', data: { text: fake.message } })
            }

            return {
                user_id: fake.user_id,
                sender_name: fake.nickname,
                segments,
            }
        })

        // 构造 forward 消息段
        const forwardSegment: OutgoingSegment = {
            type: 'forward',
            data: {
                messages,
            },
        } as OutgoingSegment

        try {
            if (dm) {
                await bot.sendPrivateMessage(target, [forwardSegment])
            } else {
                await bot.sendGroupMessage(-target, [forwardSegment])
            }
            clients.messageSuccess('转发消息发送成功')
        } catch (e) {
            console.error('发送转发消息失败:', e)
            clients.messageError('发送转发消息失败: ' + e.message)
        }
    },
    setGroupAnonymousBan(gin, flag, duration) {
        clients.messageError('Milky 适配器不支持匿名禁言')
    },
    setGroupRemark(gin, remark) {
        clients.messageError('Milky 适配器不支持设置群备注')
    },
    setFriendRemark(uin, remark) {
        clients.messageError('Milky 适配器不支持设置好友备注')
    },
    async addFriend(_gin = 0, _memberUin: number, _comment = ''): Promise<{ ok: boolean; error?: string }> {
        return { ok: false, error: '当前 Milky 协议暂不支持主动发送好友申请' }
    },
    async deleteFriend(memberUin: number, _block = false): Promise<{ ok: boolean; error?: string }> {
        const cleanUin = Number.isFinite(Number(memberUin)) ? Math.trunc(Number(memberUin)) : 0
        if (cleanUin <= 0) return { ok: false, error: '无效的好友 QQ 号' }
        try {
            await bot.deleteFriend(cleanUin)
            await adapter.removeChat(cleanUin).catch(() => {})
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async inviteFriend(_gin: number, _memberUin: number): Promise<{ ok: boolean; error?: string }> {
        return { ok: false, error: '当前 Milky 协议暂不支持主动邀请好友进群' }
    },
    async sendPacket(type, cmd, body, cb) {
        cb()
    },
    async preloadImages(urls) {
        return false
    },
    async getSystemMsg(cb) {
        try {
            const ret_msg = {}
            // 拉取好友请求
            try {
                const friendReqs = await bot.getFriendRequests()
                for (const req of friendReqs.requests) {
                    if ((req as any).state && (req as any).state !== 'pending') continue
                    const flag = `milky_friend:${req.initiator_uid}:${req.is_filtered}`
                    ret_msg[flag] = {
                        request_type: 'friend',
                        sub_type: 'add',
                        user_id: req.initiator_id,
                        nickname: String(req.initiator_id),
                        comment: req.comment,
                        source: req.via,
                        flag,
                        age: 0,
                        sex: 'unknown',
                    }
                }
            } catch (e) {
                debug('获取好友请求失败:', e.message)
            }
            // 拉取群通知
            try {
                const groupNotifs = await bot.getGroupNotifications()
                for (const notif of groupNotifs.notifications) {
                    if ((notif as any).state && (notif as any).state !== 'pending') continue
                    let flag: string
                    let data: any
                    let groupName = String(notif.group_id)
                    try {
                        const group = await bot.getGroupInfo(notif.group_id)
                        groupName = group.group.group_name
                    } catch {}
                    if (notif.notification_type === 'join_request') {
                        flag = `milky_group_join:${notif.notification_seq}:${notif.group_id}:${notif.is_filtered}`
                        data = {
                            request_type: 'group',
                            sub_type: 'add',
                            group_id: notif.group_id,
                            group_name: groupName,
                            user_id: notif.initiator_id,
                            nickname: String(notif.initiator_id),
                            comment: notif.comment || '',
                            flag,
                            role: 'member',
                        }
                    } else if (notif.notification_type === 'invited_join_request') {
                        flag = `milky_group_invited:${notif.notification_seq}:${notif.group_id}:${notif.is_filtered}`
                        data = {
                            request_type: 'group',
                            sub_type: 'add',
                            group_id: notif.group_id,
                            group_name: groupName,
                            user_id: notif.target_user_id,
                            nickname: String(notif.target_user_id),
                            comment: `由 ${notif.initiator_id} 邀请`,
                            flag,
                            role: 'member',
                        }
                    } else {
                        continue
                    }
                    ret_msg[flag] = data
                }
            } catch (e) {
                debug('获取群通知失败:', e.message)
            }
            cb(ret_msg)
        } catch (e) {
            console.error('getSystemMsg error:', e)
            cb({})
        }
    },
    setOnlineStatus(status) {
        return null
    },
    async flashTransferRequest() {
        return { ok: false, error: '当前适配器不支持 QQ 闪传，请使用 oicq' }
    },

    async searchEmoticons() {
        throw new Error('当前 Bridge 适配器不支持表情搜索')
    },
    async favoritesRequest(_request: FavoriteRequest): Promise<FavoriteResponse> {
        return { ok: false, error: '当前上游协议不支持 QQ 收藏管理，请使用 oicq 模式' }
    },
    async getLoginDevices(cb) {
        cb([])
    },
    async deleteLoginDevice(flag) {
        return null
    },
    async getSelfProfile(): Promise<SelfProfileResponse> {
        try {
            const data = await bot.getUserProfile(uin)
            return {
                ok: true,
                profile: {
                    uin,
                    nickname: data?.nickname || nickname || '',
                    signature: data?.bio || '',
                },
            }
        } catch (error) {
            return {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            }
        }
    },
    async setSelfNickname(newNick: string): Promise<SelfProfileActionResult> {
        const clean = typeof newNick === 'string' ? newNick.trim() : ''
        if (!clean) return { ok: false, error: '昵称不能为空' }
        try {
            await bot.setNickname(clean)
            nickname = clean
            bot.setCachedNickname(clean)
            sendOnlineState()
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setSelfSignature(signature: string): Promise<SelfProfileActionResult> {
        try {
            await bot.setBio(typeof signature === 'string' ? signature : '')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setSelfAvatar(file: Buffer | string): Promise<SelfProfileActionResult> {
        try {
            let uri: string
            if (Buffer.isBuffer(file)) {
                uri = `base64://${file.toString('base64')}`
            } else if (/^(https?:|file:|base64:)\/\//i.test(file)) {
                uri = file
            } else {
                const buf = await fs.promises.readFile(file)
                uri = `base64://${buf.toString('base64')}`
            }
            await bot.setAvatar(uri)
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async appendSystemMessage(roomId: number, message: Message): Promise<void> {
        if (!storage) return
        const room = await storage.getRoom(roomId)
        if (!room) return
        await storage.addMessage(roomId, message)
    },
    logOut() {
        return storage?.close()
    },
    randomDevice(username) {},
    reLogin() {},
    sliderLogin(ticket) {},
    submitSmsCode(smsCode) {},
}

const processMessage = createProcessMessage(adapter)

export default adapter
