import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { VoiceStateMachine } from './stateMachine.mjs'
import { ControlWsServer } from './wsServer.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

const CONTROL_PORT = Number(process.env.CONTROL_PORT || 7890)
const HOOK_PORT = Number(process.env.HOOK_PORT || 7891)
const HOOK_BASE_URL = `http://127.0.0.1:${HOOK_PORT}`
const WEBRTC_GATEWAY_PORT = Number(process.env.WEBRTC_GATEWAY_PORT || 7892)
const GATEWAY_BASE_URL = `http://127.0.0.1:${WEBRTC_GATEWAY_PORT}`
const ENABLE_TEST_UI = process.env.ENABLE_TEST_UI === 'true'
const TEST_UI_PORT = Number(process.env.TEST_UI_PORT || 7893)
const TLS_CERT_PATH = process.env.TLS_CERT_PATH || '/tmp/voice-tls/cert.pem'
const TLS_KEY_PATH = process.env.TLS_KEY_PATH || '/tmp/voice-tls/key.pem'
const TEST_UI_DIR = process.env.TEST_UI_DIR || path.resolve(__dirname, '../voice-test-ui')
const SECRET = process.env.VOICE_SIDECAR_SECRET || ''
const ENABLE_DEBUG_PROBE = process.env.ENABLE_DEBUG_PROBE === 'true'
const MAX_BODY_BYTES = 1024 * 1024
const DISCONNECT_HANGUP_MS = 15_000

const STATIC_ASSETS = new Map([
    ['/test/', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
    ['/test/index.html', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
    ['/test/app.js', { file: 'app.js', contentType: 'application/javascript; charset=utf-8' }],
    ['/test/style.css', { file: 'style.css', contentType: 'text/css; charset=utf-8' }],
])

if (!SECRET) {
    console.warn('[control] WARNING: VOICE_SIDECAR_SECRET is empty; all requests will be rejected with 401')
}

function timingSafeEqualsString(a, b) {
    const bufA = Buffer.from(a, 'utf8')
    const bufB = Buffer.from(b, 'utf8')
    if (bufA.length !== bufB.length) {
        return false
    }
    return crypto.timingSafeEqual(bufA, bufB)
}

function extractSecret(req, parsedUrl) {
    const headerVal = req.headers['x-voice-secret']
    if (typeof headerVal === 'string' && headerVal.length > 0) {
        return headerVal
    }
    const authHeader = req.headers.authorization
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        return authHeader.slice(7).trim()
    }
    if (parsedUrl) {
        const querySecret = parsedUrl.searchParams.get('secret')
        if (querySecret) {
            return querySecret
        }
    }
    return ''
}

function isAuthorized(req, parsedUrl = null) {
    if (!SECRET) {
        return false
    }
    const provided = extractSecret(req, parsedUrl)
    if (!provided) {
        return false
    }
    return timingSafeEqualsString(provided, SECRET)
}

function isLoopbackAddress(remoteAddress) {
    return remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1'
}

function sendJson(res, statusCode, payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
    })
    res.end(body)
}

async function readJsonBody(req) {
    const chunks = []
    let total = 0
    for await (const chunk of req) {
        total += chunk.length
        if (total > MAX_BODY_BYTES) {
            throw new Error('body_too_large')
        }
        chunks.push(chunk)
    }
    if (total === 0) {
        return {}
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function callJsonService(baseUrl, label, method, reqPath, body = undefined, timeoutMs = 8000) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
        const headers = {
            'X-Voice-Secret': SECRET,
        }
        const init = {
            method,
            headers,
            signal: controller.signal,
        }
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json'
            init.body = JSON.stringify(body)
        }
        const response = await fetch(`${baseUrl}${reqPath}`, init)
        const text = await response.text()
        let parsed
        try {
            parsed = text ? JSON.parse(text) : {}
        } catch {
            parsed = { raw: text }
        }
        return { ok: response.ok, status: response.status, data: parsed }
    } catch (error) {
        return {
            ok: false,
            status: 503,
            data: { ok: false, error: `${label}_unreachable:${error?.message || 'unknown'}` },
        }
    } finally {
        clearTimeout(timer)
    }
}

