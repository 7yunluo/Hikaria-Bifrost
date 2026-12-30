import WebSocket from 'ws'
import type Message from '@icalingua/types/Message'
import type {
    VoiceAckResult,
    VoiceActiveCallInfo,
    VoiceCallKind,
    VoiceCallState,
    VoiceGroupCallStatus,
    VoiceGroupParticipant,
    VoiceIceServerConfig,
    VoiceIncomingPayload,
    VoiceParticipantsPayload,
    VoiceSidecarConfig,
    VoiceSignalPayload,
    VoiceStateChangedPayload,
    VoiceStatusPayload,
} from '@icalingua/types/VoiceCall'

export interface VoiceEmitter {
    emitToAll: (event: string, payload: unknown) => void
    emitToSocket: (socketId: string, event: string, payload: unknown) => void
    onSystemMessage?: (roomId: number, message: Message) => void
}

type WsFactory = (url: string, options: WebSocket.ClientOptions) => WebSocket

const DEFAULT_OWNER_DISCONNECT_HANGUP_MS = 15_000
const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 15_000
const GROUP_ENDED_NOTICE_DEDUP_MS = 3_000

function isActiveMediaState(state: VoiceCallState): boolean {
    return state === 'dialing' || state === 'connecting' || state === 'active'
}

export class VoiceSidecarClient {
    private readonly config: VoiceSidecarConfig
    private readonly emitter: VoiceEmitter
    private readonly wsFactory: WsFactory
    private readonly fetchImpl: typeof fetch
    private readonly ownerDisconnectHangupMs: number

    private ws: WebSocket | null = null
    private reconnectTimer: NodeJS.Timeout | null = null
    private reconnectAttempts = 0
    private started = false
    private stopped = false
    private ownerDisconnectTimer: NodeJS.Timeout | null = null

    private connected = false
    private ntqqLoggedIn = false
    private selfUin: number | null = null
    private callState: VoiceCallState = 'idle'
    private activeCall: VoiceActiveCallInfo | null = null
    private muted = false
    private qrBase64: string | null = null

    private activeCallOwnerSocketId: string | null = null
    private activeCallId: string | null = null
    private activeCallType: VoiceCallKind = 'c2c'
    private activeGroupCode = 0
    private activeGroupName: string | undefined
    private activeParticipants: VoiceGroupParticipant[] = []
    private groupCallStatuses = new Map<number, VoiceGroupCallStatus>()
    private lastGroupEndedNoticeAt = new Map<number, number>()
    private lastIncomingPeerUin = 0
    private lastIncomingPeerName: string | undefined

    constructor(
        config: VoiceSidecarConfig | undefined,
        emitter: VoiceEmitter,
        options?: {
            wsFactory?: WsFactory
            fetchImpl?: typeof fetch
        },
    ) {
        this.config = config ?? {
            enabled: false,
            controlUrl: '',
            wsUrl: '',
            secret: '',
        }
        this.emitter = emitter
        this.wsFactory = options?.wsFactory ?? ((url, opts) => new WebSocket(url, opts))
        this.fetchImpl = options?.fetchImpl ?? fetch
        this.ownerDisconnectHangupMs = config?.ownerDisconnectHangupMs ?? DEFAULT_OWNER_DISCONNECT_HANGUP_MS
    }

    get enabled(): boolean {
        return this.config.enabled === true
    }

    get currentOwnerSocketId(): string | null {
        return this.activeCallOwnerSocketId
    }

    start(): void {
        if (!this.enabled || this.started) {
            return
        }
        this.started = true
        this.stopped = false
        this.connectWs()
    }

    stop(): void {
        this.stopped = true
        this.started = false
        this.clearReconnectTimer()
        this.clearOwnerDisconnectTimer()
        if (this.ws) {
            try {
                this.ws.close()
            } catch {}
            this.ws = null
        }
        this.connected = false
    }

    getCachedGroupStatuses(): VoiceGroupCallStatus[] {
        return Array.from(this.groupCallStatuses.values())
            .filter((s) => s.active && s.memberCount > 0)
            .map((s) => ({
                ...s,
                participantsPreview: Array.isArray(s.participantsPreview)
                    ? s.participantsPreview.map((p) => ({ ...p }))
                    : [],
            }))
    }

