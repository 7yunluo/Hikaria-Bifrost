import assert from 'node:assert/strict'
import test from 'node:test'
import Message from '@icalingua/types/Message'
import {
    buildPrivateTimeDriftIds,
    buildRoomLastMessageFromMessage,
    classifyRawHistoryBatch,
    dedupePrivateBatchBeforeInsert,
    extractGroupSeqFromMessageId,
    extractLatestGroupSeq,
    prioritizeSyncTargets,
    runWithDynamicConcurrency,
    shouldSkipGroupHistorySync,
    shouldUpdateRoomLastMessage,
} from './historySync'

const makeGroupMsgId = (groupId: number, senderId: number, seq: number, timeSec = 1700000000): string => {
    const buf = Buffer.alloc(21)
    buf.writeUInt32BE(groupId >>> 0, 0)
    buf.writeUInt32BE(senderId >>> 0, 4)
    buf.writeUInt32BE(seq >>> 0, 8)
    buf.writeUInt32BE(12345, 12)
    buf.writeUInt32BE(timeSec >>> 0, 16)
    buf.writeUInt8(1, 20)
    return buf.toString('base64')
}

const makePrivateMsgId = (peerId: number, seq: number, random: number, timeSec: number, self = 0): string => {
    const buf = Buffer.alloc(17)
    buf.writeUInt32BE(peerId >>> 0, 0)
    buf.writeUInt32BE(seq >>> 0, 4)
    buf.writeUInt32BE(random >>> 0, 8)
    buf.writeUInt32BE(timeSec >>> 0, 12)
    buf.writeUInt8(self, 16)
    return buf.toString('base64')
}

const makeMsg = (id: string, overrides: Partial<Message> = {}): Message => ({
    _id: id,
    senderId: 10001,
    username: 'Alice',
    content: 'hello',
    time: 1700000000000,
    files: [],
    ...overrides,
})

test('dedupePrivateBatchBeforeInsert keeps new messages, skips exact matches, and replaces drifted IDs', async () => {
    const peerId = 123456
    const existingExactId = makePrivateMsgId(peerId, 10, 111, 1700000100, 0)
    const driftedStoredId = makePrivateMsgId(peerId, 11, 222, 1700000201, 1)
    const driftedFreshId = makePrivateMsgId(peerId, 11, 222, 1700000200, 1)
    const brandNewId = makePrivateMsgId(peerId, 12, 333, 1700000300, 0)

    const db = new Map<string, Message>([
        [existingExactId, makeMsg(existingExactId, { content: 'old exact' })],
        [driftedStoredId, makeMsg(driftedStoredId, { content: 'self echo drifted' })],
    ])
    const replaced: Array<{ oldId: string; newId: string }> = []

    const batch = [
        makeMsg(existingExactId, { content: 'old exact' }),
        makeMsg(driftedFreshId, { content: 'self echo canonical' }),
        makeMsg(brandNewId, { content: 'brand new message' }),
    ]

    const result = await dedupePrivateBatchBeforeInsert(
        peerId,
        batch,
        new Set<string>(),
        async (mid) => db.get(mid) || null,
        async (oldId, replacement) => {
            replaced.push({ oldId, newId: String(replacement._id) })
            db.delete(oldId)
            db.set(String(replacement._id), replacement)
        },
    )

    assert.equal(result.firstMsgExists, true)
    assert.equal(result.anyExisting, true)
    assert.equal(result.existingCount, 2)
    assert.deepEqual(
        result.toInsert.map((m) => m._id),
        [brandNewId],
    )
    assert.deepEqual(replaced, [{ oldId: driftedStoredId, newId: driftedFreshId }])
})

test('dedupePrivateBatchBeforeInsert leaves all genuinely new messages in toInsert', async () => {
    const peerId = 987654
    const id1 = makePrivateMsgId(peerId, 1, 10, 1700001000, 0)
    const id2 = makePrivateMsgId(peerId, 2, 20, 1700001010, 1)

    const result = await dedupePrivateBatchBeforeInsert(
        peerId,
        [makeMsg(id1), makeMsg(id2)],
        new Set<string>(),
        async () => null,
        async () => {},
    )

    assert.equal(result.firstMsgExists, false)
    assert.equal(result.anyExisting, false)
    assert.equal(result.existingCount, 0)
    assert.deepEqual(
        result.toInsert.map((m) => m._id),
        [id1, id2],
    )
    assert.equal(buildPrivateTimeDriftIds(id1).length, 5)
})

