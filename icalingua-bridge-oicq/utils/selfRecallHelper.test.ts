import assert from 'node:assert/strict'
import test from 'node:test'
import {
    buildSelfRecallNoticeId,
    buildSelfRecallNoticeMessage,
    buildSelfRecallNoticeText,
    createSelfRecallTracker,
    handleSelfRecalledMessage,
    isRecalledBySelf,
} from './selfRecallHelper'

const encodeGroupId = (groupId: number, senderId: number, seq: number, random: number, time: number): string => {
    const buf = Buffer.alloc(21)
    buf.writeUInt32BE(groupId >>> 0, 0)
    buf.writeUInt32BE(senderId >>> 0, 4)
    buf.writeUInt32BE(seq >>> 0, 8)
    buf.writeUInt32BE(random >>> 0, 12)
    buf.writeUInt32BE(time >>> 0, 16)
    buf.writeUInt8(1, 20)
    return buf.toString('base64')
}

const encodePrivateId = (peerId: number, seq: number, random: number, time: number, self: boolean): string => {
    const buf = Buffer.alloc(17)
    buf.writeUInt32BE(peerId >>> 0, 0)
    buf.writeUInt32BE(seq >>> 0, 4)
    buf.writeUInt32BE(random >>> 0, 8)
    buf.writeUInt32BE(time >>> 0, 12)
    buf.writeUInt8(self ? 1 : 0, 16)
    return buf.toString('base64')
}

test('isRecalledBySelf matches any recall operated by self including recalling others as admin', () => {
    const selfUin = 762300446
    const peerUin = 123456789
    const adminUin = 987654321

    assert.equal(isRecalledBySelf({ selfUin, operatorId: selfUin }), true)
    assert.equal(isRecalledBySelf({ selfUin, operatorId: String(selfUin) }), true)

    assert.equal(isRecalledBySelf({ selfUin, operatorId: adminUin }), false)
    assert.equal(isRecalledBySelf({ selfUin, operatorId: peerUin }), false)

    assert.equal(isRecalledBySelf({ selfUin: 0, operatorId: 0 }), false)
    assert.equal(isRecalledBySelf({ selfUin: -1, operatorId: -1 }), false)
    assert.equal(isRecalledBySelf({ selfUin, operatorId: null }), false)
    assert.equal(isRecalledBySelf({ selfUin, operatorId: undefined }), false)
    assert.equal(isRecalledBySelf({ selfUin, operatorId: 'invalid' }), false)
})

test('buildSelfRecallNoticeId is deterministic across time-drifted private message IDs', () => {
    const roomId = 123456789
    const baseTime = 1795958282
    const id1 = encodePrivateId(roomId, 9897, 600911420, baseTime, true)
    const id2 = encodePrivateId(roomId, 9897, 111111111, baseTime + 1, true)
    const noticeId1 = buildSelfRecallNoticeId(roomId, id1)
    const noticeId2 = buildSelfRecallNoticeId(roomId, id2)
    assert.equal(noticeId1, noticeId2)
    assert.equal(noticeId1.startsWith(`recall-${roomId}-`), true)
})

test('buildSelfRecallNoticeText and buildSelfRecallNoticeMessage produce clean system notices', () => {
    const selfUin = 762300446
    const groupRoomId = -5550001

    assert.equal(
        buildSelfRecallNoticeText({
            selfUin,
            roomId: groupRoomId,
            existing: { senderId: selfUin, username: '我自己' },
        }),
        '你撤回了一条消息',
    )
    assert.equal(
        buildSelfRecallNoticeText({
            selfUin,
            roomId: groupRoomId,
            existing: { senderId: 123456789, username: '林澈' },
        }),
        '你撤回了 林澈 的一条消息',
    )
    assert.equal(
        buildSelfRecallNoticeText({
            selfUin,
            roomId: groupRoomId,
            fallbackSenderId: 123456789,
        }),
        '你撤回了 123456789 的一条消息',
    )

    const msgId = encodeGroupId(5550001, selfUin, 42, 7, 1795000000)
    const notice = buildSelfRecallNoticeMessage({
        selfUin,
        roomId: groupRoomId,
        messageId: msgId,
        existing: {
            _id: msgId,
            senderId: selfUin,
            username: '我自己',
            content: '必须清除的秘密内容',
            timestamp: '12:34:56',
            date: '2026/12/28',
            time: 1795000000123,
            files: [{ type: 'image/png', url: 'https://example.com/secret.png' }],
            code: '{"secret":true}',
        } as any,
    })
    assert.equal(notice.system, true)
    assert.equal(notice.content, '你撤回了一条消息')
    assert.equal(notice.time, 1795000000123)
    assert.equal(notice.timestamp, '12:34:56')
    assert.equal(notice.date, '2026/12/28')
    assert.equal(notice.username, '')
    assert.deepEqual(notice.files, [])
    assert.equal(notice.code, undefined)
    assert.equal(notice.replyMessage, undefined)
})

