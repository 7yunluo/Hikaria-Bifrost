import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import WebSocket from 'ws'
import { VoiceSidecarClient } from './VoiceSidecarClient'

class FakeWs extends EventEmitter {
    readyState = WebSocket.OPEN
    sent: string[] = []
    send(data: string) {
        this.sent.push(data)
    }
    close() {
        this.readyState = WebSocket.CLOSED
        this.emit('close')
    }
}

function makeRecorder() {
    const all: Array<{ event: string; payload: unknown }> = []
    const targeted: Array<{ socketId: string; event: string; payload: unknown }> = []
    const persisted: Array<{ roomId: number; message: unknown }> = []
    return {
        all,
        targeted,
        persisted,
        emitter: {
            emitToAll: (event: string, payload: unknown) => all.push({ event, payload }),
            emitToSocket: (socketId: string, event: string, payload: unknown) =>
                targeted.push({ socketId, event, payload }),
            onSystemMessage: (roomId: number, message: unknown) => persisted.push({ roomId, message }),
        },
    }
}

test('disabled VoiceSidecarClient stays inert', async () => {
    const rec = makeRecorder()
    const client = new VoiceSidecarClient(undefined, rec.emitter)
    client.start()
    assert.equal(client.enabled, false)
    const status = await client.getStatus()
    assert.equal(status.enabled, false)
    assert.equal(status.callState, 'idle')
    const dial = await client.dial('s1', 20002)
    assert.equal(dial.ok, false)
    assert.equal(dial.error, 'voice_disabled')
})

test('multi-client incoming broadcast and single-owner accept arbitration', async () => {
    const rec = makeRecorder()
    const fakeWs = new FakeWs()
    const fetchCalls: string[] = []
    const client = new VoiceSidecarClient(
        {
            enabled: true,
            controlUrl: 'http://sidecar:7890',
            wsUrl: 'ws://sidecar:7890/control/ws',
            secret: 'sec',
            ownerDisconnectHangupMs: 50,
        },
        rec.emitter,
        {
            wsFactory: () => fakeWs as unknown as WebSocket,
            fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
                fetchCalls.push(`${init?.method || 'GET'} ${String(url)}`)
                return new Response(JSON.stringify({ ok: true, callId: 'call-1', callState: 'idle' }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                })
            }) as typeof fetch,
        },
    )
    client.start()

    client.handleSidecarMessage(
        JSON.stringify({
            event: 'call:incoming',
            data: { callId: 'call-1', peerUin: 20002, peerName: 'Tester', timestamp: 100 },
        }),
    )
    assert.equal(rec.all.length, 1)
    assert.equal(rec.all[0].event, 'voice:incoming')

    const acc1 = await client.accept('sock-a', 'call-1')
    assert.equal(acc1.ok, true)
    assert.equal(client.currentOwnerSocketId, 'sock-a')

    const acc2 = await client.accept('sock-b', 'call-1')
    assert.equal(acc2.ok, false)
    assert.equal(acc2.error, 'already_handled')

    const badSig = client.forwardSignalFromClient('sock-b', { callId: 'call-1', type: 'offer', sdp: 'v=0' })
    assert.equal(badSig.ok, false)
    assert.equal(badSig.error, 'not_call_owner')

    const goodSig = client.forwardSignalFromClient('sock-a', { callId: 'call-1', type: 'offer', sdp: 'v=0' })
    assert.equal(goodSig.ok, true)
    assert.equal(fakeWs.sent.length, 1)
    assert.equal(JSON.parse(fakeWs.sent[0]).type, 'webrtc:offer')

    client.handleSidecarMessage(
        JSON.stringify({
            event: 'webrtc:answer',
            data: { callId: 'call-1', type: 'answer', sdp: 'v=0-ans' },
        }),
    )
    assert.equal(rec.targeted.length, 1)
    assert.equal(rec.targeted[0].socketId, 'sock-a')
    assert.equal(rec.targeted[0].event, 'voice:webrtcSignal')

    // Disconnect owner -> sends webrtc:close immediately and hangs up after grace period.
    client.handleSocketDisconnect('sock-a')
    assert.equal(JSON.parse(fakeWs.sent[1]).type, 'webrtc:close')
    await new Promise((r) => setTimeout(r, 90))
    assert.ok(fetchCalls.some((c) => c.includes('/call/hangup')))
    client.stop()
})

