'use strict'

const Module = require('node:module')
const http = require('node:http')
const crypto = require('node:crypto')

const HOOK_PORT = Number(process.env.HOOK_PORT || 7891)
const CONTROL_PORT = Number(process.env.CONTROL_PORT || 7890)
const SECRET = process.env.VOICE_SIDECAR_SECRET || ''
const ENABLE_DEBUG_PROBE = process.env.ENABLE_DEBUG_PROBE === 'true'
const MAX_IPC_EVENTS = 500
const CAPTURE_ALL_TTL_MS = 60_000

const INTEREST_REGEX =
    /av|call|rtc|invite|login|qr|audio|video|window|buddy|self|trae|room|hangup|accept|reject|mute|mic|speaker/i

const NOISE_REGEX = /onAvatarChanged|getMembersAvatarPath|onBuddyReqUnreadCntChange/
const BLOCK_MSG_READ_REGEX = /(?:set.*MsgRead|markMsgRead|setChannelMsgRead)/i

const state = {
    electronHooked: false,
    electronApp: null,
    hookServerStarted: false,
    loggedIn: false,
    selfUin: null,
    selfUid: null,
    qrBase64: null,
    captureAllUntil: 0,
    activeAvWcId: null,
    avWrapMethodsLogged: false,
    blockedMsgReadCount: 0,
    ipcChannels: new Set(),
    ipcEvents: [],
    windows: new Map(),
    webContentsMap: new Map(),
    lastPushError: null,
    pendingCall: null,
    groupCallStatuses: new Map(),
    groupParticipantTimer: null,
    lastParticipantsSig: '',
    groupSyncScheduled: false,
    desiredMuted: false,
    lastAutoUnmuteAt: 0,
}

function makeEmptyPendingCall() {
    return {
        callId: null,
        callType: 'c2c',
        groupCode: null,
        groupName: null,
        direction: null,
        peerUid: null,
        peerUin: null,
        peerName: null,
        sawAcceptInvite: false,
        sawReceiving: false,
        reportedIncoming: false,
        reportedConnecting: false,
        reportedActive: false,
        reportedEnded: false,
        activeTimer: null,
    }
}

function stopGroupParticipantPoller() {
    if (state.groupParticipantTimer) {
        clearInterval(state.groupParticipantTimer)
        state.groupParticipantTimer = null
    }
    state.lastParticipantsSig = ''
}

function resetPendingCall() {
    stopGroupParticipantPoller()
    if (state.pendingCall?.activeTimer) {
        clearTimeout(state.pendingCall.activeTimer)
    }
    state.pendingCall = null
    state.desiredMuted = false
}

function normalizeGroupMemberPreview(memberUins) {
    if (!Array.isArray(memberUins)) {
        return []
    }
    const out = []
    for (const raw of memberUins) {
        const uin = Number(raw)
        if (Number.isInteger(uin) && uin > 0) {
            out.push({
                uin,
                isSelf: Boolean(state.selfUin && uin === state.selfUin),
            })
        }
    }
    return out
}

function upsertGroupCallStatus(raw) {
    const groupCode = Number(raw?.groupCode ?? raw?.group_code ?? 0)
    if (!Number.isInteger(groupCode) || groupCode <= 0) {
        return null
    }
    const mediaType = raw?.mediaType === 'video' || raw?.type === 'video' ? 'video' : 'audio'
    const memberCount = Math.max(0, Number(raw?.memberCount ?? raw?.onlineCount ?? raw?.memNum ?? 0))
    const businessType = raw?.businessType !== undefined ? Number(raw.businessType) : memberCount > 0 ? 1 : 0
    const active = Boolean(memberCount > 0 && businessType !== 0)
    const participantsPreview = normalizeGroupMemberPreview(raw?.memberUins ?? raw?.participantsPreview)
    const entry = {
        groupCode,
        active,
        memberCount: active ? memberCount : 0,
        mediaType,
        participantsPreview: active ? participantsPreview : [],
        updatedAt: Date.now(),
    }
    if (active) {
        state.groupCallStatuses.set(groupCode, entry)
    } else {
        state.groupCallStatuses.delete(groupCode)
    }
    pushEvent('group:callStatus', entry)
    return entry
}

function getActiveGroupCallStatusesArray() {
    return Array.from(state.groupCallStatuses.values()).filter((s) => s.active && s.memberCount > 0)
}

async function syncGroupCallStatusesFromMain() {
    const mainWc = findMainWc()
    if (!mainWc) {
        return getActiveGroupCallStatusesArray()
    }
    try {
        const raw = await mainWc.executeJavaScript(
            `(() => {
                ${FIND_DI_HELPER_SRC}
                const avInMain = __findSingleton(
                    (c) => typeof c.onGroupAudioMemNumChange === 'function' && typeof c.isGroupInCall === 'function',
                );
                if (!avInMain || !avInMain.callData || typeof avInMain.callData !== 'object') {
                    return null;
                }
                const out = [];
                for (const [k, v] of Object.entries(avInMain.callData)) {
                    if (!v || typeof v !== 'object') continue;
                    const groupCode = Number(k);
                    const onlineCount = Number(v.onlineCount || 0);
                    const businessType = v.businessType !== undefined ? Number(v.businessType) : onlineCount > 0 ? 1 : 0;
                    if (Number.isInteger(groupCode) && groupCode > 0 && onlineCount > 0 && businessType !== 0) {
                        out.push({
                            groupCode,
                            active: true,
                            memberCount: onlineCount,
                            mediaType: v.type === 'video' ? 'video' : 'audio',
                            memberUins: Array.isArray(v.memberUins) ? v.memberUins.map(String) : [],
                        });
                    }
                }
                return JSON.stringify(out);
            })()`,
            true,
        )
        if (typeof raw === 'string') {
            const parsed = JSON.parse(raw)
            const nextMap = new Map()
            if (Array.isArray(parsed)) {
                for (const item of parsed) {
                    const groupCode = Number(item?.groupCode || 0)
                    const memberCount = Math.max(0, Number(item?.memberCount || 0))
                    if (Number.isInteger(groupCode) && groupCode > 0 && memberCount > 0) {
                        nextMap.set(groupCode, {
                            groupCode,
                            active: true,
                            memberCount,
                            mediaType: item.mediaType === 'video' ? 'video' : 'audio',
                            participantsPreview: normalizeGroupMemberPreview(item.memberUins),
                            updatedAt: Date.now(),
                        })
                    }
                }
            }
            state.groupCallStatuses = nextMap
            const list = getActiveGroupCallStatusesArray()
            pushEvent('group:callStatuses', { statuses: list })
            return list
        }
    } catch {}
    return getActiveGroupCallStatusesArray()
}

function startGroupParticipantPoller(callId, groupCode) {
    stopGroupParticipantPoller()
    const poll = async () => {
        const pc = state.pendingCall
        if (!pc || pc.callType !== 'group' || pc.reportedEnded || (callId && pc.callId && pc.callId !== callId)) {
            stopGroupParticipantPoller()
            return
        }
        const avWc = findAvWc()
        if (!avWc) {
            return
        }
        try {
            const raw = await avWc.executeJavaScript(
                `(() => {
                    ${FIND_DI_HELPER_SRC}
                    const avStore = __findSingleton((c) => 'membersInCall' in c && 'isGroupCall' in c);
                    if (!avStore) return null;
                    const contactStore = __findSingleton(
                        (c) => typeof c.getBuddySimpleInfoByUid === 'function' && typeof c.getBuddySimpleInfoByUin === 'function',
                    );
                    const groupInfo = avStore.isGroupCall;
                    const rawBuckets = [];
                    if (Array.isArray(avStore.membersInCall)) rawBuckets.push(...avStore.membersInCall);
                    if (Array.isArray(avStore.membersInCallStatusOrder)) rawBuckets.push(...avStore.membersInCallStatusOrder);
                    if (Array.isArray(avStore.incallMembersExcludeMe)) rawBuckets.push(...avStore.incallMembersExcludeMe);
                    if (Array.isArray(avStore.members)) {
                        for (const m of avStore.members) {
                            if (m && (m.callStatus === 1 || m.callStatus === undefined || m.isSelf)) {
                                rawBuckets.push(m);
                            }
                        }
                    } else if (avStore.members instanceof Map) {
                        for (const m of avStore.members.values()) {
                            if (m && (m.callStatus === 1 || m.callStatus === undefined || m.isSelf)) {
                                rawBuckets.push(m);
                            }
                        }
                    } else if (avStore.members && typeof avStore.members === 'object') {
                        for (const m of Object.values(avStore.members)) {
                            if (m && typeof m === 'object' && (m.callStatus === 1 || m.callStatus === undefined || m.isSelf)) {
                                rawBuckets.push(m);
                            }
                        }
                    }

                    const groupMemberList =
                        (groupInfo && typeof groupInfo === 'object' && groupInfo.memberList) ||
                        (avStore.groupInfo && typeof avStore.groupInfo === 'object' && avStore.groupInfo.memberList) ||
                        null;

                    const resolveFromUid = (uid) => {
                        if (!uid) return null;
                        if (groupMemberList) {
                            const gm = groupMemberList instanceof Map ? groupMemberList.get(uid) : groupMemberList[uid];
                            if (gm) {
                                return {
                                    uin: Number(gm.uin || gm.memberUin || 0),
                                    name: gm.cardName || gm.remark || gm.nick || gm.name || '',
                                };
                            }
                        }
                        try {
                            const b = contactStore?.getBuddySimpleInfoByUid?.(uid);
                            if (b) {
                                return {
                                    uin: Number(b.uin || b.coreInfo?.uin || 0),
                                    name: b.coreInfo?.remark || b.coreInfo?.nick || b.remark || b.nick || '',
                                };
                            }
                        } catch {}
                        return null;
                    };

                    const byKey = new Map();
                    for (const m of rawBuckets) {
                        if (!m || typeof m !== 'object') continue;
                        const uid = m.uid ? String(m.uid) : '';
                        let uin = Number(m.uin || m.memberUin || 0);
                        let name = m.name || m.cardName || m.remark || m.nick || '';
                        if ((!Number.isInteger(uin) || uin <= 0 || !name) && uid) {
                            const resolved = resolveFromUid(uid);
                            if (resolved) {
                                if ((!Number.isInteger(uin) || uin <= 0) && resolved.uin > 0) uin = resolved.uin;
                                if (!name && resolved.name) name = resolved.name;
                            }
                        }
                        const key = uin > 0 ? 'uin:' + uin : uid ? 'uid:' + uid : '';
                        if (!key) continue;
                        const volume = Number(m.volume || 0);
                        const muted = m.isMicroOpen === false || Number(m.isMicOffByAdmin || 0) !== 0;
                        const existing = byKey.get(key);
                        const next = {
                            uin: Number.isInteger(uin) && uin > 0 ? uin : existing?.uin || 0,
                            uid: uid || existing?.uid || undefined,
                            name: name ? String(name) : existing?.name || undefined,
                            muted,
                            speaking: !muted && volume > 0,
                            isSelf: Boolean(m.isSelf || existing?.isSelf),
                        };
                        byKey.set(key, next);
                    }
                    const participants = Array.from(byKey.values());
                    return JSON.stringify({
                        hasRoom: Boolean(groupInfo && (groupInfo.groupCode || participants.length > 0)),
                        roomGroupCode: Number(groupInfo?.groupCode || 0),
                        isCalling: Boolean(avStore.isCalling),
                        participants,
                    });
                })()`,
                true,
            )
            if (typeof raw !== 'string') {
                return
            }
            const data = JSON.parse(raw)
            const activeGroupCode = pc.groupCode || groupCode
            if (data?.hasRoom && !pc.reportedActive && (data.isCalling || (data.participants?.length || 0) > 0)) {
                pc.reportedActive = true
                pushEvent('call:active', {
                    callId: pc.callId || callId || undefined,
                    callType: 'group',
                    groupCode: activeGroupCode,
                    reason: 'group_room_joined',
                })
            }

            const mergedByUin = new Map()
            const unresolvedWithUid = []
            if (Array.isArray(data?.participants)) {
                for (const p of data.participants) {
                    if (p.uin > 0) {
                        mergedByUin.set(p.uin, p)
                    } else if (p.uid) {
                        unresolvedWithUid.push(p)
                    }
                }
            }
            // Resolve any AvWindow members that only had uid using #/main/ contactStore.
            for (const p of unresolvedWithUid) {
                const buddy = await lookupBuddy(p.uid).catch(() => null)
                const uin = Number(buddy?.uin || 0)
                if (Number.isInteger(uin) && uin > 0 && !mergedByUin.has(uin)) {
                    mergedByUin.set(uin, {
                        ...p,
                        uin,
                        name: p.name || buddy?.remark || buddy?.nick || undefined,
                        isSelf: Boolean(p.isSelf || (state.selfUin && uin === state.selfUin)),
                    })
                }
            }
            // Merge authoritative memberUins from onGroupAudioMemNumChange so remote participants always show up.
            const statusPreview = state.groupCallStatuses.get(activeGroupCode)?.participantsPreview || []
            for (const preview of statusPreview) {
                const uin = Number(preview?.uin || 0)
                if (!Number.isInteger(uin) || uin <= 0) continue
                if (!mergedByUin.has(uin)) {
                    const buddy = await lookupBuddy(uin).catch(() => null)
                    mergedByUin.set(uin, {
                        uin,
                        uid: buddy?.uid || undefined,
                        name: preview.name || buddy?.remark || buddy?.nick || undefined,
                        muted: false,
                        speaking: false,
                        isSelf: Boolean(preview.isSelf || (state.selfUin && uin === state.selfUin)),
                    })
                }
            }

            const mergedList = Array.from(mergedByUin.values()).sort((a, b) => {
                if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
                return a.uin - b.uin
            })
            if (
                !state.desiredMuted &&
                mergedList.some((p) => p.isSelf && p.muted) &&
                Date.now() - state.lastAutoUnmuteAt > 4000
            ) {
                state.lastAutoUnmuteAt = Date.now()
                ensureAvWindowMicOpen('group_poller_self_muted').catch(() => {})
            }
            const sig = JSON.stringify(mergedList)
            if (sig !== state.lastParticipantsSig) {
                state.lastParticipantsSig = sig
                pushEvent('call:participants', {
                    callId: pc.callId || callId || '',
                    groupCode: activeGroupCode,
                    participants: mergedList,
                })
            }
        } catch {}
    }
    state.groupParticipantTimer = setInterval(() => {
        poll().catch(() => {})
    }, 600)
    if (typeof state.groupParticipantTimer.unref === 'function') {
        state.groupParticipantTimer.unref()
    }
    poll().catch(() => {})
}

