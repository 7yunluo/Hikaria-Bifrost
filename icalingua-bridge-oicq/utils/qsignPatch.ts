import http from 'http'
import https from 'https'

export const QSIGN_REQUEST_TIMEOUT_MS = 10_000
export const QSIGN_MAX_RETRY = 2
export const QSIGN_RETRY_DELAYS_MS = [500, 1_000] as const
export const QSIGN_HIGH_PRIORITY_DEADLINE_MS = 25_000
export const QSIGN_LOGIN_DEADLINE_MS = 35_000
export const QSIGN_NORMAL_PRIORITY_DEADLINE_MS = 18_000

const HIGH_PRIORITY_EXACT_CMDS = new Set([
    'MessageSvc.PbSendMsg',
    'trpc.qq_new_tech.status_svc.StatusService.SsoHeartBeat',
    'trpc.group_pro.msgproxy.sendmsg',
    'LongConn.OffPicUp',
    'ImgStore.GroupPicUp',
    'PttStore.GroupPttUp',
    'PttCenterSvr.pb_pttcenter_cmd_req_apply_upload',
])

const HIGH_PRIORITY_PREFIXES = [
    'wtlogin.',
    'StatSvc.',
    'trpc.o3.',
    'OidbSvcTrpcTcp.0x11c5_',
    'OidbSvcTrpcTcp.0x11c4_',
    'OidbSvcTrpcTcp.0x11ea_',
    'OidbSvcTrpcTcp.0x11e9_',
    'OidbSvcTrpcTcp.0x126d_',
    'OidbSvcTrpcTcp.0x126e_',
]

export const isHighPriorityQSignCmd = (cmd: string): boolean => {
    if (!cmd) return false
    if (HIGH_PRIORITY_EXACT_CMDS.has(cmd)) return true
    return HIGH_PRIORITY_PREFIXES.some((prefix) => cmd.startsWith(prefix))
}

export const resolveQSignDeadlineMs = (cmd: string): number => {
    if (cmd.startsWith('wtlogin.')) return QSIGN_LOGIN_DEADLINE_MS
    if (isHighPriorityQSignCmd(cmd)) return QSIGN_HIGH_PRIORITY_DEADLINE_MS
    return QSIGN_NORMAL_PRIORITY_DEADLINE_MS
}

interface LockWaiter {
    cancelled: boolean
    resolve: (release: () => void) => void
    reject: (err: Error) => void
    timer?: ReturnType<typeof setTimeout>
}

export interface PriorityAcquireOptions {
    highPriority: boolean
    timeoutMs: number
    label?: string
}

/**
 * Two-tier FIFO async mutex with per-waiter deadline cancellation.
 * High-priority interactive commands (e.g. `MessageSvc.PbSendMsg`, heartbeats,
 * login) are dequeued ahead of background metadata/member-list requests, and
 * waiters whose deadline expires are evicted cleanly rather than lingering in
 * the queue and firing stale sends minutes later.
 */
export class PriorityAsyncLock {
    private locked = false
    private readonly highQueue: LockWaiter[] = []
    private readonly normalQueue: LockWaiter[] = []

    acquire(options: PriorityAcquireOptions): Promise<() => void> {
        if (!this.locked) {
            this.locked = true
            return Promise.resolve(this.createReleaser())
        }
        const waitBudget = Math.max(0, Math.floor(options.timeoutMs))
        const label = options.label ? ` (${options.label})` : ''
        if (waitBudget <= 0) {
            return Promise.reject(new Error(`[qsign][HeadSign] 签名队列等待超时${label}`))
        }
        return new Promise<() => void>((resolve, reject) => {
            const waiter: LockWaiter = {
                cancelled: false,
                resolve,
                reject,
            }
            const queue = options.highPriority ? this.highQueue : this.normalQueue
            waiter.timer = setTimeout(() => {
                if (waiter.cancelled) return
                waiter.cancelled = true
                const idx = queue.indexOf(waiter)
                if (idx >= 0) queue.splice(idx, 1)
                reject(new Error(`[qsign][HeadSign] 签名队列等待超时${label}`))
            }, waitBudget)
            queue.push(waiter)
        })
    }

    get pendingCount(): number {
        return this.highQueue.length + this.normalQueue.length
    }

    private createReleaser(): () => void {
        let released = false
        return () => {
            if (released) return
            released = true
            this.releaseNext()
        }
    }

    private releaseNext(): void {
        const next = this.dequeueNext(this.highQueue) ?? this.dequeueNext(this.normalQueue)
        if (next) {
            if (next.timer) clearTimeout(next.timer)
            next.resolve(this.createReleaser())
        } else {
            this.locked = false
        }
    }

    private dequeueNext(queue: LockWaiter[]): LockWaiter | undefined {
        while (queue.length > 0) {
            const waiter = queue.shift()
            if (waiter && !waiter.cancelled) {
                return waiter
            }
        }
        return undefined
    }
}

export interface QSignResponseLike {
    code: number
    msg?: string
    data?: any
}

