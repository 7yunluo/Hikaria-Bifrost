import type { SendMessageAck, SendMessageStatusResult } from '@icalingua/types/SendMessageParams'

export const DEFAULT_IN_FLIGHT_TTL_MS = 5 * 60_000
export const DEFAULT_SENT_TTL_MS = 10 * 60_000
export const DEFAULT_FAILED_TTL_MS = 5 * 60_000
export const DEFAULT_MAX_ENTRIES = 2048
export const MAX_CLIENT_MSG_ID_LENGTH = 128

export interface SendMessageDedupOptions {
    nowMs?: () => number
    inFlightTtlMs?: number
    sentTtlMs?: number
    failedTtlMs?: number
    maxEntries?: number
}

interface DedupEntry {
    status: 'in_flight' | 'sent' | 'failed'
    clientMsgId: string
    roomId?: number
    token: number
    startedAt: number
    completedAt?: number
    messageId?: string
    error?: string
    expiresAt: number
}

export type SendMessageClaimResult =
    | {
          tracked: false
          action: 'proceed'
          clientMsgId: undefined
          token: 0
          startedAt: number
      }
    | {
          tracked: true
          action: 'proceed'
          clientMsgId: string
          token: number
          startedAt: number
      }
    | {
          tracked: true
          action: 'in_flight'
          clientMsgId: string
          startedAt: number
      }
    | {
          tracked: true
          action: 'already_sent'
          clientMsgId: string
          messageId?: string
          startedAt: number
      }

export const normalizeClientMsgId = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim()
    if (!trimmed || trimmed.length > MAX_CLIENT_MSG_ID_LENGTH) return undefined
    return trimmed
}

export const extractMessageIdFromResult = (result: unknown): string | undefined => {
    if (!result || typeof result !== 'object') return undefined
    const obj = result as Record<string, unknown>
    const direct = obj.message_id ?? obj.messageId
    if (typeof direct === 'string' && direct.trim()) return direct.trim()
    if (typeof direct === 'number' && Number.isFinite(direct)) return String(direct)
    const nested = obj.data
    if (nested && typeof nested === 'object') {
        const nestedId =
            (nested as Record<string, unknown>).message_id ??
            (nested as Record<string, unknown>).messageId ??
            (nested as Record<string, unknown>).message_seq
        if (typeof nestedId === 'string' && nestedId.trim()) return nestedId.trim()
        if (typeof nestedId === 'number' && Number.isFinite(nestedId)) return String(nestedId)
    }
    return undefined
}

export class SendMessageDedupTracker {
    private readonly nowMs: () => number
    private readonly inFlightTtlMs: number
    private readonly sentTtlMs: number
    private readonly failedTtlMs: number
    private readonly maxEntries: number
    private readonly entries = new Map<string, DedupEntry>()
    private nextToken = 1

    constructor(options: SendMessageDedupOptions = {}) {
        this.nowMs = options.nowMs ?? (() => Date.now())
        this.inFlightTtlMs = Math.max(1_000, options.inFlightTtlMs ?? DEFAULT_IN_FLIGHT_TTL_MS)
        this.sentTtlMs = Math.max(1_000, options.sentTtlMs ?? DEFAULT_SENT_TTL_MS)
        this.failedTtlMs = Math.max(1_000, options.failedTtlMs ?? DEFAULT_FAILED_TTL_MS)
        this.maxEntries = Math.max(16, options.maxEntries ?? DEFAULT_MAX_ENTRIES)
    }

    claim(rawClientMsgId: unknown, roomId?: number): SendMessageClaimResult {
        const now = this.nowMs()
        const clientMsgId = normalizeClientMsgId(rawClientMsgId)
        if (!clientMsgId) {
            return {
                tracked: false,
                action: 'proceed',
                clientMsgId: undefined,
                token: 0,
                startedAt: now,
            }
        }

        this.prune(now)
        const existing = this.entries.get(clientMsgId)
        if (existing && existing.expiresAt > now) {
            if (existing.status === 'in_flight') {
                return {
                    tracked: true,
                    action: 'in_flight',
                    clientMsgId,
                    startedAt: existing.startedAt,
                }
            }
            if (existing.status === 'sent') {
                return {
                    tracked: true,
                    action: 'already_sent',
                    clientMsgId,
                    messageId: existing.messageId,
                    startedAt: existing.startedAt,
                }
            }
        }

        const token = this.nextToken++
        const entry: DedupEntry = {
            status: 'in_flight',
            clientMsgId,
            roomId: typeof roomId === 'number' && Number.isFinite(roomId) ? roomId : undefined,
            token,
            startedAt: now,
            expiresAt: now + this.inFlightTtlMs,
        }
        // Delete before set so Map preserves insertion order for oldest-first eviction.
        this.entries.delete(clientMsgId)
        this.entries.set(clientMsgId, entry)
        this.evictIfNeeded()

        return {
            tracked: true,
            action: 'proceed',
            clientMsgId,
            token,
            startedAt: now,
        }
    }