test('handleSelfRecalledMessage passes replacementMessage and deduplicates concurrent drifted IDs', async () => {
    const tracker = createSelfRecallTracker(15_000, 16)
    const selfUin = 762300446
    const roomId = 123456789
    const baseTime = 1795958282
    const id1 = encodePrivateId(roomId, 9897, 600911420, baseTime, true)
    const id2Drifted = encodePrivateId(roomId, 9897, 600911420, baseTime + 1, true)

    let removeCalls = 0
    let receivedReplacement: any = null
    let resolvePending: (() => void) | null = null
    const pendingGate = new Promise<void>((resolve) => {
        resolvePending = resolve
    })

    const fakeStorage = {
        getMessage: async (_rid: number, mid: string) => ({
            _id: mid,
            senderId: selfUin,
            username: '我自己',
            content: '将被删除的原内容',
            time: baseTime * 1000,
            timestamp: '10:00:00',
            date: '2026/12/28',
            files: [],
        }),
    }

    const fakeRemove = async (_storage: any, _rid: number, ids: (string | number)[], options?: any) => {
        removeCalls++
        receivedReplacement = options?.replacementMessage || null
        await pendingGate
        return { ok: true, removedIds: ids.map(String) }
    }

    const p1 = handleSelfRecalledMessage(fakeStorage as any, roomId, id1, tracker, {
        selfUin,
        removeFn: fakeRemove,
    })
    const p2 = handleSelfRecalledMessage(fakeStorage as any, roomId, id2Drifted, tracker, {
        selfUin,
        removeFn: fakeRemove,
    })
    resolvePending?.()

    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(removeCalls, 1)
    assert.equal(r1.ok, true)
    assert.equal(r1.skipped, undefined)
    assert.equal(receivedReplacement?.system, true)
    assert.equal(receivedReplacement?.content, '你撤回了一条消息')
    assert.equal(receivedReplacement?.time, baseTime * 1000)
    assert.equal(r2.ok, true)
    assert.equal(r2.skipped, true)

    const r3 = await handleSelfRecalledMessage(fakeStorage as any, roomId, id1, tracker, {
        selfUin,
        removeFn: fakeRemove,
    })
    assert.equal(removeCalls, 1)
    assert.equal(r3.skipped, true)
})

test('handleSelfRecalledMessage unmarks tracker on failure or rejection so retry succeeds', async () => {
    const tracker = createSelfRecallTracker(15_000, 16)
    const selfUin = 762300446
    const roomId = -5550001
    const msgId = encodeGroupId(5550001, selfUin, 500, 1, 1795000010)
    let attempt = 0

    const flakyRemove = async (_storage: any, _rid: number, ids: (string | number)[]) => {
        attempt++
        if (attempt === 1) {
            return { ok: false, error: 'temporary failure' }
        }
        if (attempt === 2) {
            throw new Error('db error')
        }
        return { ok: true, removedIds: ids.map(String) }
    }

    const failRes = await handleSelfRecalledMessage({} as any, roomId, msgId, tracker, {
        selfUin,
        removeFn: flakyRemove,
    })
    assert.equal(failRes.ok, false)
    assert.equal(tracker.hasRecentlyHandled(roomId, msgId), false)

    await assert.rejects(
        () =>
            handleSelfRecalledMessage({} as any, roomId, msgId, tracker, {
                selfUin,
                removeFn: flakyRemove,
            }),
        /db error/,
    )
    assert.equal(tracker.hasRecentlyHandled(roomId, msgId), false)

    const okRes = await handleSelfRecalledMessage({} as any, roomId, msgId, tracker, {
        selfUin,
        removeFn: flakyRemove,
    })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.skipped, undefined)
    assert.equal(attempt, 3)
})
