import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import net from 'node:net'
import { VoiceStateMachine } from './stateMachine.mjs'
import { ControlWsServer } from './wsServer.mjs'

test('outgoing lifecycle transitions idle -> dialing -> connecting -> active -> ended -> idle', () => {
    const sm = new VoiceStateMachine({ dialTimeoutMs: 0 })
    const states = []
    sm.on('call:state', (e) => states.push(e.state))

    sm.updateAuth({ loggedIn: true, selfUin: 10001 })
    const dialRes = sm.startDial({ peerUin: 20002, mode: 'audio' })
    assert.equal(dialRes.ok, true)
    assert.equal(sm.state, 'dialing')

    assert.equal(sm.markConnecting('peer_ringing'), true)
    assert.equal(sm.state, 'connecting')

    assert.equal(sm.markActive('connected'), true)
    assert.equal(sm.state, 'active')
    assert.ok(sm.activeCall.connectedAt > 0)

    const hangupRes = sm.hangup(dialRes.callId, 'local_hangup')
    assert.equal(hangupRes.ok, true)
    assert.equal(sm.state, 'idle')
    assert.equal(sm.activeCall, null)
    assert.deepEqual(states, ['dialing', 'connecting', 'active', 'ended', 'idle'])
})

test('incoming lifecycle transitions idle -> ringing -> connecting -> active -> ended -> idle', () => {
    const sm = new VoiceStateMachine({ dialTimeoutMs: 0 })
    const states = []
    const incomingEvents = []
    sm.on('call:state', (e) => states.push(e.state))
    sm.on('call:incoming', (e) => incomingEvents.push(e))

    sm.updateAuth({ loggedIn: true, selfUin: 10001 })
    const inc = sm.handleIncoming({ callId: 'c-1', peerUin: 30003, peerName: 'Tester' })
    assert.equal(inc.ok, true)
    assert.equal(inc.busy, false)
    assert.equal(incomingEvents.length, 1)
    assert.equal(incomingEvents[0].peerUin, 30003)

    const acc = sm.acceptIncoming('c-1')
    assert.equal(acc.ok, true)
    assert.equal(sm.state, 'connecting')

    assert.equal(sm.markActive('connected'), true)
    assert.equal(sm.state, 'active')

    sm.endCall('peer_hangup')
    assert.equal(sm.state, 'idle')
    assert.deepEqual(states, ['ringing', 'connecting', 'active', 'ended', 'idle'])
})

test('dialing timeout triggers callback and cleans state back to idle', async () => {
    let timedOutCallId = null
    const sm = new VoiceStateMachine({
        dialTimeoutMs: 40,
        onDialTimeout: (id) => {
            timedOutCallId = id
        },
    })
    sm.updateAuth({ loggedIn: true, selfUin: 10001 })
    const dialRes = sm.startDial({ peerUin: 20002 })
    assert.equal(sm.state, 'dialing')

    await new Promise((resolve) => setTimeout(resolve, 90))
    assert.equal(timedOutCallId, dialRes.callId)
    assert.equal(sm.state, 'idle')
    assert.equal(sm.activeCall, null)
})

test('second incoming call while busy does not clobber activeCall', () => {
    const sm = new VoiceStateMachine({ dialTimeoutMs: 0 })
    const busyEvents = []
    sm.on('call:busy', (e) => busyEvents.push(e))

    sm.updateAuth({ loggedIn: true, selfUin: 10001 })
    sm.handleIncoming({ callId: 'c-1', peerUin: 30003 })
    sm.acceptIncoming('c-1')
    sm.markActive('connected')

    const second = sm.handleIncoming({ callId: 'c-2', peerUin: 40004 })
    assert.equal(second.ok, false)
    assert.equal(second.busy, true)
    assert.equal(busyEvents.length, 1)
    assert.equal(busyEvents[0].peerUin, 40004)
    assert.equal(sm.activeCall.callId, 'c-1')
    assert.equal(sm.activeCall.peerUin, 30003)
    assert.equal(sm.state, 'active')
})

test('unexpected AV window close resets state to idle and clears mute', () => {
    const sm = new VoiceStateMachine({ dialTimeoutMs: 0 })
    sm.updateAuth({ loggedIn: true, selfUin: 10001 })
    sm.startDial({ peerUin: 20002 })
    sm.markActive('connected')
    sm.setMuted(true)
    assert.equal(sm.muted, true)

    assert.equal(sm.resetOnWindowClosed('av_window_closed'), true)
    assert.equal(sm.state, 'idle')
    assert.equal(sm.activeCall, null)
    assert.equal(sm.muted, false)
})

