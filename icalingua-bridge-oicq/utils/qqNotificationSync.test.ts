import test from 'node:test'
import assert from 'node:assert/strict'
import {
    QQ_FRIEND_DND_SNS_FLAG_KEY,
    createQQNotificationSettingsSync,
    encodePackedVarints,
    isFriendDndFlagEnabled,
    parseOidb0xfd4FriendNotifyModesPage,
    parseOidb0xfe5GroupMasks,
} from './qqNotificationSync'

test('encodePackedVarints encodes protobuf base-128 varints', () => {
    // 13579 = 0x350B -> (0x0B | 0x80)=0x8B, 0x6A
    assert.deepEqual(encodePackedVarints([13579]), Buffer.from([0x8b, 0x6a]))
    // 20002 = 0x4E22 -> [0xA2, 0x9C, 0x01]
    assert.deepEqual(encodePackedVarints([20002]), Buffer.from([0xa2, 0x9c, 0x01]))
    assert.deepEqual(encodePackedVarints([0, 1, 127, 128]), Buffer.from([0x00, 0x01, 0x7f, 0x80, 0x01]))
})

test('isFriendDndFlagEnabled inspects bytes from index 4 onward for 0xff', () => {
    assert.equal(isFriendDndFlagEnabled(null), false)
    assert.equal(isFriendDndFlagEnabled(Buffer.alloc(0)), false)
    assert.equal(isFriendDndFlagEnabled(Buffer.from([0xff, 0xff, 0xff, 0xff])), false)
    assert.equal(isFriendDndFlagEnabled(Buffer.from([0x00, 0x00, 0x00, 0x01, 0x00, 0x00])), false)
    assert.equal(isFriendDndFlagEnabled(Buffer.from([0x00, 0x00, 0x00, 0x01, 0xff])), true)
    assert.equal(isFriendDndFlagEnabled(Buffer.from([0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0xff, 0x00])), true)
})

test('parseOidb0xfd4FriendNotifyModesPage decodes paginated friends and uses last 13579 entry', () => {
    const rsp = {
        2: { 1: 999999 },
        3: 0,
        101: [
            {
                3: 10001,
                10002: [
                    { 1: 13573, 2: Buffer.from([0x01, 0x02, 0x03, 0x04, 0xff]) },
                    { 1: QQ_FRIEND_DND_SNS_FLAG_KEY, 2: Buffer.from([0x00, 0x00, 0x00, 0x01, 0xff]) },
                ],
            },
            {
                3: { toNumber: () => 10002 },
                10002: [
                    { 1: QQ_FRIEND_DND_SNS_FLAG_KEY, 2: Buffer.from([0x00, 0x00, 0x00, 0x01, 0xff]) },
                    {
                        1: QQ_FRIEND_DND_SNS_FLAG_KEY,
                        2: { toBuffer: () => Buffer.from([0x00, 0x00, 0x00, 0x01, 0x00]) },
                    },
                ],
            },
            {
                3: 10003,
            },
        ],
    }

    const parsed = parseOidb0xfd4FriendNotifyModesPage(rsp)
    assert.equal(parsed.nextUin, 999999)
    assert.equal(parsed.isEnd, false)
    assert.equal(parsed.rawCount, 3)
    assert.equal(parsed.modes.get(10001), 4)
    assert.equal(parsed.modes.get(10002), 1)
    assert.equal(parsed.modes.get(10003), 1)
})

test('parseOidb0xfe5GroupMasks decodes group masks', () => {
    const parsed = parseOidb0xfe5GroupMasks({
        2: [
            { 3: 5001, 5: { 7: 1 } },
            { 3: 5002, 5: { 7: 2 } },
            { 3: 5003, 5: { 7: 3 } },
            { 3: 5004, 5: { 7: 4 } },
            { 3: 5005, 5: { 7: 99 } },
        ],
    })
    assert.equal(parsed.get(5001), 1)
    assert.equal(parsed.get(5002), 2)
    assert.equal(parsed.get(5003), 3)
    assert.equal(parsed.get(5004), 4)
    assert.equal(parsed.has(5005), false)
})