    getCachedStatus(): VoiceStatusPayload {
        return {
            enabled: this.enabled,
            connected: this.connected,
            ntqqLoggedIn: this.ntqqLoggedIn,
            selfUin: this.selfUin,
            callState: this.callState,
            activeCall: this.activeCall ? { ...this.activeCall } : null,
            muted: this.muted,
            ownerSocketId: this.activeCallOwnerSocketId,
            groupCallStatuses: this.getCachedGroupStatuses(),
        }
    }

    async getStatus(): Promise<VoiceStatusPayload> {
        if (!this.enabled) {
            return this.getCachedStatus()
        }
        const res = await this.httpRequest('GET', '/health', undefined, 4_000)
        if (res.ok) {
            const d = res.data as Record<string, unknown>
            this.connected = true
            this.ntqqLoggedIn = Boolean(d.ntqqLoggedIn)
            this.selfUin = typeof d.selfUin === 'number' ? d.selfUin : null
            this.callState = (typeof d.callState === 'string' ? d.callState : 'idle') as VoiceCallState
            this.activeCall =
                d.activeCall && typeof d.activeCall === 'object' ? (d.activeCall as VoiceActiveCallInfo) : null
            this.muted = Boolean(d.muted)
            if (Array.isArray(d.groupCallStatuses)) {
                this.replaceGroupStatuses(d.groupCallStatuses)
            }
            if (this.activeCall?.callId) {
                this.activeCallId = this.activeCall.callId
                this.activeCallType = this.activeCall.callType === 'group' ? 'group' : 'c2c'
                this.activeGroupCode = Number(this.activeCall.groupCode || 0)
                this.activeGroupName = this.activeCall.groupName || undefined
                this.activeParticipants = Array.isArray(this.activeCall.participants)
                    ? this.activeCall.participants
                    : []
            } else if (this.callState === 'idle') {
                this.clearCallOwnership()
            }
        }
        return this.getCachedStatus()
    }

    async getGroupStatuses(): Promise<VoiceAckResult<VoiceGroupCallStatus[]>> {
        if (!this.enabled) {
            return { ok: false, error: 'voice_disabled' }
        }
        const res = await this.httpRequest('GET', '/call/group/statuses', undefined, 5_000)
        if (!res.ok) {
            return { ok: false, error: String(res.data?.error || 'group_statuses_unavailable') }
        }
        if (Array.isArray(res.data?.statuses)) {
            this.replaceGroupStatuses(res.data.statuses)
        }
        return { ok: true, data: this.getCachedGroupStatuses() }
    }

    async getIceServers(): Promise<VoiceAckResult> {
        if (!this.enabled) {
            return { ok: false, error: 'voice_disabled' }
        }
        if (Array.isArray(this.config.iceServers) && this.config.iceServers.length > 0) {
            return { ok: true, iceServers: this.config.iceServers }
        }
        const res = await this.httpRequest('GET', '/webrtc/ice-servers', undefined, 4_000)
        if (!res.ok) {
            return { ok: false, error: String(res.data?.error || 'ice_servers_unavailable') }
        }
        const list = Array.isArray(res.data?.iceServers) ? (res.data.iceServers as VoiceIceServerConfig[]) : []
        return { ok: true, iceServers: list }
    }

    async getLoginQr(refresh = false): Promise<VoiceAckResult> {
        if (!this.enabled) {
            return { ok: false, error: 'voice_disabled' }
        }
        if (refresh) {
            this.qrBase64 = null
        }
        const path = refresh ? '/auth/qr?refresh=1' : '/auth/qr'
        const res = await this.httpRequest('GET', path, undefined, 9_000)
        if (!res.ok) {
            return {
                ok: false,
                loggedIn: false,
                qrBase64: refresh ? undefined : this.qrBase64 || undefined,
                error: String(res.data?.error || 'qr_unavailable'),
            }
        }
        const loggedIn = Boolean(res.data?.loggedIn)
        const qrBase64 =
            typeof res.data?.qrBase64 === 'string'
                ? res.data.qrBase64
                : refresh
                  ? undefined
                  : this.qrBase64 || undefined
        if (loggedIn) {
            this.ntqqLoggedIn = true
            this.qrBase64 = null
            return { ok: true, loggedIn: true }
        }
        if (qrBase64) {
            this.qrBase64 = qrBase64
            return { ok: true, loggedIn: false, qrBase64 }
        }
        return {
            ok: false,
            loggedIn: false,
            error: String(res.data?.error || 'qr_unavailable'),
        }
    }