function timingSafeEqualsString(a, b) {
    const bufA = Buffer.from(a, 'utf8')
    const bufB = Buffer.from(b, 'utf8')
    if (bufA.length !== bufB.length) {
        return false
    }
    return crypto.timingSafeEqual(bufA, bufB)
}

function isAuthorized(req) {
    if (!SECRET) {
        return false
    }
    const provided = req.headers['x-voice-secret']
    if (typeof provided !== 'string' || !provided) {
        return false
    }
    return timingSafeEqualsString(provided, SECRET)
}

function sanitizeValue(val, depth = 0) {
    if (depth > 4) {
        return '[max_depth]'
    }
    if (val === null || val === undefined) {
        return val
    }
    if (typeof val === 'string') {
        if (val.length > 320) {
            return `${val.slice(0, 320)}...[len=${val.length}]`
        }
        return val
    }
    if (typeof val === 'number' || typeof val === 'boolean') {
        return val
    }
    if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
        return `[bytes len=${val.length}]`
    }
    if (Array.isArray(val)) {
        const sliced = val.slice(0, 12).map((item) => sanitizeValue(item, depth + 1))
        if (val.length > 12) {
            sliced.push(`[+${val.length - 12} items]`)
        }
        return sliced
    }
    if (typeof val === 'object') {
        const out = {}
        const keys = Object.keys(val).slice(0, 20)
        for (const key of keys) {
            try {
                out[key] = sanitizeValue(val[key], depth + 1)
            } catch {
                out[key] = '[unreadable]'
            }
        }
        const totalKeys = Object.keys(val).length
        if (totalKeys > 20) {
            out.__truncatedKeys = totalKeys - 20
        }
        return out
    }
    return `[${typeof val}]`
}

function shouldRecord(channel, args) {
    if (Date.now() < state.captureAllUntil) {
        return true
    }
    const ch = String(channel)
    if (NOISE_REGEX.test(ch)) {
        return false
    }
    try {
        const cmdName = args?.[1]?.cmdName || (typeof args?.[1] === 'string' ? args[1] : '')
        if (cmdName && NOISE_REGEX.test(cmdName)) {
            return false
        }
    } catch {}
    if (INTEREST_REGEX.test(ch)) {
        return true
    }
    try {
        const preview = JSON.stringify(sanitizeValue(args, 2))
        if (preview && NOISE_REGEX.test(preview)) {
            return false
        }
        if (preview && INTEREST_REGEX.test(preview)) {
            return true
        }
    } catch {}
    return false
}

function recordIpcEvent(direction, channel, meta, args) {
    try {
        inspectAvWindowPreload(direction, channel, args)
        inspectCallIpc(direction, channel, meta, args)
        inspectAuthHints(channel, args)
        if (!shouldRecord(channel, args)) {
            return
        }
        const entry = {
            ts: Date.now(),
            dir: direction,
            channel: String(channel),
            meta: meta || undefined,
            args: sanitizeValue(args),
        }
        state.ipcEvents.push(entry)
        if (state.ipcEvents.length > MAX_IPC_EVENTS) {
            state.ipcEvents.shift()
        }
    } catch {}
}

function inspectAvWindowPreload(direction, channel, args) {
    if (direction !== 'down:send' || !String(channel).startsWith('ns-preload-')) {
        return
    }
    const cfg = args?.[0]
    if (!cfg || typeof cfg !== 'object') {
        return
    }
    if (cfg.windowName === 'AvWindow' || cfg.windowKey === 'AvWindow' || cfg.webpagePath === '/av') {
        const wcId = Number(cfg.webContentsId)
        if (Number.isInteger(wcId) && wcId > 0) {
            state.activeAvWcId = wcId
            console.log(`[voice-hook] detected AvWindow webContentsId=${wcId}`)
        }
    }
}

function parseAvSdkBuffer(b64) {
    if (typeof b64 !== 'string' || !b64) {
        return null
    }
    try {
        const raw = Buffer.from(b64, 'base64').toString('latin1')
        const roomMatch = raw.match(/(\d{5,12})_(\d{5,12})_(\d{9,13})/)
        const uidMatches = raw.match(/u_[A-Za-z0-9_-]{10,40}/g) || []
        const uniqueUids = Array.from(new Set(uidMatches))
        return {
            raw,
            roomToken: roomMatch ? roomMatch[0] : null,
            uinA: roomMatch ? Number(roomMatch[1]) : null,
            uinB: roomMatch ? Number(roomMatch[2]) : null,
            uids: uniqueUids,
        }
    } catch {
        return null
    }
}

function enrichPendingCallFromParsed(pc, parsed) {
    if (!parsed) {
        return
    }
    if (parsed.uinA && parsed.uinB) {
        if (state.selfUin && parsed.uinA === state.selfUin) {
            pc.peerUin = pc.peerUin || parsed.uinB
        } else if (state.selfUin && parsed.uinB === state.selfUin) {
            pc.peerUin = pc.peerUin || parsed.uinA
        } else if (!pc.peerUin) {
            pc.peerUin = parsed.uinA
        }
    }
    if (parsed.uids.length > 0) {
        const peerCandidate = parsed.uids.find((u) => !state.selfUid || u !== state.selfUid)
        if (peerCandidate && !pc.peerUid) {
            pc.peerUid = peerCandidate
        }
    }
}

async function emitIncomingIfReady(pc) {
    if (!pc || pc.reportedIncoming || pc.reportedEnded) {
        return
    }
    if (!pc.peerUin && !pc.peerUid) {
        return
    }
    if ((!pc.peerUin || !pc.peerName) && pc.peerUid) {
        const buddy = await lookupBuddy(pc.peerUid).catch(() => null)
        if (buddy) {
            pc.peerUin = pc.peerUin || (buddy.uin ? Number(buddy.uin) : null)
            pc.peerName = pc.peerName || buddy.remark || buddy.nick || null
        }
    }
    if (pc.peerUin && !pc.peerName) {
        const buddy = await lookupBuddy(pc.peerUin).catch(() => null)
        if (buddy) {
            pc.peerUid = pc.peerUid || buddy.uid || null
            pc.peerName = buddy.remark || buddy.nick || null
        }
    }
    if (pc.reportedIncoming || pc.reportedEnded) {
        return
    }
    pc.reportedIncoming = true
    pc.direction = 'incoming'
    pushEvent('call:incoming', {
        callId: pc.callId || undefined,
        peerUin: pc.peerUin || 0,
        peerUid: pc.peerUid || null,
        peerName: pc.peerName || null,
        mode: 'audio',
    })
}

function ensurePendingCall() {
    if (!state.pendingCall || state.pendingCall.reportedEnded) {
        stopGroupParticipantPoller()
        if (state.pendingCall?.activeTimer) {
            clearTimeout(state.pendingCall.activeTimer)
        }
        state.pendingCall = makeEmptyPendingCall()
    }
    return state.pendingCall
}

function emitEndedOnce(reason) {
    const pc = state.pendingCall
    if (pc?.reportedEnded) {
        return
    }
    const wasGroup = pc?.callType === 'group'
    if (pc) {
        pc.reportedEnded = true
        if (pc.activeTimer) {
            clearTimeout(pc.activeTimer)
            pc.activeTimer = null
        }
    }
    stopGroupParticipantPoller()
    pushEvent('call:ended', {
        reason,
        callType: wasGroup ? 'group' : 'c2c',
        groupCode: wasGroup ? pc?.groupCode || 0 : undefined,
    })
    resetPendingCall()
    if (wasGroup) {
        setTimeout(() => {
            syncGroupCallStatusesFromMain().catch(() => {})
        }, 1200).unref?.()
    }
}

