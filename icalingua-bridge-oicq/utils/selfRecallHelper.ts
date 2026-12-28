import crypto from 'crypto'
import { decodeMessageId, messageIdsEquivalent } from '@icalingua/storage-providers/MessageId'
import type Message from '@icalingua/types/Message'
import type StorageProvider from '@icalingua/types/StorageProvider'
import formatDate from './formatDate'
import { type RemoveMessagesResult, removeMessagesFromStorage } from './removeMessagesHelper'

export interface SelfRecallCheckParams {
    selfUin: number
    operatorId?: number | string | null
}

export const isRecalledBySelf = (params: SelfRecallCheckParams): boolean => {
    const selfNum = Number(params.selfUin)
    if (!Number.isFinite(selfNum) || selfNum <= 0) return false

    const opNum = Number(params.operatorId)
    return Number.isFinite(opNum) && opNum === selfNum
}

export interface SelfRecallNoticeParams {
    selfUin: number
    roomId: number
    existing?: Pick<Message, 'senderId' | 'username'> | null
    fallbackSenderId?: number | string | null
    fallbackUsername?: string | null
    messageId?: string | number | null
}

export const buildSelfRecallNoticeId = (roomId: number, originalMessageId: string | number): string => {
    const decoded = decodeMessageId(originalMessageId)
    let canonicalKey: string
    if (decoded?.type === 'group') {
        canonicalKey = `g:${decoded.groupId}:${decoded.messageSeq}:${decoded.packetCount}`
    } else if (decoded?.type === 'private') {
        canonicalKey = `p:${decoded.peerId}:${decoded.messageSeq}:${decoded.self}`
    } else {
        canonicalKey = `r:${String(originalMessageId)}`
    }
    const hash = crypto.createHash('sha1').update(`${roomId}:${canonicalKey}`).digest('hex').slice(0, 16)
    return `recall-${roomId}-${hash}`
}

export const buildSelfRecallNoticeText = (params: SelfRecallNoticeParams): string => {
    const selfNum = Number(params.selfUin)
    const decoded = decodeMessageId(params.messageId)
    const existingSender = Number(params.existing?.senderId)
    const fallbackSender = Number(params.fallbackSenderId)
    const senderNum =
        Number.isFinite(existingSender) && existingSender > 0
            ? existingSender
            : Number.isFinite(fallbackSender) && fallbackSender > 0
              ? fallbackSender
              : decoded?.type === 'group' && decoded.senderId > 0
                ? decoded.senderId
                : 0

    let isOwnMessage: boolean
    if (senderNum > 0) {
        isOwnMessage = Number.isFinite(selfNum) && selfNum > 0 && senderNum === selfNum
    } else if (decoded?.type === 'private') {
        isOwnMessage = decoded.self === 1
    } else {
        isOwnMessage = params.roomId > 0
    }
    if (isOwnMessage) {
        return '你撤回了一条消息'
    }
    const targetName =
        String(params.existing?.username || '').trim() ||
        String(params.fallbackUsername || '').trim() ||
        (senderNum > 0 ? String(senderNum) : '')
    return targetName ? `你撤回了 ${targetName} 的一条消息` : '你撤回了一条消息'
}

export interface BuildSelfRecallNoticeMessageParams {
    selfUin: number
    roomId: number
    messageId: string | number
    existing?: Message | null
    fallbackSenderId?: number | string | null
    fallbackUsername?: string | null
    nowMs?: number
}

export const buildSelfRecallNoticeMessage = (params: BuildSelfRecallNoticeMessageParams): Message => {
    const existing = params.existing || null
    const noticeTimeMs = Number(existing?.time) > 0 ? Number(existing?.time) : (params.nowMs ?? Date.now())
    const noticeDate = new Date(noticeTimeMs)
    return {
        _id: buildSelfRecallNoticeId(params.roomId, existing?._id ?? params.messageId),
        username: '',
        content: buildSelfRecallNoticeText({
            selfUin: params.selfUin,
            roomId: params.roomId,
            existing,
            fallbackSenderId: params.fallbackSenderId,
            fallbackUsername: params.fallbackUsername,
            messageId: existing?._id ?? params.messageId,
        }),
        senderId: Number(params.selfUin) || 0,
        timestamp: existing?.timestamp || formatDate('hh:mm:ss', noticeDate),
        date: existing?.date || formatDate('yyyy/MM/dd', noticeDate),
        time: noticeTimeMs,
        system: true,
        files: [],
    }
}

