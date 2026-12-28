import assert from 'node:assert/strict'
import test from 'node:test'
import {
    applyGroupReaction,
    applyReactionUserIdChange,
    fetchGroupReactionUsers,
    mergeGroupReactions,
    normalizeReactionUserIds,
    parseOidb0x9083ReactionUsersResponse,
    readGroupReactions,
} from './MessageReactions'

const encodeGroupId = (groupId: number, senderId: number, seq: number, random = 1, time = 1700000000): string => {
    const buf = Buffer.alloc(21)
    buf.writeUInt32BE(groupId >>> 0, 0)
    buf.writeUInt32BE(senderId >>> 0, 4)
    buf.writeUInt32BE(seq >>> 0, 8)
    buf.writeUInt32BE(random >>> 0, 12)
    buf.writeUInt32BE(time >>> 0, 16)
    buf.writeUInt8(1, 20)
    return buf.toString('base64')
}

const createMemoryStorage = (initialMessage: any) => {
    let message = initialMessage ? structuredClone(initialMessage) : null
    const updates: Array<{ roomId: number; messageId: string | number; patch: Record<string, any> }> = []
    const storage: any = {
        async getMessage(_roomId: number, _messageId: string) {
            return message ? structuredClone(message) : null
        },
        async updateMessage(roomId: number, messageId: string | number, patch: Record<string, any>) {
            updates.push({ roomId, messageId, patch: structuredClone(patch) })
            if (message) {
                message = { ...message, ...structuredClone(patch) }
            }
        },
    }
    return {
        storage,
        updates,
        getMessageSnapshot: () => (message ? structuredClone(message) : null),
    }
}

test('normalizeReactionUserIds filters invalid values and deduplicates', () => {
    assert.deepEqual(normalizeReactionUserIds([1001, '1002', 1001, 0, -5, 'abc', 1003n]), [1001, 1002, 1003])
    assert.deepEqual(normalizeReactionUserIds(undefined), [])
    assert.deepEqual(normalizeReactionUserIds([1, 2, 3, 4], 2), [1, 2])
})

test('applyReactionUserIdChange tracks adds, removals, and self state', () => {
    assert.deepEqual(applyReactionUserIdChange(undefined, 2001, true, 1000, false), [2001])
    assert.deepEqual(applyReactionUserIdChange([2001], 1000, true, 1000, true), [2001, 1000])
    assert.deepEqual(applyReactionUserIdChange([2001, 1000], 2001, false, 1000, true), [1000])
    assert.deepEqual(applyReactionUserIdChange([2001, 1000], 1000, false, 1000, false), [2001])
})

test('mergeGroupReactions and readGroupReactions preserve persisted user_ids', () => {
    const existing = [
        { id: '76', type: 1, count: 2, is_clicked: true, user_ids: [1001, 1002] },
        { id: '128514', type: 2, count: 1, is_clicked: false, user_ids: [1003] },
    ]
    const incoming = [
        { id: '76', type: 1, count: 2, is_clicked: true },
        { id: '128514', type: 2, count: 0, is_clicked: false },
    ]
    assert.deepEqual(mergeGroupReactions(incoming, existing), [
        { id: '76', type: 1, count: 2, is_clicked: true, user_ids: [1001, 1002] },
    ])
    assert.deepEqual(readGroupReactions({ group_id: 123456, emoji_reactions: incoming }, existing), {
        emoji_reactions: [{ id: '76', type: 1, count: 2, is_clicked: true, user_ids: [1001, 1002] }],
    })
})

test('applyGroupReaction records, deduplicates, removes user_ids and updates even when count is unchanged', async () => {
    const groupId = 987654
    const msgId = encodeGroupId(groupId, 2001, 42)
    const { storage, updates, getMessageSnapshot } = createMemoryStorage({
        _id: msgId,
        deleted: false,
        emoji_reactions: [{ id: '76', type: 1, count: 1, is_clicked: false }],
    })
    const published: Array<{ roomId: number; messageId: string; patch: any }> = []
    const publish = (roomId: number, messageId: string, patch: any) => published.push({ roomId, messageId, patch })

    // Same count (1) as existing reaction, but user_id was previously unknown — must persist & publish.
    await applyGroupReaction(
        storage,
        1000,
        { group_id: groupId, seq: 42, message_id: msgId, user_id: 2001, id: '76', type: 1, set: true, count: 1 } as any,
        publish,
        async () => ({}),
    )
    assert.deepEqual(getMessageSnapshot().emoji_reactions, [
        { id: '76', type: 1, count: 1, is_clicked: false, user_ids: [2001] },
    ])
    assert.equal(updates.length, 1)
    assert.equal(published.length, 1)

    // Self adds reaction.
    await applyGroupReaction(
        storage,
        1000,
        { group_id: groupId, seq: 42, message_id: msgId, user_id: 1000, id: '76', type: 1, set: true, count: 2 } as any,
        publish,
        async () => ({}),
    )
    assert.deepEqual(getMessageSnapshot().emoji_reactions, [
        { id: '76', type: 1, count: 2, is_clicked: true, user_ids: [2001, 1000] },
    ])

    // Duplicate event for same user/count/clicked state is a no-op.
    await applyGroupReaction(
        storage,
        1000,
        { group_id: groupId, seq: 42, message_id: msgId, user_id: 1000, id: '76', type: 1, set: true, count: 2 } as any,
        publish,
        async () => ({}),
    )
    assert.equal(updates.length, 2)

    // Other user removes reaction.
    await applyGroupReaction(
        storage,
        1000,
        { group_id: groupId, seq: 42, message_id: msgId, user_id: 2001, id: '76', type: 1, set: false, count: 1 } as any,
        publish,
        async () => ({}),
    )
    assert.deepEqual(getMessageSnapshot().emoji_reactions, [
        { id: '76', type: 1, count: 1, is_clicked: true, user_ids: [1000] },
    ])
})