    async relogin(): Promise<VoiceAckResult> {
        if (!this.enabled) {
            return { ok: false, error: 'voice_disabled' }
        }
        if (this.callState !== 'idle') {
            return { ok: false, error: 'call_busy' }
        }
        const res = await this.httpRequest('POST', '/auth/relogin', {}, 14_000)
        if (!res.ok || res.data?.ok === false) {
            return {
                ok: false,
                error: String(res.data?.error || 'relogin_failed'),
            }
        }
        const qrBase64 = typeof res.data?.qrBase64 === 'string' ? res.data.qrBase64 : undefined
        const restarting = Boolean(res.data?.restarting)
        this.ntqqLoggedIn = false
        this.selfUin = null
        this.qrBase64 = qrBase64 || null
        this.groupCallStatuses.clear()
        this.emitter.emitToAll('voice:groupStatuses', { statuses: [] })
        this.emitter.emitToAll('voice:status', this.getCachedStatus())
        return {
            ok: true,
            loggedIn: false,
            qrBase64,
            restarting,
        }
    }

    async dial(socketId: string, peerUin: number, mode: 'audio' = 'audio'): Promise<VoiceAckResult> {
        if (!this.enabled) {
            return { ok: false, error: 'voice_disabled' }
        }
        if (!Number.isInteger(peerUin) || peerUin <= 0) {
            return { ok: false, error: 'invalid_peer_uin' }
        }
        if (this.activeCallOwnerSocketId && this.activeCallOwnerSocketId !== socketId && this.callState !== 'idle') {
            return { ok: false, error: 'call_busy' }
        }
        this.clearOwnerDisconnectTimer()
        this.activeCallOwnerSocketId = socketId

        const res = await this.httpRequest('POST', '/call/dial', { peerUin, mode }, 10_000)
        if (!res.ok || res.data?.ok === false) {
            if (this.activeCallOwnerSocketId === socketId && this.callState === 'idle') {
                this.activeCallOwnerSocketId = null
            }
            return { ok: false, error: String(res.data?.error || 'dial_failed') }
        }
        const callId = String(res.data?.callId || '')
        this.activeCallId = callId || null
        this.activeCallType = 'c2c'
        this.activeGroupCode = 0
        this.activeGroupName = undefined
        this.activeParticipants = []
        this.callState = 'dialing'
        this.activeCall = { callId, callType: 'c2c', peerUin, direction: 'outgoing', mode }
        return { ok: true, callId }
    }

    async joinGroup(
        socketId: string,
        groupCode: number,
        groupName?: string,
        mode: 'audio' = 'audio',
    ): Promise<VoiceAckResult> {
        if (!this.enabled) {
            return { ok: false, error: 'voice_disabled' }
        }
        if (!Number.isInteger(groupCode) || groupCode <= 0) {
            return { ok: false, error: 'invalid_group_code' }
        }
        if (this.activeCallOwnerSocketId && this.activeCallOwnerSocketId !== socketId && this.callState !== 'idle') {
            return { ok: false, error: 'call_busy' }
        }
        this.clearOwnerDisconnectTimer()
        this.activeCallOwnerSocketId = socketId

        const res = await this.httpRequest(
            'POST',
            '/call/group/join',
            { groupCode, groupName: groupName || undefined, mode },
            15_000,
        )
        if (!res.ok || res.data?.ok === false) {
            if (this.activeCallOwnerSocketId === socketId && this.callState === 'idle') {
                this.activeCallOwnerSocketId = null
            }
            return { ok: false, error: String(res.data?.error || 'group_join_failed') }
        }
        const callId = String(res.data?.callId || '')
        this.activeCallId = callId || null
        this.activeCallType = 'group'
        this.activeGroupCode = groupCode
        this.activeGroupName = groupName || String(groupCode)
        this.activeParticipants = []
        this.callState = 'connecting'
        this.activeCall = {
            callId,
            callType: 'group',
            peerUin: 0,
            peerName: this.activeGroupName,
            groupCode,
            groupName: this.activeGroupName,
            direction: 'outgoing',
            mode,
            participants: [],
        }
        return { ok: true, callId }
    }