test('extractLatestGroupSeq ignores trailing synthetic system messages and finds max group seq', () => {
    const seq1 = makeGroupMsgId(1000, 11, 450)
    const seq2 = makeGroupMsgId(1000, 12, 455)
    assert.equal(extractGroupSeqFromMessageId(seq1), 450)
    assert.equal(extractGroupSeqFromMessageId('poke-12345'), null)
    assert.equal(extractLatestGroupSeq([makeMsg('system-1'), makeMsg(seq1), makeMsg(seq2), makeMsg('recall-99')]), 455)
    assert.equal(extractLatestGroupSeq([makeMsg('system-1')]), null)
})

test('buildRoomLastMessageFromMessage and shouldUpdateRoomLastMessage handle media fallback and same-second ms drift', () => {
    const msg = makeMsg('id-1', {
        senderId: 20002,
        username: 'Bob',
        content: '',
        time: 1700000000000,
        files: [{ type: 'image/png', url: 'https://example.com/a.png', isFace: false }],
    })
    const last = buildRoomLastMessageFromMessage(msg, '', 10000)
    assert.equal(last.content, '[Image]')
    assert.equal(last.username, 'Bob')
    assert.equal(last.userId, 20002)
    assert.match(last.timestamp || '', /^\d{2}:\d{2}$/)

    const selfLast = buildRoomLastMessageFromMessage({ ...msg, senderId: 10000 }, 'hi', 10000)
    assert.equal(selfLast.username, 'You')
    assert.equal(selfLast.content, 'hi')

    // Live message added +5ms in same second, with empty preview
    assert.equal(
        shouldUpdateRoomLastMessage({ utime: 1700000000005, lastMessage: { content: '' } }, 1700000000000, 'hi'),
        true,
    )
    // Existing preview already non-empty at newer ms -> do not overwrite
    assert.equal(
        shouldUpdateRoomLastMessage(
            { utime: 1700000000005, lastMessage: { content: 'existing' } },
            1700000000000,
            'hi',
        ),
        false,
    )
    // Strictly newer timestamp -> update
    assert.equal(
        shouldUpdateRoomLastMessage(
            { utime: 1700000000005, lastMessage: { content: 'existing' } },
            1700000001000,
            'hi',
        ),
        true,
    )
})

test('prioritizeSyncTargets ranks selected > unread > pinned > utime across mixed DM and group rooms', () => {
    const roomMap = new Map([
        [1, { index: 0, utime: 5000 }], // DM selected
        [-2, { index: 0, utime: 3000 }], // Group with unread
        [3, { index: 1, utime: 1000 }], // Pinned DM
        [-4, { index: 0, utime: 4000 }], // Recent group
        [5, { index: 0, utime: 2000 }], // Older DM
    ])
    const sorted = prioritizeSyncTargets(
        [{ roomId: 5 }, { roomId: -4 }, { roomId: 3 }, { roomId: -2, unread: 3 }, { roomId: 1 }],
        roomMap,
        1,
    )
    assert.deepEqual(
        sorted.map((item) => item.roomId),
        [1, -2, 3, -4, 5],
    )
})

test('runWithDynamicConcurrency promotes requested priorityRoomId and supports abort', async () => {
    const processed: number[] = []
    let priorityToInject: number | undefined
    const items = [{ roomId: 1 }, { roomId: 2 }, { roomId: 3 }, { roomId: 4 }]

    await runWithDynamicConcurrency(
        items,
        1,
        async (item) => {
            processed.push(item.roomId)
            if (item.roomId === 1) priorityToInject = 4
        },
        {
            consumePriorityRoomId: () => {
                const next = priorityToInject
                priorityToInject = undefined
                return next
            },
        },
    )
    assert.deepEqual(processed, [1, 4, 2, 3])

    let abortFlag = false
    const abortedProcessed: number[] = []
    const res = await runWithDynamicConcurrency(
        [{ roomId: 10 }, { roomId: 20 }, { roomId: 30 }],
        1,
        async (item) => {
            abortedProcessed.push(item.roomId)
            if (item.roomId === 10) abortFlag = true
        },
        { shouldAbort: () => abortFlag },
    )
    assert.equal(res.aborted, true)
    assert.deepEqual(abortedProcessed, [10])
})

