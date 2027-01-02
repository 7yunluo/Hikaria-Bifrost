import '../utils/oicqProtocolPatches'
import {
    type FriendGrayTipEventData,
    normalizeImageSummary,
    renderFriendGrayTipForRoom,
    resolveFriendPokeRoomId,
} from '../utils/oicqProtocolPatches'
import type {
    FlashTransferProtocolClient,
    FlashTransferRequest,
    FlashTransferResponse,
} from '@icalingua/types/FlashTransfer'
import { flashTransferRequest as runFlashTransferRequest } from '../utils/flashTransfer'
import MongoStorageProvider from '@icalingua/storage-providers/MongoStorageProvider'
import RedisStorageProvider from '@icalingua/storage-providers/RedisStorageProvider'
import SQLStorageProvider from '@icalingua/storage-providers/SQLStorageProvider'
import {
    applyGroupReaction,
    fetchGroupReactionUsers,
    notifyGroupMessageSave,
    readGroupReactions,
    sendGroupReaction,
} from '@icalingua/storage-providers/MessageReactions'
import { createRecentPrivateMessageDeduplicator } from '@icalingua/storage-providers/MessageId'
import { removeMessagesFromStorage } from '../utils/removeMessagesHelper'
import { createSelfRecallTracker, handleSelfRecalledMessage, isRecalledBySelf } from '../utils/selfRecallHelper'
import BilibiliMiniApp from '@icalingua/types/BilibiliMiniApp'
import IgnoreChatInfo from '@icalingua/types/IgnoreChatInfo'
import LoginForm from '@icalingua/types/LoginForm'
import type Adapter from '@icalingua/types/Adapter'
import Message, {
    MessageReactionRequest,
    MessageReactionUsersRequest,
    MessageReactionUsersResponse,
} from '@icalingua/types/Message'
import MessagePageOptions, { MessagePagination, MessageSearchPagination } from '@icalingua/types/MessagePage'
import { MessageCalendarResponse } from '@icalingua/types/MessageCalendar'
import { normalizeCalendarTzOffsetMinutes } from '@icalingua/storage-providers/MessageCalendar'
import RoamingStamp from '@icalingua/types/RoamingStamp'
import Room, { RoomNotifyMode } from '@icalingua/types/Room'
import SearchableFriend from '@icalingua/types/SearchableFriend'
import SendMessageParams, { type SendMessageAck } from '@icalingua/types/SendMessageParams'
import { buildClaimAck, extractMessageIdFromResult, sendMessageDedup } from '../utils/sendMessageDedup'
import { buildHikariaMiraiSegment } from '../utils/hikariaPrivateProtocol'
import StorageProvider from '@icalingua/types/StorageProvider'
import StructMessageCard from '@icalingua/types/StructMessageCard'
import { faceIdToLottie } from '@icalingua/types/LottieFaceType'
import type { StickerSearchPage } from '@icalingua/types/StickerSearch'
import { FavoriteRequest, FavoriteResponse, FavoriteProtocolClient } from '@icalingua/types/Favorites'
import { SelfProfileActionResult, SelfProfileResponse } from '@icalingua/types/SelfProfile'
import fs from 'fs'
import crypto from 'crypto'
import {
    Client,
    createClient,
    DeviceEventData,
    FakeMessage,
    FriendAddEventData,
    FriendDecreaseEventData,
    FriendIncreaseEventData,
    FriendInfo,
    FriendPokeEventData,
    FriendMessageRefreshEventData,
    FriendRecallEventData,
    GroupAddEventData,
    GroupAdminEventData,
    GroupEssenceEventData,
    GroupInfo,
    GroupInviteEventData,
    GroupMessageEventData,
    GroupMuteEventData,
    GroupPokeEventData,
    GroupReactionEventData,
    GroupRecallEventData,
    GroupSettingEventData,
    GroupSignEventData,
    GroupTitleEventData,
    GroupTransferEventData,
    LoginErrorEventData,
    MemberBaseInfo,
    MemberDecreaseEventData,
    MemberIncreaseEventData,
    MemberInfo,
    MessageElem,
    MessageEventData,
    OfflineEventData,
    jce,
    pb,
    PrivateMessageEventData,
    QrcodeEventData,
    Ret,
    Sendable,
    SliderEventData,
    SyncMessageEventData,
    SyncReadedEventData,
    SyncRemarkEventData,
    LoginAuthEventData,
} from 'oicq-icalingua-plus-plus'
import path from 'path'
import { Socket } from 'socket.io'
import { config, saveUserConfig, userConfig } from '../providers/configManager'
import { broadcast, broadcastDatabaseUpgradeProgress } from '../providers/socketIoProvider'
import { executeMultiKeywordSearch, type MultiKeywordSearchRequest } from '../utils/multiKeywordSearch'
import clients from '../utils/clients'
import createRoom from '../utils/createRoom'
import formatDate from '../utils/formatDate'
import getImageUrlByMd5 from '../utils/getImageUrlByMd5'
import getSysInfo from '../utils/getSysInfo'
import createProcessMessage, { registerSilkDecodeCompleter } from '../utils/processMessage'
import {
    getMediaPartIndex,
    shiftMediaOrdersAfterTextReplacement,
    splitContentByMediaOrder,
} from '../utils/messageMediaOrder'
import sleep from '../utils/sleep'
import { convertLegacyIcalinguaAt, decodeIcalinguaAtName, findIcalinguaAtMarkup } from '../utils/icalinguaAt'
import ChatGroup from '@icalingua/types/ChatGroup'
import SpecialFeature from '@icalingua/types/SpecialFeature'
import formatDuration from '../utils/formatDuration'
import { acquireUploadedFile, isValidUploadHash, releaseUploadedFile } from '../utils/uploadFileManager'
import { uploadGroupFileReliable, uploadPrivateFileReliable } from '../utils/gfsUpload'
import { NTVideoSceneUnavailableError, uploadNTVideo } from '../utils/ntVideoUpload'
import { cleanProfileText } from '../utils/cleanProfileText'
import { inferNotifyMode, normalizeNotifyMode, notifyModeToPriority, priorityToNotifyMode } from '../utils/notifyMode'
import { createQQNotificationSettingsSync, type QQNotificationSyncResult } from '../utils/qqNotificationSync'
import { encodeAudioBufferToSilk } from '../utils/silkEncode'
import {
    OicqBotLifecycle,
    getOicqClientConfigKey,
    getOicqLoginMode,
    isPendingQrCodeValid,
    mergeLoginFormPreservingExisting,
    shouldRecreateOicqBot,
    type OicqEventEntry,
    type OicqLoginMode,
    type PendingOicqLoginState,
} from '../utils/oicqBotLifecycle'
import { createGroupMembersFetcher, normalizeGroupId } from '../utils/groupMembersFetch'
import {
    buildRoomLastMessageFromMessage,
    classifyRawHistoryBatch,
    extractLatestGroupSeq,
    prioritizeSyncTargets,
    runWithDynamicConcurrency,
    shouldSkipGroupHistorySync,
    shouldUpdateRoomLastMessage,
    type Fetch7DaysHistoryOptions,
    type Fetch7DaysHistoryResult,
    type FetchRoomHistoryResult,
    type HistorySyncProgress,
} from '../utils/historySync'
import md5 from 'md5'

let bot: Client
let storage: StorageProvider
let loginForm: LoginForm
let loginError: boolean = false
let pendingLoginState: PendingOicqLoginState | null = null
let lastLoginMode: OicqLoginMode | null = null
let qrFetchStartedAt = 0
const clearPendingLoginState = () => {
    pendingLoginState = null
    qrFetchStartedAt = 0
}
const invokeBotLogin = (targetBot: Client, password?: string) => {
    const handleFailure = (error: unknown) => {
        if (!botLifecycle.isCurrentBot(targetBot)) return
        const msg = error instanceof Error ? error.message : String(error || '登录请求失败')
        console.error('bot.login failed:', error)
        loginError = true
        clearPendingLoginState()
        broadcast('login-error', msg || '登录请求失败')
    }
    try {
        const result = targetBot.login(password) as unknown
        if (result && typeof (result as Promise<unknown>).catch === 'function') {
            void (result as Promise<unknown>).catch(handleFailure)
        }
    } catch (error) {
        handleFailure(error)
    }
}
interface PrivateSendCorrelationMeta {
    clientMsgId?: string
    onSentMessageId?: (messageId: string) => void
}

let _sendPrivateMsg: {
    (user_id: number, message: Sendable, auto_escape?: boolean): Promise<Ret<{ message_id: string }>>
}
let sendPrivateMsgWithEcho:
    | ((
          user_id: number,
          message: MessageElem[] | string,
          auto_escape?: boolean,
          meta?: PrivateSendCorrelationMeta,
      ) => Promise<Ret<{ message_id: string }>>)
    | null = null

const botLifecycle = new OicqBotLifecycle<Client>()
let storageUin: number | null = null
let sendOnlineDataInterval: ReturnType<typeof setInterval> | null = null
let offlineCheckInterval: ReturnType<typeof setInterval> | null = null
let offlineNotifyTimeout: ReturnType<typeof setTimeout> | null = null
const clearSendOnlineDataInterval = () => {
    if (sendOnlineDataInterval) {
        clearInterval(sendOnlineDataInterval)
        sendOnlineDataInterval = null
    }
}
const clearOfflineCheckInterval = () => {
    if (offlineCheckInterval) {
        clearInterval(offlineCheckInterval)
        offlineCheckInterval = null
    }
    if (offlineNotifyTimeout) {
        clearTimeout(offlineNotifyTimeout)
        offlineNotifyTimeout = null
    }
}

let lastReceivedMessageInfo = {
    timestamp: 0,
    id: 0,
}

let isAutoFetching = false
let hasLoggedInOnce = false
let wasOfflineForReconnectSync = false
let lastReconnectSyncAt = 0
let activeBatchSyncPromise: Promise<Fetch7DaysHistoryResult> | null = null
let latestHistorySyncProgress: HistorySyncProgress | null = null
let batchSyncPriorityRoomId: number | undefined
let batchSyncStopRequested = false
const activeRoomFetches = new Map<number, { promise: Promise<FetchRoomHistoryResult>; stopRequested: boolean }>()
const lastCheckedGroupSeq = new Map<number, number>()
const inFlightHistoryMessages = new Map<string, Message>()
const recentPrivateMessageDeduplicator = createRecentPrivateMessageDeduplicator()
const selfRecallTracker = createSelfRecallTracker()

const mapOicqMemberInfo = (raw: MemberInfo): MemberInfo => ({
    ...raw,
    area: cleanProfileText(raw.area),
    sex: cleanProfileText(raw.sex) as MemberInfo['sex'],
})

const getOicqMapSnapshot = (groupId: number): MemberInfo[] => {
    const map = bot?.gml instanceof Map ? bot.gml.get(groupId) : null
    if (!(map instanceof Map)) return []
    const list: MemberInfo[] = []
    for (const member of map.values()) {
        list.push(mapOicqMemberInfo(member))
    }
    return list
}

const groupMembersFetcher = createGroupMembersFetcher<MemberInfo>({
    fetchOnce: async (groupId) => {
        const res = await bot.getGroupMemberList(groupId, true)
        const data = res?.data
        if (!data) return []
        const all: MemberInfo[] = []
        for (const member of data.values()) {
            all.push(mapOicqMemberInfo(member))
        }
        return all
    },
    getExpectedCount: (groupId) => Number(bot?.gl?.get(groupId)?.member_count || 0),
    getFallbackSnapshot: getOicqMapSnapshot,
})

const isValidOicqMessageId = (messageId: unknown): messageId is string => {
    if (typeof messageId !== 'string') return false
    const trimmed = messageId.trim()
    if (!trimmed || /\s/.test(trimmed)) return false
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return false
    const len = Buffer.from(trimmed, 'base64').length
    return len === 17 || len === 21
}

const assertOicqRet = (ret: any, fallbackMessage: string) => {
    if (ret && typeof ret === 'object' && (ret.error || ('retcode' in ret && ret.retcode !== 0 && ret.retcode !== 1))) {
        const rawMessage = typeof ret.error?.message === 'string' ? ret.error.message.trim() : ''
        const message = rawMessage && rawMessage.toLowerCase() !== 'unknown' ? rawMessage : ''
        throw new Error(message || `${fallbackMessage} (${ret.retcode ?? ret.error?.code ?? 'unknown'})`)
    }
}

const sendOnlineState = (target?: Socket) => {
    clients.sendOnlineData(
        {
            online: bot.isOnline(),
            canSearchEmoticons: typeof bot.searchEmoticons === 'function',
            canSetMessageReaction: true,
            nick: bot.nickname,
            uin: bot.uin,
            sysInfo: getSysInfo(),
            bkn: bot.bkn,
        },
        target,
    )
}

// 群成员信息缓存
const MEMBER_CACHE_TTL = 5 * 60 * 1000 // 5分钟
const memberInfoCache = new Map<string, { info: MemberInfo; timestamp: number }>()
const qqNotificationSync = createQQNotificationSettingsSync({
    getBot: () => bot as any,
    jce: jce as any,
    pb: pb as any,
})

const ensureRoomExistsWithNotifyMode = async (
    roomId: number,
    roomName: string,
    options?: { fallbackBlock?: boolean; template?: Room },
): Promise<{ room: Room; created: boolean }> =>
    qqNotificationSync.ensureRoomExists(
        storage,
        roomId,
        () => (options?.template ? { ...options.template } : createRoom(roomId, roomName)),
        { fallbackBlock: options?.fallbackBlock },
    )

const syncQQNotificationSettings = async (): Promise<QQNotificationSyncResult> =>
    qqNotificationSync.syncAllRooms(storage, () => clients.refreshRooms(storage))

const toPbArray = (val: any): any[] => (Array.isArray(val) ? val : val ? [val] : [])

const pbValueToBuffer = (val: any): Buffer => {
    if (Buffer.isBuffer(val)) return val
    if (val && typeof val.toBuffer === 'function') return val.toBuffer()
    if (typeof val === 'string') return Buffer.from(val, 'utf8')
    return Buffer.alloc(0)
}

const parseOidb0xfe1Profile = async (
    uin: number,
): Promise<{ nickname?: string; signature?: string; sex?: string; age?: number; birthday?: string }> => {
    try {
        const body = pb.encode({
            1: uin,
            3: {
                1: [102, 20002, 20009, 20031],
            },
        })
        const rsp = await (bot as any).sendOidbSvcTrpcTcp('OidbSvcTrpcTcp.0xfe1_2', body)
        const fields = rsp?.[1]?.[2]
        if (!fields) return {}

        let nickname = ''
        let signature = ''
        let sex = ''
        let age = 0
        let birthday = ''

        for (const item of toPbArray(fields[1])) {
            const key = Number(item?.[1])
            const val = Number(item?.[2])
            if (key === 20009) {
                if (val === 1) sex = 'male'
                else if (val === 2) sex = 'female'
            }
        }

        for (const item of toPbArray(fields[2])) {
            const key = Number(item?.[1])
            const buf = pbValueToBuffer(item?.[2])
            if (!buf.length) continue
            if (key === 102) {
                signature = cleanProfileText(buf.toString('utf8'))
            } else if (key === 20002) {
                nickname = cleanProfileText(buf.toString('utf8'))
            } else if (key === 20031 && buf.length >= 4) {
                const year = (buf[0] << 8) | buf[1]
                const month = buf[2]
                const day = buf[3]
                if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
                    const currentYear = new Date().getFullYear()
                    if (year >= 1900 && year <= currentYear) {
                        birthday = `${year}年${month}月${day}日`
                        const now = new Date()
                        let calcAge = now.getFullYear() - year
                        if (now.getMonth() + 1 < month || (now.getMonth() + 1 === month && now.getDate() < day)) {
                            calcAge -= 1
                        }
                        if (calcAge > 0 && calcAge < 150) {
                            age = calcAge
                        }
                    } else {
                        birthday = `${month}月${day}日`
                    }
                }
            }
        }

        return { nickname, signature, sex, age, birthday }
    } catch {
        return {}
    }
}

type CookiesDomain =
    | 'tenpay.com'
    | 'docs.qq.com'
    | 'office.qq.com'
    | 'connect.qq.com'
    | 'vip.qq.com'
    | 'mail.qq.com'
    | 'qzone.qq.com'
    | 'gamecenter.qq.com'
    | 'mma.qq.com'
    | 'game.qq.com'
    | 'qqweb.qq.com'
    | 'openmobile.qq.com'
    | 'qun.qq.com'
    | 'ti.qq.com'

const triggerReconnectHistorySync = () => {
    if (!adapter.loggedIn || !bot?.isOnline()) return
    const now = Date.now()
    if (activeBatchSyncPromise || now - lastReconnectSyncAt < 5000) return
    lastReconnectSyncAt = now
    void adapter.fetch7DaysHistory({ reason: 'reconnect' }).catch((error) => console.error('断线重连同步失败:', error))
}

const startOfflineRecoveryWatcher = (notifyOfflineAfterMs?: number) => {
    clearOfflineCheckInterval()
    wasOfflineForReconnectSync = true
    if (notifyOfflineAfterMs && notifyOfflineAfterMs > 0) {
        offlineNotifyTimeout = setTimeout(() => {
            offlineNotifyTimeout = null
            if (bot && botLifecycle.isCurrentBot(bot) && !bot.isOnline()) {
                clients.setOffline('QQ 连接已断开，正在重连…')
            }
        }, notifyOfflineAfterMs)
    }
    offlineCheckInterval = setInterval(() => {
        if (!bot || !botLifecycle.isCurrentBot(bot)) {
            clearOfflineCheckInterval()
            return
        }
        if (bot.isOnline()) {
            clearOfflineCheckInterval()
            const shouldSync = wasOfflineForReconnectSync
            wasOfflineForReconnectSync = false
            clients.setOnline()
            void adapter.sendOnlineData().catch((error) => console.error('重连刷新在线状态失败:', error))
            if (shouldSync) {
                triggerReconnectHistorySync()
            }
        }
    }, 1500)
}