test('resolveInitialRoomNotifyMode fetches live group and friend DND settings, deduplicates, and refreshes after TTL', async () => {
    let clock = 1_000
    let groupFetches = 0
    let friendFetches = 0
    let groupMaskFor200 = 4
    let friendDndFor300 = true

    const sync = createQQNotificationSettingsSync({
        now: () => clock,
        cacheTtlMs: 60_000,
        missRetryCooldownMs: 5_000,
        liveFetchTimeoutMs: 2_000,
        logger: { log: () => {}, warn: () => {}, error: () => {} },
        jce: {
            encodeStruct: (nested) => nested,
            encodeWrapper: (map) => Buffer.from(JSON.stringify(map)),
            decode: (blob) => JSON.parse(blob.toString('utf8')),
        },
        pb: {
            encode: (obj) => Buffer.from(JSON.stringify(obj)),
        },
        getBot: () => ({
            uin: 12345,
            seq_id: 1,
            isOnline: () => true,
            async sendUni(cmd) {
                assert.equal(cmd, 'friendlist.GetTroopListReqV2')
                groupFetches++
                await new Promise((r) => setTimeout(r, 10))
                const row200: any[] = []
                row200[1] = 200
                row200[30] = groupMaskFor200
                const row201: any[] = []
                row201[1] = 201
                row201[30] = 2
                const resp: any[] = []
                resp[5] = [row200, row201]
                return Buffer.from(JSON.stringify(resp))
            },
            async sendOidbSvcTrpcTcp(cmd, body) {
                assert.equal(cmd, 'OidbSvcTrpcTcp.0xfd4_1')
                friendFetches++
                const req = JSON.parse(Buffer.from(body).toString('utf8'))
                assert.deepEqual(Buffer.from(req['10002'].data), Buffer.from([0x8b, 0x6a]))
                await new Promise((r) => setTimeout(r, 10))
                return {
                    3: 1,
                    101: [
                        {
                            3: 300,
                            10002: [
                                {
                                    1: QQ_FRIEND_DND_SNS_FLAG_KEY,
                                    2: friendDndFor300
                                        ? Buffer.from([0, 0, 0, 1, 0xff])
                                        : Buffer.from([0, 0, 0, 1, 0x00]),
                                },
                            ],
                        },
                        {
                            3: 301,
                            10002: [],
                        },
                    ],
                }
            },
        }),
    })

    // Concurrent resolution for two new groups should trigger only 1 fetch
    const [m200, m201] = await Promise.all([
        sync.resolveInitialRoomNotifyMode(-200),
        sync.resolveInitialRoomNotifyMode(-201),
    ])
    assert.equal(m200, 4)
    assert.equal(m201, 2)
    assert.equal(groupFetches, 1)

    // Concurrent resolution for two new private chats should trigger only 1 fetch
    const [f300, f301] = await Promise.all([
        sync.resolveInitialRoomNotifyMode(300),
        sync.resolveInitialRoomNotifyMode(301),
    ])
    assert.equal(f300, 4)
    assert.equal(f301, 1)
    assert.equal(friendFetches, 1)

    // Unknown stranger within missRetryCooldownMs should NOT re-fetch
    clock += 2_000
    assert.equal(await sync.resolveInitialRoomNotifyMode(99999), undefined)
    assert.equal(friendFetches, 1)

    // After missRetryCooldownMs, a cache miss DOES re-fetch
    clock += 4_000
    assert.equal(await sync.resolveInitialRoomNotifyMode(99999), undefined)
    assert.equal(friendFetches, 2)

    // After cacheTtlMs, even a previously cached room refreshes live to pick up changes made in official QQ
    groupMaskFor200 = 3
    friendDndFor300 = false
    clock += 65_000
    assert.equal(await sync.resolveInitialRoomNotifyMode(-200), 3)
    assert.equal(await sync.resolveInitialRoomNotifyMode(300), 1)
    assert.equal(groupFetches, 2)
    assert.equal(friendFetches, 3)

    // clear() resets cache
    sync.clear()
    groupMaskFor200 = 1
    assert.equal(await sync.resolveInitialRoomNotifyMode(-200), 1)
    assert.equal(groupFetches, 3)
})

