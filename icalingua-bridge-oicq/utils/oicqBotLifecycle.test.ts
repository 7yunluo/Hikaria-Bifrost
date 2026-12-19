import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type LoginForm from '@icalingua/types/LoginForm'
import {
    OicqBotLifecycle,
    QR_CODE_TTL_MS,
    QR_FETCH_GRACE_MS,
    getOicqClientConfigKey,
    getOicqLoginMode,
    isPendingQrCodeValid,
    mergeLoginFormPreservingExisting,
    shouldRecreateOicqBot,
    type OicqBotLike,
    type PendingOicqLoginState,
} from './oicqBotLifecycle'

class MockOicqBot extends EventEmitter implements OicqBotLike {
    readonly uin: number
    terminated = 0

    constructor(uin: number) {
        super()
        this.uin = uin
    }

    terminate(): void {
        this.terminated += 1
        this.emit('internal.offline')
    }
}

const makeForm = (overrides: Partial<LoginForm> = {}): LoginForm => ({
    username: 762300446,
    password: 'secret',
    protocol: 64,
    storageType: 'sqlite',
    mdbConnStr: '',
    useNT: true,
    forceWt: false,
    forceAlgoT544: false,
    signAPIAddress: '',
    signAPIKey: '',
    apkInfo: '',
    ...overrides,
})

test('initial login attaches login and event handlers and delivers incoming messages once', () => {
    const lifecycle = new OicqBotLifecycle<MockOicqBot>()
    const form = makeForm()
    const bot1 = new MockOicqBot(Number(form.username))
    const received: string[] = []
    let onlineCount = 0

    lifecycle.setCurrentBot(bot1, getOicqClientConfigKey(form))
    lifecycle.attachLoginHandlers(bot1, [
        [
            'system.online',
            () => {
                onlineCount += 1
            },
        ],
    ])

    const attached = lifecycle.ensureEventHandlersAttached(bot1, [
        [
            'message',
            (payload: string) => {
                received.push(payload)
            },
        ],
    ])

    assert.equal(attached, true)
    bot1.emit('system.online')
    bot1.emit('message', 'hello-1')

    assert.equal(onlineCount, 1)
    assert.deepEqual(received, ['hello-1'])
})

test('same-bot reconnect is idempotent and does not duplicate event listeners', () => {
    const lifecycle = new OicqBotLifecycle<MockOicqBot>()
    const form = makeForm()
    const bot1 = new MockOicqBot(Number(form.username))
    const received: string[] = []
    const entries = [
        [
            'message',
            (payload: string) => {
                received.push(payload)
            },
        ],
    ] as const

    lifecycle.setCurrentBot(bot1, getOicqClientConfigKey(form))
    assert.equal(lifecycle.ensureEventHandlersAttached(bot1, entries), true)
    assert.equal(lifecycle.ensureEventHandlersAttached(bot1, entries), false)

    bot1.emit('message', 'reconnect-msg')
    assert.deepEqual(received, ['reconnect-msg'])
})

test('re-login after error or config change detaches old bot cleanly and attaches handlers to new bot', () => {
    const lifecycle = new OicqBotLifecycle<MockOicqBot>()
    const form1 = makeForm()
    const bot1 = new MockOicqBot(Number(form1.username))
    let internalOfflineFired = 0
    bot1.on('internal.offline', () => {
        internalOfflineFired += 1
    })

    const received: Array<{ bot: string; msg: string }> = []
    let onlineBots: string[] = []

    lifecycle.setCurrentBot(bot1, getOicqClientConfigKey(form1))
    lifecycle.attachLoginHandlers(bot1, [['system.online', () => onlineBots.push('bot1')]])
    assert.equal(
        lifecycle.ensureEventHandlersAttached(bot1, [
            ['message', (msg: string) => received.push({ bot: 'bot1', msg })],
        ]),
        true,
    )

    // Simulate loginError forcing a new Client instance even while adapter was already loggedIn
    assert.equal(shouldRecreateOicqBot(bot1, lifecycle.getCurrentConfigKey(), form1, true), true)

    lifecycle.detachBot(bot1)
    assert.equal(bot1.terminated, 1)
    assert.equal(internalOfflineFired, 1, 'oicq internal listeners must remain intact on terminate')
    assert.equal(bot1.listenerCount('message'), 0)
    assert.equal(bot1.listenerCount('system.online'), 0)

    const bot2 = new MockOicqBot(Number(form1.username))
    lifecycle.setCurrentBot(bot2, getOicqClientConfigKey(form1))
    lifecycle.attachLoginHandlers(bot2, [['system.online', () => onlineBots.push('bot2')]])
    assert.equal(
        lifecycle.ensureEventHandlersAttached(bot2, [
            ['message', (msg: string) => received.push({ bot: 'bot2', msg })],
        ]),
        true,
    )

    // Stale events on bot1 must be ignored; live events on bot2 must be delivered
    bot1.emit('system.online')
    bot1.emit('message', 'stale-msg')
    bot2.emit('system.online')
    bot2.emit('message', 'live-msg')

    assert.deepEqual(onlineBots, ['bot2'])
    assert.deepEqual(received, [{ bot: 'bot2', msg: 'live-msg' }])
})