test('parseOidb0x9083ReactionUsersResponse handles direct list, nested wrapper, cookie, and minimal ack', () => {
    const direct = parseOidb0x9083ReactionUsersResponse({
        1: [
            { 1: 2001, 2: 'u_abc', 3: 'Alice' },
            { 1: 2002, 2: 'Bob' },
        ],
        2: Buffer.from('cursor1'),
        3: 0,
    })
    assert.deepEqual(direct.users, [
        { userId: 2001, uid: 'u_abc', nickname: 'Alice' },
        { userId: 2002, nickname: 'Bob' },
    ])
    assert.equal(direct.isLast, false)
    assert.ok(Buffer.isBuffer(direct.cookie))

    const nested = parseOidb0x9083ReactionUsersResponse({
        1: {
            1: [{ 1: '3001', 2: Buffer.from('Carol') }],
        },
        3: 1,
    })
    assert.deepEqual(nested.users, [{ userId: 3001, nickname: 'Carol' }])
    assert.equal(nested.isLast, true)
    assert.equal(nested.cookie, null)

    // 4-byte minimal ACK (18 01 20 01) decoded as empty user list.
    const minimalAck = parseOidb0x9083ReactionUsersResponse(Buffer.from([0x18, 0x01, 0x20, 0x01]), () => ({ 3: 1, 4: 1 }))
    assert.deepEqual(minimalAck.users, [])
    assert.equal(minimalAck.isLast, true)
})

test('fetchGroupReactionUsers merges OIDB users, stored user_ids, and self, and backfills storage', async () => {
    const groupId = 123456
    const msgId = encodeGroupId(groupId, 2001, 88)
    const { storage, updates, getMessageSnapshot } = createMemoryStorage({
        _id: msgId,
        deleted: false,
        emoji_reactions: [{ id: '76', type: 1, count: 3, is_clicked: true, user_ids: [2002] }],
    })
    const published: any[] = []
    const res = await fetchGroupReactionUsers(
        {
            storage,
            selfId: 1000,
            selfNick: 'Me',
            pb: {
                encode: (obj) => Buffer.from(JSON.stringify(obj)),
                decode: (buf) => JSON.parse(Buffer.from(buf).toString('utf8')),
            },
            sendOidbSvcTrpcTcp: async (cmd, body) => {
                assert.equal(cmd, 'OidbSvcTrpcTcp.0x9083_1')
                const parsedBody = JSON.parse(Buffer.from(body).toString('utf8'))
                if (!parsedBody[6]) {
                    return {
                        1: [{ 1: 2001, 3: 'AliceOidb' }],
                        2: Buffer.from('page2').toString('base64'),
                        3: 0,
                    }
                }
                return {
                    1: [{ 1: 2002, 3: 'BobOidb' }],
                    3: 1,
                }
            },
            publish: (roomId, messageId, patch) => published.push({ roomId, messageId, patch }),
            resolveMemberInfo: (_gid, uid) =>
                uid === 2001 ? { nickname: 'Alice', card: 'GroupAlice', role: 'admin' } : null,
        },
        { roomId: -groupId, messageId: msgId, id: '76', type: 1 },
    )
    assert.equal(res.source, 'server')
    assert.equal(res.isComplete, true)
    assert.equal(res.totalCount, 3)
    assert.deepEqual(res.users, [
        { userId: 2001, nickname: 'Alice', card: 'GroupAlice', role: 'admin' },
        { userId: 2002, nickname: 'BobOidb' },
        { userId: 1000, nickname: 'Me', isSelf: true },
    ])
    assert.equal(updates.length, 1)
    assert.equal(published.length, 1)
    assert.deepEqual(getMessageSnapshot().emoji_reactions[0].user_ids, [2001, 2002, 1000])
})

test('fetchGroupReactionUsers falls back gracefully when OIDB throws', async () => {
    const groupId = 123456
    const msgId = encodeGroupId(groupId, 2001, 99)
    const { storage } = createMemoryStorage({
        _id: msgId,
        deleted: false,
        emoji_reactions: [{ id: '128514', type: 2, count: 2, is_clicked: true, user_ids: [2003] }],
    })
    const res = await fetchGroupReactionUsers(
        {
            storage,
            selfId: 1000,
            selfNick: 'Me',
            pb: {
                encode: () => Buffer.alloc(1),
                decode: () => ({}),
            },
            sendOidbSvcTrpcTcp: async () => {
                throw new Error('no privilege')
            },
            resolveMemberInfo: () => null,
        },
        { roomId: -groupId, messageId: msgId, id: '128514', type: 2 },
    )
    assert.equal(res.source, 'cache')
    assert.equal(res.isComplete, true)
    assert.equal(res.totalCount, 2)
    assert.deepEqual(res.users.map((u) => u.userId), [2003, 1000])
})