    async leaveGroup(socketId: string, callId?: string): Promise<VoiceAckResult> {
        if (!this.enabled) {
            return { ok: false, error: 'voice_disabled' }
        }
        const targetCallId = callId || this.activeCallId || ''
        if (
            this.activeCallOwnerSocketId &&
            this.activeCallOwnerSocketId !== socketId &&
            targetCallId &&
            targetCallId === this.activeCallId
        ) {
            return { ok: false, error: 'not_call_owner' }
        }
        const res = await this.httpRequest('POST', '/call/group/leave', { callId: targetCallId }, 10_000)
        // Leaving only ends the local user's participation; keep groupCallStatuses untouched so active rooms stay joinable.
        if (!res.ok || res.data?.ok === false) {
            return { ok: false, error: String(res.data?.error || 'group_leave_failed') }
        }
        return { ok: true, callId: targetCallId }
    }

    async accept(socketId: string, callId?: string): Promise<VoiceAckResult> {
        if (!this.enabled) {
            return { ok: false, error: 'voice_disabled' }
        }
        const targetCallId = callId || this.activeCallId || ''
        if (this.activeCallOwnerSocketId && this.activeCallOwnerSocketId !== socketId) {
            return { ok: false, error: 'already_handled' }
        }
        if (targetCallId && this.activeCallId && targetCallId !== this.activeCallId) {
            return { ok: false, error: 'call_id_mismatch' }
        }

        // Optimistically claim ownership before awaiting HTTP to serialize simultaneous accepts across devices.
        this.clearOwnerDisconnectTimer()
        this.activeCallOwnerSocketId = socketId
        const res = await this.httpRequest('POST', '/call/accept', { callId: targetCallId }, 10_000)
        if (!res.ok || res.data?.ok === false) {
            if (this.activeCallOwnerSocketId === socketId) {
                this.activeCallOwnerSocketId = null
            }
            return { ok: false, error: String(res.data?.error || 'accept_failed') }
        }
        const acceptedId = String(res.data?.callId || targetCallId)
        this.activeCallId = acceptedId || null
        this.callState = 'connecting'
        const statePayload: VoiceStateChangedPayload = {
            callId: acceptedId,
            peerUin: this.activeCall?.peerUin || this.lastIncomingPeerUin,
            peerName: this.activeCall?.peerName || this.lastIncomingPeerName,
            state: 'connecting',
            reason: 'accepted_by_client',
            ownerSocketId: socketId,
        }
        this.emitter.emitToAll('voice:stateChanged', statePayload)
        return { ok: true, callId: acceptedId }
    }

    async reject(socketId: string, callId?: string): Promise<VoiceAckResult> {
        if (!this.enabled) {
            return { ok: false, error: 'voice_disabled' }
        }
        const targetCallId = callId || this.activeCallId || ''
        if (this.activeCallOwnerSocketId && this.activeCallOwnerSocketId !== socketId) {
            return { ok: false, error: 'already_handled' }
        }
        const res = await this.httpRequest('POST', '/call/reject', { callId: targetCallId }, 10_000)
        const payload: VoiceStateChangedPayload = {
            callId: targetCallId,
            peerUin: this.activeCall?.peerUin || this.lastIncomingPeerUin,
            peerName: this.activeCall?.peerName || this.lastIncomingPeerName,
            state: 'ended',
            reason: 'local_reject',
            ownerSocketId: socketId,
        }
        this.clearCallOwnership()
        this.callState = 'idle'
        this.activeCall = null
        this.emitter.emitToAll('voice:stateChanged', payload)
        if (!res.ok || res.data?.ok === false) {
            return { ok: false, error: String(res.data?.error || 'reject_failed') }
        }
        return { ok: true, callId: targetCallId }
    }

    async hangup(socketId: string, callId?: string): Promise<VoiceAckResult> {
        if (!this.enabled) {
            return { ok: false, error: 'voice_disabled' }
        }
        const targetCallId = callId || this.activeCallId || ''
        if (
            this.activeCallOwnerSocketId &&
            this.activeCallOwnerSocketId !== socketId &&
            targetCallId &&
            targetCallId === this.activeCallId
        ) {
            return { ok: false, error: 'not_call_owner' }
        }
        const res = await this.httpRequest('POST', '/call/hangup', { callId: targetCallId }, 10_000)
        if (!res.ok || res.data?.ok === false) {
            return { ok: false, error: String(res.data?.error || 'hangup_failed') }
        }
        return { ok: true, callId: targetCallId }
    }

