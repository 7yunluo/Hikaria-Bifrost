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
    return {
        all,
        targeted,
        emitter: {
            emitToAll: (event: string, payload: unknown) => all.push({ event, payload }),
            emitToSocket: (socketId: string, event: string, payload: unknown) =>
                targeted.push({ socketId, event, payload }),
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