function openRawWs(port, path, headers = {}) {
    return new Promise((resolve, reject) => {
        const key = crypto.randomBytes(16).toString('base64')
        const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
            const lines = [
                `GET ${path} HTTP/1.1`,
                `Host: 127.0.0.1:${port}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Key: ${key}`,
                'Sec-WebSocket-Version: 13',
                ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
                '',
                '',
            ]
            socket.write(lines.join('\r\n'))
        })
        let buf = Buffer.alloc(0)
        const onData = (chunk) => {
            buf = Buffer.concat([buf, chunk])
            const headerEnd = buf.indexOf('\r\n\r\n')
            if (headerEnd !== -1) {
                socket.off('data', onData)
                const head = buf.subarray(0, headerEnd).toString('utf8')
                const rest = buf.subarray(headerEnd + 4)
                resolve({ socket, head, rest })
            }
        }
        socket.on('data', onData)
        socket.on('error', reject)
    })
}

function readNextTextFrame(socket, initialBuf = Buffer.alloc(0)) {
    return new Promise((resolve, reject) => {
        let buf = initialBuf
        const parse = () => {
            if (buf.length < 2) return false
            let len = buf[1] & 0x7f
            let offset = 2
            if (len === 126) {
                if (buf.length < 4) return false
                len = buf.readUInt16BE(2)
                offset = 4
            }
            if (buf.length < offset + len) return false
            const text = buf.subarray(offset, offset + len).toString('utf8')
            resolve({ text, rest: buf.subarray(offset + len) })
            return true
        }
        if (parse()) return
        const onData = (chunk) => {
            buf = Buffer.concat([buf, chunk])
            if (parse()) {
                socket.off('data', onData)
            }
        }
        socket.on('data', onData)
        socket.on('error', reject)
    })
}

test('ControlWsServer rejects unauthorized upgrade with 401 and broadcasts events to authorized client', async () => {
    const server = http.createServer()
    const ws = new ControlWsServer({
        path: '/control/ws',
        verifyRequest: (req, url) =>
            req.headers['x-voice-secret'] === 'test-secret' || url.searchParams.get('secret') === 'test-secret',
    })
    ws.attach(server)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    try {
        const unauth = await openRawWs(port, '/control/ws')
        assert.match(unauth.head, /HTTP\/1\.1 401 Unauthorized/)
        unauth.socket.destroy()

        const auth = await openRawWs(port, '/control/ws', { 'X-Voice-Secret': 'test-secret' })
        assert.match(auth.head, /HTTP\/1\.1 101 Switching Protocols/)

        const msgPromise = readNextTextFrame(auth.socket, auth.rest)
        ws.broadcast('call:incoming', { callId: 'c-9', peerUin: 20002, timestamp: 123 })
        const frame = await msgPromise
        const parsed = JSON.parse(frame.text)
        assert.equal(parsed.event, 'call:incoming')
        assert.equal(parsed.data.callId, 'c-9')
        assert.equal(parsed.data.peerUin, 20002)

        auth.socket.destroy()
    } finally {
        ws.close()
        await new Promise((resolve) => server.close(resolve))
    }
})