test('shouldRecreateOicqBot detects loginError, uin changes, and client config changes', () => {
    const base = makeForm()
    const bot = new MockOicqBot(Number(base.username))
    const key = getOicqClientConfigKey(base)

    assert.equal(shouldRecreateOicqBot(null, null, base, false), true)
    assert.equal(shouldRecreateOicqBot(bot, key, base, false), false)
    assert.equal(shouldRecreateOicqBot(bot, key, base, true), true)
    assert.equal(shouldRecreateOicqBot(bot, key, makeForm({ username: 123456 }), false), true)
    assert.equal(shouldRecreateOicqBot(bot, key, makeForm({ protocol: 2 }), false), true)
    assert.equal(shouldRecreateOicqBot(bot, key, makeForm({ useNT: false }), false), true)
    assert.equal(shouldRecreateOicqBot(bot, key, makeForm({ forceWt: true }), false), true)
    assert.equal(shouldRecreateOicqBot(bot, key, makeForm({ forceAlgoT544: true }), false), true)
    assert.equal(shouldRecreateOicqBot(bot, key, makeForm({ signAPIAddress: 'http://127.0.0.1:8080' }), false), true)
    assert.equal(shouldRecreateOicqBot(bot, key, makeForm({ signAPIKey: 'abc' }), false), true)

    // apkInfo only affects protocol === -1
    assert.equal(shouldRecreateOicqBot(bot, key, makeForm({ apkInfo: '{"ver":"1"}' }), false), false)

    const customProtoForm = makeForm({ protocol: -1, apkInfo: '{"ver":"1"}' })
    const customProtoKey = getOicqClientConfigKey(customProtoForm)
    assert.equal(
        shouldRecreateOicqBot(bot, customProtoKey, makeForm({ protocol: -1, apkInfo: '{"ver":"2"}' }), false),
        true,
    )
})

test('mergeLoginFormPreservingExisting keeps omitted optional fields for the same account', () => {
    const existing: Partial<LoginForm> = {
        username: 762300446,
        password: 'old',
        protocol: 66,
        signAPIAddress: 'https://qsignexp.dml.moe/9.3.50',
        signAPIKey: 'icalingua',
        forceAlgoT544: true,
        forceWt: true,
        apkInfo: '{"ver":"custom"}',
        rdsHost: 'redis://localhost',
    }
    const incomingFromThinClient: LoginForm = {
        username: 762300446,
        password: 'new',
        protocol: 66,
        autologin: true,
        onlineStatus: 11,
        storageType: 'sqlite',
        mdbConnStr: 'mongodb://localhost',
        useNT: true,
    }

    const merged = mergeLoginFormPreservingExisting(incomingFromThinClient, existing)
    assert.equal(merged.signAPIAddress, 'https://qsignexp.dml.moe/9.3.50')
    assert.equal(merged.signAPIKey, 'icalingua')
    assert.equal(merged.forceAlgoT544, true)
    assert.equal(merged.forceWt, true)
    assert.equal(merged.apkInfo, '{"ver":"custom"}')
    assert.equal(merged.rdsHost, 'redis://localhost')
    assert.equal(merged.password, 'new')

    // Explicit empty string overrides preserved value instead of resurrecting it
    const explicitClear = mergeLoginFormPreservingExisting(
        { ...incomingFromThinClient, signAPIAddress: '', signAPIKey: '' },
        existing,
    )
    assert.equal(explicitClear.signAPIAddress, '')
    assert.equal(explicitClear.signAPIKey, '')

    // Different protocol does not inherit previous protocol's sign/APK settings when omitted
    const switchedProtocol = mergeLoginFormPreservingExisting({ ...incomingFromThinClient, protocol: 64 }, existing)
    assert.equal(switchedProtocol.signAPIAddress, undefined)
    assert.equal(switchedProtocol.signAPIKey, undefined)
    assert.equal(switchedProtocol.forceAlgoT544, undefined)
    assert.equal(switchedProtocol.apkInfo, undefined)
    assert.equal(switchedProtocol.rdsHost, 'redis://localhost')

    // Different account does not inherit previous account's advanced fields
    const otherAccount = mergeLoginFormPreservingExisting({ ...incomingFromThinClient, username: 123456 }, existing)
    assert.equal(otherAccount.signAPIAddress, undefined)
})

