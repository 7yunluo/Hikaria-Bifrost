import type oicqAdapter from './oicqAdapter'
import { config, saveUserConfig, userConfig } from '../providers/configManager'
import LoginForm from '@icalingua/types/LoginForm'
import StorageProvider from '@icalingua/types/StorageProvider'
import { MessageCalendarResponse } from '@icalingua/types/MessageCalendar'
import { normalizeCalendarTzOffsetMinutes } from '@icalingua/storage-providers/MessageCalendar'
import MongoStorageProvider from '@icalingua/storage-providers/MongoStorageProvider'
import RedisStorageProvider from '@icalingua/storage-providers/RedisStorageProvider'
import SQLStorageProvider from '@icalingua/storage-providers/SQLStorageProvider'
import { broadcast, broadcastDatabaseUpgradeProgress } from '../providers/socketIoProvider'
import OnebotClient, { GroupMessage } from '../clients/OnebotClient'
import Room, { RoomNotifyMode } from '@icalingua/types/Room'
import { inferNotifyMode, normalizeNotifyMode, notifyModeToPriority, priorityToNotifyMode } from '../utils/notifyMode'
import { cleanProfileText } from '../utils/cleanProfileText'
import ChatGroup from '@icalingua/types/ChatGroup'
import { FavoriteRequest, FavoriteResponse } from '@icalingua/types/Favorites'
import { SelfProfileActionResult, SelfProfileResponse } from '@icalingua/types/SelfProfile'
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
    MediaFile,
    MemberBaseInfo,
    MemberInfo,
    MessageElem,
    PrivateMessageEventData,
    Ret,
} from 'oicq-icalingua-plus-plus'
import Message from '@icalingua/types/Message'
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
import crypto from 'crypto'
import SearchableFriend from '@icalingua/types/SearchableFriend'
import { isArrayLike } from 'lodash'
import createRoom from '../utils/createRoom'
import md5 from 'md5'
import path from 'path'
import fsP from 'fs/promises'
import { acquireUploadedFile, isValidUploadHash, releaseUploadedFile } from '../utils/uploadFileManager'
import { normalizeImageSummary } from '../utils/oicqProtocolPatches'

let bot: OnebotClient
let loginForm: LoginForm
let storage: StorageProvider
let sendOnlineDataInterval: ReturnType<typeof setInterval> | null = null
let rkeyInterval: ReturnType<typeof setInterval> | null = null
const activeOnebotRoomFetches = new Map<number, { promise: Promise<FetchRoomHistoryResult>; stopRequested: boolean }>()
const selfRecallTracker = createSelfRecallTracker()
let uin: number
let bkn: number = 0
let nickname: string
let online = true
let backendInfo = ''
let loadingOnlineStatus = false
let loadingBackendInfo = false

const sendOnlineState = (target?: Socket) =>
    clients.sendOnlineData({ online, nick: nickname, uin, sysInfo: getSysInfo() + backendInfo, bkn: 0 }, target)

// 群成员信息缓存
const MEMBER_CACHE_TTL = 5 * 60 * 1000 // 5分钟
const memberInfoCache = new Map<string, { info: MemberInfo; timestamp: number }>()