function inspectCallIpc(direction, channel, meta, args) {
    const header = args?.[0]
    const body = args?.[1]
    if (!header || typeof header !== 'object') {
        return
    }
    const eventName = header.eventName
    const peerId = header.peerId ?? meta?.wcId ?? null
    const cmdName = body && typeof body === 'object' ? body.cmdName : null
    const payload = body && typeof body === 'object' ? body.payload : null

    const isAvPeer = peerId !== null && state.activeAvWcId !== null && Number(peerId) === Number(state.activeAvWcId)

    // 0. Group audio/video call status updates pushed to #/main/ regardless of local call state
    if (
        eventName === 'ntApi-emit' &&
        (cmdName === 'nodeIKernelAVSDKListener/onGroupAudioMemNumChange' ||
            cmdName === 'nodeIKernelAVSDKListener/onGroupVideoMemNumChange')
    ) {
        const notifyInfo = payload?.notifyInfo || payload
        if (notifyInfo && typeof notifyInfo === 'object') {
            const mediaType = cmdName.includes('Video') ? 'video' : 'audio'
            upsertGroupCallStatus({ ...notifyInfo, mediaType })
        }
        return
    }

    // 1. WindowApi-emit: onOpenParamChange with avSdkData protobuf buffer
    if (eventName === 'WindowApi-emit' && cmdName === 'onOpenParamChange' && payload?.avSdkData?.buffer) {
        const parsed = parseAvSdkBuffer(payload.avSdkData.buffer)
        if (!parsed) {
            return
        }
        const raw = parsed.raw
        if (raw.includes('SsoLogOut')) {
            emitEndedOnce('sso_logout')
            return
        }
        if (state.pendingCall?.callType === 'group') {
            return
        }
        const pc = ensurePendingCall()
        enrichPendingCallFromParsed(pc, parsed)

        if (raw.includes('SsoCreateRoom') || raw.includes('SsoInviteUser')) {
            pc.direction = pc.direction || 'outgoing'
            if (raw.includes('SsoInviteUser') && !pc.reportedConnecting && !pc.reportedActive) {
                pc.reportedConnecting = true
                pushEvent('call:connecting', { reason: 'sso_invite_user' })
            }
            return
        }
        if (raw.includes('SsoAcceptInvite')) {
            pc.sawAcceptInvite = true
            if (!pc.reportedConnecting) {
                pc.reportedConnecting = true
                pushEvent('call:connecting', { reason: 'sso_accept_invite' })
            }
            return
        }
        if (raw.includes('QRTC_C2C_CMD_S2C_ONLINE_PUSH')) {
            if (pc.sawReceiving && !pc.reportedIncoming) {
                emitIncomingIfReady(pc).catch(() => {})
            }
            if (pc.sawAcceptInvite && !pc.reportedActive && !pc.activeTimer) {
                pc.activeTimer = setTimeout(() => {
                    if (state.pendingCall === pc && !pc.reportedActive && !pc.reportedEnded) {
                        pc.reportedActive = true
                        pushEvent('call:active', { reason: 'incoming_media_ready' })
                    }
                }, 150)
                if (typeof pc.activeTimer.unref === 'function') {
                    pc.activeTimer.unref()
                }
            }
        }
        return
    }

    // 2. AVApi: switchWindowType on AvWindow
    if (eventName === 'AVApi' && cmdName === 'switchWindowType' && Array.isArray(payload)) {
        const info = payload[0]
        const callType = info?.callType
        if (peerId && !state.activeAvWcId) {
            state.activeAvWcId = Number(peerId)
        }
        if (!callType) {
            return
        }
        if (state.pendingCall?.callType === 'group') {
            return
        }
        const pc = ensurePendingCall()
        if (callType === 'receiving') {
            pc.direction = 'incoming'
            pc.sawReceiving = true
            emitIncomingIfReady(pc).catch(() => {})
        } else if (callType === 'connecting') {
            if (!pc.reportedConnecting) {
                pc.reportedConnecting = true
                pushEvent('call:connecting', { reason: 'switch_window_connecting' })
            }
        } else if (callType === 'chatting' || callType === 'inCall' || callType === 'connected') {
            if (!pc.reportedActive) {
                pc.reportedActive = true
                pushEvent('call:active', { reason: `switch_window_${callType}` })
            }
        }
        return
    }

    // 3. AVApi: callInfoChange / AVApi-emit: onCallInfoChange
    if (
        (eventName === 'AVApi' && cmdName === 'callInfoChange') ||
        (eventName === 'AVApi-emit' && cmdName === 'onCallInfoChange')
    ) {
        const info = Array.isArray(payload) ? payload[0] : payload
        if (state.pendingCall?.callType === 'group') {
            return
        }
        if (info && typeof info === 'object' && info.peerUid) {
            const pc = ensurePendingCall()
            pc.peerUid = info.peerUid
            if (pc.sawReceiving && !pc.reportedIncoming) {
                emitIncomingIfReady(pc).catch(() => {})
            }
        } else if (info && typeof info === 'object' && Object.keys(info).length === 0) {
            if (state.pendingCall && !state.pendingCall.reportedEnded) {
                emitEndedOnce('call_info_cleared')
            }
        }
        return
    }

    // 4. nodeIKernelAVSDKListener/onS2CActionToAVSDK
    if (eventName === 'ntApi-emit' && cmdName === 'nodeIKernelAVSDKListener/onS2CActionToAVSDK') {
        const actionType = payload?.actionType
        if (state.pendingCall?.callType === 'group') {
            return
        }
        if (actionType === 10) {
            const pc = ensurePendingCall()
            if (!pc.reportedActive) {
                pc.reportedActive = true
                pushEvent('call:active', { reason: 's2c_action_10' })
            }
        } else if (actionType === 14) {
            if (state.pendingCall && !state.pendingCall.reportedEnded) {
                emitEndedOnce('s2c_action_14')
            }
        }
        return
    }

    // 5. AVApi: hide or WindowApi: close on AvWindow
    if (isAvPeer && ((eventName === 'AVApi' && cmdName === 'hide') || (eventName === 'WindowApi' && cmdName === 'close'))) {
        if (state.pendingCall && !state.pendingCall.reportedEnded) {
            emitEndedOnce('av_window_closing')
        }
    }
}

function isAuthRelatedArgs(channel, args) {
    const ch = String(channel || '')
    if (/login|qr|auth/i.test(ch)) {
        return true
    }
    const body = args?.[1]
    if (!body || typeof body !== 'object') {
        return false
    }
    if (Array.isArray(body)) {
        for (const item of body) {
            const cmd = item && typeof item === 'object' ? String(item.cmdName || '') : ''
            if (/onQRCodeGetPicture|LoginListener|LoginService|QRCode/i.test(cmd)) {
                return true
            }
        }
        return false
    }
    const cmd = String(body.cmdName || '')
    if (/onQRCodeGetPicture|LoginListener|LoginService|QRCode/i.test(cmd)) {
        return true
    }
    return false
}

function inspectAuthHints(channel, args) {
    try {
        const authRelated = isAuthRelatedArgs(channel, args)
        if (!authRelated && state.selfUin && state.selfUid) {
            return
        }
        const serialized = JSON.stringify(args)
        if (!serialized) {
            return
        }
        if (
            authRelated ||
            String(channel || '').includes('onQRCodeGetPicture') ||
            serialized.includes('onQRCodeGetPicture') ||
            serialized.includes('pngBase64QrcodeData')
        ) {
            const qrFieldMatch = serialized.match(
                /"pngBase64QrcodeData"\s*:\s*"data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]{120,})"/,
            )
            const match = qrFieldMatch || serialized.match(/data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)/)
            if (match && match[1].length >= 120) {
                state.qrBase64 = match[1]
                pushEvent('auth:state', { loggedIn: false, qrBase64: state.qrBase64 })
            }
        }
        if (!state.selfUin) {
            const uinMatch = serialized.match(/"(?:uin|selfUin|loginUin)"\s*:\s*"?(\d{5,12})"?/)
            if (uinMatch) {
                state.selfUin = Number(uinMatch[1])
            }
        }
        if (!state.selfUid) {
            const uidMatch = serialized.match(/"(?:uid|selfUid)"\s*:\s*"(u_[A-Za-z0-9_-]+)"/)
            if (uidMatch) {
                state.selfUid = uidMatch[1]
            }
        }
    } catch {}
}

function pushEvent(type, data) {
    if (type === 'call:active') {
        setTimeout(() => ensureAvWindowMicOpen('call_active_400ms').catch(() => {}), 400).unref?.()
        setTimeout(() => ensureAvWindowMicOpen('call_active_1500ms').catch(() => {}), 1500).unref?.()
    }
    if (!SECRET) {
        return
    }
    try {
        const payload = Buffer.from(JSON.stringify({ type, data }), 'utf8')
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port: CONTROL_PORT,
                path: '/internal/hook-event',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': payload.length,
                    'X-Voice-Secret': SECRET,
                },
                timeout: 3000,
            },
            (res) => {
                res.resume()
            },
        )
        req.on('error', (err) => {
            state.lastPushError = err?.message || 'push_failed'
        })
        req.on('timeout', () => {
            req.destroy()
        })
        req.write(payload)
        req.end()
    } catch (err) {
        state.lastPushError = err?.message || 'push_exception'
    }
}

function isLoginUrl(url) {
    if (!url || url.startsWith('devtools://')) {
        return false
    }
    return (
        url.includes('login.html') ||
        url.includes('newLogin.html') ||
        url.includes('#/login') ||
        url.includes('/login') ||
        url.includes('renderer/index.html#/login')
    )
}

function updateLoggedInFromUrls() {
    let sawMain = false
    let sawLogin = false
    for (const wc of state.webContentsMap.values()) {
        try {
            if (wc.isDestroyed()) {
                continue
            }
            const url = wc.getURL() || ''
            if (url.includes('#/main/') || url.includes('renderer/index.html#/main')) {
                sawMain = true
            } else if (isLoginUrl(url)) {
                sawLogin = true
            }
            if (url.includes('/av') || url.includes('#/av')) {
                state.activeAvWcId = wc.id
            }
        } catch {}
    }
    if (sawMain && !state.loggedIn) {
        state.loggedIn = true
        state.qrBase64 = null
        pushEvent('auth:state', {
            loggedIn: true,
            selfUin: state.selfUin,
            selfUid: state.selfUid,
        })
        if (!state.groupSyncScheduled) {
            state.groupSyncScheduled = true
            setTimeout(() => {
                state.groupSyncScheduled = false
                syncGroupCallStatusesFromMain().catch(() => {})
            }, 1500).unref?.()
        }
    } else if (!sawMain && sawLogin && state.loggedIn) {
        state.loggedIn = false
        state.groupCallStatuses.clear()
        pushEvent('auth:state', {
            loggedIn: false,
            selfUin: state.selfUin,
            selfUid: state.selfUid,
        })
        pushEvent('group:callStatuses', { statuses: [] })
    }
}

function findMainWc() {
    for (const wc of state.webContentsMap.values()) {
        try {
            if (wc.isDestroyed()) {
                continue
            }
            const url = wc.getURL() || ''
            if (url.includes('#/main/') || url.includes('renderer/index.html#/main')) {
                return wc
            }
        } catch {}
    }
    return null
}

function findLoginWc() {
    let fallbackRendererWc = null
    for (const wc of state.webContentsMap.values()) {
        try {
            if (wc.isDestroyed()) {
                continue
            }
            const url = wc.getURL() || ''
            if (isLoginUrl(url)) {
                return wc
            }
            if (
                !fallbackRendererWc &&
                url.includes('renderer/index.html') &&
                !url.includes('#/main/') &&
                !url.includes('#/av') &&
                !url.includes('/av')
            ) {
                fallbackRendererWc = wc
            }
        } catch {}
    }
    return fallbackRendererWc
}

async function readQrFromLoginDom(loginWc) {
    try {
        const b64 = await loginWc.executeJavaScript(
            `(() => {
                const collectAll = (root, out = []) => {
                    if (!root) return out;
                    const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
                    for (const el of nodes) {
                        out.push(el);
                        if (el.shadowRoot) collectAll(el.shadowRoot, out);
                    }
                    return out;
                };
                const all = collectAll(document);
                const isAvatar = (el) => {
                    const meta = ((el.className || '') + ' ' + (el.getAttribute('alt') || '') + ' ' + (el.id || '')).toLowerCase();
                    return meta.includes('avatar');
                };
                for (const el of all) {
                    if (el.tagName === 'IMG') {
                        if (isAvatar(el)) continue;
                        const src = el.getAttribute('src') || el.src || '';
                        const m = src.match(/^data:image\\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]{120,})$/);
                        if (!m) continue;
                        const rect = el.getBoundingClientRect();
                        if (rect.width >= 90 && rect.height >= 90 && Math.abs(rect.width - rect.height) <= 24) {
                            return m[1];
                        }
                    } else if (el.tagName === 'CANVAS') {
                        if (isAvatar(el)) continue;
                        const rect = el.getBoundingClientRect();
                        if (rect.width >= 90 && rect.height >= 90 && Math.abs(rect.width - rect.height) <= 24) {
                            try {
                                const dataUrl = el.toDataURL('image/png');
                                const m = dataUrl.match(/^data:image\\/png;base64,([A-Za-z0-9+/=]{120,})$/);
                                if (m) return m[1];
                            } catch {}
                        }
                    }
                }
                return null;
            })()`,
            true,
        )
        return typeof b64 === 'string' && b64.length >= 120 ? b64 : null
    } catch (err) {
        console.error('[voice-hook] readQrFromLoginDom error:', err?.message || err)
        return null
    }
}

