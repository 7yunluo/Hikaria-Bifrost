import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'

const DEFAULT_DIAL_TIMEOUT_MS = 60_000

export class VoiceStateMachine extends EventEmitter {
    constructor(options = {}) {
        super()
        this.dialTimeoutMs = options.dialTimeoutMs ?? DEFAULT_DIAL_TIMEOUT_MS
        this.onDialTimeout = options.onDialTimeout ?? null
        this._state = 'idle'
        this._activeCall = null
        this._muted = false
        this._ntqqLoggedIn = false
        this._selfUin = null
        this._selfUid = null
        this._qrBase64 = null
        this._dialTimer = null
        this._hookConnected = false
    }

    get state() {
        return this._state
    }

    get activeCall() {
        return this._activeCall ? { ...this._activeCall } : null
    }

    get muted() {
        return this._muted
    }

    get ntqqLoggedIn() {
        return this._ntqqLoggedIn
    }

    get selfUin() {
        return this._selfUin
    }

    get selfUid() {
        return this._selfUid
    }

    get qrBase64() {
        return this._qrBase64
    }

    get hookConnected() {
        return this._hookConnected
    }

    getSnapshot() {
        return {
            hookConnected: this._hookConnected,
            ntqqLoggedIn: this._ntqqLoggedIn,
            selfUin: this._selfUin,
            selfUid: this._selfUid,
            callState: this._state,
            activeCall: this.activeCall,
            muted: this._muted,
        }
    }

    setHookConnected(connected) {
        this._hookConnected = Boolean(connected)
    }

    updateAuth({ loggedIn, selfUin, selfUid, qrBase64 }) {
        const nextLoggedIn = typeof loggedIn === 'boolean' ? loggedIn : this._ntqqLoggedIn
        const nextUin = selfUin !== undefined ? selfUin : this._selfUin
        const nextUid = selfUid !== undefined ? selfUid : this._selfUid
        const nextQr = nextLoggedIn ? null : qrBase64 !== undefined ? qrBase64 : this._qrBase64

        const changed =
            nextLoggedIn !== this._ntqqLoggedIn ||
            nextUin !== this._selfUin ||
            nextUid !== this._selfUid ||
            nextQr !== this._qrBase64

        this._ntqqLoggedIn = nextLoggedIn
        this._selfUin = nextUin
        this._selfUid = nextUid
        this._qrBase64 = nextQr

        if (changed) {
            const payload = {
                loggedIn: this._ntqqLoggedIn,
            }
            if (this._selfUin != null) {
                payload.uin = this._selfUin
            }
            if (this._qrBase64) {
                payload.qrBase64 = this._qrBase64
            }
            this.emit('auth:state', payload)
        }
    }

    setMuted(muted) {
        this._muted = Boolean(muted)
        return this._muted
    }

    startDial({ peerUin, peerUid = null, peerName = null, mode = 'audio', callId = null }) {
        if (!this._ntqqLoggedIn) {
            return { ok: false, error: 'ntqq_not_logged_in' }
        }
        if (this._state !== 'idle') {
            return { ok: false, error: 'call_busy', state: this._state }
        }
        const id = callId || crypto.randomUUID()
        this._activeCall = {
            callId: id,
            peerUin: Number(peerUin),
            peerUid: peerUid || null,
            peerName: peerName || null,
            direction: 'outgoing',
            mode: mode || 'audio',
            startedAt: Date.now(),
            connectedAt: null,
        }
        this._transition('dialing', 'outgoing_dial')
        this._scheduleDialTimeout(id)
        return { ok: true, callId: id, call: this.activeCall }
    }