const onebotGroupMembersFetcher = createGroupMembersFetcher<MemberInfo>({
    fetchOnce: async (groupId) => {
        const data = await bot.getGroupMemberList(groupId, true)
        return (data || []).map((them) => ({
            ...them,
            rank: '',
            shutup_time: 0,
            update_time: 0,
            sex: them.sex as Gender,
            level: Number(them.level),
            role: them.role as GroupRole,
        }))
    },
})
let lastReceivedMessageInfo = {
    timestamp: 0,
    id: 0,
}
let rkey: {
    type: 'private' | 'group'
    rkey: string
    created_at: number
    ttl: string
}[] = []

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
            e.forEach(async (e) => {
                //更新群的名称
                if (e.roomId > -1) return
                try {
                    const group = await bot.getGroupInfo(-e.roomId)
                    if (group && group.group_name !== e.roomName) {
                        await storage.updateRoom(e.roomId, { roomName: group.group_name })
                    }
                } catch (e) {
                    console.error(e)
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

const reportLatestMessageRead = async (roomId: number, messages?: Message[]) => {
    const list = messages ?? (await storage.fetchMessages(roomId, {}, 10)) ?? []
    for (let i = list.length - 1; i >= 0; i--) {
        const id = list[i]?._id
        if (typeof id === 'string' && Number.isFinite(Number(id))) {
            adapter.reportRead(id)
            return
        }
    }
}
const attachEventHandler = () => {
    bot.on('message', async (data) => {
        if (data.time !== lastReceivedMessageInfo.timestamp) {
            lastReceivedMessageInfo.timestamp = data.time
            lastReceivedMessageInfo.id = 0
        }
        const now = new Date(data.time * 1000)
        const groupId = data.message_type === 'group' ? data.group_id : undefined
        const nonSelfId = data.user_id === uin ? data.target_id : data.user_id
        const senderId = data.sender.user_id
        let roomId = groupId ? -groupId : nonSelfId
        if (await storage.isChatIgnored(roomId)) return
        const isSelfMsg = uin === senderId
        let senderName: string
        if (groupId && (<GroupMessage>data).anonymous) senderName = (<GroupMessage>data).anonymous.name
        else if (groupId && isSelfMsg) senderName = 'You'
        else if (groupId) senderName = (data.sender as MemberBaseInfo).card || data.sender.nickname
        else {
            let info: Awaited<ReturnType<typeof bot.getStrangerInfo>>
            try {
                info = await bot.getStrangerInfo(senderId)
            } catch (e) {
                console.log('无法 getStrangerInfo', e)
            }
            senderName =
                info?.remark ||
                (data.sender as FriendInfo).remark ||
                info?.nickname ||
                data.sender.nickname ||
                String(senderId)
        }
        const group = groupId ? await bot.getGroupInfo(groupId) : null
        let roomName = groupId ? group?.group_name || String(groupId) : senderName

        const message: Message = {
            senderId: senderId,
            username: senderName,
            content: '',
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            _id: data.message_id,
            role: (data.sender as MemberBaseInfo).role,
            title: groupId && (<GroupMessage>data).anonymous ? '匿名' : (data.sender as MemberBaseInfo).title,
            files: [],
            anonymousId: groupId && (<GroupMessage>data).anonymous ? (<GroupMessage>data).anonymous.id : null,
            anonymousflag: groupId && (<GroupMessage>data).anonymous ? (<GroupMessage>data).anonymous.flag : null,
        }

        let room = await storage.getRoom(roomId)
        if (!room) {
            if (!groupId && data.post_type === 'message_sent') {
                const info = await adapter.getFriendInfo(nonSelfId)
                roomName = info?.remark || info?.nickname || roomName || String(roomId)
            }
            // create room
            room = createRoom(roomId, roomName)
            await storage.addRoom(room)
        } else {
            if (!room.roomName.startsWith(roomName) && data.post_type === 'message') {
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
            const regetMsg = await adapter.getMsg(data.message_id.toString())
            if (!regetMsg.error && regetMsg.data) {
                message.content = ''
                await processMessage(regetMsg.data.message, message, lastMessage, roomId)
            }
        }

        // 自动回复消息作为小通知短暂显示
        // if ('auto_reply' in data && data.auto_reply) {
        //     clients.message(message.content)
        //     return
        // }

        const at = message.at
        if (at) {
            room.at = at
            room.atMessageId = String(message._id)
        }

        if (!room.priority) {
            room.priority = groupId ? 2 : 4
        }

        //可能要发通知，所以由客户端来决定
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
        // 加上同一秒收到消息的id，防止消息乱序
        room.utime = data.time * 1000 + lastReceivedMessageInfo.id
        room.lastMessage = lastMessage
        message.time = data.time * 1000 + lastReceivedMessageInfo.id
        lastReceivedMessageInfo.id++
        if (await storage.isChatIgnored(senderId)) message.hide = true
        clients.addMessage(room.roomId, message)
        await storage.updateRoom(roomId, room)
        clients.updateRoom(room)
        storage.addMessage(roomId, message)
        if (config.custom && data.post_type === 'message') {
            try {
                require('../custom').onMessage(data, bot)
            } catch (e) {
                clients.messageError('自定义插件出错')
                console.error(e)
            }
        }
    })
    bot.on('friendRecall', async (data) => {
        const existing = await storage.getMessage(data.user_id, data.message_id)
        if (existing && Number(existing.senderId) === Number(uin)) {
            await handleSelfRecalledMessage(storage, data.user_id, String(data.message_id), selfRecallTracker, {
                selfUin: uin,
                fallbackSenderId: uin,
            })
            return
        }
        clients.deleteMessage(data.message_id.toString())
        storage.updateMessage(data.user_id, data.message_id, { deleted: true, reveal: false })
    })
    bot.on('groupRecall', async (data) => {
        const roomId = -data.group_id
        if (isRecalledBySelf({ selfUin: uin, operatorId: data.operator_id })) {
            await handleSelfRecalledMessage(storage, roomId, String(data.message_id), selfRecallTracker, {
                selfUin: uin,
                fallbackSenderId: data.user_id,
            })
            return
        }
        clients.deleteMessage(data.message_id.toString())
        storage.updateMessage(roomId, data.message_id, { deleted: true, reveal: false })
    })
    bot.on('friendPoke', async (data) => {
        const roomId = data.user_id == uin ? data.target_id : data.user_id
        if (await storage.isChatIgnored(roomId)) return
        const room = await storage.getRoom(roomId)
        const operator = data.sender_id || data.user_id
        const nors: any[] = data.raw_info || []
        if (room) {
            room.utime = data.time * 1000
            let msg = ''
            let qqCount = 0
            for (const nor of nors) {
                switch (nor.type) {
                    case 'qq':
                        qqCount++
                        if (qqCount === 1) {
                            if (operator != uin) msg += room.roomName
                            else msg += '你'
                            break
                        }
                        if (qqCount === 2) {
                            if (operator == data.target_id) msg += '自己'
                            else if (data.target_id != uin) msg += room.roomName
                            else msg += '你'
                            break
                        }
                        break
                    case 'img':
                        msg += '<ica:img>'
                        break
                    case 'nor':
                        if (typeof nor.txt === 'string') msg += nor.txt
                        break
                }
            }
            if (!msg.trim()) return
            room.lastMessage = {
                content: msg.replace(/<ica:img>/g, ''),
                username: null,
                timestamp: formatDate('hh:mm'),
                userId: operator,
            }
            const message: Message = {
                username: '',
                content: msg,
                senderId: data.sender_id,
                timestamp: formatDate('hh:mm:ss'),
                date: formatDate('yyyy/MM/dd'),
                _id: data.time,
                system: true,
                time: data.time * 1000,
                files: nors
                    .filter((it) => it.type === 'img')
                    .map((it) => ({
                        url: it.src,
                        type: 'image/gif',
                    })),
            }
            clients.addMessage(roomId, message)
            clients.updateRoom(room)
            storage.updateRoom(room.roomId, room)
            storage.addMessage(roomId, message)
        }
    })
    bot.on('groupPoke', async (data) => {
        if (await storage.isChatIgnored(-data.group_id)) return
        const room = await storage.getRoom(-data.group_id)
        if (room) {
            room.utime = data.time * 1000
            const operatorId = 'sender_id' in data ? (data.sender_id as number) : data.user_id
            const operatorObj = await bot.getGroupMemberInfo(data.group_id, operatorId, false)
            const operator = operatorObj.card ? operatorObj.card : operatorObj.nickname
            const userObj = await bot.getGroupMemberInfo(data.group_id, data.target_id, false)
            const user = userObj.card ? userObj.card : userObj.nickname
            const nors: any[] = data.raw_info?.filter((it) => (it.type as any) === 'nor') || []
            let msg = ''
            if (operatorId !== uin) msg += operator
            else msg += '你'
            msg += nors[0]?.txt || '戳了戳'
            if (data.target_id === operatorId) msg += '自己'
            else if (data.target_id === uin) msg += '你'
            else msg += user
            if (nors[1]?.txt) msg += nors[1]?.txt
            room.lastMessage = {
                content: msg,
                username: null,
                timestamp: formatDate('hh:mm'),
                userId: operatorId,
            }
            const message: Message = {
                username: '',
                content: msg,
                senderId: operatorId,
                timestamp: formatDate('hh:mm:ss'),
                date: formatDate('yyyy/MM/dd'),
                _id: data.time,
                system: true,
                time: data.time * 1000,
                files: [],
            }
            clients.addMessage(room.roomId, message)
            clients.updateRoom(room)
            storage.updateRoom(room.roomId, room)
            storage.addMessage(room.roomId, message)
        }
    })
    bot.on('groupIncrease', async (data) => {
        const now = new Date(data.time * 1000)
        const groupId = data.group_id
        const senderId = data.user_id
        const roomId = -groupId
        if (await storage.isChatIgnored(roomId)) return
        const userInfo = await bot.getGroupMemberInfo(data.group_id, data.user_id)
        const message: Message = {
            _id: `${now.getTime()}-${groupId}-${senderId}`,
            content: `${userInfo.nickname} 加入了本群`,
            username: userInfo.nickname,
            senderId,
            time: data.time * 1000,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (!room) {
            const group = await bot.getGroupInfo(groupId)
            let roomName = groupId.toString()
            if (group && group.group_name) {
                roomName = group.group_name
            }
            // create room
            room = createRoom(roomId, roomName)
            await storage.addRoom(room)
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
    })
    bot.on('groupDecrease', async (data) => {
        const now = new Date(data.time * 1000)
        const groupId = data.group_id
        const senderId = data.user_id
        let operator: Awaited<ReturnType<OnebotClient['getGroupMemberInfo']>>
        try {
            operator = await bot.getGroupMemberInfo(groupId, data.operator_id)
        } catch {}
        let roomId = -groupId
        if (await storage.isChatIgnored(roomId)) return
        let userDisplay = senderId.toString()
        try {
            const userInfo = await bot.getGroupMemberInfo(groupId, senderId)
            userDisplay = `${userInfo.card || userInfo.nickname}(${senderId})`
        } catch (e) {
            try {
                const userInfo = await bot.getStrangerInfo(senderId)
                userDisplay = `${userInfo.remark || userInfo.nickname}(${senderId})`
            } catch (e2) {
                console.log(e, e2)
            }
        }
        const message: Message = {
            _id: `${now.getTime()}-${groupId}-${senderId}`,
            content:
                userDisplay +
                (data.sub_type === 'leave'
                    ? ' 离开了本群'
                    : ` 被 ${operator?.card ? operator?.card : operator?.nickname} 踢了`),
            username: data.user_id.toString(),
            senderId: data.operator_id,
            time: data.time * 1000,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (!room) {
            const group = await bot.getGroupInfo(groupId)
            let roomName = groupId.toString()
            if (group && group.group_name) {
                roomName = group.group_name
            }
            // create room
            room = createRoom(roomId, roomName)
            await storage.addRoom(room)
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
    })
    bot.on('groupBan', async (data) => {
        const roomId = -data.group_id
        if (await storage.isChatIgnored(roomId)) return
        const now = new Date(data.time * 1000)
        const operator = await bot.getGroupMemberInfo(data.group_id, data.operator_id)
        let mutedUserName: string
        let muteAll = false
        if (data.user_id === 0) muteAll = true
        else if (data.user_id === 80000000) mutedUserName = '匿名用户'
        else {
            const mutedUser = await bot.getGroupMemberInfo(data.group_id, data.user_id)
            mutedUserName = mutedUser ? mutedUser.card || mutedUser.nickname : data.user_id.toString()
        }
        let content = `${operator.card || operator.nickname} `
        if (muteAll && data.duration > 0) content += '开启了全员禁言'
        else if (muteAll) content += '关闭了全员禁言'
        else if (data.duration === 0) content += `将 ${mutedUserName} 解除禁言`
        else content += `禁言 ${mutedUserName} ${data.duration / 60} 分钟`
        const message: Message = {
            _id: `mute-${now.getTime()}-${data.user_id}-${data.operator_id}`,
            content,
            username: operator.card || operator.nickname,
            senderId: data.operator_id,
            time: data.time * 1000,
            timestamp: formatDate('hh:mm:ss', now),
            date: formatDate('yyyy/MM/dd', now),
            system: true,
            files: [],
        }
        let room = await storage.getRoom(roomId)
        if (!room) {
            const group = await bot.getGroupInfo(data.group_id)
            let roomName = data.group_id.toString()
            if (group && group.group_name) {
                roomName = group.group_name
            }
            // create room
            room = createRoom(roomId, roomName)
            await storage.addRoom(room)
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
    })
    bot.on('groupAdmin', async (data) => {
        console.log(data)
        const roomId = -data.group_id
        if (await storage.isChatIgnored(roomId)) return
        const now = new Date(data.time * 1000)
        const newAdmin = await bot.getGroupMemberInfo(data.group_id, data.user_id)
        let content =
            data.sub_type === 'set'
                ? `群主设置 ${newAdmin.card || newAdmin.nickname}(${data.user_id}) 为管理员`
                : `群主取消了 ${newAdmin.card || newAdmin.nickname}(${data.user_id}) 的管理员资格`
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
            const group = await bot.getGroupInfo(data.group_id)
            let roomName = data.group_id.toString()
            if (group && group.group_name) {
                roomName = group.group_name
            }
            // create room
            room = createRoom(roomId, roomName)
            await storage.addRoom(room)
        }
        room.utime = data.time * 1000
        room.lastMessage = {
            content: message.content,
            username: '',
            timestamp: formatDate('hh:mm', now),
            userId: data.user_id,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    })
    bot.on('groupTitle', async (data) => {
        console.log(data)
        const roomId = -data.group_id
        if (await storage.isChatIgnored(roomId)) return
        const now = new Date(data.time * 1000)
        const member = await bot.getGroupMemberInfo(data.group_id, data.user_id)
        let content = `恭喜 ${member.nickname}(${data.user_id}) 获得群主授予的 ${data.title} 头衔`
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
            const group = await bot.getGroupInfo(data.group_id)
            let roomName = data.group_id.toString()
            if (group && group.group_name) {
                roomName = group.group_name
            }
            // create room
            room = createRoom(roomId, roomName)
            await storage.addRoom(room)
        }
        room.utime = data.time * 1000
        room.lastMessage = {
            content: message.content,
            username: '',
            timestamp: formatDate('hh:mm', now),
            userId: data.user_id,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    })
    bot.on('friendAdd', async (data) => {
        const now = new Date(data.time * 1000)
        const senderId = data.user_id
        const roomId = senderId
        const friend = await bot.getStrangerInfo(data.user_id)
        const roomName = friend.nickname
        const message: Message = {
            _id: `${now.getTime()}-${senderId}-friendIncrease`,
            content: '你们成为了好友',
            username: friend.nickname,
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
            room = createRoom(roomId, roomName)
            await storage.addRoom(room)
        }
        room.utime = data.time * 1000
        room.lastMessage = {
            content: message.content,
            username: '',
            timestamp: formatDate('hh:mm', now),
            userId: data.user_id,
        }
        clients.addMessage(roomId, message)
        clients.updateRoom(room)
        storage.updateRoom(roomId, room)
        storage.addMessage(roomId, message)
    })
}

const refreshRkey = async () => {
    const rkeyy = await bot.getRkey()
    if (isArrayLike(rkeyy)) {
        rkey = rkeyy
    }
    console.log('Rkey 已刷新', rkeyy)
}

const replaceRkey = (url: string) => {
    if (!rkey.length) return url
    if (!url) return url
    if (
        !url.startsWith('https://multimedia.nt.qq.com.cn/download') &&
        !url.startsWith('https://gchat.qpic.cn/download')
    ) {
        return url
    }

    const u = new URL(url)
    let r = ''
    switch (u.searchParams.get('appid')) {
        case '1406':
            r = rkey.find((it) => it.type === 'private')?.rkey
            break
        case '1407':
            r = rkey.find((it) => it.type === 'group')?.rkey
            break
        default:
            return url
    }
    if (!r) return url
    if (r.startsWith('&rkey=')) r = r.slice('&rkey='.length)
    u.searchParams.set('rkey', r)
    return u.toString()
}

const adapter: typeof oicqAdapter = {
    isMessageSearchIndexReady: () => storage?.isMessageSearchIndexReady?.() === true,
    validateMessageSearchIndex: () => storage?.validateMessageSearchIndex?.() || Promise.resolve(),
    migrateLegacyAtMessages: () => storage?.migrateLegacyAtMessages?.() || Promise.resolve(),
    loggedIn: false,
    async createBot(form: LoginForm) {
        try {
            bot = new OnebotClient(config.onebot)
            await bot.connect()
            const loginInfo = await bot.getLoginInfo()
            uin = loginInfo.user_id
            nickname = loginInfo.nickname
            loginForm = form
            loginForm.username = loginInfo.user_id
            await initStorage()
            attachEventHandler()
            adapter.loggedIn = true
            if (sendOnlineDataInterval) clearInterval(sendOnlineDataInterval)
            sendOnlineDataInterval = setInterval(() => void adapter.sendOnlineData().catch(console.error), 1000 * 60)
            userConfig.account = loginForm
            saveUserConfig()
            await adapter.sendOnlineData()
            refreshRkey()
            if (rkeyInterval) clearInterval(rkeyInterval)
            rkeyInterval = setInterval(refreshRkey, 1000 * 60 * 10)
        } catch (e) {
            console.error('连接 OneBot 服务端失败:', e)
            adapter.loggedIn = false
            const msg = e instanceof Error ? e.message : String(e)
            broadcast('login-error', '连接 OneBot 服务端失败: ' + msg)
        }
    },
    async sendOnlineData(target?: Socket) {
        sendOnlineState(target)
        if (!target && !loadingOnlineStatus) {
            loadingOnlineStatus = true
            void bot
                .getStatus()
                .then((status) => {
                    if (online === status.online) return
                    online = status.online
                    sendOnlineState()
                })
                .catch(console.error)
                .finally(() => {
                    loadingOnlineStatus = false
                })
        }
        if (!target && !backendInfo && !loadingBackendInfo) {
            loadingBackendInfo = true
            void bot
                .getVersionInfo()
                .then((info) => {
                    backendInfo = `\n\nOneBot Backend: ${info.app_name} ${info.app_version}`
                    if (info.runtime_os && info.runtime_version) {
                        backendInfo += `\n${info.runtime_os} ${info.runtime_version}`
                    }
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
    async getMsg(id: string) {
        const message = await bot.getMessage(Number(id))
        return {
            data:
                message.message_type === 'group'
                    ? ({
                          message: message.message,
                          message_id: message.message_id.toString(),
                          sub_type: 'normal',
                          message_type: 'group',
                          atme: false,
                          block: false,
                          group_id: message.group_id,
                          group_name: '',
                          font: '',
                          anonymous: null,
                          sender: {
                              user_id: message.sender.user_id,
                              age: 0,
                              nickname: message.sender.nickname,
                              card: '',
                              sex: 'unknown',
                              role: 'member',
                              title: '',
                              area: '',
                              level: 0,
                          },
                          user_id: message.sender.user_id,
                          bubble_id: 0,
                          time: message.time,
                          post_type: 'message',
                          reply(...args: any) {},
                          seqid: 0,
                          self_id: uin,
                          raw_message: message.raw_message,
                      } as GroupMessageEventData)
                    : ({
                          user_id: message.sender.user_id,
                          message: message.message,
                          message_id: message.message_id.toString(),
                          self_id: uin,
                          raw_message: message.raw_message,
                          time: message.time,
                          post_type: 'message',
                          reply(...args: any) {},
                          sub_type: 'friend',
                          font: '',
                          bubble_id: 0,
                          sender: {
                              user_id: message.sender.user_id,
                              age: 0,
                              sex: 'unknown',
                              nickname: message.sender.nickname,
                              remark: message.sender.nickname,
                          },
                          auto_reply: false,
                          message_type: 'private',
                      } as PrivateMessageEventData),
            error: null,
            status: 'ok',
            retcode: 0,
        }
    },
    async handleRequest(
        type: 'friend' | 'group',
        flag: string,
        accept: boolean = true,
        cb?: (res: { ok: boolean; error?: string }) => void,
    ) {
        const ack = typeof cb === 'function' ? cb : undefined
        try {
            switch (type) {
                case 'friend':
                    await bot.setFriendAddRequest(flag, accept)
                    break
                case 'group':
                    await bot.setGroupAddRequest(flag, accept)
                    break
                default: {
                    const errMsg = `未知请求类型: ${type}`
                    clients.messageError(`处理验证请求失败：${errMsg}`)
                    ack?.({ ok: false, error: errMsg })
                    return null
                }
            }
            ack?.({ ok: true })
        } catch (e: any) {
            const errMsg = String(e?.message || e)
            console.error('handleRequest error:', type, flag, accept, e)
            clients.messageError(`处理验证请求失败：${errMsg}`)
            ack?.({ ok: false, error: errMsg })
        }
        return null
    },
    async getGroupFileMeta(gin: number, fid: string, resolve) {
        const data = await bot.getGroupFileUrl(gin, fid, 0)
        resolve({ url: data.url })
    },
    async getForwardMsg(resId: string, fileName: string, resolve) {
        try {
            const history = await bot.getForwardMessage(resId)
            const messages = []
            for (let i = 0; i < history.messages.length; i++) {
                const data = history.messages[i]
                const message: Message = {
                    senderId: data.sender.user_id,
                    username: data.sender.nickname,
                    content: '',
                    timestamp: formatDate('hh:mm:ss', new Date(data.time * 1000)),
                    date: formatDate('yyyy/MM/dd', new Date(data.time * 1000)),
                    _id: i.toString(),
                    time: data.time * 1000,
                    files: [],
                    bubble_id: 0,
                }
                await processMessage(data.content || (data as any).message, message, {})
                messages.push(message)
            }
            resolve(messages)
        } catch (e) {
            console.log(e)
            const res: [Message] = [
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
            ]
            resolve(res)
        }
    },
    async sendGroupSign(gin: number) {
        await bot.sendGroupSign(gin)
    },
    sendButtonCallback(groupId: number, msgSeq: number, appid: number, id: string, data: string): any {
        clients.messageError('暂不支持此功能')
    },
    async getGroups(resolve) {
        const groups = await bot.getGroupList()
        const groupsAll: Array<GroupInfo & { sc: string }> = groups.map((it) => ({
            group_id: it.group_id,
            group_name: it.group_name,
            group_remark: '',
            shutup_time_me: 0,
            grade: it.group_level,
            create_time: it.group_create_time,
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
            if (!isChunkedFile && file?.type?.startsWith('audio') && hasMediaPayload && media?.[0]?.b64) {
                const rawB64 = media[0].b64.replace(/^data:.+;base64,/, '')
                let audioHash: string | undefined
                try {
                    audioHash = crypto.createHash('sha256').update(Buffer.from(rawB64, 'base64')).digest('hex')
                } catch {
                    // ignore hash errors
                }
                const recordChain = [{ type: 'record', data: { file: 'base64://' + rawB64 } }] as any
                try {
                    const res =
                        roomId > 0
                            ? await bot.sendPrivateMessage(roomId, recordChain)
                            : await bot.sendGroupMessage(-roomId, recordChain)
                    markSent(extractMessageIdFromResult(res))
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e)
                    clients.notifyError({ title: '语音发送失败', message: msg })
                    markFailed(msg, audioHash)
                } finally {
                    clients.closeLoading()
                }
                return
            }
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
                const isVideo = Boolean(file.asVideo && file.type?.toLowerCase().startsWith('video/'))
                void (async () => {
                    try {
                        let res: unknown
                        if (isVideo) {
                            const videoChain = [{ type: 'video', data: { file: `file://${filePath}` } }] as any
                            res =
                                roomId > 0
                                    ? await bot.sendPrivateMessage(roomId, videoChain)
                                    : await bot.sendGroupMessage(-roomId, videoChain)
                        } else if (roomId > 0) {
                            res = await bot.sendPrivateFile(roomId, filePath, fileName)
                        } else {
                            res = await bot.gfsUpload(-roomId, filePath, fileName, '/')
                        }
                        markSent(extractMessageIdFromResult(res))
                    } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e)
                        const errMsg = (isVideo ? '视频发送失败 ' : '文件上传失败 ') + msg
                        clients.messageError(errMsg)
                        markFailed(errMsg, file.path)
                        console.error(e)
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
            const appendMedia = (index: number) => {
                const img = media?.[index]
                if (!img || consumedMedia.has(index)) return
                const rawB64 = img.b64 ? img.b64.replace(/^data:.+;base64,/, '') : null
                if (img.type?.startsWith('audio/')) {
                    if (rawB64) rememberMediaHash(rawB64)
                    const recordFile = img.fid || (rawB64 ? 'base64://' + rawB64 : img.url)
                    if (recordFile) {
                        chain.push({
                            type: 'record',
                            data: { file: recordFile },
                        })
                    }
                } else if (img.b64) {
                    rememberMediaHash(rawB64)
                    const summary = normalizeImageSummary(img.summary) ?? normalizeImageSummary(imageSummary)
                    chain.push({
                        type: 'image',
                        data: {
                            file: 'base64://' + rawB64,
                            type: sticker ? 'face' : 'image',
                            // @ts-ignore
                            sub_type: sticker ? 1 : 0,
                            ...(summary ? { summary } : {}),
                        },
                    })
                } else if (img.url) {
                    const summary = normalizeImageSummary(img.summary) ?? normalizeImageSummary(imageSummary)
                    chain.push({
                        type: 'image',
                        data: {
                            file: img.url,
                            type: sticker ? 'face' : 'image',
                            // @ts-ignore
                            sub_type: sticker ? 1 : 0,
                            url: img.url.replace(/\\/g, '/'),
                            ...(summary ? { summary } : {}),
                        },
                    })
                }
                consumedMedia.add(index)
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
                        appendMedia(mediaIndex)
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
                media.forEach((_, index) => appendMedia(index))
            } else if (file) {
                const summary = normalizeImageSummary(imageSummary)
                chain.push({
                    type: 'image',
                    data: {
                        file: file.path,
                        type: sticker ? 'face' : 'image',
                        // @ts-ignore
                        sub_type: sticker ? 1 : 0,
                        url: file.path,
                        ...(summary ? { summary } : {}),
                    },
                })
            }
            if (messageType === 'text') {
                const idReg = content.match(/\[QLottie: (\d+)\,(\d+)\]/)
                if (idReg && idReg.length >= 3 && content === idReg[0]) {
                    const qlottie = idReg[1]
                    const faceId = idReg[2]
                    chain.length = 0
                    chain.push({
                        type: 'face',
                        data: {
                            id: Number.parseInt(faceId, 10),
                            qlottie: qlottie,
                        },
                    })
                }
            }
            //发送消息链
            try {
                let data: { message_id: number }
                if (roomId > 0) data = await bot.sendPrivateMessage(roomId, chain)
                else data = await bot.sendGroupMessage(-roomId, chain)
                markSent(extractMessageIdFromResult(data))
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
    async renewMessage(roomId: number, messageId: string, message: Message) {
        const res = await adapter.getMsg(messageId)
        if (!res.error) {
            const data = res.data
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
            if (res.error.message !== 'msg not exists') clients.messageError('错误：' + res.error.message)
            else clients.messageError('错误：该消息不存在。')
        }
    },
    async deleteMessage(roomId: number, messageId: string) {
        await bot.deleteMessage(Number(messageId))
        await handleSelfRecalledMessage(storage, roomId, messageId, selfRecallTracker, { selfUin: uin })
    },
    async getFriendInfo(user_id: number): Promise<FriendInfo> {
        const data = await bot.getStrangerInfo(user_id)
        return {
            remark: data.nickname,
            sex: data.sex as Gender,
            user_id: data.user_id,
            age: data.age,
            nickname: data.nickname,
        }
    },
    async getFriendsFallback(cb) {
        const friends = await bot.getFriendList()
        const list: SearchableFriend[] = friends.map((them) => ({
            user_id: them.user_id,
            age: 0,
            sex: 'unknown',
            nickname: them.nickname,
            remark: them.remark,
            uin: them.user_id,
            nick: them.nickname,
            sc: (them.nickname + them.remark + them.user_id).toUpperCase(),
        }))
        cb(list)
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
            if (!data) return undefined
            const info = {
                ...data,
                rank: '',
                shutup_time: 0,
                update_time: 0,
                sex: data.sex as Gender,
                level: Number(data.level),
                role: data.role as GroupRole,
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
    async setGroupNick(group: number, nick: string): Promise<{ ok: boolean; error?: string }> {
        return adapter.setGroupCard(group, uin, nick)
    },
    async getGroupMembers(group: number, resolve) {
        try {
            const all = await onebotGroupMembersFetcher.fetch(group)
            if (!all.length) {
                clients.messageError('获取群成员列表失败')
            }
            resolve(all)
        } catch (e) {
            clients.messageError('获取群成员列表失败')
            resolve([])
        }
    },
    reportRead(messageId: string): any {
        bot.markMessageAsRead(Number(messageId))
    },
    async makeForward(
        fakes: FakeMessage | Iterable<FakeMessage>,
        dm?: boolean,
        origin?: number,
        target?: number,
    ): Promise<any> {
        if (!target) {
            clients.notify({
                title: '未实现',
                message: '未实现',
            })
            return
        }
        if (!isArrayLike(fakes)) {
            fakes = [fakes as FakeMessage]
        }
        if (!Array.isArray(fakes)) {
            fakes = Array.from(fakes as Iterable<FakeMessage>)
        }
        const nodes = (fakes as Array<FakeMessage>).map((data) => ({
            type: 'node',
            data,
        })) as { type: 'node'; data: any }[]
        if (dm) {
            await bot.sendPrivateForwardMessage(target, nodes)
        } else {
            await bot.sendGroupForwardMessage(-target, nodes)
        }
    },
    async setGroupBan(gin: number, memberUin: number, duration = 0): Promise<{ ok: boolean; error?: string }> {
        try {
            if (memberUin === 0) await bot.setGroupWholeBan(gin, duration > 0)
            else await bot.setGroupBan(gin, memberUin, duration)
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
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
    async addFriend(_gin = 0, _uin: number, _comment = ''): Promise<{ ok: boolean; error?: string }> {
        return { ok: false, error: '当前 OneBot 适配器暂不支持主动发送好友申请' }
    },
    async deleteFriend(memberUin: number, block = false): Promise<{ ok: boolean; error?: string }> {
        const cleanUin = Number.isFinite(Number(memberUin)) ? Math.trunc(Number(memberUin)) : 0
        if (cleanUin <= 0) return { ok: false, error: '无效的好友 QQ 号' }
        try {
            await bot.deleteFriend(cleanUin, Boolean(block))
            await adapter.removeChat(cleanUin).catch(() => {})
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async inviteFriend(_gin: number, _memberUin: number): Promise<{ ok: boolean; error?: string }> {
        return { ok: false, error: '当前 OneBot 适配器暂不支持主动邀请好友进群' }
    },
    async setGroupKick(
        gin: number,
        memberUin: number,
        rejectAddRequest = false,
    ): Promise<{ ok: boolean; error?: string }> {
        try {
            await bot.setGroupKick(gin, memberUin, Boolean(rejectAddRequest))
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupLeave(gin: number, isDismiss = false): Promise<{ ok: boolean; error?: string }> {
        try {
            await bot.setGroupLeave(gin, Boolean(isDismiss))
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupCard(gin: number, memberUin: number, card: string): Promise<{ ok: boolean; error?: string }> {
        try {
            await bot.setGroupCard(gin, memberUin, typeof card === 'string' ? card : '')
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupAdmin(gin: number, memberUin: number, enable: boolean): Promise<{ ok: boolean; error?: string }> {
        try {
            await bot.setGroupAdmin(gin, memberUin, Boolean(enable))
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setGroupSpecialTitle(
        gin: number,
        memberUin: number,
        title: string,
        duration = -1,
    ): Promise<{ ok: boolean; error?: string }> {
        try {
            await bot.setGroupSpecialTitle(gin, memberUin, typeof title === 'string' ? title : '', duration)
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
        _gin: number,
        messageId: string,
        isSet: boolean,
        msgSeq?: number,
    ): Promise<{ ok: boolean; error?: string }> {
        try {
            const parsedId = Number(messageId)
            const msgId =
                Number.isFinite(parsedId) && parsedId !== 0
                    ? Math.trunc(parsedId)
                    : typeof msgSeq === 'number' && Number.isFinite(msgSeq) && msgSeq > 0
                      ? Math.trunc(msgSeq)
                      : NaN
            if (!Number.isFinite(msgId)) {
                return { ok: false, error: '无法解析消息 ID' }
            }
            if (isSet) {
                await bot.setEssenceMsg(msgId)
            } else {
                await bot.deleteEssenceMsg(msgId)
            }
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async getGroupEssenceMessages(
        gin: number,
    ): Promise<{ ok: boolean; messages?: any[]; isEnd?: boolean; error?: string }> {
        try {
            const list = await bot.getEssenceMsgList(Math.abs(gin))
            return {
                ok: true,
                messages: Array.isArray(list) ? list : [],
                isEnd: true,
            }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async getGroupHonorInfo(gin: number, type = 'all'): Promise<{ ok: boolean; data?: any; error?: string }> {
        try {
            const data = await bot.getGroupHonorInfo(Math.abs(gin), type || 'all')
            return { ok: true, data }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async getFriend(uin: number, resolve: (friend: FriendInfo) => any) {
        const list = await bot.getFriendList()
        const friend = list.find((f) => f.user_id === uin)
        resolve(friend && { ...friend, age: 0, sex: 'unknown' })
    },
    async getUserProfile(uin: number, resolve: (profile: any) => any) {
        try {
            const [stranger, list] = await Promise.all([
                bot.getStrangerInfo(uin, true).catch(() => null),
                bot.getFriendList().catch(() => []),
            ])
            const friend = list.find((f) => f.user_id === uin)
            resolve({
                user_id: uin,
                nickname: cleanProfileText(stranger?.nickname) || cleanProfileText(friend?.nickname),
                remark: cleanProfileText(friend?.remark) || cleanProfileText(stranger?.remark),
                sex: cleanProfileText(stranger?.sex),
                age: Number(stranger?.age) > 0 ? Number(stranger?.age) : 0,
                birthday: '',
                area: '',
                signature:
                    cleanProfileText(stranger?.sign) ||
                    cleanProfileText(stranger?.longNick) ||
                    cleanProfileText(stranger?.personal_note),
                isFriend: Boolean(friend),
            })
        } catch {
            resolve(null)
        }
    },
    async getGroup(gin: number, resolve: (group: GroupInfo) => any) {
        const it = await bot.getGroupInfo(gin)
        await resolve({
            group_id: it.group_id,
            group_name: it.group_name,
            group_remark: '',
            shutup_time_me: 0,
            grade: it.group_level,
            create_time: it.group_create_time,
            active_member_count: 0,
            last_join_time: 0,
            last_sent_time: 0,
            max_admin_count: 0,
            owner_id: 0,
            max_member_count: it.max_member_count,
            member_count: it.member_count,
            shutup_time_whole: 0,
            update_time: 0,
        })
    },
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
    getNTPicURLbyFileid(fileId: string, appid: string, resolve): Promise<string> {
        if (appid !== '1406' && appid !== '1407') {
            resolve('')
            return
        }
        const baseUrl = `https://multimedia.nt.qq.com.cn/download?appid=${appid}&fileid=${fileId}`
        const replaced = replaceRkey(baseUrl)
        resolve(replaced !== baseUrl && /[?&]rkey=/i.test(replaced) ? replaced : '')
        return
    },
    stopFetchingHistory(roomId?: number) {
        if (typeof roomId === 'number' && Number.isFinite(roomId) && roomId !== 0) {
            const entry = activeOnebotRoomFetches.get(roomId)
            if (entry) entry.stopRequested = true
            return
        }
        for (const entry of activeOnebotRoomFetches.values()) {
            entry.stopRequested = true
        }
    },
    async fetchHistory(
        messageId: string,
        roomId: number,
        currentLoadedMessagesCount: number = 0,
        ack?: (res: FetchRoomHistoryResult) => void,
    ): Promise<FetchRoomHistoryResult> {
        const existing = activeOnebotRoomFetches.get(roomId)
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
            console.log(`${roomId} 开始拉取消息`)
            let room = await storage.getRoom(roomId)
            const initialRoomName = room?.roomName || String(Math.abs(roomId))
            clients.messageSuccess('开始拉取消息')

            let totalCount = 0
            let scannedCount = 0
            let pages = 0
            const minDate = config.fetchHistoryMinDate ? new Date(config.fetchHistoryMinDate).getTime() : null
            let reachedMinDate = false
            let stopped = false
            let fetchError: string | undefined
            let bestLastMessage: Room['lastMessage'] | null = null
            let bestLastMessageTime = 0
            let lastAppliedRoomTime = Number(room?.utime || 0)
            let cursorMessageId = messageId

            while (true) {
                if (fetchState.stopRequested) {
                    stopped = true
                    break
                }
                try {
                    const parsedSeq = Number(cursorMessageId)
                    const seqArg = Number.isFinite(parsedSeq) && parsedSeq > 0 ? parsedSeq : undefined
                    const history = await (roomId > 0
                        ? bot.getPrivateMessageHistory(roomId, seqArg)
                        : bot.getGroupMessageHistory(-roomId, seqArg))
                    pages++
                    const batchMessages: Message[] = []
                    let batchBestLastMessage: Room['lastMessage'] | null = null
                    let batchBestTime = 0
                    for (let i = 0; i < history.messages.length; i++) {
                        const data = history.messages[i]
                        if (minDate && data.time * 1000 < minDate) {
                            reachedMinDate = true
                            continue
                        }
                        const message: Message = {
                            senderId: data.sender.user_id,
                            username:
                                'group_id' in data
                                    ? data.group_id
                                        ? data.anonymous
                                            ? data.anonymous.name
                                            : data.sender.nickname
                                        : data.sender.nickname
                                    : data.sender.nickname,
                            content: '',
                            timestamp: formatDate('hh:mm:ss', new Date(data.time * 1000)),
                            date: formatDate('yyyy/MM/dd', new Date(data.time * 1000)),
                            _id: data.message_id,
                            time: data.time * 1000,
                            role: (data.sender as MemberBaseInfo).role,
                            title:
                                (data as GroupMessage).group_id && (data as GroupMessage).anonymous
                                    ? '匿名'
                                    : (data.sender as MemberBaseInfo).title,
                            files: [],
                            anonymousId:
                                (data as GroupMessage).group_id && (data as GroupMessage).anonymous
                                    ? (data as GroupMessage).anonymous.id
                                    : null,
                            anonymousflag:
                                (data as GroupMessage).group_id && (data as GroupMessage).anonymous
                                    ? (data as GroupMessage).anonymous.flag
                                    : null,
                            bubble_id: 0,
                        }
                        const lastMsgDraft: { content?: string } = { content: '' }
                        try {
                            await processMessage(data.message, message, lastMsgDraft, roomId, true)
                            if (await storage.isChatIgnored(message.senderId)) message.hide = true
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
                    const firstOwnMsg = batchMessages[0]
                    const firstMsgExists = firstOwnMsg && (await storage.getMessage(roomId, firstOwnMsg._id as string))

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

                    const nextAnchor = batchMessages.length > 0 ? String(batchMessages[0]._id || '') : ''
                    const willStop =
                        reachedMinDate ||
                        history.messages.length < 2 ||
                        batchMessages.length === 0 ||
                        !nextAnchor ||
                        nextAnchor === cursorMessageId ||
                        !firstOwnMsg ||
                        Boolean(firstMsgExists) ||
                        fetchState.stopRequested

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

                    if (reachedMinDate) break
                    if (history.messages.length < 2 || batchMessages.length === 0) break
                    if (!nextAnchor || nextAnchor === cursorMessageId) break
                    cursorMessageId = nextAnchor
                    if (!firstOwnMsg || firstMsgExists) break
                    if (fetchState.stopRequested) {
                        stopped = true
                        break
                    }
                } catch (e) {
                    console.log(e)
                    fetchError = e instanceof Error ? e.message : String(e)
                    clients.messageError('错误：' + fetchError)
                    break
                }
            }

            console.log(`${roomId} 已拉取 ${totalCount} 条消息`)
            if (!fetchError) {
                clients.messageSuccess(`已拉取 ${totalCount} 条消息`)
            }
            const refreshed =
                (await storage.fetchMessages(roomId, {}, (Number(currentLoadedMessagesCount) || 0) + 20)) || []
            clients.setMessages(roomId, refreshed)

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
            if (activeOnebotRoomFetches.get(roomId) === fetchState) {
                activeOnebotRoomFetches.delete(roomId)
            }
        })
        fetchState.promise = trackedPromise
        activeOnebotRoomFetches.set(roomId, fetchState)
        return trackedPromise
    },

    async fetch7DaysHistory(_options?: any, ack?: any) {
        const res = { ok: false, totalRooms: 0, updatedRooms: 0, syncedMessages: 0, error: '暂不支持该操作' }
        clients.messageError('暂不支持该操作')
        if (typeof _options === 'function') _options(res)
        else if (typeof ack === 'function') ack(res)
        return res
    },
    async getCookies(domain: any, resolve) {
        const res = await bot.getCookies(domain)
        bkn = Number(res.bkn)
        resolve(res.cookies)
    },
    async getRoamingStamp(no_cache: boolean | undefined, cb) {
        cb((await bot.getCustomStickers()).map((url, id) => ({ url, id })))
    },

    // 存储动作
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
                const group = await bot.getGroupInfo(gid)
                if (group) client.emit('setShutUp', false)
                else {
                    client.emit('setShutUp', true)
                    client.emit('message', '你已经不是群成员了')
                }
            } else {
                client.emit('setShutUp', false)
            }
        }
        const messages = (await storage.fetchMessages(roomId, options || {}, 20)) || []
        if (messages.length && initialPage) {
            void reportLatestMessageRead(roomId, messages).catch(console.error)
        }
        for (const message of messages) {
            if (message.file?.url) {
                message.file.url = replaceRkey(message.file?.url)
            }
            if (Array.isArray(message.files)) {
                for (const file of message.files) {
                    if (file.url) {
                        file.url = replaceRkey(file.url)
                    }
                }
            }
            if (message.replyMessage?.file?.url) {
                message.replyMessage.file.url = replaceRkey(message.replyMessage.file?.url)
            }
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
        for (const message of messages) {
            if (message.file?.url) {
                message.file.url = replaceRkey(message.file?.url)
            }
            if (Array.isArray(message.files)) {
                for (const file of message.files) {
                    if (file.url) {
                        file.url = replaceRkey(file.url)
                    }
                }
            }
        }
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
        for (const message of messages) {
            if (message.file?.url) {
                message.file.url = replaceRkey(message.file?.url)
            }
            if (Array.isArray(message.files)) {
                for (const file of message.files) {
                    if (file.url) {
                        file.url = replaceRkey(file.url)
                    }
                }
            }
        }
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
                    day.previewImageUrl = replaceRkey(day.previewImageUrl)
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
        for (const message of messages) {
            if (message.file?.url) {
                message.file.url = replaceRkey(message.file?.url)
            }
            if (Array.isArray(message.files)) {
                for (const file of message.files) {
                    if (file.url) {
                        file.url = replaceRkey(file.url)
                    }
                }
            }
        }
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
        for (const message of messages) {
            if (message.file?.url) {
                message.file.url = replaceRkey(message.file?.url)
            }
            if (Array.isArray(message.files)) {
                for (const file of message.files) {
                    if (file.url) {
                        file.url = replaceRkey(file.url)
                    }
                }
            }
        }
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
    getUnreadCount: async (priority: 1 | 2 | 3 | 4 | 5, resolve) => resolve(await storage.getUnreadCount(priority)),
    getFirstUnreadRoom: async (priority: 1 | 2 | 3 | 4 | 5, resolve) =>
        resolve(await storage.getFirstUnreadRoom(priority)),
    getRoom: async (roomId: number, resolve) => resolve(await storage.getRoom(roomId)),
    getMessageFromStorage: (roomId: number, msgId: string) => storage.getMessage(roomId, msgId),
    async getIgnoredChats(resolve) {
        resolve(await storage.getIgnoredChats())
    },
    removeIgnoredChat(roomId: number): any {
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
    async sendGroupPoke(gin: number, uin: number) {
        if (gin == uin) {
            await bot.sendFriendPoke(uin)
            return
        }
        await bot.sendGroupPoke(gin, uin)
    },

    // 本地动作
    getUin: () => uin,
    getNickname: () => nickname || '',
    async renewMessageURL(roomId: number, messageId: string | number, URL) {
        clients.renewMessageURL(messageId, URL)
    },
    getBkn: () => bkn,

    acquireGfs(gid: number) {
        const ls = async (fid?: string) => {
            let res: Awaited<ReturnType<typeof bot.gfsListDir>>
            if (!fid || fid === '/') {
                res = await bot.gfsListRoot(gid)
            } else {
                res = await bot.gfsListDir(gid, fid)
            }
            return [
                ...res.folders.map(
                    (it) =>
                        ({
                            fid: it.folder_id,
                            pid: fid || '/',
                            name: it.folder_name,
                            user_id: Number(it.creator),
                            create_time: Number(it.create_time),
                            file_count: Number(it.total_file_count),
                            is_dir: true,
                        }) satisfies GfsDirStat,
                ),
                ...res.files.map(
                    (it) =>
                        ({
                            fid: it.file_id,
                            pid: fid || '/',
                            name: it.file_name,
                            user_id: Number(it.uploader),
                            create_time: Number(it.modify_time),
                            size: Number(it.size),
                            duration: it.dead_time,
                            busid: it.busid,
                            md5: '',
                            sha1: '',
                            download_times: it.download_times,
                        }) satisfies GfsFileStat,
                ),
            ]
        }
        const download = (fid) => {
            return bot.gfsDownloadUrl(gid, fid)
        }
        return {
            gid,
            ls,
            dir: ls,
            stat: download,
            mkdir: (name) => {
                return bot.gfsMkdir(gid, name)
            },
            upload: async (file: MediaFile, pid?: string, name?: string) => {
                if (typeof file === 'object') {
                    const p = path.join('/app/.config/QQ/NapCat/temp', md5(file as Uint8Array))
                    await fsP.writeFile(p, file as any)
                    file = p
                }
                try {
                    await bot.gfsUpload(gid, file, name || path.basename(file), pid || '/')
                } finally {
                    if (typeof file === 'string' && file.startsWith('/app/.config/QQ/NapCat/temp')) {
                        await fsP.unlink(file).catch(() => {})
                    }
                }
            },
            download,
        } as any
    },
    getPrivateFileUrl: async (fileId: string, cb?: (url: string) => void) => {
        try {
            const { url } = await bot.getPrivateFileUrl(fileId)
            cb?.(url || '')
        } catch (error) {
            console.error('getPrivateFileUrl error:', error)
            cb?.('')
        }
    },

    // 未支持动作
    disabledFeatures: ['IdLogin', 'OnlineStatus'],
    supportsNotificationSync: false,
    async sendPacket(type: string, cmd: string, body: any, cb) {
        cb()
    },
    async preloadImages(urls: string[]) {
        return false
    },
    async getSystemMsg(cb) {
        cb({})
    },
    setOnlineStatus(status: number) {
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
    async deleteLoginDevice(flag: string) {
        return null
    },
    async getSelfProfile(): Promise<SelfProfileResponse> {
        try {
            let info: Awaited<ReturnType<typeof bot.getStrangerInfo>> | null = null
            try {
                info = await bot.getStrangerInfo(uin, true)
            } catch {
                info = null
            }
            const loginInfo = info ? null : await bot.getLoginInfo().catch(() => null)
            return {
                ok: true,
                profile: {
                    uin,
                    nickname: info?.nickname || loginInfo?.nickname || nickname || '',
                    signature: info?.longNick || info?.sign || info?.personal_note || '',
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
            await bot.setQqProfile({ nickname: clean })
            nickname = clean
            sendOnlineState()
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },
    async setSelfSignature(signature: string): Promise<SelfProfileActionResult> {
        try {
            const payload: { nickname?: string; personal_note?: string } = {
                personal_note: typeof signature === 'string' ? signature : '',
            }
            if (nickname) payload.nickname = nickname
            await bot.setQqProfile(payload)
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
                const buf = await fsP.readFile(file)
                uri = `base64://${buf.toString('base64')}`
            }
            await bot.setQqAvatar(uri)
            return { ok: true }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    },

    // 没必要实现的动作
    logOut() {
        return storage?.close()
    },
    randomDevice(username: number) {},
    reLogin() {},
    sliderLogin(ticket: string) {},
    submitSmsCode(smsCode: string) {},
}

const processMessage = createProcessMessage(adapter)

export default adapter