test('resolveInitialRoomNotifyMode falls back to OidbSvcTrpcTcp.0xfe5_2 when GetTroopListReqV2 fails', async () => {
    const sync = createQQNotificationSettingsSync({
        logger: { log: () => {}, warn: () => {}, error: () => {} },
        jce: {
            encodeStruct: (nested) => nested,
            encodeWrapper: () => Buffer.alloc(0),
            decode: () => ({}),
        },
        pb: {
            encode: (obj) => Buffer.from(JSON.stringify(obj)),
        },
        getBot: () => ({
            uin: 12345,
            isOnline: () => true,
            async sendUni() {
                throw new Error('jce unavailable')
            },
            async sendOidbSvcTrpcTcp(cmd) {
                assert.equal(cmd, 'OidbSvcTrpcTcp.0xfe5_2')
                return {
                    2: [{ 3: 777, 5: { 7: 4 } }],
                }
            },
        }),
    })

    assert.equal(await sync.resolveInitialRoomNotifyMode(-777), 4)
})

test('resolveInitialRoomNotifyMode respects timeout and fallbackBlock without stalling', async () => {
    const sync = createQQNotificationSettingsSync({
        liveFetchTimeoutMs: 25,
        logger: { log: () => {}, warn: () => {}, error: () => {} },
        jce: {
            encodeStruct: (nested) => nested,
            encodeWrapper: () => Buffer.alloc(0),
            decode: () => ({}),
        },
        pb: {
            encode: () => Buffer.alloc(0),
        },
        getBot: () => ({
            uin: 12345,
            isOnline: () => true,
            async sendUni() {
                await new Promise((r) => setTimeout(r, 200))
                return Buffer.alloc(0)
            },
        }),
    })

    const mode = await sync.resolveInitialRoomNotifyMode(-888, { fallbackBlock: true })
    assert.equal(mode, 3)
})

test('syncAllRooms updates both group and friend rooms and handles partial protocol failure', async () => {
    const rooms = [
        { roomId: -100, notifyMode: 1 as const, priority: 3 },
        { roomId: -101, notifyMode: 4 as const, priority: 1 },
        { roomId: 200, notifyMode: 1 as const, priority: 4 },
        { roomId: 201, notifyMode: undefined, priority: 4 },
    ]
    const updates: Array<{ roomId: number; changes: any }> = []
    let refreshed = 0

    const sync = createQQNotificationSettingsSync({
        logger: { log: () => {}, warn: () => {}, error: () => {} },
        jce: {
            encodeStruct: (nested) => nested,
            encodeWrapper: () => Buffer.alloc(0),
            decode: (blob) => JSON.parse(blob.toString('utf8')),
        },
        pb: {
            encode: (obj) => Buffer.from(JSON.stringify(obj)),
        },
        getBot: () => ({
            uin: 12345,
            isOnline: () => true,
            async sendUni() {
                const row100: any[] = []
                row100[1] = 100
                row100[30] = 2
                const row101: any[] = []
                row101[1] = 101
                row101[30] = 4
                const resp: any[] = []
                resp[5] = [row100, row101]
                return Buffer.from(JSON.stringify(resp))
            },
            async sendOidbSvcTrpcTcp(cmd) {
                assert.equal(cmd, 'OidbSvcTrpcTcp.0xfd4_1')
                return {
                    3: 1,
                    101: [
                        { 3: 200, 10002: [{ 1: QQ_FRIEND_DND_SNS_FLAG_KEY, 2: Buffer.from([0, 0, 0, 1, 0xff]) }] },
                        { 3: 201, 10002: [] },
                    ],
                }
            },
        }),
    })

    const res = await sync.syncAllRooms(
        {
            async getAllRooms() {
                return rooms
            },
            async updateRoom(roomId, changes) {
                updates.push({ roomId, changes })
            },
        },
        async () => {
            refreshed++
        },
    )

    assert.equal(res.ok, true)
    assert.equal(res.syncedGroups, 1)
    assert.equal(res.syncedFriends, 2)
    assert.equal(res.syncedTotal, 3)
    assert.equal(refreshed, 1)
    assert.deepEqual(updates, [
        { roomId: -100, changes: { notifyMode: 2, priority: 1 } },
        { roomId: 200, changes: { notifyMode: 4, priority: 1 } },
        { roomId: 201, changes: { notifyMode: 1, priority: 4 } },
    ])
})