function callHook(method, reqPath, body = undefined, timeoutMs = 8000) {
    return callJsonService(HOOK_BASE_URL, 'hook', method, reqPath, body, timeoutMs)
}

function callGateway(method, reqPath, body = undefined, timeoutMs = 8000) {
    return callJsonService(GATEWAY_BASE_URL, 'gateway', method, reqPath, body, timeoutMs)
}

async function setPulseMicMute(muted) {
    await execFileAsync('pactl', ['set-sink-mute', 'qq_in', muted ? '1' : '0'], { timeout: 3000 })
}

let lastHookHeartbeatAt = 0
let mediaOwnerClient = null
let disconnectWatchdogTimer = null
const pendingClientIceByCallId = new Map()
const readyMediaCallIds = new Set()

function clearDisconnectWatchdog() {
    if (disconnectWatchdogTimer) {
        clearTimeout(disconnectWatchdogTimer)
        disconnectWatchdogTimer = null
    }
}

function closeMediaSession(callId = '') {
    clearDisconnectWatchdog()
    mediaOwnerClient = null
    if (callId) {
        pendingClientIceByCallId.delete(callId)
        readyMediaCallIds.delete(callId)
    } else {
        pendingClientIceByCallId.clear()
        readyMediaCallIds.clear()
    }
    callGateway('POST', '/session/close', { callId: callId || '' }, 3000).catch(() => {})
}

function queueClientIce(callId, candidate) {
    const queue = pendingClientIceByCallId.get(callId) || []
    if (queue.length >= 256) {
        queue.shift()
    }
    queue.push(candidate)
    pendingClientIceByCallId.set(callId, queue)
}

function flushClientIce(callId) {
    const queue = pendingClientIceByCallId.get(callId)
    pendingClientIceByCallId.delete(callId)
    if (!queue || queue.length === 0) return
    for (const candidate of queue) {
        callGateway('POST', '/session/ice', { callId, candidate }, 4000).catch(() => {})
    }
}

function isCallActiveForMedia(state) {
    return state === 'dialing' || state === 'connecting' || state === 'active'
}

const sm = new VoiceStateMachine({
    dialTimeoutMs: 60_000,
    groupJoinTimeoutMs: 30_000,
    onDialTimeout: async (callId, isGroup = false) => {
        console.log(`[control] timeout for callId=${callId} isGroup=${isGroup}, cleaning up`)
        closeMediaSession(callId)
        if (isGroup) {
            await callHook('POST', '/hook/group/leave', { callId, reason: 'group_join_timeout' })
        } else {
            await callHook('POST', '/hook/hangup', { callId, reason: 'dial_timeout' })
        }
        setPulseMicMute(false).catch(() => {})
    },
})