test('group voice ongoing status persists after leave and owner disconnect sends group leave', async () => {
    const rec = makeRecorder()
    const fakeWs = new FakeWs()
    const fetchCalls: string[] = []
    const client = new VoiceSidecarClient(
        {
            enabled: true,
            controlUrl: 'http://sidecar:7890',
            wsUrl: 'ws://sidecar:7890/control/ws',
            secret: 'sec',
            ownerDisconnectHangupMs: 50,
        },
        rec.emitter,
        {
            wsFactory: () => fakeWs as unknown as WebSocket,
            fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
                fetchCalls.push(`${init?.method || 'GET'} ${String(url)}`)
                return new Response(JSON.stringify({ ok: true, callId: 'grp-1', statuses: [] }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                })
            }) as typeof fetch,
        },
    )
    client.start()

    client.handleSidecarMessage(
        JSON.stringify({
            event: 'group:callStatus',
            data: { groupCode: 555666777, active: true, memberCount: 3, mediaType: 'audio' },
        }),
    )
    assert.equal(client.getCachedGroupStatuses().length, 1)
    assert.equal(client.getCachedGroupStatuses()[0].memberCount, 3)

    const joinRes = await client.joinGroup('sock-g1', 555666777, 'Test Group')
    assert.equal(joinRes.ok, true)
    assert.equal(client.currentOwnerSocketId, 'sock-g1')

    client.handleSidecarMessage(
        JSON.stringify({
            event: 'call:participants',
            data: {
                callId: 'grp-1',
                groupCode: 555666777,
                participants: [{ uin: 10001, name: 'Self', muted: false, speaking: true, isSelf: true }],
            },
        }),
    )
    assert.ok(rec.all.some((e) => e.event === 'voice:participants'))

    const leaveRes = await client.leaveGroup('sock-g1', 'grp-1')
    assert.equal(leaveRes.ok, true)
    assert.ok(fetchCalls.some((c) => c.includes('/call/group/leave')))
    client.handleSidecarMessage(
        JSON.stringify({
            event: 'call:state',
            data: { callId: 'grp-1', callType: 'group', groupCode: 555666777, state: 'idle', reason: 'local_leave' },
        }),
    )
    // Ongoing room status must remain visible after leaving.
    assert.equal(client.getCachedGroupStatuses().length, 1)
    assert.equal(client.getCachedGroupStatuses()[0].memberCount, 3)

    // Rejoin and verify abrupt disconnect auto-leaves group instead of calling C2C hangup.
    await client.joinGroup('sock-g2', 555666777, 'Test Group')
    fetchCalls.length = 0
    client.handleSocketDisconnect('sock-g2')
    await new Promise((r) => setTimeout(r, 90))
    assert.ok(fetchCalls.some((c) => c.includes('/call/group/leave')))
    assert.ok(!fetchCalls.some((c) => c.includes('/call/hangup')))
    client.stop()
})

