import assert from 'node:assert/strict'
import test from 'node:test'
import {
    MAX_CLIENT_MSG_ID_LENGTH,
    SendMessageDedupTracker,
    buildClaimAck,
    extractMessageIdFromResult,
    normalizeClientMsgId,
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