    async setMute(socketId: string, muted: boolean): Promise<VoiceAckResult> {
        if (!this.enabled) {
            return { ok: false, error: 'voice_disabled' }
        }
        if (this.activeCallOwnerSocketId && this.activeCallOwnerSocketId !== socketId) {
            return { ok: false, error: 'not_call_owner' }
        }
        const res = await this.httpRequest('POST', '/call/mute', { muted: Boolean(muted) }, 5_000)
        if (!res.ok || res.data?.ok === false) {
            return { ok: false, error: String(res.data?.error || 'mute_failed') }
        }
        this.muted = Boolean(res.data?.muted ?? muted)
        return { ok: true, muted: this.muted }
    }

    forwardSignalFromClient(socketId: string, payload: VoiceSignalPayload): VoiceAckResult {
        if (!this.enabled) {
            return { ok: false, error: 'voice_disabled' }
        }
        if (!payload || !payload.type) {
            return { ok: false, error: 'invalid_signal' }
        }
        if (!this.activeCallId) {
            return { ok: false, error: 'no_active_call' }
        }
        if (payload.callId && payload.callId !== this.activeCallId) {
            return { ok: false, error: 'call_id_mismatch' }
        }
        if (!this.activeCallOwnerSocketId) {
            this.activeCallOwnerSocketId = socketId
        } else if (this.activeCallOwnerSocketId !== socketId) {
            return { ok: false, error: 'not_call_owner' }
        }
        this.clearOwnerDisconnectTimer()
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            return { ok: false, error: 'sidecar_ws_disconnected' }
        }