async function handleClientWsMessage(client, raw) {
    let msg
    try {
        msg = JSON.parse(raw)
    } catch {
        return
    }
    const type = msg?.type
    if (type === 'ping') {
        wsServer.send(client, 'pong', { ts: Date.now() })
        return
    }

    if (type === 'webrtc:offer') {
        const activeCall = sm.activeCall
        const reqCallId = msg?.callId || ''
        if (!isCallActiveForMedia(sm.state) || !activeCall || (reqCallId && reqCallId !== activeCall.callId)) {
            wsServer.send(client, 'webrtc:error', { callId: reqCallId, error: 'no_active_call' })
            return
        }
        if (mediaOwnerClient && mediaOwnerClient !== client) {
            wsServer.send(client, 'webrtc:error', { callId: reqCallId, error: 'media_owner_busy' })
            return
        }
        if (typeof msg?.sdp !== 'string' || !msg.sdp.trim()) {
            wsServer.send(client, 'webrtc:error', { callId: activeCall.callId, error: 'missing_sdp' })
            return
        }
        clearDisconnectWatchdog()
        mediaOwnerClient = client
        readyMediaCallIds.delete(activeCall.callId)
        pendingClientIceByCallId.delete(activeCall.callId)
        const gwRes = await callGateway(
            'POST',
            '/session/offer',
            { callId: activeCall.callId, sdp: msg.sdp },
            10_000,
        )
        if (!gwRes.ok || !gwRes.data?.sdp) {
            readyMediaCallIds.delete(activeCall.callId)
            pendingClientIceByCallId.delete(activeCall.callId)
            if (mediaOwnerClient === client) {
                mediaOwnerClient = null
            }
            wsServer.send(client, 'webrtc:error', {
                callId: activeCall.callId,
                error: gwRes.data?.error || 'gateway_offer_failed',
            })
            return
        }
        if (
            !isCallActiveForMedia(sm.state) ||
            sm.activeCall?.callId !== activeCall.callId ||
            mediaOwnerClient !== client
        ) {
            readyMediaCallIds.delete(activeCall.callId)
            pendingClientIceByCallId.delete(activeCall.callId)
            callGateway('POST', '/session/close', { callId: activeCall.callId }, 3000).catch(() => {})
            return
        }
        readyMediaCallIds.add(activeCall.callId)
        wsServer.send(client, 'webrtc:answer', {
            callId: activeCall.callId,
            type: 'answer',
            sdp: gwRes.data.sdp,
        })
        flushClientIce(activeCall.callId)
        return
    }

    if (type === 'webrtc:ice') {
        if (!msg?.candidate) {
            return
        }
        const callId = msg.callId || sm.activeCall?.callId || ''
        if (!mediaOwnerClient || client !== mediaOwnerClient || !sm.activeCall || callId !== sm.activeCall.callId) {
            wsServer.send(client, 'webrtc:error', { callId, error: 'media_owner_required' })
            return
        }
        if (!readyMediaCallIds.has(callId)) {
            queueClientIce(callId, msg.candidate)
            return
        }
        callGateway('POST', '/session/ice', { callId, candidate: msg.candidate }, 4000).catch(() => {})
        return
    }

    if (type === 'webrtc:close') {
        const callId = msg.callId || ''
        if (mediaOwnerClient && client !== mediaOwnerClient) {
            return
        }
        if (client === mediaOwnerClient) {
            clearDisconnectWatchdog()
            mediaOwnerClient = null
        }
        if (callId) {
            pendingClientIceByCallId.delete(callId)
            readyMediaCallIds.delete(callId)
        } else {
            pendingClientIceByCallId.clear()
            readyMediaCallIds.clear()
        }
        callGateway('POST', '/session/close', { callId }, 3000).catch(() => {})
    }
}

const wsServer = new ControlWsServer({
    path: '/control/ws',
    verifyRequest: (req, parsedUrl) => isAuthorized(req, parsedUrl),
    onConnect: (client) => {
        const authPayload = { loggedIn: sm.ntqqLoggedIn }
        if (sm.selfUin != null) {
            authPayload.uin = sm.selfUin
        }
        if (sm.qrBase64) {
            authPayload.qrBase64 = sm.qrBase64
        }
        wsServer.send(client, 'auth:state', authPayload)

        const activeCall = sm.activeCall
        wsServer.send(client, 'call:state', {
            callId: activeCall?.callId || '',
            callType: activeCall?.callType || 'c2c',
            peerUin: activeCall?.peerUin || 0,
            peerName: activeCall?.peerName || undefined,
            groupCode: activeCall?.groupCode || 0,
            groupName: activeCall?.groupName || undefined,
            state: sm.state,
            muted: sm.muted,
            reason: 'sync',
        })
        wsServer.send(client, 'group:callStatuses', {
            statuses: sm.getGroupCallStatuses(),
        })
        if (activeCall?.callType === 'group' && Array.isArray(activeCall.participants)) {
            wsServer.send(client, 'call:participants', {
                callId: activeCall.callId,
                groupCode: activeCall.groupCode || 0,
                participants: activeCall.participants,
            })
        }
    },
    onClose: (client) => {
        if (client !== mediaOwnerClient) {
            return
        }
        mediaOwnerClient = null
        if (!isCallActiveForMedia(sm.state) || !sm.activeCall) {
            return
        }
        const activeCallId = sm.activeCall.callId
        const isGroupCall = sm.activeCall.callType === 'group'
        console.log(`[control] media owner disconnected during callId=${activeCallId} isGroup=${isGroupCall}; closing media pipes`)
        callGateway('POST', '/session/close', { callId: activeCallId }, 3000).catch(() => {})
        clearDisconnectWatchdog()
        disconnectWatchdogTimer = setTimeout(async () => {
            disconnectWatchdogTimer = null
            if (mediaOwnerClient || !isCallActiveForMedia(sm.state) || sm.activeCall?.callId !== activeCallId) {
                return
            }
            console.log(`[control] disconnect watchdog expired for callId=${activeCallId} isGroup=${isGroupCall}; auto-leaving/hanging up`)
            if (isGroupCall) {
                await callHook('POST', '/hook/group/leave', { callId: activeCallId, reason: 'client_disconnected' })
                sm.leaveGroup(activeCallId, 'client_disconnected')
            } else {
                await callHook('POST', '/hook/hangup', { callId: activeCallId, reason: 'client_disconnected' })
                sm.hangup(activeCallId, 'client_disconnected')
            }
            setPulseMicMute(false).catch(() => {})
        }, DISCONNECT_HANGUP_MS)
        if (typeof disconnectWatchdogTimer.unref === 'function') {
            disconnectWatchdogTimer.unref()
        }
    },
    onMessage: (client, raw) => {
        handleClientWsMessage(client, raw).catch(() => {})
    },
})