async function triggerLoginQrRefresh(loginWc, forceRefresh) {
    const peerId = loginWc.id
    try {
        const res = await loginWc.executeJavaScript(
            `(async () => {
                const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                const results = [];
                const force = ${Boolean(forceRefresh)};
                ${FIND_DI_HELPER_SRC}

                const collectAll = (root, out = []) => {
                    if (!root) return out;
                    const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
                    for (const el of nodes) {
                        out.push(el);
                        if (el.shadowRoot) collectAll(el.shadowRoot, out);
                    }
                    return out;
                };

                const findByText = (re) => {
                    const els = collectAll(document);
                    let best = null;
                    let bestArea = Infinity;
                    for (const el of els) {
                        const rect = el.getBoundingClientRect();
                        if (rect.width < 10 || rect.height < 10) continue;
                        const style = window.getComputedStyle(el);
                        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
                        const aria = (el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
                        const inner = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
                        const matched =
                            (aria && aria.length <= 24 && re.test(aria)) ||
                            (inner && inner.length <= 24 && re.test(inner));
                        if (!matched) continue;
                        const area = rect.width * rect.height;
                        if (area < bestArea) {
                            best = el;
                            bestArea = area;
                        }
                    }
                    return best;
                };

                const clickEl = (el) => {
                    if (!el) return;
                    const target = el.closest('button, a, [role="button"], .q-button') || el;
                    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
                    target.click();
                };

                // 1. Dismiss any blocking offline/alert dialog (e.g. "下线通知" -> "确定")
                try {
                    const confirmBtn = findByText(/^(确定|我知道了|知道了)$/);
                    if (confirmBtn) {
                        clickEl(confirmBtn);
                        results.push('clicked_confirm_dialog:' + confirmBtn.tagName);
                        await sleep(350);
                    }
                } catch (e) {
                    results.push('confirm_err:' + String(e));
                }

                // 2. Switch from quick-login ("其他登录方式") or password screen ("扫码登录") to QR view, or refresh expired QR
                try {
                    const refreshBtn = findByText(/刷新二维码|二维码已失效|点击刷新|重新获取/);
                    if (refreshBtn) {
                        clickEl(refreshBtn);
                        results.push('clicked_refresh:' + refreshBtn.tagName);
                        await sleep(250);
                    } else {
                        const otherBtn = findByText(/^(其他登录方式|使用其他方式登录|切换账号)$/);
                        if (otherBtn) {
                            clickEl(otherBtn);
                            results.push('clicked_other_login:' + otherBtn.tagName);
                            await sleep(450);
                        }
                        const qrTabBtn = findByText(/^(扫码登录|二维码登录|扫码)$/);
                        if (qrTabBtn) {
                            clickEl(qrTabBtn);
                            results.push('clicked_qr_tab:' + qrTabBtn.tagName);
                            await sleep(300);
                        } else if (force) {
                            const forceRefreshBtn = findByText(/刷新/);
                            if (forceRefreshBtn) {
                                clickEl(forceRefreshBtn);
                                results.push('clicked_force_refresh:' + forceRefreshBtn.tagName);
                                await sleep(200);
                            }
                        }
                    }
                } catch (e) {
                    results.push('nav_err:' + String(e));
                }

                // 3. Try NTQQ DI container login service if available
                try {
                    const loginSvc = __findSingleton((c) => typeof c.getQRCodePicture === 'function');
                    if (loginSvc) {
                        loginSvc.getQRCodePicture();
                        results.push('di_getQRCodePicture');
                    }
                } catch (e) {
                    results.push('di_err:' + String(e));
                }

                // 4. Fallback to window.ipcRenderer if exposed
                try {
                    if (window.ipcRenderer && typeof window.ipcRenderer.send === 'function') {
                        window.ipcRenderer.send('RM_IPCFROM_RENDERER${peerId}', {
                            type: 'request',
                            callbackId: 'voice-qr-' + Date.now(),
                            eventName: 'ntApi',
                            peerId: ${peerId},
                        }, {
                            cmdName: 'nodeIKernelLoginService/getQRCodePicture',
                            cmdType: 'invoke',
                            payload: [],
                        });
                        results.push('ipcRenderer_send');
                    }
                } catch {}

                const visibleText = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 160);
                return { results, visibleText };
            })()`,
            true,
        )
        console.log('[voice-hook] triggerLoginQrRefresh:', JSON.stringify(res))
        return res
    } catch (err) {
        console.error('[voice-hook] triggerLoginQrRefresh error:', err?.message || err)
        return { results: [], error: err?.message || String(err) }
    }
}

function findAvWc() {
    if (state.activeAvWcId !== null) {
        const wc = state.webContentsMap.get(state.activeAvWcId)
        if (wc && !wc.isDestroyed()) {
            return wc
        }
        state.activeAvWcId = null
    }
    for (const wc of state.webContentsMap.values()) {
        try {
            if (wc.isDestroyed()) {
                continue
            }
            const url = wc.getURL() || ''
            if (url.includes('/av') || url.includes('#/av')) {
                state.activeAvWcId = wc.id
                return wc
            }
        } catch {}
    }
    return null
}

async function waitForAvWindow(timeoutMs = 2500, intervalMs = 150) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        updateLoggedInFromUrls()
        const wc = findAvWc()
        if (wc) {
            return wc
        }
        await new Promise((r) => setTimeout(r, intervalMs))
    }
    updateLoggedInFromUrls()
    return findAvWc()
}

async function ensureAvWindowMicOpen(reason = 'check') {
    if (state.desiredMuted) {
        return { ok: true, skipped: 'desired_muted' }
    }
    const avWc = findAvWc()
    if (!avWc) {
        return { ok: false, skipped: 'no_av_window' }
    }
    const selfUinJson = JSON.stringify(Number(state.selfUin || 0))
    const selfUidJson = JSON.stringify(String(state.selfUid || ''))
    const res = await avWc
        .executeJavaScript(
            `(async () => {
                ${FIND_DI_HELPER_SRC}
                const selfUin = ${selfUinJson};
                const selfUid = ${selfUidJson};
                const avStore = __findSingleton((c) => 'membersInCall' in c || 'isMicroOpen' in c);
                const avWrap =
                    __findSingleton((c) => typeof c.onGroupReject === 'function' && typeof c.quit === 'function') ||
                    __findSingleton((c) => typeof c.onC2CReject === 'function' && typeof c.quit === 'function');

                let micOffByAdmin = false;
                let storeClosed = false;
                if (avStore) {
                    if (avStore.isMicroOpen === false) {
                        storeClosed = true;
                    }
                    const buckets = [];
                    if (Array.isArray(avStore.membersInCall)) buckets.push(...avStore.membersInCall);
                    if (Array.isArray(avStore.members)) buckets.push(...avStore.members);
                    else if (avStore.members instanceof Map) buckets.push(...avStore.members.values());
                    else if (avStore.members && typeof avStore.members === 'object') buckets.push(...Object.values(avStore.members));
                    for (const m of buckets) {
                        if (!m || typeof m !== 'object') continue;
                        const isSelf =
                            Boolean(m.isSelf) ||
                            (selfUin > 0 && Number(m.uin || m.memberUin || 0) === selfUin) ||
                            (selfUid && String(m.uid || '') === selfUid);
                        if (isSelf) {
                            if (Number(m.isMicOffByAdmin || 0) !== 0) {
                                micOffByAdmin = true;
                            } else if (m.isMicroOpen === false) {
                                storeClosed = true;
                            }
                        }
                    }
                }
                if (micOffByAdmin) {
                    return { ok: true, skipped: 'mic_off_by_admin' };
                }

                const openMicBtn = Array.from(
                    document.querySelectorAll('button, [role=button], [aria-label], [title]'),
                ).find((el) => {
                    const label = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).trim();
                    const text = (el.innerText || '').trim();
                    const combined = label || text;
                    if (/关闭麦克风|禁用麦克风/.test(combined)) return false;
                    return /^(开启麦克风|打开麦克风|取消静音)$/.test(combined);
                });

                if (!storeClosed && !openMicBtn) {
                    return { ok: true, alreadyOpen: true };
                }
                if (openMicBtn) {
                    openMicBtn.click();
                    return { ok: true, method: 'dom_open_mic' };
                }
                if (avWrap && typeof avWrap.setMicroOpen === 'function') {
                    await avWrap.setMicroOpen(true);
                    return { ok: true, method: 'avWrap.setMicroOpen' };
                }
                if (avWrap && typeof avWrap.openMicro === 'function') {
                    await avWrap.openMicro();
                    return { ok: true, method: 'avWrap.openMicro' };
                }
                if (avStore && typeof avStore.setMicroOpen === 'function') {
                    await avStore.setMicroOpen(true);
                    return { ok: true, method: 'avStore.setMicroOpen' };
                }
                if (avWrap && typeof avWrap.toggleMicro === 'function' && avStore?.isMicroOpen === false) {
                    await avWrap.toggleMicro();
                    return { ok: true, method: 'avWrap.toggleMicro' };
                }
                return { ok: false, error: 'mic_unmute_unavailable', storeClosed };
            })()`,
            true,
        )
        .catch((err) => ({ ok: false, error: String(err) }))
    if (res?.method) {
        console.log(`[voice-hook] ensured AvWindow mic open (${reason}): ${res.method}`)
    }
    return res
}

function findWindowByWcId(wcId) {
    for (const win of state.windows.values()) {
        try {
            if (!win.isDestroyed() && win.webContents && win.webContents.id === wcId) {
                return win
            }
        } catch {}
    }
    return null
}

const FIND_DI_HELPER_SRC = `
function __getDiRoot() {
    const app = document.querySelector('#app')?.__vue_app__;
    if (!app) return null;
    const seenVN = new Set(), seenInst = new Set();
    let wrapper = null;
    function walkVN(vn) {
        if (!vn || typeof vn !== 'object' || seenVN.has(vn) || wrapper) return;
        seenVN.add(vn);
        if (vn.component && !seenInst.has(vn.component)) {
            seenInst.add(vn.component);
            if (vn.component.setupState?.qq_container__vue) {
                wrapper = vn.component.setupState.qq_container__vue;
                return;
            }
            if (vn.component.subTree) walkVN(vn.component.subTree);
            if (vn.component.suspense?.activeBranch) walkVN(vn.component.suspense.activeBranch);
        }
        if (vn.ssContent) walkVN(vn.ssContent);
        if (Array.isArray(vn.children)) for (const c of vn.children) walkVN(c);
        if (Array.isArray(vn.dynamicChildren)) for (const c of vn.dynamicChildren) walkVN(c);
    }
    walkVN(app._container?._vnode);
    if (!wrapper) return null;
    return wrapper.root || wrapper;
}
function __findDiMap() {
    const root = __getDiRoot();
    return root?.container?._bindingDictionary?._map || null;
}
function __findSingleton(predicate) {
    const map = __findDiMap();
    if (!map) return null;
    for (const [, list] of map.entries()) {
        for (const b of (list || [])) {
            if (b?.cache && predicate(b.cache)) return b.cache;
        }
    }
    return null;
}
async function __ensureAvEntry(targetUid, targetUin) {
    const findNow = () => {
        const root = __getDiRoot();
        const map = root?.container?._bindingDictionary?._map;
        if (!map) return { avEntry: null, loadedVia: 'no_di_map' };
        for (const [k, list] of map.entries()) {
            for (const b of (list || [])) {
                if (b?.cache && typeof b.cache.startC2CCall === 'function') {
                    return { avEntry: b.cache, loadedVia: 'cache' };
                }
                const proto = b?.implementationType?.prototype;
                if (proto && typeof proto.startC2CCall === 'function') {
                    try {
                        const inst = root.get(k);
                        if (inst && typeof inst.startC2CCall === 'function') {
                            return { avEntry: inst, loadedVia: 'di_get' };
                        }
                    } catch {}
                }
            }
        }
        return { avEntry: null, loadedVia: 'not_found' };
    };
    let found = findNow();
    if (found.avEntry) return found;
    if (targetUid) {
        const nav = __findSingleton(
            (c) => typeof c.jumpNewAio === 'function' && typeof c.jumpAio === 'function',
        );
        if (nav) {
            try {
                await nav.jumpNewAio({ peerUid: String(targetUid), chatType: 1 }, '');
            } catch {}
            for (let i = 0; i < 24; i++) {
                await new Promise((r) => setTimeout(r, 150));
                found = findNow();
                if (found.avEntry) {
                    return { avEntry: found.avEntry, loadedVia: 'jumpNewAio' };
                }
            }
        }
    }
    return { avEntry: null, loadedVia: 'not_found' };
}
`

