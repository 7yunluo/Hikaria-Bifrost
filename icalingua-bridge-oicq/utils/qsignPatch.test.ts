import assert from 'node:assert/strict'
import test from 'node:test'
import {
    PriorityAsyncLock,
    QSIGN_HIGH_PRIORITY_DEADLINE_MS,
    QSIGN_LOGIN_DEADLINE_MS,
    QSIGN_NORMAL_PRIORITY_DEADLINE_MS,
    executeQSignWithBoundedRetry,
    isHighPriorityQSignCmd,
    resolveQSignDeadlineMs,
} from './qsignPatch'

test('isHighPriorityQSignCmd prioritizes interactive sends, heartbeats, and login over background metadata', () => {
    assert.equal(isHighPriorityQSignCmd('MessageSvc.PbSendMsg'), true)
    assert.equal(isHighPriorityQSignCmd('trpc.qq_new_tech.status_svc.StatusService.SsoHeartBeat'), true)
    assert.equal(isHighPriorityQSignCmd('wtlogin.login'), true)
    assert.equal(isHighPriorityQSignCmd('OidbSvcTrpcTcp.0x11c5_100'), true)

    assert.equal(isHighPriorityQSignCmd('friendlist.GetTroopMemberList'), false)
    assert.equal(isHighPriorityQSignCmd('group_member_card.get_group_member_card_info'), false)
    assert.equal(isHighPriorityQSignCmd('ProfileService.Pb.ReqSystemMsgNew.Group'), false)
    assert.equal(isHighPriorityQSignCmd('OidbSvc.0x88d_0'), false)

    assert.equal(resolveQSignDeadlineMs('wtlogin.login'), QSIGN_LOGIN_DEADLINE_MS)
    assert.equal(resolveQSignDeadlineMs('MessageSvc.PbSendMsg'), QSIGN_HIGH_PRIORITY_DEADLINE_MS)
    assert.equal(resolveQSignDeadlineMs('friendlist.GetTroopMemberList'), QSIGN_NORMAL_PRIORITY_DEADLINE_MS)
})

test('PriorityAsyncLock wakes high-priority sends ahead of queued background commands', async () => {
    const lock = new PriorityAsyncLock()
    const order: string[] = []

    const releaseFirst = await lock.acquire({ highPriority: false, timeoutMs: 2_000, label: 'holder' })

    const bg1 = lock.acquire({ highPriority: false, timeoutMs: 2_000, label: 'bg1' }).then((rel) => {
        order.push('bg1')
        rel()
    })
    const bg2 = lock.acquire({ highPriority: false, timeoutMs: 2_000, label: 'bg2' }).then((rel) => {
        order.push('bg2')
        rel()
    })
    const send1 = lock.acquire({ highPriority: true, timeoutMs: 2_000, label: 'send1' }).then((rel) => {
        order.push('send1')
        rel()
    })
    const send2 = lock.acquire({ highPriority: true, timeoutMs: 2_000, label: 'send2' }).then((rel) => {
        order.push('send2')
        rel()
    })

    assert.equal(lock.pendingCount, 4)
    releaseFirst()
    await Promise.all([bg1, bg2, send1, send2])

    assert.deepEqual(order, ['send1', 'send2', 'bg1', 'bg2'])
    assert.equal(lock.pendingCount, 0)
})

test('PriorityAsyncLock evicts expired waiters cleanly so stale requests never fire late', async () => {
    const lock = new PriorityAsyncLock()
    const releaseHolder = await lock.acquire({ highPriority: true, timeoutMs: 2_000, label: 'holder' })

    const expiredPromise = lock.acquire({ highPriority: true, timeoutMs: 25, label: 'stale-send' })
    const survivorPromise = lock.acquire({ highPriority: false, timeoutMs: 2_000, label: 'survivor' })

    await assert.rejects(expiredPromise, /签名队列等待超时.*stale-send/)

    let survivorRan = false
    const survivorDone = survivorPromise.then((rel) => {
        survivorRan = true
        rel()
    })

    releaseHolder()
    await survivorDone
    assert.equal(survivorRan, true)
    assert.equal(lock.pendingCount, 0)
})

test('executeQSignWithBoundedRetry uses freshConnection on retries and caps timeout to remaining deadline', async () => {
    let now = 1_000_000
    const seenContexts: Array<{ attempt: number; timeoutMs: number; freshConnection: boolean }> = []

    const res = await executeQSignWithBoundedRetry(
        async (ctx) => {
            seenContexts.push(ctx)
            if (ctx.attempt === 0) {
                now += 10_000
                return { code: -1, msg: 'timeout of 10000ms exceeded' }
            }
            if (ctx.attempt === 1) {
                now += 2_000
                return { code: -1, msg: 'socket hang up' }
            }
            now += 200
            return { code: 0, data: { sign: 'abcd', token: '01', extra: '02' } }
        },
        {
            apiName: 'HeadSign',
            cmd: 'MessageSvc.PbSendMsg',
            deadlineMs: now + 20_000,
            requestTimeoutMs: 10_000,
            maxRetry: 2,
            retryDelaysMs: [500, 1_000],
            nowMs: () => now,
            sleepFn: async (ms) => {
                now += ms
            },
            logger: { warn: () => {} },
        },
    )

    assert.equal(res.code, 0)
    assert.equal(seenContexts.length, 3)
    assert.deepEqual(seenContexts[0], { attempt: 0, timeoutMs: 10_000, freshConnection: false })
    assert.deepEqual(seenContexts[1], { attempt: 1, timeoutMs: 9_500, freshConnection: true })
    assert.deepEqual(seenContexts[2], { attempt: 2, timeoutMs: 6_500, freshConnection: true })
})

test('executeQSignWithBoundedRetry fails fast when deadline has no budget left for another retry', async () => {
    let now = 2_000_000
    let attempts = 0

    await assert.rejects(
        executeQSignWithBoundedRetry(
            async () => {
                attempts++
                now += 10_000
                return { code: -1, msg: 'timeout of 10000ms exceeded' }
            },
            {
                apiName: 'HeadSign',
                cmd: 'MessageSvc.PbSendMsg',
                deadlineMs: now + 10_400,
                requestTimeoutMs: 10_000,
                maxRetry: 2,
                retryDelaysMs: [500, 1_000],
                nowMs: () => now,
                sleepFn: async (ms) => {
                    now += ms
                },
                logger: { warn: () => {} },
            },
        ),
        /签名请求超时/,
    )

    assert.equal(attempts, 1)
})

test('executeQSignWithBoundedRetry handles not registered by re-registering once', async () => {
    let now = 3_000_000
    let registerCalls = 0
    let signCalls = 0

    const res = await executeQSignWithBoundedRetry(
        async () => {
            signCalls++
            if (signCalls === 1) {
                return { code: 1, msg: 'uin not registered' }
            }
            return { code: 0, data: { sign: 'deadbeef' } }
        },
        {
            apiName: 'HeadSign',
            cmd: 'MessageSvc.PbSendMsg',
            deadlineMs: now + 15_000,
            handleNotRegistered: true,
            onNotRegistered: async () => {
                registerCalls++
                now += 200
            },
            nowMs: () => now,
            sleepFn: async (ms) => {
                now += ms
            },
            logger: { warn: () => {} },
        },
    )

    assert.equal(res.code, 0)
    assert.equal(registerCalls, 1)
    assert.equal(signCalls, 2)
})