test('shouldSkipGroupHistorySync skips empty groups, synced localSeq, and checked serverSeq', () => {
    assert.equal(shouldSkipGroupHistorySync(null, 0), true)
    assert.equal(shouldSkipGroupHistorySync(null, -1), true)
    assert.equal(shouldSkipGroupHistorySync(null, Number.NaN), true)
    assert.equal(shouldSkipGroupHistorySync(100, 100), true)
    assert.equal(shouldSkipGroupHistorySync(105, 100), true)
    assert.equal(shouldSkipGroupHistorySync(80, 100, 100), true)
    assert.equal(shouldSkipGroupHistorySync(null, 100, 120), true)
    assert.equal(shouldSkipGroupHistorySync(null, 100), false)
    assert.equal(shouldSkipGroupHistorySync(80, 100, 99), false)
})

test('classifyRawHistoryBatch pre-filters existing messages for groups and private chats before processing', async () => {
    const groupId = 1000
    const gid1 = makeGroupMsgId(groupId, 11, 10)
    const gid2 = makeGroupMsgId(groupId, 12, 11)
    const gid3 = makeGroupMsgId(groupId, 13, 12)
    const db = new Map<string, Message>([
        [gid1, makeMsg(gid1, { content: 'existing-1' })],
        [gid2, makeMsg(gid2, { content: 'existing-2' })],
    ])

    const allExisting = await classifyRawHistoryBatch(
        -groupId,
        [{ message_id: gid1 }, { message_id: gid2 }],
        new Set<string>(),
        async (mid) => db.get(mid) || null,
    )
    assert.equal(allExisting.firstMsgExists, true)
    assert.equal(allExisting.newCount, 0)
    assert.equal(allExisting.replaceCount, 0)
    assert.deepEqual(
        allExisting.actions.map((a) => a.kind),
        ['skip', 'skip'],
    )

    const mixedGroup = await classifyRawHistoryBatch(
        -groupId,
        [{ message_id: gid1 }, { message_id: gid3 }, { message_id: gid3 }],
        new Set<string>(),
        async (mid) => db.get(mid) || null,
    )
    assert.equal(mixedGroup.firstMsgExists, true)
    assert.equal(mixedGroup.newCount, 1)
    assert.deepEqual(
        mixedGroup.actions.map((a) => a.kind),
        ['skip', 'insert', 'skip'],
    )

    const peerId = 456789
    const dmExact = makePrivateMsgId(peerId, 1, 100, 1700000100, 0)
    const dmDriftedStored = makePrivateMsgId(peerId, 2, 200, 1700000201, 1)
    const dmDriftedFresh = makePrivateMsgId(peerId, 2, 200, 1700000200, 1)
    const dmBrandNew = makePrivateMsgId(peerId, 3, 300, 1700000300, 0)
    db.set(dmExact, makeMsg(dmExact))
    db.set(dmDriftedStored, makeMsg(dmDriftedStored))

    const dmRes = await classifyRawHistoryBatch(
        peerId,
        [{ message_id: dmExact }, { message_id: dmDriftedFresh }, { message_id: dmBrandNew }],
        new Set<string>(),
        async (mid) => db.get(mid) || null,
    )
    assert.equal(dmRes.firstMsgExists, true)
    assert.equal(dmRes.newCount, 1)
    assert.equal(dmRes.replaceCount, 1)
    assert.equal(dmRes.actions[0].kind, 'skip')
    assert.deepEqual(dmRes.actions[1], { kind: 'replace', rawId: dmDriftedFresh, oldId: dmDriftedStored })
    assert.deepEqual(dmRes.actions[2], { kind: 'insert', rawId: dmBrandNew })
})
