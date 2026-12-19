import type LoginForm from '@icalingua/types/LoginForm'

export type OicqEventEntry = readonly [event: string, listener: (...args: any[]) => void]

export type OicqLoginMode = 'password' | 'qrcode'

export type PendingOicqLoginState =
    | { type: 'qrcode'; url: string; uin: number; createdAt: number }
    | { type: 'slider'; url: string; uin: number; createdAt: number }
    | { type: 'device'; data: unknown; uin: number; createdAt: number }
    | { type: 'auth'; data: unknown; uin: number; createdAt: number }

export const QR_CODE_TTL_MS = 110_000
export const QR_FETCH_GRACE_MS = 15_000

export interface ShouldRecreateOicqBotOptions {
    forceRefreshQr?: boolean
    lastLoginMode?: OicqLoginMode | null
    pendingLoginState?: PendingOicqLoginState | null
    qrFetchStartedAt?: number
    nowMs?: number
}

export function getOicqLoginMode(form: Pick<LoginForm, 'password'>): OicqLoginMode {
    return form.password ? 'password' : 'qrcode'
}

export function isPendingQrCodeValid(
    state: PendingOicqLoginState | null | undefined,
    uin: number,
    nowMs = Date.now(),
): boolean {
    return Boolean(
        state && state.type === 'qrcode' && state.uin === uin && state.url && nowMs - state.createdAt < QR_CODE_TTL_MS,
    )
}

export interface OicqBotLike {
    readonly uin: number
    config?: { reconn_interval?: number; kickoff?: boolean }
    on(event: string, listener: (...args: any[]) => void): any
    off(event: string, listener: (...args: any[]) => void): any
    removeAllListeners?: (event?: string) => any
    login?: (...args: any[]) => any
    _connect?: (...args: any[]) => any
    terminate?: () => void
}

/**
 * Computes a stable configuration key for the subset of `LoginForm` fields
 * passed to oicq `createClient` so config changes recreate the client instance.
 */
export function getOicqClientConfigKey(form: LoginForm): string {
    return JSON.stringify({
        username: Number(form.username),
        protocol: Number(form.protocol),
        signAPIAddress: form.signAPIAddress || '',
        signAPIKey: form.signAPIKey || '',
        forceAlgoT544: Boolean(form.forceAlgoT544),
        useNT: Boolean(form.useNT),
        forceWt: Boolean(form.forceWt),
        apkInfo: Number(form.protocol) === -1 ? form.apkInfo || '' : '',
    })
}

/**
 * Returns whether `createBot` needs to instantiate a new oicq `Client` instead
 * of reusing the active instance.
 */
export function shouldRecreateOicqBot(
    currentBot: Pick<OicqBotLike, 'uin'> | null | undefined,
    currentConfigKey: string | null,
    form: LoginForm,
    loginError: boolean,
    options?: ShouldRecreateOicqBotOptions,
): boolean {
    if (!currentBot || Number(form.username) !== currentBot.uin || loginError) {
        return true
    }
    if (currentConfigKey !== getOicqClientConfigKey(form)) {
        return true
    }
    if (!options) {
        return false
    }
    if (options.forceRefreshQr === true) {
        return true
    }
    const nextMode = getOicqLoginMode(form)
    if (options.lastLoginMode && options.lastLoginMode !== nextMode) {
        return true
    }
    if (nextMode === 'qrcode') {
        const nowMs = options.nowMs ?? Date.now()
        if (isPendingQrCodeValid(options.pendingLoginState, currentBot.uin, nowMs)) {
            return false
        }
        if (options.pendingLoginState && options.pendingLoginState.type !== 'qrcode') {
            return true
        }
        const inGraceWindow =
            typeof options.qrFetchStartedAt === 'number' &&
            options.qrFetchStartedAt > 0 &&
            nowMs - options.qrFetchStartedAt < QR_FETCH_GRACE_MS
        return !inGraceWindow
    }
    return false
}

const GENERAL_OPTIONAL_LOGIN_FIELDS = [
    'autologin',
    'onlineStatus',
    'rdsHost',
    'sqlHost',
    'sqlUsername',
    'sqlPassword',
    'sqlDatabase',
    'useNT',
    'forceWt',
] as const

const PROTOCOL_SCOPED_LOGIN_FIELDS = ['signAPIAddress', 'signAPIKey', 'forceAlgoT544', 'apkInfo'] as const

/**
 * Preserves optional or advanced `LoginForm` fields from `existing` when an
 * incoming login payload omits them (`undefined`) for the same account (or
 * before an account username is recorded). Protocol-scoped fields (such as
 * `signAPIAddress`) are only inherited when the target protocol matches
 * `existing.protocol` so switching protocols never pairs a stale sign server
 * with a different QQ version. Explicitly provided values—including empty
 * strings or `false`—override `existing`.
 */