export interface QSignAttemptContext {
    attempt: number
    timeoutMs: number
    freshConnection: boolean
}

export interface BoundedRetryOptions {
    apiName: string
    cmd?: string
    deadlineMs: number
    requestTimeoutMs?: number
    maxRetry?: number
    retryDelaysMs?: ReadonlyArray<number>
    handleNotRegistered?: boolean
    onNotRegistered?: (remainingMs: number) => Promise<unknown>
    nowMs?: () => number
    sleepFn?: (ms: number) => Promise<void>
    logger?: { warn: (...args: any[]) => void }
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const executeQSignWithBoundedRetry = async (
    apiFn: (ctx: QSignAttemptContext) => Promise<QSignResponseLike>,
    options: BoundedRetryOptions,
): Promise<QSignResponseLike> => {
    const nowMs = options.nowMs ?? (() => Date.now())
    const sleepFn = options.sleepFn ?? defaultSleep
    const requestTimeoutMs = Math.max(500, options.requestTimeoutMs ?? QSIGN_REQUEST_TIMEOUT_MS)
    const maxRetry = Math.max(0, options.maxRetry ?? QSIGN_MAX_RETRY)
    const retryDelaysMs = options.retryDelaysMs ?? QSIGN_RETRY_DELAYS_MS
    const logger = options.logger ?? console
    const startedAt = nowMs()
    const cmdSuffix = options.cmd ? ` cmd=${options.cmd}` : ''

    let attempt = 0
    let lastMsg = 'unknown error'
    let lastCode = -1

    while (true) {
        const remainingBeforeAttempt = options.deadlineMs - nowMs()
        if (remainingBeforeAttempt <= 150) {
            throw new Error(
                `[qsign][${options.apiName}] 签名请求超时 (elapsed=${Math.max(0, nowMs() - startedAt)}ms${cmdSuffix}): ${lastMsg}`,
            )
        }
        const effectiveTimeoutMs = Math.max(200, Math.min(requestTimeoutMs, remainingBeforeAttempt))
        const data = await apiFn({
            attempt,
            timeoutMs: effectiveTimeoutMs,
            freshConnection: attempt > 0,
        })

        if (data && data.code === 0) {
            return data
        }

        lastCode = typeof data?.code === 'number' ? data.code : -1
        lastMsg = String(data?.msg || 'unknown error')

        const isNotRegistered =
            options.handleNotRegistered && lastCode === 1 && lastMsg.toLowerCase().includes('not registered')

        if (attempt >= maxRetry) {
            const finalMsg = isNotRegistered
                ? `not registered after max retries. Original message: ${lastMsg}`
                : lastMsg
            throw new Error(`[qsign][${options.apiName}] ${finalMsg}(${lastCode})`)
        }

        if (isNotRegistered) {
            const remForReg = options.deadlineMs - nowMs()
            if (remForReg <= 500) {
                throw new Error(
                    `[qsign][${options.apiName}] 签名请求超时 (elapsed=${Math.max(0, nowMs() - startedAt)}ms${cmdSuffix}): ${lastMsg}`,
                )
            }
            if (options.onNotRegistered) {
                await options.onNotRegistered(remForReg)
            }
            const remAfterReg = options.deadlineMs - nowMs()
            if (remAfterReg > 250) {
                await sleepFn(Math.min(100, remAfterReg - 200))
            }
            attempt++
            continue
        }

        const retryDelay = retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? 1_000
        const remainingForRetry = options.deadlineMs - nowMs()
        if (remainingForRetry <= retryDelay + 300) {
            throw new Error(
                `[qsign][${options.apiName}] 签名请求超时 (elapsed=${Math.max(0, nowMs() - startedAt)}ms${cmdSuffix}): ${lastMsg}(${lastCode})`,
            )
        }

        logger.warn(`[qsign][${options.apiName}] ${lastMsg}(${lastCode}), retry in ${retryDelay}ms...`)
        await sleepFn(retryDelay)
        attempt++
    }
}

let qsignPatchInstalled = false
const qsignPriorityLock = new PriorityAsyncLock()

const QSIGN_USER_AGENT =
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/106.0.5249.199 Safari/537.36 OICQ/1.26 ILPP/2'

export const installOicqQSignPatch = (): void => {
    if (qsignPatchInstalled) return
    qsignPatchInstalled = true

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const axios = require('axios')
    // Always load package root first to avoid circular-require crashes in lib/client -> lib/oicq.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Client, pb } = require('oicq-icalingua-plus-plus')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { buildUrl, getCommonParams } = require('oicq-icalingua-plus-plus/lib/qsign-api')

    const originalGetSign = Client?.prototype?.getSign
    if (typeof originalGetSign !== 'function') return

    const keepAliveHttpAgent = new http.Agent({ keepAlive: true })
    const keepAliveHttpsAgent = new https.Agent({ keepAlive: true })
    const freshHttpAgent = new http.Agent({ keepAlive: false })
    const freshHttpsAgent = new https.Agent({ keepAlive: false })

    const postQSign = async (
        url: string,
        body: Record<string, unknown>,
        ctx: QSignAttemptContext,
    ): Promise<QSignResponseLike> => {
        try {
            const { data } = await axios.post(url, body, {
                timeout: ctx.timeoutMs,
                httpAgent: ctx.freshConnection ? freshHttpAgent : keepAliveHttpAgent,
                httpsAgent: ctx.freshConnection ? freshHttpsAgent : keepAliveHttpsAgent,
                headers: {
                    'User-Agent': QSIGN_USER_AGENT,
                    'Content-Type': 'application/x-www-form-urlencoded',
                    ...(ctx.freshConnection ? { Connection: 'close' } : {}),
                },
            })
            return data ?? { code: -1, msg: 'empty response from qsign api' }
        } catch (err: any) {
            return {
                code: -1,
                msg: err?.message ? String(err.message) : 'failed to connect to qsign api',
            }
        }
    }

    const getQSign = async (
        url: string,
        params: Record<string, unknown>,
        timeoutMs: number,
    ): Promise<QSignResponseLike> => {
        try {
            const { data } = await axios.get(url, {
                params,
                timeout: timeoutMs,
                httpAgent: freshHttpAgent,
                httpsAgent: freshHttpsAgent,
                headers: {
                    'User-Agent': QSIGN_USER_AGENT,
                    Connection: 'close',
                },
            })
            return data ?? { code: -1, msg: 'empty response from qsign api' }
        } catch (err: any) {
            return {
                code: -1,
                msg: err?.message ? String(err.message) : 'failed to connect to qsign api',
            }
        }
    }

    Client.prototype.getSign = async function patchedGetSign(cmd: string, body: Buffer, seq_id = this.seq_id) {
        // Preserve local signer (9.2.0 without sign_api_addr) and unconfigured behavior verbatim.
        if (!this?.config?.sign_api_addr || !this?.apk?.qua) {
            return originalGetSign.call(this, cmd, body, seq_id)
        }

        const startTime = process.hrtime.bigint()
        const deadlineBudgetMs = resolveQSignDeadlineMs(cmd)
        const deadlineMs = Date.now() + deadlineBudgetMs
        const highPriority = isHighPriorityQSignCmd(cmd)
        const url = buildUrl(this.config.sign_api_addr, 'sign')
        const params = getCommonParams.call(this, {
            buffer: body.toString('hex'),
            cmd,
            seq: seq_id,
        })

        const release = await qsignPriorityLock.acquire({
            highPriority,
            timeoutMs: deadlineMs - Date.now(),
            label: `cmd=${cmd}`,
        })
        try {
            const data = await executeQSignWithBoundedRetry((ctx) => postQSign(url, params, ctx), {
                apiName: 'HeadSign',
                cmd,
                deadlineMs,
                requestTimeoutMs: QSIGN_REQUEST_TIMEOUT_MS,
                maxRetry: QSIGN_MAX_RETRY,
                retryDelaysMs: QSIGN_RETRY_DELAYS_MS,
                handleNotRegistered: true,
                onNotRegistered: async (remainingMs) => {
                    const regUrl = buildUrl(this.config.sign_api_addr, 'register')
                    const regParams = getCommonParams.call(this)
                    const regTimeout = Math.max(500, Math.min(QSIGN_REQUEST_TIMEOUT_MS, remainingMs - 200))
                    const regRes = await getQSign(regUrl, regParams, regTimeout)
                    if (regRes.code !== 0) {
                        this.logger?.warn?.(`[qsign][register] ${regRes.msg || 'unknown error'}(${regRes.code})`)
                    }
                },
                logger: this.logger ?? console,
            })

            if (!data?.data?.sign) {
                throw new Error(`[qsign][HeadSign] server return invalid response: ${JSON.stringify(data)}`)
            }

            if (Array.isArray(data.data.requestCallback) && data.data.requestCallback.length > 0) {
                const callbacks = data.data.requestCallback.slice()
                if (typeof this.handleSsoCallback === 'function') {
                    if (typeof this.isOnline === 'function' && this.isOnline()) {
                        setTimeout(() => {
                            void this.handleSsoCallback(callbacks)
                        }, 100)
                    } else if (typeof this.once === 'function') {
                        this.once('internal.registered', () => {
                            void this.handleSsoCallback(callbacks)
                        })
                    }
                }
            }

            this.logger?.mark?.(
                `[qsign][HeadSign] server sign:${data.data.sign} cmd:${cmd} cost:${Number(process.hrtime.bigint() - startTime) / 1e6}ms`,
            )
            return Buffer.from(
                pb.encode({
                    1: Buffer.from(data.data.sign, 'hex'),
                    2: Buffer.from(data.data.token || '', 'hex'),
                    3: Buffer.from(data.data.extra || '', 'hex'),
                }),
            )
        } finally {
            release()
        }
    }
}
