import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'
import * as ed from '@noble/ed25519'
import type Message from '@icalingua/types/Message'
import { encodeMilkySentMessageId } from '../adapters/milkyAdapter'
import { createLlbotNtAdapter, type LlbotNtContext } from '../adapters/llbotNtAdapter'
import { configureBridge, emptyLoginForm, resetBridgeConfig } from '../providers/configManager'
import { startBridgeServer } from '../providers/socketIoProvider'
import clients from '../utils/clients'
import { encodeGroupMessageId, encodePrivateMessageId } from '../utils/milkyMessageId'
import { NT_CHAT_TYPE, NT_ELEMENT_TYPE } from '../utils/ntSegmentConverter'
import { recordOutgoingMessageCorrelation, sendMessageDedup } from '../utils/sendMessageDedup'

const allocateFreePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
        const probe = net.createServer()
        probe.once('error', reject)
        probe.listen(0, '127.0.0.1', () => {
            const addr = probe.address()
            const port = typeof addr === 'object' && addr ? addr.port : 0
            probe.close((err) => {
                if (err) reject(err)
                else resolve(port)
            })
        })
    })

const connectAuthedSocket = async (port: number, privKey: Uint8Array) => {
    const events: Array<{ event: string; args: any[] }> = []
    const waiters: Array<() => void> = []
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`)

    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('ws auth timeout')), 5000)
        ws.on('error', (err) => {
            clearTimeout(timer)
            reject(err)
        })
        ws.on('message', async (raw) => {
            const msg = raw.toString()
            if (msg.startsWith('0')) {
                ws.send('40')
            } else if (msg.startsWith('42["requireAuth"')) {
                const [, salt] = JSON.parse(msg.slice(2))
                const sig = Buffer.from(await ed.sign(salt, privKey)).toString('hex')
                ws.send(`42${JSON.stringify(['auth', sig, 'main', true])}`)
            } else if (msg.startsWith('42["authSucceed"')) {
                clearTimeout(timer)
                resolve()
            } else if (msg.startsWith('42')) {
                const [event, ...args] = JSON.parse(msg.slice(2))
                events.push({ event, args })
                while (waiters.length) {
                    waiters.shift()?.()
                }
            }
        })
    })

    const waitForEvent = async (
        predicate: (entry: { event: string; args: any[] }) => boolean,
        timeoutMs = 3000,
    ): Promise<{ event: string; args: any[] }> => {
        const deadline = Date.now() + timeoutMs
        while (true) {
            const hit = events.find(predicate)
            if (hit) return hit
            const remaining = deadline - Date.now()
            if (remaining <= 0) {
                throw new Error(`Timed out waiting for socket event. Received: ${JSON.stringify(events)}`)
            }
            await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, remaining)
                waiters.push(() => {
                    clearTimeout(t)
                    resolve()
                })
            })
        }
    }

    const close = () =>
        new Promise<void>((resolve) => {
            if (ws.readyState === WebSocket.CLOSED) return resolve()
            ws.once('close', () => resolve())
            ws.close()
        })

    return { ws, events, waitForEvent, close }
}

test('encodeMilkySentMessageId matches Milky addMessage Base64 IDs for group and private chats', () => {
    const selfUin = 100001
    const groupId = 888999
    const friendUin = 200002

    const expectedGroupId = encodeGroupMessageId(groupId, selfUin, 4321, 0)
    assert.equal(encodeMilkySentMessageId({ message_seq: 4321, time: 1700000123 }, -groupId, selfUin), expectedGroupId)
    assert.equal(
        encodeMilkySentMessageId({ data: { message_seq: 4321, time: 1700000123 } }, -groupId, selfUin),
        expectedGroupId,
    )

    const expectedPrivateId = encodePrivateMessageId(friendUin, 987, 0, true)
    assert.equal(
        encodeMilkySentMessageId({ message_seq: 987, time: 1700000456 }, friendUin, selfUin),
        expectedPrivateId,
    )
    assert.equal(encodeMilkySentMessageId({ data: { message_seq: 987 } }, friendUin, selfUin), expectedPrivateId)

    // Invalid seq or file upload responses must never emit raw numeric seq or bogus IDs
    assert.equal(encodeMilkySentMessageId({ message_seq: 0 }, -groupId, selfUin), undefined)
    assert.equal(encodeMilkySentMessageId({ data: { message_seq: 0 } }, -groupId, selfUin), undefined)
    assert.equal(encodeMilkySentMessageId({ file_id: 'f-123' }, -groupId, selfUin), undefined)
    assert.equal(encodeMilkySentMessageId({ message_seq: 42 }, -groupId, 0), undefined)
    assert.equal(encodeMilkySentMessageId({ message_seq: 42 }, 0, selfUin), undefined)
})

test('clients.addMessage stamps clientMsgId via shallow copy and clients.sendMessageConfirmed emits payload', async () => {
    sendMessageDedup.clear()
    const port = await allocateFreePort()
    const privKey = ed.utils.randomPrivateKey()
    const pubKey = Buffer.from(await ed.getPublicKey(privKey)).toString('hex')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-corr-sio-'))

    configureBridge(
        {
            host: '127.0.0.1',
            port,
            pubKey,
            custom: false,
            stickerSyncDir: path.join(tmpDir, 'stickers'),
            draftSyncFile: path.join(tmpDir, 'drafts.json'),
            scheduledMessagesFile: path.join(tmpDir, 'scheduled.json'),
            scheduledMediaDir: path.join(tmpDir, 'scheduled_media'),
            aiAssistantSyncFile: path.join(tmpDir, 'ai_assistant.json'),
            aiConfigFile: path.join(tmpDir, 'ai_config.json'),
        },
        { ...emptyLoginForm, storageType: 'sqlite' },
    )

    const mockAdapter = new Proxy(
        {
            loggedIn: true,
            disabledFeatures: [],
            supportsNotificationSync: false,
            sendOnlineData: async () => {},
        } as Record<string, any>,
        {
            get(target, prop) {
                if (prop in target) return target[prop as string]
                if (typeof prop === 'string') return () => {}
                return undefined
            },
        },
    )

    const server = await startBridgeServer(mockAdapter as any, { managedLogin: true })
    const sock = await connectAuthedSocket(port, privKey)
    try {
        const groupMsgId = encodeGroupMessageId(555001, 10001, 321, 0)
        recordOutgoingMessageCorrelation(-555001, groupMsgId, 'pending-corr-1')
        recordOutgoingMessageCorrelation(-555001, '778899', 'pending-ob-num')

        // 1. sendMessageConfirmed emits { clientMsgId, roomId, messageId } to 'authed'
        clients.sendMessageConfirmed('pending-corr-1', -555001, groupMsgId)
        const confirmed = await sock.waitForEvent((e) => e.event === 'sendMessageConfirmed')
        assert.deepEqual(confirmed.args[0], {
            clientMsgId: 'pending-corr-1',
            roomId: -555001,
            messageId: groupMsgId,
        })

        // 2. addMessage stamps clientMsgId on wire copy WITHOUT mutating original message object
        const originalMsg: Message = {
            _id: groupMsgId,
            senderId: 10001,
            username: 'You',
            content: 'hello correlated',
            files: [],
        }
        clients.addMessage(-555001, originalMsg)
        const added = await sock.waitForEvent((e) => e.event === 'addMessage' && e.args[0]?.message?._id === groupMsgId)
        assert.equal(added.args[0].roomId, -555001)
        assert.equal(added.args[0].message.clientMsgId, 'pending-corr-1')
        assert.equal('clientMsgId' in originalMsg, false)

        // 3. Numeric message._id (OneBot) matches string correlation without mutating source
        const numericMsg: Message = {
            _id: 778899,
            senderId: 10001,
            username: 'You',
            content: 'onebot msg',
            files: [],
        }
        clients.addMessage(-555001, numericMsg)
        const addedNumeric = await sock.waitForEvent(
            (e) => e.event === 'addMessage' && e.args[0]?.message?._id === 778899,
        )
        assert.equal(addedNumeric.args[0].message.clientMsgId, 'pending-ob-num')
        assert.equal('clientMsgId' in numericMsg, false)

        // 4. Unrelated message & cross-room message are left untouched
        const otherRoomMsg: Message = {
            _id: groupMsgId,
            senderId: 10001,
            username: 'You',
            content: 'different room',
            files: [],
        }
        clients.addMessage(-999999, otherRoomMsg)
        const addedOther = await sock.waitForEvent((e) => e.event === 'addMessage' && e.args[0]?.roomId === -999999)
        assert.equal(addedOther.args[0].message.clientMsgId, undefined)

        // 5. Explicit clientMsgId already set on local echo is preserved
        const explicitMsg: Message = {
            _id: 'explicit-echo-id',
            clientMsgId: 'pending-explicit',
            senderId: 10001,
            username: 'You',
            content: 'local echo',
            files: [],
        }
        clients.addMessage(200002, explicitMsg)
        const addedExplicit = await sock.waitForEvent(
            (e) => e.event === 'addMessage' && e.args[0]?.message?._id === 'explicit-echo-id',
        )
        assert.equal(addedExplicit.args[0].message.clientMsgId, 'pending-explicit')
    } finally {
        await sock.close()
        await server.close()
        sendMessageDedup.clear()
        resetBridgeConfig()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter sendMessage emits sendMessageConfirmed and stamps clientMsgId on live addMessage without polluting storage', async () => {
    sendMessageDedup.clear()
    const port = await allocateFreePort()
    const privKey = ed.utils.randomPrivateKey()
    const pubKey = Buffer.from(await ed.getPublicKey(privKey)).toString('hex')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-llbot-corr-'))
    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const emitNt = async (event: string, payload: any) => {
        const set = listeners.get(event)
        if (!set) return
        for (const fn of set) {
            await fn(payload)
        }
    }

    configureBridge(
        {
            host: '127.0.0.1',
            port,
            pubKey,
            custom: false,
            stickerSyncDir: path.join(tmpDir, 'stickers'),
            draftSyncFile: path.join(tmpDir, 'drafts.json'),
            scheduledMessagesFile: path.join(tmpDir, 'scheduled.json'),
            scheduledMediaDir: path.join(tmpDir, 'scheduled_media'),
            aiAssistantSyncFile: path.join(tmpDir, 'ai_assistant.json'),
            aiConfigFile: path.join(tmpDir, 'ai_config.json'),
        },
        { ...emptyLoginForm, storageType: 'sqlite' },
    )

    let nextSeq = 500
    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
        },
        app: {
            sendMessage: async (_ctx, peer, elements) => {
                const seq = nextSeq++
                const ntMsg = {
                    msgId: String(900000 + seq),
                    msgTime: 1700000500,
                    msgSeq: seq,
                    msgRandom: 12345 + seq,
                    senderUid: 'u_self',
                    senderUin: 10000,
                    peerUid: peer.peerUid,
                    peerUin:
                        peer.chatType === NT_CHAT_TYPE.Group
                            ? Number(peer.peerUid)
                            : Number(String(peer.peerUid).replace(/^u_/, '')),
                    sendNickName: 'SelfBot',
                    sendMemberName: 'SelfBot',
                    chatType: peer.chatType,
                    elements,
                }
                // Simulate NTQQ pushing nt/message-sent slightly after sendMessage resolves
                setTimeout(() => {
                    void emitNt('nt/message-sent', { message: ntMsg })
                }, 15)
                return ntMsg
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUinByUid: async () => 10000,
            getUidByUin: async (targetUin: number) => `u_${targetUin}`,
            getUserDetailInfoByUin: async (targetUin: number) => ({ uin: targetUin, nick: `User${targetUin}` }),
        },
        ntFriendApi: {
            getBuddyList: async () => [],
            isFriend: async () => true,
        },
        ntGroupApi: {
            getGroups: async () => [{ groupCode: '10001', groupName: 'TestGroup', memberCount: 2 }],
            getGroup: async () => ({ groupCode: '10001', groupName: 'TestGroup', memberCount: 2 }),
            getGroupMembers: async () => [],
        },
        ntMsgApi: {},
        ntFileApi: {},
        on(event: string, listener: (...args: any[]) => any) {
            if (!listeners.has(event)) listeners.set(event, new Set())
            listeners.get(event)!.add(listener)
            return () => listeners.get(event)?.delete(listener)
        },
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { ...emptyLoginForm, username: '10000', storageType: 'sqlite' },
        dataDir: tmpDir,
        autoTranscribeVoice: false,
    })

    await adapter.start()
    const server = await startBridgeServer(adapter as any, { managedLogin: true })
    const sock = await connectAuthedSocket(port, privKey)

    try {
        const expectedGroupMsgId = encodeGroupMessageId(10001, 10000, 500, 0)
        await adapter.sendMessage({
            roomId: -10001,
            content: 'authoritative correlation test',
            at: [],
            clientMsgId: 'pending-nt-group-1',
        })

        const confirmed = await sock.waitForEvent(
            (e) => e.event === 'sendMessageConfirmed' && e.args[0]?.clientMsgId === 'pending-nt-group-1',
        )
        assert.deepEqual(confirmed.args[0], {
            clientMsgId: 'pending-nt-group-1',
            roomId: -10001,
            messageId: expectedGroupMsgId,
        })

        const added = await sock.waitForEvent(
            (e) => e.event === 'addMessage' && e.args[0]?.message?._id === expectedGroupMsgId,
        )
        assert.equal(added.args[0].roomId, -10001)
        assert.equal(added.args[0].message.clientMsgId, 'pending-nt-group-1')

        // Stored message in SQLite must have been saved cleanly without error
        const storage = (adapter as any).getStorage?.()
        assert.ok(storage)
        const persisted = await storage.getMessage(-10001, expectedGroupMsgId)
        assert.ok(persisted)
        assert.equal(persisted.content, 'authoritative correlation test')
        assert.equal(persisted.clientMsgId, undefined)

        // Private chat send also emits exact 17-byte private Base64 ID and stamps clientMsgId
        const expectedPrivateMsgId = encodePrivateMessageId(20002, 501, 0, true)
        await adapter.sendMessage({
            roomId: 20002,
            content: 'private authoritative correlation test',
            at: [],
            clientMsgId: 'pending-nt-private-1',
        })

        const confirmedPrivate = await sock.waitForEvent(
            (e) => e.event === 'sendMessageConfirmed' && e.args[0]?.clientMsgId === 'pending-nt-private-1',
        )
        assert.deepEqual(confirmedPrivate.args[0], {
            clientMsgId: 'pending-nt-private-1',
            roomId: 20002,
            messageId: expectedPrivateMsgId,
        })

        const addedPrivate = await sock.waitForEvent(
            (e) => e.event === 'addMessage' && e.args[0]?.message?._id === expectedPrivateMsgId,
        )
        assert.equal(addedPrivate.args[0].roomId, 20002)
        assert.equal(addedPrivate.args[0].message.clientMsgId, 'pending-nt-private-1')
        const persistedPrivate = await storage.getMessage(20002, expectedPrivateMsgId)
        assert.ok(persistedPrivate)
        assert.equal(persistedPrivate.clientMsgId, undefined)
    } finally {
        await sock.close()
        await server.close()
        await adapter.stop()
        sendMessageDedup.clear()
        resetBridgeConfig()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})
