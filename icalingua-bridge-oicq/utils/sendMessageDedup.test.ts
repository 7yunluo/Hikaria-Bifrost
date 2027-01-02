import assert from 'node:assert/strict'
import test from 'node:test'
import { encodeGroupMessageId, encodePrivateMessageId } from './milkyMessageId'
import {
    MAX_CLIENT_MSG_ID_LENGTH,
    SendMessageDedupTracker,
    buildClaimAck,
    extractMessageIdFromResult,
    normalizeClientMsgId,
    normalizeCorrelationMessageId,
} from './sendMessageDedup'

test('normalizeClientMsgId trims valid strings and rejects empty or oversized ids', () => {
    assert.equal(normalizeClientMsgId(undefined), undefined)
    assert.equal(normalizeClientMsgId(null), undefined)
    assert.equal(normalizeClientMsgId(123), undefined)
    assert.equal(normalizeClientMsgId('   '), undefined)
    assert.equal(normalizeClientMsgId(' pending-42 '), 'pending-42')
    assert.equal(normalizeClientMsgId('a'.repeat(MAX_CLIENT_MSG_ID_LENGTH)), 'a'.repeat(MAX_CLIENT_MSG_ID_LENGTH))
    assert.equal(normalizeClientMsgId('a'.repeat(MAX_CLIENT_MSG_ID_LENGTH + 1)), undefined)
})

test('extractMessageIdFromResult supports oicq, milky, and onebot response shapes', () => {
    assert.equal(extractMessageIdFromResult({ data: { message_id: 'K8NPr==' } }), 'K8NPr==')
    assert.equal(extractMessageIdFromResult({ data: { message_seq: 9012 } }), '9012')
    assert.equal(extractMessageIdFromResult({ message_id: 45678 }), '45678')
    assert.equal(extractMessageIdFromResult({ messageId: 'msg-1' }), 'msg-1')
    assert.equal(extractMessageIdFromResult(null), undefined)
})

test('dedup blocks duplicate retries while in-flight and after sent, but allows retry after failure', () => {
    let now = 1_798_600_000_000
    const tracker = new SendMessageDedupTracker({
        nowMs: () => now,
        inFlightTtlMs: 60_000,
        sentTtlMs: 120_000,
        failedTtlMs: 60_000,
    })

    // 1. Initial send claims cleanly
    const c1 = tracker.claim('pending-1', -734220204)
    assert.equal(c1.action, 'proceed')
    assert.equal(c1.tracked, true)
    assert.deepEqual(buildClaimAck(c1), {
        ok: true,
        status: 'accepted',
        clientMsgId: 'pending-1',
        startedAt: now,
    })
    assert.equal(tracker.getStatus('pending-1').status, 'in_flight')

    // 2. Retry while attempt #1 is stuck waiting on qsign -> rejected as in_flight!
    now += 18_000
    const c2 = tracker.claim('pending-1', -734220204)
    assert.equal(c2.action, 'in_flight')
    assert.deepEqual(buildClaimAck(c2), {
        ok: true,
        status: 'in_flight',
        clientMsgId: 'pending-1',
        startedAt: 1_798_600_000_000,
    })

    // 3. Attempt #1 fails explicitly -> status becomes failed, retry is now allowed
    now += 7_000
    assert.equal(tracker.markFailed('pending-1', c1.token, 'qsign timeout'), true)
    const statusAfterFail = tracker.getStatus('pending-1')
    assert.equal(statusAfterFail.status, 'failed')
    assert.equal(statusAfterFail.error, 'qsign timeout')

    // 4. Retry after failure gets a new token and proceeds
    now += 1_000
    const c3 = tracker.claim('pending-1', -734220204)
    assert.equal(c3.action, 'proceed')
    assert.ok(c3.token > c1.token)

    // Stale completion from attempt #1 cannot clobber attempt #2
    assert.equal(tracker.markSent('pending-1', c1.token, 'stale-id'), false)
    assert.equal(tracker.markFailed('pending-1', c1.token, 'stale-err'), false)
    assert.equal(tracker.getStatus('pending-1').status, 'in_flight')

    // 5. Attempt #2 succeeds -> subsequent retries report already_sent
    now += 300
    assert.equal(tracker.markSent('pending-1', c3.token, 'srv-msg-1'), true)
    const statusAfterSent = tracker.getStatus('pending-1')
    assert.equal(statusAfterSent.status, 'sent')
    assert.equal(statusAfterSent.messageId, 'srv-msg-1')

    const c4 = tracker.claim('pending-1', -734220204)
    assert.equal(c4.action, 'already_sent')
    assert.deepEqual(buildClaimAck(c4), {
        ok: true,
        status: 'already_sent',
        clientMsgId: 'pending-1',
        messageId: 'srv-msg-1',
        startedAt: 1_798_600_026_000,
    })
})

test('untracked sends without clientMsgId always proceed without polluting tracker', () => {
    const tracker = new SendMessageDedupTracker()
    const c1 = tracker.claim(undefined, -734220204)
    const c2 = tracker.claim('', -734220204)
    assert.equal(c1.action, 'proceed')
    assert.equal(c1.tracked, false)
    assert.equal(c2.action, 'proceed')
    assert.equal(c2.tracked, false)
    assert.equal(tracker.size, 0)
    assert.equal(tracker.getStatus('').status, 'unknown')
})