export function mergeLoginFormPreservingExisting(incoming: LoginForm, existing?: Partial<LoginForm> | null): LoginForm {
    if (!existing) return { ...incoming }
    const existingUsername = Number(existing.username)
    const incomingUsername = Number(incoming.username)
    const sameOrUnboundAccount =
        !existing.username || (Number.isFinite(incomingUsername) && incomingUsername === existingUsername)
    if (!sameOrUnboundAccount) {
        return { ...incoming }
    }

    const merged: LoginForm = { ...incoming }
    for (const field of GENERAL_OPTIONAL_LOGIN_FIELDS) {
        if (merged[field] === undefined && existing[field] !== undefined) {
            ;(merged as Record<string, unknown>)[field] = existing[field]
        }
    }

    const sameProtocol = existing.protocol === undefined || Number(incoming.protocol) === Number(existing.protocol)
    if (sameProtocol) {
        for (const field of PROTOCOL_SCOPED_LOGIN_FIELDS) {
            if (merged[field] === undefined && existing[field] !== undefined) {
                ;(merged as Record<string, unknown>)[field] = existing[field]
            }
        }
    }
    return merged
}

/**
 * Tracks the active oicq `Client` instance and adapter-owned event listeners
 * across re-logins and reconnects without disturbing oicq's internal listeners.
 */
export class OicqBotLifecycle<T extends OicqBotLike> {
    private currentBot: T | null = null
    private currentConfigKey: string | null = null
    private attachedLoginBot: T | null = null
    private attachedLoginEntries: OicqEventEntry[] = []
    private attachedEventBot: T | null = null
    private attachedEventEntries: OicqEventEntry[] = []

    isCurrentBot(bot: T | null | undefined): boolean {
        return Boolean(bot && this.currentBot === bot)
    }

    getCurrentConfigKey(): string | null {
        return this.currentConfigKey
    }

    setCurrentBot(bot: T, configKey: string): void {
        this.currentBot = bot
        this.currentConfigKey = configKey
    }

    attachLoginHandlers(bot: T, entries: ReadonlyArray<OicqEventEntry>): void {
        this.detachEntries(this.attachedLoginBot, this.attachedLoginEntries)
        this.attachedLoginBot = null
        this.attachedLoginEntries = []

        const wrappedEntries = this.wrapAndAttach(bot, entries)
        this.attachedLoginBot = bot
        this.attachedLoginEntries = wrappedEntries
    }

    ensureEventHandlersAttached(bot: T, entries: ReadonlyArray<OicqEventEntry>): boolean {
        if (!this.isCurrentBot(bot)) return false
        if (this.attachedEventBot === bot) return false

        if (this.attachedEventBot && this.attachedEventBot !== bot) {
            this.detachEntries(this.attachedEventBot, this.attachedEventEntries)
            this.attachedEventBot = null
            this.attachedEventEntries = []
        }

        const wrappedEntries = this.wrapAndAttach(bot, entries)
        this.attachedEventBot = bot
        this.attachedEventEntries = wrappedEntries
        return true
    }

    detachBot(bot?: T | null, options: { terminate?: boolean } = {}): void {
        const target = bot ?? this.currentBot
        if (!target) return

        if (this.attachedLoginBot === target) {
            this.detachEntries(target, this.attachedLoginEntries)
            this.attachedLoginBot = null
            this.attachedLoginEntries = []
        }
        if (this.attachedEventBot === target) {
            this.detachEntries(target, this.attachedEventEntries)
            this.attachedEventBot = null
            this.attachedEventEntries = []
        }
        if (this.currentBot === target) {
            this.currentBot = null
            this.currentConfigKey = null
        }

        if (options.terminate !== false) {
            if (target.config) {
                target.config.reconn_interval = 0
                target.config.kickoff = false
            }
            target.removeAllListeners?.('internal.network')
            target.removeAllListeners?.('internal.kickoff')
            if (typeof target.login === 'function') {
                target.login = () => {}
            }
            if (typeof target._connect === 'function') {
                target._connect = () => {}
            }
            try {
                target.terminate?.()
            } catch {
                // ignore terminate errors on stale sockets
            }
        }
    }

    private wrapAndAttach(bot: T, entries: ReadonlyArray<OicqEventEntry>): OicqEventEntry[] {
        return entries.map(([event, listener]) => {
            const wrapped = (...args: any[]) => {
                if (!this.isCurrentBot(bot)) return
                return listener(...args)
            }
            bot.on(event, wrapped)
            return [event, wrapped] as const
        })
    }

    private detachEntries(bot: T | null, entries: ReadonlyArray<OicqEventEntry>): void {
        if (!bot || entries.length === 0) return
        for (const [event, listener] of entries) {
            bot.off(event, listener)
        }
    }
}
