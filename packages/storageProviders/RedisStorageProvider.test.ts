import assert from 'node:assert/strict'
import test from 'node:test'
import RedisStorageProvider from './RedisStorageProvider'

class MockRedis {
    private hashes = new Map<string, Map<string, string>>()
    private zsets = new Map<string, Map<string, number>>()

    async hget(key: string, field: string): Promise<string | null> {
        return this.hashes.get(key)?.get(field) ?? null
    }

    async hset(key: string, field: string, value: string): Promise<number> {
        let map = this.hashes.get(key)
        if (!map) {
            map = new Map()
            this.hashes.set(key, map)
        }
        const existed = map.has(field)
        map.set(field, value)
        return existed ? 0 : 1
    }

    async hdel(key: string, field: string): Promise<number> {
        return this.hashes.get(key)?.delete(field) ? 1 : 0
    }

    async zadd(key: string, score: number, member: string): Promise<number> {
        let zset = this.zsets.get(key)
        if (!zset) {
            zset = new Map()
            this.zsets.set(key, zset)
        }
        const existed = zset.has(member)
        zset.set(member, Number(score))
        return existed ? 0 : 1
    }

    async zrem(key: string, member: string): Promise<number> {
        return this.zsets.get(key)?.delete(member) ? 1 : 0
    }

    async zrange(key: string, start: number, stop: number): Promise<string[]> {
        const entries = Array.from(this.zsets.get(key)?.entries() || []).sort((a, b) => a[1] - b[1])
        const end = stop === -1 ? entries.length : stop + 1
        return entries.slice(start, end).map(([member]) => member)
    }

    async zrevrange(key: string, start: number, stop: number): Promise<string[]> {
        const entries = Array.from(this.zsets.get(key)?.entries() || []).sort((a, b) => b[1] - a[1])
        const end = stop === -1 ? entries.length : stop + 1
        return entries.slice(start, end).map(([member]) => member)
    }

    async zrangebyscore(key: string, min: number | string, max: number | string): Promise<string[]> {
        const minNum = min === '-inf' ? -Infinity : Number(min)
        const maxNum = max === '+inf' ? Infinity : Number(max)
        return Array.from(this.zsets.get(key)?.entries() || [])
            .filter(([, score]) => score >= minNum && score <= maxNum)
            .sort((a, b) => a[1] - b[1])
            .map(([member]) => member)
    }
}

test('RedisStorageProvider keeps chatGroups isolated from rooms:keyList, preserves index=0, ascending order, and >= priority unread queries', async () => {
    const provider = new RedisStorageProvider('redis://127.0.0.1:6379', '10001')
    const mockRedis = new MockRedis()
    ;(provider as any).redis = mockRedis

    await provider.addRoom({
        roomId: -100,
        roomName: 'Group 100',
        index: 0,
        unreadCount: 0,
        priority: 4,
        utime: 1000,
        users: [],
        lastMessage: { content: 'read', timestamp: '10:00', username: 'A' },
        at: false,
    } as any)
    await provider.addRoom({
        roomId: -200,
        roomName: 'Group 200',
        index: 0,
        unreadCount: 2,
        priority: 4,
        utime: 3000,
        users: [],
        lastMessage: { content: 'unread', timestamp: '10:02', username: 'B' },
        at: false,
    } as any)

    await provider.addChatGroup({ name: 'First', index: 0, rooms: [-100] })
    await provider.addChatGroup({ name: 'Second', index: 1, rooms: [-200] })
    await provider.updateChatGroup('First', { name: 'Renamed', index: 0, rooms: [-100, -200] })

    const rooms = await provider.getAllRooms()
    assert.deepEqual(
        rooms.map((r) => r.roomId),
        [-200, -100],
    )

    const groups = await provider.getAllChatGroups()
    assert.deepEqual(
        groups.map((g) => g.name),
        ['Renamed', 'Second'],
    )

    assert.equal(await provider.getUnreadCount(2), 1)
    const firstUnread = await provider.getFirstUnreadRoom(2)
    assert.ok(firstUnread)
    assert.equal(firstUnread.roomId, -200)
})