    handleIncoming({ callId = null, peerUin, peerUid = null, peerName = null, mode = 'audio' }) {
        const incomingId = callId || crypto.randomUUID()
        const timestamp = Date.now()
        if (this._state !== 'idle') {
            const busyEvent = {
                callId: incomingId,
                peerUin: Number(peerUin),
                peerName: peerName || null,
                timestamp,
                busy: true,
                activeCallId: this._activeCall?.callId ?? null,
            }
            this.emit('call:busy', busyEvent)
            return { ok: false, busy: true, callId: incomingId }
        }
        this._activeCall = {
            callId: incomingId,
            peerUin: Number(peerUin),
            peerUid: peerUid || null,
            peerName: peerName || null,
            direction: 'incoming',
            mode: mode || 'audio',
            startedAt: timestamp,
            connectedAt: null,
        }
        this._transition('ringing', 'incoming_invite')
        this.emit('call:incoming', {
            callId: incomingId,
            peerUin: Number(peerUin),
            peerName: peerName || undefined,
            timestamp,
        })
        return { ok: true, busy: false, callId: incomingId }
    }

    acceptIncoming(callId) {
        if (this._state !== 'ringing' || !this._activeCall) {
            return { ok: false, error: 'no_ringing_call', state: this._state }
        }
        if (callId && callId !== this._activeCall.callId) {
            return { ok: false, error: 'call_id_mismatch' }
        }
        this._transition('connecting', 'local_accept')
        return { ok: true, callId: this._activeCall.callId }
    }

    markConnecting(reason = 'remote_ringing_or_accept') {
        if (this._state !== 'dialing' && this._state !== 'ringing') {
            return false
        }
        this._clearDialTimer()
        this._transition('connecting', reason)
        return true
    }

    markActive(reason = 'media_connected') {
        if (this._state !== 'dialing' && this._state !== 'ringing' && this._state !== 'connecting') {
            return false
        }
        this._clearDialTimer()
        if (this._activeCall && !this._activeCall.connectedAt) {
            this._activeCall.connectedAt = Date.now()
        }
        this._transition('active', reason)
        return true
    }

    rejectIncoming(callId, reason = 'local_reject') {
        if (this._state !== 'ringing' || !this._activeCall) {
            return { ok: false, error: 'no_ringing_call', state: this._state }
        }
        if (callId && callId !== this._activeCall.callId) {
            return { ok: false, error: 'call_id_mismatch' }
        }
        const endedId = this._activeCall.callId
        this.endCall(reason)
        return { ok: true, callId: endedId }
    }

    hangup(callId, reason = 'local_hangup') {
        if (this._state === 'idle' || !this._activeCall) {
            return { ok: true, alreadyIdle: true }
        }
        if (callId && callId !== this._activeCall.callId) {
            return { ok: false, error: 'call_id_mismatch' }
        }
        const endedId = this._activeCall.callId
        this.endCall(reason)
        return { ok: true, callId: endedId }
    }

    endCall(reason = 'ended') {
        this._clearDialTimer()
        if (this._state === 'idle' && !this._activeCall) {
            return false
        }
        const callId = this._activeCall?.callId ?? ''
        const peerUin = this._activeCall?.peerUin ?? 0
        this._muted = false
        this._state = 'ended'
        this.emit('call:state', { callId, peerUin, state: 'ended', reason })
        this._activeCall = null
        this._state = 'idle'
        this.emit('call:state', { callId, peerUin, state: 'idle', reason })
        return true
    }

    resetOnWindowClosed(reason = 'av_window_closed') {
        if (this._state === 'idle') {
            return false
        }
        return this.endCall(reason)
    }

    _transition(nextState, reason) {
        this._state = nextState
        const callId = this._activeCall?.callId ?? ''
        const peerUin = this._activeCall?.peerUin ?? 0
        this.emit('call:state', { callId, peerUin, state: nextState, reason })
    }

    _scheduleDialTimeout(callId) {
        this._clearDialTimer()
        if (this.dialTimeoutMs <= 0) {
            return
        }
        this._dialTimer = setTimeout(() => {
            if (this._state === 'dialing' && this._activeCall?.callId === callId) {
                if (typeof this.onDialTimeout === 'function') {
                    Promise.resolve(this.onDialTimeout(callId)).catch(() => {})
                }
                this.endCall('dial_timeout')
            }
        }, this.dialTimeoutMs)
        if (typeof this._dialTimer.unref === 'function') {
            this._dialTimer.unref()
        }
    }

    _clearDialTimer() {
        if (this._dialTimer) {
            clearTimeout(this._dialTimer)
            this._dialTimer = null
        }
    }
}
