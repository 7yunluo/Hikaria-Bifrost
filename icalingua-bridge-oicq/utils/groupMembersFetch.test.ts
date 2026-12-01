import assert from 'node:assert/strict'
import test from 'node:test'
import { createGroupMembersFetcher, normalizeGroupId, type GroupMemberLike } from './groupMembersFetch'

interface TestMember extends GroupMemberLike {
    nickname: string
}

const makeMembers = (from: number, to: number, prefix = 'User'): TestMember[] => {
    const list: TestMember[] = []
    for (let id = from; id <= to; id++) {
        list.push({ user_id: id, nickname: `${prefix}${id}` })
    }
    return list
}

test('normalizeGroupId handles positive, negative, and invalid group ids', () => {
    assert.equal(normalizeGroupId(-123456), 123456)
    assert.equal(normalizeGroupId(123456), 123456)
    assert.equal(normalizeGroupId(0), 0)
    assert.equal(normalizeGroupId(Number.NaN), 0)
})

test('concurrent fetch calls for the same group deduplicate in-flight requests', async () => {
    let calls = 0
    const fetcher = createGroupMembersFetcher<TestMember>({
        fetchOnce: async () => {
            calls += 1
            await new Promise((r) => setTimeout(r, 10))
            return makeMembers(1, 20)
        },
        getExpectedCount: () => 20,
        sleep: async () => {},
    })

    const [a, b] = await Promise.all([fetcher.fetch(-10001), fetcher.fetch(10001)])
    assert.equal(calls, 1)
    assert.equal(a.length, 20)
    assert.equal(b.length, 20)
})

test('retries and merges when initial fetch returns truncated partial members', async () => {
    let calls = 0
    const fetcher = createGroupMembersFetcher<TestMember>({
        fetchOnce: async (_groupId, attempt) => {
            calls += 1
            if (attempt === 1) return makeMembers(1, 50)
            return makeMembers(40, 100)
        },
        getExpectedCount: () => 100,
        sleep: async () => {},
        logger: () => {},
    })

    const result = await fetcher.fetch(8888)
    assert.equal(calls, 2)
    assert.equal(result.length, 100)
})

test('preserves prior complete snapshot when subsequent refresh fails or truncates', async () => {
    let clock = 1000
    let attemptMode: 'full' | 'truncated' | 'throw' = 'full'
    const fetcher = createGroupMembersFetcher<TestMember>({
        fetchOnce: async () => {
            if (attemptMode === 'full') return makeMembers(1, 100, 'Full')
            if (attemptMode === 'truncated') return makeMembers(1, 10, 'Fresh')
            throw new Error('network error')
        },
        getExpectedCount: () => 100,
        cacheTtlMs: 5_000,
        now: () => clock,
        sleep: async () => {},
        logger: () => {},
    })

    const first = await fetcher.fetch(9999)
    assert.equal(first.length, 100)

    // Advance past TTL and return a truncated list
    clock += 10_000
    attemptMode = 'truncated'
    const second = await fetcher.fetch(9999)
    assert.equal(second.length, 100)
    assert.equal(second.find((m) => m.user_id === 1)?.nickname, 'Fresh1')
    assert.equal(second.find((m) => m.user_id === 99)?.nickname, 'Full99')

    // Advance past TTL and throw on all retries
    clock += 10_000
    attemptMode = 'throw'
    const third = await fetcher.fetch(9999)
    assert.equal(third.length, 100)
})

test('respects short TTL cache only when cached list is complete', async () => {
    let clock = 0
    let calls = 0
    const fetcher = createGroupMembersFetcher<TestMember>({
        fetchOnce: async () => {
            calls += 1
            return makeMembers(1, calls === 1 ? 10 : 50)
        },
        getExpectedCount: () => 50,
        cacheTtlMs: 30_000,
        maxAttempts: 1,
        now: () => clock,
        sleep: async () => {},
        logger: () => {},
    })

    const incomplete = await fetcher.fetch(555)
    assert.equal(incomplete.length, 10)
    assert.equal(calls, 1)

    // Incomplete cache should NOT short-circuit even within TTL
    clock += 1000
    const complete = await fetcher.fetch(555)
    assert.equal(complete.length, 50)
    assert.equal(calls, 2)

    // Complete cache SHOULD short-circuit within TTL
    clock += 1000
    const fromCache = await fetcher.fetch(555)
    assert.equal(fromCache.length, 50)
    assert.equal(calls, 2)

    // After TTL expires, refetches
    clock += 35_000
    await fetcher.fetch(555)
    assert.equal(calls, 3)
})