const resolveRoomDisplayName = (roomId: number): string => {
    if (roomId < 0) {
        const group = bot?.gl?.get(-roomId)
        return group?.group_remark || group?.group_name || String(-roomId)
    }
    const friend = bot?.fl?.get(roomId)
    return friend?.remark || friend?.nickname || String(roomId)
}

//region event handlers
const eventHandlers = {
    async onQQMessage(data: MessageEventData | SyncMessageEventData) {
        if (!recentPrivateMessageDeduplicator.claim(data.message_id)) return
        if (data.time !== lastReceivedMessageInfo.timestamp) {
            lastReceivedMessageInfo.timestamp = data.time
            lastReceivedMessageInfo.id = 0
        }
        const now = new Date(data.time * 1000)
        const groupId = (data as GroupMessageEventData).group_id
        const senderId = data.sender.user_id
        let roomId = groupId ? -groupId : data.user_id
        if (await storage.isChatIgnored(roomId)) return
        const isSelfMsg = bot.uin === senderId
        let senderName: string
        if (groupId && (<GroupMessageEventData>data).anonymous)
            senderName = (<GroupMessageEventData>data).anonymous.name
        else if (groupId && isSelfMsg) senderName = 'You'
        else if (groupId) senderName = (data.sender as MemberBaseInfo).card || data.sender.nickname
        else senderName = (data.sender as FriendInfo).remark || data.sender.nickname
        let roomName = 'group_name' in data ? data.group_remark || data.group_name : senderName

        const message: Message = {
            senderId: senderId,
            username: senderName,
            content: '',
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            _id: data.message_id,
            ...readGroupReactions(data),
            role: (data.sender as MemberBaseInfo).role,
            title: groupId && (<GroupMessageEventData>data).anonymous ? '匿名' : (data.sender as MemberBaseInfo).title,
            files: [],
            anonymousId:
                groupId && (<GroupMessageEventData>data).anonymous ? (<GroupMessageEventData>data).anonymous.id : null,
            anonymousflag:
                groupId && (<GroupMessageEventData>data).anonymous
                    ? (<GroupMessageEventData>data).anonymous.flag
                    : null,
            bubble_id: data.bubble_id,
            subid: data.sender['subid'],
        }

        let room = await storage.getRoom(roomId)
        if (!room) {
            if (groupId) {
                const group = bot.gl.get(groupId)
                if (group) {
                    roomName = group.group_remark || group.group_name
                }
            } else if (data.post_type === 'sync') {
                const info = await adapter.getFriendInfo(data.user_id)
                roomName = info.remark || info.nickname
            }
            // create room (即时获取 QQ 原生免打扰/消息提醒设置后再入库与发通知)
            const ensured = await ensureRoomExistsWithNotifyMode(roomId, roomName, {
                fallbackBlock: Boolean(groupId && (data as GroupMessageEventData).block),
            })
            room = ensured.room
        } else {
            if (roomName && !String(room.roomName || '').startsWith(roomName) && data.post_type === 'message') {
                room.roomName = roomName
            }
        }

        //begin process msg
        const lastMessage = {
            content: '',
            timestamp: formatDate('hh:mm', now),
            username: senderName,
            userId: senderId,
        }
        ////process message////
        await processMessage(data.message, message, lastMessage, roomId)

        // 鬼知道服务器改了什么，收到的语言消息有时候没有 url，尝试重新获取
        if (message.content === '[无法处理的语音]undefined') {
            const regetMsg = await adapter.getMsg(data.message_id)
            if (!regetMsg.error && regetMsg.data) {
                message.content = ''
                Object.assign(message, readGroupReactions(regetMsg.data))
                await processMessage(regetMsg.data.message, message, lastMessage, roomId)
            }
        }

        // 自动回复消息作为小通知短暂显示
        if ('auto_reply' in data && data.auto_reply) {
            clients.message(message.content)
            return
        }

        const at = message.at
        if (at) {
            room.at = at
            room.atMessageId = String(message._id)
        }

        if (!room.priority) {
            room.priority = groupId ? 2 : 4
        }

        const isSystemNotice = message.system === true

        //可能要发通知，所以由客户端来决定
        if (!isSystemNotice) {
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
        }

        if (isSelfMsg) {
            room.unreadCount = 0
            room.at = false
        } else if (!isSystemNotice) {
            room.unreadCount++
        }
        if (!room.at) room.atMessageId = null
        // 加上同一秒收到消息的id，防止消息乱序
        room.utime = data.time * 1000 + lastReceivedMessageInfo.id
        room.lastMessage = lastMessage
        message.time = data.time * 1000 + lastReceivedMessageInfo.id
        lastReceivedMessageInfo.id++
        if (await storage.isChatIgnored(senderId)) message.hide = true
        clients.addMessage(room.roomId, message)
        await storage.updateRoom(roomId, room)
        clients.updateRoom(room)
        const saveMessage = storage.addMessage(roomId, message)
        if ('group_id' in data && data.group_id && data.seqid)
            notifyGroupMessageSave(storage, data.group_id, data.seqid, saveMessage).catch((error) =>
                console.error(error),
            )
        if (config.custom && data.post_type === 'message') {
            try {
                require('../custom').onMessage(data, bot, { storage, ui: clients })
            } catch (e) {
                clients.messageError('自定义插件出错')
                console.error(e)
            }
        }
    },
    async onQQMessageRefresh({ message: data }: FriendMessageRefreshEventData) {
        try {
            const roomId = data.user_id
            if (await storage.isChatIgnored(roomId)) return
            const existing = await storage.getMessage(roomId, data.message_id)
            if (!existing) return

            const messageId = String(existing._id)
            const message: Message = {
                ...existing,
                content: '',
                markdown: false,
                files: [],
                file: null,
                button_rows: [],
                mirai: undefined,
            }
            await processMessage(data.message, message, {}, roomId)
            const { content, markdown, files, file, button_rows, mirai } = message
            const patch = { content, markdown, files, file, button_rows, mirai }
            await storage.updateMessage(roomId, messageId, patch)
            clients.renewMessage(roomId, messageId, patch)
        } catch (error) {
            console.error(error)
        }
    },
    async friendRecall(data: FriendRecallEventData) {
        const roomId = data.user_id
        if (isRecalledBySelf({ selfUin: bot.uin, operatorId: data.operator_id })) {
            await handleSelfRecalledMessage(storage, roomId, data.message_id, selfRecallTracker, {
                selfUin: bot.uin,
            })
            return
        }
        const recallInfo = {
            time: Date.now(),
            operator_id: String(data.operator_id),
        }
        //clients.deleteMessage(data.message_id)
        clients.renewMessage(roomId, data.message_id, {
            deleted: true,
            reveal: false,
            recallInfo: JSON.stringify(recallInfo),
        })
        storage.updateMessage(roomId, data.message_id, {
            deleted: true,
            reveal: false,
            recallInfo: JSON.stringify(recallInfo),
        })
    },
    async groupRecall(data: GroupRecallEventData) {
        const roomId = -data.group_id
        if (isRecalledBySelf({ selfUin: bot.uin, operatorId: data.operator_id })) {
            const member = bot.gml instanceof Map ? bot.gml.get(data.group_id)?.get(data.user_id) : null
            const fallbackUsername = member ? member.card || member.nickname || '' : ''
            await handleSelfRecalledMessage(storage, roomId, data.message_id, selfRecallTracker, {
                selfUin: bot.uin,
                fallbackSenderId: data.user_id,
                fallbackUsername,
            })
            return
        }
        const operator = (await bot.getGroupMemberInfo(data.group_id, data.operator_id)).data
        const recallInfo = {
            time: Date.now(),
            operator_id: String(data.operator_id),
        }
        if (operator) {
            recallInfo.operator_id = `${operator.card || operator.nickname}(${data.operator_id})`
        }
        //clients.deleteMessage(data.message_id)
        clients.renewMessage(roomId, data.message_id, {
            deleted: true,
            reveal: false,
            recallInfo: JSON.stringify(recallInfo),
        })
        storage.updateMessage(roomId, data.message_id, {
            deleted: true,
            reveal: false,
            recallInfo: JSON.stringify(recallInfo),
        })
    },
    groupReaction(data: GroupReactionEventData) {
        applyGroupReaction(storage, bot.uin, data, clients.renewMessage, (id) => bot.getMsg(id)).catch((error) =>
            console.error(error),
        )
    },
    online() {
        clearOfflineCheckInterval()
        const shouldSync = wasOfflineForReconnectSync
        wasOfflineForReconnectSync = false
        clients.setOnline()
        if (adapter.loggedIn) {
            void adapter.sendOnlineData().catch((error) => console.error('上线刷新状态失败:', error))
            if (shouldSync && hasLoggedInOnce) {
                triggerReconnectHistorySync()
            }
        }
    },
    onOffline(data: OfflineEventData) {
        clients.setOffline(data.message)
        startOfflineRecoveryWatcher()
    },
    onInternalOffline() {
        if (!adapter.loggedIn || !bot || !botLifecycle.isCurrentBot(bot)) return
        if (offlineCheckInterval) return
        startOfflineRecoveryWatcher(4000)
    },
    async friendPoke(data: FriendPokeEventData) {
        const action = typeof data?.action === 'string' ? data.action.trim() : ''
        if (!action) return
        const roomId = resolveFriendPokeRoomId(data, bot.uin)
        if (!roomId || (await storage.isChatIgnored(roomId))) return
        const room = await storage.getRoom(roomId)
        if (room) {
            const eventTimeMs = Number(data.time) > 0 ? Number(data.time) * 1000 : Date.now()
            const eventDate = new Date(eventTimeMs)
            room.utime = Math.max(Number(room.utime || 0), eventTimeMs)
            let msg = ''
            if (data.operator_id != bot.uin) msg += room.roomName
            else msg += '你'
            msg += action
            if (data.operator_id == data.target_id) msg += '自己'
            else if (data.target_id != bot.uin) msg += room.roomName
            else msg += '你'
            if (data.suffix) msg += data.suffix
            room.lastMessage = {
                content: msg,
                username: null,
                timestamp: formatDate('hh:mm', eventDate),
                userId: data.operator_id,
            }
            const message: Message = {
                username: '',
                content: msg,
                senderId: data.operator_id,
                timestamp: formatDate('hh:mm:ss', eventDate),
                date: formatDate('yyyy/MM/dd', eventDate),
                _id: `poke-${eventTimeMs}-${roomId}-${data.operator_id}-${data.target_id}`,
                system: true,
                time: eventTimeMs,
                files: [],
            }
            clients.addMessage(roomId, message)
            clients.updateRoom(room)
            storage.updateRoom(room.roomId, room)
            storage.addMessage(roomId, message)
        }
    },
    async friendGrayTip(data: FriendGrayTipEventData) {
        if (!bot) return
        const roomId = Number(data?.user_id || 0)
        if (!roomId || (await storage.isChatIgnored(roomId))) return
        const room = await storage.getRoom(roomId)
        if (!room) return
        const content = renderFriendGrayTipForRoom(data, {
            selfUin: bot.uin,
            selfUid: (bot as any).uid,
            peerUin: roomId,
            peerName: room.roomName,
            resolveUinName: (uin, fallbackName) => {
                if (uin === roomId && room.roomName) return room.roomName
                const friend = bot.fl?.get?.(uin)
                if (friend) return friend.remark || friend.nickname || fallbackName || String(uin)
                const stranger = bot.sl?.get?.(uin)
                if (stranger) return stranger.nickname || fallbackName || String(uin)
                return fallbackName || String(uin)
            },
            resolveUidToUin: (uid) => (bot as any).uid2uin_map?.get?.(uid),
        })
        if (!content) return
        const eventTimeMs = Number(data.time) > 0 ? Number(data.time) * 1000 : Date.now()
        const eventDate = new Date(eventTimeMs)
        const messageId = data.tips_seq_id
            ? `notice-graytip-${roomId}-${data.tips_seq_id}`
            : `notice-graytip-${eventTimeMs}-${roomId}-${data.busi_type || 0}-${data.busi_id || 0}-${data.templ_id || 0}-${data.random || 0}`
        if (data.tips_seq_id) {
            try {
                const existing = await storage.getMessage(roomId, messageId)
                if (existing) return
            } catch {
                // ignore storage dedup lookup failure
            }
        }
        const prevUtime = Number(room.utime || 0)
        if (eventTimeMs >= prevUtime) {
            room.utime = eventTimeMs
            room.lastMessage = {
                content,
                username: null,
                timestamp: formatDate('hh:mm', eventDate),
                userId: roomId,
            }
        }
        const message: Message = {
            username: '',
            content,
            senderId: 10000,
            timestamp: formatDate('hh:mm:ss', eventDate),
            date: formatDate('yyyy/MM/dd', eventDate),
            _id: messageId,
            system: true,
            time: eventTimeMs,
            files: [],
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(room.roomId, room)
        storage.addMessage(roomId, message)
    },
    async groupPoke(data: GroupPokeEventData) {
        const action = typeof data?.action === 'string' ? data.action.trim() : ''
        if (!action) return
        if (await storage.isChatIgnored(-data.group_id)) return
        const room = await storage.getRoom(-data.group_id)
        if (room) {
            room.utime = data.time * 1000
            const operatorObj = (await bot.getGroupMemberInfo(data.group_id, data.operator_id, false)).data
            const operator = operatorObj
                ? operatorObj.card
                    ? operatorObj.card
                    : operatorObj.nickname
                : data.operator_id
            const userObj = (await bot.getGroupMemberInfo(data.group_id, data.user_id, false)).data
            const user = userObj ? (userObj.card ? userObj.card : userObj.nickname) : data.user_id
            let msg = ''
            if (data.operator_id !== bot.uin) msg += operator
            else msg += '你'
            msg += action
            if (data.user_id !== bot.uin) msg += user
            else if (data.operator_id === bot.uin) msg += '自己'
            else msg += '你'
            if (data.suffix) msg += data.suffix
            room.lastMessage = {
                content: msg,
                username: null,
                timestamp: formatDate('hh:mm'),
                userId: data.operator_id,
            }
            const message: Message = {
                username: '',
                content: msg,
                senderId: data.operator_id,
                timestamp: formatDate('hh:mm:ss'),
                date: formatDate('yyyy/MM/dd'),
                _id: `poke-${data.time * 1000}-${data.group_id}-${data.user_id}`,
                system: true,
                time: data.time * 1000,
                files: [],
            }
            clients.addMessage(room.roomId, message)
            clients.updateRoom(room)
            storage.updateRoom(room.roomId, room)
            storage.addMessage(room.roomId, message)
        }
    },
    async groupSign(data: GroupSignEventData) {
        console.log(data)
        if (await storage.isChatIgnored(-data.group_id)) return
        const room = await storage.getRoom(-data.group_id)
        if (room) {
            room.utime = data.time * 1000
            let msg = `${data.nickname} (${data.user_id}) ${data.sign_text}`
            room.lastMessage = {
                content: msg,
                username: null,
                timestamp: formatDate('hh:mm'),
                userId: data.user_id,
            }
            const message: Message = {
                username: '',
                content: msg,
                senderId: data.user_id,
                timestamp: formatDate('hh:mm:ss'),
                date: formatDate('yyyy/MM/dd'),
                _id: `sign-${data.time * 1000}-${data.group_id}-${data.user_id}`,
                system: true,
                time: data.time * 1000,
                files: [],
            }
            clients.addMessage(room.roomId, message)
            clients.updateRoom(room)
            storage.updateRoom(room.roomId, room)
            storage.addMessage(room.roomId, message)
        }
    },
    async groupEssence(data: GroupEssenceEventData) {
        console.log(data)
        if (await storage.isChatIgnored(-data.group_id)) return
        const room = await storage.getRoom(-data.group_id)
        if (room) {
            room.utime = data.time * 1000
            let msg = `${data.user_name} (${data.user_id}) 的消息被 ${data.operator_name} (${data.operator_id}) ${
                data.add ? '设为' : '移出'
            }精华消息`
            room.lastMessage = {
                content: msg,
                username: null,
                timestamp: formatDate('hh:mm'),
                userId: data.user_id,
            }
            const message: Message = {
                username: '',
                content: msg,
                senderId: 10000,
                timestamp: formatDate('hh:mm:ss'),
                date: formatDate('yyyy/MM/dd'),
                _id: `essence-${data.time * 1000}-${data.group_id}-${data.user_id}-${data.seq}`,
                system: true,
                time: data.time * 1000,
                files: [],
            }
            clients.addMessage(room.roomId, message)
            clients.updateRoom(room)
            storage.updateRoom(room.roomId, room)
            storage.addMessage(room.roomId, message)
        }
    },
    async groupMemberIncrease(data: MemberIncreaseEventData) {
        const now = new Date(data.time * 1000)
        const groupId = data.group_id
        const senderId = data.user_id
        const roomId = -groupId
        if (await storage.isChatIgnored(roomId)) return
        const message: Message = {
            _id: `${now.getTime()}-${groupId}-${senderId}`,
            content: `${data.nickname} (${data.user_id}) 加入了本群`,
            username: data.nickname,
            senderId,
            time: data.time * 1000,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (!room) {
            const group = bot.gl.get(groupId)
            let roomName = groupId.toString()
            if (group && (group.group_remark || group.group_name)) {
                roomName = group.group_remark || group.group_name
            }
            // create room
            room = (await ensureRoomExistsWithNotifyMode(roomId, roomName)).room
        }
        room.utime = data.time * 1000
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
    },
    async groupMemberDecrease(data: MemberDecreaseEventData) {
        const now = new Date(data.time * 1000)
        const groupId = data.group_id
        const senderId = data.user_id
        const operator = (await bot.getGroupMemberInfo(groupId, data.operator_id)).data
        let roomId = -groupId
        if (await storage.isChatIgnored(roomId)) return
        const message: Message = {
            _id: `${now.getTime()}-${groupId}-${senderId}`,
            content: data.dismiss
                ? '群解散了'
                : (data.member ? (data.member.card ? data.member.card : data.member.nickname) : data.user_id) +
                  (data.operator_id === data.user_id
                      ? ` (${data.user_id}) 离开了本群`
                      : ` (${data.user_id}) 被 ${
                            operator ? (operator.card ? operator.card : operator.nickname) : data.operator_id
                        } (${data.operator_id}) 踢了`),
            username: data.member
                ? data.member.card
                    ? data.member.card
                    : data.member.nickname
                : data.user_id.toString(),
            senderId: data.operator_id,
            time: data.time * 1000,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (!room) {
            const group = bot.gl.get(groupId)
            let roomName = groupId.toString()
            if (group && (group.group_remark || group.group_name)) {
                roomName = group.group_remark || group.group_name
            }
            // create room
            room = (await ensureRoomExistsWithNotifyMode(roomId, roomName)).room
        }
        room.utime = data.time * 1000
        room.lastMessage = {
            content: message.content,
            username: '',
            timestamp: formatDate('hh:mm', now),
            userId: data.operator_id,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    },
    async groupMute(data: GroupMuteEventData) {
        console.log(data)
        const roomId = -data.group_id
        if (await storage.isChatIgnored(roomId)) return
        const now = new Date(data.time * 1000)
        const operator = (await bot.getGroupMemberInfo(data.group_id, data.operator_id)).data
        let mutedUserName: string
        let muteAll = false
        if (data.user_id === 0) muteAll = true
        else if (data.user_id === 80000000) mutedUserName = data.nickname
        else {
            const mutedUser = (await bot.getGroupMemberInfo(data.group_id, data.user_id)).data
            mutedUserName = mutedUser ? mutedUser.card || mutedUser.nickname : data.user_id.toString()
        }
        let content = `${operator ? operator.card || operator.nickname : data.operator_id}(${data.operator_id}) `
        if (muteAll && data.duration > 0) content += '开启了全员禁言'
        else if (muteAll) content += '关闭了全员禁言'
        else if (data.duration === 0) content += `将 ${mutedUserName}(${data.user_id}) 解除禁言`
        else content += `禁言 ${mutedUserName}(${data.user_id}) ${formatDuration(data.duration)}`
        const message: Message = {
            _id: `mute-${now.getTime()}-${data.user_id}-${data.operator_id}`,
            content,
            username: operator ? operator.card || operator.nickname : data.operator_id.toString(),
            senderId: data.operator_id,
            time: data.time * 1000,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (!room) {
            const group = bot.gl.get(data.group_id)
            let roomName = data.group_id.toString()
            if (group && (group.group_remark || group.group_name)) {
                roomName = group.group_remark || group.group_name
            }
            // create room
            room = (await ensureRoomExistsWithNotifyMode(roomId, roomName)).room
        }
        room.utime = data.time * 1000
        room.lastMessage = {
            content: message.content,
            username: '',
            timestamp: formatDate('hh:mm', now),
            userId: data.operator_id,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    },
    async groupSetting(data: GroupSettingEventData) {
        console.log(data)
        const roomId = -data.group_id
        if (await storage.isChatIgnored(roomId)) return
        const enableMap = new Map<string, string>([
            ['enable_guest', '游客查看消息'],
            ['enable_anonymous', '群内匿名聊天'],
            ['enable_upload_album', '群员上传相册'],
            ['enable_upload_file', '群员上传文件'],
            ['enable_temp_chat', '群内临时会话'],
            ['enable_new_group', '群员发起新群'],
            ['enable_show_honor', '显示群员荣誉'],
            ['enable_show_level', '显示群员等级'],
            ['enable_show_title', '显示群员头衔'],
            ['enable_confess', '群内坦白说'],
        ])
        const now = new Date(data.time * 1000)
        const enableKeys = Object.keys(data).filter((key) => enableMap.has(key))
        let content = '管理员修改了群设置:'
        if (data.user_id) {
            try {
                const operator = (await bot.getGroupMemberInfo(data.group_id, data.user_id)).data
                content = `${operator ? operator.card || operator.nickname : data.user_id}(${
                    data.user_id
                }) 修改了群设置:`
            } catch (e) {}
        }
        let keys = ''
        for (const key of enableKeys) {
            content += ` ${data[key] ? '允许' : '禁止'}${enableMap.get(key)}`
            keys += key
        }
        if (data.avatar) {
            content += ' 群头像已变更'
        }
        const message: Message = {
            _id: `setting-${now.getTime()}-${data.group_id}-${keys}`,
            content,
            username: '群系统信息',
            senderId: 10000,
            time: data.time * 1000,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        const group = bot.gl.get(data.group_id)
        if (!room) {
            let roomName = data.group_id.toString()
            if (group && (group.group_remark || group.group_name)) {
                roomName = group.group_remark || group.group_name
            }
            // create room
            room = (await ensureRoomExistsWithNotifyMode(roomId, roomName)).room
        }
        if (data.group_name && data.group_name !== room.roomName) {
            room.roomName = (group && group.group_remark) || data.group_name
            message.content += ` 群名变更为 ${data.group_name}`
        } else if (data.group_name && data.group_name === room.roomName) return
        room.utime = data.time * 1000
        room.lastMessage = {
            content: message.content,
            username: '',
            timestamp: formatDate('hh:mm', now),
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    },
    async groupTitle(data: GroupTitleEventData) {
        console.log(data)
        const roomId = -data.group_id
        if (await storage.isChatIgnored(roomId)) return
        const now = new Date(data.time * 1000)
        let content = `恭喜 ${data.nickname}(${data.user_id}) 获得群主授予的 ${data.title} 头衔`
        const message: Message = {
            _id: `title-${now.getTime()}-${data.group_id}-${data.user_id}`,
            content,
            username: '群系统信息',
            senderId: 10000,
            time: data.time * 1000,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (!room) {
            const group = bot.gl.get(data.group_id)
            let roomName = data.group_id.toString()
            if (group && (group.group_remark || group.group_name)) {
                roomName = group.group_remark || group.group_name
            }
            // create room
            room = (await ensureRoomExistsWithNotifyMode(roomId, roomName)).room
        }
        room.utime = data.time * 1000
        room.lastMessage = {
            content: message.content,
            username: '',
            timestamp: formatDate('hh:mm', now),
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    },
    async groupAdmin(data: GroupAdminEventData) {
        console.log(data)
        const roomId = -data.group_id
        if (await storage.isChatIgnored(roomId)) return
        const now = new Date(data.time * 1000)
        const newAdmin = (await bot.getGroupMemberInfo(data.group_id, data.user_id)).data
        let content = data.set
            ? `群主设置 ${newAdmin ? newAdmin.card || newAdmin.nickname : data.user_id} 为管理员`
            : `群主取消了 ${newAdmin ? newAdmin.card || newAdmin.nickname : data.user_id} 的管理员资格`
        const message: Message = {
            _id: `admin-${now.getTime()}-${data.group_id}-${data.user_id}`,
            content,
            username: '群系统信息',
            senderId: 10000,
            time: data.time * 1000,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (!room) {
            const group = bot.gl.get(data.group_id)
            let roomName = data.group_id.toString()
            if (group && (group.group_remark || group.group_name)) {
                roomName = group.group_remark || group.group_name
            }
            // create room
            room = (await ensureRoomExistsWithNotifyMode(roomId, roomName)).room
        }
        room.utime = data.time * 1000
        room.lastMessage = {
            content: message.content,
            username: '',
            timestamp: formatDate('hh:mm', now),
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    },
    async groupTransfer(data: GroupTransferEventData) {
        console.log(data)
        const roomId = -data.group_id
        if (await storage.isChatIgnored(roomId)) return
        const now = new Date(data.time * 1000)
        const operator = (await bot.getGroupMemberInfo(data.group_id, data.operator_id)).data
        const transferredUser = (await bot.getGroupMemberInfo(data.group_id, data.user_id)).data
        let content = `${operator ? operator.card || operator.nickname : data.operator_id}(${
            data.operator_id
        }) 将群转让给了 ${transferredUser ? transferredUser.card || transferredUser.nickname : data.user_id}(${
            data.user_id
        })`
        const message: Message = {
            _id: `transfer-${now.getTime()}-${data.user_id}-${data.operator_id}`,
            content,
            username: operator ? operator.card || operator.nickname : data.operator_id.toString(),
            senderId: data.operator_id,
            time: data.time * 1000,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (!room) {
            const group = bot.gl.get(data.group_id)
            let roomName = data.group_id.toString()
            if (group && (group.group_remark || group.group_name)) {
                roomName = group.group_remark || group.group_name
            }
            // create room
            room = (await ensureRoomExistsWithNotifyMode(roomId, roomName)).room
        }
        room.utime = data.time * 1000
        room.lastMessage = {
            content: message.content,
            username: '',
            timestamp: formatDate('hh:mm', now),
            userId: data.operator_id,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    },
    async requestAdd(data: FriendAddEventData | GroupAddEventData | GroupInviteEventData) {
        //console.log(data)
        clients.sendAddRequest(data)
    },
    async syncRead(data: SyncReadedEventData) {
        const roomId = data.sub_type === 'group' ? -data.group_id : data.user_id
        await clients.clearRoomUnread(storage, roomId)
    },
    async syncRemark(data: SyncRemarkEventData) {
        if (data.sub_type === 'group') {
            const roomId = -data.group_id
            const room = await storage.getRoom(roomId)
            if (room) {
                room.roomName = data.remark || bot.gl.get(data.group_id).group_name
                clients.updateRoom(room)
                storage.updateRoom(roomId, room)
            }
        } else {
            const roomId = data.user_id
            const room = await storage.getRoom(roomId)
            if (room) {
                room.roomName = data.remark || bot.fl.get(data.user_id).nickname
                clients.updateRoom(room)
                storage.updateRoom(roomId, room)
            }
        }
    },
    //TODO 这里应该有好多重复代码的说，应该可以合并一下
    async friendIncrease(data: FriendIncreaseEventData) {
        const now = new Date(data.time * 1000)
        const senderId = data.user_id
        const roomId = senderId
        if (!roomId) return
        const roomName = data.nickname
        const message: Message = {
            _id: `${now.getTime()}-${senderId}-friendIncrease`,
            content: '你们成为了好友',
            username: data.nickname,
            senderId,
            time: data.time * 1000,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (!room) {
            // create room
            room = (await ensureRoomExistsWithNotifyMode(roomId, roomName)).room
        }
        room.utime = data.time * 1000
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
    },
    async friendDecrease(data: FriendDecreaseEventData) {
        const now = new Date(data.time * 1000)
        const senderId = data.user_id
        const roomId = senderId
        if (!roomId) return
        const roomName = data.nickname
        const message: Message = {
            _id: `${now.getTime()}-${senderId}-friendIncrease`,
            content: '好友已删除',
            username: data.nickname,
            senderId,
            time: data.time * 1000,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (!room) {
            // create room
            room = (await ensureRoomExistsWithNotifyMode(roomId, roomName)).room
        }
        room.utime = data.time * 1000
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
    },
}
let initializingStorage = false
const loginHandlers = {
    async onSucceed(targetBot: Client = bot) {
        if (!botLifecycle.isCurrentBot(targetBot)) return
        if (initializingStorage) return
        const targetUin = Number(loginForm.username)
        if (!storage || storageUin !== targetUin) {
            initializingStorage = true
            try {
                if (storage && storageUin !== null && storageUin !== targetUin) {
                    qqNotificationSync.clear()
                    await storage.close().catch(console.error)
                }
                await initStorage()
                storageUin = targetUin
            } finally {
                initializingStorage = false
            }
        }
        if (!botLifecycle.isCurrentBot(targetBot)) return
        clearPendingLoginState()
        lastLoginMode = null
        if (!botLifecycle.ensureEventHandlersAttached(targetBot, getEventHandlerEntries())) {
            return
        }
        clearOfflineCheckInterval()
        if (!adapter.loggedIn) {
            adapter.loggedIn = true
            if (!sendOnlineDataInterval) {
                sendOnlineDataInterval = setInterval(
                    () => void adapter.sendOnlineData().catch(console.error),
                    1000 * 60,
                )
            }
        }
        userConfig.account = loginForm
        saveUserConfig()
        console.log('上线成功')
        void adapter.sendOnlineData().catch((error) => console.error('发送上线数据失败:', error))
        // 默认关闭自动全量同步，避免每次重连覆写用户本地已有会话的通知配置；
        // 但始终预热通知设置缓存，确保新群聊/私聊首次出现时能即时同步 QQ 原生免打扰设置
        if (config.autoSyncNotificationSettings === true) {
            void syncQQNotificationSettings()
        } else {
            void qqNotificationSync.warmCaches().catch((error) => console.warn('预热 QQ 通知设置缓存失败:', error))
        }
        if (loginForm.onlineStatus) {
            void targetBot
                .setOnlineStatus(loginForm.onlineStatus)
                .catch((error) => console.error('设置在线状态失败:', error))
        }

        await sleep(600)
        if (!botLifecycle.isCurrentBot(targetBot)) return
        const reason = hasLoggedInOnce ? 'reconnect' : 'startup'
        hasLoggedInOnce = true
        lastReconnectSyncAt = Date.now()
        wasOfflineForReconnectSync = false
        await adapter.fetch7DaysHistory({ reason })
    },
    verify(data: DeviceEventData) {
        console.log(data)
        pendingLoginState = {
            type: 'device',
            data,
            uin: bot?.uin || Number(loginForm?.username) || 0,
            createdAt: Date.now(),
        }
        broadcast('login-smsCodeVerify', data)
    },
    auth(data: LoginAuthEventData) {
        console.log(data)
        pendingLoginState = {
            type: 'auth',
            data,
            uin: bot?.uin || Number(loginForm?.username) || 0,
            createdAt: Date.now(),
        }
        broadcast('login-verify', data)
    },
    qrcode(data: QrcodeEventData) {
        const rawImage: unknown = data?.image
        const buf = Buffer.isBuffer(rawImage) ? rawImage : rawImage instanceof Uint8Array ? Buffer.from(rawImage) : null
        if (!buf || buf.length === 0) {
            console.error('qrcode event received empty or invalid image:', rawImage)
            loginError = true
            clearPendingLoginState()
            broadcast('login-error', '获取二维码图片失败，请重试')
            return
        }
        const url = 'data:image/png;base64,' + buf.toString('base64')
        pendingLoginState = {
            type: 'qrcode',
            url,
            uin: bot?.uin || Number(loginForm?.username) || 0,
            createdAt: Date.now(),
        }
        broadcast('login-qrcodeLogin', url)
    },
    slider(data: SliderEventData) {
        if (data?.url) {
            pendingLoginState = {
                type: 'slider',
                url: data.url,
                uin: bot?.uin || Number(loginForm?.username) || 0,
                createdAt: Date.now(),
            }
        }
        broadcast('login-slider', data.url)
    },
    onErr(data: LoginErrorEventData) {
        clearPendingLoginState()
        broadcast('login-error', data.message + ` (${data.code})`)
        loginError = true
    },
}
//endregion
//region utility functions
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
        storage.getAllRooms().then((e) => {
            e.forEach((e) => {
                //更新群的名称
                if (e.roomId > -1) return
                const group = bot.gl.get(-e.roomId)
                if (group && (group.group_remark || group.group_name) !== e.roomName) {
                    storage.updateRoom(e.roomId, { roomName: group.group_remark || group.group_name })
                }
            })
        })
    } catch (err) {
        console.log(err)
        console.log('无法连接数据库')
        broadcast('fatal', '无法连接数据库')
        process.exit(2)
    }
}
const getEventHandlerEntries = (): OicqEventEntry[] => [
    ['message', eventHandlers.onQQMessage],
    ['notice.friend.message_refresh', eventHandlers.onQQMessageRefresh],
    ['sync.message', eventHandlers.onQQMessage],
    ['notice.friend.recall', eventHandlers.friendRecall],
    ['notice.group.recall', eventHandlers.groupRecall],
    ['notice.group.reaction', eventHandlers.groupReaction],
    ['system.online', eventHandlers.online],
    ['system.offline', eventHandlers.onOffline],
    ['internal.offline', eventHandlers.onInternalOffline],
    ['notice.friend.poke', eventHandlers.friendPoke],
    ['notice.friend.gray_tip', eventHandlers.friendGrayTip],
    ['notice.group.poke', eventHandlers.groupPoke],
    ['notice.group.sign', eventHandlers.groupSign],
    ['notice.group.essence', eventHandlers.groupEssence],
    ['notice.group.increase', eventHandlers.groupMemberIncrease],
    ['notice.group.decrease', eventHandlers.groupMemberDecrease],
    ['notice.group.ban', eventHandlers.groupMute],
    ['notice.group.setting', eventHandlers.groupSetting],
    ['notice.group.title', eventHandlers.groupTitle],
    ['notice.group.admin', eventHandlers.groupAdmin],
    ['notice.group.transfer', eventHandlers.groupTransfer],
    ['notice.friend.increase', eventHandlers.friendIncrease],
    ['notice.friend.decrease', eventHandlers.friendDecrease],
    ['request.friend.add', eventHandlers.requestAdd],
    ['request.group.invite', eventHandlers.requestAdd],
    ['request.group.add', eventHandlers.requestAdd],
    ['sync.readed', eventHandlers.syncRead],
    ['sync.remark', eventHandlers.syncRemark],
]
const getLoginHandlerEntries = (targetBot: Client): OicqEventEntry[] => [
    ['system.online', () => void loginHandlers.onSucceed(targetBot)],
    ['system.login.slider', loginHandlers.slider],
    ['system.login.error', loginHandlers.onErr],
    ['system.login.device', loginHandlers.verify],
    ['system.login.qrcode', loginHandlers.qrcode],
    ['system.login.auth', loginHandlers.auth],
]
//endregion

const replaceRkey = async (url: string): Promise<string> => {
    if (!url) return url
    if (
        !url.startsWith('https://multimedia.nt.qq.com.cn/download') &&
        !url.startsWith('https://gchat.qpic.cn/download')
    ) {
        return url
    }

    try {
        const u = new URL(url)
        switch (u.searchParams.get('appid')) {
            case '1406': // private
            case '1407': // group
                const ntPicURL = await bot.getNTPicURLbyFileid(u.searchParams.get('fileid'))
                if (!ntPicURL.error && ntPicURL.data) {
                    return ntPicURL.data
                }
            default:
                return url
        }
    } catch (e) {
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

// 历史页一次可能包含多张 NT 图片；并发处理但限制凭据刷新请求，避免 Promise.all 瞬间打满 QQ 接口。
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
    const list = messages ?? (await storage.fetchMessages(roomId, {}, 10)) ?? []
    for (let i = list.length - 1; i >= 0; i--) {
        const id = list[i]?._id
        if (typeof id === 'string') {
            adapter.reportRead(id)
            return
        }
    }
}

const adapter = {
    isMessageSearchIndexReady: () => storage?.isMessageSearchIndexReady?.() === true,
    validateMessageSearchIndex: () => storage?.validateMessageSearchIndex?.() || Promise.resolve(),
    migrateLegacyAtMessages: () => storage?.migrateLegacyAtMessages?.() || Promise.resolve(),
    loggedIn: false,
    disabledFeatures: [] as SpecialFeature[],
    async getMsgNewURL(id: string, resolve): Promise<string> {
        const history = await adapter.getMsg(id)
        if (history.error) {
            console.log(history.error)
            resolve('error')
            return
        }
        const data = history.data
        if (data) {
            const message: Message = {
                senderId: data.sender.user_id,
                username: data.sender.nickname,
                content: '',
                timestamp: formatDate('hh:mm:ss', new Date(data.time * 1000)),
                date: formatDate('yyyy/MM/dd', new Date(data.time * 1000)),
                _id: id,
                time: data.time * 1000,
                files: [],
                bubble_id: data.bubble_id,
            }
            await processMessage(data.message, message, {})
            const resolvedUrl = message.file?.url || message.files?.[0]?.url
            if (resolvedUrl) {
                resolve(resolvedUrl)
                return
            }
        }
        resolve('error')
        return
    },
    async getNTPicURLbyFileid(fileId: string, appid: string, resolve): Promise<string> {
        if (appid === '1413' || appid === '1415') {
            resolve('')
            return
        }
        try {
            const res = await bot.getNTPicURLbyFileid(fileId)
            if (!res.error && res.data) {
                resolve(res.data)
                return
            }
            resolve('')
        } catch (e) {
            console.error(e)
            resolve('')
        }
    },
    getFriend(uin: number, resolve: (friend: FriendInfo) => any) {
        resolve(bot.fl.get(uin))
    },
    getGroup(gin: number, resolve: (group: GroupInfo) => any) {
        resolve(bot.gl.get(gin))
    },
    async setGroupKick(gin: number, uin: number, rejectAddRequest = false): Promise<{ ok: boolean; error?: string }> {
        try {
            const ret: any = await bot.setGroupKick(gin, uin, Boolean(rejectAddRequest))
            assertOicqRet(ret, '移出群成员失败')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupLeave(gin: number, isDismiss = false): Promise<{ ok: boolean; error?: string }> {
        try {
            const ret: any = await bot.setGroupLeave(gin, Boolean(isDismiss))
            assertOicqRet(ret, '退群/解散失败')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupBan(gin: number, uin: number, duration = 0): Promise<{ ok: boolean; error?: string }> {
        try {
            const ret: any =
                uin === 0 ? await bot.setGroupWholeBan(gin, duration > 0) : await bot.setGroupBan(gin, uin, duration)
            assertOicqRet(ret, '禁言操作失败')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupCard(gin: number, uin: number, card: string): Promise<{ ok: boolean; error?: string }> {
        try {
            const ret: any = await bot.setGroupCard(gin, uin, typeof card === 'string' ? card : '')
            assertOicqRet(ret, '修改群名片失败')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupAdmin(gin: number, uin: number, enable: boolean): Promise<{ ok: boolean; error?: string }> {
        try {
            const client = bot as any
            if (typeof client.setGroupAdmin !== 'function') {
                return { ok: false, error: '当前协议库不支持设置管理员' }
            }
            const ret: any = await client.setGroupAdmin(gin, uin, Boolean(enable))
            assertOicqRet(ret, '设置管理员失败')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupSpecialTitle(
        gin: number,
        uin: number,
        title: string,
        duration = -1,
    ): Promise<{ ok: boolean; error?: string }> {
        try {
            const client = bot as any
            if (typeof client.setGroupSpecialTitle !== 'function') {
                return { ok: false, error: '当前协议库不支持设置群专属头衔' }
            }
            const ret: any = await client.setGroupSpecialTitle(
                gin,
                uin,
                typeof title === 'string' ? title : '',
                duration,
            )
            assertOicqRet(ret, '设置专属头衔失败')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupName(gin: number, name: string): Promise<{ ok: boolean; error?: string }> {
        const clean = typeof name === 'string' ? name.trim() : ''
        if (!clean) return { ok: false, error: '群名称不能为空' }
        try {
            const client = bot as any
            if (typeof client.setGroupName !== 'function') {
                return { ok: false, error: '当前协议库不支持修改群名称' }
            }
            const ret: any = await client.setGroupName(gin, clean)
            assertOicqRet(ret, '修改群名称失败')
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
        msgRandom?: number,
    ): Promise<{ ok: boolean; error?: string }> {
        try {
            let seqid = 0
            let random = 0
            const parsed = isValidOicqMessageId(messageId) ? Buffer.from(messageId.trim(), 'base64') : null
            if (typeof msgSeq === 'number' && Number.isFinite(msgSeq) && msgSeq > 0) {
                seqid = Math.trunc(msgSeq)
                if (typeof msgRandom === 'number' && Number.isFinite(msgRandom)) {
                    random = Math.trunc(msgRandom)
                } else if (parsed && parsed.length === 21) {
                    random = parsed.readUInt32BE(12)
                }
            } else {
                if (!parsed || parsed.length !== 21) {
                    return { ok: false, error: '无法解析消息编号，无法操作精华消息' }
                }
                seqid = parsed.readUInt32BE(8)
                random = parsed.readUInt32BE(12)
            }
            const retPacket = await bot.sendOidb(
                isSet ? 'OidbSvc.0xeac_1' : 'OidbSvc.0xeac_2',
                pb.encode({
                    1: Math.abs(gin),
                    2: seqid,
                    3: random,
                }),
            )
            const decoded = pb.decode(retPacket)
            const oidbCode = Number(decoded?.[3] ?? 0)
            if (oidbCode !== 0) {
                const outerMsg = decoded?.[5]
                const msg = Buffer.isBuffer(outerMsg) ? outerMsg.toString('utf8') : String(outerMsg || '')
                return { ok: false, error: msg || `操作精华消息失败 (${oidbCode})` }
            }
            const errField = decoded?.[4]?.[1]
            if (errField) {
                const msg = Buffer.isBuffer(errField) ? errField.toString('utf8') : String(errField)
                return { ok: false, error: msg || '操作精华消息失败' }
            }
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async getGroupEssenceMessages(
        _gin: number,
        _pageIndex = 0,
        _pageSize = 20,
    ): Promise<{ ok: boolean; messages?: any[]; isEnd?: boolean; error?: string }> {
        return { ok: false, error: '当前适配器不支持协议端查询精华消息' }
    },
    async getGroupHonorInfo(_gin: number, _type = 'all'): Promise<{ ok: boolean; data?: any; error?: string }> {
        return { ok: false, error: '当前适配器不支持协议端查询群荣誉' }
    },
    async sendButtonCallback(groupId: number, msgSeq: number, appid: number, id: string, data: string): Promise<void> {
        const ret = await bot.sendButtonCallback(groupId, msgSeq, appid, id, data)
        if (ret.error) {
            console.log(ret.error)
            clients.messageError('错误：' + ret.error.message)
        } else {
            clients.message('操作成功')
        }
    },
    setGroupAnonymousBan(gin: number, flag: string, duration?: number): any {
        bot.setGroupAnonymousBan(gin, flag, duration)
    },
    setGroupRemark(gin: number, remark: string): any {
        bot.setGroupRemark(gin, remark)
    },
    setFriendRemark(uin: number, remark: string): any {
        bot.setFriendRemark(uin, remark)
    },
    async addFriend(gin = 0, uin: number, comment = ''): Promise<{ ok: boolean; error?: string }> {
        const cleanUin = Number.isFinite(Number(uin)) ? Math.trunc(Number(uin)) : 0
        if (cleanUin <= 0) return { ok: false, error: '无效的目标 QQ 号' }
        const cleanGin = Number.isFinite(Number(gin)) && Number(gin) !== 0 ? Math.abs(Math.trunc(Number(gin))) : 0
        const cleanComment = typeof comment === 'string' ? comment.trim().slice(0, 100) : ''
        try {
            const client = bot as any
            if (!client || typeof client.addFriend !== 'function') {
                return { ok: false, error: '当前协议库不支持添加好友' }
            }
            const ret: any = await client.addFriend(cleanGin, cleanUin, cleanComment)
            assertOicqRet(ret, '发送好友申请失败（可能触发风控或对方设置了验证限制）')
            client.reloadFriendList?.().catch(() => {})
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async deleteFriend(uin: number, block = false): Promise<{ ok: boolean; error?: string }> {
        const cleanUin = Number.isFinite(Number(uin)) ? Math.trunc(Number(uin)) : 0
        if (cleanUin <= 0) return { ok: false, error: '无效的好友 QQ 号' }
        try {
            const client = bot as any
            if (!client || typeof client.deleteFriend !== 'function') {
                return { ok: false, error: '当前协议库不支持删除好友' }
            }
            const ret: any = await client.deleteFriend(cleanUin, Boolean(block))
            assertOicqRet(ret, '删除好友失败')
            client.fl?.delete?.(cleanUin)
            await adapter.removeChat(cleanUin).catch(() => {})
            client.reloadFriendList?.().catch(() => {})
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async inviteFriend(gin: number, uin: number): Promise<{ ok: boolean; error?: string }> {
        const cleanGin = Number.isFinite(Number(gin)) ? Math.abs(Math.trunc(Number(gin))) : 0
        const cleanUin = Number.isFinite(Number(uin)) ? Math.trunc(Number(uin)) : 0
        if (cleanGin <= 0 || cleanUin <= 0) return { ok: false, error: '无效的群号或好友 QQ 号' }
        try {
            const client = bot as any
            if (!client || typeof client.inviteFriend !== 'function') {
                return { ok: false, error: '当前协议库不支持邀请好友进群' }
            }
            const ret: any = await client.inviteFriend(cleanGin, cleanUin)
            assertOicqRet(ret, '邀请好友进群失败（请确认对方为好友、未在群内且群允许成员邀请）')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async makeForward(
        fakes: FakeMessage | Iterable<FakeMessage>,
        dm?: boolean,
        origin?: number,
        target?: number,
    ): Promise<any> {
        const xmlret = await bot.makeForwardMsg(fakes, dm, origin)
        if (xmlret.error) {
            console.log(xmlret.error)
            clients.messageError('错误：' + xmlret.error.message)
            return
        }
        if (!target) {
            clients.addMessageText(xmlret.data.data.data)
            clients.notify({
                title: '生成转发成功',
                message: '已在消息输入框中生成转发消息的 XML 对象，请使用鼠标中键单击发送按钮以发送此条转发消息。',
            })
        } else {
            adapter.sendMessage({
                content: xmlret.data.data.data,
                at: [],
                roomId: target,
                messageType: 'forward',
            })
        }
    },
    reportRead(messageId: string): any {
        if (!bot || typeof messageId !== 'string' || !messageId) return
        void Promise.resolve(bot.reportReaded(messageId)).catch(() => {})
    },
    async getGroupMembers(group: number, resolve) {
        const groupId = normalizeGroupId(group)
        const all = await groupMembersFetcher.fetch(groupId)
        if (!all.length) {
            clients.messageError('获取群成员列表失败')
            resolve([])
            return
        }
        if (bot?.gml instanceof Map) {
            const existingGml = bot.gml.get(groupId)
            if (existingGml instanceof Map && all.length > existingGml.size) {
                const nextMap = new Map<number, MemberInfo>(existingGml)
                for (const member of all) {
                    nextMap.set(member.user_id, member)
                }
                bot.gml.set(groupId, nextMap)
            }
        }
        resolve(all)
    },
    async setGroupNick(group: number, nick: string): Promise<{ ok: boolean; error?: string }> {
        return adapter.setGroupCard(group, bot.uin, nick)
    },
    async getGroupMemberInfo(group: number, member: number, noCache: boolean, resolve) {
        const res = await bot.getGroupMemberInfo(group, member, noCache)
        const info = res?.data
        if (!info) {
            resolve(null)
            return
        }
        let level = Number(info.level) > 0 ? Number(info.level) : 0
        if (noCache || !level) {
            try {
                const body = pb.encode({ 1: group, 2: member, 3: 1, 4: 1, 5: 1 })
                const blob = await (bot as any).sendUni('group_member_card.get_group_member_card_info', body)
                const card = pb.decode(blob)?.[3]
                const rawLevel = card?.[41]
                let realLevel = 0
                if (typeof rawLevel === 'number') {
                    realLevel = rawLevel
                } else if (rawLevel && typeof rawLevel === 'object') {
                    realLevel = Number(rawLevel[2] ?? rawLevel[1] ?? 0) || 0
                }
                if (realLevel > 0) {
                    level = realLevel
                    ;(info as { level: number }).level = realLevel
                }
            } catch {
                // 补充读取群聊等级失败时保留原有 level
            }
        }
        resolve({
            ...info,
            area: cleanProfileText(info.area),
            sex: cleanProfileText(info.sex) as MemberInfo['sex'],
            level,
        })
    },
    async _getGroupMemberInfo(group: number, member: number, noCache: boolean) {
        const cacheKey = `${group}:${member}`
        if (!noCache) {
            const cached = memberInfoCache.get(cacheKey)
            if (cached && Date.now() - cached.timestamp < MEMBER_CACHE_TTL) {
                return cached.info
            }
            const inMemory = bot?.gml instanceof Map ? bot.gml.get(group)?.get(member) : undefined
            if (inMemory && (inMemory.card || inMemory.nickname)) {
                memberInfoCache.set(cacheKey, { info: inMemory, timestamp: Date.now() })
                return inMemory
            }
        }
        let info: MemberInfo | undefined
        try {
            const data = (await bot.getGroupMemberList(group, noCache))?.data
            info = data?.get(member)
        } catch {
            // 群成员列表拉取失败时继续回退单成员查询
        }
        if (!info || (!info.card && !info.nickname)) {
            try {
                const single = (await bot.getGroupMemberInfo(group, member, noCache))?.data
                if (single) info = single
            } catch {
                // 单成员查询失败时保留已有结果
            }
        }
        if (info && (info.card || info.nickname)) {
            memberInfoCache.set(cacheKey, { info, timestamp: Date.now() })
        }
        return info
    },
    async getFriendsFallback(cb) {
        const friends = bot.fl.values()
        let iterF: IteratorResult<FriendInfo, FriendInfo> = friends.next()
        const friendsAll: SearchableFriend[] = []
        while (!iterF.done) {
            const f: SearchableFriend = {
                ...iterF.value,
                uin: iterF.value.user_id,
                nick: iterF.value.nickname,
                sc: iterF.value.nickname + iterF.value.remark + iterF.value.user_id,
            }
            friendsAll.push(f)
            iterF = friends.next()
        }
        cb(friendsAll)
    },
    async getFriendInfo(user_id: number): Promise<FriendInfo> {
        const friend = bot.fl.get(user_id)
        return friend || ((await bot.getStrangerInfo(user_id)).data as FriendInfo)
    },
    async getUserProfile(uin: number, resolve: (profile: any) => any) {
        const friend = bot.fl.get(uin)
        const stranger = (await bot.getStrangerInfo(uin, true).catch(() => null))?.data as any
        const ntProfile = await parseOidb0xfe1Profile(uin)
        const strangerAge = Number(stranger?.age) > 0 ? Number(stranger.age) : 0
        resolve({
            user_id: uin,
            nickname: ntProfile.nickname || cleanProfileText(stranger?.nickname) || cleanProfileText(friend?.nickname),
            remark: cleanProfileText(friend?.remark),
            sex: cleanProfileText(ntProfile.sex) || cleanProfileText(stranger?.sex) || cleanProfileText(friend?.sex),
            age: ntProfile.age || strangerAge,
            birthday: ntProfile.birthday || '',
            area: cleanProfileText(stranger?.area),
            signature: ntProfile.signature || '',
            isFriend: Boolean(friend),
        })
    },
    async getIgnoredChats(resolve) {
        resolve(await storage.getIgnoredChats())
    },
    removeIgnoredChat(roomId: number): any {
        return storage.removeIgnoredChat(roomId)
    },
    async getCookies(domain: CookiesDomain, resolve) {
        try {
            resolve((await bot.getCookies(domain)).data.cookies)
        } catch (e) {
            resolve('')
        }
    },
    //roomId 和 room 必有一个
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
            hikaria,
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
            const isChunkedFile = Boolean(
                file &&
                ((file.type && !file.type.includes('image') && !file.type.startsWith('audio')) ||
                    !file.type ||
                    (isValidUploadHash(file.path) && !hasMediaPayload)),
            )
            if (isChunkedFile) {
                const acquired = acquireUploadedFile(file.path)
                if (!acquired) {
                    const errMsg = '文件上传失败：找不到已上传的文件'
                    clients.messageError(errMsg)
                    markFailed(errMsg, file.path)
                    clients.closeLoading()
                    return
                }
                const filePath = acquired.filePath
                const fileName = file.name || acquired.fileName
                const wantsNativeVideo = Boolean(file.asVideo && file.type?.toLowerCase().startsWith('video/'))

                const sendAsFile = async (): Promise<string | undefined> => {
                    if (roomId > 0) {
                        const uploaded = await uploadPrivateFileReliable(bot, roomId, filePath, fileName)
                        markSent(uploaded.message_id)
                        if (!recentPrivateMessageDeduplicator.claim(uploaded.message_id)) {
                            return uploaded.message_id
                        }
                        const message: Message = {
                            _id: uploaded.message_id,
                            senderId: bot.uin,
                            username: 'You',
                            content,
                            timestamp: formatDate('hh:mm:ss'),
                            date: formatDate('yyyy/MM/dd'),
                            files: [],
                        }
                        message.file = {
                            type: file.type,
                            size: uploaded.size || file.size,
                            url: '',
                            name: fileName,
                            ...(uploaded.fid ? { fid: uploaded.fid } : {}),
                        }
                        message.files.push(message.file)
                        const parsed = Buffer.from(uploaded.message_id, 'base64')
                        const _time = parsed.readUInt32BE(12)
                        if (_time !== lastReceivedMessageInfo.timestamp) {
                            lastReceivedMessageInfo.timestamp = _time
                            lastReceivedMessageInfo.id = 0
                        }
                        message.time = _time * 1000 + lastReceivedMessageInfo.id
                        message.timestamp = formatDate('hh:mm:ss', new Date(_time * 1000))
                        lastReceivedMessageInfo.id++
                        clients.addMessage(
                            roomId,
                            claim.clientMsgId ? { ...message, clientMsgId: claim.clientMsgId } : message,
                        )
                        storage.addMessage(roomId, message)
                        return uploaded.message_id
                    } else {
                        await uploadGroupFileReliable(bot, -roomId, filePath, '/', fileName)
                        return undefined
                    }
                }

                void (async () => {
                    try {
                        if (wantsNativeVideo && bot?.config?.useNT !== false) {
                            try {
                                const uploaded = await uploadNTVideo(bot, {
                                    filePath,
                                    fileHash: file.path,
                                    roomId,
                                    hints: {
                                        width: file.width,
                                        height: file.height,
                                        duration: file.duration,
                                    },
                                })
                                const videoElem: any = {
                                    type: 'video',
                                    data: {
                                        file: 'protobuf://' + uploaded.msgInfoBuf.toString('base64'),
                                        url: uploaded.playUrl || '',
                                        ntMsgInfo: uploaded.msgInfoBuf,
                                        width: uploaded.width,
                                        height: uploaded.height,
                                        duration: uploaded.durationSec,
                                        size: uploaded.size,
                                        name: fileName,
                                    },
                                }
                                const res =
                                    roomId > 0
                                        ? sendPrivateMsgWithEcho
                                            ? await sendPrivateMsgWithEcho(roomId, [videoElem] as any, true, {
                                                  clientMsgId: claim.clientMsgId,
                                                  onSentMessageId: markSent,
                                              })
                                            : await bot.sendPrivateMsg(roomId, [videoElem] as any, true)
                                        : await bot.sendGroupMsg(-roomId, [videoElem] as any, true)
                                if (res?.error) {
                                    const errMsg = res.error.message || '视频发送失败'
                                    clients.notifyError({ title: '视频发送失败', message: errMsg })
                                    markFailed(errMsg, file.path)
                                } else {
                                    markSent(extractMessageIdFromResult(res))
                                }
                                return
                            } catch (videoErr) {
                                if (!(videoErr instanceof NTVideoSceneUnavailableError)) {
                                    throw videoErr
                                }
                                console.warn('[ntVideoUpload] fallback to file transfer:', videoErr.message)
                            }
                        }
                        const sentFileMsgId = await sendAsFile()
                        markSent(sentFileMsgId)
                    } catch (e: any) {
                        console.error(e)
                        const errMsg = e?.code !== undefined ? `${e.message}(${e.code})` : String(e?.message || e)
                        clients.messageError(errMsg)
                        markFailed(errMsg, file.path)
                    } finally {
                        clients.closeLoading()
                        releaseUploadedFile(file.path)
                    }
                })()
                return
            }

            const chain: MessageElem[] = []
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
            const appendMedia = async (index: number): Promise<boolean> => {
                const img = media?.[index]
                if (!img || consumedMedia.has(index)) return true
                const rawB64 = img.b64 ? img.b64.replace(/^data:.+;base64,/, '') : null
                if (img.type?.startsWith('audio/') && img.fid) {
                    chain.push({
                        type: 'record',
                        data: { file: img.fid },
                    })
                } else if (rawB64 && (img.b64?.startsWith('data:audio') || img.type?.startsWith('audio/'))) {
                    rememberMediaHash(rawB64)
                    try {
                        const silkBuf = await encodeAudioBufferToSilk(Buffer.from(rawB64, 'base64'))
                        chain.push({
                            type: 'record',
                            data: { file: silkBuf },
                        })
                    } catch (e) {
                        console.error('语音 SILK 编码失败:', e)
                        const errMsg = e instanceof Error ? e.message : String(e)
                        clients.notifyError({
                            title: '语音编码失败',
                            message: errMsg,
                        })
                        markFailed(errMsg, firstMediaHash)
                        clients.closeLoading()
                        return false
                    }
                } else if (img.type?.startsWith('audio/')) {
                    console.warn('跳过缺少 fid/base64 数据的音频媒体项:', img.url || img.type)
                } else if (img.b64) {
                    rememberMediaHash(rawB64)
                    const summary = normalizeImageSummary(img.summary) ?? normalizeImageSummary(imageSummary)
                    chain.push({
                        type: 'image',
                        data: {
                            file: 'base64://' + rawB64,
                            type: sticker ? 'face' : 'image',
                            ...(img.url ? { url: img.url } : {}),
                            ...(summary ? { summary } : {}),
                            ...(img.original ? { original: true } : {}),
                        } as any,
                    })
                } else if (img.url) {
                    const summary = normalizeImageSummary(img.summary) ?? normalizeImageSummary(imageSummary)
                    chain.push({
                        type: 'image',
                        data: {
                            file: img.url,
                            type: sticker ? 'face' : 'image',
                            url: img.url.replace(/\\/g, '/'),
                            ...(summary ? { summary } : {}),
                            ...(img.original ? { original: true } : {}),
                        } as any,
                    })
                }
                consumedMedia.add(index)
                return true
            }

            if (messageType === 'anonymous') {
                if (roomId < 0)
                    chain.push({
                        type: 'anonymous',
                        data: {
                            ignore: false, //匿名失败时不继续发送
                        },
                    })
                messageType = 'text'
            }

            if (replyMessage) {
                chain.push({
                    type: 'reply',
                    data: {
                        id: replyMessage._id,
                        text: replyMessage.content,
                    },
                })

                let replyUin = replyMessage.senderId
                if (!replyUin) {
                    const parsed = Buffer.from(replyMessage._id, 'base64')
                    replyUin = parsed.readUInt32BE(roomId < 0 ? 4 : 0)
                }

                if (roomId < 0 && replyUin !== 80000000)
                    chain.push(
                        {
                            type: 'at',
                            data: {
                                qq: replyUin,
                            },
                        },
                        {
                            type: 'text',
                            data: {
                                text: ' ',
                            },
                        },
                    )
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
                //这里是处理@人和表情 markup 的逻辑
                const FACE_REGEX = /\[Face: (\d+)]/
                let splitContent = messageType === 'text' ? splitContentByMediaOrder(content, media || []) : [content]
                // 把 @xxx 的部分单独分割开
                // '喵@小A @小B呜' -> ['喵', '@小A', ' ', '@小B', '呜']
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
                // 分离类似 [Face: 265] 的表情
                const newParts: string[] = []
                for (let part of splitContent) {
                    if (at.find((e) => e.text === part)) {
                        // @的成分不做处理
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
                // 最后根据每个 string 元素判断类型并且换成对应的 MessageElem
                for (const part of splitContent) {
                    const mediaIndex = getMediaPartIndex(part)
                    if (mediaIndex !== null) {
                        if (!(await appendMedia(mediaIndex))) {
                            if (content) clients.addMessageText(content)
                            return
                        }
                        continue
                    }
                    const atInfo = at.find((e) => e.text === part)
                    const isFace = FACE_REGEX.test(part)
                    let element: MessageElem
                    if (atInfo)
                        element = {
                            type: 'at',
                            data: {
                                qq: atInfo.id,
                                text: atInfo.text,
                            },
                        }
                    else if (isFace) {
                        var temp: string = FACE_REGEX.exec(part)[1]
                        element = {
                            type: 'face',
                            data: {
                                id: Number.parseInt(temp, 10),
                            },
                        }
                    } else if (messageType === 'text') {
                        element = {
                            type: 'text',
                            data: {
                                text: part,
                            },
                        }
                    } else if (messageType === 'json') {
                        chain.length = 0
                        chain.push({
                            type: 'json',
                            data: {
                                data: content,
                            },
                        })
                        break
                    } else if (messageType === 'xml') {
                        chain.length = 0
                        chain.push({
                            type: 'xml',
                            data: {
                                data: content,
                            },
                        })
                        break
                    } else if (messageType === 'forward') {
                        chain.length = 0
                        chain.push({
                            type: 'xml',
                            data: {
                                data: content,
                                type: 35,
                            },
                        })
                        break
                    } else if (messageType === 'rps') {
                        chain.length = 0
                        chain.push({
                            type: 'rps',
                            data: {
                                id: parseInt(content),
                            },
                        })
                        break
                    } else if (messageType === 'dice') {
                        chain.length = 0
                        chain.push({
                            type: 'dice',
                            data: {
                                id: parseInt(content),
                            },
                        })
                        break
                    } else if (messageType === 'shake') {
                        chain.length = 0
                        chain.push({
                            type: 'shake',
                        })
                        break
                    } else if (messageType === 'raw') {
                        // Only for debug
                        chain.length = 0
                        const rawMessage = JSON.parse(content)
                        chain.push(...rawMessage)
                        break
                    }
                    chain.push(element)
                }
            }
            if (media && media.length) {
                for (let index = 0; index < media.length; index++) {
                    if (!(await appendMedia(index))) {
                        if (content) clients.addMessageText(content)
                        return
                    }
                }
            } else if (file) {
                const summary = normalizeImageSummary(imageSummary)
                chain.push({
                    type: 'image',
                    data: {
                        file: file.path,
                        type: sticker ? 'face' : 'image',
                        url: file.path,
                        ...(summary ? { summary } : {}),
                    } as any,
                })
            }
            let hasAttachedHikariaMirai = false
            const hikariaFallbackMarkdown =
                typeof hikaria?.markdown === 'string' && hikaria.markdown.trim().length > 0 ? hikaria.markdown : null
            if (messageType === 'text') {
                const idReg =
                    content.match(/\[QLottie: (\d+)\,(\d+)\]/) || content.match(/\[QLottie: (\d+)\,(\d+)\,(\d+)\]/)
                if (idReg && idReg.length >= 3 && content === idReg[0]) {
                    const qlottie = idReg[1]
                    const faceId = idReg[2]
                    const resultId = idReg[3]
                    const lottieFace = faceIdToLottie.get(Number.parseInt(faceId, 10)) || {
                        packId: '1',
                        lottieId: qlottie,
                    }
                    const packId = lottieFace.packId
                    let extra = {
                        lottieType: 1,
                        packId: packId,
                        resultId: '',
                    }
                    if (resultId) {
                        extra.lottieType = 2
                        extra.resultId = resultId
                    }
                    lottieFace.lottieId = qlottie
                    Object.assign(extra, lottieFace)
                    chain.length = chain[0].type === 'anonymous' ? 1 : 0
                    chain.push({
                        type: 'face',
                        data: {
                            id: Number.parseInt(faceId, 10),
                            qlottie: qlottie,
                            extra: JSON.stringify(extra),
                        },
                    })
                } else if (hikaria) {
                    const miraiElem = buildHikariaMiraiSegment(hikaria)
                    if (miraiElem) {
                        chain.push(miraiElem as MessageElem)
                        hasAttachedHikariaMirai = true
                    }
                }
            }
            //发送消息链
            const sendChain = async (targetChain: MessageElem[]): Promise<Ret<{ message_id: string }>> =>
                roomId > 0
                    ? sendPrivateMsgWithEcho
                        ? await sendPrivateMsgWithEcho(roomId, targetChain, true, {
                              clientMsgId: claim.clientMsgId,
                              onSentMessageId: markSent,
                          })
                        : await bot.sendPrivateMsg(roomId, targetChain, true)
                    : await bot.sendGroupMsg(-roomId, targetChain, true)
            let data: Ret<{ message_id: string }>
            try {
                data = await sendChain(chain)
                if (data.error && hasAttachedHikariaMirai && (data.error.code === 10 || data.error.code === 34)) {
                    console.warn(
                        `[hikaria-mirai] send returned code=${data.error.code}, retrying without mirai segment`,
                    )
                    const fallbackChain: MessageElem[] = []
                    const canReplacePureText =
                        Boolean(hikariaFallbackMarkdown) &&
                        !media?.length &&
                        !file &&
                        at.length === 0 &&
                        !chain.some((e) => e.type === 'face')
                    let replacedText = false
                    for (const elem of chain) {
                        if (elem.type === 'mirai') continue
                        if (elem.type === 'text' && canReplacePureText && hikariaFallbackMarkdown) {
                            if (!replacedText) {
                                fallbackChain.push({ type: 'text', data: { text: hikariaFallbackMarkdown } })
                                replacedText = true
                            }
                            continue
                        }
                        fallbackChain.push(elem)
                    }
                    if (fallbackChain.length > 0) {
                        data = await sendChain(fallbackChain)
                    }
                }
            } catch (err) {
                const errMsg = err instanceof Error ? err.message : String(err)
                clients.closeLoading()
                clients.notifyError({
                    title: 'Failed to send',
                    message: errMsg,
                })
                markFailed(errMsg, firstMediaHash)
                clients.addMessageText(content)
                return
            }

            clients.closeLoading()
            if (data.error) {
                if (messageType === 'json') {
                    const md5 = (data) => crypto.createHash('md5').update(data).digest()
                    const hash = md5(md5(content).toString() + String(Math.abs(roomId))).toString()
                    const retData = await bot.sendJsonMsg(Math.abs(roomId), content, roomId < 0, hash)
                    if (retData.error) {
                        clients.notifyError({
                            title: 'Failed to send',
                            message: retData.error.message,
                        })
                        markFailed(retData.error.message || '发送失败', firstMediaHash)
                        clients.addMessageText(content)
                    } else {
                        markSent(extractMessageIdFromResult(retData))
                    }
                    return
                }
                const errMsg = data.error.message || '发送失败'
                clients.notifyError({
                    title: 'Failed to send',
                    message: errMsg,
                })
                markFailed(errMsg, firstMediaHash)
                clients.addMessageText(content)
                return
            }
            markSent(extractMessageIdFromResult(data))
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
    createBot(rawForm: LoginForm) {
        const forceRefreshQr = Boolean(rawForm?.forceRefreshQr)
        const form = mergeLoginFormPreservingExisting(rawForm, userConfig.account)
        delete form.forceRefreshQr
        const uin = Number(form.username)
        if (!Number.isSafeInteger(uin) || uin <= 0) {
            broadcast('login-error', '请输入有效的 QQ 号')
            return
        }
        const nextConfigKey = getOicqClientConfigKey(form)
        const nextMode = getOicqLoginMode(form)
        if (
            adapter.loggedIn &&
            !forceRefreshQr &&
            nextMode === 'qrcode' &&
            bot &&
            botLifecycle.isCurrentBot(bot) &&
            bot.uin === uin &&
            botLifecycle.getCurrentConfigKey() === nextConfigKey
        ) {
            void adapter.sendOnlineData().catch(console.error)
            return
        }
        if (
            shouldRecreateOicqBot(bot, botLifecycle.getCurrentConfigKey(), form, loginError, {
                forceRefreshQr,
                lastLoginMode,
                pendingLoginState,
                qrFetchStartedAt,
            })
        ) {
            let apkInfo: Record<string, any> | undefined
            if (Number(form.protocol) === -1 && form.apkInfo) {
                try {
                    const parsedApkInfo = JSON.parse(form.apkInfo)
                    if (!parsedApkInfo || typeof parsedApkInfo !== 'object' || Array.isArray(parsedApkInfo)) {
                        throw new Error('apkInfo 必须是 JSON 对象')
                    }
                    if (parsedApkInfo.sign !== undefined) {
                        if (typeof parsedApkInfo.sign !== 'string') {
                            throw new Error('apkInfo.sign 必须是 hex 字符串')
                        }
                        parsedApkInfo.sign = Buffer.from(parsedApkInfo.sign, 'hex')
                    }
                    apkInfo = parsedApkInfo
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err)
                    broadcast('login-error', `自定义 APK Info JSON 格式错误: ${msg}`)
                    if (!bot) loginError = true
                    return
                }
            }
            loginError = false
            adapter.loggedIn = false
            clearPendingLoginState()
            lastLoginMode = null
            clearSendOnlineDataInterval()
            clearOfflineCheckInterval()
            lastCheckedGroupSeq.clear()
            latestHistorySyncProgress = null
            if (bot) {
                botLifecycle.detachBot(bot)
            }
            const filepath = path.join(require.main ? require.main.path : process.cwd(), 'data', String(form.username))
            const devicepath = path.join(filepath, `device-${String(form.username)}.json`)
            if (!fs.existsSync(devicepath)) adapter.randomDevice(uin)
            let createdBot: Client
            try {
                createdBot = createClient(uin, {
                    platform: Number(form.protocol),
                    ignore_self: false,
                    brief: true,
                    sign_api_addr: form.signAPIAddress,
                    sign_api_key: form.signAPIKey,
                    force_algo_T544: form.forceAlgoT544,
                    useNT: form.useNT,
                    forceWt: form.forceWt,
                    apk_info: Number(form.protocol) === -1 ? apkInfo : undefined,
                })
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err)
                console.error('createClient failed:', err)
                loginError = true
                clearPendingLoginState()
                broadcast('login-error', `创建登录客户端失败: ${msg}`)
                return
            }
            bot = createdBot
            botLifecycle.setCurrentBot(createdBot, nextConfigKey)
            const rawSendPrivateMsg = createdBot.sendPrivateMsg
            _sendPrivateMsg = rawSendPrivateMsg
            sendPrivateMsgWithEcho = async (
                user_id: number,
                message: MessageElem[] | string,
                auto_escape?: boolean,
                meta?: PrivateSendCorrelationMeta,
            ) => {
                if (typeof message === 'string') message = [{ type: 'text', data: { text: message } }]
                let data = await rawSendPrivateMsg.call(createdBot, user_id, message, auto_escape)
                if (data.error) return data
                const sentMessageId = extractMessageIdFromResult(data)
                if (sentMessageId) {
                    meta?.onSentMessageId?.(sentMessageId)
                }
                if (user_id === createdBot.uin || user_id === 3636666661) return data
                if (!recentPrivateMessageDeduplicator.claim(data.data.message_id)) return data

                let custom_room = await storage.getRoom(user_id)
                if (!custom_room) {
                    // create room
                    const fl = createdBot.fl.get(user_id)
                    const roomName = fl ? fl.remark || fl.nickname : String(user_id)
                    custom_room = (await ensureRoomExistsWithNotifyMode(user_id, roomName)).room
                }
                const parsed = Buffer.from(data.data.message_id, 'base64')
                const _time = parsed.readUInt32BE(12)
                if (_time !== lastReceivedMessageInfo.timestamp) {
                    lastReceivedMessageInfo.timestamp = _time
                    lastReceivedMessageInfo.id = 0
                }
                const messageTime = _time * 1000 + lastReceivedMessageInfo.id
                lastReceivedMessageInfo.id++
                const messageDate = new Date(_time * 1000)

                const _message: Message = {
                    _id: data.data.message_id,
                    senderId: createdBot.uin,
                    username: 'You',
                    content: '',
                    time: messageTime,
                    timestamp: formatDate('hh:mm:ss', messageDate),
                    date: formatDate('yyyy/MM/dd', messageDate),
                    files: [],
                }
                const lastMessage = {
                    content: '',
                    timestamp: formatDate('hh:mm', messageDate),
                    username: 'You',
                    userId: createdBot.uin,
                }
                try {
                    await processMessage(message, _message, lastMessage, user_id)
                    if (_message.content === '[无法处理的语音]undefined') {
                        const regetMsg = await adapter.getMsg(data.data.message_id)
                        if (!regetMsg.error && regetMsg.data) {
                            _message.content = ''
                            _message.files = []
                            _message.file = null
                            lastMessage.content = ''
                            await processMessage(regetMsg.data.message, _message, lastMessage, user_id)
                        }
                    }
                } catch (e) {
                    console.error(e)
                }
                custom_room.lastMessage = lastMessage
                custom_room.utime = messageTime
                clients.updateRoom(custom_room)
                clients.addMessage(
                    custom_room.roomId,
                    meta?.clientMsgId ? { ..._message, clientMsgId: meta.clientMsgId } : _message,
                )
                storage.addMessage(user_id, _message)
                storage.updateRoom(custom_room.roomId, {
                    utime: custom_room.utime,
                    lastMessage: custom_room.lastMessage,
                })
                return data
            }
            createdBot.sendPrivateMsg = (user_id: number, message: MessageElem[] | string, auto_escape?: boolean) =>
                sendPrivateMsgWithEcho!(user_id, message, auto_escape)
            createdBot['euin'] = md5(md5(String(form.username) + 'icalingua') + 'icalingua++')
            createdBot.setMaxListeners(233)
            botLifecycle.attachLoginHandlers(createdBot, getLoginHandlerEntries(createdBot))
            if (config.custom) {
                try {
                    require('../custom').onCreated(createdBot)
                } catch (e) {
                    console.error(e)
                }
            }
        }
        loginForm = form
        lastLoginMode = nextMode
        if (nextMode === 'qrcode' && !isPendingQrCodeValid(pendingLoginState, uin)) {
            qrFetchStartedAt = Date.now()
        }
        invokeBotLogin(bot, form.password)
    },
    async getGroups(resolve) {
        const groups = bot.gl.values()
        let iterG = groups.next()
        const groupsAll = [] as Array<GroupInfo & { sc: string }>
        while (!iterG.done) {
            const f = { ...iterG.value }
            f.sc = (f.group_name + f.group_remark + f.group_id).toUpperCase()
            groupsAll.push(f)
            iterG = groups.next()
        }
        resolve(groupsAll)
    },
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
                const gid = -roomId
                const group = bot.gl.get(gid)
                const currentTimeStamp = Math.floor(Date.now() / 1000)
                if (group)
                    client.emit('setShutUp', group.shutup_time_me !== 0 && group.shutup_time_me > currentTimeStamp)
                else {
                    client.emit('setShutUp', true)
                    client.emit('message', '你已经不是群成员了')
                }
            } else {
                client.emit('setShutUp', false)
            }
        }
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
        const messages =
            (await storage.fetchMessagesBySender(roomId, String(senderId), pagination, 20, snapshotTime)) || []
        // 替换消息中的 rkey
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
        // 替换消息中的 rkey
        await processMessagesRkey(messages)
        callback(messages)
    },
    async searchMessagesMulti(request: MultiKeywordSearchRequest) {
        return executeMultiKeywordSearch(storage, request)
    },
    getStorage() {
        return storage || null
    },
    reLogin() {
        if (!bot || !botLifecycle.isCurrentBot(bot)) {
            if (!adapter.loggedIn) {
                broadcast('login-error', '登录会话已失效，请重新登录')
            }
            return
        }
        invokeBotLogin(bot)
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
    async searchEmoticons(keyword: string, cursor: string): Promise<StickerSearchPage> {
        const response = await bot.searchEmoticons(keyword, {
            session_info: cursor ? Buffer.from(cursor, 'base64') : undefined,
        })
        if (response.status !== 'ok') throw new Error(response.error?.message || '搜索表情失败')
        const page = response.data
        return {
            items: page.items.map(({ image, thumbnail }) => ({ url: image.url, thumbnail: thumbnail.url })),
            nextCursor: page.has_more ? page.session_info.toString('base64') : '',
        }
    },
    setMessageReaction(request: MessageReactionRequest) {
        return sendGroupReaction(bot, request)
    },
    getMessageReactionUsers(request: MessageReactionUsersRequest): Promise<MessageReactionUsersResponse> {
        const oidbSender =
            typeof (bot as any)?.sendOidbSvcTrpcTcp === 'function'
                ? (cmd: string, body: Uint8Array) => (bot as any).sendOidbSvcTrpcTcp(cmd, body)
                : undefined
        return fetchGroupReactionUsers(
            {
                storage,
                selfId: bot?.uin || 0,
                selfNick: bot?.nickname || '',
                pb: pb as any,
                sendOidbSvcTrpcTcp: oidbSender,
                publish: clients.renewMessage,
                resolveMemberInfo: (groupId, userId) => {
                    const liveMember = bot?.gml?.get(groupId)?.get(userId)
                    if (liveMember) {
                        return {
                            nickname: liveMember.nickname,
                            card: liveMember.card,
                            role: liveMember.role,
                            title: liveMember.title,
                        }
                    }
                    const cached = memberInfoCache.get(`${groupId}:${userId}`)?.info
                    if (cached) {
                        return {
                            nickname: cached.nickname,
                            card: cached.card,
                            role: cached.role,
                            title: cached.title,
                        }
                    }
                    const friend = bot?.fl?.get(userId)
                    if (friend) {
                        return {
                            nickname: friend.remark || friend.nickname,
                        }
                    }
                    if (bot?.uin && userId === bot.uin) {
                        return {
                            nickname: bot.nickname,
                        }
                    }
                    return null
                },
            },
            request,
        )
    },
    async sendGroupPoke(gin: number, uin: number) {
        const res = await bot.sendGroupPoke(gin, uin)
        if (res.error?.code === 1002) clients.messageError('对方已关闭头像双击功能')
    },
    async sendGroupSign(gin: number) {
        await bot.sendGroupSign(gin)
    },
    async addRoom(room: Room, resolve?: (savedRoom: Room | null) => void) {
        if (!room || !Number.isFinite(Number(room.roomId)) || Number(room.roomId) === 0) {
            resolve?.(null)
            return
        }
        try {
            const roomId = Number(room.roomId)
            const fallbackName = room.roomName || resolveRoomDisplayName(roomId)
            const { room: savedRoom } = await ensureRoomExistsWithNotifyMode(roomId, fallbackName, {
                template: { ...room, roomId, roomName: fallbackName },
            })
            clients.updateRoom(savedRoom)
            resolve?.(savedRoom)
            return savedRoom
        } catch (error) {
            console.error('addRoom failed:', error)
            resolve?.(null)
        }
    },
    async addChatGroup(chatGroup: ChatGroup) {
        await storage.addChatGroup(chatGroup)
        await clients.refreshChatGroups(storage)
    },
    async getForwardMsg(resId: string, fileName: string, resolve) {
        const history = await bot.getForwardMsg(resId, fileName || 'MultiMsg')
        if (history.error) {
            console.log(history.error)
            const res: [Message] = [
                {
                    senderId: 0,
                    username: '错误',
                    content: history.error.message,
                    timestamp: formatDate('hh:mm:ss'),
                    date: formatDate('yyyy/MM/dd'),
                    _id: 0,
                    time: 0,
                    files: [],
                },
            ]
            resolve(res)
            return
        }
        const messages = []
        for (let i = 0; i < history.data.length; i++) {
            const data = history.data[i]
            data.time = Number(data.time)
            let message: Message
            try {
                message = {
                    senderId: data.user_id,
                    username: data.nickname,
                    content: '',
                    timestamp: formatDate('hh:mm:ss', new Date(data.time * 1000)),
                    date: formatDate('yyyy/MM/dd', new Date(data.time * 1000)),
                    _id: String(data.group_id || -1) + '|' + data.seq,
                    time: data.time * 1000,
                    files: [],
                    bubble_id: data.bubble_id,
                    head_img: data.head_img,
                }
                await processMessage(data.message, message, {})
            } catch (e) {
                message = {
                    senderId: 0,
                    username: '错误',
                    content: JSON.stringify(data),
                    code: JSON.stringify(e),
                    timestamp: formatDate('hh:mm:ss'),
                    date: formatDate('yyyy/MM/dd'),
                    _id: Date.now(),
                    time: Date.now(),
                    files: [],
                }
                console.error(e)
            }
            messages.push(message)
        }
        resolve(messages)
    },

    getBkn: () => bot.bkn,
    getUin: () => bot.uin,
    getNickname: () => bot?.nickname || '',
    getGroupFileMeta: async (gin: number, fid: string, resolve) => {
        try {
            const res = await bot.acquireGfs(gin).download(fid)
            resolve(res)
        } catch (e) {
            console.error(e)
            resolve({
                name: e.message + '(' + e.code + ')',
                url: 'error',
            })
        }
    },
    getUnreadCount: async (priority: 1 | 2 | 3 | 4 | 5, resolve) => resolve(await storage.getUnreadCount(priority)),
    getFirstUnreadRoom: async (priority: 1 | 2 | 3 | 4 | 5, resolve) =>
        resolve(await storage.getFirstUnreadRoom(priority)),
    getRoom: async (roomId: number, resolve) => resolve(await storage.getRoom(roomId)),

    setOnlineStatus: (status: number) => bot.setOnlineStatus(status),
    logOut() {
        wasOfflineForReconnectSync = false
        adapter.loggedIn = false
        clearPendingLoginState()
        lastLoginMode = null
        clearOfflineCheckInterval()
        lastCheckedGroupSeq.clear()
        latestHistorySyncProgress = null
        groupMembersFetcher.clear()
        qqNotificationSync.clear()
        if (bot) {
            const currentBot = bot
            botLifecycle.detachBot(currentBot, { terminate: false })
            currentBot.logout()
        }
        storageUin = null
        return storage?.close()
    },
    getMessageFromStorage: async (roomId: number, msgId: string) => {
        const inFlight = inFlightHistoryMessages.get(`${roomId}:${msgId}`)
        if (inFlight) return inFlight
        return storage.getMessage(roomId, msgId)
    },
    getMsg: (id: string) =>
        isValidOicqMessageId(id)
            ? bot.getMsg(id)
            : Promise.resolve({
                  retcode: -1,
                  status: 'failed',
                  data: null,
                  error: { code: -1, message: 'msg not exists' },
              } as any),

    async setRoomPriority(roomId: number, priority: 1 | 2 | 3 | 4 | 5) {
        const room = await storage.getRoom(roomId)
        const notifyMode = priorityToNotifyMode(priority, room?.notifyMode)
        qqNotificationSync.setCachedMode(roomId, notifyMode)
        await clients.updateRoomSettings(storage, roomId, { priority, notifyMode })
    },
    async setRoomNotifyMode(roomId: number, notifyMode: RoomNotifyMode) {
        const isGroup = roomId < 0
        const normalized = normalizeNotifyMode(notifyMode, isGroup)
        if (!normalized) return
        qqNotificationSync.setCachedMode(roomId, normalized)
        const priority = notifyModeToPriority(normalized, isGroup)
        await clients.updateRoomSettings(storage, roomId, { notifyMode: normalized, priority })
    },
    supportsNotificationSync: true,
    supportsMiraiPrivateProtocol: true,
    async syncNotificationSettings(resolve?: (result: QQNotificationSyncResult) => void) {
        const result = await syncQQNotificationSettings()
        resolve?.(result)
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
    async deleteMessage(roomId: number, messageId: string) {
        const res = await bot.deleteMsg(messageId)
        if (!res.error) {
            await handleSelfRecalledMessage(storage, roomId, messageId, selfRecallTracker, { selfUin: bot.uin })
        } else {
            clients.notifyError({
                title: 'Failed to delete message',
                message: res.error.message,
            })
        }
    },
    async hideMessage(roomId: number, messageId: string) {
        await storage.updateMessage(roomId, messageId, { hide: true, reveal: false })
    },
    async removeMessages(roomId: number, messageIds: (string | number)[]) {
        return removeMessagesFromStorage(storage, roomId, messageIds)
    },
    async renewMessage(roomId: number, messageId: string, message: Message) {
        if (!isValidOicqMessageId(messageId)) {
            return
        }
        let res = await adapter.getMsg(messageId)
        let messageIdBuf = Buffer.from(messageId, 'base64')
        if (res.error && roomId > 0 && messageIdBuf.length === 17) {
            const timestamp = messageIdBuf.readUInt32BE(12)
            const timeDiff = [2, 1, -1, -2]
            for (let j of timeDiff) {
                messageIdBuf.writeUInt32BE(timestamp + j, 12)
                res = await adapter.getMsg(messageIdBuf.toString('base64'))
                if (!res.error) break
            }
        }
        if (!res.error) {
            const data = res.data
            const newMessage: Message = {
                senderId: message.senderId,
                username: message.username,
                content: '',
                timestamp: message.timestamp,
                date: message.date,
                _id: messageId,
                ...readGroupReactions(data, message.emoji_reactions),
                time: message.time,
                role: message.role,
                title: message.title,
                files: [],
                anonymousId: message.anonymousId,
                anonymousflag: message.anonymousflag,
                bubble_id: message.bubble_id,
            }
            try {
                await processMessage(data.message, newMessage, {}, roomId)
                await storage.replaceMessage(roomId, messageId, newMessage)
                clients.renewMessage(roomId, messageId, newMessage)
            } catch (e) {
                console.error(e)
            }
        } else {
            if (message.files.length) {
                let flag = false
                for (let i in message.files) {
                    if (message.files[i].type.startsWith('image') && message.files[i].url.includes('fileid=')) {
                        const fileId = message.files[i].url.match(/fileid=([^&]+)/)[1]
                        const res = await bot.getNTPicURLbyFileid(fileId)
                        if (!res.error) {
                            message.files[i].url = res.data
                            flag = true
                        }
                    }
                }
                if (flag) {
                    message.file = message.files[message.files.length - 1]
                    await storage.replaceMessage(roomId, messageId, message)
                    clients.renewMessage(roomId, messageId, message)
                    if (res.error.message !== 'msg not exists')
                        clients.messageError('错误：' + res.error.message + '，但已尝试刷新图片链接。')
                    else clients.messageError('错误：该消息不存在，但已尝试刷新图片链接。')
                    return
                }
            }
            if (res.error.message !== 'msg not exists') clients.messageError('错误：' + res.error.message)
            else clients.messageError('错误：该消息不存在。')
        }
    },
    async renewMessageURL(roomId: number, messageId: string | number, URL) {
        clients.renewMessageURL(messageId, URL)
    },
    async revealMessage(roomId: number, messageId: string | number) {
        await storage.updateMessage(roomId, messageId, { hide: false, reveal: true })
    },
    stopHistorySync() {
        if (activeBatchSyncPromise) {
            batchSyncStopRequested = true
        }
    },
    stopFetchingHistory(roomId?: number) {
        if (typeof roomId === 'number' && Number.isFinite(roomId) && roomId !== 0) {
            const entry = activeRoomFetches.get(roomId)
            if (entry) entry.stopRequested = true
            return
        }
        if (activeBatchSyncPromise) {
            batchSyncStopRequested = true
        }
        for (const entry of activeRoomFetches.values()) {
            entry.stopRequested = true
        }
    },
    async fetchHistory(
        messageId: string,
        roomId: number,
        currentLoadedMessagesCount: number = 0,
        ack?: (res: FetchRoomHistoryResult) => void,
        internalOptions?: {
            isAuto?: boolean
            priorityRoomId?: number
            onPageSynced?: (deltaNewCount: number) => void
            shouldStop?: () => boolean
        },
    ): Promise<FetchRoomHistoryResult> {
        const isAuto = Boolean(internalOptions?.isAuto)
        if (!isValidOicqMessageId(messageId)) {
            const errResult: FetchRoomHistoryResult = {
                ok: false,
                roomId,
                fetchedCount: 0,
                scannedCount: 0,
                error: '该消息不支持拉取历史记录',
            }
            if (!isAuto) {
                clients.roomHistoryProgress({
                    roomId,
                    active: false,
                    phase: 'error',
                    fetchedCount: 0,
                    scannedCount: 0,
                    pages: 0,
                    error: errResult.error,
                })
                clients.messageError('错误：该消息不支持拉取历史记录。')
            }
            ack?.(errResult)
            return errResult
        }

        if (!isAuto) {
            const existing = activeRoomFetches.get(roomId)
            if (existing) {
                const res = await existing.promise
                ack?.(res)
                return res
            }
        }

        const fetchState = isAuto
            ? null
            : {
                  stopRequested: false,
                  promise: null as unknown as Promise<FetchRoomHistoryResult>,
              }

        const runFetch = async (): Promise<FetchRoomHistoryResult> => {
            console.log(`${roomId} 开始拉取消息`)
            let room = await storage.getRoom(roomId)
            const initialRoomName = room?.roomName || resolveRoomDisplayName(roomId)
            if (!isAuto) {
                clients.messageSuccess('开始拉取消息')
            }

            let totalNewCount = 0
            let scannedCount = 0
            let pages = 0
            let bestLastMessage: Room['lastMessage'] | null = null
            let bestLastMessageTime = 0
            let lastAppliedRoomTime = Number(room?.utime || 0)
            let fetchError: string | undefined
            let stopped = false
            let reachedMinDate = false
            const seenIds = new Set<string>()
            const localBatchCacheKeys: string[] = []
            const minDate = config.fetchHistoryMinDate ? new Date(config.fetchHistoryMinDate).getTime() : null

            try {
                let cursorMessageId = messageId
                while (true) {
                    if (fetchState?.stopRequested || internalOptions?.shouldStop?.()) {
                        stopped = true
                        break
                    }
                    const history = await bot.getChatHistory(cursorMessageId, 20)
                    if (history.error) {
                        console.log(history.error)
                        if (history.error.message !== 'msg not exists') {
                            fetchError = history.error.message
                            if (!isAuto) clients.messageError('错误：' + history.error.message)
                        }
                        break
                    }
                    pages++
                    const rawList = Array.isArray(history.data) ? history.data : []
                    const activeRawList: typeof rawList = []
                    for (let i = 0; i < rawList.length; i++) {
                        const data = rawList[i]
                        if (minDate && data.time * 1000 < minDate) {
                            reachedMinDate = true
                            continue
                        }
                        activeRawList.push(data)
                    }

                    const precheck = await classifyRawHistoryBatch(roomId, activeRawList, seenIds, (mid) =>
                        storage.getMessage(roomId, mid),
                    )
                    scannedCount += activeRawList.length

                    const toInsert: Message[] = []
                    let batchBestLastMessage: Room['lastMessage'] | null = null
                    let batchBestTime = 0

                    for (let i = 0; i < activeRawList.length; i++) {
                        const action = precheck.actions[i]
                        if (action?.kind === 'skip') {
                            const existingTime = Number(action.existing?.time || 0)
                            if (action.existing && existingTime >= batchBestTime) {
                                batchBestTime = existingTime
                                batchBestLastMessage = buildRoomLastMessageFromMessage(
                                    action.existing,
                                    '',
                                    bot?.uin || 0,
                                )
                            }
                            continue
                        }

                        const data = activeRawList[i]
                        const message: Message = {
                            senderId: data.sender.user_id,
                            username: (<GroupMessageEventData>data).group_id
                                ? (<GroupMessageEventData>data).anonymous
                                    ? (<GroupMessageEventData>data).anonymous.name
                                    : (<GroupMessageEventData>data).sender.card || data.sender.nickname
                                : (<PrivateMessageEventData>data).sender.remark || data.sender.nickname,
                            content: '',
                            timestamp: formatDate('hh:mm:ss', new Date(data.time * 1000)),
                            date: formatDate('yyyy/MM/dd', new Date(data.time * 1000)),
                            _id: data.message_id,
                            ...readGroupReactions(data, action?.existing?.emoji_reactions),
                            time: data.time * 1000,
                            role: (data.sender as MemberBaseInfo).role,
                            title:
                                (<GroupMessageEventData>data).group_id && (<GroupMessageEventData>data).anonymous
                                    ? '匿名'
                                    : (data.sender as MemberBaseInfo).title,
                            files: [],
                            anonymousId:
                                (<GroupMessageEventData>data).group_id && (<GroupMessageEventData>data).anonymous
                                    ? (<GroupMessageEventData>data).anonymous.id
                                    : null,
                            anonymousflag:
                                (<GroupMessageEventData>data).group_id && (<GroupMessageEventData>data).anonymous
                                    ? (<GroupMessageEventData>data).anonymous.flag
                                    : null,
                            bubble_id: (<GroupMessageEventData>data).bubble_id,
                        }
                        try {
                            const retData = await processMessage(data.message, message, {}, roomId, true)
                            if (await storage.isChatIgnored(message.senderId)) message.hide = true
                            const cacheKey = `${roomId}:${String(message._id)}`
                            inFlightHistoryMessages.set(cacheKey, message)
                            localBatchCacheKeys.push(cacheKey)

                            if (action?.kind === 'replace') {
                                await storage.replaceMessage(roomId, action.oldId, message)
                                clients.renewMessage(roomId, action.oldId, message)
                            } else {
                                toInsert.push(message)
                            }

                            const preview = buildRoomLastMessageFromMessage(
                                message,
                                String((retData as any)?.lastMessage?.content || ''),
                                bot?.uin || 0,
                            )
                            if (message.time >= batchBestTime) {
                                batchBestTime = message.time
                                batchBestLastMessage = preview
                            }
                        } catch (e) {
                            console.error(e)
                        }
                    }

                    if (toInsert.length > 0) {
                        await storage.addMessages(roomId, toInsert)
                        totalNewCount += toInsert.length
                        internalOptions?.onPageSynced?.(toInsert.length)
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
                            room = (await ensureRoomExistsWithNotifyMode(roomId, initialRoomName)).room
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

                    const nextAnchor = String(activeRawList[0]?.message_id || '')
                    const stopRequestedNow = Boolean(fetchState?.stopRequested || internalOptions?.shouldStop?.())
                    if (stopRequestedNow) stopped = true
                    const willStop =
                        reachedMinDate ||
                        rawList.length < 2 ||
                        activeRawList.length === 0 ||
                        !nextAnchor ||
                        nextAnchor === cursorMessageId ||
                        precheck.firstMsgExists ||
                        stopRequestedNow

                    if (!isAuto && !willStop && totalNewCount > 0) {
                        clients.roomHistoryProgress({
                            roomId,
                            roomName: room?.roomName || initialRoomName,
                            active: true,
                            phase: 'fetching',
                            fetchedCount: totalNewCount,
                            scannedCount,
                            pages,
                        })
                    }

                    if (willStop) break
                    cursorMessageId = nextAnchor
                    await sleep(30)
                }
            } catch (e) {
                console.error(e)
                fetchError = e instanceof Error ? e.message : String(e)
                if (!isAuto) clients.messageError('拉取消息失败: ' + fetchError)
            } finally {
                for (const key of localBatchCacheKeys) {
                    inFlightHistoryMessages.delete(key)
                }
            }

            console.log(`${roomId} 已拉取 ${totalNewCount} 条新消息 (扫描 ${scannedCount} 条)`)
            room = await storage.getRoom(roomId)

            if (!isAuto && roomId < 0) {
                try {
                    const body = pb.encode({
                        1: bot['apk'].subid,
                        2: {
                            1: -roomId,
                            2: {
                                22: 0,
                                53: 0,
                            },
                        },
                    })
                    const blob = await bot.sendOidb('OidbSvc.0x88d_0', body)
                    const o = pb.decode(blob)[4][1][3]
                    const unread = Math.max(0, parseInt(o[22]) - parseInt(o[53]))
                    if (room && room.unreadCount !== unread) {
                        room.unreadCount = unread
                        if (unread === 0) {
                            room.at = false
                            room.atMessageId = null
                        }
                        await storage.updateRoom(roomId, {
                            unreadCount: room.unreadCount,
                            at: room.at,
                            atMessageId: room.atMessageId,
                        })
                        clients.updateRoom(room)
                    }
                } catch (e) {
                    console.error(e)
                }
            }

            const shouldBroadcastMessages =
                !isAuto ||
                totalNewCount > 0 ||
                (internalOptions?.priorityRoomId !== undefined && roomId === internalOptions.priorityRoomId)
            if (shouldBroadcastMessages) {
                try {
                    const refreshed =
                        (await storage.fetchMessages(roomId, {}, (Number(currentLoadedMessagesCount) || 0) + 20)) || []
                    await processMessagesRkey(refreshed)
                    clients.setMessages(roomId, refreshed)
                } catch (e) {
                    console.error(e)
                }
            }

            const finalPhase = stopped ? 'stopped' : fetchError ? 'error' : 'done'
            if (!isAuto) {
                clients.roomHistoryProgress({
                    roomId,
                    roomName: room?.roomName || initialRoomName,
                    active: false,
                    phase: finalPhase,
                    fetchedCount: totalNewCount,
                    scannedCount,
                    pages,
                    ...(fetchError ? { error: fetchError } : {}),
                })
                if (!fetchError) {
                    clients.messageSuccess(
                        `${room?.roomName || initialRoomName}(${Math.abs(roomId)}) 已拉取 ${totalNewCount} 条消息`,
                    )
                }
            }

            const result: FetchRoomHistoryResult = {
                ok: !fetchError,
                roomId,
                fetchedCount: totalNewCount,
                scannedCount,
                ...(stopped ? { stopped: true } : {}),
                ...(fetchError ? { error: fetchError } : {}),
            }
            ack?.(result)
            return result
        }

        if (!fetchState) {
            return runFetch()
        }

        const trackedPromise = runFetch().finally(() => {
            if (activeRoomFetches.get(roomId) === fetchState) {
                activeRoomFetches.delete(roomId)
            }
        })
        fetchState.promise = trackedPromise
        activeRoomFetches.set(roomId, fetchState)
        return trackedPromise
    },
    async fetch7DaysHistory(
        optionsOrAck?: Fetch7DaysHistoryOptions | ((res: Fetch7DaysHistoryResult) => void),
        maybeAck?: (res: Fetch7DaysHistoryResult) => void,
        targetSocket?: Socket,
    ): Promise<Fetch7DaysHistoryResult> {
        const options: Fetch7DaysHistoryOptions =
            typeof optionsOrAck === 'object' && optionsOrAck !== null ? optionsOrAck : {}
        const ack =
            typeof optionsOrAck === 'function' ? optionsOrAck : typeof maybeAck === 'function' ? maybeAck : undefined
        const reason = options.reason || 'manual'

        if (activeBatchSyncPromise) {
            if (options.priorityRoomId) {
                batchSyncPriorityRoomId = options.priorityRoomId
            }
            if (targetSocket && latestHistorySyncProgress?.active && latestHistorySyncProgress.syncedMessages > 0) {
                clients.historySyncProgress(latestHistorySyncProgress, targetSocket)
            }
            const existingResult = await activeBatchSyncPromise
            const joinedResult: Fetch7DaysHistoryResult = { ...existingResult, joinedExisting: true }
            ack?.(joinedResult)
            return joinedResult
        }

        if (!bot?.isOnline()) {
            const errResult: Fetch7DaysHistoryResult = {
                ok: false,
                totalRooms: 0,
                updatedRooms: 0,
                syncedMessages: 0,
                error: 'QQ 当前离线，无法同步历史消息',
            }
            clients.historySyncProgress({
                active: false,
                phase: 'error',
                reason,
                completedRooms: 0,
                totalRooms: 0,
                syncedMessages: 0,
                updatedRooms: 0,
                error: errResult.error,
            })
            ack?.(errResult)
            return errResult
        }

        const emitSyncProgress = (progress: HistorySyncProgress) => {
            latestHistorySyncProgress = progress
            clients.historySyncProgress(progress)
        }

        const runBatchSync = async (): Promise<Fetch7DaysHistoryResult> => {
            console.log(`正在同步近期会话历史消息 (reason=${reason})`)
            isAutoFetching = true
            batchSyncStopRequested = false
            batchSyncPriorityRoomId = options.priorityRoomId
            let updatedRooms = 0
            let syncedMessages = 0
            let completedRooms = 0
            let totalRooms = 0

            const getSeqInfos = async (groupIds: number[]) => {
                try {
                    const gids = groupIds.map((e) => ({ 1: e, 2: { 22: 0, 53: 0 } }))
                    const body = pb.encode({
                        1: bot['apk'].subid,
                        2: gids,
                    })
                    const blob = await bot.sendOidb('OidbSvc.0x88d_0', body)
                    let gInfos = pb.decode(blob)[4][1]
                    const ret: Array<{ groupId: number; lastSeq: number; unread: number }> = []
                    if (!gInfos) return ret
                    if (!Array.isArray(gInfos)) gInfos = [gInfos]
                    for (const gInfo of gInfos) {
                        const gid = gInfo[1]
                        const o = gInfo[3]
                        if (!o) continue
                        ret.push({
                            groupId: gid,
                            lastSeq: parseInt(o[22]),
                            unread: Math.max(0, parseInt(o[22]) - parseInt(o[53])),
                        })
                    }
                    return ret
                } catch (e) {
                    console.error(e)
                    return []
                }
            }

            try {
                const rooms = (await storage.getAllRooms()) || []
                const roomMap = new Map<number, Room>(rooms.map((r) => [r.roomId, r]))
                const initialUnreadMap = new Map<number, number>(
                    rooms.map((r) => [r.roomId, Number(r.unreadCount || 0)]),
                )

                const reconcileUnread = async (roomId: number, serverUnread?: number): Promise<boolean> => {
                    if (serverUnread === undefined) return false
                    try {
                        const room = await storage.getRoom(roomId)
                        if (!room) return false
                        const initialUnread = initialUnreadMap.get(roomId) ?? 0
                        const unreadChangeLocal = Math.max(0, Number(room.unreadCount || 0) - initialUnread)
                        const nextUnread = Math.max(0, serverUnread + unreadChangeLocal)
                        if (room.unreadCount === nextUnread) return false
                        room.unreadCount = nextUnread
                        if (nextUnread === 0) {
                            room.at = false
                            room.atMessageId = null
                        }
                        await storage.updateRoom(roomId, {
                            unreadCount: room.unreadCount,
                            at: room.at,
                            atMessageId: room.atMessageId,
                        })
                        clients.updateRoom(room)
                        return true
                    } catch (e) {
                        console.error(e)
                        return false
                    }
                }

                const now = Date.now()
                const sevenDaysMs = 1000 * 60 * 60 * 24 * 7
                const anchorSec = Math.floor(now / 1000) + 5
                const targets: Array<{ id: string; roomId: number; unread?: number; lastSeq?: number }> = []

                const dmRooms = rooms
                    .filter(
                        (e) =>
                            e.roomId > 0 &&
                            (now - e.utime <= sevenDaysMs || e.index > 0 || e.roomId === options.priorityRoomId),
                    )
                    .map((e) => e.roomId)
                for (const dmRoomId of dmRooms) {
                    const buffer = Buffer.alloc(17)
                    buffer.writeUInt32BE(dmRoomId >>> 0, 0)
                    buffer.writeUInt32BE(anchorSec >>> 0, 12)
                    targets.push({
                        id: buffer.toString('base64'),
                        roomId: dmRoomId,
                    })
                }

                const candidateGroupIds = rooms
                    .filter((e) => e.roomId < 0)
                    .sort((a, b) => Number(b.index > 0) - Number(a.index > 0) || b.utime - a.utime)
                    .slice(0, 300)
                    .map((e) => -e.roomId)
                if (options.priorityRoomId && options.priorityRoomId < 0) {
                    const priorityGid = -options.priorityRoomId
                    if (!candidateGroupIds.includes(priorityGid)) {
                        candidateGroupIds.unshift(priorityGid)
                    }
                }

                for (let i = 0; i < candidateGroupIds.length; i += 30) {
                    if (!bot?.isOnline() || batchSyncStopRequested) break
                    const seqInfos = await getSeqInfos(candidateGroupIds.slice(i, i + 30))
                    for (const j of seqInfos) {
                        const groupRoomId = -j.groupId
                        const recentLocal = (await storage.fetchMessages(groupRoomId, {}, 5)) || []
                        const localSeq = extractLatestGroupSeq(recentLocal)
                        if (shouldSkipGroupHistorySync(localSeq, j.lastSeq, lastCheckedGroupSeq.get(j.groupId))) {
                            if (await reconcileUnread(groupRoomId, j.unread)) {
                                updatedRooms++
                            }
                            continue
                        }
                        const buffer = Buffer.alloc(21)
                        buffer.writeUInt32BE(j.groupId >>> 0, 0)
                        buffer.writeUInt32BE(j.lastSeq >>> 0, 8)
                        targets.push({
                            id: buffer.toString('base64'),
                            roomId: groupRoomId,
                            unread: j.unread,
                            lastSeq: j.lastSeq,
                        })
                    }
                    if (i + 30 < candidateGroupIds.length) await sleep(30)
                }

                const orderedTargets = prioritizeSyncTargets(targets, roomMap, options.priorityRoomId)
                totalRooms = orderedTargets.length

                let lastProgressEmitAt = 0
                let emittedActiveProgress = false
                const emitThrottledProgress = (currentRoomId?: number) => {
                    if (syncedMessages <= 0) return
                    const ts = Date.now()
                    if (emittedActiveProgress && ts - lastProgressEmitAt < 180 && completedRooms < totalRooms) return
                    emittedActiveProgress = true
                    lastProgressEmitAt = ts
                    const roomName = currentRoomId
                        ? roomMap.get(currentRoomId)?.roomName || resolveRoomDisplayName(currentRoomId)
                        : undefined
                    emitSyncProgress({
                        active: true,
                        phase: 'syncing',
                        reason,
                        completedRooms,
                        totalRooms,
                        syncedMessages,
                        updatedRooms,
                        currentRoomId,
                        currentRoomName: roomName,
                    })
                }

                const { aborted } =
                    !batchSyncStopRequested && orderedTargets.length > 0
                        ? await runWithDynamicConcurrency(
                              orderedTargets,
                              6,
                              async (target) => {
                                  if (batchSyncStopRequested || !bot?.isOnline()) return
                                  let pageCallbackAdded = false
                                  const roomRes = await adapter.fetchHistory(target.id, target.roomId, 0, undefined, {
                                      isAuto: true,
                                      priorityRoomId: batchSyncPriorityRoomId ?? options.priorityRoomId,
                                      shouldStop: () => batchSyncStopRequested || !bot?.isOnline(),
                                      onPageSynced: (deltaNew) => {
                                          if (deltaNew > 0) {
                                              pageCallbackAdded = true
                                              syncedMessages += deltaNew
                                              emitThrottledProgress(target.roomId)
                                          }
                                      },
                                  })
                                  const unreadUpdated = await reconcileUnread(target.roomId, target.unread)
                                  if (roomRes.fetchedCount > 0 || unreadUpdated) {
                                      updatedRooms++
                                  }
                                  if (!pageCallbackAdded && roomRes.fetchedCount > 0) {
                                      syncedMessages += roomRes.fetchedCount
                                  }
                                  if (roomRes.ok && !roomRes.stopped && target.lastSeq && target.lastSeq > 0) {
                                      const groupId = -target.roomId
                                      lastCheckedGroupSeq.set(
                                          groupId,
                                          Math.max(lastCheckedGroupSeq.get(groupId) || 0, target.lastSeq),
                                      )
                                  }
                                  completedRooms++
                                  emitThrottledProgress(target.roomId)
                              },
                              {
                                  shouldAbort: () => batchSyncStopRequested || !bot?.isOnline(),
                                  consumePriorityRoomId: () => {
                                      const next = batchSyncPriorityRoomId
                                      batchSyncPriorityRoomId = undefined
                                      return next
                                  },
                              },
                          )
                        : { aborted: batchSyncStopRequested || !bot?.isOnline() }

                if (updatedRooms > 0 || reason === 'manual') {
                    await clients.refreshRooms(storage)
                }

                const stopped = batchSyncStopRequested
                const disconnected = aborted && !stopped
                const finalError = disconnected ? '同步中断：QQ 连接已断开' : undefined
                const finalPhase = stopped ? 'stopped' : disconnected ? 'error' : 'done'
                emitSyncProgress({
                    active: false,
                    phase: finalPhase,
                    reason,
                    completedRooms,
                    totalRooms,
                    syncedMessages,
                    updatedRooms,
                    ...(finalError ? { error: finalError } : {}),
                })
                latestHistorySyncProgress = null
                if (stopped) {
                    if (syncedMessages > 0) {
                        clients.messageSuccess(`已停止历史消息同步，已保存 ${syncedMessages} 条消息`)
                    }
                    console.log(
                        `历史消息同步已手动停止: totalRooms=${totalRooms}, completedRooms=${completedRooms}, updatedRooms=${updatedRooms}, syncedMessages=${syncedMessages}`,
                    )
                } else {
                    if (syncedMessages > 0) {
                        clients.messageSuccess(`历史消息同步完成，新增 ${syncedMessages} 条消息`)
                    }
                    console.log(
                        `历史消息获取完成: totalRooms=${totalRooms}, updatedRooms=${updatedRooms}, syncedMessages=${syncedMessages}`,
                    )
                }
                return {
                    ok: !disconnected,
                    totalRooms,
                    updatedRooms,
                    syncedMessages,
                    ...(stopped ? { stopped: true } : {}),
                    ...(finalError ? { error: finalError } : {}),
                }
            } catch (e) {
                const errorMsg = e instanceof Error ? e.message : String(e)
                console.error('fetch7DaysHistory error:', e)
                emitSyncProgress({
                    active: false,
                    phase: 'error',
                    reason,
                    completedRooms,
                    totalRooms,
                    syncedMessages,
                    updatedRooms,
                    error: errorMsg,
                })
                return {
                    ok: false,
                    totalRooms,
                    updatedRooms,
                    syncedMessages,
                    error: errorMsg,
                }
            } finally {
                isAutoFetching = false
                batchSyncStopRequested = false
                batchSyncPriorityRoomId = undefined
                latestHistorySyncProgress = null
            }
        }

        const promise = runBatchSync().finally(() => {
            if (activeBatchSyncPromise === promise) {
                activeBatchSyncPromise = null
            }
        })
        activeBatchSyncPromise = promise
        const result = await promise
        ack?.(result)
        return result
    },
    replayPendingLoginState(target: Socket) {
        if (!pendingLoginState) return
        if (pendingLoginState.type === 'qrcode') {
            if (isPendingQrCodeValid(pendingLoginState, pendingLoginState.uin)) {
                target.emit('login-qrcodeLogin', pendingLoginState.url)
            } else {
                pendingLoginState = null
            }
            return
        }
        if (pendingLoginState.type === 'slider') {
            target.emit('login-slider', pendingLoginState.url)
            return
        }
        if (pendingLoginState.type === 'device') {
            target.emit('login-smsCodeVerify', pendingLoginState.data)
            return
        }
        if (pendingLoginState.type === 'auth') {
            target.emit('login-verify', pendingLoginState.data)
        }
    },
    async sendOnlineData(target?: Socket) {
        if (!bot || !botLifecycle.isCurrentBot(bot)) {
            if (target) {
                adapter.loggedIn = false
                target.emit('requestSetup', userConfig.account)
                adapter.replayPendingLoginState(target)
            }
            return
        }
        sendOnlineState(target)
        if (storage) {
            await clients.sendRoomSnapshot(storage, target)
        }
    },
    async getRoamingStamp(no_cache: boolean | undefined, cb) {
        const roaming_stamp = (await bot.getRoamingStamp(no_cache)).data || []
        let stamps = []

        for (let index: number = roaming_stamp.length - 1; index >= 0; index--) {
            const stamp: RoamingStamp = {
                id: index,
                url: roaming_stamp[index],
            }

            stamps.push(stamp)
        }

        cb(stamps)
    },

    async getSystemMsg(cb) {
        const msgs = (await bot.getSystemMsg()).data
        let ret_msg = {}
        for (let index in msgs) {
            const flag = msgs[index].flag
            ret_msg[flag] = { ...msgs[index] }
            //ret_msg.push({flag: {...msgs[index]}})
        }

        cb(ret_msg)
    },

    async handleRequest(
        type: 'friend' | 'group',
        flag: string,
        accept: boolean = true,
        cb?: (res: { ok: boolean; code?: number; error?: string }) => void,
    ) {
        const ack = typeof cb === 'function' ? cb : undefined
        try {
            let res: any
            switch (type) {
                case 'friend':
                    res = await bot.setFriendAddRequest(flag, accept)
                    break
                case 'group':
                    res = await bot.setGroupAddRequest(flag, accept)
                    break
                default:
                    ack?.({ ok: false, error: `未知请求类型: ${type}` })
                    return null
            }
            const code =
                typeof res?.error?.code === 'number'
                    ? res.error.code
                    : typeof res?.retcode === 'number'
                      ? res.retcode
                      : typeof res?.result === 'number'
                        ? res.result
                        : 0
            if (res?.error || code !== 0) {
                const errMsg = res?.error?.message || res?.emsg || `错误码 ${code}`
                console.warn('handleRequest failed:', type, flag, accept, res)
                clients.messageError(`处理验证请求失败：${errMsg}`)
                ack?.({ ok: false, code, error: errMsg })
                return res
            }
            ack?.({ ok: true })
            return res
        } catch (e: any) {
            const errMsg = String(e?.message || e)
            console.error('handleRequest error:', type, flag, accept, e)
            clients.messageError(`处理验证请求失败：${errMsg}`)
            ack?.({ ok: false, error: errMsg })
            return null
        }
    },
    sliderLogin(ticket: string) {
        if (!bot || !botLifecycle.isCurrentBot(bot)) {
            broadcast('login-error', '登录会话已失效，请重新登录')
            return
        }
        try {
            const res = bot.sliderLogin(ticket) as unknown
            if (res && typeof (res as Promise<unknown>).catch === 'function') {
                void (res as Promise<unknown>).catch((error) => {
                    const msg = error instanceof Error ? error.message : String(error || '滑块验证失败')
                    broadcast('login-error', msg)
                })
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error || '滑块验证失败')
            broadcast('login-error', msg)
        }
    },

    acquireGfs(gin: number) {
        const gfs = bot.acquireGfs(gin)
        return new Proxy(gfs, {
            get(target, prop, receiver) {
                if (prop === 'upload') {
                    return (
                        file: string | Buffer | Uint8Array | ArrayBuffer | SharedArrayBuffer,
                        pid = '/',
                        name?: string,
                        callback?: (percentage: string) => void,
                    ) => {
                        if (typeof file === 'string') {
                            return uploadGroupFileReliable(bot, gin, file, pid, name, callback)
                        }
                        return target.upload(file, pid, name, callback)
                    }
                }
                const value = Reflect.get(target, prop, receiver)
                return typeof value === 'function' ? value.bind(target) : value
            },
        })
    },
    submitSmsCode(smsCode: string) {
        if (!bot || !botLifecycle.isCurrentBot(bot)) {
            broadcast('login-error', '登录会话已失效，请重新登录')
            return
        }
        try {
            const res = (smsCode === 'sendSmsCode' ? bot.sendSMSCode() : bot.submitSMSCode(smsCode)) as unknown
            if (res && typeof (res as Promise<unknown>).catch === 'function') {
                void (res as Promise<unknown>).catch((error) => {
                    const msg = error instanceof Error ? error.message : String(error || '短信验证失败')
                    broadcast('login-error', msg)
                })
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error || '短信验证失败')
            broadcast('login-error', msg)
        }
    },
    randomDevice(username: number) {
        const uin = Number(username)
        if (!Number.isSafeInteger(uin) || uin <= 0) return
        const uinStr = String(uin)
        const dataRoot = path.resolve(require.main ? require.main.path : process.cwd(), 'data')
        const filepath = path.resolve(dataRoot, uinStr)
        if (!filepath.startsWith(dataRoot + path.sep)) return
        const devicepath = path.join(filepath, `device-${uinStr}.json`)
        const randomString = (length: number, num: boolean = false) => {
            let result = ''
            const map = num ? '0123456789' : '0123456789abcdef'
            for (let i = length; i > 0; --i) result += map[crypto.randomInt(0, map.length)]
            return result
        }
        const _genIMEI = () => {
            const imei = `86${randomString(12, true)}`
            function calcSP(imei: string) {
                let sum = 0
                for (let i = 0; i < imei.length; ++i) {
                    if (i % 2) {
                        let j = parseInt(imei[i]) * 2
                        sum += (j % 10) + Math.floor(j / 10)
                    } else {
                        sum += parseInt(imei[i])
                    }
                }
                return (100 - sum) % 10
            }
            return imei + calcSP(imei)
        }
        const imei = _genIMEI()
        const md5 = (data: string) => crypto.createHash('md5').update(data).digest()
        const device = `{
        "--begin--":    "该设备文件为尝试解决${uinStr}的风控时随机生成。",
        "--version--":  2,
        "product":      "M2012K11AC",
        "device":       "alioth",
        "board":        "alioth",
        "brand":        "Redmi",
        "model":        "ILPP ${randomString(4).toUpperCase()}",
        "wifi_ssid":    "Redmi-${randomString(7).toUpperCase()}",
        "bootloader":   "U-boot",
        "android_ver":  "${randomString(4)}.${randomString(6, true)}.${randomString(4, true)}",
        "boot_id":      "${crypto.randomUUID()}",
        "proc_version": "Linux version 4.19.157-${randomString(13)} (android-build@xiaomi.com)",
        "mac_address":  "02:00:00:00:00:00",
        "ip_address":   "192.168.${randomString(2, true)}.${randomString(2, true)}",
        "imei":         "${imei}",
        "android_id":   "${md5(imei).toString('hex').slice(0, 16)}",
        "incremental":  "${randomString(10, true)}",
        "--end--":      "修改后可能需要重新验证设备。"
    }`
        if (fs.existsSync(filepath)) {
            fs.rmSync(filepath, { recursive: true, force: true })
        }
        fs.mkdirSync(filepath, { recursive: true, mode: 0o755 })
        fs.writeFileSync(devicepath, device, { mode: 0o600 })
        if (bot && bot.uin === uin) {
            loginError = true
        }
    },
    async sendPacket(type: string, cmd: string, body: any, cb) {
        if (type === 'Uni') cb(await bot.sendUni(cmd, pb.encode(body)))
        else cb(await bot.sendOidb(cmd, pb.encode(body)))
    },
    async preloadImages(urls: string[]) {
        const ret = await bot.preloadImages(urls)
        if (ret.error) return false
        else return true
    },

    flashTransferRequest(
        request: FlashTransferRequest,
        progress?: (value: number) => void,
    ): Promise<FlashTransferResponse> {
        return runFlashTransferRequest(bot as unknown as FlashTransferProtocolClient, request, progress)
    },

    /** 透传收藏管理动作，并将协议错误转换为可跨 IPC / Bridge 传输的结果。 */
    async favoritesRequest(request: FavoriteRequest): Promise<FavoriteResponse> {
        const client = bot as unknown as FavoriteProtocolClient
        const operations = {
            list: ['getFavoriteList', [request?.options || {}]],
            get: ['getFavorite', [request?.cid]],
            add: ['addFavorite', [request?.favorite]],
            edit: ['editFavorite', [request?.cid, request?.changes]],
            delete: ['deleteFavorite', [request?.cid]],
            groups: ['getFavoriteGroups', []],
            addGroup: ['addFavoriteGroup', [request?.name]],
            editGroup: ['editFavoriteGroup', [request?.groupId, request?.name]],
            deleteGroup: ['deleteFavoriteGroup', [request?.groupId]],
            move: ['setFavoriteGroup', [request?.cid, request?.groupId]],
            space: ['getFavoriteSpace', []],
            fileUrl: ['getFavoriteFileUrl', [request?.cid, request?.fid]],
        } as const
        if (!request || !Object.prototype.hasOwnProperty.call(operations, request.action))
            return { ok: false, error: '无效的收藏操作' }
        const [method, args] = operations[request.action]
        if (!client || typeof client[method] !== 'function')
            return { ok: false, error: '当前协议库不支持收藏管理，请更新 oicq 后重新登录' }
        try {
            const result = await client[method].apply(client, args)
            if (result.retcode !== 0)
                return { ok: false, error: result.error?.message || '收藏操作失败', code: result.error?.code }
            return { ok: true, data: result.data }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : '收藏操作失败' }
        }
    },

    async getLoginDevices(cb) {
        const devices = await bot.getDevLoginInfo()
        if (devices.error) {
            console.error(devices.error)
            cb([])
            return
        }
        cb(devices.data)
    },
    async deleteLoginDevice(flag: string) {
        return await bot.delDevLoginInfo(flag)
    },

    async getPrivateFileUrl(fileId: string, cb?: (url: string) => void): Promise<string> {
        if (!fileId || !bot || typeof (bot as any).getC2CFileUrl !== 'function') {
            cb?.('')
            return ''
        }
        try {
            const res = await (bot as any).getC2CFileUrl(fileId)
            const url = !res?.error && typeof res?.data === 'string' ? res.data : ''
            cb?.(url)
            return url
        } catch (error) {
            console.error('getPrivateFileUrl error:', error)
            cb?.('')
            return ''
        }
    },

    async getSelfProfile(): Promise<SelfProfileResponse> {
        try {
            const ntProfile = await parseOidb0xfe1Profile(bot.uin)
            let resolvedNickname = ntProfile.nickname || ''
            let resolvedSignature = ntProfile.signature || ''
            if (!resolvedNickname) {
                let res: Ret<any> | undefined
                try {
                    res = await (bot as any).getStrangerInfo(bot.uin, true)
                } catch {
                    res = await bot.getStrangerInfo(bot.uin).catch(() => undefined)
                }
                const data = res?.data as any
                resolvedNickname = cleanProfileText(data?.nickname) || cleanProfileText(bot.nickname)
                if (!resolvedSignature) {
                    resolvedSignature =
                        cleanProfileText(data?.signature) ||
                        cleanProfileText(data?.sign) ||
                        cleanProfileText(data?.description)
                }
            }
            return {
                ok: true,
                profile: {
                    uin: bot.uin,
                    nickname: resolvedNickname,
                    signature: resolvedSignature,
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
            const ret = await (bot as any).setNickname(clean)
            assertOicqRet(ret, '设置昵称失败')
            // oicq.setNickname 不会自动刷新 bot.nickname 缓存，需同步更新后再广播
            ;(bot as any).nickname = clean
            sendOnlineState()
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setSelfSignature(signature: string): Promise<SelfProfileActionResult> {
        try {
            const text = typeof signature === 'string' ? signature : ''
            const client = bot as any
            let ret: any
            if (typeof client.setSignature === 'function') {
                ret = await client.setSignature(text)
            } else if (typeof client.setDescription === 'function') {
                ret = await client.setDescription(text)
            } else {
                return { ok: false, error: '当前协议库不支持修改个性签名' }
            }
            assertOicqRet(ret, '设置个性签名失败')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setSelfAvatar(file: Buffer | string): Promise<SelfProfileActionResult> {
        try {
            let input: Buffer | string
            if (Buffer.isBuffer(file)) {
                input = file
            } else if (file.startsWith('base64://')) {
                input = Buffer.from(file.slice('base64://'.length), 'base64')
            } else if (/^https?:\/\//i.test(file)) {
                input = file
            } else {
                const filePath = file.startsWith('file://') ? new URL(file) : file
                input = await fs.promises.readFile(filePath)
            }
            const client = bot as any
            let ret: any
            if (typeof client.setPortrait === 'function') {
                ret = await client.setPortrait(input)
            } else if (typeof client.setAvatar === 'function') {
                ret = await client.setAvatar(input)
            } else {
                return { ok: false, error: '当前协议库不支持修改头像' }
            }
            assertOicqRet(ret, '设置头像失败')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
}

const processMessage = createProcessMessage(adapter)

export default adapter as Omit<
    typeof adapter,
    'setMessageReaction' | 'getMessageReactionUsers' | 'replayPendingLoginState'
> &
    Pick<Adapter, 'setMessageReaction' | 'getMessageReactionUsers'> & {
        replayPendingLoginState?: (target: Socket) => void
    }
