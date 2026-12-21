import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'

const DEFAULT_DIAL_TIMEOUT_MS = 60_000
const DEFAULT_GROUP_JOIN_TIMEOUT_MS = 30_000

export class VoiceStateMachine extends EventEmitter {
    constructor(options = {}) {
        super()
        this.dialTimeoutMs = options.dialTimeoutMs ?? DEFAULT_DIAL_TIMEOUT_MS
        this.groupJoinTimeoutMs = options.groupJoinTimeoutMs ?? DEFAULT_GROUP_JOIN_TIMEOUT_MS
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
        this._groupCallStatuses = new Map()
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

    getGroupCallStatuses() {
        return Array.from(this._groupCallStatuses.values())
            .filter((s) => s.active && s.memberCount > 0)
            .map((s) => ({
                ...s,
                participantsPreview: Array.isArray(s.participantsPreview)
                    ? s.participantsPreview.map((p) => ({ ...p }))
                    : [],
            }))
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
            groupCallStatuses: this.getGroupCallStatuses(),
        }
    }

    updateGroupCallStatus(raw) {
        const groupCode = Number(raw?.groupCode ?? 0)
        if (!Number.isInteger(groupCode) || groupCode <= 0) {
            return null
        }
        const memberCount = Math.max(0, Number(raw?.memberCount ?? 0))
        const active = Boolean(raw?.active !== false && memberCount > 0)
        const mediaType = raw?.mediaType === 'video' ? 'video' : 'audio'
        const preview = Array.isArray(raw?.participantsPreview)
            ? raw.participantsPreview
                  .map((p) => ({
                      uin: Number(p?.uin || 0),
                      name: p?.name ? String(p.name) : undefined,
                      isSelf: Boolean(p?.isSelf),
                  }))
                  .filter((p) => Number.isInteger(p.uin) && p.uin > 0)
            : []
        const normalized = {
            groupCode,
            active,
            memberCount: active ? memberCount : 0,
            mediaType,
            participantsPreview: active ? preview : [],
            updatedAt: Number(raw?.updatedAt || Date.now()),
        }
        if (active) {
            this._groupCallStatuses.set(groupCode, normalized)
        } else {
            this._groupCallStatuses.delete(groupCode)
        }
        this.emit('group:callStatus', normalized)
        return normalized
    }