sm.on('auth:state', (payload) => {
    wsServer.broadcast('auth:state', payload)
})

sm.on('call:incoming', (payload) => {
    wsServer.broadcast('call:incoming', payload)
})

sm.on('call:state', (payload) => {
    wsServer.broadcast('call:state', payload)
    if (payload.state === 'ended') {
        closeMediaSession(payload.callId)
    }
})

sm.on('call:busy', (payload) => {
    console.log(`[control] ignoring busy incoming call from peerUin=${payload.peerUin} active=${payload.activeCallId}`)
    wsServer.broadcast('call:busy', payload)
})

sm.on('group:callStatus', (payload) => {
    wsServer.broadcast('group:callStatus', payload)
})

sm.on('group:callStatuses', (payload) => {
    wsServer.broadcast('group:callStatuses', payload)
})

sm.on('call:participants', (payload) => {
    wsServer.broadcast('call:participants', payload)
})

function handleHookEvent(body) {
    lastHookHeartbeatAt = Date.now()
    sm.setHookConnected(true)

    const type = body?.type
    const data = body?.data || {}

    switch (type) {
        case 'hook:heartbeat':
        case 'auth:state':
            sm.updateAuth({
                loggedIn: typeof data.loggedIn === 'boolean' ? data.loggedIn : undefined,
                selfUin: data.selfUin !== undefined ? data.selfUin : undefined,
                selfUid: data.selfUid !== undefined ? data.selfUid : undefined,
                qrBase64: data.qrBase64 !== undefined ? data.qrBase64 : undefined,
            })
            break
        case 'call:incoming':
            sm.handleIncoming({
                callId: data.callId || null,
                peerUin: data.peerUin || 0,
                peerUid: data.peerUid || null,
                peerName: data.peerName || null,
                mode: data.mode || 'audio',
            })
            break
        case 'call:connecting':
            sm.markConnecting(data.reason || 'hook_connecting')
            break
        case 'call:active':
            sm.markActive(data.reason || 'hook_active')
            break
        case 'call:ended':
            if (sm.endCall(data.reason || 'hook_ended')) {
                setPulseMicMute(false).catch(() => {})
            }
            break
        case 'call:windowClosed':
            if (sm.resetOnWindowClosed(data.reason || 'av_window_closed')) {
                setPulseMicMute(false).catch(() => {})
            }
            break
        case 'group:callStatus':
            sm.updateGroupCallStatus(data)
            break
        case 'group:callStatuses':
            sm.syncGroupCallStatuses(data.statuses)
            break
        case 'call:participants':
            sm.updateParticipants(data.participants, data.groupCode)
            break
        default:
            break
    }
}

function handleGatewayEvent(body) {
    const type = body?.type
    const data = body?.data || {}

    if (type === 'webrtc:ice') {
        if (mediaOwnerClient) {
            wsServer.send(mediaOwnerClient, 'webrtc:ice', data)
        } else {
            wsServer.broadcast('webrtc:ice', data)
        }
        return
    }
    if (type === 'webrtc:state') {
        wsServer.broadcast('webrtc:state', data)
    }
}