test('group voice ended transition emits deduplicated system message', () => {
    const rec = makeRecorder()
    const fakeWs = new FakeWs()
    const client = new VoiceSidecarClient(
        {
            enabled: true,
            controlUrl: 'http://sidecar:7890',
            wsUrl: 'ws://sidecar:7890/control/ws',
            secret: 'sec',
        },
        rec.emitter,
        {
            wsFactory: () => fakeWs as unknown as WebSocket,
        },
    )
    client.start()

    client.handleSidecarMessage(
        JSON.stringify({
            event: 'group:callStatus',
            data: { groupCode: 555666777, active: true, memberCount: 2, mediaType: 'audio' },
        }),
    )
    client.handleSidecarMessage(
        JSON.stringify({
            event: 'group:callStatus',
            data: { groupCode: 555666777, active: false, memberCount: 0, mediaType: 'audio' },
        }),
    )
    client.handleSidecarMessage(
        JSON.stringify({
            event: 'group:callStatus',
            data: { groupCode: 555666777, active: false, memberCount: 0, mediaType: 'audio' },
        }),
    )

    const endedEvents = rec.all.filter((e) => e.event === 'addMessage')
    assert.equal(endedEvents.length, 1)
    assert.equal(rec.persisted.length, 1)
    const payload = endedEvents[0].payload as {
        roomId: number
        message: {
            system: boolean
            content: string
            timestamp: string
            date: string
            files: unknown[]
        }
    }
    assert.equal(payload.roomId, -555666777)
    assert.equal(payload.message.system, true)
    assert.equal(payload.message.content, '语音通话已结束')
    assert.match(payload.message.timestamp, /^\d{2}:\d{2}:\d{2}$/)
    assert.match(payload.message.date, /^\d{4}\/\d{2}\/\d{2}$/)
    assert.deepEqual(payload.message.files, [])

    client.handleSidecarMessage(
        JSON.stringify({
            event: 'auth:state',
            data: { loggedIn: true, uin: 10001 },
        }),
    )
    client.handleSidecarMessage(
        JSON.stringify({
            event: 'group:callStatus',
            data: { groupCode: 555666888, active: true, memberCount: 1, mediaType: 'audio' },
        }),
    )
    client.handleSidecarMessage(
        JSON.stringify({
            event: 'group:callStatuses',
            data: { statuses: [] },
        }),
    )

    const allEndedEvents = rec.all.filter((e) => e.event === 'addMessage')
    assert.equal(allEndedEvents.length, 2)
    assert.equal(rec.persisted.length, 2)
    assert.equal((allEndedEvents[1].payload as { roomId: number }).roomId, -555666888)
    client.stop()
})

test('relogin rejects while busy and clears auth state on success', async () => {
    const rec = makeRecorder()
    const fakeWs = new FakeWs()
    const fetchCalls: string[] = []
    const client = new VoiceSidecarClient(
        {
            enabled: true,
            controlUrl: 'http://sidecar:7890',
            wsUrl: 'ws://sidecar:7890/control/ws',
            secret: 'sec',
        },
        rec.emitter,
        {
            wsFactory: () => fakeWs as unknown as WebSocket,
            fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
                fetchCalls.push(`${init?.method || 'GET'} ${String(url)}`)
                return new Response(
                    JSON.stringify({ ok: true, loggedIn: false, qrBase64: 'fresh-qr-b64', restarting: false }),
                    {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' },
                    },
                )
            }) as typeof fetch,
        },
    )
    client.start()

    client.handleSidecarMessage(
        JSON.stringify({
            event: 'auth:state',
            data: { loggedIn: true, uin: 10001 },
        }),
    )
    assert.equal(client.getCachedStatus().ntqqLoggedIn, true)

    // While in a call, relogin must fail fast with call_busy without hitting HTTP.
    client.handleSidecarMessage(
        JSON.stringify({
            event: 'call:incoming',
            data: { callId: 'c-busy', peerUin: 20002, timestamp: 1 },
        }),
    )
    const busyRes = await client.relogin()
    assert.equal(busyRes.ok, false)
    assert.equal(busyRes.error, 'call_busy')
    assert.equal(fetchCalls.length, 0)

    // Back to idle -> relogin posts to /auth/relogin and broadcasts logged-out status.
    client.handleSidecarMessage(
        JSON.stringify({
            event: 'call:state',
            data: { callId: 'c-busy', state: 'idle', reason: 'ended' },
        }),
    )
    rec.all.length = 0
    const res = await client.relogin()
    assert.equal(res.ok, true)
    assert.equal(res.loggedIn, false)
    assert.equal(res.qrBase64, 'fresh-qr-b64')
    assert.equal(res.restarting, false)
    assert.ok(fetchCalls.some((c) => c.startsWith('POST ') && c.endsWith('/auth/relogin')))
    assert.equal(client.getCachedStatus().ntqqLoggedIn, false)
    assert.equal(client.getCachedStatus().selfUin, null)
    assert.ok(rec.all.some((e) => e.event === 'voice:status'))
    client.stop()
})