async function lookupBuddy(peerUinOrUid) {
    const mainWc = findMainWc()
    if (!mainWc) {
        return null
    }
    const key = JSON.stringify(String(peerUinOrUid))
    const code = `(async () => {
        ${FIND_DI_HELPER_SRC}
        const contactStore = __findSingleton(
            (c) => typeof c.getBuddySimpleInfoByUin === 'function' && typeof c.getBuddySimpleInfoByUid === 'function',
        );
        if (!contactStore) return null;
        const rawKey = ${key};
        let info = null;
        if (rawKey.startsWith('u_')) {
            info = contactStore.getBuddySimpleInfoByUid?.(rawKey);
        } else {
            info = contactStore.getBuddySimpleInfoByUin?.(rawKey);
        }
        if (!info) return null;
        return {
            uid: info.uid || info.coreInfo?.uid || '',
            uin: info.uin || info.coreInfo?.uin || '',
            nick: info.coreInfo?.nick || info.nick || '',
            remark: info.coreInfo?.remark || info.remark || '',
        };
    })()`
    return mainWc.executeJavaScript(code, true)
}

async function lookupGroup(groupCode) {
    const mainWc = findMainWc()
    if (!mainWc) {
        return null
    }
    const key = JSON.stringify(String(groupCode))
    const code = `(() => {
        ${FIND_DI_HELPER_SRC}
        const contactStore = __findSingleton(
            (c) => typeof c.getBuddySimpleInfoByUin === 'function' && (c.groupMap || typeof c.isInGroup === 'function'),
        );
        if (!contactStore) return null;
        const rawKey = ${key};
        const g = contactStore.groupMap?.get?.(rawKey) || contactStore.groupMap?.[rawKey] || null;
        if (!g) return null;
        return {
            groupCode: String(g.groupCode || rawKey),
            groupName: String(g.groupName || ''),
            memberCount: Number(g.memberCount || 0),
        };
    })()`
    return mainWc.executeJavaScript(code, true)
}

async function invokeGroupLeave() {
    const avWc = findAvWc()
    if (!avWc) {
        return { ok: true, alreadyClosed: true }
    }
    const code = `(async () => {
        ${FIND_DI_HELPER_SRC}
        const avWrap =
            __findSingleton((c) => typeof c.onGroupReject === 'function' && typeof c.quit === 'function') ||
            __findSingleton((c) => typeof c.onC2CReject === 'function' && typeof c.quit === 'function');
        const errors = [];
        const leaveBtn = document.querySelector('[aria-label="退出通话"]');
        if (leaveBtn) {
            try {
                leaveBtn.click();
                return { ok: true, method: 'dom:退出通话' };
            } catch (e) { errors.push('dom:' + String(e)); }
        }
        if (avWrap && typeof avWrap.quit === 'function') {
            try {
                await avWrap.quit();
                return { ok: true, method: 'avWrap.quit' };
            } catch (e) { errors.push('avWrap.quit:' + String(e)); }
        }
        const buttons = Array.from(document.querySelectorAll('button, [role=button], [aria-label], [title]'));
        for (const el of buttons) {
            const txt = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '') + ' ' + (el.innerText || '')).trim();
            if (/退出通话|退出|离开/.test(txt)) {
                el.click();
                return { ok: true, method: 'dom:' + txt };
            }
        }
        return { ok: false, error: errors.join('; ') || 'group_leave_unavailable' };
    })()`
    return avWc.executeJavaScript(code, true)
}

async function invokeAvWrapAction(action, peerUid = '') {
    const avWc = findAvWc()
    if (!avWc) {
        return { ok: false, error: 'av_window_not_found' }
    }
    const actionJson = JSON.stringify(action)
    const peerUidJson = JSON.stringify(peerUid || '')
    const code = `(async () => {
        ${FIND_DI_HELPER_SRC}
        const avWrap =
            __findSingleton((c) => typeof c.onC2CReject === 'function' && typeof c.quit === 'function') ||
            __findSingleton(
                (c) => typeof c.handleIndependentInviteDialogAccept === 'function' && typeof c.quit === 'function',
            );
        const avSdk = __findSingleton((c) => typeof c.accept === 'function' && typeof c.quit === 'function' && c.sdk);
        const getMethods = (obj) => {
            if (!obj) return null;
            const proto = Object.getPrototypeOf(obj) || {};
            return Object.getOwnPropertyNames(proto).filter((m) => m !== 'constructor');
        };
        const avWrapMethods = getMethods(avWrap);
        const clickByLabel = (regex) => {
            const els = Array.from(document.querySelectorAll('button, [role=button], [aria-label], [title], .btn, .icon-item'));
            for (const el of els) {
                const txt = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '') + ' ' + (el.innerText || '')).trim();
                if (txt && regex.test(txt)) {
                    el.click();
                    return txt;
                }
            }
            return null;
        };
        const action = ${actionJson};
        const peerUid = ${peerUidJson};
        const errors = [];
        try {
            if (action === 'accept') {
                if (avWrap && typeof avWrap.accept === 'function') {
                    try {
                        await avWrap.accept();
                        return { ok: true, method: 'avWrap.accept', methods: avWrapMethods };
                    } catch (e) { errors.push('avWrap.accept:' + String(e)); }
                }
                if (avSdk && typeof avSdk.accept === 'function') {
                    try {
                        await avSdk.accept({});
                        return { ok: true, method: 'avSdk.accept', methods: avWrapMethods };
                    } catch (e) { errors.push('avSdk.accept:' + String(e)); }
                }
                const clicked = clickByLabel(/接听/);
                if (clicked) {
                    return { ok: true, method: 'dom:' + clicked, methods: avWrapMethods };
                }
                return { ok: false, error: errors.join('; ') || 'accept_unavailable', methods: avWrapMethods };
            }
            if (action === 'reject') {
                if (avWrap && typeof avWrap.reject === 'function') {
                    try {
                        await avWrap.reject();
                        return { ok: true, method: 'avWrap.reject', methods: avWrapMethods };
                    } catch (e) { errors.push('avWrap.reject:' + String(e)); }
                }
                if (avWrap && typeof avWrap.hangup === 'function') {
                    try {
                        await avWrap.hangup();
                        return { ok: true, method: 'avWrap.hangup', methods: avWrapMethods };
                    } catch (e) { errors.push('avWrap.hangup:' + String(e)); }
                }
                if (avSdk && typeof avSdk.reject === 'function') {
                    try {
                        await avSdk.reject({ rejectReason: 0 });
                        return { ok: true, method: 'avSdk.reject', methods: avWrapMethods };
                    } catch (e) { errors.push('avSdk.reject:' + String(e)); }
                }
                const clicked = clickByLabel(/拒绝|挂断/);
                if (clicked) {
                    return { ok: true, method: 'dom:' + clicked, methods: avWrapMethods };
                }
                return { ok: false, error: errors.join('; ') || 'reject_unavailable', methods: avWrapMethods };
            }
            if (action === 'hangup') {
                if (avWrap && typeof avWrap.hangup === 'function') {
                    try {
                        await avWrap.hangup();
                        return { ok: true, method: 'avWrap.hangup', methods: avWrapMethods };
                    } catch (e) { errors.push('avWrap.hangup:' + String(e)); }
                }
                if (avWrap && typeof avWrap.quit === 'function') {
                    try {
                        await avWrap.quit();
                        return { ok: true, method: 'avWrap.quit', methods: avWrapMethods };
                    } catch (e) { errors.push('avWrap.quit:' + String(e)); }
                }
                if (avSdk) {
                    let sdkOk = false;
                    if (typeof avSdk.close === 'function') {
                        try {
                            await avSdk.close({ peerUid, closeReason: 0 });
                            sdkOk = true;
                        } catch (e) { errors.push('avSdk.close:' + String(e)); }
                    }
                    if (typeof avSdk.quit === 'function') {
                        try {
                            await avSdk.quit({ sceneId: 0 });
                            sdkOk = true;
                        } catch (e) { errors.push('avSdk.quit:' + String(e)); }
                    }
                    if (sdkOk) {
                        return { ok: true, method: 'avSdk.close+quit', methods: avWrapMethods, warnings: errors };
                    }
                }
                const clicked = clickByLabel(/挂断|取消/);
                if (clicked) {
                    return { ok: true, method: 'dom:' + clicked, methods: avWrapMethods };
                }
                return { ok: false, error: errors.join('; ') || 'hangup_unavailable', methods: avWrapMethods };
            }
            return { ok: false, error: 'unknown_action', methods: avWrapMethods };
        } catch (err) {
            return { ok: false, error: String(err), methods: avWrapMethods };
        }
    })()`
    const res = await avWc.executeJavaScript(code, true)
    if (res?.methods && !state.avWrapMethodsLogged) {
        state.avWrapMethodsLogged = true
        console.log(`[voice-hook] high-level AVWrapStore methods: ${res.methods.join(', ')}`)
    }
    return res
}

function getWindowSnapshots() {
    const out = []
    for (const [id, win] of state.windows.entries()) {
        try {
            if (win.isDestroyed()) {
                state.windows.delete(id)
                continue
            }
            const wc = win.webContents
            out.push({
                id,
                wcId: wc && !wc.isDestroyed() ? wc.id : null,
                url: wc && !wc.isDestroyed() ? wc.getURL() : '',
                title: typeof win.getTitle === 'function' ? win.getTitle() : '',
                visible: typeof win.isVisible === 'function' ? win.isVisible() : null,
                bounds: typeof win.getBounds === 'function' ? win.getBounds() : null,
            })
        } catch {}
    }
    for (const [wcId, wc] of state.webContentsMap.entries()) {
        try {
            if (wc.isDestroyed()) {
                state.webContentsMap.delete(wcId)
                continue
            }
            const already = out.some((entry) => entry.wcId === wcId)
            if (!already) {
                out.push({
                    id: null,
                    wcId,
                    url: wc.getURL(),
                    title: typeof wc.getTitle === 'function' ? wc.getTitle() : '',
                    visible: null,
                    bounds: null,
                })
            }
        } catch {}
    }
    return out
}

