import { FlashTransfer, type FlashTransferMetadata } from 'oicq-icalingua-plus-plus'
import crypto from 'crypto'
import fs from 'fs'
import type {
    FlashTransferRequest,
    FlashTransferResponse,
    FlashTransferUploadTicket,
} from '@icalingua/types/FlashTransfer'
import Message from '@icalingua/types/Message'
import MessagePageOptions, { MessagePagination, MessageSearchPagination } from '@icalingua/types/MessagePage'
import type { MessageCalendarResponse } from '@icalingua/types/MessageCalendar'
import type { StickerSearchPage } from '@icalingua/types/StickerSearch'
import { FavoriteRequest, FavoriteResponse } from '@icalingua/types/Favorites'
import type { SelfProfileActionResult, SelfProfileResponse } from '@icalingua/types/SelfProfile'
import { Server, Socket } from 'socket.io'
import type {
    MessageReactionRequest,
    MessageReactionUsersRequest,
    MessageReactionUsersResponse,
} from '@icalingua/types/Message'
import type oicqAdapter from '../adapters/oicqAdapter'
import gfsTokenManager from '../utils/gfsTokenManager'
import sendImgTokenManager from '../utils/sendImgTokenManager'
import { getStickerSyncManager } from '../utils/stickerSyncManager'
import { getDraftSyncManager, type DraftSyncSetInput } from '../utils/draftSyncManager'
import {
    getScheduledMessageManager,
    type ScheduledMessageCreateInput,
    type ScheduledMessageUpdateInput,
} from '../utils/scheduledMessageManager'
import { getAiAssistantSyncManager } from '../utils/aiAssistantSyncManager'
import { getAiConfigManager, sanitizeAiModelConfig, sanitizeAiWebSearchConfig } from '../utils/aiConfigManager'
import { testWebSearchConfig } from '../utils/aiWebSearchClient'
import { getAiAssistantRuntime } from '../utils/aiAssistantRuntime'
import { getAiWorkspaceManager } from '../utils/aiWorkspaceManager'
import { getAiWorkspaceTerminal } from '../utils/aiWorkspaceTerminal'
import { fetchAvailableAiModels, testAiConnection } from '../utils/aiLlmClient'
import { config, userConfig } from '../providers/configManager'
import {
    acquireUploadedFile,
    deleteUploadedFile,
    releaseUploadedFile,
    requestUpload,
    uploadFile,
} from '../utils/uploadFileManager'
import type { SendMessageAck, SendMessageStatusResult } from '@icalingua/types/SendMessageParams'
import type SendMessageParams from '@icalingua/types/SendMessageParams'
import { sendMessageDedup } from '../utils/sendMessageDedup'
import type { MultiKeywordSearchRequest, MultiKeywordSearchResponse } from '../utils/multiKeywordSearch'
import type { ServerUpdateChannel } from '@icalingua/types/ServerUpdate'
import { getServerUpdateManager } from '../services/serverUpdate'
import registerVoiceHandlers from './registerVoiceHandlers'

const isMessagePaginationValid = (page: MessagePagination): boolean =>
    typeof page === 'number' ||
    (!!page &&
        Number.isFinite(page.time) &&
        Number.isSafeInteger(page.roomId) &&
        (typeof page.id === 'string' || Number.isFinite(page.id)))