        const wsType =
            payload.type === 'offer'
                ? 'webrtc:offer'
                : payload.type === 'ice'
                  ? 'webrtc:ice'
                  : payload.type === 'close'
                    ? 'webrtc:close'
                    : null
        if (!wsType) {
            return { ok: false, error: 'unsupported_signal_type' }
        }
        try {
            this.ws.send(
                JSON.stringify({
                    type: wsType,
                    callId: payload.callId || this.activeCallId || '',
                    sdp: payload.sdp,
                    candidate: payload.candidate,
                }),
            )
            return { ok: true, callId: payload.callId || this.activeCallId || '' }
        } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : 'ws_send_failed' }
        }
    }

    handleSocketDisconnect(socketId: string): void {
        if (!this.enabled || socketId !== this.activeCallOwnerSocketId) {
            return
        }
        if (!isActiveMediaState(this.callState)) {
            this.activeCallOwnerSocketId = null
            return
        }
        const callId = this.activeCallId || ''
        const isGroupCall = this.activeCallType === 'group'
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            try {
                this.ws.send(JSON.stringify({ type: 'webrtc:close', callId }))
            } catch {}
        }
        this.clearOwnerDisconnectTimer()
        this.ownerDisconnectTimer = setTimeout(() => {
            this.ownerDisconnectTimer = null
            if (this.activeCallOwnerSocketId === socketId && isActiveMediaState(this.callState)) {
                console.log(
                    `[voice] owner ${socketId} disconnected too long; ${isGroupCall ? 'leaving group' : 'hanging up'} callId=${callId}`,
                )
                void this.httpRequest(
                    'POST',
                    isGroupCall ? '/call/group/leave' : '/call/hangup',
                    { callId, reason: 'client_disconnected' },
                    6_000,
                )
                this.clearCallOwnership()
            }
        }, this.ownerDisconnectHangupMs)
        if (typeof this.ownerDisconnectTimer.unref === 'function') {
            this.ownerDisconnectTimer.unref()
        }
    }

    /** Public for unit tests to feed sidecar WS messages directly. */
    handleSidecarMessage(raw: string): void {
        let parsed: { event?: string; data?: Record<string, unknown> }
        try {
            parsed = JSON.parse(raw)
        } catch {
            return
        }
        const event = parsed?.event
        const data = parsed?.data || {}

        switch (event) {
            case 'auth:state': {
                this.ntqqLoggedIn = Boolean(data.loggedIn)
                if (typeof data.uin === 'number') {
                    this.selfUin = data.uin
                }
                this.qrBase64 = this.ntqqLoggedIn
                    ? null
                    : typeof data.qrBase64 === 'string'
                      ? data.qrBase64
                      : this.qrBase64
                if (!this.ntqqLoggedIn) {
                    this.groupCallStatuses.clear()
                    this.emitter.emitToAll('voice:groupStatuses', { statuses: [] })
                }
                this.emitter.emitToAll('voice:status', this.getCachedStatus())
                break
            }
            case 'group:callStatuses': {
                this.replaceGroupStatuses(data.statuses, true)
                this.emitter.emitToAll('voice:groupStatuses', { statuses: this.getCachedGroupStatuses() })
                break
            }
            case 'group:callStatus': {
                const status = this.upsertGroupStatus(data, true)
                if (status) {
                    this.emitter.emitToAll('voice:groupCallStatus', status)
                }
                break
            }
            case 'call:participants': {
                const callId = String(data.callId || this.activeCallId || '')
                const groupCode = Number(data.groupCode || this.activeGroupCode || 0)
                const participants = this.normalizeParticipants(data.participants)
                this.activeParticipants = participants
                if (this.activeCall && this.activeCall.callType === 'group') {
                    this.activeCall.participants = participants
                }
                const payload: VoiceParticipantsPayload = { callId, groupCode, participants }
                this.emitter.emitToAll('voice:participants', payload)
                break
            }
            case 'call:incoming': {
                const callId = String(data.callId || '')
                const peerUin = Number(data.peerUin || 0)
                const peerName = typeof data.peerName === 'string' ? data.peerName : undefined
                const timestamp = typeof data.timestamp === 'number' ? data.timestamp : Date.now()
                this.activeCallId = callId || null
                this.activeCallOwnerSocketId = null
                this.callState = 'ringing'
                this.lastIncomingPeerUin = peerUin
                this.lastIncomingPeerName = peerName
                this.activeCall = { callId, peerUin, peerName: peerName ?? null, direction: 'incoming', mode: 'audio' }
                const payload: VoiceIncomingPayload = { callId, peerUin, peerName, timestamp }
                this.emitter.emitToAll('voice:incoming', payload)
                break
            }
            case 'call:state': {
                const nextState = (typeof data.state === 'string' ? data.state : 'idle') as VoiceCallState
                const callId = String(data.callId || this.activeCallId || '')
                const callType: VoiceCallKind =
                    data.callType === 'group' || data.callType === 'c2c' ? data.callType : this.activeCallType
                const peerUin = Number(data.peerUin || this.activeCall?.peerUin || 0)
                const groupCode = Number(data.groupCode || this.activeGroupCode || 0)
                const groupName =
                    typeof data.groupName === 'string'
                        ? data.groupName
                        : this.activeGroupName || this.activeCall?.groupName || undefined
                const peerName =
                    typeof data.peerName === 'string'
                        ? data.peerName
                        : this.activeCall?.peerName || this.lastIncomingPeerName
                const reason = typeof data.reason === 'string' ? data.reason : undefined
                this.callState = nextState
                this.activeCallType = callType
                if (groupCode > 0) {
                    this.activeGroupCode = groupCode
                }
                if (groupName) {
                    this.activeGroupName = groupName
                }
                if (typeof data.muted === 'boolean') {
                    this.muted = data.muted
                }
                if (callId && nextState !== 'idle' && nextState !== 'ended') {
                    this.activeCallId = callId
                }
                const payload: VoiceStateChangedPayload = {
                    callId,
                    callType,
                    peerUin,
                    peerName,
                    groupCode: groupCode > 0 ? groupCode : undefined,
                    groupName,
                    state: nextState,
                    reason,
                    ownerSocketId: this.activeCallOwnerSocketId,
                }
                if (nextState === 'ended' || nextState === 'idle') {
                    this.clearCallOwnership()
                    this.activeCall = null
                    this.muted = false
                    this.lastIncomingPeerUin = 0
                    this.lastIncomingPeerName = undefined
                }
                this.emitter.emitToAll('voice:stateChanged', payload)
                break
            }
            case 'webrtc:answer': {
                this.routeSignalToOwner({
                    callId: String(data.callId || this.activeCallId || ''),
                    type: 'answer',
                    sdp: typeof data.sdp === 'string' ? data.sdp : undefined,
                })
                break
            }
            case 'webrtc:ice': {
                this.routeSignalToOwner({
                    callId: String(data.callId || this.activeCallId || ''),
                    type: 'ice',
                    candidate: data.candidate as VoiceSignalPayload['candidate'],
                })
                break
            }
            case 'webrtc:state': {
                this.routeSignalToOwner({
                    callId: String(data.callId || this.activeCallId || ''),
                    type: 'state',
                    iceConnectionState:
                        typeof data.iceConnectionState === 'string' ? data.iceConnectionState : undefined,
                    connectionState: typeof data.connectionState === 'string' ? data.connectionState : undefined,
                })
                break
            }
            case 'webrtc:error': {
                this.routeSignalToOwner({
                    callId: String(data.callId || this.activeCallId || ''),
                    type: 'error',
                    error: typeof data.error === 'string' ? data.error : 'webrtc_error',
                })
                break
            }
            default:
                break
        }
    }

    private routeSignalToOwner(signal: VoiceSignalPayload): void {
        if (this.activeCallOwnerSocketId) {
            this.emitter.emitToSocket(this.activeCallOwnerSocketId, 'voice:webrtcSignal', signal)
        }
    }

    private clearCallOwnership(): void {
        this.clearOwnerDisconnectTimer()
        this.activeCallOwnerSocketId = null
        this.activeCallId = null
        this.activeCallType = 'c2c'
        this.activeGroupCode = 0
        this.activeGroupName = undefined
        this.activeParticipants = []
    }

    private normalizeParticipants(rawList: unknown): VoiceGroupParticipant[] {
        if (!Array.isArray(rawList)) {
            return []
        }
        const out: VoiceGroupParticipant[] = []
        for (const item of rawList) {
            if (!item || typeof item !== 'object') {
                continue
            }
            const obj = item as Record<string, unknown>
            const uin = Number(obj.uin || 0)
            if (!Number.isInteger(uin) || uin <= 0) {
                continue
            }
            out.push({
                uin,
                uid: typeof obj.uid === 'string' ? obj.uid : undefined,
                name: typeof obj.name === 'string' ? obj.name : undefined,
                muted: Boolean(obj.muted),
                speaking: Boolean(obj.speaking),
                isSelf: Boolean(obj.isSelf),
            })
        }
        return out
    }

    private normalizeGroupStatus(raw: unknown): VoiceGroupCallStatus | null {
        if (!raw || typeof raw !== 'object') {
            return null
        }
        const obj = raw as Record<string, unknown>
        const groupCode = Number(obj.groupCode || 0)
        if (!Number.isInteger(groupCode) || groupCode <= 0) {
            return null
        }
        const memberCount = Math.max(0, Number(obj.memberCount || 0))
        const active = Boolean(obj.active !== false && memberCount > 0)
        const mediaType: 'audio' | 'video' = obj.mediaType === 'video' ? 'video' : 'audio'
        return {
            groupCode,
            active,
            memberCount: active ? memberCount : 0,
            mediaType,
            participantsPreview: active ? this.normalizeParticipants(obj.participantsPreview) : [],
            updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : Date.now(),
        }
    }

    private emitGroupVoiceEndedNotice(groupCode: number): void {
        const nowMs = Date.now()
        const lastAt = this.lastGroupEndedNoticeAt.get(groupCode) ?? 0
        if (nowMs - lastAt < GROUP_ENDED_NOTICE_DEDUP_MS) {
            return
        }
        this.lastGroupEndedNoticeAt.set(groupCode, nowMs)
        const d = new Date(nowMs)
        const pad2 = (n: number) => String(n).padStart(2, '0')
        const timestamp = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
        const date = `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`
        const roomId = -groupCode
        const message: Message = {
            _id: `voice-ended-${groupCode}-${nowMs}`,
            content: '语音通话已结束',
            username: '',
            senderId: 0,
            system: true,
            time: nowMs,
            timestamp,
            date,
            files: [],
        }
        this.emitter.emitToAll('addMessage', { roomId, message })
        this.emitter.onSystemMessage?.(roomId, message)
    }

    private upsertGroupStatus(raw: unknown, emitEnded = false): VoiceGroupCallStatus | null {
        const normalized = this.normalizeGroupStatus(raw)
        if (!normalized) {
            return null
        }
        const wasActive = Boolean(this.groupCallStatuses.get(normalized.groupCode)?.active)
        if (normalized.active) {
            this.groupCallStatuses.set(normalized.groupCode, normalized)
        } else {
            this.groupCallStatuses.delete(normalized.groupCode)
            if (emitEnded && wasActive) {
                this.emitGroupVoiceEndedNotice(normalized.groupCode)
            }
        }
        return normalized
    }

    private replaceGroupStatuses(rawList: unknown, emitEnded = false): void {
        const nextMap = new Map<number, VoiceGroupCallStatus>()
        if (Array.isArray(rawList)) {
            for (const raw of rawList) {
                const normalized = this.normalizeGroupStatus(raw)
                if (normalized && normalized.active) {
                    nextMap.set(normalized.groupCode, normalized)
                }
            }
        }
        const endedCodes: number[] = []
        if (emitEnded && this.ntqqLoggedIn) {
            for (const [prevCode, prevStatus] of this.groupCallStatuses.entries()) {
                if (prevStatus.active && !nextMap.has(prevCode)) {
                    endedCodes.push(prevCode)
                }
            }
        }
        this.groupCallStatuses = nextMap
        for (const groupCode of endedCodes) {
            this.emitGroupVoiceEndedNotice(groupCode)
        }
    }

    private clearOwnerDisconnectTimer(): void {
        if (this.ownerDisconnectTimer) {
            clearTimeout(this.ownerDisconnectTimer)
            this.ownerDisconnectTimer = null
        }
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer)
            this.reconnectTimer = null
        }
    }

    private connectWs(): void {
        if (this.stopped || !this.config.wsUrl) {
            return
        }
        const sep = this.config.wsUrl.includes('?') ? '&' : '?'
        const url = `${this.config.wsUrl}${sep}secret=${encodeURIComponent(this.config.secret)}`
        const socket = this.wsFactory(url, {
            headers: {
                'X-Voice-Secret': this.config.secret,
            },
        })
        this.ws = socket

        socket.on('open', () => {
            this.connected = true
            this.reconnectAttempts = 0
            console.log('[voice] connected to sidecar control WS')
            void this.getStatus().then((status) => {
                this.emitter.emitToAll('voice:status', status)
                this.emitter.emitToAll('voice:groupStatuses', { statuses: this.getCachedGroupStatuses() })
            })
        })

        socket.on('message', (data) => {
            this.handleSidecarMessage(String(data))
        })

        socket.on('close', () => {
            if (this.ws === socket) {
                this.ws = null
            }
            this.connected = false
            this.emitter.emitToAll('voice:status', this.getCachedStatus())
            this.scheduleReconnect()
        })

        socket.on('error', (err) => {
            console.warn('[voice] sidecar WS error:', err instanceof Error ? err.message : String(err))
        })
    }

    private scheduleReconnect(): void {
        if (this.stopped || this.reconnectTimer) {
            return
        }
        const delayMs = Math.min(RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts), RECONNECT_MAX_MS)
        this.reconnectAttempts += 1
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            this.connectWs()
        }, delayMs)
        if (typeof this.reconnectTimer.unref === 'function') {
            this.reconnectTimer.unref()
        }
    }

    private async httpRequest(
        method: string,
        path: string,
        body?: unknown,
        timeoutMs = 8_000,
    ): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
        if (!this.config.controlUrl) {
            return { ok: false, status: 503, data: { ok: false, error: 'missing_control_url' } }
        }
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        try {
            const headers: Record<string, string> = {
                'X-Voice-Secret': this.config.secret,
            }
            const init: RequestInit = {
                method,
                headers,
                signal: controller.signal,
            }
            if (body !== undefined) {
                headers['Content-Type'] = 'application/json'
                init.body = JSON.stringify(body)
            }
            const base = this.config.controlUrl.replace(/\/+$/, '')
            const response = await this.fetchImpl(`${base}${path}`, init)
            const text = await response.text()
            let data: Record<string, unknown> = {}
            try {
                data = text ? (JSON.parse(text) as Record<string, unknown>) : {}
            } catch {
                data = { raw: text }
            }
            return { ok: response.ok, status: response.status, data }
        } catch (err) {
            return {
                ok: false,
                status: 503,
                data: { ok: false, error: err instanceof Error ? err.message : 'sidecar_unreachable' },
            }
        } finally {
            clearTimeout(timer)
        }
    }
}

let singleton: VoiceSidecarClient | null = null

export function initVoiceSidecarClient(
    config: VoiceSidecarConfig | undefined,
    emitter: VoiceEmitter,
): VoiceSidecarClient {
    if (!singleton) {
        singleton = new VoiceSidecarClient(config, emitter)
        singleton.start()
    }
    return singleton
}

export function getVoiceSidecarClient(): VoiceSidecarClient | null {
    return singleton
}

export function stopVoiceSidecarClient(): void {
    if (singleton) {
        singleton.stop()
        singleton = null
    }
}