function patchIpcMain(ipcMain) {
    if (!ipcMain || ipcMain.__voiceSidecarPatched) {
        return
    }
    ipcMain.__voiceSidecarPatched = true

    for (const methodName of ['on', 'once']) {
        const orig = ipcMain[methodName]
        if (typeof orig !== 'function') {
            continue
        }
        ipcMain[methodName] = function patchedIpcOn(channel, listener) {
            state.ipcChannels.add(`${methodName}:${String(channel)}`)
            if (typeof listener !== 'function') {
                return orig.call(this, channel, listener)
            }
            const wrapped = function wrappedListener(event, ...args) {
                const header = args[0]
                const body = args[1]
                if (
                    String(channel).startsWith('RM_IPCFROM_RENDERER') &&
                    header?.eventName === 'ntApi' &&
                    BLOCK_MSG_READ_REGEX.test(String(body?.cmdName || ''))
                ) {
                    state.blockedMsgReadCount += 1
                    const peerId = header.peerId ?? event?.sender?.id
                    if (header.callbackId && event?.sender && !event.sender.isDestroyed()) {
                        try {
                            event.sender.send(
                                `RM_IPCFROM_MAIN${peerId}`,
                                {
                                    callbackId: header.callbackId,
                                    promiseStatue: 'full',
                                    type: 'response',
                                    eventName: 'ntApi',
                                    peerId,
                                },
                                { result: 0, errMsg: '' },
                            )
                        } catch {}
                    }
                    return
                }
                recordIpcEvent('up:' + methodName, channel, { wcId: event?.sender?.id ?? null }, args)
                return listener.call(this, event, ...args)
            }
            return orig.call(this, channel, wrapped)
        }
    }

    if (typeof ipcMain.handle === 'function') {
        const origHandle = ipcMain.handle
        ipcMain.handle = function patchedIpcHandle(channel, listener) {
            state.ipcChannels.add(`handle:${String(channel)}`)
            if (typeof listener !== 'function') {
                return origHandle.call(this, channel, listener)
            }
            const wrapped = async function wrappedHandler(event, ...args) {
                recordIpcEvent('up:handle', channel, { wcId: event?.sender?.id ?? null }, args)
                return listener.call(this, event, ...args)
            }
            return origHandle.call(this, channel, wrapped)
        }
    }
}

function patchWebContents(wc) {
    if (!wc || wc.__voiceSidecarPatched) {
        return
    }
    wc.__voiceSidecarPatched = true
    const wcId = wc.id
    state.webContentsMap.set(wcId, wc)

    if (typeof wc.send === 'function') {
        const origSend = wc.send
        wc.send = function patchedSend(channel, ...args) {
            recordIpcEvent('down:send', channel, { wcId }, args)
            return origSend.call(this, channel, ...args)
        }
    }

    wc.on('did-navigate', () => updateLoggedInFromUrls())
    wc.on('did-navigate-in-page', () => updateLoggedInFromUrls())
    wc.on('did-finish-load', () => updateLoggedInFromUrls())
    wc.on('destroyed', () => {
        state.webContentsMap.delete(wcId)
        if (state.activeAvWcId !== null && Number(wcId) === Number(state.activeAvWcId)) {
            state.activeAvWcId = null
            resetPendingCall()
            pushEvent('call:windowClosed', { reason: 'av_webcontents_destroyed', wcId })
        }
        updateLoggedInFromUrls()
    })
}

function hookElectron(electron) {
    if (!electron || state.electronHooked) {
        return
    }
    state.electronHooked = true
    state.electronApp = electron.app || null

    try {
        patchIpcMain(electron.ipcMain)
    } catch (err) {
        console.error('[voice-hook] failed to patch ipcMain:', err?.message)
    }

    try {
        electron.app.on('web-contents-created', (_event, wc) => {
            try {
                patchWebContents(wc)
            } catch {}
        })
        electron.app.on('browser-window-created', (_event, win) => {
            try {
                const winId = win.id
                state.windows.set(winId, win)
                const wcId = win.webContents ? win.webContents.id : null
                if (win.webContents) {
                    patchWebContents(win.webContents)
                }
                win.on('closed', () => {
                    state.windows.delete(winId)
                    if (wcId !== null && state.activeAvWcId !== null && Number(wcId) === Number(state.activeAvWcId)) {
                        state.activeAvWcId = null
                        resetPendingCall()
                        pushEvent('call:windowClosed', { reason: 'av_window_closed', wcId })
                    }
                })
                updateLoggedInFromUrls()
            } catch {}
        })
    } catch (err) {
        console.error('[voice-hook] failed to attach app listeners:', err?.message)
    }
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

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = []
        let total = 0
        req.on('data', (chunk) => {
            total += chunk.length
            if (total > 1024 * 1024) {
                reject(new Error('body_too_large'))
                req.destroy()
                return
            }
            chunks.push(chunk)
        })
        req.on('end', () => {
            if (total === 0) {
                resolve({})
                return
            }
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
            } catch (err) {
                reject(err)
            }
        })
        req.on('error', reject)
    })
}