test('detachBot disables auto-reconnect and neutralizes login/_connect on detached bot', () => {
    const lifecycle = new OicqBotLifecycle<
        MockOicqBot & { config: { reconn_interval: number; kickoff: boolean }; login: () => void; _connect: () => void }
    >()
    let loginCalls = 0
    let connectCalls = 0
    const bot = Object.assign(new MockOicqBot(762300446), {
        config: { reconn_interval: 5, kickoff: true },
        login: () => {
            loginCalls += 1
        },
        _connect: () => {
            connectCalls += 1
        },
    })
    lifecycle.setCurrentBot(bot, getOicqClientConfigKey(makeForm()))
    lifecycle.detachBot(bot)

    assert.equal(bot.config.reconn_interval, 0)
    assert.equal(bot.config.kickoff, false)
    bot.login()
    bot._connect()
    assert.equal(loginCalls, 0)
    assert.equal(connectCalls, 0)
})

test('shouldRecreateOicqBot handles QR refresh, polling reuse, expiry, grace window, and mode switching', () => {
    const qrForm = makeForm({ password: '' })
    const pwdForm = makeForm({ password: 'secret' })
    const bot = new MockOicqBot(Number(qrForm.username))
    const key = getOicqClientConfigKey(qrForm)
    const now = 1_000_000
    const validQr: PendingOicqLoginState = {
        type: 'qrcode',
        url: 'data:image/png;base64,abc',
        uin: bot.uin,
        createdAt: now - 5_000,
    }
    const expiredQr: PendingOicqLoginState = {
        ...validQr,
        createdAt: now - QR_CODE_TTL_MS - 1,
    }
    const sliderState: PendingOicqLoginState = {
        type: 'slider',
        url: 'https://example.com/slider',
        uin: bot.uin,
        createdAt: now - 1_000,
    }
    const deviceState: PendingOicqLoginState = {
        type: 'device',
        data: { phone: '138****0000' },
        uin: bot.uin,
        createdAt: now - 1_000,
    }
    const authState: PendingOicqLoginState = {
        type: 'auth',
        data: { url: 'https://example.com/verify' },
        uin: bot.uin,
        createdAt: now - 1_000,
    }

    assert.equal(getOicqLoginMode(qrForm), 'qrcode')
    assert.equal(getOicqLoginMode(pwdForm), 'password')
    assert.equal(isPendingQrCodeValid(validQr, bot.uin, now), true)
    assert.equal(isPendingQrCodeValid(expiredQr, bot.uin, now), false)
    assert.equal(isPendingQrCodeValid(validQr, bot.uin + 1, now), false)

    // forceRefreshQr always recreates even when a valid QR exists
    assert.equal(
        shouldRecreateOicqBot(bot, key, qrForm, false, {
            forceRefreshQr: true,
            lastLoginMode: 'qrcode',
            pendingLoginState: validQr,
            nowMs: now,
        }),
        true,
    )

    // QR polling reuses bot while pending QR is valid
    assert.equal(
        shouldRecreateOicqBot(bot, key, qrForm, false, {
            forceRefreshQr: false,
            lastLoginMode: 'qrcode',
            pendingLoginState: validQr,
            nowMs: now,
        }),
        false,
    )

    // Expired QR recreates bot even without forceRefreshQr
    assert.equal(
        shouldRecreateOicqBot(bot, key, qrForm, false, {
            forceRefreshQr: false,
            lastLoginMode: 'qrcode',
            pendingLoginState: expiredQr,
            nowMs: now,
        }),
        true,
    )

    // Missing QR within grace window reuses bot; past grace window recreates
    assert.equal(
        shouldRecreateOicqBot(bot, key, qrForm, false, {
            forceRefreshQr: false,
            lastLoginMode: 'qrcode',
            pendingLoginState: null,
            qrFetchStartedAt: now - 2_000,
            nowMs: now,
        }),
        false,
    )
    assert.equal(
        shouldRecreateOicqBot(bot, key, qrForm, false, {
            forceRefreshQr: false,
            lastLoginMode: 'qrcode',
            pendingLoginState: null,
            qrFetchStartedAt: now - QR_FETCH_GRACE_MS - 1,
            nowMs: now,
        }),
        true,
    )

    // Mode switching between password and qrcode always recreates
    assert.equal(
        shouldRecreateOicqBot(bot, key, qrForm, false, {
            lastLoginMode: 'password',
            pendingLoginState: null,
            nowMs: now,
        }),
        true,
    )
    assert.equal(
        shouldRecreateOicqBot(bot, key, pwdForm, false, {
            lastLoginMode: 'qrcode',
            pendingLoginState: validQr,
            nowMs: now,
        }),
        true,
    )

    // Pending slider/device/auth challenge recreates when switching to QR login
    for (const challenge of [sliderState, deviceState, authState]) {
        assert.equal(
            shouldRecreateOicqBot(bot, key, qrForm, false, {
                lastLoginMode: 'qrcode',
                pendingLoginState: challenge,
                nowMs: now,
            }),
            true,
        )
    }
})