test('ControlWsServer supports send, onConnect, onClose once, and attaching to multiple servers', async () => {
    const srvA = http.createServer()
    const srvB = http.createServer()
    let connectedCount = 0
    let closedCount = 0
    let lastClient = null

    const ws = new ControlWsServer({
        path: '/control/ws',
        verifyRequest: (req) => req.headers['x-voice-secret'] === 'test-secret',
        onConnect: (client) => {
            connectedCount += 1
            lastClient = client
            ws.send(client, 'welcome', { idx: connectedCount })
        },
        onClose: () => {
            closedCount += 1
        },
    })

    ws.attach(srvA)
    const timerRef = ws.heartbeatTimer
    ws.attach(srvB)
    assert.equal(ws.heartbeatTimer, timerRef)

    await new Promise((resolve) => srvA.listen(0, '127.0.0.1', resolve))
    await new Promise((resolve) => srvB.listen(0, '127.0.0.1', resolve))
    const portA = srvA.address().port
    const portB = srvB.address().port

    try {
        const c1 = await openRawWs(portA, '/control/ws', { 'X-Voice-Secret': 'test-secret' })
        const f1 = JSON.parse((await readNextTextFrame(c1.socket, c1.rest)).text)
        assert.equal(f1.event, 'welcome')
        assert.equal(f1.data.idx, 1)

        const c2 = await openRawWs(portB, '/control/ws', { 'X-Voice-Secret': 'test-secret' })
        const f2 = JSON.parse((await readNextTextFrame(c2.socket, c2.rest)).text)
        assert.equal(f2.event, 'welcome')
        assert.equal(f2.data.idx, 2)

        const targetedPromise = readNextTextFrame(c2.socket, Buffer.alloc(0))
        assert.equal(ws.send(lastClient, 'webrtc:answer', { callId: 'c-42', type: 'answer', sdp: 'v=0' }), true)
        const targeted = JSON.parse((await targetedPromise).text)
        assert.equal(targeted.event, 'webrtc:answer')
        assert.equal(targeted.data.callId, 'c-42')

        c1.socket.destroy()
        c2.socket.destroy()
        await new Promise((resolve) => setTimeout(resolve, 50))
        assert.equal(closedCount, 2)
    } finally {
        ws.close()
        assert.equal(closedCount, 2)
        await new Promise((resolve) => srvA.close(resolve))
        await new Promise((resolve) => srvB.close(resolve))
    }
})

test('ongoing group call status stays visible independently of local join and leave lifecycle', () => {
    const sm = new VoiceStateMachine({ dialTimeoutMs: 0, groupJoinTimeoutMs: 0 })
    const groupEvents = []
    const participantEvents = []
    sm.on('group:callStatus', (e) => groupEvents.push(e))
    sm.on('call:participants', (e) => participantEvents.push(e))

    sm.updateAuth({ loggedIn: true, selfUin: 10001 })
    assert.equal(sm.state, 'idle')

    sm.updateGroupCallStatus({
        groupCode: 555666777,
        active: true,
        memberCount: 2,
        mediaType: 'audio',
        participantsPreview: [{ uin: 20002 }, { uin: 30003 }],
    })
    assert.equal(sm.getGroupCallStatuses().length, 1)
    assert.equal(sm.getGroupCallStatuses()[0].memberCount, 2)
    assert.equal(sm.state, 'idle')

    const joinRes = sm.startGroupJoin({ groupCode: 555666777, groupName: 'Sample Group' })
    assert.equal(joinRes.ok, true)
    assert.equal(sm.state, 'connecting')
    assert.equal(sm.activeCall.callType, 'group')
    assert.equal(sm.markActive('group_room_joined'), true)
    assert.equal(sm.state, 'active')

    sm.updateParticipants(
        [
            { uin: 10001, name: 'Self', muted: false, speaking: true, isSelf: true },
            { uin: 20002, name: 'Member A', muted: true, speaking: false, isSelf: false },
        ],
        555666777,
    )
    assert.equal(participantEvents.length, 1)
    assert.equal(participantEvents[0].participants.length, 2)

    const leaveRes = sm.leaveGroup(joinRes.callId, 'local_leave')
    assert.equal(leaveRes.ok, true)
    assert.equal(sm.state, 'idle')
    assert.equal(sm.activeCall, null)

    // Ongoing group call remains listed so the user can rejoin as long as other members are still inside.
    assert.equal(sm.getGroupCallStatuses().length, 1)
    assert.equal(sm.getGroupCallStatuses()[0].groupCode, 555666777)
    assert.equal(sm.getGroupCallStatuses()[0].memberCount, 2)

    // Rejoining succeeds cleanly.
    const rejoinRes = sm.startGroupJoin({ groupCode: 555666777, groupName: 'Sample Group' })
    assert.equal(rejoinRes.ok, true)
    assert.equal(sm.leaveGroup(rejoinRes.callId, 'local_leave').ok, true)

    // Only clearing memberCount to 0 removes the ongoing group call entry.
    sm.updateGroupCallStatus({ groupCode: 555666777, active: false, memberCount: 0, mediaType: 'audio' })
    assert.equal(sm.getGroupCallStatuses().length, 0)
    assert.equal(groupEvents.length, 2)

    // Logout also clears ongoing statuses.
    sm.updateGroupCallStatus({ groupCode: 888999000, active: true, memberCount: 1 })
    assert.equal(sm.getGroupCallStatuses().length, 1)
    sm.updateAuth({ loggedIn: false })
    assert.equal(sm.getGroupCallStatuses().length, 0)
})