test('ensureRoomExists deduplicates concurrent new-room creation and preserves existing rooms', async () => {
    const db = new Map<number, { roomId: number; roomName: string; notifyMode?: any; priority: number }>()
    let addRoomCalls = 0
    let groupFetches = 0

    const sync = createQQNotificationSettingsSync({
        logger: { log: () => {}, warn: () => {}, error: () => {} },
        jce: {
            encodeStruct: (nested) => nested,
            encodeWrapper: () => Buffer.alloc(0),
            decode: (blob) => JSON.parse(blob.toString('utf8')),
        },
        pb: {
            encode: (obj) => Buffer.from(JSON.stringify(obj)),
        },
        getBot: () => ({
            uin: 12345,
            isOnline: () => true,
            async sendUni() {
                groupFetches++
                await new Promise((r) => setTimeout(r, 15))
                const row: any[] = []
                row[1] = 600
                row[30] = 4
                const resp: any[] = []
                resp[5] = [row]
                return Buffer.from(JSON.stringify(resp))
            },
            async sendOidbSvcTrpcTcp() {
                await new Promise((r) => setTimeout(r, 15))
                return {
                    3: 1,
                    101: [
                        {
                            3: 700,
                            10002: [{ 1: QQ_FRIEND_DND_SNS_FLAG_KEY, 2: Buffer.from([0, 0, 0, 1, 0xff]) }],
                        },
                    ],
                }
            },
        }),
    })

    const storage = {
        async getRoom(roomId: number) {
            const found = db.get(roomId)
            return found ? { ...found } : null
        },
        async addRoom(room: { roomId: number; roomName: string; notifyMode?: any; priority: number }) {
            addRoomCalls++
            db.set(room.roomId, { ...room })
        },
    }

    // Two concurrent messages for the same brand-new muted group
    const [r1, r2] = await Promise.all([
        sync.ensureRoomExists(storage, -600, () => ({ roomId: -600, roomName: 'MutedGroup', priority: 2 })),
        sync.ensureRoomExists(storage, -600, () => ({ roomId: -600, roomName: 'MutedGroup', priority: 2 })),
    ])
    assert.equal(addRoomCalls, 1)
    assert.equal(groupFetches, 1)
    assert.equal(r1.room.notifyMode, 4)
    assert.equal(r1.room.priority, 1)
    assert.equal(r2.room.notifyMode, 4)
    assert.equal(r2.room.priority, 1)
    assert.equal(Number(r1.created) + Number(r2.created), 1)

    // Brand-new muted friend chat
    const friendRes = await sync.ensureRoomExists(storage, 700, () => ({
        roomId: 700,
        roomName: 'MutedFriend',
        priority: 4,
    }))
    assert.equal(friendRes.created, true)
    assert.equal(friendRes.room.notifyMode, 4)
    assert.equal(friendRes.room.priority, 1)

    // Existing room with custom local priority must NOT be overwritten
    db.set(-600, { roomId: -600, roomName: 'MutedGroup', notifyMode: 1, priority: 5 })
    const existingRes = await sync.ensureRoomExists(storage, -600, () => ({
        roomId: -600,
        roomName: 'MutedGroup',
        priority: 2,
    }))
    assert.equal(existingRes.created, false)
    assert.equal(existingRes.room.notifyMode, 1)
    assert.equal(existingRes.room.priority, 5)
})

test('syncAllRooms still succeeds for groups when friend 0xfd4_1 fails on legacy protocol', async () => {
    const updates: Array<{ roomId: number; changes: any }> = []
    const sync = createQQNotificationSettingsSync({
        logger: { log: () => {}, warn: () => {}, error: () => {} },
        jce: {
            encodeStruct: (nested) => nested,
            encodeWrapper: () => Buffer.alloc(0),
            decode: (blob) => JSON.parse(blob.toString('utf8')),
        },
        pb: {
            encode: () => Buffer.alloc(0),
        },
        getBot: () => ({
            uin: 12345,
            isOnline: () => true,
            async sendUni() {
                const row: any[] = []
                row[1] = 100
                row[30] = 3
                const resp: any[] = []
                resp[5] = [row]
                return Buffer.from(JSON.stringify(resp))
            },
            async sendOidbSvcTrpcTcp() {
                throw new Error('0xfd4_1 unsupported')
            },
        }),
    })

    const res = await sync.syncAllRooms({
        async getAllRooms() {
            return [{ roomId: -100, notifyMode: 1, priority: 3 }]
        },
        async updateRoom(roomId, changes) {
            updates.push({ roomId, changes })
        },
    })

    assert.equal(res.ok, true)
    assert.equal(res.syncedGroups, 1)
    assert.equal(res.syncedFriends, 0)
    assert.equal(res.syncedTotal, 1)
    assert.deepEqual(updates, [{ roomId: -100, changes: { notifyMode: 3, priority: 1 } }])
})