test('expired entries are pruned and maxEntries evicts settled entries before in-flight entries', () => {
    let now = 10_000
    const tracker = new SendMessageDedupTracker({
        nowMs: () => now,
        inFlightTtlMs: 30_000,
        sentTtlMs: 20_000,
        maxEntries: 16,
    })

    const inflight = tracker.claim('active-1', -1)
    assert.equal(inflight.action, 'proceed')

    for (let i = 0; i < 20; i++) {
        const c = tracker.claim(`done-${i}`, -1)
        assert.equal(c.action, 'proceed')
        tracker.markSent(`done-${i}`, c.token, `id-${i}`)
    }

    assert.equal(tracker.size, 16)
    assert.equal(tracker.getStatus('active-1').status, 'in_flight')

    now += 35_000
    assert.equal(tracker.getStatus('active-1').status, 'unknown')
    const reclaimed = tracker.claim('active-1', -1)
    assert.equal(reclaimed.action, 'proceed')
})

test('reverse correlation maps (roomId, messageId) -> clientMsgId with format normalization, room isolation, and TTL', () => {
    let now = 1_800_000_000_000
    const tracker = new SendMessageDedupTracker({
        nowMs: () => now,
        sentTtlMs: 600_000,
    })

    // Base64 group ID recorded automatically via markSent using roomId from claim
    const groupMsgId = encodeGroupMessageId(10001, 20002, 55, 0)
    const claimGroup = tracker.claim('pending-group-1', -10001)
    assert.equal(claimGroup.action, 'proceed')
    assert.equal(tracker.markSent('pending-group-1', claimGroup.token, groupMsgId), true)
    assert.equal(tracker.lookupClientMsgId(-10001, groupMsgId), 'pending-group-1')
    // Strict room isolation: same messageId in another room must NOT correlate
    assert.equal(tracker.lookupClientMsgId(-99999, groupMsgId), undefined)

    // Numeric OneBot ID supports string/number normalization and whitespace trimming
    assert.equal(tracker.recordOutgoingMessageCorrelation(-10001, '123456789', 'pending-ob-1'), true)
    assert.equal(tracker.lookupClientMsgId(-10001, 123456789), 'pending-ob-1')
    assert.equal(tracker.lookupClientMsgId(-10001, ' 123456789 '), 'pending-ob-1')
    assert.equal(tracker.lookupClientMsgId(-20002, 123456789), undefined)

    // JSON-formatted IDs are matched safely
    const jsonId = '{"seq":77,"rand":88}'
    assert.equal(tracker.recordOutgoingMessageCorrelation(30003, jsonId, 'pending-json-1'), true)
    assert.equal(tracker.lookupClientMsgId(30003, jsonId), 'pending-json-1')
    assert.equal(tracker.lookupClientMsgId(30004, jsonId), undefined)

    // OICQ 17-byte private C2C ID tolerates <=5s server push timestamp drift within the same room only
    const c2cSent = encodePrivateMessageId(40004, 12, 1700000100, true)
    const c2cEchoSmallDrift = encodePrivateMessageId(40004, 12, 1700000103, true)
    const c2cEchoLargeDrift = encodePrivateMessageId(40004, 12, 1700000120, true)
    assert.equal(tracker.recordOutgoingMessageCorrelation(40004, c2cSent, 'pending-c2c-1'), true)
    assert.equal(tracker.lookupClientMsgId(40004, c2cSent), 'pending-c2c-1')
    assert.equal(tracker.lookupClientMsgId(40004, c2cEchoSmallDrift), 'pending-c2c-1')
    assert.equal(tracker.lookupClientMsgId(40004, c2cEchoLargeDrift), undefined)
    assert.equal(tracker.lookupClientMsgId(50005, c2cEchoSmallDrift), undefined)

    // markSent with explicit roomId overrides missing claim roomId
    const claimNoRoom = tracker.claim('pending-late-room')
    assert.equal(claimNoRoom.action, 'proceed')
    assert.equal(tracker.markSent('pending-late-room', claimNoRoom.token, 'late-id', -777), true)
    assert.equal(tracker.lookupClientMsgId(-777, 'late-id'), 'pending-late-room')
    assert.equal(tracker.lookupClientMsgId(-888, 'late-id'), undefined)

    // Roomless fallback only applies when roomId was unknown at record time
    assert.equal(tracker.recordOutgoingMessageCorrelation(undefined, 'roomless-id', 'pending-roomless'), true)
    assert.equal(tracker.lookupClientMsgId(-10001, 'roomless-id'), 'pending-roomless')

    // Invalid inputs are ignored cleanly
    assert.equal(normalizeCorrelationMessageId(''), undefined)
    assert.equal(normalizeCorrelationMessageId('   '), undefined)
    assert.equal(normalizeCorrelationMessageId(Number.NaN), undefined)
    assert.equal(tracker.recordOutgoingMessageCorrelation(-10001, '', 'pending-bad'), false)
    assert.equal(tracker.recordOutgoingMessageCorrelation(-10001, 'valid-id', '   '), false)

    // TTL expiration clears reverse correlations cleanly
    now += 600_000
    assert.equal(tracker.lookupClientMsgId(-10001, groupMsgId), undefined)
    assert.equal(tracker.lookupClientMsgId(-10001, 123456789), undefined)
    assert.equal(tracker.lookupClientMsgId(40004, c2cEchoSmallDrift), undefined)
    assert.equal(tracker.lookupClientMsgId(-10001, 'roomless-id'), undefined)
})

test('reverse correlation enforces maxEntries eviction and clear()', () => {
    const tracker = new SendMessageDedupTracker({ maxEntries: 16 })
    for (let i = 0; i < 20; i++) {
        tracker.recordOutgoingMessageCorrelation(-100, `msg-${i}`, `pending-${i}`)
    }
    assert.equal(tracker.lookupClientMsgId(-100, 'msg-0'), undefined)
    assert.equal(tracker.lookupClientMsgId(-100, 'msg-19'), 'pending-19')

    tracker.clear()
    assert.equal(tracker.lookupClientMsgId(-100, 'msg-19'), undefined)
})
