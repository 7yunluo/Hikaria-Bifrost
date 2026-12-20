;(() => {
    const SESSION_SECRET_KEY = 'hikaria_voice_test_secret'
    const STORAGE_PEER_KEY = 'hikaria_voice_test_peer_uin'
    const MAX_LOG_LINES = 60

    const els = {
        overallBadge: document.getElementById('overallBadge'),
        secretInput: document.getElementById('secretInput'),
        connectBtn: document.getElementById('connectBtn'),
        disconnectBtn: document.getElementById('disconnectBtn'),
        wsState: document.getElementById('wsState'),
        authState: document.getElementById('authState'),
        hookState: document.getElementById('hookState'),
        gwState: document.getElementById('gwState'),
        qrCard: document.getElementById('qrCard'),
        qrImg: document.getElementById('qrImg'),
        qrHint: document.getElementById('qrHint'),
        refreshQrBtn: document.getElementById('refreshQrBtn'),
        incomingCard: document.getElementById('incomingCard'),
        incomingText: document.getElementById('incomingText'),
        acceptBtn: document.getElementById('acceptBtn'),
        rejectBtn: document.getElementById('rejectBtn'),
        callTimer: document.getElementById('callTimer'),
        peerUinInput: document.getElementById('peerUinInput'),
        dialBtn: document.getElementById('dialBtn'),
        muteBtn: document.getElementById('muteBtn'),
        hangupBtn: document.getElementById('hangupBtn'),
        playAudioBtn: document.getElementById('playAudioBtn'),
        remoteAudio: document.getElementById('remoteAudio'),
        uplinkBar: document.getElementById('uplinkBar'),
        uplinkPct: document.getElementById('uplinkPct'),
        downlinkBar: document.getElementById('downlinkBar'),
        downlinkPct: document.getElementById('downlinkPct'),
        mCallState: document.getElementById('mCallState'),
        mIceState: document.getElementById('mIceState'),
        mConnState: document.getElementById('mConnState'),
        mCandidate: document.getElementById('mCandidate'),
        mRtt: document.getElementById('mRtt'),
        mJitter: document.getElementById('mJitter'),
        mLoss: document.getElementById('mLoss'),
        mBitrate: document.getElementById('mBitrate'),
        eventLog: document.getElementById('eventLog'),
    }

    let secret = ''
    let ws = null
    let manualDisconnect = false
    let reconnectTimer = null
    let ntqqLoggedIn = false
    let callState = 'idle'
    let activeCallId = ''
    let activePeerLabel = ''
    let muted = false
    let pc = null
    let webrtcCallId = ''
    let localStream = null
    let remoteStream = null
    let pendingIceCandidates = []
    let statsTimer = null
    let lastStats = null
    let meterRaf = 0
    let audioCtx = null
    let uplinkAnalyser = null
    let downlinkAnalyser = null
    let uplinkSource = null
    let downlinkSource = null
    let ringTimer = null
    let callStartMs = 0
    let callTimerHandle = null
    const logs = []

    function log(msg) {
        const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false })
        logs.push(`[${ts}] ${msg}`)
        if (logs.length > MAX_LOG_LINES) {
            logs.shift()
        }
        els.eventLog.textContent = logs.join('\n')
        els.eventLog.scrollTop = els.eventLog.scrollHeight
    }

    function setBadge(text, kind) {
        els.overallBadge.textContent = text
        els.overallBadge.className = `badge badge-${kind}`
    }

    function ensureAudioContext() {
        const Ctx = window.AudioContext || window.webkitAudioContext
        if (!Ctx) {
            return null
        }
        if (!audioCtx) {
            audioCtx = new Ctx()
        }
        if (audioCtx.state === 'suspended') {
            audioCtx.resume().catch(() => {})
        }
        return audioCtx
    }

    function startRingtone() {
        stopRingtone()
        const ctx = ensureAudioContext()
        if (!ctx) {
            return
        }
        const playBurst = () => {
            try {
                const now = ctx.currentTime
                const g = ctx.createGain()
                g.gain.setValueAtTime(0.001, now)
                g.gain.exponentialRampToValueAtTime(0.08, now + 0.03)
                g.gain.exponentialRampToValueAtTime(0.001, now + 0.85)
                const osc1 = ctx.createOscillator()
                const osc2 = ctx.createOscillator()
                osc1.frequency.value = 440
                osc2.frequency.value = 480
                osc1.connect(g)
                osc2.connect(g)
                g.connect(ctx.destination)
                osc1.start(now)
                osc2.start(now)
                osc1.stop(now + 0.9)
                osc2.stop(now + 0.9)
            } catch {}
        }
        playBurst()
        ringTimer = setInterval(playBurst, 2200)
    }

    function stopRingtone() {
        if (ringTimer) {
            clearInterval(ringTimer)
            ringTimer = null
        }
    }

    function startCallTimer() {
        if (callTimerHandle) {
            return
        }
        callStartMs = Date.now()
        const tick = () => {
            const sec = Math.floor((Date.now() - callStartMs) / 1000)
            const mm = String(Math.floor(sec / 60)).padStart(2, '0')
            const ss = String(sec % 60).padStart(2, '0')
            els.callTimer.textContent = `${mm}:${ss}`
        }
        tick()
        callTimerHandle = setInterval(tick, 500)
    }

    function stopCallTimer() {
        if (callTimerHandle) {
            clearInterval(callTimerHandle)
            callTimerHandle = null
        }
        callStartMs = 0
        els.callTimer.textContent = '00:00'
    }

    function updateControls() {
        const wsOpen = ws && ws.readyState === WebSocket.OPEN
        const busy = callState !== 'idle'
        els.connectBtn.classList.toggle('hidden', wsOpen)
        els.disconnectBtn.classList.toggle('hidden', !wsOpen)
        els.dialBtn.disabled = !wsOpen || !ntqqLoggedIn || busy
        els.muteBtn.disabled = !wsOpen || (callState !== 'active' && callState !== 'connecting' && callState !== 'dialing')
        els.hangupBtn.disabled = !wsOpen || !busy
        els.muteBtn.textContent = muted ? '取消静音' : '静音'
        els.muteBtn.classList.toggle('is-muted', muted)
        els.mCallState.textContent = callState
        els.incomingCard.classList.toggle('hidden', callState !== 'ringing')
        if (callState === 'ringing') {
            els.incomingText.textContent = `来自 ${activePeerLabel || '未知联系人'}`
        }
        if (!wsOpen) {
            setBadge('未连接', 'idle')
        } else if (callState === 'active') {
            setBadge('通话中', 'ok')
        } else if (callState === 'ringing') {
            setBadge('来电振铃', 'warn')
        } else if (callState === 'dialing' || callState === 'connecting') {
            setBadge('连接中', 'warn')
        } else if (!ntqqLoggedIn) {
            setBadge('待扫码登录', 'warn')
        } else {
            setBadge('就绪', 'ok')
        }
    }

    async function apiFetch(path, options = {}) {
        const headers = {
            'X-Voice-Secret': secret,
            ...(options.headers || {}),
        }
        const init = {
            method: options.method || 'GET',
            headers,
        }
        if (options.body !== undefined) {
            headers['Content-Type'] = 'application/json'
            init.body = JSON.stringify(options.body)
        }
        const res = await fetch(path, init)
        const text = await res.text()
        let data = {}
        try {
            data = text ? JSON.parse(text) : {}
        } catch {
            data = { raw: text }
        }
        return { ok: res.ok, status: res.status, data }
    }

    async function refreshQr() {
        const res = await apiFetch('/auth/qr')
        if (!res.ok) {
            els.qrHint.textContent = `获取二维码失败 (${res.data?.error || res.status})`
            return
        }
        if (res.data?.loggedIn) {
            ntqqLoggedIn = true
            els.qrCard.classList.add('hidden')
            updateControls()
            return
        }
        if (res.data?.qrBase64) {
            showQr(res.data.qrBase64)
        } else {
            els.qrHint.textContent = '暂无二维码，请稍后重试'
        }
    }

    function showQr(b64) {
        if (!b64) {
            return
        }
        els.qrCard.classList.remove('hidden')
        els.qrImg.src = b64.startsWith('data:') ? b64 : `data:image/png;base64,${b64}`
        els.qrImg.classList.remove('hidden')
        els.qrHint.textContent = '请使用手机 QQ 扫描登录 Sidecar'
    }

    async function syncHealth() {
        const res = await apiFetch('/health')
        if (!res.ok) {
            log(`健康检查失败: HTTP ${res.status} ${res.data?.error || ''}`)
            if (res.status === 401) {
                setBadge('密钥错误', 'err')
                disconnect(false)
            }
            return false
        }
        const d = res.data
        ntqqLoggedIn = Boolean(d.ntqqLoggedIn)
        els.authState.textContent = ntqqLoggedIn ? `已登录 (${d.selfUin || '-'})` : '未登录'
        els.hookState.textContent = d.hookConnected ? '在线' : '离线'
        els.gwState.textContent = d.webrtc?.gatewayConnected ? '在线' : '离线'
        if (d.callState) {
            callState = d.callState
        }
        if (d.activeCall?.callId) {
            activeCallId = d.activeCall.callId
            activePeerLabel = d.activeCall.peerName
                ? `${d.activeCall.peerName} (${d.activeCall.peerUin})`
                : String(d.activeCall.peerUin || '')
        }
        muted = Boolean(d.muted)
        if (!ntqqLoggedIn) {
            els.qrCard.classList.remove('hidden')
            refreshQr().catch(() => {})
        } else {
            els.qrCard.classList.add('hidden')
        }
        updateControls()
        return true
    }

    function connectWs() {
        if (ws) {
            try {
                ws.close()
            } catch {}
            ws = null
        }
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
        const url = `${proto}//${location.host}/control/ws?secret=${encodeURIComponent(secret)}`
        els.wsState.textContent = 'connecting'
        ws = new WebSocket(url)

        ws.onopen = () => {
            els.wsState.textContent = 'online'
            log('信令 WebSocket 已连接')
            updateControls()
        }
        ws.onclose = () => {
            els.wsState.textContent = 'offline'
            log('信令 WebSocket 已断开')
            updateControls()
            if (!manualDisconnect && secret) {
                clearTimeout(reconnectTimer)
                reconnectTimer = setTimeout(() => connectWs(), 2000)
            }
        }
        ws.onerror = () => {
            els.wsState.textContent = 'error'
        }
        ws.onmessage = (evt) => {
            let parsed
            try {
                parsed = JSON.parse(evt.data)
            } catch {
                return
            }
            handleWsEvent(parsed.event, parsed.data || {})
        }
    }

    function sendWs(payload) {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            return false
        }
        ws.send(JSON.stringify(payload))
        return true
    }

    async function handleWsEvent(event, data) {
        if (event === 'auth:state') {
            ntqqLoggedIn = Boolean(data.loggedIn)
            els.authState.textContent = ntqqLoggedIn ? `已登录 (${data.uin || '-'})` : '未登录'
            if (ntqqLoggedIn) {
                els.qrCard.classList.add('hidden')
            } else if (data.qrBase64) {
                showQr(data.qrBase64)
            }
            updateControls()
            return
        }

        if (event === 'call:incoming') {
            activeCallId = data.callId || ''
            activePeerLabel = data.peerName ? `${data.peerName} (${data.peerUin})` : String(data.peerUin || '')
            callState = 'ringing'
            log(`收到来电: ${activePeerLabel}, callId=${activeCallId}`)
            startRingtone()
            updateControls()
            return
        }

        if (event === 'call:state') {
            const prevState = callState
            callState = data.state || 'idle'
            if (data.callId) {
                activeCallId = data.callId
            }
            if (data.peerName || data.peerUin) {
                activePeerLabel = data.peerName ? `${data.peerName} (${data.peerUin})` : String(data.peerUin || '')
            }
            if (typeof data.muted === 'boolean') {
                muted = data.muted
            }
            if (prevState !== callState) {
                log(`通话状态: ${prevState} -> ${callState} (${data.reason || '-'})`)
            }
            if (callState === 'ringing') {
                startRingtone()
            } else {
                stopRingtone()
            }
            if (callState === 'active') {
                startCallTimer()
            }
            if (callState === 'ended' || callState === 'idle') {
                stopCallTimer()
                muted = false
                activeCallId = ''
                stopWebRTC(false)
            }
            updateControls()
            return
        }

        if (event === 'webrtc:answer') {
            if (!pc || (data.callId && webrtcCallId && data.callId !== webrtcCallId)) {
                return
            }
            try {
                await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp })
                log('已应用网关 SDP Answer')
                const queued = pendingIceCandidates.splice(0)
                for (const cand of queued) {
                    try {
                        await pc.addIceCandidate(cand)
                    } catch {}
                }
            } catch (err) {
                log(`setRemoteDescription 失败: ${err.message}`)
            }
            return
        }

        if (event === 'webrtc:ice') {
            if (!data.candidate || (data.callId && webrtcCallId && data.callId !== webrtcCallId)) {
                return
            }
            if (pc && pc.remoteDescription) {
                try {
                    await pc.addIceCandidate(data.candidate)
                } catch {}
            } else {
                pendingIceCandidates.push(data.candidate)
            }
            return
        }

        if (event === 'webrtc:state') {
            if (data.iceConnectionState) {
                els.mIceState.textContent = `gw:${data.iceConnectionState}`
            }
            if (data.connectionState) {
                els.mConnState.textContent = `gw:${data.connectionState}`
            }
            return
        }

        if (event === 'webrtc:error') {
            log(`WebRTC 信令错误: ${data.error || 'unknown'}`)
        }
    }

    function attachMeter(analyser, barEl, pctEl) {
        if (!analyser) {
            barEl.style.width = '0%'
            pctEl.textContent = '0%'
            return
        }
        const buf = new Uint8Array(analyser.fftSize)
        analyser.getByteTimeDomainData(buf)
        let sumSq = 0
        for (let i = 0; i < buf.length; i++) {
            const v = (buf[i] - 128) / 128
            sumSq += v * v
        }
        const rms = Math.sqrt(sumSq / buf.length)
        const pct = Math.min(100, Math.round(rms * 280))
        barEl.style.width = `${pct}%`
        pctEl.textContent = `${pct}%`
    }

    function startMeters() {
        stopMeters()
        const loop = () => {
            attachMeter(uplinkAnalyser, els.uplinkBar, els.uplinkPct)
            attachMeter(downlinkAnalyser, els.downlinkBar, els.downlinkPct)
            meterRaf = requestAnimationFrame(loop)
        }
        meterRaf = requestAnimationFrame(loop)
    }

    function stopMeters() {
        if (meterRaf) {
            cancelAnimationFrame(meterRaf)
            meterRaf = 0
        }
        els.uplinkBar.style.width = '0%'
        els.uplinkPct.textContent = '0%'
        els.downlinkBar.style.width = '0%'
        els.downlinkPct.textContent = '0%'
        if (uplinkSource) {
            try {
                uplinkSource.disconnect()
            } catch {}
            uplinkSource = null
        }
        if (downlinkSource) {
            try {
                downlinkSource.disconnect()
            } catch {}
            downlinkSource = null
        }
        uplinkAnalyser = null
        downlinkAnalyser = null
    }

    function startStatsPolling() {
        stopStatsPolling()
        lastStats = null
        statsTimer = setInterval(async () => {
            if (!pc) {
                return
            }
            try {
                const report = await pc.getStats()
                let inbound = null
                let outbound = null
                let pair = null
                const localCands = new Map()
                const remoteCands = new Map()

                report.forEach((stat) => {
                    if (stat.type === 'inbound-rtp' && stat.kind === 'audio') {
                        inbound = stat
                    } else if (stat.type === 'outbound-rtp' && stat.kind === 'audio') {
                        outbound = stat
                    } else if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && stat.nominated) {
                        pair = stat
                    } else if (stat.type === 'local-candidate') {
                        localCands.set(stat.id, stat)
                    } else if (stat.type === 'remote-candidate') {
                        remoteCands.set(stat.id, stat)
                    }
                })

                if (pair) {
                    const lc = localCands.get(pair.localCandidateId)
                    const rc = remoteCands.get(pair.remoteCandidateId)
                    const rttMs = pair.currentRoundTripTime != null ? (pair.currentRoundTripTime * 1000).toFixed(1) : '-'
                    els.mRtt.textContent = rttMs === '-' ? '-' : `${rttMs} ms`
                    if (lc && rc) {
                        els.mCandidate.textContent = `${lc.candidateType}/${rc.candidateType} ${rc.address || rc.ip || ''}:${rc.port || ''}`
                    }
                }
                if (inbound) {
                    const jitterMs = inbound.jitter != null ? (inbound.jitter * 1000).toFixed(1) : '-'
                    els.mJitter.textContent = jitterMs === '-' ? '-' : `${jitterMs} ms`
                    const lost = inbound.packetsLost ?? 0
                    const rx = inbound.packetsReceived ?? 0
                    const total = rx + lost
                    const pct = total > 0 ? ((lost / total) * 100).toFixed(1) : '0.0'
                    els.mLoss.textContent = `${lost} (${pct}%)`
                }

                const now = Date.now()
                if (lastStats && now > lastStats.ts) {
                    const dtSec = (now - lastStats.ts) / 1000
                    const upBytes = outbound?.bytesSent ?? 0
                    const downBytes = inbound?.bytesReceived ?? 0
                    const upKbps = Math.max(0, Math.round(((upBytes - lastStats.upBytes) * 8) / 1000 / dtSec))
                    const downKbps = Math.max(0, Math.round(((downBytes - lastStats.downBytes) * 8) / 1000 / dtSec))
                    els.mBitrate.textContent = `↑${upKbps} / ↓${downKbps} kbps`
                }
                lastStats = {
                    ts: now,
                    upBytes: outbound?.bytesSent ?? 0,
                    downBytes: inbound?.bytesReceived ?? 0,
                }
            } catch {}
        }, 1000)
    }

    function stopStatsPolling() {
        if (statsTimer) {
            clearInterval(statsTimer)
            statsTimer = null
        }
        lastStats = null
        els.mCandidate.textContent = '-'
        els.mRtt.textContent = '-'
        els.mJitter.textContent = '-'
        els.mLoss.textContent = '-'
        els.mBitrate.textContent = '-'
    }

    async function tryPlayRemoteAudio() {
        try {
            await els.remoteAudio.play()
            els.playAudioBtn.classList.add('hidden')
        } catch {
            els.playAudioBtn.classList.remove('hidden')
            log('远端音频被浏览器自动播放策略拦截，请点击“点击播放远端声音”')
        }
    }

    async function startWebRTC(callId) {
        if (!callId || (pc && webrtcCallId === callId)) {
            return
        }
        stopWebRTC(false)
        webrtcCallId = callId
        pendingIceCandidates = []

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            log('当前页面不是安全上下文（需要 HTTPS 或 localhost），无法采集麦克风')
            return
        }

        const iceRes = await apiFetch('/webrtc/ice-servers')
        const iceServers =
            iceRes.ok && Array.isArray(iceRes.data?.iceServers)
                ? iceRes.data.iceServers
                : [{ urls: ['stun:stun.miwifi.com:3478', 'stun:stun.l.google.com:19302'] }]

        try {
            localStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                    channelCount: 1,
                    sampleRate: 48000,
                },
                video: false,
            })
        } catch (err) {
            log(`麦克风授权失败: ${err.message}`)
            return
        }

        const ctx = ensureAudioContext()
        if (ctx) {
            uplinkAnalyser = ctx.createAnalyser()
            uplinkAnalyser.fftSize = 256
            uplinkSource = ctx.createMediaStreamSource(localStream)
            uplinkSource.connect(uplinkAnalyser)
        }

        pc = new RTCPeerConnection({ iceServers })
        els.mIceState.textContent = pc.iceConnectionState
        els.mConnState.textContent = pc.connectionState

        for (const track of localStream.getAudioTracks()) {
            track.enabled = !muted
            pc.addTrack(track, localStream)
        }

        pc.onicecandidate = (evt) => {
            if (evt.candidate) {
                sendWs({ type: 'webrtc:ice', callId: webrtcCallId, candidate: evt.candidate.toJSON() })
            }
        }
        pc.oniceconnectionstatechange = () => {
            if (!pc) {
                return
            }
            els.mIceState.textContent = pc.iceConnectionState
            log(`WebRTC ICE 状态: ${pc.iceConnectionState}`)
        }
        pc.onconnectionstatechange = () => {
            if (!pc) {
                return
            }
            els.mConnState.textContent = pc.connectionState
            log(`WebRTC 连接状态: ${pc.connectionState}`)
        }
        pc.ontrack = (evt) => {
            remoteStream = evt.streams?.[0] || new MediaStream([evt.track])
            els.remoteAudio.srcObject = remoteStream
            tryPlayRemoteAudio()
            const ac = ensureAudioContext()
            if (ac) {
                try {
                    if (downlinkSource) {
                        downlinkSource.disconnect()
                    }
                    downlinkAnalyser = ac.createAnalyser()
                    downlinkAnalyser.fftSize = 256
                    downlinkSource = ac.createMediaStreamSource(remoteStream)
                    downlinkSource.connect(downlinkAnalyser)
                } catch {}
            }
        }

        startMeters()
        startStatsPolling()

        try {
            const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: false })
            await pc.setLocalDescription(offer)
            sendWs({ type: 'webrtc:offer', callId: webrtcCallId, sdp: offer.sdp })
            log(`已发送 SDP Offer (callId=${webrtcCallId})`)
        } catch (err) {
            log(`创建 SDP Offer 失败: ${err.message}`)
            stopWebRTC(true)
        }
    }

    function stopWebRTC(notifyServer) {
        const oldCallId = webrtcCallId
        webrtcCallId = ''
        pendingIceCandidates = []
        stopStatsPolling()
        stopMeters()

        if (notifyServer && oldCallId) {
            sendWs({ type: 'webrtc:close', callId: oldCallId })
        }
        if (pc) {
            try {
                pc.onicecandidate = null
                pc.ontrack = null
                pc.oniceconnectionstatechange = null
                pc.onconnectionstatechange = null
                pc.close()
            } catch {}
            pc = null
        }
        if (localStream) {
            for (const track of localStream.getTracks()) {
                try {
                    track.stop()
                } catch {}
            }
            localStream = null
        }
        remoteStream = null
        els.remoteAudio.srcObject = null
        els.playAudioBtn.classList.add('hidden')
        els.mIceState.textContent = 'idle'
        els.mConnState.textContent = 'idle'
    }

    async function connect() {
        const inputVal = els.secretInput.value.trim()
        if (!inputVal) {
            log('请输入 VOICE_SIDECAR_SECRET')
            return
        }
        ensureAudioContext()
        secret = inputVal
        sessionStorage.setItem(SESSION_SECRET_KEY, secret)
        manualDisconnect = false
        const ok = await syncHealth()
        if (ok) {
            connectWs()
        }
    }

    function disconnect(clearSaved = true) {
        manualDisconnect = true
        clearTimeout(reconnectTimer)
        stopRingtone()
        stopCallTimer()
        stopWebRTC(true)
        if (ws) {
            try {
                ws.close()
            } catch {}
            ws = null
        }
        if (clearSaved) {
            secret = ''
            sessionStorage.removeItem(SESSION_SECRET_KEY)
        }
        els.wsState.textContent = 'offline'
        updateControls()
    }

    els.connectBtn.addEventListener('click', () => connect())
    els.disconnectBtn.addEventListener('click', () => disconnect(true))
    els.refreshQrBtn.addEventListener('click', () => refreshQr())
    els.playAudioBtn.addEventListener('click', () => tryPlayRemoteAudio())

    els.dialBtn.addEventListener('click', async () => {
        ensureAudioContext()
        const peerUin = Number(els.peerUinInput.value.trim())
        if (!Number.isInteger(peerUin) || peerUin <= 0) {
            log('请输入有效的目标 QQ 号')
            return
        }
        localStorage.setItem(STORAGE_PEER_KEY, String(peerUin))
        log(`正在拨打 ${peerUin}...`)
        const res = await apiFetch('/call/dial', { method: 'POST', body: { peerUin, mode: 'audio' } })
        if (!res.ok || !res.data?.ok) {
            log(`拨打失败: ${res.data?.error || res.status}`)
            return
        }
        activeCallId = res.data.callId
        activePeerLabel = String(peerUin)
        callState = 'dialing'
        updateControls()
        await startWebRTC(activeCallId)
    })

    els.acceptBtn.addEventListener('click', async () => {
        ensureAudioContext()
        stopRingtone()
        const res = await apiFetch('/call/accept', { method: 'POST', body: { callId: activeCallId } })
        if (!res.ok || !res.data?.ok) {
            log(`接听失败: ${res.data?.error || res.status}`)
            return
        }
        activeCallId = res.data.callId || activeCallId
        callState = 'connecting'
        updateControls()
        await startWebRTC(activeCallId)
    })

    els.rejectBtn.addEventListener('click', async () => {
        stopRingtone()
        const res = await apiFetch('/call/reject', { method: 'POST', body: { callId: activeCallId } })
        if (!res.ok || !res.data?.ok) {
            log(`拒接失败: ${res.data?.error || res.status}`)
        } else {
            log('已拒接来电')
        }
        stopWebRTC(true)
        callState = 'idle'
        activeCallId = ''
        updateControls()
    })

    els.hangupBtn.addEventListener('click', async () => {
        stopRingtone()
        const targetCallId = activeCallId
        stopWebRTC(true)
        const res = await apiFetch('/call/hangup', { method: 'POST', body: { callId: targetCallId } })
        if (!res.ok || !res.data?.ok) {
            log(`挂断返回异常: ${res.data?.error || res.status}`)
        } else {
            log('已挂断')
        }
        stopCallTimer()
        muted = false
        callState = 'idle'
        activeCallId = ''
        updateControls()
    })

    els.muteBtn.addEventListener('click', async () => {
        const nextMuted = !muted
        if (localStream) {
            for (const track of localStream.getAudioTracks()) {
                track.enabled = !nextMuted
            }
        }
        const res = await apiFetch('/call/mute', { method: 'POST', body: { muted: nextMuted } })
        if (res.ok && res.data?.ok) {
            muted = Boolean(res.data.muted)
            log(muted ? '已静音' : '已取消静音')
        } else {
            log(`静音切换失败: ${res.data?.error || res.status}`)
        }
        updateControls()
    })

    const savedPeer = localStorage.getItem(STORAGE_PEER_KEY)
    if (savedPeer) {
        els.peerUinInput.value = savedPeer
    }
    const savedSecret = sessionStorage.getItem(SESSION_SECRET_KEY)
    if (savedSecret) {
        els.secretInput.value = savedSecret
    }
    updateControls()
    log('测试页已就绪。请输入 VOICE_SIDECAR_SECRET 并点击连接。')
})()