    syncGroupCallStatuses(list) {
        const nextMap = new Map()
        if (Array.isArray(list)) {
            for (const raw of list) {
                const groupCode = Number(raw?.groupCode ?? 0)
                const memberCount = Math.max(0, Number(raw?.memberCount ?? 0))
                if (!Number.isInteger(groupCode) || groupCode <= 0 || memberCount <= 0 || raw?.active === false) {
                    continue
                }
                const mediaType = raw?.mediaType === 'video' ? 'video' : 'audio'
                const preview = Array.isArray(raw?.participantsPreview)
                    ? raw.participantsPreview
                          .map((p) => ({
                              uin: Number(p?.uin || 0),
                              name: p?.name ? String(p.name) : undefined,
                              isSelf: Boolean(p?.isSelf),
                          }))
                          .filter((p) => Number.isInteger(p.uin) && p.uin > 0)
                    : []
                nextMap.set(groupCode, {
                    groupCode,
                    active: true,
                    memberCount,
                    mediaType,
                    participantsPreview: preview,
                    updatedAt: Number(raw?.updatedAt || Date.now()),
                })
            }
        }
        this._groupCallStatuses = nextMap
        const statuses = this.getGroupCallStatuses()
        this.emit('group:callStatuses', { statuses })
        return statuses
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
        if (!this._ntqqLoggedIn && this._groupCallStatuses.size > 0) {
            this._groupCallStatuses.clear()
            this.emit('group:callStatuses', { statuses: [] })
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
        this._muted = false
        this._activeCall = {
            callId: id,
            callType: 'c2c',
            peerUin: Number(peerUin),
            peerUid: peerUid || null,
            peerName: peerName || null,
            groupCode: null,
            groupName: null,
            direction: 'outgoing',
            mode: mode || 'audio',
            startedAt: Date.now(),
            connectedAt: null,
            participants: [],
        }
        this._transition('dialing', 'outgoing_dial')
        this._scheduleDialTimeout(id)
        return { ok: true, callId: id, call: this.activeCall }
    }

    startGroupJoin({ groupCode, groupName = null, mode = 'audio', callId = null }) {
        if (!this._ntqqLoggedIn) {
            return { ok: false, error: 'ntqq_not_logged_in' }
        }
        const code = Number(groupCode)
        if (!Number.isInteger(code) || code <= 0) {
            return { ok: false, error: 'invalid_group_code' }
        }
        if (this._state !== 'idle') {
            return { ok: false, error: 'call_busy', state: this._state }
        }
        const id = callId || crypto.randomUUID()
        this._muted = false
        this._activeCall = {
            callId: id,
            callType: 'group',
            peerUin: 0,
            peerUid: null,
            peerName: groupName || String(code),
            groupCode: code,
            groupName: groupName || String(code),
            direction: 'outgoing',
            mode: mode || 'audio',
            startedAt: Date.now(),
            connectedAt: null,
            participants: [],
        }
        this._transition('connecting', 'group_join')
        this._scheduleDialTimeout(id, this.groupJoinTimeoutMs)
        return { ok: true, callId: id, call: this.activeCall }
    }

    updateParticipants(participants, groupCode = null) {
        if (!this._activeCall || this._activeCall.callType !== 'group') {
            return false
        }
        if (groupCode && Number(groupCode) !== this._activeCall.groupCode) {
            return false
        }
        const normalized = Array.isArray(participants)
            ? participants
                  .map((p) => ({
                      uin: Number(p?.uin || 0),
                      uid: p?.uid ? String(p.uid) : undefined,
                      name: p?.name ? String(p.name) : undefined,
                      muted: Boolean(p?.muted),
                      speaking: Boolean(p?.speaking),
                      isSelf: Boolean(p?.isSelf),
                  }))
                  .filter((p) => Number.isInteger(p.uin) && p.uin > 0)
            : []
        this._activeCall.participants = normalized
        this.emit('call:participants', {
            callId: this._activeCall.callId,
            groupCode: this._activeCall.groupCode,
            participants: normalized,
        })
        return true
    }

    leaveGroup(callId, reason = 'local_leave') {
        if (this._state === 'idle' || !this._activeCall) {
            return { ok: true, alreadyIdle: true }
        }
        if (callId && callId !== this._activeCall.callId) {
            return { ok: false, error: 'call_id_mismatch' }
        }
        const endedId = this._activeCall.callId
        // Leaving a group voice call only ends the local participation; ongoing group status stays intact.
        this.endCall(reason)
        return { ok: true, callId: endedId }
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
            callType: 'c2c',
            peerUin: Number(peerUin),
            peerUid: peerUid || null,
            peerName: peerName || null,
            groupCode: null,
            groupName: null,
            direction: 'incoming',
            mode: mode || 'audio',
            startedAt: timestamp,
            connectedAt: null,
            participants: [],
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
        this._muted = false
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
        const callType = this._activeCall?.callType ?? 'c2c'
        const peerUin = this._activeCall?.peerUin ?? 0
        const groupCode = this._activeCall?.groupCode ?? 0
        const groupName = this._activeCall?.groupName ?? undefined
        this._muted = false
        this._state = 'ended'
        this.emit('call:state', { callId, callType, peerUin, groupCode, groupName, state: 'ended', reason })
        this._activeCall = null
        this._state = 'idle'
        this.emit('call:state', { callId, callType, peerUin, groupCode, groupName, state: 'idle', reason })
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
        const callType = this._activeCall?.callType ?? 'c2c'
        const peerUin = this._activeCall?.peerUin ?? 0
        const groupCode = this._activeCall?.groupCode ?? 0
        const groupName = this._activeCall?.groupName ?? undefined
        this.emit('call:state', { callId, callType, peerUin, groupCode, groupName, state: nextState, reason })
    }

    _scheduleDialTimeout(callId, timeoutMs = this.dialTimeoutMs) {
        this._clearDialTimer()
        if (timeoutMs <= 0) {
            return
        }
        this._dialTimer = setTimeout(() => {
            const waitingForJoin = this._state === 'dialing' || (this._state === 'connecting' && this._activeCall?.callType === 'group')
            if (waitingForJoin && this._activeCall?.callId === callId) {
                const isGroup = this._activeCall?.callType === 'group'
                if (typeof this.onDialTimeout === 'function') {
                    Promise.resolve(this.onDialTimeout(callId, isGroup)).catch(() => {})
                }
                this.endCall(isGroup ? 'group_join_timeout' : 'dial_timeout')
            }
        }, timeoutMs)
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