function startHookServer() {
    if (state.hookServerStarted) {
        return
    }
    state.hookServerStarted = true

    const server = http.createServer(async (req, res) => {
        let parsedUrl
        try {
            parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
        } catch {
            sendJson(res, 400, { ok: false, error: 'invalid_url' })
            return
        }

        if (!isAuthorized(req)) {
            sendJson(res, 401, { ok: false, error: 'unauthorized' })
            return
        }

        const pathname = parsedUrl.pathname
        const method = req.method || 'GET'

        try {
            if (pathname === '/hook/state' && method === 'GET') {
                updateLoggedInFromUrls()
                sendJson(res, 200, {
                    ok: true,
                    electronHooked: state.electronHooked,
                    loggedIn: state.loggedIn,
                    selfUin: state.selfUin,
                    selfUid: state.selfUid,
                    activeAvWcId: state.activeAvWcId,
                    blockedMsgReadCount: state.blockedMsgReadCount,
                    hasQr: Boolean(state.qrBase64),
                    captureAllActive: Date.now() < state.captureAllUntil,
                    ipcHandlerCount: state.ipcChannels.size,
                    ipcHandlers: Array.from(state.ipcChannels).sort(),
                    ipcEventCount: state.ipcEvents.length,
                    windows: getWindowSnapshots(),
                    lastPushError: state.lastPushError,
                })
                return
            }

            if (pathname === '/hook/ipc-log' && method === 'GET') {
                const limit = Math.min(Math.max(Number(parsedUrl.searchParams.get('limit') || 100), 1), MAX_IPC_EVENTS)
                const filter = (parsedUrl.searchParams.get('filter') || '').toLowerCase()
                let events = state.ipcEvents
                if (filter) {
                    events = events.filter(
                        (e) =>
                            e.channel.toLowerCase().includes(filter) ||
                            JSON.stringify(e.args || '').toLowerCase().includes(filter),
                    )
                }
                sendJson(res, 200, {
                    ok: true,
                    total: events.length,
                    events: events.slice(-limit),
                })
                return
            }

            if (pathname === '/hook/capture-all' && method === 'POST') {
                const body = await readJsonBody(req)
                const enabled = Boolean(body?.enabled)
                state.captureAllUntil = enabled ? Date.now() + CAPTURE_ALL_TTL_MS : 0
                sendJson(res, 200, {
                    ok: true,
                    captureAllActive: enabled,
                    expiresAt: state.captureAllUntil || null,
                })
                return
            }

            if (pathname.startsWith('/hook/buddy/') && method === 'GET') {
                if (!ENABLE_DEBUG_PROBE) {
                    sendJson(res, 403, { ok: false, error: 'debug_probe_disabled' })
                    return
                }
                const target = decodeURIComponent(pathname.slice('/hook/buddy/'.length))
                const buddy = await lookupBuddy(target)
                if (!buddy) {
                    sendJson(res, 404, { ok: false, error: 'buddy_not_found' })
                    return
                }
                sendJson(res, 200, { ok: true, buddy })
                return
            }

            if (pathname === '/hook/eval' && method === 'POST') {
                if (!ENABLE_DEBUG_PROBE) {
                    sendJson(res, 403, { ok: false, error: 'debug_probe_disabled' })
                    return
                }
                const body = await readJsonBody(req)
                const windowMatch = String(body?.windowMatch || '#/main/')
                const code = String(body?.code || '')
                if (!code) {
                    sendJson(res, 400, { ok: false, error: 'missing_code' })
                    return
                }
                let targetWc = null
                if (windowMatch === 'AvWindow') {
                    targetWc = findAvWc()
                } else {
                    for (const wc of state.webContentsMap.values()) {
                        try {
                            if (wc.isDestroyed()) {
                                continue
                            }
                            const url = wc.getURL() || ''
                            if (url.includes(windowMatch)) {
                                targetWc = wc
                                break
                            }
                        } catch {}
                    }
                }
                if (!targetWc) {
                    sendJson(res, 404, { ok: false, error: 'window_not_found', windowMatch })
                    return
                }
                const result = await targetWc.executeJavaScript(code, true)
                sendJson(res, 200, { ok: true, wcId: targetWc.id, url: targetWc.getURL(), result })
                return
            }

            if (pathname === '/hook/qr' && method === 'GET') {
                updateLoggedInFromUrls()
                if (state.loggedIn) {
                    sendJson(res, 200, { ok: true, loggedIn: true })
                    return
                }
                const forceRefresh =
                    parsedUrl.searchParams.get('refresh') === '1' ||
                    parsedUrl.searchParams.get('refresh') === 'true'
                const previousQr = state.qrBase64
                if (forceRefresh) {
                    state.qrBase64 = null
                }
                if (!state.qrBase64) {
                    const loginWc = findLoginWc()
                    if (!loginWc) {
                        sendJson(res, 503, {
                            ok: false,
                            loggedIn: false,
                            error: 'login_window_not_found',
                        })
                        return
                    }
                    if (!forceRefresh) {
                        const existingDomQr = await readQrFromLoginDom(loginWc)
                        if (existingDomQr) {
                            state.qrBase64 = existingDomQr
                        }
                    }
                    if (!state.qrBase64) {
                        await triggerLoginQrRefresh(loginWc, forceRefresh)
                        for (let i = 0; i < 15 && !state.qrBase64 && !state.loggedIn; i++) {
                            await new Promise((r) => setTimeout(r, 200))
                            updateLoggedInFromUrls()
                            if (state.loggedIn || state.qrBase64) {
                                break
                            }
                            if (i % 2 === 1) {
                                const domQr = await readQrFromLoginDom(loginWc)
                                if (domQr && (!forceRefresh || domQr !== previousQr || i >= 9)) {
                                    state.qrBase64 = domQr
                                    break
                                }
                            }
                        }
                    }
                    if (state.loggedIn) {
                        sendJson(res, 200, { ok: true, loggedIn: true })
                        return
                    }
                    if (!state.qrBase64) {
                        sendJson(res, 503, {
                            ok: false,
                            loggedIn: false,
                            error: 'qr_not_ready',
                            loginUrl: loginWc.getURL() || undefined,
                        })
                        return
                    }
                }
                sendJson(res, 200, {
                    ok: true,
                    loggedIn: state.loggedIn,
                    qrBase64: state.qrBase64,
                })
                return
            }

            if (pathname === '/hook/relogin' && method === 'POST') {
                updateLoggedInFromUrls()
                resetPendingCall()
                const avWc = findAvWc()
                if (avWc) {
                    const avWin = findWindowByWcId(avWc.id)
                    if (avWin && !avWin.isDestroyed()) {
                        try {
                            avWin.close()
                        } catch {}
                    }
                }

                const pollQrFromLogin = async (loginWc, previousQr) => {
                    await triggerLoginQrRefresh(loginWc, true)
                    for (let i = 0; i < 15 && !state.qrBase64 && !state.loggedIn; i++) {
                        await new Promise((r) => setTimeout(r, 200))
                        updateLoggedInFromUrls()
                        if (state.loggedIn || state.qrBase64) {
                            break
                        }
                        if (i % 2 === 1) {
                            const domQr = await readQrFromLoginDom(loginWc)
                            if (domQr && (domQr !== previousQr || i >= 9)) {
                                state.qrBase64 = domQr
                                break
                            }
                        }
                    }
                }

                const previousQr = state.qrBase64
                state.qrBase64 = null

                if (!state.loggedIn) {
                    const loginWc = findLoginWc()
                    if (loginWc) {
                        await pollQrFromLogin(loginWc, previousQr)
                        sendJson(res, 200, {
                            ok: true,
                            loggedIn: state.loggedIn,
                            qrBase64: state.qrBase64 || undefined,
                            method: 'login_window_refresh',
                        })
                        return
                    }
                }

                const mainWc = findMainWc()
                let logoutMethod = null
                if (mainWc) {
                    const peerId = mainWc.id
                    try {
                        const logoutRes = await mainWc.executeJavaScript(
                            `(async () => {
                                ${FIND_DI_HELPER_SRC}
                                const tried = [];
                                const map = __findDiMap();
                                if (map) {
                                    for (const [, list] of map.entries()) {
                                        for (const b of (list || [])) {
                                            const c = b?.cache;
                                            if (!c || typeof c !== 'object') continue;
                                            for (const fnName of ['logout', 'logOut', 'quitAccount', 'switchAccount']) {
                                                if (typeof c[fnName] === 'function') {
                                                    const ctorName = String(c.constructor?.name || '');
                                                    if (/login|account|auth|user|setting/i.test(ctorName) || typeof c.getQRCodePicture === 'function' || 'isLogin' in c) {
                                                        try {
                                                            await c[fnName]();
                                                            return { ok: true, method: 'di:' + ctorName + '.' + fnName };
                                                        } catch (e) {
                                                            tried.push(ctorName + '.' + fnName + ':' + String(e));
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                                try {
                                    if (window.ipcRenderer && typeof window.ipcRenderer.send === 'function') {
                                        window.ipcRenderer.send('RM_IPCFROM_RENDERER${peerId}', {
                                            type: 'request',
                                            callbackId: 'voice-logout-' + Date.now(),
                                            eventName: 'ntApi',
                                            peerId: ${peerId},
                                        }, {
                                            cmdName: 'nodeIKernelLoginService/logout',
                                            cmdType: 'invoke',
                                            payload: [{ isClearLoginData: false }],
                                        });
                                        return { ok: true, method: 'ipc:nodeIKernelLoginService/logout', tried };
                                    }
                                } catch (e) {
                                    tried.push('ipc:' + String(e));
                                }
                                return { ok: false, tried };
                            })()`,
                            true,
                        )
                        if (logoutRes?.ok) {
                            logoutMethod = logoutRes.method || 'renderer_logout'
                        }
                    } catch (err) {
                        console.warn('[voice-hook] graceful logout attempt failed:', err?.message || err)
                    }

                    for (let i = 0; i < 18; i++) {
                        await new Promise((r) => setTimeout(r, 200))
                        updateLoggedInFromUrls()
                        if (!findMainWc() && findLoginWc()) {
                            break
                        }
                    }
                }

                updateLoggedInFromUrls()
                const loginWcAfter = findLoginWc()
                if (!findMainWc() && loginWcAfter) {
                    state.loggedIn = false
                    state.selfUin = null
                    state.selfUid = null
                    state.qrBase64 = null
                    state.groupCallStatuses.clear()
                    pushEvent('auth:state', { loggedIn: false, selfUin: null, selfUid: null, qrBase64: null })
                    pushEvent('group:callStatuses', { statuses: [] })
                    await pollQrFromLogin(loginWcAfter, previousQr)
                    sendJson(res, 200, {
                        ok: true,
                        loggedIn: state.loggedIn,
                        qrBase64: state.qrBase64 || undefined,
                        method: logoutMethod || 'graceful_logout',
                    })
                    return
                }

                // Fallback: cleanly exit NTQQ so start-qq.sh relaunches it into the login flow.
                state.loggedIn = false
                state.selfUin = null
                state.selfUid = null
                state.qrBase64 = null
                state.groupCallStatuses.clear()
                pushEvent('auth:state', { loggedIn: false, selfUin: null, selfUid: null, qrBase64: null })
                pushEvent('group:callStatuses', { statuses: [] })
                sendJson(res, 200, {
                    ok: true,
                    loggedIn: false,
                    restarting: true,
                    method: 'process_restart',
                })
                setTimeout(() => {
                    try {
                        if (state.electronApp && typeof state.electronApp.exit === 'function') {
                            state.electronApp.exit(0)
                            return
                        }
                    } catch {}
                    process.exit(0)
                }, 150).unref?.()
                return
            }

            if (pathname === '/hook/check-dial-ready' && method === 'GET') {
                if (!ENABLE_DEBUG_PROBE) {
                    sendJson(res, 403, { ok: false, error: 'debug_probe_disabled' })
                    return
                }
                const mainWc = findMainWc()
                if (!mainWc) {
                    sendJson(res, 503, { ok: false, error: 'main_window_not_found' })
                    return
                }
                const targetUid = parsedUrl.searchParams.get('uid') || ''
                const checkRes = await mainWc.executeJavaScript(
                    `(async () => {
                        ${FIND_DI_HELPER_SRC}
                        const root = __getDiRoot();
                        const map = root?.container?._bindingDictionary?._map;
                        if (map) {
                            for (const [k, list] of map.entries()) {
                                for (const b of (list || [])) {
                                    if (b?.cache && typeof b.cache.startC2CCall === 'function') {
                                        return { ok: true, readyVia: 'di_cache', totalBindings: map.size };
                                    }
                                    if (b?.implementationType?.prototype?.startC2CCall) {
                                        return { ok: true, readyVia: 'di_binding', totalBindings: map.size };
                                    }
                                }
                            }
                        }
                        const nav = __findSingleton(
                            (c) => typeof c.jumpNewAio === 'function' && typeof c.jumpAio === 'function',
                        );
                        if (!nav) {
                            return { ok: false, error: 'nav_not_found', totalBindings: map?.size ?? 0 };
                        }
                        const targetUid = ${JSON.stringify(targetUid)};
                        if (!targetUid) {
                            return { ok: true, readyVia: 'nav_available', totalBindings: map?.size ?? 0 };
                        }
                        try {
                            await nav.jumpNewAio({ peerUid: String(targetUid), chatType: 1 }, '');
                        } catch {}
                        for (let i = 0; i < 20; i++) {
                            await new Promise((r) => setTimeout(r, 150));
                            if (document.querySelector('[aria-label="语音通话"]')) {
                                return { ok: true, readyVia: 'jumpNewAio_voice_btn', totalBindings: map?.size ?? 0 };
                            }
                        }
                        return { ok: false, error: 'voice_btn_not_found', totalBindings: map?.size ?? 0 };
                    })()`,
                    true,
                )
                sendJson(res, checkRes?.ok ? 200 : 503, {
                    ...checkRes,
                    blockedMsgReadCount: state.blockedMsgReadCount,
                })
                return
            }

            if (pathname === '/hook/dial' && method === 'POST') {
                const body = await readJsonBody(req)
                const peerUin = String(body?.peerUin || '')
                const mode = body?.mode === 'video' ? 'video' : 'audio'
                const callTypeArg = body?.callTypeArg !== undefined ? body.callTypeArg : mode === 'video' ? 1 : 0
                if (!peerUin) {
                    sendJson(res, 400, { ok: false, error: 'missing_peer_uin' })
                    return
                }
                const mainWc = findMainWc()
                if (!mainWc) {
                    sendJson(res, 503, { ok: false, error: 'main_window_not_found' })
                    return
                }
                const buddy = await lookupBuddy(peerUin)
                if (!buddy || !buddy.uid) {
                    sendJson(res, 404, { ok: false, error: 'buddy_not_found', peerUin })
                    return
                }
                resetPendingCall()
                state.desiredMuted = false
                const pc = ensurePendingCall()
                pc.callId = body?.callId || null
                pc.direction = 'outgoing'
                pc.peerUid = buddy.uid
                pc.peerUin = Number(buddy.uin || peerUin)
                pc.peerName = buddy.remark || buddy.nick || null

                const aioJson = JSON.stringify({
                    chatType: 1,
                    header: {
                        uid: buddy.uid,
                        uin: String(buddy.uin || peerUin),
                        peerName: buddy.remark || buddy.nick || String(peerUin),
                        remark: buddy.remark || '',
                    },
                })
                const callTypeJson = JSON.stringify(callTypeArg)
                const ariaLabelJson = JSON.stringify(mode === 'video' ? '视频通话' : '语音通话')
                const dialRes = await mainWc.executeJavaScript(
                    `(async () => {
                        ${FIND_DI_HELPER_SRC}
                        const root = __getDiRoot();
                        const map = root?.container?._bindingDictionary?._map;
                        let diError = null;
                        if (map) {
                            for (const [k, list] of map.entries()) {
                                for (const b of (list || [])) {
                                    let inst = null;
                                    if (b?.cache && typeof b.cache.startC2CCall === 'function') {
                                        inst = b.cache;
                                    } else if (b?.implementationType?.prototype?.startC2CCall) {
                                        try { inst = root.get(k); } catch {}
                                    }
                                    if (inst && typeof inst.startC2CCall === 'function') {
                                        try {
                                            await inst.startC2CCall(${aioJson}, ${callTypeJson});
                                            return { ok: true, method: 'di_startC2CCall' };
                                        } catch (err) {
                                            diError = String(err);
                                        }
                                    }
                                }
                            }
                        }
                        const nav = __findSingleton(
                            (c) => typeof c.jumpNewAio === 'function' && typeof c.jumpAio === 'function',
                        );
                        if (!nav) {
                            return { ok: false, error: diError || 'nav_not_found' };
                        }
                        try {
                            await nav.jumpNewAio({ peerUid: ${JSON.stringify(buddy.uid)}, chatType: 1 }, '');
                        } catch {}
                        await new Promise((r) => setTimeout(r, 150));
                        const selector = '[aria-label=' + ${ariaLabelJson} + ']';
                        for (let i = 0; i < 20; i++) {
                            const btn = document.querySelector(selector);
                            if (btn) {
                                btn.click();
                                return { ok: true, method: 'jumpNewAio_bootstrap', diError };
                            }
                            await new Promise((r) => setTimeout(r, 150));
                        }
                        return { ok: false, error: diError || 'voice_btn_not_found' };
                    })()`,
                    true,
                )
                if (!dialRes?.ok) {
                    resetPendingCall()
                    sendJson(res, 502, { ok: false, error: dialRes?.error || 'start_c2c_call_failed' })
                    return
                }
                console.log(`[voice-hook] dial ok via ${dialRes.method}${dialRes.diError ? ` (diError=${dialRes.diError})` : ''}`)
                sendJson(res, 200, {
                    ok: true,
                    method: dialRes.method,
                    diError: dialRes.diError || undefined,
                    peerUid: buddy.uid,
                    peerUin: Number(buddy.uin || peerUin),
                    peerName: pc.peerName,
                })
                return
            }

            if (pathname === '/hook/accept' && method === 'POST') {
                state.desiredMuted = false
                const resAction = await invokeAvWrapAction('accept', state.pendingCall?.peerUid || '')
                sendJson(res, resAction.ok ? 200 : 502, resAction)
                return
            }

            if (pathname === '/hook/reject' && method === 'POST') {
                const avWc = findAvWc()
                const avWcId = avWc ? avWc.id : null
                const resAction = await invokeAvWrapAction('reject', state.pendingCall?.peerUid || '')
                if (avWcId !== null) {
                    setTimeout(() => {
                        const stillWc = state.webContentsMap.get(avWcId)
                        if (stillWc && !stillWc.isDestroyed()) {
                            const win = findWindowByWcId(avWcId)
                            if (win && !win.isDestroyed()) {
                                console.log(`[voice-hook] AvWindow wcId=${avWcId} still open after reject, closing`)
                                win.close()
                            }
                        }
                    }, 2500).unref()
                }
                resetPendingCall()
                sendJson(res, resAction.ok ? 200 : 502, resAction)
                return
            }

            if (pathname === '/hook/hangup' && method === 'POST') {
                const avWc = findAvWc()
                if (!avWc) {
                    resetPendingCall()
                    sendJson(res, 200, { ok: true, alreadyClosed: true })
                    return
                }
                const avWcId = avWc.id
                const resAction = await invokeAvWrapAction('hangup', state.pendingCall?.peerUid || '')
                // Fallback: force close AvWindow if still alive after 2.5s
                setTimeout(() => {
                    const stillWc = state.webContentsMap.get(avWcId)
                    if (stillWc && !stillWc.isDestroyed()) {
                        const win = findWindowByWcId(avWcId)
                        if (win && !win.isDestroyed()) {
                            console.log(`[voice-hook] AvWindow wcId=${avWcId} still open after hangup, closing`)
                            win.close()
                        }
                    }
                }, 2500).unref()
                resetPendingCall()
                sendJson(res, resAction.ok ? 200 : 502, resAction)
                return
            }

            if (pathname === '/hook/group/statuses' && method === 'GET') {
                const statuses = await syncGroupCallStatusesFromMain()
                sendJson(res, 200, { ok: true, statuses })
                return
            }

            if (pathname === '/hook/group/join' && method === 'POST') {
                const body = await readJsonBody(req)
                const groupCode = Number(body?.groupCode || 0)
                if (!Number.isInteger(groupCode) || groupCode <= 0) {
                    sendJson(res, 400, { ok: false, error: 'invalid_group_code' })
                    return
                }
                const mainWc = findMainWc()
                if (!mainWc) {
                    sendJson(res, 503, { ok: false, error: 'main_window_not_found' })
                    return
                }
                const groupInfo = await lookupGroup(groupCode).catch(() => null)
                const groupName = body?.groupName || groupInfo?.groupName || String(groupCode)
                resetPendingCall()
                state.desiredMuted = false
                const pc = ensurePendingCall()
                pc.callId = body?.callId || null
                pc.callType = 'group'
                pc.groupCode = groupCode
                pc.groupName = groupName
                pc.direction = 'outgoing'

                const groupCodeStrJson = JSON.stringify(String(groupCode))
                const stepARes = await mainWc.executeJavaScript(
                    `(async () => {
                        ${FIND_DI_HELPER_SRC}
                        const nav = __findSingleton(
                            (c) => typeof c.jumpNewAio === 'function' && typeof c.jumpAio === 'function',
                        );
                        if (!nav) {
                            return { ok: false, error: 'nav_not_found' };
                        }
                        const avInMain = __findSingleton(
                            (c) => typeof c.onGroupAudioMemNumChange === 'function' && typeof c.isGroupInCall === 'function',
                        );
                        const groupCodeStr = ${groupCodeStrJson};
                        try {
                            await nav.jumpNewAio({ peerUid: groupCodeStr, chatType: 2 }, '');
                        } catch {}
                        await new Promise((r) => setTimeout(r, 350));

                        const isOngoing = Boolean(avInMain?.isGroupInCall?.(groupCodeStr));
                        const joinRe = /^(立即加入|点击加入|加入通话|加入)$/;
                        const forbiddenRe = /结束|挂断|关闭|取消|退出/;
                        const dialogConfirmRe = /^(立即加入|点击加入|加入通话|加入|确定|开始)$/;
                        const readLabel = (el) =>
                            ((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || '')).replace(/\\s+/g, ' ').trim();

                        for (let i = 0; i < (isOngoing ? 8 : 2); i++) {
                            const buttons = Array.from(document.querySelectorAll('button, [role=button], .q-button'));
                            const joinBtn = buttons.find((el) => {
                                if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
                                const ownText = (el.innerText || '').replace(/\\s+/g, ' ').trim();
                                const ariaText = (el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
                                if (forbiddenRe.test(ownText) || forbiddenRe.test(ariaText)) return false;
                                return joinRe.test(ownText) || joinRe.test(ariaText);
                            });
                            if (joinBtn) {
                                joinBtn.click();
                                for (let j = 0; j < 5; j++) {
                                    await new Promise((r) => setTimeout(r, 120));
                                    const dlg = document.querySelector('.q-dialog');
                                    if (dlg) {
                                        const confirmBtn = Array.from(dlg.querySelectorAll('button, [role=button], .q-button')).find((b) => {
                                            if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
                                            const txt = readLabel(b);
                                            return !forbiddenRe.test(txt) && dialogConfirmRe.test(txt);
                                        });
                                        if (confirmBtn) {
                                            confirmBtn.click();
                                            return { ok: true, clicked: true, method: 'ongoing_banner_btn_confirm', isOngoing };
                                        }
                                    }
                                }
                                return { ok: true, clicked: true, method: 'ongoing_banner_btn', isOngoing };
                            }
                            await new Promise((r) => setTimeout(r, 150));
                        }
                        return { ok: true, clicked: false, method: null, isOngoing };
                    })()`,
                    true,
                )
                if (!stepARes?.ok) {
                    resetPendingCall()
                    sendJson(res, 502, { ok: false, error: stepARes?.error || 'group_join_failed' })
                    return
                }

                let isOngoing = Boolean(stepARes.isOngoing)
                let usedMethod = stepARes.method || null
                let avWc = stepARes.clicked ? await waitForAvWindow(2500) : findAvWc()

                if (!avWc) {
                    const stepBRes = await mainWc.executeJavaScript(
                        `(async () => {
                            const forbiddenRe = /结束|挂断|关闭|取消|退出/;
                            const dialogConfirmRe = /^(立即加入|点击加入|加入通话|加入|确定|开始)$/;
                            const menuItemRe = /^(立即加入|点击加入|加入通话|发起语音通话|语音通话)$/;
                            const readLabel = (el) =>
                                ((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || '')).replace(/\\s+/g, ' ').trim();

                            for (let i = 0; i < 20; i++) {
                                const btn = document.querySelector('[aria-label="语音通话"]');
                                if (btn) {
                                    btn.click();
                                    for (let j = 0; j < 20; j++) {
                                        await new Promise((r) => setTimeout(r, 120));
                                        const dlg = document.querySelector('.q-dialog');
                                        if (dlg) {
                                            const confirmBtn = Array.from(dlg.querySelectorAll('button, [role=button], .q-button')).find((b) => {
                                                if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
                                                const txt = readLabel(b);
                                                return !forbiddenRe.test(txt) && dialogConfirmRe.test(txt);
                                            });
                                            if (confirmBtn) {
                                                confirmBtn.click();
                                                return { ok: true, method: 'header_btn_dialog_confirm' };
                                            }
                                        }
                                        const menuItems = Array.from(
                                            document.querySelectorAll(
                                                'button, [role=button], .q-context-menu-item, .q-pulldown-menu-item, [class*=menu-item]',
                                            ),
                                        );
                                        const menuChoice = menuItems.find((el) => {
                                            if (el === btn || btn.contains(el) || el.contains(btn)) return false;
                                            if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
                                            const txt = (el.innerText || '').replace(/\\s+/g, ' ').trim();
                                            return !forbiddenRe.test(txt) && menuItemRe.test(txt);
                                        });
                                        if (menuChoice) {
                                            menuChoice.click();
                                            for (let k = 0; k < 5; k++) {
                                                await new Promise((r) => setTimeout(r, 120));
                                                const nextDlg = document.querySelector('.q-dialog');
                                                if (nextDlg) {
                                                    const nextConfirm = Array.from(
                                                        nextDlg.querySelectorAll('button, [role=button], .q-button'),
                                                    ).find((b) => {
                                                        if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
                                                        const txt = readLabel(b);
                                                        return !forbiddenRe.test(txt) && dialogConfirmRe.test(txt);
                                                    });
                                                    if (nextConfirm) {
                                                        nextConfirm.click();
                                                        return { ok: true, method: 'header_btn_menu_confirm' };
                                                    }
                                                }
                                            }
                                            return { ok: true, method: 'header_btn_menu_click' };
                                        }
                                    }
                                    return { ok: true, method: 'header_btn_direct' };
                                }
                                await new Promise((r) => setTimeout(r, 150));
                            }
                            return { ok: false, error: 'group_voice_btn_not_found' };
                        })()`,
                        true,
                    )
                    if (!stepBRes?.ok) {
                        resetPendingCall()
                        sendJson(res, 502, { ok: false, error: stepBRes?.error || 'group_join_failed' })
                        return
                    }
                    usedMethod = usedMethod ? `${usedMethod}->${stepBRes.method}` : stepBRes.method
                    avWc = await waitForAvWindow(3000)
                }

                if (!avWc) {
                    console.log(`[voice-hook] group join failed: AvWindow did not open group=${groupCode} ongoing=${isOngoing} method=${usedMethod}`)
                    resetPendingCall()
                    sendJson(res, 502, { ok: false, error: 'group_av_window_not_opened' })
                    return
                }

                console.log(`[voice-hook] group join ok group=${groupCode} via ${usedMethod} ongoing=${isOngoing} avWcId=${avWc.id}`)
                startGroupParticipantPoller(pc.callId, groupCode)
                ensureAvWindowMicOpen('group_join').catch(() => {})
                sendJson(res, 200, {
                    ok: true,
                    method: usedMethod,
                    groupCode,
                    groupName,
                    isOngoing,
                })
                return
            }

            if (pathname === '/hook/group/leave' && method === 'POST') {
                stopGroupParticipantPoller()
                const avWc = findAvWc()
                if (!avWc) {
                    resetPendingCall()
                    setTimeout(() => {
                        syncGroupCallStatusesFromMain().catch(() => {})
                    }, 1200).unref?.()
                    sendJson(res, 200, { ok: true, alreadyClosed: true })
                    return
                }
                const avWcId = avWc.id
                const resAction = await invokeGroupLeave()
                setTimeout(() => {
                    const stillWc = state.webContentsMap.get(avWcId)
                    if (stillWc && !stillWc.isDestroyed()) {
                        const win = findWindowByWcId(avWcId)
                        if (win && !win.isDestroyed()) {
                            console.log(`[voice-hook] AvWindow wcId=${avWcId} still open after group leave, closing`)
                            win.close()
                        }
                    }
                }, 2500).unref()
                resetPendingCall()
                // Refresh global ongoing group call statuses after leaving so any room with remaining participants stays visible.
                setTimeout(() => {
                    syncGroupCallStatusesFromMain().catch(() => {})
                }, 1500).unref?.()
                sendJson(res, resAction.ok ? 200 : 502, resAction)
                return
            }

            if (pathname === '/hook/mute' && method === 'POST') {
                const body = await readJsonBody(req).catch(() => ({}))
                state.desiredMuted = Boolean(body?.muted)
                if (!state.desiredMuted) {
                    ensureAvWindowMicOpen('unmute_api').catch(() => {})
                }
                sendJson(res, 200, {
                    ok: true,
                    mode: 'pulseaudio_authoritative',
                    desiredMuted: state.desiredMuted,
                })
                return
            }

            sendJson(res, 404, { ok: false, error: 'not_found' })
        } catch (err) {
            sendJson(res, 500, { ok: false, error: err?.message || 'hook_error' })
        }
    })

    server.on('error', (err) => {
        console.error('[voice-hook] HTTP server error:', err?.message)
    })

    server.listen(HOOK_PORT, '127.0.0.1', () => {
        console.log(`[voice-hook] loopback hook server listening on http://127.0.0.1:${HOOK_PORT}`)
    })

    setInterval(() => {
        updateLoggedInFromUrls()
        pushEvent('hook:heartbeat', {
            loggedIn: state.loggedIn,
            selfUin: state.selfUin,
            selfUid: state.selfUid,
            qrBase64: state.qrBase64,
        })
    }, 5000).unref()
}

try {
    const originalLoad = Module._load
    Module._load = function patchedLoad(request, parent, isMain) {
        const loaded = originalLoad.apply(this, arguments)
        if (request === 'electron') {
            try {
                hookElectron(loaded)
            } catch (err) {
                console.error('[voice-hook] hookElectron error:', err?.message)
            }
        }
        return loaded
    }
    startHookServer()
    console.log('[voice-hook] initialized before NTQQ app_launcher')
} catch (err) {
    console.error('[voice-hook] fatal init error (continuing boot):', err?.message)
}

require('/opt/QQ/resources/app/application.asar/app_launcher/index.js')