export default (io: Server, socket: Socket, adapter: typeof oicqAdapter) => {
    registerVoiceHandlers(io, socket)
    socket.on('validateMessageSearchIndex', async (resolve?: (value: { ok: boolean; error?: string }) => void) => {
        try {
            await adapter.validateMessageSearchIndex?.()
            resolve?.({ ok: true })
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('migrateLegacyAtMessages', async (resolve?: (value: { ok: boolean; error?: string }) => void) => {
        try {
            await adapter.migrateLegacyAtMessages?.()
            resolve?.({ ok: true })
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('addRoom', adapter.addRoom)
    socket.on('addChatGroup', adapter.addChatGroup)
    socket.on('updateChatGroup', adapter.updateChatGroup)
    socket.on('removeChatGroup', adapter.removeChatGroup)
    socket.on('deleteMessage', adapter.deleteMessage)
    socket.on('removeMessages', async (payload: unknown, resolve?: (res: unknown) => void) => {
        try {
            const roomId =
                typeof payload === 'object' && payload !== null && 'roomId' in payload
                    ? Number((payload as { roomId: unknown }).roomId)
                    : NaN
            const messageIds =
                typeof payload === 'object' && payload !== null && 'messageIds' in payload
                    ? (payload as { messageIds: unknown }).messageIds
                    : null
            if (!Number.isSafeInteger(roomId) || !Array.isArray(messageIds)) {
                resolve?.({ ok: false, error: '无效的删除参数' })
                return
            }
            if (!adapter.removeMessages) {
                resolve?.({ ok: false, error: '当前 Bridge 适配器不支持删除消息' })
                return
            }
            const res = await adapter.removeMessages(roomId, messageIds)
            resolve?.(res)
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('hideMessage', adapter.hideMessage)
    socket.on(
        'fetchHistory',
        (messageId: string, roomId: number, currentLoadedMessagesCount: number, ack?: (res: unknown) => void) =>
            adapter.fetchHistory(
                messageId,
                roomId,
                currentLoadedMessagesCount,
                typeof ack === 'function' ? ack : undefined,
            ),
    )
    socket.on('fetch7DaysHistory', (arg1?: unknown, arg2?: unknown) => {
        const options = typeof arg1 === 'object' && arg1 !== null ? arg1 : undefined
        const ack = typeof arg1 === 'function' ? arg1 : typeof arg2 === 'function' ? arg2 : undefined
        return (adapter.fetch7DaysHistory as any)(options, ack, socket)
    })
    socket.on('stopFetchingHistory', (roomId?: number) => {
        adapter.stopFetchingHistory?.(roomId)
    })
    socket.on('stopHistorySync', () => {
        adapter.stopHistorySync?.()
    })
    socket.on(
        'fetchMessages',
        (roomId: number, options: MessagePageOptions, resolve: (value: Message[] | PromiseLike<Message[]>) => void) =>
            adapter.fetchMessages(roomId, options || {}, socket, resolve),
    )
    socket.on(
        'fetchImageMessages',
        (
            roomId: number,
            pagination: MessagePagination,
            endTime: number | undefined,
            resolve: (value: Message[] | PromiseLike<Message[]>) => void,
        ) => {
            if (typeof resolve !== 'function') return
            if (!isMessagePaginationValid(pagination)) return resolve([])
            return adapter.fetchImageMessages(roomId, pagination, endTime, socket, resolve)
        },
    )
    socket.on(
        'fetchMessagesAround',
        (
            roomId: number,
            messageId: string,
            before: number,
            after: number,
            resolve: (value: Message[] | PromiseLike<Message[]>) => void,
        ) => adapter.fetchMessagesAround(roomId, messageId, before, after, socket, resolve),
    )
    socket.on(
        'fetchMessageCalendar',
        (
            roomId: number,
            tzOffsetMinutes: number | undefined,
            resolve: (value: MessageCalendarResponse | PromiseLike<MessageCalendarResponse>) => void,
        ) => {
            if (typeof resolve !== 'function') return
            if (typeof roomId !== 'number' || !Number.isFinite(roomId)) {
                resolve({ roomId: 0, tzOffsetMinutes: 0, days: [] })
                return
            }
            return adapter.fetchMessageCalendar(roomId, tzOffsetMinutes, resolve)
        },
    )
    socket.on(
        'resolveUnreadTargetMessageId',
        (roomId: number, unreadCount: number, resolve: (messageId: string | null) => void) =>
            adapter.resolveUnreadTargetMessageId(roomId, unreadCount, (messageId) => {
                if (unreadCount > 0) {
                    getAiRuntime().recordRecentUnreadSnapshot(roomId, unreadCount, messageId)
                }
                resolve(messageId)
            }),
    )
    socket.on('markMessageUnread', (roomId: number, messageId: string, resolve: (unreadCount: number) => void) =>
        adapter.markMessageUnread(roomId, messageId, (unreadCount) => {
            if (unreadCount > 0) {
                getAiRuntime().recordRecentUnreadSnapshot(roomId, unreadCount, messageId)
            }
            resolve(unreadCount)
        }),
    )
    socket.on(
        'fetchMessagesBySender',
        (
            roomId: number,
            senderId: number,
            pagination: MessagePagination,
            snapshotTime: number | undefined,
            resolve: (value: Message[] | PromiseLike<Message[]>) => void,
        ) => {
            if (typeof resolve !== 'function') return
            if (!isMessagePaginationValid(pagination)) return resolve([])
            return adapter.fetchMessagesBySender(roomId, senderId, pagination, snapshotTime, socket, resolve)
        },
    )
    socket.on(
        'searchMessages',
        (
            roomId: number,
            keyword: string,
            pagination: MessageSearchPagination,
            senderId: number | undefined,
            startTime: number | undefined,
            endTime: number | undefined,
            resolve: (value: Message[] | PromiseLike<Message[]>) => void,
        ) => {
            if (typeof resolve !== 'function') return
            if (!isMessagePaginationValid(pagination)) {
                resolve([])
                return
            }
            adapter.searchMessages(
                roomId,
                keyword,
                pagination,
                senderId ?? undefined,
                startTime ?? undefined,
                endTime ?? undefined,
                socket,
                resolve,
            )
        },
    )
    socket.on(
        'searchMessagesMulti',
        async (
            request: MultiKeywordSearchRequest | undefined,
            resolve?: (value: MultiKeywordSearchResponse) => void,
        ) => {
            if (typeof resolve !== 'function') return
            try {
                if (typeof adapter.searchMessagesMulti !== 'function') {
                    resolve({
                        ok: false,
                        indexReady: false,
                        totalHits: 0,
                        elapsedMs: 0,
                        clusters: [],
                        error: '当前 Bridge 适配器不支持多关键词批量检索',
                    })
                    return
                }
                resolve(await adapter.searchMessagesMulti(request || {}))
            } catch (error) {
                resolve({
                    ok: false,
                    indexReady: false,
                    totalHits: 0,
                    elapsedMs: 0,
                    clusters: [],
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        },
    )
    socket.on('getFirstUnreadRoom', adapter.getFirstUnreadRoom)
    socket.on('getForwardMsg', adapter.getForwardMsg)
    socket.on('getGroups', adapter.getGroups)
    socket.on('getGroupFileMeta', adapter.getGroupFileMeta)
    socket.on('getRoom', adapter.getRoom)
    socket.on('getUnreadCount', adapter.getUnreadCount)
    socket.on('ignoreChat', adapter.ignoreChat)
    socket.on('pinRoom', adapter.pinRoom)
    socket.on('reLogin', adapter.reLogin)
    socket.on('removeChat', adapter.removeChat)
    socket.on('revealMessage', adapter.revealMessage)
    socket.on('renewMessage', adapter.renewMessage)
    socket.on('renewMessageURL', adapter.renewMessageURL)
    socket.on(
        'searchEmoticons',
        async (keyword: string, cursor: string, reply: (value: StickerSearchPage | { error: string }) => void) => {
            if (typeof reply !== 'function') return
            try {
                reply(await adapter.searchEmoticons(keyword, cursor))
            } catch (error) {
                reply({ error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on('setMessageReaction', async (request: MessageReactionRequest, reply: (error: string | null) => void) => {
        if (typeof reply !== 'function') return
        try {
            if (!adapter.setMessageReaction) throw new Error('当前 Bridge 适配器不支持表情回应')
            await adapter.setMessageReaction(request)
            reply(null)
        } catch (error) {
            reply(error instanceof Error ? error.message : String(error))
        }
    })
    socket.on(
        'getMessageReactionUsers',
        async (request: MessageReactionUsersRequest, reply: (value: MessageReactionUsersResponse) => void) => {
            if (typeof reply !== 'function') return
            try {
                if (!adapter.getMessageReactionUsers) {
                    reply({
                        users: [],
                        totalCount: 0,
                        isComplete: false,
                        source: 'partial',
                        error: '当前 Bridge 适配器不支持查看表情回应成员',
                    })
                    return
                }
                reply(await adapter.getMessageReactionUsers(request))
            } catch (error) {
                reply({
                    users: [],
                    totalCount: 0,
                    isComplete: false,
                    source: 'partial',
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        },
    )
    socket.on('sendGroupPoke', adapter.sendGroupPoke)
    socket.on('sendGroupSign', adapter.sendGroupSign)
    socket.on('reportRead', (messageId: string) => {
        if (typeof messageId === 'string' && messageId) {
            adapter.reportRead?.(messageId)
        }
    })
    socket.on('sendMessage', (params: SendMessageParams, ack?: (res: SendMessageAck) => void) => {
        const reply = typeof ack === 'function' ? ack : undefined
        void Promise.resolve(adapter.sendMessage(params, reply)).catch((error) => {
            console.error('sendMessage unhandled error:', error)
            reply?.({
                ok: false,
                status: 'failed',
                ...(params?.clientMsgId ? { clientMsgId: params.clientMsgId } : {}),
                error: error instanceof Error ? error.message : String(error),
            })
        })
    })
    socket.on('getSendMessageStatus', (clientMsgId: unknown, reply?: (res: SendMessageStatusResult) => void) => {
        if (typeof reply !== 'function') return
        reply(sendMessageDedup.getStatus(clientMsgId))
    })
    socket.on('setOnlineStatus', adapter.setOnlineStatus)
    socket.on('setRoomAutoDownload', adapter.setRoomAutoDownload)
    socket.on('setRoomAutoDownloadPath', adapter.setRoomAutoDownloadPath)
    socket.on('setRoomPriority', adapter.setRoomPriority)
    socket.on('setRoomNotifyMode', adapter.setRoomNotifyMode)
    socket.on('syncNotificationSettings', adapter.syncNotificationSettings)
    socket.on('updateMessage', adapter.updateMessage)
    socket.on('updateRoom', adapter.updateRoom)
    socket.on('getCookies', adapter.getCookies)
    socket.on('getIgnoredChats', adapter.getIgnoredChats)
    socket.on('removeIgnoredChat', adapter.removeIgnoredChat)
    socket.on('getRoamingStamp', adapter.getRoamingStamp)
    socket.on('getFriendsFallback', adapter.getFriendsFallback)
    socket.on('getGroupMemberInfo', adapter.getGroupMemberInfo)
    socket.on(
        'setGroupNick',
        async (group: number, nick: string, resolve?: (res: { ok: boolean; error?: string }) => void) => {
            try {
                const res = await adapter.setGroupNick(group, nick)
                resolve?.(res && typeof res === 'object' ? res : { ok: true })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on('getGroupMembers', adapter.getGroupMembers)
    socket.on('getSystemMsg', adapter.getSystemMsg)
    socket.on('handleRequest', adapter.handleRequest)
    socket.on(
        'setGroupLeave',
        async (
            gin: number,
            isDismissOrResolve?: boolean | ((res: { ok: boolean; error?: string }) => void),
            maybeResolve?: (res: { ok: boolean; error?: string }) => void,
        ) => {
            const resolve = typeof isDismissOrResolve === 'function' ? isDismissOrResolve : maybeResolve
            const isDismiss = typeof isDismissOrResolve === 'boolean' ? isDismissOrResolve : false
            try {
                const res = await adapter.setGroupLeave(gin, isDismiss)
                resolve?.(res && typeof res === 'object' ? res : { ok: true })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'setGroupKick',
        async (
            gin: number,
            uin: number,
            rejectOrResolve?: boolean | ((res: { ok: boolean; error?: string }) => void),
            maybeResolve?: (res: { ok: boolean; error?: string }) => void,
        ) => {
            const resolve = typeof rejectOrResolve === 'function' ? rejectOrResolve : maybeResolve
            const rejectAddRequest = typeof rejectOrResolve === 'boolean' ? rejectOrResolve : false
            try {
                const res = await adapter.setGroupKick(gin, uin, rejectAddRequest)
                resolve?.(res && typeof res === 'object' ? res : { ok: true })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'setGroupBan',
        async (
            gin: number,
            uin: number,
            durationOrResolve?: number | ((res: { ok: boolean; error?: string }) => void),
            maybeResolve?: (res: { ok: boolean; error?: string }) => void,
        ) => {
            const resolve = typeof durationOrResolve === 'function' ? durationOrResolve : maybeResolve
            const duration = typeof durationOrResolve === 'number' ? durationOrResolve : 0
            try {
                const res = await adapter.setGroupBan(gin, uin, duration)
                resolve?.(res && typeof res === 'object' ? res : { ok: true })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'setGroupCard',
        async (gin: number, uin: number, card: string, resolve?: (res: { ok: boolean; error?: string }) => void) => {
            try {
                if (!adapter.setGroupCard) throw new Error('当前 Bridge 适配器不支持修改群名片')
                resolve?.(await adapter.setGroupCard(gin, uin, card))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'setGroupAdmin',
        async (gin: number, uin: number, enable: boolean, resolve?: (res: { ok: boolean; error?: string }) => void) => {
            try {
                if (!adapter.setGroupAdmin) throw new Error('当前 Bridge 适配器不支持设置管理员')
                resolve?.(await adapter.setGroupAdmin(gin, uin, enable))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'setGroupSpecialTitle',
        async (
            gin: number,
            uin: number,
            title: string,
            durationOrResolve?: number | ((res: { ok: boolean; error?: string }) => void),
            maybeResolve?: (res: { ok: boolean; error?: string }) => void,
        ) => {
            const resolve = typeof durationOrResolve === 'function' ? durationOrResolve : maybeResolve
            const duration = typeof durationOrResolve === 'number' ? durationOrResolve : -1
            try {
                if (!adapter.setGroupSpecialTitle) throw new Error('当前 Bridge 适配器不支持设置专属头衔')
                resolve?.(await adapter.setGroupSpecialTitle(gin, uin, title, duration))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'setGroupName',
        async (gin: number, name: string, resolve?: (res: { ok: boolean; error?: string }) => void) => {
            try {
                if (!adapter.setGroupName) throw new Error('当前 Bridge 适配器不支持修改群名称')
                resolve?.(await adapter.setGroupName(gin, name))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'setGroupEssence',
        async (
            gin: number,
            messageId: string,
            isSet: boolean,
            msgSeqOrResolve?: number | ((res: { ok: boolean; error?: string }) => void),
            msgRandomOrResolve?: number | ((res: { ok: boolean; error?: string }) => void),
            maybeResolve?: (res: { ok: boolean; error?: string }) => void,
        ) => {
            const resolve =
                typeof msgSeqOrResolve === 'function'
                    ? msgSeqOrResolve
                    : typeof msgRandomOrResolve === 'function'
                      ? msgRandomOrResolve
                      : maybeResolve
            const msgSeq = typeof msgSeqOrResolve === 'number' ? msgSeqOrResolve : undefined
            const msgRandom = typeof msgRandomOrResolve === 'number' ? msgRandomOrResolve : undefined
            try {
                if (!adapter.setGroupEssence) throw new Error('当前 Bridge 适配器不支持设置群精华消息')
                resolve?.(await adapter.setGroupEssence(gin, messageId, Boolean(isSet), msgSeq, msgRandom))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'getGroupEssenceMessages',
        async (
            gin: number,
            pageIndexOrResolve?:
                number | ((res: { ok: boolean; messages?: any[]; isEnd?: boolean; error?: string }) => void),
            pageSizeOrResolve?:
                number | ((res: { ok: boolean; messages?: any[]; isEnd?: boolean; error?: string }) => void),
            maybeResolve?: (res: { ok: boolean; messages?: any[]; isEnd?: boolean; error?: string }) => void,
        ) => {
            const resolve =
                typeof pageIndexOrResolve === 'function'
                    ? pageIndexOrResolve
                    : typeof pageSizeOrResolve === 'function'
                      ? pageSizeOrResolve
                      : maybeResolve
            const pageIndex = typeof pageIndexOrResolve === 'number' ? pageIndexOrResolve : 0
            const pageSize = typeof pageSizeOrResolve === 'number' ? pageSizeOrResolve : 20
            try {
                if (!adapter.getGroupEssenceMessages) {
                    throw new Error('当前 Bridge 适配器不支持获取群精华消息')
                }
                resolve?.(await adapter.getGroupEssenceMessages(gin, pageIndex, pageSize))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'getGroupHonorInfo',
        async (
            gin: number,
            typeOrResolve?: string | ((res: { ok: boolean; data?: any; error?: string }) => void),
            maybeResolve?: (res: { ok: boolean; data?: any; error?: string }) => void,
        ) => {
            const resolve = typeof typeOrResolve === 'function' ? typeOrResolve : maybeResolve
            const type = typeof typeOrResolve === 'string' ? typeOrResolve : 'all'
            try {
                if (!adapter.getGroupHonorInfo) throw new Error('当前 Bridge 适配器不支持获取群荣誉信息')
                resolve?.(await adapter.getGroupHonorInfo(gin, type))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on('setGroupAnonymousBan', adapter.setGroupAnonymousBan)
    socket.on('sendButtonCallback', adapter.sendButtonCallback)
    socket.on('setGroupRemark', adapter.setGroupRemark)
    socket.on('setFriendRemark', adapter.setFriendRemark)
    socket.on(
        'addFriend',
        async (
            gin: number,
            uin: number,
            commentOrResolve?: string | ((res: { ok: boolean; error?: string }) => void),
            maybeResolve?: (res: { ok: boolean; error?: string }) => void,
        ) => {
            const resolve = typeof commentOrResolve === 'function' ? commentOrResolve : maybeResolve
            const comment = typeof commentOrResolve === 'string' ? commentOrResolve : ''
            try {
                if (!adapter.addFriend) throw new Error('当前 Bridge 适配器不支持添加好友')
                resolve?.(await adapter.addFriend(gin, uin, comment))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'deleteFriend',
        async (
            uin: number,
            blockOrResolve?: boolean | ((res: { ok: boolean; error?: string }) => void),
            maybeResolve?: (res: { ok: boolean; error?: string }) => void,
        ) => {
            const resolve = typeof blockOrResolve === 'function' ? blockOrResolve : maybeResolve
            const block = typeof blockOrResolve === 'boolean' ? blockOrResolve : false
            try {
                if (!adapter.deleteFriend) throw new Error('当前 Bridge 适配器不支持删除好友')
                resolve?.(await adapter.deleteFriend(uin, block))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'inviteFriend',
        async (gin: number, uin: number, resolve?: (res: { ok: boolean; error?: string }) => void) => {
            try {
                if (!adapter.inviteFriend) throw new Error('当前 Bridge 适配器不支持邀请好友进群')
                resolve?.(await adapter.inviteFriend(gin, uin))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on('makeForward', adapter.makeForward)
    socket.on('login', adapter.createBot)
    socket.on('getAccountConfig', (resolve?: (account: Record<string, unknown>) => void) => {
        if (typeof resolve !== 'function') return
        const { password: _password, ...sanitized } = (userConfig.account || {}) as Record<string, unknown>
        resolve({ ...sanitized, password: '' })
    })
    socket.on('submitSmsCode', adapter.submitSmsCode)
    socket.on('randomDevice', adapter.randomDevice)
    socket.on('requestToken', (cb) => cb(sendImgTokenManager.create()))
    socket.on('requestGfsToken', (gin: number, cb) => cb(gfsTokenManager.create(gin)))
    socket.on('login-verify-reLogin', adapter.reLogin)
    socket.on('login-slider-ticket', adapter.sliderLogin)
    socket.on('getFriend', adapter.getFriend)
    socket.on('getUserProfile', async (uin: number, resolve?: (profile: any) => void) => {
        if (typeof resolve !== 'function') return
        try {
            if (adapter.getUserProfile) {
                await adapter.getUserProfile(uin, resolve)
            } else {
                await adapter.getFriend(uin, resolve)
            }
        } catch {
            resolve(null)
        }
    })
    socket.on('getGroup', adapter.getGroup)
    socket.on('getMsgNewURL', async (id: string, resolve: (url: string) => void) => {
        if (typeof resolve !== 'function') return
        try {
            await adapter.getMsgNewURL(id, resolve)
        } catch {
            resolve('error')
        }
    })
    socket.on('sendPacket', adapter.sendPacket)
    socket.on('getDisabledFeatures', (cb) => typeof cb === 'function' && cb(adapter.disabledFeatures))
    socket.on('requestUpload', requestUpload)
    socket.on('uploadFile', uploadFile)
    socket.on(
        'uploadGroupFile',
        async (
            fileHash: string,
            gid: number,
            pid: string,
            fileName: string,
            cb: (result: { ok: boolean; error?: string }) => void,
        ) => {
            const acquired = acquireUploadedFile(fileHash)
            if (!acquired) {
                cb({ ok: false, error: '文件上传失败：找不到已上传的文件' })
                return
            }
            try {
                await adapter.acquireGfs(gid).upload(acquired.filePath, pid || '/', fileName || acquired.fileName)
                cb({ ok: true })
            } catch (error) {
                console.error('group file upload error:', error)
                cb({ ok: false, error: error instanceof Error ? error.message : String(error) })
            } finally {
                releaseUploadedFile(fileHash)
            }
        },
    )
    const flashUploadTasks = new Map<
        string,
        { metadata: FlashTransferMetadata[]; total: number; registered: boolean }
    >()
    const flashUploadTickets = new Map<string, { task_id: string; ticket: FlashTransferUploadTicket }>()
    let flashUploadsClosed = false
    const releaseFlashUpload = (task_id: string) => {
        flashUploadTasks.delete(task_id)
        for (const [id, item] of flashUploadTickets) if (item.task_id === task_id) flashUploadTickets.delete(id)
    }
    const stickerSync = getStickerSyncManager(config.stickerSyncDir)
    const draftSync = getDraftSyncManager(config.draftSyncFile)
    const scheduledMessages = getScheduledMessageManager(config.scheduledMessagesFile, config.scheduledMediaDir)
    socket.on('disconnect', () => {
        flashUploadsClosed = true
        flashUploadTasks.clear()
        flashUploadTickets.clear()
        stickerSync.revokeSocketTokens(socket.id)
    })
    socket.on(
        'stickerSync:requestToken',
        (resolve?: (res: { ok: boolean; token?: string; error?: string }) => void) => {
            if (typeof resolve !== 'function') return
            try {
                resolve({ ok: true, token: stickerSync.issueToken(socket.id) })
            } catch (error) {
                resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on('stickerSync:manifest', async (resolve?: (res: any) => void) => {
        if (typeof resolve !== 'function') return
        try {
            const manifest = await stickerSync.getManifest()
            resolve({ ok: true, ...manifest })
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on(
        'stickerSync:mkdir',
        async (
            payload: { dirs?: string[] } | undefined,
            resolve?: (res: { ok: boolean; revision?: number; error?: string }) => void,
        ) => {
            if (typeof resolve !== 'function') return
            try {
                const dirs = Array.isArray(payload?.dirs) ? payload.dirs : []
                const revision = await stickerSync.createDirs(dirs, socket.id)
                resolve({ ok: true, revision })
            } catch (error) {
                resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'stickerSync:delete',
        async (
            payload: { paths?: string[]; dirs?: string[] } | undefined,
            resolve?: (res: { ok: boolean; revision?: number; error?: string }) => void,
        ) => {
            if (typeof resolve !== 'function') return
            try {
                const paths = Array.isArray(payload?.paths) ? payload.paths : []
                const dirs = Array.isArray(payload?.dirs) ? payload.dirs : []
                const revision = await stickerSync.deleteEntries(paths, dirs, socket.id)
                resolve({ ok: true, revision })
            } catch (error) {
                resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on('draftSync:getAll', async (resolve?: (res: any) => void) => {
        if (typeof resolve !== 'function') return
        try {
            const snapshot = await draftSync.getAll()
            resolve({ ok: true, ...snapshot })
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('draftSync:set', async (payload: DraftSyncSetInput | undefined, resolve?: (res: any) => void) => {
        try {
            if (!payload || typeof payload !== 'object') {
                throw new Error('草稿同步参数无效')
            }
            const result = await draftSync.setDraft(payload, socket.id)
            if (typeof resolve === 'function') {
                resolve({ ok: true, ...result })
            }
        } catch (error) {
            if (typeof resolve === 'function') {
                resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        }
    })
    socket.on('draftSync:clearAll', async (resolve?: (res: any) => void) => {
        try {
            const result = await draftSync.clearAll(socket.id)
            if (typeof resolve === 'function') {
                resolve({ ok: true, ...result })
            }
        } catch (error) {
            if (typeof resolve === 'function') {
                resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        }
    })
    socket.on(
        'scheduledMessages:list',
        async (roomIdOrResolve?: number | null | ((res: any) => void), maybeResolve?: (res: any) => void) => {
            const resolve = typeof roomIdOrResolve === 'function' ? roomIdOrResolve : maybeResolve
            if (typeof resolve !== 'function') return
            const roomId = typeof roomIdOrResolve === 'number' ? roomIdOrResolve : null
            try {
                const snapshot = await scheduledMessages.list(roomId)
                resolve({ ok: true, ...snapshot })
            } catch (error) {
                resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'scheduledMessages:create',
        async (payload: ScheduledMessageCreateInput | undefined, resolve?: (res: any) => void) => {
            try {
                if (!payload || typeof payload !== 'object') {
                    throw new Error('定时消息参数无效')
                }
                const result = await scheduledMessages.create(payload)
                resolve?.({ ok: true, ...result })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'scheduledMessages:update',
        async (payload: ScheduledMessageUpdateInput | undefined, resolve?: (res: any) => void) => {
            try {
                if (!payload || typeof payload !== 'object') {
                    throw new Error('修改定时消息参数无效')
                }
                const result = await scheduledMessages.update(payload)
                resolve?.({ ok: true, ...result })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'scheduledMessages:cancel',
        async (payload: { id?: string } | string | undefined, resolve?: (res: any) => void) => {
            try {
                const id = typeof payload === 'string' ? payload : payload?.id
                if (!id) throw new Error('缺少定时消息 ID')
                const result = await scheduledMessages.cancel(id)
                resolve?.({ ok: true, ...result })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'scheduledMessages:sendNow',
        async (payload: { id?: string } | string | undefined, resolve?: (res: any) => void) => {
            try {
                const id = typeof payload === 'string' ? payload : payload?.id
                if (!id) throw new Error('缺少定时消息 ID')
                const result = await scheduledMessages.sendNow(id)
                resolve?.({ ok: true, ...result })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'flashTransferRequest',
        async (request: FlashTransferRequest, resolve?: (value: FlashTransferResponse) => void) => {
            if (typeof resolve !== 'function') return
            try {
                if (flashUploadsClosed) throw new Error('Bridge 连接已关闭，请重新上传')
                if (request?.action === 'upload') throw new Error('请更新客户端，闪传文件应由客户端直接上传至 QQ')
                if (request?.action === 'release_upload') {
                    releaseFlashUpload(request.task_id)
                    resolve({ ok: true })
                    return
                }
                let task_id = request.task?.task_id || request.task_id
                let state = flashUploadTasks.get(task_id)
                let payload = request
                if (request.action === 'add_files') {
                    const { metadata, metadata_offset: offset, metadata_total: total } = request
                    if (
                        !request.task?.task_id ||
                        !request.task.fileset_id ||
                        !Array.isArray(metadata) ||
                        !metadata.length ||
                        metadata.length > 100 ||
                        !Number.isSafeInteger(offset) ||
                        offset < 0 ||
                        !Number.isSafeInteger(total) ||
                        total < 1 ||
                        total > 10000 ||
                        offset + metadata.length > total
                    )
                        throw new Error('上传元数据批次无效，请更新客户端')
                    if (!state) {
                        if (offset !== 0) throw new Error('上传元数据批次不连续，请重新上传')
                        state = { metadata: [], total, registered: false }
                        flashUploadTasks.set(task_id, state)
                    }
                    if (state.registered || state.total !== total || state.metadata.length !== offset)
                        throw new Error('上传元数据批次不连续，请重新上传')
                    state.metadata.push(...metadata)
                    if (state.metadata.length < total) {
                        resolve({ ok: true, data: [] })
                        return
                    }
                    payload = { action: 'add_files', task: request.task, metadata: state.metadata }
                }
                if (request.action === 'apply_upload' || request.action === 'submit') {
                    if (!state?.registered) throw new Error('上传任务已释放或文件尚未登记完成，请重新上传')
                }
                if (request.action === 'complete_file') {
                    const item = flashUploadTickets.get(request.upload_id)
                    if (!item) throw new Error('上传凭证已失效，请重新上传')
                    task_id = item.task_id
                    state = flashUploadTasks.get(task_id)
                    if (!state?.registered) throw new Error('上传任务已释放，请重新上传')
                    payload = { action: 'complete_file', ticket: item.ticket }
                }
                const result = await adapter.flashTransferRequest(payload)
                if (flashUploadsClosed || (state && flashUploadTasks.get(task_id) !== state))
                    throw new Error('上传任务已释放或连接已断开，请重新上传')
                if (result.ok && request.action === 'capabilities')
                    result.data = {
                        ...result.data,
                        // 优先保留适配器主动声明的版本号，避免无 oicq 实现的插件模式被覆盖为 0
                        client_upload_version:
                            typeof result.data?.client_upload_version === 'number'
                                ? result.data.client_upload_version
                                : typeof FlashTransfer?.upload === 'function'
                                  ? 2
                                  : 0,
                    }
                if (result.ok && request.action === 'add_files') {
                    state.registered = true
                    state.metadata = []
                }
                if (result.ok && request.action === 'apply_upload') {
                    const ticket = result.data as FlashTransferUploadTicket
                    const upload_id = crypto.randomBytes(16).toString('hex')
                    flashUploadTickets.set(upload_id, { task_id, ticket })
                    result.data = { upload_id, ukey: ticket.ukey, appid: ticket.appid, file_id: ticket.file_id }
                }
                if (result.ok && request.action === 'complete_file') flashUploadTickets.delete(request.upload_id)
                if (result.ok && request.action === 'submit') releaseFlashUpload(task_id)
                resolve(result)
            } catch (error) {
                resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )

    socket.on('favoritesRequest', async (request: FavoriteRequest, resolve?: (value: FavoriteResponse) => void) => {
        if (typeof resolve !== 'function') return
        try {
            resolve(await adapter.favoritesRequest(request))
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : '收藏操作失败' })
        }
    })
    socket.on('getLoginDevices', adapter.getLoginDevices)
    socket.on('deleteLoginDevice', adapter.deleteLoginDevice)
    socket.on('getPrivateFileUrl', async (fileId: string, cb?: (url: string) => void) => {
        try {
            await adapter.getPrivateFileUrl(fileId, cb)
        } catch (error) {
            console.error('getPrivateFileUrl error:', error)
            if (typeof cb === 'function') cb('')
        }
    })
    socket.on('getNTPicURLbyFileid', adapter.getNTPicURLbyFileid)
    socket.on('getSelfProfile', async (resolve?: (result: SelfProfileResponse) => void) => {
        if (typeof resolve !== 'function') return
        try {
            if (!adapter.getSelfProfile) throw new Error('当前 Bridge 适配器不支持获取个人资料')
            resolve(await adapter.getSelfProfile())
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('setSelfNickname', async (nickname: string, resolve?: (result: SelfProfileActionResult) => void) => {
        if (typeof resolve !== 'function') return
        try {
            if (!adapter.setSelfNickname) throw new Error('当前 Bridge 适配器不支持修改昵称')
            resolve(await adapter.setSelfNickname(nickname))
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('setSelfSignature', async (signature: string, resolve?: (result: SelfProfileActionResult) => void) => {
        if (typeof resolve !== 'function') return
        try {
            if (!adapter.setSelfSignature) throw new Error('当前 Bridge 适配器不支持修改个性签名')
            resolve(await adapter.setSelfSignature(signature))
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('setSelfAvatar', async (fileHash: string, resolve?: (result: SelfProfileActionResult) => void) => {
        const acquired = acquireUploadedFile(fileHash)
        if (!acquired) {
            resolve?.({ ok: false, error: '头像上传失败：找不到已上传的文件' })
            return
        }
        try {
            if (!adapter.setSelfAvatar) throw new Error('当前 Bridge 适配器不支持修改头像')
            const maxAvatarBytes = 10 * 1024 * 1024
            const stat = await fs.promises.stat(acquired.filePath)
            if (stat.size > maxAvatarBytes) {
                resolve?.({ ok: false, error: '头像文件过大（最大支持 10MB）' })
                return
            }
            const buf = await fs.promises.readFile(acquired.filePath)
            const result = await adapter.setSelfAvatar(buf)
            resolve?.(result)
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        } finally {
            releaseUploadedFile(fileHash)
            deleteUploadedFile(fileHash)
        }
    })

    // AI 助手跨端同步与 Bifröst 服务端 AI 运行时
    const getAiWorkspace = () => getAiWorkspaceManager(config.aiWorkspaceDir)
    const getAiRuntime = () =>
        getAiAssistantRuntime(
            getAiAssistantSyncManager(config.aiAssistantSyncFile),
            getAiConfigManager(config.aiConfigFile),
            getAiWorkspace(),
        )

    socket.on('aiConfigGet', (resolve?: (res: unknown) => void) => {
        if (typeof resolve !== 'function') return
        try {
            const cfg = getAiConfigManager(config.aiConfigFile).getConfig()
            resolve({ ok: true, config: cfg })
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('aiConfigSave', (payload: unknown, resolve?: (res: unknown) => void) => {
        try {
            const saved = getAiConfigManager(config.aiConfigFile).saveConfig(payload, socket.id)
            resolve?.({ ok: true, config: saved })
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('aiConfigTest', async (payload: unknown, resolve?: (res: unknown) => void) => {
        if (typeof resolve !== 'function') return
        try {
            const result = await testAiConnection(sanitizeAiModelConfig(payload))
            resolve(result)
        } catch (error) {
            resolve({
                ok: false,
                latencyMs: 0,
                message: error instanceof Error ? error.message : String(error),
                replyPreview: '',
            })
        }
    })
    socket.on('aiConfigFetchModels', async (payload: unknown, resolve?: (res: unknown) => void) => {
        if (typeof resolve !== 'function') return
        try {
            const models = await fetchAvailableAiModels(sanitizeAiModelConfig(payload))
            resolve({ ok: true, models })
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on(
        'aiWebSearchTest',
        async (payload: { webSearch?: unknown; query?: unknown } | undefined, resolve?: (res: unknown) => void) => {
            if (typeof resolve !== 'function') return
            try {
                const cfg = getAiConfigManager(config.aiConfigFile).getConfig()
                const validProviderIds = new Set(cfg.providers.map((p) => p.id))
                const candidate =
                    payload && typeof payload === 'object' && payload.webSearch !== undefined
                        ? sanitizeAiWebSearchConfig(payload.webSearch, validProviderIds)
                        : payload && typeof payload === 'object'
                          ? sanitizeAiWebSearchConfig(payload, validProviderIds)
                          : cfg.webSearch
                const activeChat = getAiConfigManager(config.aiConfigFile).resolveProfile('chat')
                const query = typeof payload?.query === 'string' ? payload.query : ''
                const result = await testWebSearchConfig({
                    webSearch: candidate,
                    providers: cfg.providers,
                    activeChatProviderId: activeChat?.providerId || '',
                    query,
                })
                resolve(result)
            } catch (error) {
                resolve({
                    ok: false,
                    message: error instanceof Error ? error.message : String(error),
                    resolvedSearchUrl: '',
                    resolvedFetchUrl: '',
                    resultCount: 0,
                    topTitle: '',
                    durationMs: 0,
                })
            }
        },
    )

    socket.on('aiAssistantRuntimeGetState', (resolve?: (res: unknown) => void) => {
        if (typeof resolve !== 'function') return
        try {
            resolve({ ok: true, state: getAiRuntime().getRuntimeState() })
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on(
        'aiAssistantSend',
        (
            payload: { text?: unknown; images?: unknown; files?: unknown } | undefined,
            resolve?: (res: unknown) => void,
        ) => {
            try {
                const res = getAiRuntime().sendMessage(payload || {})
                resolve?.(res)
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'aiWorkspaceList',
        (payload: { assistantId?: unknown; dir?: unknown } | undefined, resolve?: (res: unknown) => void) => {
            if (typeof resolve !== 'function') return
            try {
                const aid = typeof payload?.assistantId === 'string' ? payload.assistantId : undefined
                const dir = typeof payload?.dir === 'string' ? payload.dir : ''
                const summary = getAiWorkspace().listFiles(aid, dir)
                resolve({ ok: true, ...summary })
            } catch (error) {
                resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'aiWorkspaceDelete',
        (payload: { assistantId?: unknown; path?: unknown } | undefined, resolve?: (res: unknown) => void) => {
            try {
                const aid = typeof payload?.assistantId === 'string' ? payload.assistantId : undefined
                const relPath = typeof payload?.path === 'string' ? payload.path : ''
                const res = getAiWorkspace().deleteEntry(aid, relPath)
                resolve?.({ ok: true, ...res })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'aiWorkspaceClear',
        (payload: { assistantId?: unknown } | undefined, resolve?: (res: unknown) => void) => {
            try {
                const aid = typeof payload?.assistantId === 'string' ? payload.assistantId : undefined
                const res = getAiWorkspace().clearWorkspace(aid)
                resolve?.({ ok: true, ...res })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'aiWorkspaceGetDownloadUrl',
        (payload: { assistantId?: unknown; path?: unknown } | undefined, resolve?: (res: unknown) => void) => {
            if (typeof resolve !== 'function') return
            try {
                const aid = typeof payload?.assistantId === 'string' ? payload.assistantId : undefined
                const relPath = typeof payload?.path === 'string' ? payload.path : ''
                const issued = getAiWorkspace().createDownloadToken(aid, relPath)
                resolve({ ok: true, downloadPath: issued.downloadPath, file: issued.meta })
            } catch (error) {
                resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'aiWorkspaceTerminalHistory',
        (payload: { assistantId?: unknown } | undefined, resolve?: (res: unknown) => void) => {
            if (typeof resolve !== 'function') return
            try {
                const aid = typeof payload?.assistantId === 'string' ? payload.assistantId : undefined
                const state = getAiWorkspaceTerminal(getAiWorkspace()).getState(aid)
                resolve({ ok: true, ...state })
            } catch (error) {
                resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'aiWorkspaceTerminalExec',
        async (
            payload: { assistantId?: unknown; command?: unknown; cwd?: unknown; timeoutSec?: unknown } | undefined,
            resolve?: (res: unknown) => void,
        ) => {
            try {
                const aid = typeof payload?.assistantId === 'string' ? payload.assistantId : undefined
                const command = typeof payload?.command === 'string' ? payload.command : ''
                const cwd = typeof payload?.cwd === 'string' ? payload.cwd : ''
                const timeoutSec =
                    typeof payload?.timeoutSec === 'number' && Number.isFinite(payload.timeoutSec)
                        ? payload.timeoutSec
                        : undefined
                const record = await getAiWorkspaceTerminal(getAiWorkspace()).exec({
                    assistantId: aid,
                    command,
                    cwd,
                    timeoutMs: timeoutSec ? timeoutSec * 1000 : undefined,
                    source: 'user',
                })
                resolve?.({ ok: record.status === 'done', record })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'aiWorkspaceTerminalKill',
        (payload: { assistantId?: unknown } | undefined, resolve?: (res: unknown) => void) => {
            try {
                const aid = typeof payload?.assistantId === 'string' ? payload.assistantId : undefined
                const killed = getAiWorkspaceTerminal(getAiWorkspace()).killRunning(aid)
                resolve?.({ ok: true, killed })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'aiWorkspaceTerminalClear',
        (payload: { assistantId?: unknown } | undefined, resolve?: (res: unknown) => void) => {
            try {
                const aid = typeof payload?.assistantId === 'string' ? payload.assistantId : undefined
                const state = getAiWorkspaceTerminal(getAiWorkspace()).clearHistory(aid)
                resolve?.({ ok: true, ...state })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'aiAssistantRegenerate',
        (payload: { messageId?: unknown } | string | undefined, resolve?: (res: unknown) => void) => {
            try {
                const msgId = typeof payload === 'string' ? payload : String(payload?.messageId || '')
                resolve?.(getAiRuntime().regenerateMessage(msgId))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on('aiAssistantStop', (resolve?: (res: unknown) => void) => {
        try {
            resolve?.(getAiRuntime().stopGeneration())
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on(
        'aiAssistantQueueAction',
        (payload: { action?: unknown; id?: unknown } | undefined, resolve?: (res: unknown) => void) => {
            try {
                resolve?.(getAiRuntime().handleQueueAction(payload || {}))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'aiAssistantTriggerBriefing',
        (
            payload: { taskId?: unknown; replaceMessageId?: unknown } | string | undefined,
            resolve?: (res: unknown) => void,
        ) => {
            try {
                const taskId = typeof payload === 'string' ? payload : String(payload?.taskId || '')
                const replaceId =
                    typeof payload === 'object' && payload && typeof payload.replaceMessageId === 'string'
                        ? payload.replaceMessageId
                        : undefined
                resolve?.(getAiRuntime().triggerBriefing(taskId, replaceId))
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )

    socket.on('aiSummaryGetStates', (resolve?: (res: unknown) => void) => {
        if (typeof resolve !== 'function') return
        try {
            resolve({ ok: true, states: getAiRuntime().getSummaryStates() })
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('aiSummaryStart', (payload: Record<string, unknown> | undefined, resolve?: (res: unknown) => void) => {
        try {
            const p = payload || {}
            const res = getAiRuntime().startSummary({
                roomId: Number(p.roomId),
                roomName: typeof p.roomName === 'string' ? p.roomName : undefined,
                range: (typeof p.range === 'string' ? p.range : 'LAST_24_HOURS') as
                    'FROM_UNREAD' | 'TODAY' | 'LAST_24_HOURS' | 'THIS_WEEK' | 'CUSTOM_TIME',
                detailLevel: p.detailLevel === 'detailed' ? 'detailed' : 'concise',
                includeImages: p.includeImages === true,
                focusHint: typeof p.focusHint === 'string' ? p.focusHint : '',
                customStartMs: typeof p.customStartMs === 'number' ? p.customStartMs : undefined,
                customEndMs: typeof p.customEndMs === 'number' ? p.customEndMs : undefined,
                customStartText: typeof p.customStartText === 'string' ? p.customStartText : '',
                customEndText: typeof p.customEndText === 'string' ? p.customEndText : '',
                unreadCount: typeof p.unreadCount === 'number' ? p.unreadCount : undefined,
                unreadAnchorMessageId:
                    typeof p.unreadAnchorMessageId === 'string' ? p.unreadAnchorMessageId : undefined,
            })
            resolve?.(res)
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('aiSummaryStop', (roomId: unknown, resolve?: (res: unknown) => void) => {
        try {
            resolve?.(getAiRuntime().stopSummary(Number(roomId)))
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('aiForwardSummaryGetStates', (resolve?: (res: unknown) => void) => {
        if (typeof resolve !== 'function') return
        try {
            resolve({ ok: true, states: getAiRuntime().getForwardSummaryStates() })
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on(
        'aiForwardSummaryStart',
        (payload: Record<string, unknown> | undefined, resolve?: (res: unknown) => void) => {
            try {
                const p = payload || {}
                const res = getAiRuntime().startForwardSummary({
                    summaryKey: typeof p.summaryKey === 'string' ? p.summaryKey : undefined,
                    resId: typeof p.resId === 'string' ? p.resId : '',
                    fileName: typeof p.fileName === 'string' ? p.fileName : 'MultiMsg',
                    nestedFileName: typeof p.nestedFileName === 'string' ? p.nestedFileName : '',
                    fallbackResId: typeof p.fallbackResId === 'string' ? p.fallbackResId : '',
                    title: typeof p.title === 'string' ? p.title : '',
                    sourceRoomId: typeof p.sourceRoomId === 'number' ? p.sourceRoomId : Number(p.sourceRoomId || 0),
                    sourceRoomName: typeof p.sourceRoomName === 'string' ? p.sourceRoomName : '',
                    detailLevel: p.detailLevel === 'detailed' ? 'detailed' : 'concise',
                    includeImages: p.includeImages === true,
                    focusHint: typeof p.focusHint === 'string' ? p.focusHint : '',
                })
                resolve?.(res)
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on('aiForwardSummaryStop', (summaryKey: unknown, resolve?: (res: unknown) => void) => {
        try {
            resolve?.(getAiRuntime().stopForwardSummary(String(summaryKey || '')))
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on(
        'aiSearchRun',
        async (
            payload: { searchId?: string; query?: string; targetRoomIds?: number[] } | undefined,
            resolve?: (res: unknown) => void,
        ) => {
            try {
                const res = await getAiRuntime().runGlobalSearch(payload || {}, socket.id)
                resolve?.(res)
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on('aiSearchStop', (searchId: unknown, resolve?: (res: unknown) => void) => {
        try {
            resolve?.(getAiRuntime().stopSearch(String(searchId || '')))
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })

    socket.on('aiAssistantGetSnapshot', (resolve?: (res: unknown) => void) => {
        if (typeof resolve !== 'function') return
        try {
            resolve({ ok: true, ...getAiAssistantSyncManager(config.aiAssistantSyncFile).getSnapshot() })
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('aiAssistantUpsertProfile', (payload: unknown, resolve?: (res: unknown) => void) => {
        try {
            const res = getAiAssistantSyncManager(config.aiAssistantSyncFile).upsertProfile(payload, socket.id)
            if (res.applied) {
                getAiRuntime().handleProfileUpdated(res.profile)
            }
            resolve?.(res)
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('aiAssistantUpsertMessage', (payload: unknown, resolve?: (res: unknown) => void) => {
        try {
            const res = getAiAssistantSyncManager(config.aiAssistantSyncFile).upsertMessage(payload, socket.id)
            resolve?.(res)
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on(
        'aiAssistantDeleteMessages',
        (
            payload: { assistantId?: unknown; messageIds?: unknown; clearAll?: unknown } | undefined,
            resolve?: (res: unknown) => void,
        ) => {
            try {
                const res = getAiAssistantSyncManager(config.aiAssistantSyncFile).deleteMessages(
                    payload || {},
                    socket.id,
                )
                if (payload?.clearAll === true) {
                    getAiRuntime().handleMessagesCleared()
                }
                resolve?.(res)
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on('aiAssistantUpsertBriefingTask', (payload: unknown, resolve?: (res: unknown) => void) => {
        try {
            const res = getAiAssistantSyncManager(config.aiAssistantSyncFile).upsertBriefingTask(payload, socket.id)
            resolve?.(res)
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on('aiAssistantDeleteBriefingTask', (taskId: unknown, resolve?: (res: unknown) => void) => {
        try {
            const res = getAiAssistantSyncManager(config.aiAssistantSyncFile).deleteBriefingTask(taskId, socket.id)
            resolve?.(res)
        } catch (error) {
            resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on(
        'aiAssistantClaimBriefingRun',
        (
            payload: { taskId?: unknown; slotKey?: unknown; deviceId?: unknown; leaseMs?: unknown } | undefined,
            resolve?: (res: unknown) => void,
        ) => {
            try {
                const res = getAiAssistantSyncManager(config.aiAssistantSyncFile).claimBriefingRun(payload || {})
                resolve?.(res)
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'aiAssistantFinishBriefingRun',
        (
            payload:
                | {
                      taskId?: unknown
                      slotKey?: unknown
                      deviceId?: unknown
                      status?: unknown
                      coveredUntilMs?: unknown
                      error?: unknown
                  }
                | undefined,
            resolve?: (res: unknown) => void,
        ) => {
            try {
                const res = getAiAssistantSyncManager(config.aiAssistantSyncFile).finishBriefingRun(
                    payload || {},
                    socket.id,
                )
                resolve?.(res)
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )

    // Bifröst 服务端更新检测与安全一键自更新
    socket.on('serverUpdate:getInfo', (payloadOrResolve?: unknown, maybeResolve?: (res: unknown) => void) => {
        const resolve = typeof payloadOrResolve === 'function' ? payloadOrResolve : maybeResolve
        if (typeof resolve !== 'function') return
        try {
            const info = getServerUpdateManager().getInfo(true)
            resolve({ ok: true, info })
        } catch (error) {
            resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
    socket.on(
        'serverUpdate:check',
        async (
            payloadOrResolve?: { force?: unknown } | ((res: unknown) => void),
            maybeResolve?: (res: unknown) => void,
        ) => {
            const resolve = typeof payloadOrResolve === 'function' ? payloadOrResolve : maybeResolve
            const payload =
                typeof payloadOrResolve === 'object' && payloadOrResolve !== null ? payloadOrResolve : undefined
            try {
                const force = payload?.force === true
                const info = await getServerUpdateManager().checkNow(force)
                resolve?.({ ok: true, info })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'serverUpdate:updateConfig',
        (
            payload:
                | {
                      autoCheckEnabled?: unknown
                      checkIntervalMinutes?: unknown
                      checkIntervalHours?: unknown
                      channel?: unknown
                  }
                | undefined,
            resolve?: (res: unknown) => void,
        ) => {
            try {
                const patch: {
                    autoCheckEnabled?: boolean
                    checkIntervalMinutes?: number
                    checkIntervalHours?: number
                    channel?: ServerUpdateChannel
                } = {}
                if (typeof payload?.autoCheckEnabled === 'boolean') {
                    patch.autoCheckEnabled = payload.autoCheckEnabled
                }
                if (
                    typeof payload?.checkIntervalMinutes === 'number' ||
                    (typeof payload?.checkIntervalMinutes === 'string' && payload.checkIntervalMinutes.trim() !== '')
                ) {
                    const parsedMinutes = Number(payload.checkIntervalMinutes)
                    if (Number.isFinite(parsedMinutes)) {
                        patch.checkIntervalMinutes = parsedMinutes
                    }
                }
                if (
                    typeof payload?.checkIntervalHours === 'number' ||
                    (typeof payload?.checkIntervalHours === 'string' && payload.checkIntervalHours.trim() !== '')
                ) {
                    const parsedHours = Number(payload.checkIntervalHours)
                    if (Number.isFinite(parsedHours)) {
                        patch.checkIntervalHours = parsedHours
                    }
                }
                if (payload?.channel === 'auto' || payload?.channel === 'release' || payload?.channel === 'branch') {
                    patch.channel = payload.channel
                }
                const info = getServerUpdateManager().updateConfig(patch)
                resolve?.({ ok: true, info })
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'serverUpdate:apply',
        async (
            payloadOrResolve?: { targetCommitSha?: unknown; targetVersion?: unknown } | ((res: unknown) => void),
            maybeResolve?: (res: unknown) => void,
        ) => {
            const resolve = typeof payloadOrResolve === 'function' ? payloadOrResolve : maybeResolve
            const payload =
                typeof payloadOrResolve === 'object' && payloadOrResolve !== null ? payloadOrResolve : undefined
            try {
                const result = await getServerUpdateManager().applyUpdate({
                    targetCommitSha: typeof payload?.targetCommitSha === 'string' ? payload.targetCommitSha : undefined,
                    targetVersion: typeof payload?.targetVersion === 'string' ? payload.targetVersion : undefined,
                })
                resolve?.(result)
            } catch (error) {
                resolve?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
    socket.on(
        'serverUpdate:getLog',
        (
            payloadOrResolve?: { updateId?: unknown; maxLines?: unknown } | ((res: unknown) => void),
            maybeResolve?: (res: unknown) => void,
        ) => {
            const resolve = typeof payloadOrResolve === 'function' ? payloadOrResolve : maybeResolve
            if (typeof resolve !== 'function') return
            const payload =
                typeof payloadOrResolve === 'object' && payloadOrResolve !== null ? payloadOrResolve : undefined
            try {
                const updateId = typeof payload?.updateId === 'string' ? payload.updateId : undefined
                const maxLines = typeof payload?.maxLines === 'number' ? payload.maxLines : undefined
                resolve(getServerUpdateManager().getLog(updateId, maxLines))
            } catch (error) {
                resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        },
    )
}