function serveStaticAsset(res, asset) {
    const filePath = path.join(TEST_UI_DIR, asset.file)
    try {
        const content = fs.readFileSync(filePath)
        res.writeHead(200, {
            'Content-Type': asset.contentType,
            'Content-Length': content.length,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
        })
        res.end(content)
    } catch {
        sendJson(res, 404, { ok: false, error: 'asset_not_found' })
    }
}

setInterval(() => {
    const alive = lastHookHeartbeatAt > 0 && Date.now() - lastHookHeartbeatAt < 15_000
    sm.setHookConnected(alive)
}, 5000).unref()

async function requestHandler(req, res) {
    let parsedUrl
    try {
        parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
        sendJson(res, 400, { ok: false, error: 'invalid_url' })
        return
    }

    const pathname = parsedUrl.pathname
    const method = req.method || 'GET'

    if (pathname === '/internal/hook-event' && method === 'POST') {
        if (!isLoopbackAddress(req.socket.remoteAddress) || !isAuthorized(req, parsedUrl)) {
            sendJson(res, 401, { ok: false, error: 'unauthorized' })
            return
        }
        try {
            const body = await readJsonBody(req)
            handleHookEvent(body)
            sendJson(res, 200, { ok: true })
        } catch (error) {
            sendJson(res, 400, { ok: false, error: error?.message || 'bad_request' })
        }
        return
    }

    if (pathname === '/internal/gateway-event' && method === 'POST') {
        if (!isLoopbackAddress(req.socket.remoteAddress) || !isAuthorized(req, parsedUrl)) {
            sendJson(res, 401, { ok: false, error: 'unauthorized' })
            return
        }
        try {
            const body = await readJsonBody(req)
            handleGatewayEvent(body)
            sendJson(res, 200, { ok: true })
        } catch (error) {
            sendJson(res, 400, { ok: false, error: error?.message || 'bad_request' })
        }
        return
    }

    if (ENABLE_TEST_UI && (method === 'GET' || method === 'HEAD')) {
        if (pathname === '/test') {
            res.writeHead(302, { Location: '/test/', 'Cache-Control': 'no-store' })
            res.end()
            return
        }
        const asset = STATIC_ASSETS.get(pathname)
        if (asset) {
            serveStaticAsset(res, asset)
            return
        }
    }

    if (!isAuthorized(req, parsedUrl)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' })
        return
    }

    try {
        if (pathname === '/health' && method === 'GET') {
            const snapshot = sm.getSnapshot()
            const gwRes = await callGateway('GET', '/health', undefined, 1500)
            const webrtc = gwRes.ok
                ? {
                      gatewayConnected: true,
                      hasSession: Boolean(gwRes.data?.hasSession),
                      callId: gwRes.data?.callId || undefined,
                      iceState: gwRes.data?.iceState || 'idle',
                      connState: gwRes.data?.connState || 'idle',
                      txPackets: gwRes.data?.txPackets ?? 0,
                      rxPackets: gwRes.data?.rxPackets ?? 0,
                      rxLost: gwRes.data?.rxLost ?? 0,
                      uplinkDrops: gwRes.data?.uplinkDrops ?? 0,
                      parecAlive: Boolean(gwRes.data?.parecAlive),
                      pacatAlive: Boolean(gwRes.data?.pacatAlive),
                  }
                : {
                      gatewayConnected: false,
                      hasSession: false,
                      iceState: 'unavailable',
                      connState: 'unavailable',
                      parecAlive: false,
                      pacatAlive: false,
                  }
            sendJson(res, 200, { ok: true, ...snapshot, webrtc })
            return
        }

        if (pathname === '/webrtc/ice-servers' && method === 'GET') {
            const gwRes = await callGateway('GET', '/ice-servers', undefined, 3000)
            if (gwRes.ok && Array.isArray(gwRes.data?.iceServers)) {
                gwRes.data.iceServers = gwRes.data.iceServers.map((s) => {
                    if (s?.username || s?.credential) {
                        return s
                    }
                    const { credentialType, username, credential, ...rest } = s || {}
                    return rest
                })
            }
            sendJson(res, gwRes.status, gwRes.data)
            return
        }

        if (pathname === '/auth/qr' && method === 'GET') {
            if (sm.ntqqLoggedIn) {
                sendJson(res, 200, { ok: true, loggedIn: true })
                return
            }
            const refresh =
                parsedUrl.searchParams.get('refresh') === '1' ||
                parsedUrl.searchParams.get('refresh') === 'true'
            if (refresh) {
                sm.updateAuth({ loggedIn: false, qrBase64: null })
            }
            const hookPath = refresh ? '/hook/qr?refresh=1' : '/hook/qr'
            const hookRes = await callHook('GET', hookPath, undefined, 7000)
            if (!hookRes.ok) {
                sendJson(res, hookRes.status, {
                    ok: false,
                    loggedIn: false,
                    qrBase64: refresh ? undefined : sm.qrBase64 || undefined,
                    error: hookRes.data?.error || 'qr_unavailable',
                })
                return
            }
            if (hookRes.data?.loggedIn) {
                sm.updateAuth({ loggedIn: true, qrBase64: null })
                sendJson(res, 200, { ok: true, loggedIn: true })
                return
            }
            const qrBase64 = hookRes.data?.qrBase64 || (refresh ? undefined : sm.qrBase64 || undefined)
            if (hookRes.data?.qrBase64) {
                sm.updateAuth({ loggedIn: false, qrBase64: hookRes.data.qrBase64 })
            }
            if (!qrBase64) {
                sendJson(res, 503, {
                    ok: false,
                    loggedIn: false,
                    error: hookRes.data?.error || 'qr_unavailable',
                })
                return
            }
            sendJson(res, 200, {
                ok: true,
                loggedIn: false,
                qrBase64,
            })
            return
        }

        if (pathname === '/auth/relogin' && method === 'POST') {
            if (sm.state !== 'idle') {
                sendJson(res, 409, { ok: false, error: 'call_busy', state: sm.state })
                return
            }
            const hookRes = await callHook('POST', '/hook/relogin', {}, 12_000)
            if (!hookRes.ok || hookRes.data?.ok === false) {
                sendJson(res, hookRes.status >= 400 ? hookRes.status : 502, {
                    ok: false,
                    error: hookRes.data?.error || 'relogin_failed',
                })
                return
            }
            const qrBase64 = typeof hookRes.data?.qrBase64 === 'string' ? hookRes.data.qrBase64 : undefined
            const restarting = Boolean(hookRes.data?.restarting)
            sm.updateAuth({
                loggedIn: false,
                selfUin: null,
                selfUid: null,
                qrBase64: qrBase64 || null,
            })
            sendJson(res, 200, {
                ok: true,
                loggedIn: false,
                qrBase64,
                restarting,
            })
            return
        }

        if (pathname === '/call/dial' && method === 'POST') {
            const body = await readJsonBody(req)
            const peerUin = Number(body?.peerUin)
            const mode = body?.mode || 'audio'
            if (!Number.isInteger(peerUin) || peerUin <= 0) {
                sendJson(res, 400, { ok: false, error: 'invalid_peer_uin' })
                return
            }
            const startRes = sm.startDial({ peerUin, mode })
            if (!startRes.ok) {
                sendJson(res, 409, startRes)
                return
            }
            setPulseMicMute(false).catch(() => {})
            const hookRes = await callHook('POST', '/hook/dial', {
                callId: startRes.callId,
                peerUin,
                mode,
            })
            if (!hookRes.ok || hookRes.data?.ok === false) {
                sm.endCall('dial_failed')
                sendJson(res, hookRes.status >= 400 ? hookRes.status : 502, {
                    ok: false,
                    error: hookRes.data?.error || 'hook_dial_failed',
                })
                return
            }
            sendJson(res, 200, { ok: true, callId: startRes.callId })
            return
        }

        if (pathname === '/call/accept' && method === 'POST') {
            const body = await readJsonBody(req)
            const callId = body?.callId
            const acceptRes = sm.acceptIncoming(callId)
            if (!acceptRes.ok) {
                sendJson(res, 409, acceptRes)
                return
            }
            setPulseMicMute(false).catch(() => {})
            const hookRes = await callHook('POST', '/hook/accept', { callId: acceptRes.callId })
            if (!hookRes.ok || hookRes.data?.ok === false) {
                sm.endCall('accept_failed')
                sendJson(res, hookRes.status >= 400 ? hookRes.status : 502, {
                    ok: false,
                    error: hookRes.data?.error || 'hook_accept_failed',
                })
                return
            }
            sendJson(res, 200, { ok: true, callId: acceptRes.callId })
            return
        }

        if (pathname === '/call/reject' && method === 'POST') {
            const body = await readJsonBody(req)
            const callId = body?.callId
            const hookRes = await callHook('POST', '/hook/reject', { callId })
            const rejectRes = sm.rejectIncoming(callId, 'local_reject')
            if (!hookRes.ok || hookRes.data?.ok === false) {
                sendJson(res, hookRes.status >= 400 ? hookRes.status : 502, {
                    ok: false,
                    error: hookRes.data?.error || 'hook_reject_failed',
                    stateReset: rejectRes.ok,
                })
                return
            }
            sendJson(res, 200, { ok: true, callId: rejectRes.callId || callId })
            return
        }

        if (pathname === '/call/hangup' && method === 'POST') {
            const body = await readJsonBody(req)
            const callId = body?.callId
            const isGroup = sm.activeCall?.callType === 'group'
            const hookRes = await callHook('POST', isGroup ? '/hook/group/leave' : '/hook/hangup', { callId })
            if (isGroup) {
                sm.leaveGroup(callId, 'local_leave')
            } else {
                sm.hangup(callId, 'local_hangup')
            }
            closeMediaSession(callId)
            await setPulseMicMute(false).catch(() => {})
            if (!hookRes.ok || hookRes.data?.ok === false) {
                sendJson(res, hookRes.status >= 400 ? hookRes.status : 502, {
                    ok: false,
                    error: hookRes.data?.error || 'hook_hangup_failed',
                    stateReset: true,
                })
                return
            }
            sendJson(res, 200, { ok: true })
            return
        }

        if (pathname === '/call/group/statuses' && method === 'GET') {
            if (sm.hookConnected) {
                const hookRes = await callHook('GET', '/hook/group/statuses', undefined, 5000)
                if (hookRes.ok && Array.isArray(hookRes.data?.statuses)) {
                    sm.syncGroupCallStatuses(hookRes.data.statuses)
                }
            }
            sendJson(res, 200, { ok: true, statuses: sm.getGroupCallStatuses() })
            return
        }

        if (pathname === '/call/group/join' && method === 'POST') {
            const body = await readJsonBody(req)
            const groupCode = Number(body?.groupCode)
            const groupName = typeof body?.groupName === 'string' && body.groupName.trim() ? body.groupName.trim() : null
            const mode = body?.mode || 'audio'
            if (!Number.isInteger(groupCode) || groupCode <= 0) {
                sendJson(res, 400, { ok: false, error: 'invalid_group_code' })
                return
            }
            const startRes = sm.startGroupJoin({ groupCode, groupName, mode })
            if (!startRes.ok) {
                sendJson(res, 409, startRes)
                return
            }
            setPulseMicMute(false).catch(() => {})
            const hookRes = await callHook(
                'POST',
                '/hook/group/join',
                { callId: startRes.callId, groupCode, groupName, mode },
                15_000,
            )
            if (!hookRes.ok || hookRes.data?.ok === false) {
                sm.endCall('group_join_failed')
                sendJson(res, hookRes.status >= 400 ? hookRes.status : 502, {
                    ok: false,
                    error: hookRes.data?.error || 'hook_group_join_failed',
                })
                return
            }
            sendJson(res, 200, { ok: true, callId: startRes.callId, groupCode, isOngoing: Boolean(hookRes.data?.isOngoing) })
            return
        }

        if (pathname === '/call/group/leave' && method === 'POST') {
            const body = await readJsonBody(req)
            const callId = body?.callId
            const hookRes = await callHook('POST', '/hook/group/leave', { callId })
            sm.leaveGroup(callId, 'local_leave')
            closeMediaSession(callId)
            await setPulseMicMute(false).catch(() => {})
            if (!hookRes.ok || hookRes.data?.ok === false) {
                sendJson(res, hookRes.status >= 400 ? hookRes.status : 502, {
                    ok: false,
                    error: hookRes.data?.error || 'hook_group_leave_failed',
                    stateReset: true,
                })
                return
            }
            sendJson(res, 200, { ok: true })
            return
        }

        if (pathname === '/call/mute' && method === 'POST') {
            const body = await readJsonBody(req)
            const muted = Boolean(body?.muted)
            await setPulseMicMute(muted)
            sm.setMuted(muted)
            callHook('POST', '/hook/mute', { muted }).catch(() => {})
            sendJson(res, 200, { ok: true, muted })
            return
        }

        if (ENABLE_DEBUG_PROBE) {
            if (pathname === '/debug/hook-state' && method === 'GET') {
                const hookRes = await callHook('GET', '/hook/state')
                sendJson(res, hookRes.status, hookRes.data)
                return
            }
            if (pathname === '/debug/ipc-log' && method === 'GET') {
                const hookRes = await callHook('GET', `/hook/ipc-log${parsedUrl.search}`)
                sendJson(res, hookRes.status, hookRes.data)
                return
            }
            if (pathname === '/debug/capture-all' && method === 'POST') {
                const body = await readJsonBody(req)
                const hookRes = await callHook('POST', '/hook/capture-all', body)
                sendJson(res, hookRes.status, hookRes.data)
                return
            }
            if (pathname === '/debug/eval' && method === 'POST') {
                const body = await readJsonBody(req)
                const hookRes = await callHook('POST', '/hook/eval', body, 15_000)
                sendJson(res, hookRes.status, hookRes.data)
                return
            }
            if (pathname.startsWith('/debug/buddy/') && method === 'GET') {
                const target = pathname.slice('/debug/buddy/'.length)
                const hookRes = await callHook('GET', `/hook/buddy/${target}`)
                sendJson(res, hookRes.status, hookRes.data)
                return
            }
            if (pathname === '/debug/dial-ready' && method === 'GET') {
                const hookRes = await callHook('GET', `/hook/check-dial-ready${parsedUrl.search}`, undefined, 15_000)
                sendJson(res, hookRes.status, hookRes.data)
                return
            }
        }

        sendJson(res, 404, { ok: false, error: 'not_found' })
    } catch (error) {
        sendJson(res, 500, { ok: false, error: error?.message || 'internal_error' })
    }
}