    markSent(clientMsgId: string | undefined, token: number, messageId?: string): boolean {
        if (!clientMsgId || token <= 0) return false
        const entry = this.entries.get(clientMsgId)
        if (!entry || entry.token !== token || entry.status !== 'in_flight') return false
        const now = this.nowMs()
        entry.status = 'sent'
        entry.completedAt = now
        entry.error = undefined
        if (messageId) {
            entry.messageId = messageId
        }
        entry.expiresAt = now + this.sentTtlMs
        return true
    }

    markFailed(clientMsgId: string | undefined, token: number, error?: string): boolean {
        if (!clientMsgId || token <= 0) return false
        const entry = this.entries.get(clientMsgId)
        if (!entry || entry.token !== token || entry.status !== 'in_flight') return false
        const now = this.nowMs()
        entry.status = 'failed'
        entry.completedAt = now
        entry.error = error?.trim() || undefined
        entry.expiresAt = now + this.failedTtlMs
        return true
    }

    getStatus(rawClientMsgId: unknown): SendMessageStatusResult {
        const clientMsgId = normalizeClientMsgId(rawClientMsgId)
        if (!clientMsgId) {
            return { status: 'unknown' }
        }
        const now = this.nowMs()
        const entry = this.entries.get(clientMsgId)
        if (!entry || entry.expiresAt <= now) {
            if (entry) this.entries.delete(clientMsgId)
            return { status: 'unknown', clientMsgId }
        }
        return {
            status: entry.status,
            clientMsgId: entry.clientMsgId,
            ...(entry.roomId !== undefined ? { roomId: entry.roomId } : {}),
            ...(entry.messageId ? { messageId: entry.messageId } : {}),
            startedAt: entry.startedAt,
            ...(entry.completedAt !== undefined ? { completedAt: entry.completedAt } : {}),
            ...(entry.error ? { error: entry.error } : {}),
        }
    }

    clear(): void {
        this.entries.clear()
    }

    get size(): number {
        return this.entries.size
    }

    private prune(now: number): void {
        for (const [key, entry] of this.entries) {
            if (entry.expiresAt <= now) {
                this.entries.delete(key)
            }
        }
    }

    private evictIfNeeded(): void {
        if (this.entries.size <= this.maxEntries) return
        // Prefer evicting completed/failed entries before in-flight entries.
        for (const [key, entry] of this.entries) {
            if (this.entries.size <= this.maxEntries) return
            if (entry.status !== 'in_flight') {
                this.entries.delete(key)
            }
        }
        while (this.entries.size > this.maxEntries) {
            const oldestKey = this.entries.keys().next().value
            if (oldestKey === undefined) break
            this.entries.delete(oldestKey)
        }
    }
}

export const buildClaimAck = (claim: SendMessageClaimResult): SendMessageAck => {
    if (claim.action === 'in_flight') {
        return {
            ok: true,
            status: 'in_flight',
            clientMsgId: claim.clientMsgId,
            startedAt: claim.startedAt,
        }
    }
    if (claim.action === 'already_sent') {
        return {
            ok: true,
            status: 'already_sent',
            clientMsgId: claim.clientMsgId,
            ...(claim.messageId ? { messageId: claim.messageId } : {}),
            startedAt: claim.startedAt,
        }
    }
    return {
        ok: true,
        status: 'accepted',
        ...(claim.clientMsgId ? { clientMsgId: claim.clientMsgId } : {}),
        startedAt: claim.startedAt,
    }
}

export const sendMessageDedup = new SendMessageDedupTracker()
