import assert from 'node:assert/strict'
import test from 'node:test'
import type Message from '@icalingua/types/Message'
import { executeMultiKeywordSearch, type MultiKeywordSearchStorage } from './multiKeywordSearch'

const makeMsg = (roomId: number, id: string, time: number, content: string, username = 'User'): Message =>
    ({
        _id: id,
        roomId,
        senderId: 1001,
        username,
        content,
        time,
        timestamp: '12:00',
        date: '2026-12-31',
    }) as Message

test('executeMultiKeywordSearch clusters co-occurring keywords and expands context', async () => {
    const base = 1_798_600_000_000
    const allMessages: Message[] = [
        // Room -100: noise hit with only one keyword
        makeMsg(-100, 'n1', base + 10_000, '今天显卡价格又涨了', '路人'),
        // Room -200: strong co-occurrence cluster matching 染色 + 改模 + AI within 10 minutes
        makeMsg(-200, 'm0', base + 50_000, '看看我刚画的草图', '木苒'),
        makeMsg(-200, 'm1', base + 60_000, '让ai给我染色试一下', '木苒'),
        makeMsg(-200, 'm2', base + 90_000, '效果居然不错', '花月'),
        makeMsg(-200, 'm3', base + 240_000, '谁教我这样改模的太离谱了', '木苒'),
        makeMsg(-200, 'm4', base + 270_000, '发一下参数配置', '花月'),
    ]

    const storage: MultiKeywordSearchStorage = {
        isMessageSearchIndexReady: () => true,
        async searchMessages(roomId, keyword) {
            const lower = keyword.toLowerCase()
            return allMessages
                .filter(
                    (m) => (roomId === 0 || m.roomId === roomId) && (!lower || m.content.toLowerCase().includes(lower)),
                )
                .reverse()
        },
        async fetchMessagesAround(roomId, messageId, before, after) {
            const roomMsgs = allMessages.filter((m) => m.roomId === roomId)
            const idx = roomMsgs.findIndex((m) => m._id === messageId)
            if (idx < 0) return []
            return roomMsgs.slice(Math.max(0, idx - before), Math.min(roomMsgs.length, idx + after + 1))
        },
        async getAllRooms() {
            return [{ roomId: -100, roomName: '闲聊群' } as any, { roomId: -200, roomName: '月之嗦面' } as any]
        },
    }

    const res = await executeMultiKeywordSearch(
        storage,
        {
            keywords: ['染色', '改模', 'AI', '显卡'],
            contextBefore: 1,
            contextAfter: 1,
        },
        base + 300_000,
    )

    assert.equal(res.ok, true)
    assert.equal(res.indexReady, true)
    assert.equal(res.clusters.length, 2)
    // Cluster in room -200 matched 3 distinct keywords (染色, AI, 改模) so it MUST rank #1 above room -100.
    assert.equal(res.clusters[0].roomId, -200)
    assert.equal(res.clusters[0].roomName, '月之嗦面')
    assert.equal(res.clusters[0].matchedKeywords.length, 3)
    // Context expansion pulled m0 (before m1) and m2 (after m1) plus hit m3.
    const ids = res.clusters[0].messages.map((m) => m._id)
    assert.ok(ids.includes('m0'))
    assert.ok(ids.includes('m1'))
    assert.ok(ids.includes('m3'))
})
