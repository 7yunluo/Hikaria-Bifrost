import type { Server, Socket } from 'socket.io'
import type {
    VoiceAckResult,
    VoiceCallActionRequest,
    VoiceDialRequest,
    VoiceGroupJoinRequest,
    VoiceMuteRequest,
    VoiceSignalPayload,
} from '@icalingua/types/VoiceCall'
import { getVoiceSidecarClient } from '../clients/VoiceSidecarClient'

type AckFn = (res: VoiceAckResult<unknown>) => void

export default function registerVoiceHandlers(_io: Server, socket: Socket): void {
    const client = getVoiceSidecarClient()
    if (!client || !client.enabled) {
        return
    }

    socket.emit('voice:status', client.getCachedStatus())
    socket.emit('voice:groupStatuses', { statuses: client.getCachedGroupStatuses() })

    socket.on('voice:getStatus', async (ack?: AckFn) => {
        const status = await client.getStatus()
        ack?.({ ok: true, data: status as unknown as Record<string, unknown> })
    })

    socket.on('voice:getGroupStatuses', async (ack?: AckFn) => {
        const res = await client.getGroupStatuses()
        ack?.(res)
    })

    socket.on('voice:getIceServers', async (ack?: AckFn) => {
        const res = await client.getIceServers()
        ack?.(res)
    })

    socket.on('voice:getLoginQr', async (payloadOrAck?: unknown, maybeAck?: AckFn) => {
        const ack = typeof payloadOrAck === 'function' ? (payloadOrAck as AckFn) : maybeAck
        const refresh =
            typeof payloadOrAck === 'object' && payloadOrAck !== null
                ? Boolean((payloadOrAck as { refresh?: unknown }).refresh)
                : false
        const res = await client.getLoginQr(refresh)
        ack?.(res)
    })

    socket.on('voice:relogin', async (payloadOrAck?: unknown, maybeAck?: AckFn) => {
        const ack = typeof payloadOrAck === 'function' ? (payloadOrAck as AckFn) : maybeAck
        const res = await client.relogin()
        ack?.(res)
    })

    socket.on('voice:dial', async (payload: VoiceDialRequest, ack?: AckFn) => {
        const peerUin = Number(payload?.peerUin)
        const mode = payload?.mode === 'audio' ? 'audio' : 'audio'
        const res = await client.dial(socket.id, peerUin, mode)
        ack?.(res)
    })

    socket.on('voice:accept', async (payload: VoiceCallActionRequest, ack?: AckFn) => {
        const res = await client.accept(socket.id, payload?.callId)
        ack?.(res)
    })

    socket.on('voice:reject', async (payload: VoiceCallActionRequest, ack?: AckFn) => {
        const res = await client.reject(socket.id, payload?.callId)
        ack?.(res)
    })

    socket.on('voice:hangup', async (payload: VoiceCallActionRequest, ack?: AckFn) => {
        const res = await client.hangup(socket.id, payload?.callId)
        ack?.(res)
    })

    socket.on('voice:groupJoin', async (payload: VoiceGroupJoinRequest, ack?: AckFn) => {
        const groupCode = Number(payload?.groupCode)
        const groupName = typeof payload?.groupName === 'string' ? payload.groupName : undefined
        const res = await client.joinGroup(socket.id, groupCode, groupName, 'audio')
        ack?.(res)
    })

    socket.on('voice:groupLeave', async (payload: VoiceCallActionRequest, ack?: AckFn) => {
        const res = await client.leaveGroup(socket.id, payload?.callId)
        ack?.(res)
    })

    socket.on('voice:setMute', async (payload: VoiceMuteRequest, ack?: AckFn) => {
        const res = await client.setMute(socket.id, Boolean(payload?.muted))
        ack?.(res)
    })

    socket.on('voice:webrtcSignal', (payload: VoiceSignalPayload, ack?: AckFn) => {
        const res = client.forwardSignalFromClient(socket.id, payload)
        ack?.(res)
    })

    socket.on('disconnect', () => {
        client.handleSocketDisconnect(socket.id)
    })
}
