export type VoiceCallState = 'idle' | 'dialing' | 'ringing' | 'connecting' | 'active' | 'ended'
export type VoiceCallKind = 'c2c' | 'group'

export interface VoiceGroupParticipant {
    uin: number
    uid?: string
    name?: string
    muted?: boolean
    speaking?: boolean
    isSelf?: boolean
}

export interface VoiceGroupCallStatus {
    groupCode: number
    active: boolean
    memberCount: number
    mediaType?: 'audio' | 'video'
    participantsPreview?: VoiceGroupParticipant[]
    updatedAt?: number
}

export interface VoiceGroupJoinRequest {
    groupCode: number
    groupName?: string
    mode?: 'audio'
}

export interface VoiceParticipantsPayload {
    callId: string
    groupCode: number
    participants: VoiceGroupParticipant[]
}

export interface VoiceIceServerConfig {
    urls: string | string[]
    username?: string
    credential?: string
}

export interface VoiceSidecarConfig {
    enabled: boolean
    controlUrl: string
    wsUrl: string
    secret: string
    iceServers?: VoiceIceServerConfig[]
    ownerDisconnectHangupMs?: number
}

export interface VoiceActiveCallInfo {
    callId: string
    callType?: VoiceCallKind
    peerUin: number
    peerName?: string | null
    groupCode?: number
    groupName?: string | null
    direction?: 'outgoing' | 'incoming'
    mode?: string
    startedAt?: number
    connectedAt?: number | null
    participants?: VoiceGroupParticipant[]
}

export interface VoiceStatusPayload {
    enabled: boolean
    connected: boolean
    ntqqLoggedIn: boolean
    selfUin?: number | null
    callState: VoiceCallState
    activeCall?: VoiceActiveCallInfo | null
    muted?: boolean
    ownerSocketId?: string | null
    groupCallStatuses?: VoiceGroupCallStatus[]
}

export interface VoiceIncomingPayload {
    callId: string
    peerUin: number
    peerName?: string
    timestamp: number
}

export interface VoiceStateChangedPayload {
    callId: string
    callType?: VoiceCallKind
    peerUin: number
    peerName?: string
    groupCode?: number
    groupName?: string
    state: VoiceCallState
    reason?: string
    ownerSocketId?: string | null
    handledElsewhere?: boolean
}

export interface VoiceDialRequest {
    peerUin: number
    mode?: 'audio'
}

export interface VoiceCallActionRequest {
    callId?: string
}

export interface VoiceMuteRequest {
    muted: boolean
}

export interface VoiceSignalPayload {
    callId: string
    type: 'offer' | 'answer' | 'ice' | 'close' | 'state' | 'error'
    sdp?: string
    candidate?: {
        candidate?: string
        sdpMid?: string | null
        sdpMLineIndex?: number | null
        usernameFragment?: string | null
    }
    iceConnectionState?: string
    connectionState?: string
    error?: string
}

export interface VoiceAckResult<T = Record<string, unknown>> {
    ok: boolean
    error?: string
    callId?: string
    muted?: boolean
    loggedIn?: boolean
    qrBase64?: string
    restarting?: boolean
    iceServers?: VoiceIceServerConfig[]
    data?: T
}