interface TrackedSelfRecall {
    roomId: number
    messageId: string
    seenAt: number
}

export interface SelfRecallTracker {
    hasRecentlyHandled(roomId: number, messageId: string | number): boolean
    markHandled(roomId: number, messageId: string | number): void
    unmarkHandled(roomId: number, messageId: string | number): void
}

export const createSelfRecallTracker = (ttlMs = 15_000, maxEntries = 512): SelfRecallTracker => {
    const entries: TrackedSelfRecall[] = []

    const prune = (now: number) => {
        for (let i = entries.length - 1; i >= 0; i--) {
            if (now - entries[i].seenAt >= ttlMs) {
                entries.splice(i, 1)
            }
        }
        while (entries.length > maxEntries) {
            entries.shift()
        }
    }

    return {
        hasRecentlyHandled(roomId: number, messageId: string | number): boolean {
            const idStr = String(messageId ?? '').trim()
            if (!idStr) return false
            prune(Date.now())
            return entries.some((entry) => entry.roomId === roomId && messageIdsEquivalent(entry.messageId, idStr))
        },
        markHandled(roomId: number, messageId: string | number): void {
            const idStr = String(messageId ?? '').trim()
            if (!idStr) return
            const now = Date.now()
            prune(now)
            const existing = entries.find((entry) => entry.roomId === roomId && entry.messageId === idStr)
            if (existing) {
                existing.seenAt = now
                return
            }
            entries.push({ roomId, messageId: idStr, seenAt: now })
            prune(now)
        },
        unmarkHandled(roomId: number, messageId: string | number): void {
            const idStr = String(messageId ?? '').trim()
            if (!idStr) return
            for (let i = entries.length - 1; i >= 0; i--) {
                if (entries[i].roomId === roomId && messageIdsEquivalent(entries[i].messageId, idStr)) {
                    entries.splice(i, 1)
                }
            }
        },
    }
}

export interface HandleSelfRecallOptions {
    selfUin: number
    fallbackSenderId?: number | string | null
    fallbackUsername?: string | null
    removeFn?: typeof removeMessagesFromStorage
}

export const handleSelfRecalledMessage = async (
    storage: StorageProvider,
    roomId: number,
    messageId: string | number,
    tracker: SelfRecallTracker,
    options: HandleSelfRecallOptions,
): Promise<RemoveMessagesResult & { skipped?: boolean; noticeMessage?: Message }> => {
    const idStr = String(messageId ?? '').trim()
    if (!idStr) {
        return { ok: false, error: '未指定要删除的消息' }
    }
    if (tracker.hasRecentlyHandled(roomId, idStr)) {
        return { ok: true, skipped: true, removedIds: [] }
    }
    tracker.markHandled(roomId, idStr)
    try {
        let existing: Message | null = null
        try {
            existing = (await storage?.getMessage?.(roomId, idStr)) || null
        } catch {}
        const noticeMessage = buildSelfRecallNoticeMessage({
            selfUin: options.selfUin,
            roomId,
            messageId: idStr,
            existing,
            fallbackSenderId: options.fallbackSenderId,
            fallbackUsername: options.fallbackUsername,
        })
        const removeFn = options.removeFn || removeMessagesFromStorage
        const res = await removeFn(storage, roomId, [idStr], { replacementMessage: noticeMessage })
        if (!res.ok) {
            tracker.unmarkHandled(roomId, idStr)
            return res
        }
        for (const removedId of res.removedIds || []) {
            tracker.markHandled(roomId, removedId)
        }
        return { ...res, noticeMessage }
    } catch (err) {
        tracker.unmarkHandled(roomId, idStr)
        throw err
    }
}