const server = http.createServer(requestHandler)
wsServer.attach(server)

let httpsServer = null
if (ENABLE_TEST_UI) {
    if (fs.existsSync(TLS_CERT_PATH) && fs.existsSync(TLS_KEY_PATH)) {
        try {
            const tlsOptions = {
                cert: fs.readFileSync(TLS_CERT_PATH),
                key: fs.readFileSync(TLS_KEY_PATH),
            }
            httpsServer = https.createServer(tlsOptions, requestHandler)
            wsServer.attach(httpsServer)
            httpsServer.listen(TEST_UI_PORT, '0.0.0.0', () => {
                console.log(`[control] HTTPS test UI listening on https://0.0.0.0:${TEST_UI_PORT}/test/`)
            })
        } catch (err) {
            console.error('[control] failed to start HTTPS test UI:', err?.message)
        }
    } else {
        console.warn(`[control] ENABLE_TEST_UI=true but TLS cert/key missing (${TLS_CERT_PATH}, ${TLS_KEY_PATH})`)
    }
}

server.listen(CONTROL_PORT, '0.0.0.0', () => {
    console.log(
        `[control] listening on http://0.0.0.0:${CONTROL_PORT} (hook=${HOOK_BASE_URL}, gateway=${GATEWAY_BASE_URL}, testUi=${ENABLE_TEST_UI}, debugProbe=${ENABLE_DEBUG_PROBE})`,
    )
})

function shutdown() {
    clearDisconnectWatchdog()
    wsServer.close()
    let remaining = httpsServer ? 2 : 1
    const done = () => {
        remaining -= 1
        if (remaining <= 0) {
            process.exit(0)
        }
    }
    server.close(done)
    if (httpsServer) {
        httpsServer.close(done)
    }
    setTimeout(() => process.exit(0), 2000).unref()
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
