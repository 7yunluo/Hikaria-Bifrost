import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import * as ed from '@noble/ed25519'
import {
    NT_AT_TYPE,
    NT_CHAT_TYPE,
    NT_ELEMENT_TYPE,
    applyPcmVolumeGain,
    groupMsgMaskToNotifyMode,
    notifyModeToGroupMsgMask,
    ntElementsToOicqSegments,
    parseTextContentToNtElements,
} from '../utils/ntSegmentConverter'
import {
    buildRedisConnStr,
    createLlbotNtAdapter,
    createStorageInstance,
    LlbotNtContext,
} from '../adapters/llbotNtAdapter'
import { encodeGroupMessageId, encodePrivateMessageId } from '../utils/milkyMessageId'
import { sendMessageDedup } from '../utils/sendMessageDedup'
import type { SendMessageAck } from '@icalingua/types/SendMessageParams'
import {
    decodeOidbBase,
    decodeRawPbFields,
    encodeBytesField,
    encodeMessageField,
    encodeOidbBase,
    encodeStringField,
    encodeVarintField,
} from '../utils/oidbPbMini'
import {
    NT_CMD_PB_SEND_MSG,
    NT_CMD_RECV_LONG_MSG,
    NT_CMD_SEND_LONG_MSG,
    encodeLongMsgRefPbElem,
    encodeMiraiPbElem,
    extractInnerMessageBytesFromTransmit,
} from '../utils/llbotLongMsg'
import { buildHikariaMiraiSegment, extractMiraiSegmentsFromRawPb } from '../utils/hikariaPrivateProtocol'
import { QQ_FRIEND_DND_SNS_FLAG_KEY } from '../utils/qqNotificationSync'
import { requestUpload, resetUploadCacheForTest, setTempDir, uploadFile } from '../utils/uploadFileManager'
import { configureBridge, emptyLoginForm, resetBridgeConfig } from '../providers/configManager'
import { startBridgeServer } from '../providers/socketIoProvider'

test('ntElementsToOicqSegments converts text, mention, image summary, reply, markdown, forward, and dice', async () => {
    const msg = {
        msgId: '1',
        msgTime: 1700000000,
        msgSeq: 42,
        msgRandom: 999,
        senderUid: 'u_sender',
        senderUin: 123456,
        peerUid: '10001',
        peerUin: 10001,
        sendNickName: 'Alice',
        chatType: NT_CHAT_TYPE.Group,
        elements: [
            {
                elementType: NT_ELEMENT_TYPE.Reply,
                replyElement: { replyMsgSeq: 41, senderUin: 654321, replyMsgTime: 1699999999 },
            },
            {
                elementType: NT_ELEMENT_TYPE.Text,
                textElement: { content: '@Bob', atType: NT_AT_TYPE.One, atUin: 654321 },
            },
            {
                elementType: NT_ELEMENT_TYPE.Text,
                textElement: { content: ' hello', atType: NT_AT_TYPE.Unknown, atUin: 0 },
            },
            {
                elementType: NT_ELEMENT_TYPE.Pic,
                picElement: {
                    fileUuid: 'pic-uuid',
                    originImageUrl: '/orig',
                    md5HexStr: 'abcd',
                    picWidth: 800,
                    picHeight: 600,
                    picSubType: 1,
                    summary: '[自定义外显]',
                },
            },
            { elementType: NT_ELEMENT_TYPE.Face, faceElement: { faceIndex: 358, faceType: 3, resultId: '5' } },
        ],
    }

    const result = await ntElementsToOicqSegments(msg, {
        getImageUrl: async () => 'https://example.com/pic.png',
        getPttUrl: async () => '',
        getVideoUrl: async () => '',
        getReplySourceMessage: async () => ({
            msgId: '0',
            msgTime: 1699999999,
            msgSeq: 41,
            msgRandom: 888,
            senderUid: 'u_bob',
            senderUin: 654321,
            peerUid: '10001',
            peerUin: 10001,
            sendNickName: 'Bob',
            chatType: NT_CHAT_TYPE.Group,
            elements: [
                { elementType: NT_ELEMENT_TYPE.Text, textElement: { content: 'orig text', atType: 0, atUin: 0 } },
            ],
        }),
    })

    assert.equal(result[0].type, 'reply')
    assert.equal((result[0] as any).data.id, '41')
    assert.equal((result[0] as any).data._milkyReply.senderName, 'Bob')
    assert.equal(result[1].type, 'at')
    assert.equal((result[1] as any).data.qq, 654321)
    assert.equal(result[2].type, 'text')
    assert.equal((result[2] as any).data.text, ' hello')
    assert.equal(result[3].type, 'image')
    assert.equal((result[3] as any).data.prompt, '[自定义外显]')
    assert.equal((result[3] as any).data.type, 'face')
    assert.equal((result[3] as any).data.url, 'https://example.com/pic.png')
    assert.equal(result[4].type, 'dice')
    assert.equal((result[4] as any).data.id, 5)
})

test('ntElementsToOicqSegments falls back to MultiForward xmlContent when title/preview/summary/prompt are empty', async () => {
    const msg = {
        msgId: 'mf-1',
        msgTime: 1700000000,
        msgSeq: 100,
        msgRandom: 0,
        senderUid: 'u_sender',
        senderUin: 123456,
        peerUid: '10001',
        peerUin: 10001,
        sendNickName: 'Alice',
        chatType: NT_CHAT_TYPE.Group,
        elements: [
            {
                elementType: NT_ELEMENT_TYPE.MultiForward,
                multiForwardMsgElement: {
                    resId: 'RES_ID_123',
                    fileName: 'MultiMsg_1',
                    title: '',
                    preview: [],
                    summary: '',
                    prompt: '',
                    xmlContent:
                        '<msg brief="[聊天记录]" m_resid="RES_ID_123"><item><title>群聊的聊天记录</title><title>Alice: 你好 &amp; 测试 &#x2764;</title><title>Bob: [图片]</title><summary>查看2条转发消息</summary></item></msg>',
                },
            },
            {
                elementType: NT_ELEMENT_TYPE.MultiForward,
                multiForwardMsgElement: {
                    resId: '',
                    fileName: 'Nested_File_2',
                    title: '',
                    preview: [],
                    summary: '',
                    prompt: '',
                    xmlContent:
                        '<msg brief="[聊天记录]" m_fileName="Nested_File_2"><item><title>嵌套记录</title><title>Carol: inner</title><summary>查看1条转发消息</summary></item></msg>',
                },
            },
        ],
    }

    const result = await ntElementsToOicqSegments(msg, {
        getImageUrl: async () => '',
        getPttUrl: async () => '',
        getVideoUrl: async () => '',
    })

    assert.equal(result.length, 2)
    const outer = JSON.parse((result[0] as any).data.data)
    assert.equal(outer.app, 'com.tencent.multimsg')
    assert.equal(outer.prompt, '[聊天记录]')
    assert.equal(outer.meta.detail.resid, 'RES_ID_123')
    assert.equal(outer.meta.detail.source, '群聊的聊天记录')
    assert.deepEqual(outer.meta.detail.news, [{ text: 'Alice: 你好 & 测试 ❤' }, { text: 'Bob: [图片]' }])
    assert.equal(outer.meta.detail.summary, '查看2条转发消息')

    const nested = JSON.parse((result[1] as any).data.data)
    assert.equal(nested.meta.detail.resid, undefined)
    assert.equal(nested.meta.detail.uniseq, 'Nested_File_2')
    assert.equal(nested.meta.detail.source, '嵌套记录')
})

test('applyPcmVolumeGain scales and clamps 16-bit PCM samples', () => {
    const pcm = Buffer.alloc(6)
    pcm.writeInt16LE(1000, 0)
    pcm.writeInt16LE(20000, 2)
    pcm.writeInt16LE(-20000, 4)
    const gained = applyPcmVolumeGain(pcm, 3)
    assert.equal(gained.readInt16LE(0), 3000)
    assert.equal(gained.readInt16LE(2), 32767)
    assert.equal(gained.readInt16LE(4), -32768)
})

test('groupMsgMask maps bidirectionally to RoomNotifyMode', () => {
    assert.equal(groupMsgMaskToNotifyMode(1), 1)
    assert.equal(groupMsgMaskToNotifyMode(2), 2)
    assert.equal(groupMsgMaskToNotifyMode(3), 3)
    assert.equal(groupMsgMaskToNotifyMode(4), 4)
    assert.equal(notifyModeToGroupMsgMask(1), 1)
    assert.equal(notifyModeToGroupMsgMask(2), 2)
    assert.equal(notifyModeToGroupMsgMask(3), 3)
    assert.equal(notifyModeToGroupMsgMask(4), 4)
})

test('parseTextContentToNtElements parses Face, Dice, Rps, IcaAt, and QLottie', () => {
    const elems = parseTextContentToNtElements('hi [Face: 178] <IcaAt qq=12345>Alice</IcaAt> [Dice: 4] [Rps: 2]', true)
    assert.equal(elems.length, 8)
    assert.equal(elems[0].textElement.content, 'hi ')
    assert.equal(elems[1].faceElement.faceIndex, 178)
    assert.equal(elems[3].textElement.atUin, 12345)
    assert.equal(elems[5].faceElement.faceIndex, 358)
    assert.equal(elems[5].faceElement.resultId, '4')
    assert.equal(elems[7].faceElement.faceIndex, 359)
    assert.equal(elems[7].faceElement.resultId, '2')

    const qlottie = parseTextContentToNtElements('[QLottie: 1, 321]', true)
    assert.equal(qlottie.length, 1)
    assert.equal(qlottie[0].faceElement.faceIndex, 321)
    assert.equal(qlottie[0].faceElement.faceType, 3)
    assert.equal(qlottie[0].faceElement.stickerId, '1')
})

test('llbotNtAdapter keeps milky-compatible IDs, reactions, msgMask, GFS, deleteFriend block, and cleans up on stop', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-nt-test-'))
    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const calls: string[] = []
    let groupMsgMask = 1
    let lastFlashDownloadReq: any = null

    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
            sendPB: async (cmd: string, pb?: Buffer | Uint8Array) => {
                if (cmd === 'OidbSvcTrpcTcp.0xfd4_1') {
                    const friendDnd = encodeMessageField(101, [
                        encodeVarintField(3, 30001),
                        encodeMessageField(10002, [
                            encodeVarintField(1, QQ_FRIEND_DND_SNS_FLAG_KEY),
                            encodeBytesField(2, Buffer.from([1, 2, 3, 4, 0xff])),
                        ]),
                    ])
                    const body = Buffer.concat([encodeVarintField(3, 1), friendDnd])
                    return { cmd, pb: encodeOidbBase(0xfd4, 1, body) }
                }
                if (cmd === 'OidbSvcTrpcTcp.0x93d7_1') {
                    const reqBase = decodeOidbBase(Buffer.from(pb || []))
                    const peer = decodeRawPbFields(reqBase.body).find((f) => f.fieldNo === 1 && f.bytes)?.bytes
                    const body = peer
                        ? encodeMessageField(1, [encodeVarintField(1, 0), encodeBytesField(3, peer)])
                        : Buffer.alloc(0)
                    return { cmd, pb: encodeOidbBase(0x93d7, 1, body) }
                }
                return { cmd, pb: Buffer.alloc(0) }
            },
        },
        app: {
            async sendMessage(_ctx, _peer, elements) {
                calls.push(`send:${elements.length}`)
                return {
                    msgId: '999',
                    msgTime: 1700000100,
                    msgSeq: 77,
                    msgRandom: 555,
                    senderUid: 'u_self',
                    senderUin: 10000,
                    peerUid: '20001',
                    peerUin: 20001,
                    sendNickName: 'SelfBot',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [],
                }
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (uin: number) => `u_${uin}`,
            getUserByUin: async (uin: number) => ({
                uin,
                nick: `User${uin}`,
                longNick: 'hi',
                birthdayYear: 2000,
                birthdayMonth: 1,
                birthdayDay: 2,
            }),
            modifySelfProfile: async () => {},
            setSelfAvatar: async () => {},
            setSelfStatus: async (s: number) => {
                calls.push(`status:${s}`)
            },
            sendProfileLike: async () => {},
            getPSkey: async () => ({ 'qun.qq.com': 'abc' }),
        },
        ntFriendApi: {
            getFriends: async () => [{ uin: 30001, nick: 'Friend1', remark: 'F1', sex: 1, categoryId: 0 }],
            getFriendByUin: async (uin: number) => ({ uin, nick: `Friend${uin}`, remark: '' }),
            isFriend: async () => true,
            setFriendRemark: async (_uid: string, r: string) => {
                calls.push(`fremark:${r}`)
            },
            deleteFriend: async (uid: string, block: boolean) => {
                calls.push(`delfriend:${uid}:${block}`)
            },
            getFriendRequests: async () => [],
            approvalFriendRequest: async () => {},
            approvalDoubtFriendRequest: async () => {},
            sendFriendNudge: async () => {},
        },
        ntGroupApi: {
            getGroups: async () => [
                {
                    groupCode: 20001,
                    groupName: 'TestGroup',
                    memberCount: 10,
                    maxMemberCount: 100,
                    msgMask: groupMsgMask,
                    memberRole: 2,
                },
            ],
            getGroup: async () => ({
                groupCode: 20001,
                groupName: 'TestGroup',
                memberCount: 10,
                maxMemberCount: 100,
                msgMask: groupMsgMask,
                memberRole: 2,
            }),
            getGroupMembers: async () => [{ uin: 12345, nick: 'Alice', cardName: 'AliceCard', role: 2, sex: 2 }],
            getGroupMemberByUin: async (_g: number, uin: number) => ({
                uin,
                nick: 'Alice',
                cardName: 'AliceCard',
                role: 2,
                sex: 2,
            }),
            getGroupNotifications: async () => ({ notifications: [] }),
            setGroupMsgMask: async (_g: number, mask: number) => {
                groupMsgMask = mask
                calls.push(`mask:${mask}`)
            },
            setGroupRemark: async (_g: string, r: string) => {
                calls.push(`gremark:${r}`)
            },
            getGroupFileList: async () => ({
                folderList: [],
                fileList: [{ fileId: 'f1', fileName: 'a.txt', fileSize: 12 }],
            }),
            createGroupFolder: async (_g: number, n: string) => ({ folderId: `/${n}` }),
            deleteGroupFile: async (_g: number, fid: string) => {
                calls.push(`rm:${fid}`)
            },
            deleteGroupFolder: async (_g: number, fid: string) => {
                calls.push(`rmdir:${fid}`)
            },
            moveGroupFile: async (_g: number, fid: string, _cur: string, dst: string) => {
                calls.push(`mv:${fid}:${dst}`)
            },
            renameGroupFile: async (_g: number, fid: string, _pid: string, name: string) => {
                calls.push(`rename:${fid}:${name}`)
            },
            setGroupMemberCard: async (_g: number, _uid: string, card: string) => {
                calls.push(`card:${card}`)
            },
            muteGroupMember: async () => {
                calls.push('mute')
            },
            setGroupRequest: async () => {
                calls.push('greq')
            },
            groupClockIn: async () => {
                calls.push('clockin')
            },
        },
        ntMsgApi: {
            setGroupMsgReaction: async (_g: number, seq: number, id: string, set: boolean) => {
                calls.push(`react:${seq}:${id}:${set}`)
                return { errorCode: 0 }
            },
            getMsgReactionList: async () => ({ users: [{ uin: 12345 }], cookie: '', isLastPage: true }),
            getSingleMsg: async () => ({ msgList: [] }),
            getMsgsBySeqAndCount: async () => ({ msgList: [] }),
            getLatestMsgSeq: async () => 0,
            setMsgRead: async () => {},
            recallMsg: async () => {},
            getRecommendFace: async () => ({ url: ['https://example.com/e1.png'] }),
            getForwardedMsgs: async () => ({ messages: [] }),
            getCustomFaceList: async () => [],
        },
        ntFileApi: {
            getImageUrl: async () => 'https://example.com/img.png',
            getPttUrl: async () => '',
            getVideoUrl: async () => '',
            getFileUrl: async (_fid: string, _isGroup: boolean, uid: string) => ({
                url: `https://example.com/dl?uid=${uid}`,
            }),
            uploadGroupFile: async () => ({ fileId: 'f_up', busId: 102 }),
            getFlashFileSetIdByCode: async (code: string) => ({
                result: 0,
                errMsg: '',
                fileSetId: `fs-${code}`,
            }),
            getFlashFileInfo: async (id: string) => ({
                fileSetId: id,
                name: 'bundle.zip',
                totalFileCount: '1',
                totalFileSize: '2048',
                shareInfo: { shareLink: `https://flash.example.com/${id}` },
                expireTime: '1800000000',
                expireLeftTime: 3600,
                status: 2,
                uploadStatus: 4,
                downloadStatus: 0,
            }),
            getFlashFileList: async (id: string) => [
                {
                    fileList: [
                        {
                            fileSetId: id,
                            cliFileId: 'cli-1',
                            name: 'demo.bin',
                            fileSize: '2048',
                            sha1Hex: '0123456789abcdef0123456789abcdef01234567',
                            md5Hex: '0123456789abcdef0123456789abcdef',
                            fileId: 'tok-1',
                        },
                    ],
                    isEnd: true,
                },
            ],
            getFlashFileDownloadUrl: async (opts: any) => {
                lastFlashDownloadReq = opts
                return { fullUrl: 'https://flash.example.com/dl/demo.bin' }
            },
            uploadFlashFile: async (title: string) => ({
                createFlashTransferResult: {
                    fileSetId: 'fs-new',
                    shareLink: `https://flash.example.com/${title}`,
                    expireTime: '1800000000',
                    expireLeftTime: '3600',
                },
                downloads: [],
            }),
        },
        ntWebApi: {
            getCookies: async () => 'skey=@TEST12345',
            getGroupEssenceList: async () => ({ data: { msg_list: [], is_end: true } }),
        },
        on(event, listener) {
            let set = listeners.get(event)
            if (!set) {
                set = new Set()
                listeners.set(event, set)
            }
            set.add(listener)
            return () => set!.delete(listener)
        },
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
        dataDir: tmpDir,
    })

    try {
        process.env.ICALINGUA_SQLITE_DRIVER = 'node:sqlite'
        await adapter.start()
        assert.equal(adapter.loggedIn, true)
        assert.deepEqual(adapter.disabledFeatures, ['IdLogin'])
        assert.equal(adapter.supportsNotificationSync, true)

        // 验证接收群消息的 ID 与 Milky 编码字节级一致
        for (const fn of listeners.get('nt/message-created') || []) {
            await fn({
                message: {
                    msgId: 'srv-1',
                    msgTime: 1700000001,
                    msgSeq: 123,
                    msgRandom: 77777, // 必须被忽略（固定 0）
                    senderUid: 'u_12345',
                    senderUin: 12345,
                    peerUid: '20001',
                    peerUin: 20001,
                    sendNickName: 'Alice',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [
                        {
                            elementType: NT_ELEMENT_TYPE.Text,
                            textElement: { content: 'hi group', atType: 0, atUin: 0 },
                        },
                    ],
                },
            })
            await fn({
                message: {
                    msgId: 'srv-2',
                    msgTime: 1700000002,
                    msgSeq: 88,
                    msgRandom: 66666, // 必须被忽略（固定 0）
                    senderUid: 'u_30001',
                    senderUin: 30001,
                    peerUid: 'u_30001',
                    peerUin: 30001,
                    sendNickName: 'Friend1',
                    chatType: NT_CHAT_TYPE.C2C,
                    elements: [
                        { elementType: NT_ELEMENT_TYPE.Text, textElement: { content: 'hi dm', atType: 0, atUin: 0 } },
                    ],
                },
            })
        }

        const expectedGroupId = encodeGroupMessageId(20001, 12345, 123, 0)
        const expectedDmId = encodePrivateMessageId(30001, 88, 0, false)
        const storedGroup = await adapter.getMessageFromStorage(-20001, expectedGroupId)
        const storedDm = await adapter.getMessageFromStorage(30001, expectedDmId)
        assert.equal(storedGroup?._id, expectedGroupId)
        assert.equal(storedDm?._id, expectedDmId)

        // 群表情回应 + 查询成员
        await adapter.setMessageReaction!({ roomId: -20001, messageId: expectedGroupId, id: '178', type: 1, set: true })
        const reactUsers = await adapter.getMessageReactionUsers!({
            roomId: -20001,
            messageId: expectedGroupId,
            id: '178',
            type: 1,
        })
        assert.equal(reactUsers.users.length, 1)
        assert.equal(reactUsers.users[0].card, 'AliceCard')
        assert.equal(reactUsers.isComplete, true)

        // 免打扰读写同步（3 = 屏蔽）
        await adapter.setRoomNotifyMode!(-20001, 3)
        assert.equal(groupMsgMask, 3)
        const syncRes = await (adapter as any).syncNotificationSettings()
        assert.equal(syncRes.ok, true)
        assert.equal(syncRes.syncedTotal, syncRes.syncedGroups + syncRes.syncedFriends)
        const dmRoom: any = await new Promise((r) => (adapter as any).getRoom(30001, r))
        assert.equal(dmRoom?.notifyMode, 4)

        // GFS rm/mv/rename
        const gfs = adapter.acquireGfs(20001)
        await gfs.rm('f1')
        await gfs.mv('f1', '/docs')
        await gfs.rename('f1', 'b.txt')
        assert.ok(calls.includes('rm:f1'))
        assert.ok(calls.includes('mv:f1:/docs'))
        assert.ok(calls.includes('rename:f1:b.txt'))

        // 删除好友透传 block
        const delRes = await (adapter as any).deleteFriend(30001, true)
        assert.equal(delRes.ok, true)
        assert.ok(calls.includes('delfriend:u_30001:true'))

        // 在线状态 & 群打卡 & 表情搜索
        await adapter.setOnlineStatus(11)
        await (adapter as any).sendGroupSign(20001)
        const emotes = await adapter.searchEmoticons('cat', '')
        assert.equal(emotes.items.length, 1)
        assert.ok(calls.includes('status:11'))
        assert.ok(calls.includes('clockin'))

        // 发送带 @ 的群消息
        await adapter.sendMessage({
            roomId: -20001,
            content: '@Alice hello',
            at: [{ text: '@Alice', id: 12345 }],
        } as any)
        assert.ok(calls.includes('send:2'))

        // 验证各类 Socket.IO 回调签名与返回值
        const stamps: any[] = await new Promise((r) => (adapter as any).getRoamingStamp(false, r))
        assert.ok(Array.isArray(stamps))
        const stamps1: any[] = await new Promise((r) => (adapter as any).getRoamingStamp(r))
        assert.ok(Array.isArray(stamps1))
        const roomViaCb: any = await new Promise((r) => (adapter as any).getRoom(-20001, r))
        assert.equal(roomViaCb?.roomId, -20001)
        const memberViaCb: any = await new Promise((r) => (adapter as any).getGroupMemberInfo(20001, 12345, false, r))
        assert.equal(memberViaCb?.card, 'AliceCard')
        const fwdViaCb: any[] = await new Promise((r) => (adapter as any).getForwardMsg('res-1', '', r))
        assert.deepEqual(fwdViaCb, [])
        const syncViaCb: any = await new Promise((r) => (adapter as any).syncNotificationSettings(r))
        assert.equal(syncViaCb.ok, true)
        const nickRes = await (adapter as any).setGroupNick(20001, 'MyCard')
        assert.equal(nickRes.ok, true)
        const banRes = await (adapter as any).setGroupBan(20001, 12345, 60)
        assert.equal(banRes.ok, true)
        const reqRes = await (adapter as any).handleRequest('group', 'llbot_group:20001:1:1:0', true)
        assert.equal(reqRes.ok, true)
        // 私聊回复查找应支持翻转 isSelf
        const dmAltLookup = await adapter.getMessageFromStorage(30001, encodePrivateMessageId(30001, 88, 0, true))
        assert.equal(dmAltLookup?._id, expectedDmId)

        // 合并转发创建与发送
        await (adapter as any).makeForward(
            [
                { user_id: 12345, nickname: 'Alice', message: '第一条 [Face: 1]' },
                { user_id: 67890, nickname: 'Bob', message: [{ type: 'text', data: { text: '第二条' } }] },
            ],
            false,
            10000,
            20001,
        )
        assert.ok(calls.includes('send:1'))

        // QQ 闪传全套能力（capabilities/resolve/stat/list/urls/upload/send）
        const ftCap = await (adapter as any).flashTransferRequest({ action: 'capabilities' })
        assert.equal(ftCap.ok, true)
        assert.equal(ftCap.data.available, true)
        const ftResolved = await (adapter as any).flashTransferRequest({
            action: 'resolve',
            input: 'https://flash.example.com/share?k=CODE1',
        })
        assert.equal(ftResolved.ok, true)
        assert.equal(ftResolved.data, 'fs-CODE1')
        const ftStat = await (adapter as any).flashTransferRequest({ action: 'stat', fileset_id: 'fs-CODE1' })
        assert.equal(ftStat.data.name, 'bundle.zip')
        const ftList = await (adapter as any).flashTransferRequest({ action: 'list', fileset_id: 'fs-CODE1' })
        assert.equal(ftList.data.length, 1)
        assert.equal(ftList.data[0].cli_fileid, 'cli-1')
        const ftUrls = await (adapter as any).flashTransferRequest({
            action: 'urls',
            fileset_id: 'fs-CODE1',
            files: ftList.data,
        })
        assert.equal(ftUrls.data[0].url, 'https://flash.example.com/dl/demo.bin')
        assert.equal(lastFlashDownloadReq.fileSha1Hex, undefined)
        assert.equal(lastFlashDownloadReq.fileMd5Hex, undefined)
        assert.equal(lastFlashDownloadReq.fileSize, 2048)
        assert.equal(ftUrls.data[0].sha1, '0123456789abcdef0123456789abcdef01234567')
        const ftUpload = await (adapter as any).flashTransferRequest({
            action: 'upload',
            name: 'testpack',
            entries: [{ relative_path: 'a.txt', source_path: '/tmp/a.txt', is_dir: false, size: 1 }],
        })
        assert.equal(ftUpload.ok, true)
        assert.equal(ftUpload.data.fileset_id, 'fs-new')
        const ftSend = await (adapter as any).flashTransferRequest({
            action: 'send',
            fileset_id: 'fs-new',
            group: true,
            target: 20001,
        })
        assert.equal(ftSend.ok, true)

        // stop() 彻底卸载所有监听
        await adapter.stop()
        assert.equal(adapter.isRunning, false)
        for (const set of listeners.values()) {
            assert.equal(set.size, 0)
        }
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter refreshes historical NT image rkeys, fixes getNTPicURLbyFileid, falls back on empty md5 url, and parses getForwardedMsgs msgList', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-nt-img-test-'))
    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const rkeyRefreshCalls: boolean[] = []
    let currentGroupRkey = '&rkey=GROUP_FRESH_1'
    let currentPrivateRkey = '&rkey=PRIV_FRESH_1'

    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
        },
        app: {
            async sendMessage() {
                throw new Error('not used')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (uin: number) => `u_${uin}`,
            getUserByUin: async (uin: number) => ({ uin, nick: `User${uin}` }),
        },
        ntFriendApi: {
            getFriends: async () => [{ uin: 30001, nick: 'Friend1', remark: '' }],
            getFriendByUin: async (uin: number) => ({ uin, nick: `Friend${uin}`, remark: '' }),
            isFriend: async () => true,
        },
        ntGroupApi: {
            getGroups: async () => [
                { groupCode: 20001, groupName: 'TestGroup', memberCount: 2, maxMemberCount: 100, msgMask: 1 },
            ],
            getGroup: async () => ({
                groupCode: 20001,
                groupName: 'TestGroup',
                memberCount: 2,
                maxMemberCount: 100,
                msgMask: 1,
            }),
            getGroupMembers: async () => [],
        },
        ntMsgApi: {
            getSingleMsg: async () => ({ msgList: [] }),
            getMsgsBySeqAndCount: async () => ({ msgList: [] }),
            getLatestMsgSeq: async () => 0,
            setMsgRead: async () => {},
            getForwardedMsgs: async () => ({
                msgList: [
                    {
                        msgId: 'fwd-1',
                        msgTime: 1700000010,
                        msgSeq: 1,
                        msgRandom: 0,
                        senderUid: 'u_12345',
                        senderUin: 12345,
                        peerUid: '20001',
                        peerUin: 20001,
                        sendNickName: 'Alice',
                        chatType: NT_CHAT_TYPE.Group,
                        elements: [
                            {
                                elementType: NT_ELEMENT_TYPE.Pic,
                                picElement: {
                                    fileUuid: 'EhQ_fwd_uuid',
                                    originImageUrl: '',
                                    md5HexStr: '',
                                    picWidth: 100,
                                    picHeight: 100,
                                    picSubType: 0,
                                },
                            },
                        ],
                    },
                ],
            }),
        },
        ntFileApi: {
            rkeyManager: {
                getRkey: async (refresh = false) => {
                    rkeyRefreshCalls.push(refresh)
                    return {
                        group_rkey: currentGroupRkey,
                        private_rkey: currentPrivateRkey,
                        expired_time: Math.floor(Date.now() / 1000) + 3600,
                    }
                },
            },
            // 模拟 ntqq-protocol 在 originImageUrl 与 md5HexStr 为空时的兜底行为
            getImageUrl: async (originImageUrl: string, md5HexStr: string) => {
                if (!originImageUrl) {
                    return `https://gchat.qpic.cn/gchatpic_new/0/0-0-${(md5HexStr || '').toUpperCase()}/0`
                }
                return `https://multimedia.nt.qq.com.cn${originImageUrl}`
            },
            getPttUrl: async () => '',
            getVideoUrl: async () => '',
        },
        ntWebApi: {
            getCookies: async () => '',
        },
        on(event, listener) {
            let set = listeners.get(event)
            if (!set) {
                set = new Set()
                listeners.set(event, set)
            }
            set.add(listener)
            return () => set!.delete(listener)
        },
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
        dataDir: tmpDir,
    })

    try {
        process.env.ICALINGUA_SQLITE_DRIVER = 'node:sqlite'
        await adapter.start()

        // 1. getNTPicURLbyFileid 正确拼装新鲜 rkey，且 15s 冷却内不重复强制刷新
        const gUrl1 = await new Promise<string>((r) =>
            (adapter as any).getNTPicURLbyFileid('EhQ_test_fileid', '1407', r),
        )
        assert.equal(
            gUrl1,
            'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhQ_test_fileid&spec=0&rkey=GROUP_FRESH_1',
        )
        assert.ok(!gUrl1.includes('0-0-/0'))
        assert.equal(rkeyRefreshCalls[0], true)

        const pUrl = await new Promise<string>((r) =>
            (adapter as any).getNTPicURLbyFileid('EhQ_priv_fileid', '1406', r),
        )
        assert.equal(
            pUrl,
            'https://multimedia.nt.qq.com.cn/download?appid=1406&fileid=EhQ_priv_fileid&spec=0&rkey=PRIV_FRESH_1',
        )
        assert.equal(rkeyRefreshCalls[1], false)

        const emptyUrl = await new Promise<string>((r) => (adapter as any).getNTPicURLbyFileid('', '1407', r))
        assert.equal(emptyUrl, '')

        // 2. getForwardMsg 正确解析 { msgList } 且 segmentDeps.getImageUrl 对空 md5 兜底回退 NT download URL
        const fwdMsgs: any[] = await new Promise((r) => (adapter as any).getForwardMsg('res-1', '', r))
        assert.equal(fwdMsgs.length, 1)
        assert.equal(
            fwdMsgs[0].file?.url,
            'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhQ_fwd_uuid&spec=0&rkey=GROUP_FRESH_1',
        )

        // 3. 写入带旧 rkey 的历史消息（含 replyMessage 与多图）
        const msgId1 = encodeGroupMessageId(20001, 12345, 501, 0)
        const oldGroupUrl = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhQ_g1&spec=0&rkey=OLD_G'
        const oldPrivateUrl = 'https://gchat.qpic.cn/download?appid=1406&fileid=EhQ_p1&spec=0&rkey=OLD_P'
        const legacyUrl = 'https://gchat.qpic.cn/gchatpic_new/0/0-0-0123456789ABCDEF0123456789ABCDEF/0'
        await (adapter as any).addRoom({
            roomId: -20001,
            roomName: 'TestGroup',
            users: [],
            unreadCount: 0,
            priority: 2,
            lastMessage: { content: 'old', username: 'Alice', timestamp: '12:00' },
        })
        await (adapter as any).appendSystemMessage(-20001, {
            _id: msgId1,
            content: 'hist pic keyword_rkey',
            senderId: 12345,
            username: 'Alice',
            date: '2026-12-29',
            time: 1700000100000,
            timestamp: '12:00',
            file: { type: 'image/jpeg', url: oldGroupUrl },
            files: [
                { type: 'image/jpeg', url: oldGroupUrl },
                { type: 'image/jpeg', url: legacyUrl },
            ],
            replyMessage: {
                _id: 'reply-1',
                content: 'orig',
                senderId: 12345,
                username: 'Alice',
                file: { type: 'image/jpeg', url: oldPrivateUrl },
                files: [{ type: 'image/jpeg', url: oldPrivateUrl }],
            },
        })

        // 切换新 rkey 并验证全部读取出口均已刷新
        currentGroupRkey = '&rkey=GROUP_FRESH_2'
        currentPrivateRkey = '&rkey=PRIV_FRESH_2'
        const expectG = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhQ_g1&spec=0&rkey=GROUP_FRESH_2'
        const expectP = 'https://gchat.qpic.cn/download?appid=1406&fileid=EhQ_p1&spec=0&rkey=PRIV_FRESH_2'

        const assertMessageRefreshed = (m: any) => {
            assert.equal(m.file?.url, expectG)
            assert.equal(m.files?.[0]?.url, expectG)
            assert.equal(m.files?.[1]?.url, legacyUrl)
            assert.equal(m.replyMessage?.file?.url, expectP)
            assert.equal(m.replyMessage?.files?.[0]?.url, expectP)
        }

        const single = await adapter.getMessageFromStorage(-20001, msgId1)
        assertMessageRefreshed(single)

        const fetched: any[] = await new Promise((r) => (adapter as any).fetchMessages(-20001, {}, null, r))
        assertMessageRefreshed(fetched[0])

        const around: any[] = await new Promise((r) =>
            (adapter as any).fetchMessagesAround(-20001, msgId1, 2, 2, null, r),
        )
        assertMessageRefreshed(around[0])

        const imgs: any[] = await new Promise((r) =>
            (adapter as any).fetchImageMessages(-20001, undefined, undefined, null, r),
        )
        assertMessageRefreshed(imgs[0])

        const bySender: any[] = await new Promise((r) =>
            (adapter as any).fetchMessagesBySender(-20001, 12345, undefined, undefined, null, r),
        )
        assertMessageRefreshed(bySender[0])

        const searched: any[] = await new Promise((r) =>
            (adapter as any).searchMessages(-20001, 'keyword_rkey', undefined, 12345, undefined, undefined, null, r),
        )
        assertMessageRefreshed(searched[0])

        const cal: any = await new Promise((r) => (adapter as any).fetchMessageCalendar(-20001, 480, r))
        assert.ok(Array.isArray(cal.days))
        for (const d of cal.days) {
            if (d.previewImageUrl) {
                assert.equal(d.previewImageUrl, expectG)
            }
        }

        await adapter.stop()
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter renders gray tips for private self-initiated pokes, qq/raw pokes, incoming pokes, self pokes, and group pokes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-nt-nudge-test-'))
    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const friendPokeCalls: Array<{ friendUin: number; isSelf: boolean }> = []

    const emit = async (event: string, payload: any) => {
        for (const fn of listeners.get(event) || []) {
            await fn(payload)
        }
    }

    const buildFriendNudgeRaw = (
        fromUin: number,
        toUin: number,
        operatorUin: number,
        targetUin: number,
        action: string,
        suffix: string,
    ) => {
        const param = (k: string, v: string) =>
            encodeMessageField(7, [encodeBytesField(1, Buffer.from(k)), encodeBytesField(2, Buffer.from(v))])
        const grayTip = Buffer.concat([
            encodeVarintField(1, 12),
            param('uin_str1', String(operatorUin)),
            param('uin_str2', String(targetUin)),
            param('action_str', action),
            param('suffix_str', suffix),
        ])
        const msg = Buffer.concat([
            encodeMessageField(1, [encodeVarintField(1, fromUin), encodeVarintField(5, toUin)]),
            encodeMessageField(2, [encodeVarintField(1, 528), encodeVarintField(2, 290)]),
            encodeMessageField(3, [encodeBytesField(2, grayTip)]),
        ])
        return { cmd: 'trpc.msg.olpush.OlPushService.MsgPush', payload: encodeMessageField(1, [msg]) }
    }

    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
        },
        app: {
            async sendMessage() {
                throw new Error('not used')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (uin: number) => `u_${uin}`,
            getUserByUin: async (uin: number) => ({ uin, nick: `User${uin}` }),
        },
        ntFriendApi: {
            getFriends: async () => [{ uin: 30001, nick: 'Friend1', remark: 'F1' }],
            getFriendByUin: async (uin: number) => ({ uin, nick: `Friend${uin}`, remark: uin === 30001 ? 'F1' : '' }),
            isFriend: async () => true,
            sendFriendNudge: async (friendUin: number, isSelf: boolean) => {
                friendPokeCalls.push({ friendUin, isSelf })
                return { errorCode: 0 }
            },
        },
        ntGroupApi: {
            getGroups: async () => [
                { groupCode: 20001, groupName: 'TestGroup', memberCount: 2, maxMemberCount: 100, msgMask: 1 },
            ],
            getGroup: async () => ({
                groupCode: 20001,
                groupName: 'TestGroup',
                memberCount: 2,
                maxMemberCount: 100,
                msgMask: 1,
            }),
            getGroupMembers: async () => [],
            getGroupMemberByUin: async (_g: number, uin: number) => ({
                uin,
                nick: `Nick${uin}`,
                cardName: uin === 12345 ? 'AliceCard' : '',
            }),
            sendGroupNudge: async () => ({ errorCode: 0 }),
        },
        ntMsgApi: {
            getSingleMsg: async () => ({ msgList: [] }),
            getMsgsBySeqAndCount: async () => ({ msgList: [] }),
            getLatestMsgSeq: async () => 0,
            setMsgRead: async () => {},
        },
        ntFileApi: {
            getImageUrl: async () => '',
            getPttUrl: async () => '',
            getVideoUrl: async () => '',
        },
        ntWebApi: {
            getCookies: async () => '',
        },
        on(event, listener) {
            let set = listeners.get(event)
            if (!set) {
                set = new Set()
                listeners.set(event, set)
            }
            set.add(listener)
            return () => set!.delete(listener)
        },
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
        dataDir: tmpDir,
    })

    try {
        process.env.ICALINGUA_SQLITE_DRIVER = 'node:sqlite'
        await adapter.start()
        await (adapter as any).addRoom({
            roomId: 30001,
            roomName: 'F1',
            users: [],
            unreadCount: 0,
            priority: 2,
            lastMessage: { content: 'init', username: 'F1', timestamp: '12:00' },
        })

        // 1. 私聊主动戳好友（nt/friend-nudge 错把 uin 设为 selfUin=10000）
        await (adapter as any).sendGroupPoke(30001, 30001)
        await emit('nt/friend-nudge', {
            uin: 10000,
            uid: 'u_self',
            isSelfSend: true,
            isSelfReceive: false,
            displayAction: '戳了戳',
            displaySuffix: '的脸',
        })
        let dmMsgs: any[] = await new Promise((r) => (adapter as any).fetchMessages(30001, {}, null, r))
        assert.equal(dmMsgs.length, 1)
        assert.ok(dmMsgs[0].system)
        assert.equal(dmMsgs[0].content, '你戳了戳F1的脸')
        let dmRoom: any = await new Promise((r) => (adapter as any).getRoom(30001, r))
        assert.equal(dmRoom?.lastMessage?.content, '你戳了戳F1的脸')

        // 2. 手机端主动戳好友（无本地 sendGroupPoke，仅通过 qq/raw 补齐对方 UIN）
        await emit('qq/raw', buildFriendNudgeRaw(10000, 30001, 10000, 30001, '拍了拍', '肩膀'))
        await emit('nt/friend-nudge', {
            uin: 10000,
            uid: 'u_self',
            isSelfSend: true,
            isSelfReceive: false,
            displayAction: '拍了拍',
            displaySuffix: '肩膀',
        })
        dmMsgs = await new Promise((r) => (adapter as any).fetchMessages(30001, {}, null, r))
        assert.equal(dmMsgs.length, 2)
        assert.ok(dmMsgs.some((m) => m.content === '你拍了拍F1肩膀'))

        // 3. 好友戳你
        await emit('nt/friend-nudge', {
            uin: 30001,
            uid: 'u_30001',
            isSelfSend: false,
            isSelfReceive: true,
            displayAction: '戳了戳',
            displaySuffix: '',
        })
        dmMsgs = await new Promise((r) => (adapter as any).fetchMessages(30001, {}, null, r))
        assert.equal(dmMsgs.length, 3)
        assert.ok(dmMsgs.some((m) => m.content === 'F1戳了戳你'))

        // 4. 私聊菜单点“戳自己”：sendGroupPoke(friendUin, selfUin)
        await (adapter as any).sendGroupPoke(30001, 10000)
        assert.deepEqual(friendPokeCalls[1], { friendUin: 30001, isSelf: true })
        await emit('nt/friend-nudge', {
            uin: 10000,
            uid: 'u_self',
            isSelfSend: true,
            isSelfReceive: true,
            displayAction: '戳了戳',
            displaySuffix: '的脸',
        })
        dmMsgs = await new Promise((r) => (adapter as any).fetchMessages(30001, {}, null, r))
        assert.ok(dmMsgs.some((m) => m.content === '你戳了戳自己的脸'))

        // 5. 群聊戳一戳使用 displayAction / displaySuffix 并解析成员名片
        await emit('nt/group-nudge', {
            groupCode: 20001,
            senderUin: 12345,
            receiverUin: 10000,
            displayAction: '戳了戳',
            displaySuffix: '的头',
        })
        const grpMsgs: any[] = await new Promise((r) => (adapter as any).fetchMessages(-20001, {}, null, r))
        assert.equal(grpMsgs.length, 1)
        assert.ok(grpMsgs[0].system)
        assert.equal(grpMsgs[0].content, 'AliceCard戳了戳你的头')

        await adapter.stop()
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter handles object getCookies with p_skey, { friends, categories } getFriendsFallback, group sc, and reply to image/stored messages', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-nt-friends-reply-test-'))
    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const emit = async (event: string, payload: any) => {
        for (const fn of listeners.get(event) || []) {
            await fn(payload)
        }
    }

    const remoteImageMsg: any = {
        msgId: 'src-pic',
        msgTime: 1700000005,
        msgSeq: 50,
        msgRandom: 0,
        senderUid: 'u_12345',
        senderUin: 12345,
        peerUid: '20001',
        peerUin: 20001,
        sendNickName: 'Alice',
        chatType: NT_CHAT_TYPE.Group,
        elements: [
            {
                elementType: NT_ELEMENT_TYPE.Pic,
                picElement: {
                    fileUuid: 'EhQ_reply_pic',
                    originImageUrl: '/download?appid=1407&fileid=EhQ_reply_pic&spec=0&rkey=TEST',
                    md5HexStr: '',
                    picWidth: 120,
                    picHeight: 80,
                    picSubType: 0,
                },
            },
        ],
    }

    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
        },
        app: {
            async sendMessage() {
                throw new Error('not used')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (uin: number) => `u_${uin}`,
            getUserByUin: async (uin: number) => ({ uin, nick: `User${uin}` }),
            getPSkey: async (domains: string[]) => new Map(domains.map((d) => [d, `pskey_${d}`])),
        },
        ntFriendApi: {
            getFriends: async () => ({
                friends: [
                    { uin: 30001, nick: 'Friend1', remark: 'F1', gender: 1, age: 20, categoryId: 2 },
                    { uin: 30002, nick: 'Friend2', remark: '', gender: 2, age: 18, categoryId: 0 },
                ],
                categories: new Map([[0, { categoryId: 0, categoryName: '我的好友' }]]),
            }),
            getFriendByUin: async (uin: number) => ({ uin, nick: `Friend${uin}`, remark: '' }),
            isFriend: async () => true,
        },
        ntGroupApi: {
            getGroups: async () => [
                {
                    groupCode: 20001,
                    groupName: 'TestGroup',
                    remark: 'MyGrp',
                    memberCount: 2,
                    maxMemberCount: 100,
                    msgMask: 1,
                },
            ],
            getGroup: async () => ({
                groupCode: 20001,
                groupName: 'TestGroup',
                remark: 'MyGrp',
                memberCount: 2,
                maxMemberCount: 100,
                msgMask: 1,
            }),
            getGroupMembers: async () => [],
        },
        ntMsgApi: {
            getSingleMsg: async (_peer: any, seq: number) => ({
                msgList: seq === 50 ? [remoteImageMsg] : [],
            }),
            getMsgsBySeqAndCount: async () => ({ msgList: [] }),
            getLatestMsgSeq: async () => 0,
            setMsgRead: async () => {},
        },
        ntFileApi: {
            getImageUrl: async (originImageUrl: string) => `https://multimedia.nt.qq.com.cn${originImageUrl}`,
            getPttUrl: async () => '',
            getVideoUrl: async () => '',
        },
        ntWebApi: {
            getCookies: async () => ({ uin: 'o10000', skey: '@TEST' }),
        },
        on(event, listener) {
            let set = listeners.get(event)
            if (!set) {
                set = new Set()
                listeners.set(event, set)
            }
            set.add(listener)
            return () => set!.delete(listener)
        },
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
        dataDir: tmpDir,
    })

    try {
        process.env.ICALINGUA_SQLITE_DRIVER = 'node:sqlite'
        await adapter.start()

        // 1. getCookies 对象转字符串并补齐 p_skey
        const cookieStr: string = await new Promise((r) => (adapter as any).getCookies('qzone.qq.com', r))
        const cookieMap = Object.fromEntries(cookieStr.split('; ').map((pair) => pair.split('=')))
        assert.equal(cookieMap.uin, 'o10000')
        assert.equal(cookieMap.skey, '@TEST')
        assert.equal(cookieMap.p_skey, 'pskey_qzone.qq.com')

        // 2. getFriendsFallback 解包 { friends, categories } 并返回 SearchableFriend 完整字段
        const friends: any[] = await new Promise((r) => (adapter as any).getFriendsFallback(r))
        assert.equal(friends.length, 2)
        assert.deepEqual(friends[0], {
            user_id: 30001,
            uin: 30001,
            nick: 'Friend1',
            nickname: 'Friend1',
            remark: 'F1',
            age: 20,
            sex: 'male',
            class_id: 2,
            sc: 'FRIEND1F130001',
        })
        assert.equal(friends[1].sex, 'female')

        // 3. getGroups 携带 sc 搜索字段
        const groups: any[] = await new Promise((r) => (adapter as any).getGroups(r))
        assert.equal(groups.length, 1)
        assert.equal(groups[0].sc, 'TESTGROUPMYGRP20001')

        // 4. 回复图片消息（原消息不在本地存储）不再报解析失败，且保留图片 URL 与 Milky ID
        await emit('nt/message-created', {
            message: {
                msgId: 'reply-to-pic',
                msgTime: 1700000010,
                msgSeq: 51,
                msgRandom: 0,
                senderUid: 'u_67890',
                senderUin: 67890,
                peerUid: '20001',
                peerUin: 20001,
                sendNickName: 'Bob',
                chatType: NT_CHAT_TYPE.Group,
                elements: [
                    {
                        elementType: NT_ELEMENT_TYPE.Reply,
                        replyElement: { replyMsgSeq: 50, senderUin: 12345, replyMsgTime: 1700000005 },
                    },
                    {
                        elementType: NT_ELEMENT_TYPE.Text,
                        textElement: { content: '好看', atType: 0, atUin: 0 },
                    },
                ],
            },
        })

        const expectedReplyId = encodeGroupMessageId(20001, 12345, 50, 0)
        const replyMsgId = encodeGroupMessageId(20001, 67890, 51, 0)
        const storedReply = await adapter.getMessageFromStorage(-20001, replyMsgId)
        assert.ok(storedReply)
        assert.equal(storedReply.content, '好看')
        assert.equal(storedReply.replyMessage?._id, expectedReplyId)
        assert.equal(
            storedReply.replyMessage?.file?.url,
            'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhQ_reply_pic&spec=0&rkey=TEST',
        )

        // 5. 回复本地已有消息直接命中存储中的原消息
        const localOrigId = encodeGroupMessageId(20001, 12345, 60, 0)
        await emit('nt/message-created', {
            message: {
                msgId: 'local-orig',
                msgTime: 1700000020,
                msgSeq: 60,
                msgRandom: 0,
                senderUid: 'u_12345',
                senderUin: 12345,
                peerUid: '20001',
                peerUin: 20001,
                sendNickName: 'AliceStored',
                chatType: NT_CHAT_TYPE.Group,
                elements: [{ elementType: NT_ELEMENT_TYPE.Text, textElement: { content: 'local text', atType: 0 } }],
            },
        })
        await emit('nt/message-created', {
            message: {
                msgId: 'reply-to-local',
                msgTime: 1700000021,
                msgSeq: 61,
                msgRandom: 0,
                senderUid: 'u_67890',
                senderUin: 67890,
                peerUid: '20001',
                peerUin: 20001,
                sendNickName: 'Bob',
                chatType: NT_CHAT_TYPE.Group,
                elements: [
                    {
                        elementType: NT_ELEMENT_TYPE.Reply,
                        replyElement: { replyMsgSeq: 60, senderUin: 12345, replyMsgTime: 1700000020 },
                    },
                    { elementType: NT_ELEMENT_TYPE.Text, textElement: { content: 'reply local', atType: 0 } },
                ],
            },
        })
        const storedLocalReply = await adapter.getMessageFromStorage(-20001, encodeGroupMessageId(20001, 67890, 61, 0))
        assert.ok(storedLocalReply)
        assert.equal(storedLocalReply.replyMessage?._id, localOrigId)
        assert.equal(storedLocalReply.replyMessage?.username, 'AliceStored')
        assert.equal(storedLocalReply.replyMessage?.content, 'local text')

        await adapter.stop()
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter supports +1 media URLs (image & silk voice), chunked upload via file.path, private file payload, and gfs.download gid', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-nt-upload-plus1-'))
    const uploadDir = path.join(tmpDir, 'uploads')
    resetUploadCacheForTest()
    setTempDir(uploadDir)

    // 准备 1x1 PNG 与带 #!SILK_V3 头的测试文件
    const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=',
        'base64',
    )
    const pngPath = path.join(tmpDir, 'pic.png')
    fs.writeFileSync(pngPath, pngBytes)

    const silkBytes = Buffer.concat([Buffer.from('\x02#!SILK_V3'), Buffer.alloc(64, 1)])
    const silkPath = path.join(tmpDir, 'voice.slk')
    fs.writeFileSync(silkPath, silkBytes)

    const fileBytes = Buffer.from('hello chunked upload!')
    const fileHash = crypto.createHash('sha256').update(fileBytes).digest('hex')
    await new Promise<void>((resolve) => {
        requestUpload('doc.txt', fileHash, fileBytes.length, () => {
            uploadFile(fileHash, 0, fileBytes, fileHash, () => resolve())
        })
    })

    const sentElements: any[][] = []
    const groupFileCalls: any[] = []
    const privateFileSendCalls: any[] = []
    const getFileUrlCalls: any[] = []
    const md510M = Buffer.from('0123456789abcdef', 'utf8')

    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
        },
        app: {
            async sendMessage(_ctx, _peer, elements) {
                sentElements.push(elements)
                return {
                    msgId: String(sentElements.length),
                    msgTime: 1700000100,
                    msgSeq: sentElements.length,
                    msgRandom: 0,
                    senderUid: 'u_self',
                    senderUin: 10000,
                    peerUid: '20001',
                    peerUin: 20001,
                    sendNickName: 'SelfBot',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [],
                }
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (uin: number) => `u_${uin}`,
            getUserByUin: async (uin: number) => ({ uin, nick: `User${uin}` }),
        },
        ntFriendApi: {
            getFriends: async () => ({ friends: [], categories: new Map() }),
            getFriendByUin: async (uin: number) => ({ uin, nick: `Friend${uin}`, remark: '' }),
            isFriend: async () => true,
        },
        ntGroupApi: {
            getGroups: async () => [
                { groupCode: 20001, groupName: 'TestGroup', memberCount: 2, maxMemberCount: 100, msgMask: 1 },
            ],
            getGroup: async () => ({
                groupCode: 20001,
                groupName: 'TestGroup',
                memberCount: 2,
                maxMemberCount: 100,
                msgMask: 1,
            }),
            getGroupMembers: async () => [],
        },
        ntMsgApi: {
            getMsgsBySeqAndCount: async () => ({ msgList: [] }),
            getLatestMsgSeq: async () => 0,
            setMsgRead: async () => {},
            sendGroupFileMessage: async (groupCode: number, fileId: string, busId: number) => {
                groupFileCalls.push({ groupCode, fileId, busId })
                return { retCode: 0 }
            },
            getSingleMsg: async (_peer: any, seq: number) => {
                if (seq === 88) {
                    return {
                        msgList: [
                            {
                                msgId: '88',
                                msgTime: 1700000088,
                                msgSeq: 88,
                                msgRandom: 0,
                                senderUid: 'u_sender',
                                senderUin: 30001,
                                peerUid: '20001',
                                peerUin: 20001,
                                sendNickName: 'Alice',
                                chatType: NT_CHAT_TYPE.Group,
                                elements: [
                                    {
                                        elementType: NT_ELEMENT_TYPE.File,
                                        fileElement: { fileUuid: 'f-msg', fileName: '报告.pdf', fileSize: 123 },
                                    },
                                ],
                            },
                        ],
                    }
                }
                return { msgList: [] }
            },
            sendPrivateFileMessage: async (opts: any) => {
                privateFileSendCalls.push(opts)
                return { resultCode: 0 }
            },
        },
        ntFileApi: {
            getImageUrl: async () => '',
            getPttUrl: async () => '',
            getVideoUrl: async () => '',
            getFileUrl: async (fid: string, isGroup: boolean, receiverUid: string) => {
                getFileUrlCalls.push({ fid, isGroup, receiverUid })
                if (fid === 'f-bad-empty-host') {
                    return { retCode: 0, url: 'https:///ftn_handler//?fname=' }
                }
                if (fid === 'f-bad-ret') {
                    return { retCode: -1, url: 'https://example.com/should-ignore' }
                }
                if (fid === 'f-priv-sent' && receiverUid === 'u_self') {
                    return { retCode: 0, url: 'https:///ftn_handler//?fname=' }
                }
                if (fid === 'f-msg') {
                    return { retCode: 0, url: `https://example.com/ftn_handler/abcdef/?fname=` }
                }
                return { retCode: 0, url: `https://example.com/gfs/${receiverUid}/${fid}` }
            },
            uploadGroupFile: async (_g: number, p: string, name: string) => {
                assert.deepEqual(fs.readFileSync(p), fileBytes)
                assert.equal(name, 'doc.txt')
                return { fileId: 'gf-1', busId: 102 }
            },
            uploadPrivateFile: async (_ct: number, _uid: string, p: string, name: string) => {
                assert.deepEqual(fs.readFileSync(p), fileBytes)
                assert.equal(name, 'doc.txt')
                return {
                    fileId: 'pf-1',
                    fileSize: fileBytes.length,
                    file10MMd5: md510M,
                    crcMedia: 'crc-1',
                }
            },
        },
        ntWebApi: {
            getCookies: async () => '',
        },
        on: () => () => {},
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
        dataDir: tmpDir,
    })

    try {
        process.env.ICALINGUA_SQLITE_DRIVER = 'node:sqlite'
        await adapter.start()

        // 1. 右键 +1 图片（无 content 与 b64，仅 media[].url）
        await adapter.sendMessage({
            roomId: -20001,
            content: '',
            media: [{ url: pathToFileURL(pngPath).href }],
        } as any)
        assert.equal(sentElements.length, 1)
        assert.equal(sentElements[0][0].elementType, NT_ELEMENT_TYPE.Pic)

        // 2. 右键 +1 语音（无 content 与 b64，仅 media[].url + audio/silk）
        await adapter.sendMessage({
            roomId: -20001,
            content: '',
            media: [{ url: pathToFileURL(silkPath).href, type: 'audio/silk' }],
        } as any)
        assert.equal(sentElements.length, 2)
        assert.equal(sentElements[1][0].elementType, NT_ELEMENT_TYPE.Ptt)

        // 3. 分片上传发送群文件（哈希位于 file.path）
        await adapter.sendMessage({
            roomId: -20001,
            content: '',
            file: { path: fileHash, name: 'doc.txt', type: 'text/plain' },
        } as any)
        assert.deepEqual(groupFileCalls, [{ groupCode: 20001, fileId: 'gf-1', busId: 102 }])

        // 4. 分片上传发送私聊文件（验证完整 sendPrivateFileMessage 参数）
        await adapter.sendMessage({
            roomId: 30001,
            content: '',
            file: { path: fileHash, name: 'doc.txt', type: 'text/plain' },
        } as any)
        assert.deepEqual(privateFileSendCalls, [
            {
                toUin: 30001,
                toUid: 'u_30001',
                fileUuid: 'pf-1',
                fileName: 'doc.txt',
                fileSize: fileBytes.length,
                file10MMd5: md510M,
                crcMedia: 'crc-1',
            },
        ])

        // 5. gfs.download / gfs.stat / getGroupFileMeta 透传群号，且过滤畸形 ftn_handler URL 与非零 retCode
        const dl = await adapter.acquireGfs(20001).download('f1')
        assert.equal(dl.url, 'https://example.com/gfs/20001/f1')
        const st = (await adapter.acquireGfs(20001).stat('f1')) as any
        assert.equal(st.url, 'https://example.com/gfs/20001/f1')
        const groupMeta = await new Promise<{ url: string }>((resolve) =>
            adapter.getGroupFileMeta(20001, 'f-bad-empty-host', resolve),
        )
        assert.equal(groupMeta.url, '')
        const groupMetaRet = await new Promise<{ url: string }>((resolve) =>
            adapter.getGroupFileMeta(20001, 'f-bad-ret', resolve),
        )
        assert.equal(groupMetaRet.url, '')

        // 6. getPrivateFileUrl 优先传 selfUid，失败/畸形时回退传 peerUid
        const privRecvUrl = await new Promise<string>((resolve) =>
            adapter.getPrivateFileUrl('30001|f-priv-recv|hash', resolve),
        )
        assert.equal(privRecvUrl, 'https://example.com/gfs/u_self/f-priv-recv')
        const privSentUrl = await new Promise<string>((resolve) =>
            adapter.getPrivateFileUrl('30001|f-priv-sent|hash', resolve),
        )
        assert.equal(privSentUrl, 'https://example.com/gfs/u_30001/f-priv-sent')

        // 7. getMsgNewURL 支持群文件消息元素并补全 fname
        const groupFileMsgId = encodeGroupMessageId(20001, 30001, 88, 0)
        const refreshedFileUrl = await new Promise<string>((resolve) => adapter.getMsgNewURL(groupFileMsgId, resolve))
        assert.equal(
            refreshedFileUrl,
            `https://example.com/ftn_handler/abcdef/?fname=${encodeURIComponent('报告.pdf')}`,
        )

        assert.deepEqual(getFileUrlCalls, [
            { fid: 'f1', isGroup: true, receiverUid: '20001' },
            { fid: 'f1', isGroup: true, receiverUid: '20001' },
            { fid: 'f-bad-empty-host', isGroup: true, receiverUid: '20001' },
            { fid: 'f-bad-ret', isGroup: true, receiverUid: '20001' },
            { fid: 'f-priv-recv', isGroup: false, receiverUid: 'u_self' },
            { fid: 'f-priv-sent', isGroup: false, receiverUid: 'u_self' },
            { fid: 'f-priv-sent', isGroup: false, receiverUid: 'u_30001' },
            { fid: 'f-msg', isGroup: true, receiverUid: '20001' },
        ])

        await adapter.stop()
    } finally {
        await adapter.stop().catch(() => {})
        resetUploadCacheForTest()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('socketIoProvider closes without sending Socket.IO DISCONNECT packet (41) and allows same-port re-auth', async () => {
    const getFreePort = () =>
        new Promise<number>((resolve, reject) => {
            const s = net.createServer()
            s.once('error', reject)
            s.listen(0, '127.0.0.1', () => {
                const addr = s.address() as net.AddressInfo
                s.close(() => resolve(addr.port))
            })
        })

    const port = await getFreePort()
    const privKey = ed.utils.randomPrivateKey()
    const pubKey = Buffer.from(await ed.getPublicKey(privKey)).toString('hex')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-sio-reload-'))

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
        },
        { ...emptyLoginForm, storageType: 'sqlite' },
    )

    const makeMockAdapter = (stampUrl: string) =>
        new Proxy(
            {
                loggedIn: true,
                disabledFeatures: ['IdLogin'],
                supportsNotificationSync: false,
                sendOnlineData: async () => {},
                getRoamingStamp: (noCache: boolean, cb: (stamps: any[]) => void) => {
                    if (typeof noCache === 'function') (noCache as any)([{ id: 0, url: stampUrl }])
                    else cb?.([{ id: 0, url: stampUrl }])
                },
            } as Record<string, any>,
            {
                get(target, prop) {
                    if (prop in target) return target[prop as string]
                    if (typeof prop === 'string') return () => {}
                    return undefined
                },
            },
        )

    const connectAndAuth = async (expectedUrl: string) => {
        const receivedPackets: string[] = []
        const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`)
        const closedPromise = new Promise<void>((resolve) => ws.once('close', () => resolve()))
        await new Promise<void>((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('ws auth timeout')), 5000)
            ws.on('error', (err) => {
                clearTimeout(t)
                reject(err)
            })
            ws.on('message', async (raw) => {
                const msg = raw.toString()
                receivedPackets.push(msg)
                if (msg.startsWith('0')) {
                    ws.send('40')
                } else if (msg.startsWith('42["requireAuth"')) {
                    const [, salt] = JSON.parse(msg.slice(2))
                    const sig = Buffer.from(await ed.sign(salt, privKey)).toString('hex')
                    ws.send(`42${JSON.stringify(['auth', sig, 'main', true])}`)
                } else if (msg.startsWith('42["authSucceed"')) {
                    ws.send('420["getRoamingStamp",false]')
                } else if (msg.startsWith('430')) {
                    const [stamps] = JSON.parse(msg.slice(3))
                    assert.deepEqual(stamps, [{ id: 0, url: expectedUrl }])
                    clearTimeout(t)
                    resolve()
                }
            })
        })
        return { ws, receivedPackets, closedPromise }
    }

    let server1: Awaited<ReturnType<typeof startBridgeServer>> | null = null
    let server2: Awaited<ReturnType<typeof startBridgeServer>> | null = null
    try {
        server1 = await startBridgeServer(makeMockAdapter('https://example.com/v1.png') as any, { managedLogin: true })
        const c1 = await connectAndAuth('https://example.com/v1.png')
        await server1.close()
        server1 = null
        await c1.closedPromise
        // 关键断言：服务端不得下发 "41" (io server disconnect)，否则 socket.io-client 会永久停止自动重连
        assert.equal(
            c1.receivedPackets.some((p) => p === '41' || p.startsWith('41')),
            false,
            `unexpected Socket.IO disconnect packet: ${JSON.stringify(c1.receivedPackets)}`,
        )

        server2 = await startBridgeServer(makeMockAdapter('https://example.com/v2.png') as any, { managedLogin: true })
        const c2 = await connectAndAuth('https://example.com/v2.png')
        c2.ws.close()
        await c2.closedPromise
        await server2.close()
        server2 = null
    } finally {
        await server1?.close().catch(() => {})
        await server2?.close().catch(() => {})
        resetBridgeConfig()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter sendOnlineData publishes utime-sorted setAllRooms snapshot and updateRoom routes read state through syncRead', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-room-order-test-'))
    const privKey = ed.utils.randomPrivateKey()
    const pubKeyHex = Buffer.from(await ed.getPublicKey(privKey)).toString('hex')
    const port = await new Promise<number>((resolve, reject) => {
        const probe = net.createServer()
        probe.listen(0, '127.0.0.1', () => {
            const addr = probe.address()
            if (addr && typeof addr === 'object') {
                probe.close(() => resolve(addr.port))
            } else {
                probe.close(() => reject(new Error('failed to allocate port')))
            }
        })
        probe.on('error', reject)
    })

    configureBridge({
        host: '127.0.0.1',
        port,
        pubKey: pubKeyHex,
        autoSyncNotificationSettings: false,
    })

    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
        },
        app: {
            sendMessage: async () => {
                throw new Error('unexpected sendMessage')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (u: number) => `u_${u}`,
        },
        ntFriendApi: {
            getFriendByUin: async () => null,
            isFriend: async () => true,
        },
        ntGroupApi: {
            getGroup: async () => ({ groupCode: '20001', groupName: 'NotifyGroup' }),
            getGroups: async () => [],
        },
        ntMsgApi: {},
        ntFileApi: {
            getImageUrl: async () => 'https://example.com/notify.png',
            getPttUrl: async () => '',
            getVideoUrl: async () => '',
        },
        on(event, listener) {
            let set = listeners.get(event)
            if (!set) {
                set = new Set()
                listeners.set(event, set)
            }
            set.add(listener)
            return () => set!.delete(listener)
        },
    }
    const emitNt = async (event: string, payload: any) => {
        for (const fn of listeners.get(event) || []) {
            await fn(payload)
        }
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        dataDir: tmpDir,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
    })

    let server: Awaited<ReturnType<typeof startBridgeServer>> | null = null
    let ws: WebSocket | null = null
    const events: Array<{ name: string; args: any[] }> = []

    try {
        await adapter.start()
        const storage = (adapter as any).storage
        assert.ok(storage)
        await storage.addRoom({
            roomId: 101,
            roomName: 'Older',
            index: 0,
            unreadCount: 2,
            priority: 4,
            utime: 1000,
            users: [],
            lastMessage: { content: 'old', timestamp: '10:00' },
            at: true,
            atMessageId: 'm1',
        })
        await storage.addRoom({
            roomId: 102,
            roomName: 'Newer',
            index: 0,
            unreadCount: 0,
            priority: 4,
            utime: 3000,
            users: [],
            lastMessage: { content: 'new', timestamp: '10:02' },
            at: false,
            atMessageId: null,
        })
        await storage.addRoom({
            roomId: 103,
            roomName: 'Middle',
            index: 0,
            unreadCount: 0,
            priority: 4,
            utime: 2000,
            users: [],
            lastMessage: { content: 'mid', timestamp: '10:01' },
            at: false,
            atMessageId: null,
        })

        server = await startBridgeServer(adapter as any, { managedLogin: true })

        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout waiting for auth snapshot')), 5000)
            ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`)
            ws.on('error', reject)
            ws.on('message', async (raw) => {
                const msg = raw.toString()
                if (msg.startsWith('0')) {
                    ws!.send('40')
                } else if (msg.startsWith('42["requireAuth"')) {
                    const [, salt] = JSON.parse(msg.slice(2))
                    const sig = Buffer.from(await ed.sign(salt, privKey)).toString('hex')
                    ws!.send(`42${JSON.stringify(['auth', sig, 'main', true])}`)
                } else if (msg.startsWith('42[')) {
                    const [name, ...args] = JSON.parse(msg.slice(2))
                    events.push({ name, args })
                    if (name === 'setAllRooms') {
                        clearTimeout(timer)
                        resolve()
                    }
                }
            })
        })

        const initialSnapshot = events.find((e) => e.name === 'setAllRooms')
        assert.deepEqual(
            initialSnapshot!.args[0].map((r: any) => r.roomId),
            [102, 103, 101],
        )

        // 模拟 sendOnlineData() 周期刷新：应推送按 utime DESC 排序的 setAllRooms
        events.length = 0
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout waiting for refresh snapshot')), 5000)
            const check = () => {
                if (events.some((e) => e.name === 'onlineData') && events.some((e) => e.name === 'setAllRooms')) {
                    clearTimeout(timer)
                    resolve()
                    return
                }
                setTimeout(check, 10)
            }
            void adapter.sendOnlineData()
            check()
        })
        const refreshed = events.find((e) => e.name === 'setAllRooms')
        assert.deepEqual(
            refreshed!.args[0].map((r: any) => r.roomId),
            [102, 103, 101],
        )

        // updateRoom 传已读状态时应通过 clients.applyRoomUpdate 广播 syncRead
        events.length = 0
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout waiting for syncRead')), 5000)
            const check = () => {
                if (events.some((e) => e.name === 'syncRead' && e.args[0] === 101)) {
                    clearTimeout(timer)
                    resolve()
                    return
                }
                setTimeout(check, 10)
            }
            void adapter.updateRoom(101, { unreadCount: 0, at: false, atMessageId: null })
            check()
        })
        const updatedRoom = await storage.getRoom(101)
        assert.equal(updatedRoom.unreadCount, 0)
        assert.equal(updatedRoom.at, false)
        assert.equal(updatedRoom.atMessageId, null)

        // removeChat 应触发刷新后的 setAllRooms
        events.length = 0
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout waiting for setAllRooms after removeChat')), 5000)
            const check = () => {
                if (events.some((e) => e.name === 'setAllRooms')) {
                    clearTimeout(timer)
                    resolve()
                    return
                }
                setTimeout(check, 10)
            }
            void adapter.removeChat(103)
            check()
        })
        const afterRemove = events.find((e) => e.name === 'setAllRooms')
        assert.deepEqual(
            afterRemove!.args[0].map((r: any) => r.roomId),
            [102, 101],
        )

        // 普通群消息（带 @ 与图片）应广播 notify 事件并写入 room.at / room.atMessageId
        events.length = 0
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout waiting for incoming notify')), 5000)
            const check = () => {
                if (events.some((e) => e.name === 'notify')) {
                    clearTimeout(timer)
                    resolve()
                    return
                }
                setTimeout(check, 10)
            }
            void emitNt('nt/message-created', {
                message: {
                    msgId: '501',
                    msgTime: 1700000501,
                    msgSeq: 501,
                    msgRandom: 0,
                    senderUid: 'u_alice',
                    senderUin: 30001,
                    peerUid: '20001',
                    peerUin: 20001,
                    peerName: 'NotifyGroup',
                    sendNickName: 'Alice',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [
                        {
                            elementType: NT_ELEMENT_TYPE.Text,
                            textElement: { content: '@SelfBot', atType: NT_AT_TYPE.One, atUin: 10000 },
                        },
                        {
                            elementType: NT_ELEMENT_TYPE.Text,
                            textElement: { content: ' hi', atType: NT_AT_TYPE.Unknown, atUin: 0 },
                        },
                        {
                            elementType: NT_ELEMENT_TYPE.Pic,
                            picElement: {
                                fileUuid: 'pic-notify',
                                originImageUrl: 'https://example.com/notify.png',
                                md5HexStr: 'abcd',
                                picWidth: 100,
                                picHeight: 100,
                                picSubType: 0,
                            },
                        },
                    ],
                },
            })
            check()
        })
        const notifyEv = events.find((e) => e.name === 'notify')
        assert.ok(notifyEv)
        assert.equal(notifyEv.args[0].roomId, -20001)
        assert.equal(notifyEv.args[0].priority, 2)
        assert.equal(notifyEv.args[0].notifyMode, 1)
        assert.equal(notifyEv.args[0].at, true)
        assert.equal(notifyEv.args[0].isSelfMsg, false)
        assert.equal(notifyEv.args[0].image, 'https://example.com/notify.png')
        assert.equal(notifyEv.args[0].data.title, 'NotifyGroup')
        assert.ok(String(notifyEv.args[0].data.body).startsWith('Alice: '))
        const groupRoomAfterMention = await storage.getRoom(-20001)
        assert.equal(groupRoomAfterMention.at, true)
        assert.ok(groupRoomAfterMention.atMessageId)

        // 自己发送消息后应清空 room.at 与 room.atMessageId 并广播 isSelfMsg=true 的 notify
        events.length = 0
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout waiting for self notify')), 5000)
            const check = () => {
                if (events.some((e) => e.name === 'notify' && e.args[0].isSelfMsg === true)) {
                    clearTimeout(timer)
                    resolve()
                    return
                }
                setTimeout(check, 10)
            }
            void emitNt('nt/message-sent', {
                message: {
                    msgId: '502',
                    msgTime: 1700000502,
                    msgSeq: 502,
                    msgRandom: 0,
                    senderUid: 'u_self',
                    senderUin: 10000,
                    peerUid: '20001',
                    peerUin: 20001,
                    peerName: 'NotifyGroup',
                    sendNickName: 'SelfBot',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [
                        {
                            elementType: NT_ELEMENT_TYPE.Text,
                            textElement: { content: '收到', atType: NT_AT_TYPE.Unknown, atUin: 0 },
                        },
                    ],
                },
            })
            check()
        })
        const groupRoomAfterSelf = await storage.getRoom(-20001)
        assert.equal(groupRoomAfterSelf.at, false)
        assert.equal(groupRoomAfterSelf.atMessageId, null)
        assert.equal(groupRoomAfterSelf.unreadCount, 0)
    } finally {
        ws?.close()
        await server?.close().catch(() => {})
        await adapter.stop().catch(() => {})
        resetBridgeConfig()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter fixes recall, ignored rooms, same-second offsets, shutUp, offline, clearUnread, addRoom, and pin sync', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-parity-test-'))
    const privKey = ed.utils.randomPrivateKey()
    const pubKeyHex = Buffer.from(await ed.getPublicKey(privKey)).toString('hex')
    const port = await new Promise<number>((resolve, reject) => {
        const probe = net.createServer()
        probe.listen(0, '127.0.0.1', () => {
            const addr = probe.address()
            if (addr && typeof addr === 'object') {
                probe.close(() => resolve(addr.port))
            } else {
                probe.close(() => reject(new Error('failed to allocate port')))
            }
        })
        probe.on('error', reject)
    })

    configureBridge({
        host: '127.0.0.1',
        port,
        pubKey: pubKeyHex,
        autoSyncNotificationSettings: false,
    })

    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const recalledSeqs: number[] = []
    let groupState: 'muted' | 'normal' | 'gone' = 'muted'

    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
        },
        app: {
            sendMessage: async () => {
                throw new Error('unexpected sendMessage')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (u: number) => `u_${u}`,
        },
        ntFriendApi: {
            getFriendByUin: async () => null,
            isFriend: async () => true,
        },
        ntGroupApi: {
            getGroup: async (gid: number) => {
                if (gid === 99999 || groupState === 'gone') throw new Error('not in group')
                const nowSec = Math.floor(Date.now() / 1000)
                return {
                    groupCode: gid,
                    groupName: 'TestGroup',
                    msgMask: 4,
                    memberRole: 2,
                    personShutupExpireTime: groupState === 'muted' ? nowSec + 600 : 0,
                    groupShutupExpireTime: 0,
                }
            },
            getGroups: async () => [
                {
                    groupCode: 20001,
                    groupName: 'TestGroup',
                    msgMask: 4,
                },
            ],
            getGroupMemberByUin: async (_gid: number, memberUin: number) => ({
                uin: memberUin,
                nick: `Nick${memberUin}`,
                cardName: `Card${memberUin}`,
            }),
        },
        ntMsgApi: {
            recallMsg: async (_peer: any, seq: number) => {
                recalledSeqs.push(seq)
            },
        },
        ntFileApi: {
            getImageUrl: async () => '',
            getPttUrl: async () => '',
            getVideoUrl: async () => '',
        },
        on(event, listener) {
            let set = listeners.get(event)
            if (!set) {
                set = new Set()
                listeners.set(event, set)
            }
            set.add(listener)
            return () => set!.delete(listener)
        },
    }
    const emitNt = async (event: string, payload: any) => {
        for (const fn of listeners.get(event) || []) {
            await fn(payload)
        }
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        dataDir: tmpDir,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
    })

    let server: Awaited<ReturnType<typeof startBridgeServer>> | null = null
    let ws: WebSocket | null = null
    const events: Array<{ name: string; args: any[] }> = []

    const waitForEvent = async (pred: (ev: { name: string; args: any[] }) => boolean, label: string) => {
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), 5000)
            const check = () => {
                if (events.some(pred)) {
                    clearTimeout(timer)
                    resolve()
                    return
                }
                setTimeout(check, 10)
            }
            check()
        })
    }

    try {
        await adapter.start()
        const storage = (adapter as any).storage
        server = await startBridgeServer(adapter as any, { managedLogin: true })

        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout waiting for auth')), 5000)
            ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`)
            ws.on('error', reject)
            ws.on('message', async (raw) => {
                const msg = raw.toString()
                if (msg.startsWith('0')) {
                    ws!.send('40')
                } else if (msg.startsWith('42["requireAuth"')) {
                    const [, salt] = JSON.parse(msg.slice(2))
                    const sig = Buffer.from(await ed.sign(salt, privKey)).toString('hex')
                    ws!.send(`42${JSON.stringify(['auth', sig, 'main', true])}`)
                } else if (msg.startsWith('42[')) {
                    const [name, ...args] = JSON.parse(msg.slice(2))
                    events.push({ name, args })
                    if (name === 'setAllRooms') {
                        clearTimeout(timer)
                        resolve()
                    }
                }
            })
        })

        // 1. addRoom 自动补齐 notifyMode/priority 并回调 resolve
        const added = await new Promise<any>((resolve) =>
            adapter.addRoom(
                {
                    roomId: -20001,
                    roomName: 'TestGroup',
                    index: 0,
                    unreadCount: 0,
                    priority: 2,
                    utime: 1700000000000,
                    users: [] as any,
                    lastMessage: { content: '', timestamp: '' },
                    at: false,
                    atMessageId: null,
                },
                resolve,
            ),
        )
        assert.ok(added)
        assert.equal(added.notifyMode, 4)

        // 2. 同秒两条消息 time 严格递增
        await emitNt('nt/message-sent', {
            message: {
                msgId: '701',
                msgTime: 1700000700,
                msgSeq: 701,
                msgRandom: 0,
                senderUid: 'u_self',
                senderUin: 10000,
                peerUid: '20001',
                peerUin: 20001,
                peerName: 'TestGroup',
                sendNickName: 'SelfBot',
                chatType: NT_CHAT_TYPE.Group,
                elements: [
                    { elementType: NT_ELEMENT_TYPE.Text, textElement: { content: 'first', atType: 0, atUin: 0 } },
                ],
            },
        })
        await emitNt('nt/message-sent', {
            message: {
                msgId: '702',
                msgTime: 1700000700,
                msgSeq: 702,
                msgRandom: 0,
                senderUid: 'u_self',
                senderUin: 10000,
                peerUid: '20001',
                peerUin: 20001,
                peerName: 'TestGroup',
                sendNickName: 'SelfBot',
                chatType: NT_CHAT_TYPE.Group,
                elements: [
                    { elementType: NT_ELEMENT_TYPE.Text, textElement: { content: 'second', atType: 0, atUin: 0 } },
                ],
            },
        })
        const msgId1 = encodeGroupMessageId(20001, 10000, 701, 0)
        const msgId2 = encodeGroupMessageId(20001, 10000, 702, 0)
        const saved1 = await storage.getMessage(-20001, msgId1)
        const saved2 = await storage.getMessage(-20001, msgId2)
        assert.equal(saved2.time - saved1.time, 1)

        // 3. deleteMessage 主动撤回不再报错且生成正确灰条
        events.length = 0
        await adapter.deleteMessage(-20001, msgId1)
        assert.deepEqual(recalledSeqs, [701])
        await waitForEvent((e) => e.name === 'removeMessages', 'removeMessages')
        const rmEv = events.find((e) => e.name === 'removeMessages')!
        assert.equal(rmEv.args[0].replacementMessage.content, '你撤回了一条消息')

        // 4. 忽略的会话不会入库或通知
        await storage.addIgnoredChat({ id: -88888, name: 'Ignored' })
        events.length = 0
        await emitNt('nt/message-created', {
            message: {
                msgId: '801',
                msgTime: 1700000800,
                msgSeq: 801,
                msgRandom: 0,
                senderUid: 'u_bob',
                senderUin: 30002,
                peerUid: '88888',
                peerUin: 88888,
                peerName: 'Ignored',
                sendNickName: 'Bob',
                chatType: NT_CHAT_TYPE.Group,
                elements: [
                    { elementType: NT_ELEMENT_TYPE.Text, textElement: { content: 'mute me', atType: 0, atUin: 0 } },
                ],
            },
        })
        assert.equal(await storage.getRoom(-88888), null)
        assert.equal(
            events.some((e) => e.name === 'notify' && e.args[0]?.roomId === -88888),
            false,
        )

        // 5. nt/group-mute 展示群名片并在禁言自己时发 setShutUp(true)
        events.length = 0
        await emitNt('nt/group-mute', { groupCode: 20001, memberUin: 10000, duration: 120 })
        await waitForEvent((e) => e.name === 'setShutUp' && e.args[0] === true, 'setShutUp true')
        await waitForEvent(
            (e) => e.name === 'addMessage' && String(e.args[0]?.message?.content || '').includes('Card10000'),
            'group mute gray tip with card name',
        )

        // 6. fetchMessages 首页正确下发禁言/退群/私聊 setShutUp
        const emittedToClient: Array<{ ch: string; val: any }> = []
        const mockClient = { emit: (ch: string, val: any) => emittedToClient.push({ ch, val }) } as any
        await adapter.fetchMessages(-20001, {}, mockClient, () => {})
        assert.deepEqual(emittedToClient.at(-1), { ch: 'setShutUp', val: true })
        emittedToClient.length = 0
        groupState = 'gone'
        await adapter.fetchMessages(-20001, {}, mockClient, () => {})
        assert.deepEqual(emittedToClient, [
            { ch: 'setShutUp', val: true },
            { ch: 'message', val: '你已经不是群成员了' },
        ])
        emittedToClient.length = 0
        await adapter.fetchMessages(30001, {}, mockClient, () => {})
        assert.deepEqual(emittedToClient, [{ ch: 'setShutUp', val: false }])

        // 7. clearUnread 同时清 at 并广播 syncRead
        await storage.updateRoom(-20001, { unreadCount: 3, at: true, atMessageId: 'm1' })
        events.length = 0
        const unreadAfter = await new Promise<number>((resolve) => (adapter as any).clearUnread(-20001, resolve))
        assert.equal(unreadAfter, 0)
        await waitForEvent((e) => e.name === 'syncRead' && e.args[0] === -20001, 'syncRead from clearUnread')
        const clearedRoom = await storage.getRoom(-20001)
        assert.equal(clearedRoom.unreadCount, 0)
        assert.equal(clearedRoom.at, false)
        assert.equal(clearedRoom.atMessageId, null)

        // 8. nt/pin-changed 同步 room.index
        events.length = 0
        await emitNt('nt/pin-changed', { chatType: NT_CHAT_TYPE.Group, peerUin: 20001, isPinned: true })
        await waitForEvent((e) => e.name === 'updateRoom' && e.args[0]?.roomId === -20001, 'pin updateRoom')
        assert.equal((await storage.getRoom(-20001)).index, 1)

        // 9. nt/kicked-offline 同步广播 setOffline
        events.length = 0
        await emitNt('nt/kicked-offline', { tipsDesc: '被踢下线' })
        await waitForEvent((e) => e.name === 'setOffline' && e.args[0] === '被踢下线', 'setOffline')
        assert.equal(adapter.loggedIn, false)
    } finally {
        ws?.close()
        await server?.close().catch(() => {})
        await adapter.stop().catch(() => {})
        resetBridgeConfig()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter fetchHistory deduplicates, updates room summary, and fetch7DaysHistory prioritizes rooms with 7-day window', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-history-test-'))
    const nowSec = Math.floor(Date.now() / 1000)
    const oldSec = nowSec - 10 * 24 * 60 * 60
    const syncOrder: number[] = []

    const mkGroupMsg = (groupId: number, seq: number, msgTime: number, text: string) => ({
        msgId: String(seq),
        msgTime,
        msgSeq: seq,
        msgRandom: 0,
        senderUid: 'u_alice',
        senderUin: 30001,
        peerUid: String(groupId),
        peerUin: groupId,
        peerName: `G${groupId}`,
        sendNickName: 'Alice',
        chatType: NT_CHAT_TYPE.Group,
        elements: [{ elementType: NT_ELEMENT_TYPE.Text, textElement: { content: text, atType: 0, atUin: 0 } }],
    })

    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
        },
        app: {
            sendMessage: async () => {
                throw new Error('unexpected sendMessage')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (u: number) => `u_${u}`,
        },
        ntFriendApi: {
            getFriendByUin: async () => null,
            isFriend: async () => true,
        },
        ntGroupApi: {
            getGroup: async () => null,
            getGroups: async () => [],
        },
        ntMsgApi: {
            getLatestMsgSeq: async (peer: any) => {
                const gid = Number(peer.peerUid)
                syncOrder.push(gid)
                return gid === 20001 ? 10 : 5
            },
            getMsgsBySeqAndCount: async (peer: any, startSeq: number) => {
                const gid = Number(peer.peerUid)
                if (gid === 20001) {
                    if (startSeq >= 10) {
                        return {
                            msgList: [
                                mkGroupMsg(20001, 8, nowSec - 60, 'existing'),
                                mkGroupMsg(20001, 9, nowSec - 30, 'middle-new'),
                                mkGroupMsg(20001, 10, nowSec - 10, 'latest-new'),
                            ],
                        }
                    }
                    return { msgList: [] }
                }
                if (gid === 20002) {
                    return {
                        msgList: [
                            mkGroupMsg(20002, 4, oldSec, 'too-old'),
                            mkGroupMsg(20002, 5, nowSec - 120, 'recent-msg'),
                        ],
                    }
                }
                return { msgList: [] }
            },
        },
        ntFileApi: {
            getImageUrl: async () => '',
            getPttUrl: async () => '',
            getVideoUrl: async () => '',
        },
        on: () => () => {},
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        dataDir: tmpDir,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
    })

    try {
        await adapter.start()
        const storage = (adapter as any).storage

        await storage.addRoom({
            roomId: -20001,
            roomName: 'G20001',
            index: 0,
            unreadCount: 0,
            priority: 2,
            utime: (nowSec - 60) * 1000,
            users: [],
            lastMessage: { content: 'existing', timestamp: '10:00' },
            at: false,
            atMessageId: null,
        })
        await storage.addMessage(-20001, {
            _id: encodeGroupMessageId(20001, 30001, 8, 0),
            senderId: 30001,
            username: 'Alice',
            content: 'existing',
            timestamp: '10:00:00',
            date: '2026/12/29',
            time: (nowSec - 60) * 1000,
            files: [],
        })
        await storage.addRoom({
            roomId: -20002,
            roomName: 'G20002',
            index: 0,
            unreadCount: 0,
            priority: 2,
            utime: (nowSec - 500) * 1000,
            users: [],
            lastMessage: { content: 'older', timestamp: '09:00' },
            at: false,
            atMessageId: null,
        })

        // fetchHistory 对已有 seq=8 去重、停翻页，并用 seq=10 更新 room 摘要和 utime
        const histRes = await adapter.fetchHistory('', -20001, 0)
        assert.equal(histRes.ok, true)
        assert.equal(histRes.fetchedCount, 2)
        const room1 = await storage.getRoom(-20001)
        assert.equal(room1.lastMessage.content, 'latest-new')
        assert.equal(room1.utime, (nowSec - 10) * 1000)

        // fetch7DaysHistory 优先同步 priorityRoomId 并过滤 7 天前消息
        syncOrder.length = 0
        const syncRes = await adapter.fetch7DaysHistory({ priorityRoomId: -20002, reason: 'manual' })
        assert.equal(syncRes.ok, true)
        assert.deepEqual(syncOrder, [20002, 20001])
        assert.equal(syncRes.updatedRooms, 1)
        assert.equal(syncRes.syncedMessages, 1)
        assert.equal(await storage.getMessage(-20002, encodeGroupMessageId(20002, 30001, 4, 0)), null)
        assert.ok(await storage.getMessage(-20002, encodeGroupMessageId(20002, 30001, 5, 0)))
        const room2 = await storage.getRoom(-20002)
        assert.equal(room2.lastMessage.content, 'recent-msg')
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter completes async SILK decoding via renewMessage and persists the OGG filename', async () => {
    const http = await import('node:http')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-silk-decode-test-'))
    const rawSilk = Buffer.from('#!SILK_V3fake-audio-data')
    const expectedOggName = `${crypto.createHash('md5').update(rawSilk).digest('hex')}.ogg`

    const audioServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(rawSilk)
    })
    await new Promise<void>((resolve) => audioServer.listen(0, '127.0.0.1', () => resolve()))
    const audioAddr = audioServer.address()
    const audioPort = typeof audioAddr === 'object' && audioAddr ? audioAddr.port : 0

    const privKey = ed.utils.randomPrivateKey()
    const pubKeyHex = Buffer.from(await ed.getPublicKey(privKey)).toString('hex')
    const port = await new Promise<number>((resolve, reject) => {
        const probe = net.createServer()
        probe.listen(0, '127.0.0.1', () => {
            const addr = probe.address()
            if (addr && typeof addr === 'object') {
                probe.close(() => resolve(addr.port))
            } else {
                probe.close(() => reject(new Error('failed to allocate port')))
            }
        })
        probe.on('error', reject)
    })

    configureBridge({
        host: '127.0.0.1',
        port,
        pubKey: pubKeyHex,
        autoSyncNotificationSettings: false,
    })

    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
        },
        app: {
            sendMessage: async () => {
                throw new Error('unexpected sendMessage')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (u: number) => `u_${u}`,
        },
        ntFriendApi: {
            getFriendByUin: async () => null,
            isFriend: async () => true,
        },
        ntGroupApi: {
            getGroup: async () => ({ groupCode: 20001, groupName: 'AudioGroup', msgMask: 1 }),
            getGroups: async () => [],
        },
        ntMsgApi: {},
        ntFileApi: {
            getImageUrl: async () => '',
            getPttUrl: async () => `http://127.0.0.1:${audioPort}/voice.silk`,
            getVideoUrl: async () => '',
        },
        on(event, listener) {
            let set = listeners.get(event)
            if (!set) {
                set = new Set()
                listeners.set(event, set)
            }
            set.add(listener)
            return () => set!.delete(listener)
        },
    }

    let transcodeCalled = 0
    const adapter = createLlbotNtAdapter({
        ctx,
        dataDir: tmpDir,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
        getFFmpeg: () => ({
            version: () => '7.0',
            silkVersion: () => '1.0.9',
            probe: async () => ({ width: 0, height: 0, duration: 1, format: 'silk', size: rawSilk.length }),
            decodeAudio: async () => Buffer.alloc(0),
            encodeAudio: async () => {},
            transcodeAudio: async (_inputPath: string, outputPath: string) => {
                transcodeCalled++
                await fs.promises.writeFile(outputPath, Buffer.from('OggS-fake'))
            },
            thumbnail: async () => Buffer.alloc(0),
        }),
    })

    let server: Awaited<ReturnType<typeof startBridgeServer>> | null = null
    let ws: WebSocket | null = null
    const events: Array<{ name: string; args: any[] }> = []

    try {
        await adapter.start()
        const storage = (adapter as any).storage
        server = await startBridgeServer(adapter as any, { managedLogin: true })

        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout waiting for auth')), 5000)
            ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`)
            ws.on('error', reject)
            ws.on('message', async (raw) => {
                const msg = raw.toString()
                if (msg.startsWith('0')) {
                    ws!.send('40')
                } else if (msg.startsWith('42["requireAuth"')) {
                    const [, salt] = JSON.parse(msg.slice(2))
                    const sig = Buffer.from(await ed.sign(salt, privKey)).toString('hex')
                    ws!.send(`42${JSON.stringify(['auth', sig, 'main', true])}`)
                } else if (msg.startsWith('42[')) {
                    const [name, ...args] = JSON.parse(msg.slice(2))
                    events.push({ name, args })
                    if (name === 'setAllRooms') {
                        clearTimeout(timer)
                        resolve()
                    }
                }
            })
        })

        const pttMsgId = encodeGroupMessageId(20001, 30001, 901, 0)
        for (const fn of listeners.get('nt/message-created') || []) {
            await fn({
                message: {
                    msgId: '901',
                    msgTime: 1700000901,
                    msgSeq: 901,
                    msgRandom: 0,
                    senderUid: 'u_alice',
                    senderUin: 30001,
                    peerUid: '20001',
                    peerUin: 20001,
                    peerName: 'AudioGroup',
                    sendNickName: 'Alice',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [
                        {
                            elementType: NT_ELEMENT_TYPE.Ptt,
                            pttElement: { fileUuid: 'ptt-901', duration: 3 },
                        },
                    ],
                },
            })
        }

        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout waiting for renewMessage')), 5000)
            const check = () => {
                if (events.some((e) => e.name === 'renewMessage' && e.args[0]?.messageId === pttMsgId)) {
                    clearTimeout(timer)
                    resolve()
                    return
                }
                setTimeout(check, 15)
            }
            check()
        })

        assert.equal(transcodeCalled, 1)
        const renewEv = events.find((e) => e.name === 'renewMessage' && e.args[0]?.messageId === pttMsgId)!
        assert.equal(renewEv.args[0].message.file.url, expectedOggName)
        const storedMsg = await storage.getMessage(-20001, pttMsgId)
        assert.equal(storedMsg.file.url, expectedOggName)
    } finally {
        ws?.close()
        audioServer.close()
        await server?.close().catch(() => {})
        await adapter.stop().catch(() => {})
        resetBridgeConfig()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter: getGroupMembers 正确映射 LLBot GroupMember 字段、重试空列表并在成员变更时清缓存', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-nt-members-'))
    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const calls: Array<{ groupCode: number; forceUpdate: boolean }> = []
    let singleLookupCount = 0
    let fetchPhase = 0

    const ownerRaw = {
        uin: 10001,
        uid: 'u_owner',
        nick: '群主昵称',
        cardName: '群主名片',
        specialTitle: '头衔A',
        level: 42,
        joinedAt: 1700000001,
        lastSpokeAt: 1700000101,
        shutupExpireTime: 0,
        role: 4,
    }
    const adminRaw = {
        uin: 10002,
        uid: 'u_admin',
        nick: '管理昵称',
        cardName: '',
        specialTitle: '',
        level: 20,
        joinedAt: 1700000002,
        lastSpokeAt: 1700000102,
        shutupExpireTime: 1700000999,
        role: 3,
    }
    const memberRaw = {
        uin: 10003,
        uid: 'u_member',
        nick: '普通成员',
        cardName: '成员名片',
        specialTitle: '潜水王',
        level: 5,
        joinedAt: 1700000003,
        lastSpokeAt: 1700000103,
        shutupExpireTime: 0,
        role: 2,
    }

    const ctx: LlbotNtContext = {
        app: {
            sendMessage: async () => null,
        },
        qqProtocol: {
            selfInfo: { uin: '10001', uid: 'u_owner', nick: '群主昵称' },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (u: number) => `u_${u}`,
        },
        ntFriendApi: {},
        ntGroupApi: {
            getGroupMembers: async (groupCode: number, forceUpdate: boolean) => {
                calls.push({ groupCode, forceUpdate })
                fetchPhase++
                // 第一次返回空数组，验证 fetcher 会以 forceUpdate=true 自动重试
                if (fetchPhase === 1) return []
                if (fetchPhase === 2) return [ownerRaw, adminRaw, memberRaw]
                return [ownerRaw, { ...adminRaw, cardName: '新管理名片' }, memberRaw]
            },
            getGroupMemberByUin: async () => {
                singleLookupCount++
                return null
            },
            setGroupMemberCard: async () => {},
        },
        ntMsgApi: {},
        ntFileApi: {},
        on(event, listener) {
            let set = listeners.get(event)
            if (!set) {
                set = new Set()
                listeners.set(event, set)
            }
            set.add(listener)
            return () => set!.delete(listener)
        },
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        dataDir: tmpDir,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
    })

    try {
        await adapter.start()

        const members = await new Promise<any[]>((resolve) => {
            adapter.getGroupMembers(88888, resolve)
        })
        assert.equal(members.length, 3)
        assert.deepEqual(calls, [
            { groupCode: 88888, forceUpdate: false },
            { groupCode: 88888, forceUpdate: true },
        ])
        assert.deepEqual(
            members.map((m) => ({
                group_id: m.group_id,
                user_id: m.user_id,
                nickname: m.nickname,
                card: m.card,
                role: m.role,
                level: m.level,
                join_time: m.join_time,
                last_sent_time: m.last_sent_time,
                shutup_time: m.shutup_time,
                title: m.title,
            })),
            [
                {
                    group_id: 88888,
                    user_id: 10001,
                    nickname: '群主昵称',
                    card: '群主名片',
                    role: 'owner',
                    level: 42,
                    join_time: 1700000001,
                    last_sent_time: 1700000101,
                    shutup_time: 0,
                    title: '头衔A',
                },
                {
                    group_id: 88888,
                    user_id: 10002,
                    nickname: '管理昵称',
                    card: '',
                    role: 'admin',
                    level: 20,
                    join_time: 1700000002,
                    last_sent_time: 1700000102,
                    shutup_time: 1700000999,
                    title: '',
                },
                {
                    group_id: 88888,
                    user_id: 10003,
                    nickname: '普通成员',
                    card: '成员名片',
                    role: 'member',
                    level: 5,
                    join_time: 1700000003,
                    last_sent_time: 1700000103,
                    shutup_time: 0,
                    title: '潜水王',
                },
            ],
        )

        // getGroupMembers 已同步写入 memberInfoCache，单成员查询应直接命中缓存
        const cachedMember = await adapter._getGroupMemberInfo(88888, 10003, false)
        assert.equal(cachedMember?.title, '潜水王')
        assert.equal(singleLookupCount, 0)

        // 命中 fetcher 缓存，不会重新请求
        const cachedList = await new Promise<any[]>((resolve) => {
            adapter.getGroupMembers(88888, resolve)
        })
        assert.equal(cachedList.length, 3)
        assert.equal(calls.length, 2)

        // 成员加入事件应清理对应群缓存，下次拉取触发重新请求
        for (const fn of listeners.get('nt/group-member-added') || []) {
            await fn({ groupCode: 88888, memberUin: 10004 })
        }
        const refreshedAfterEvent = await new Promise<any[]>((resolve) => {
            adapter.getGroupMembers(88888, resolve)
        })
        assert.equal(calls.length, 3)
        assert.equal(refreshedAfterEvent.find((m) => m.user_id === 10002)?.card, '新管理名片')

        // 修改群名片也应清理缓存
        const cardRes = await adapter.setGroupCard(88888, 10002, '改名片')
        assert.equal(cardRes.ok, true)
        await new Promise<any[]>((resolve) => {
            adapter.getGroupMembers(88888, resolve)
        })
        assert.equal(calls.length, 4)
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter: 群文件 items 解析与 / 开头 fileId 删改移、收藏/搜索表情、个人资料与好友 gender 映射', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-nt-fields-'))
    const gfsCalls: Array<{ fn: string; args: any[] }> = []
    let modifiedProfile: any = null

    const ctx: LlbotNtContext = {
        app: { sendMessage: async () => null },
        qqProtocol: { selfInfo: { uin: '10001', uid: 'u_self', nick: '自己' } },
        store: { getMsgBySeq: () => undefined },
        ntUserApi: {
            getUidByUin: async (u: number) => `u_${u}`,
            getUserByUin: async (u: number) => ({
                uin: u,
                nick: u === 10001 ? '自己昵称' : '好友昵称',
                gender: 2,
                age: 22,
                country: 'CN',
                city: 'SH',
                birthdayYear: 2004,
                birthdayMonth: 5,
                birthdayDay: 6,
                bio: '我的签名',
                level: 66,
                remark: '用户备注',
            }),
            modifySelfProfile: async (p: any) => {
                modifiedProfile = p
            },
        },
        ntFriendApi: {
            getFriendByUin: async (u: number) =>
                u === 20002 ? { uin: 20002, nick: '好友昵称', remark: '好友备注', gender: 1, categoryId: 3 } : null,
        },
        ntGroupApi: {
            getGroupFileList: async () => ({
                items: [
                    {
                        type: 2,
                        folderInfo: {
                            folderId: '/dir-abc',
                            parentFolderId: '/',
                            folderName: '子目录',
                            createTime: 100,
                            modifyTime: 200,
                            createUin: 12345,
                            totalFileCount: 7,
                        },
                    },
                    {
                        type: 1,
                        fileInfo: {
                            fileId: '/file-xyz',
                            fileName: 'report.pdf',
                            fileSize: 4096,
                            busId: 104,
                            uploadedTime: 300,
                            modifiedTime: 400,
                            expireTime: 900,
                            downloadedTimes: 12,
                            uploaderUin: 54321,
                            parentDirectory: '/dir-abc',
                        },
                    },
                ],
                isEnd: true,
                nextIndex: 0,
            }),
            deleteGroupFile: async (...args: any[]) => gfsCalls.push({ fn: 'deleteGroupFile', args }),
            deleteGroupFolder: async (...args: any[]) => gfsCalls.push({ fn: 'deleteGroupFolder', args }),
            renameGroupFile: async (...args: any[]) => gfsCalls.push({ fn: 'renameGroupFile', args }),
            renameGroupFolder: async (...args: any[]) => gfsCalls.push({ fn: 'renameGroupFolder', args }),
            moveGroupFile: async (...args: any[]) => gfsCalls.push({ fn: 'moveGroupFile', args }),
        },
        ntMsgApi: {
            getCustomFaceList: async () => ({
                retCode: 0,
                errMsg: '',
                emojiInfoList: [
                    { emojiId: 'e1', url: 'https://p.qpic.cn/qq_expression/10001/e1/0' },
                    { emojiId: 'e2', url: '' },
                    { emojiId: 'e3', url: 'https://p.qpic.cn/qq_expression/10001/e3/0' },
                ],
            }),
            getRecommendFace: async () => ({
                info: [{ url: 'https://example.com/a.gif' }, { url: '' }, { url: 'https://example.com/b.gif' }],
            }),
        },
        ntFileApi: {},
        on: () => () => {},
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        dataDir: tmpDir,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
    })

    try {
        await adapter.start()

        const gfs = adapter.acquireGfs(99999)
        const list = await gfs.ls('/')
        assert.equal(list.length, 2)
        assert.deepEqual(list[0], {
            fid: '/dir-abc',
            name: '子目录',
            size: 0,
            is_dir: true,
            create_time: 100,
            modify_time: 200,
            user_id: 12345,
            file_count: 7,
            pid: '/',
        })
        assert.deepEqual(list[1], {
            fid: '/file-xyz',
            name: 'report.pdf',
            size: 4096,
            is_dir: false,
            create_time: 300,
            modify_time: 400,
            duration: 900,
            download_times: 12,
            user_id: 54321,
            busid: 104,
            pid: '/dir-abc',
        })

        await gfs.rename('/file-xyz', 'new.pdf')
        await gfs.mv('/file-xyz', '/other')
        await gfs.rm('/file-xyz')
        await gfs.rename('/dir-abc', '新目录')
        await gfs.rm('/dir-abc')

        assert.deepEqual(gfsCalls, [
            { fn: 'renameGroupFile', args: [99999, '/file-xyz', '/dir-abc', 'new.pdf'] },
            { fn: 'moveGroupFile', args: [99999, '/file-xyz', '/dir-abc', '/other'] },
            { fn: 'deleteGroupFile', args: [99999, '/file-xyz', 104] },
            { fn: 'renameGroupFolder', args: [99999, '/dir-abc', '新目录'] },
            { fn: 'deleteGroupFolder', args: [99999, '/dir-abc'] },
        ])

        const stamps = await new Promise<any[]>((resolve) => adapter.getRoamingStamp(false, resolve))
        assert.deepEqual(stamps, [
            { id: 0, url: 'https://p.qpic.cn/qq_expression/10001/e1/0' },
            { id: 2, url: 'https://p.qpic.cn/qq_expression/10001/e3/0' },
        ])

        const searchRes = await adapter.searchEmoticons('猫', '')
        assert.deepEqual(
            searchRes.items.map((i: any) => i.url),
            ['https://example.com/a.gif', 'https://example.com/b.gif'],
        )

        const selfProfile = await adapter.getSelfProfile()
        assert.equal(selfProfile.ok, true)
        assert.equal(selfProfile.profile?.signature, '我的签名')

        const sigRes = await adapter.setSelfSignature('新签名')
        assert.equal(sigRes.ok, true)
        assert.deepEqual(modifiedProfile, { bio: '新签名' })

        const friendProfile = await new Promise<any>((resolve) => adapter.getUserProfile(20002, resolve))
        assert.equal(friendProfile.sex, 'female')
        assert.equal(friendProfile.signature, '我的签名')
        assert.equal(friendProfile.qq_level, 66)
        assert.equal(friendProfile.remark, '好友备注')
        assert.equal(friendProfile.isFriend, true)

        const friend = await new Promise<any>((resolve) => adapter.getFriend(20002, resolve))
        assert.equal(friend.sex, 'male')

        const stranger = await new Promise<any>((resolve) => adapter.getFriend(30003, resolve))
        assert.equal(stranger.sex, 'female')
        assert.equal(stranger.remark, '用户备注')
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter: 群荣誉 Map pSkey 拆包、群精华 msgRandom 回查与字段映射、验证消息解析', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-nt-honor-'))
    const essenceCalls: Array<{ fn: string; args: any[] }> = []

    const ctx: LlbotNtContext = {
        app: { sendMessage: async () => null },
        qqProtocol: { selfInfo: { uin: '10001', uid: 'u_self', nick: '自己' } },
        store: { getMsgBySeq: () => undefined },
        ntUserApi: {
            getUidByUin: async (u: number) => `u_${u}`,
            getUinByUid: async (uid: string) => ({ u_f1: 50001, u_d1: 50002, u_g1: 60001 })[uid] || 0,
            getUserByUin: async (u: number) => ({ uin: u, nick: `用户${u}` }),
            getPSkey: async () => new Map([['qun.qq.com', 'mock-pskey']]),
        },
        ntFriendApi: {
            getFriendRequests: async () => [
                { friendUid: 'u_self_out', state: 1, isInitiator: true, comment: '我发起的' },
                { friendUid: 'u_done', state: 2, isInitiator: false, comment: '已同意' },
                { friendUid: 'u_f1', state: 1, isInitiator: false, comment: '你好加好友', source: 'QQ群' },
            ],
            getDoubtFriendRequests: async () => [{ requestUid: 'u_d1', comment: '可疑申请', source: '搜索' }],
        },
        ntGroupApi: {
            addGroupEssence: async (...args: any[]) => essenceCalls.push({ fn: 'addGroupEssence', args }),
            removeGroupEssence: async (...args: any[]) => essenceCalls.push({ fn: 'removeGroupEssence', args }),
            getGroupNotifications: async (doubt: boolean) => ({
                notifications: doubt
                    ? []
                    : [
                          {
                              group: { groupCode: 77777, groupName: '测试群' },
                              sequence: 1001,
                              type: 1,
                              requestState: 1,
                              user1: { uid: 'u_g1', nickName: '申请人' },
                              comment: '求过',
                          },
                          {
                              group: { groupCode: 77777, groupName: '测试群' },
                              sequence: 1002,
                              type: 1,
                              requestState: 2,
                              user1: { uid: 'u_g2', nickName: '已处理' },
                              comment: '忽略',
                          },
                      ],
            }),
        },
        ntMsgApi: {
            getSingleMsg: async (_peer: any, seq: number) => ({
                msgList: [{ msgSeq: seq, msgRandom: 987654 }],
            }),
        },
        ntWebApi: {
            getGroupEssenceList: async () => ({
                retcode: 0,
                data: {
                    is_end: false,
                    msg_list: [
                        {
                            sender_uin: '20001',
                            sender_nick: '发言者',
                            sender_time: 1700000000,
                            add_digest_uin: '10001',
                            add_digest_nick: '管理员',
                            add_digest_time: 1700000100,
                            msg_seq: 42,
                            msg_random: 555,
                            msg_content: [{ msg_type: 1, text: '精华内容' }],
                        },
                    ],
                },
            }),
            getGroupHonorTalkative: async (_gin: number, pSkey: string) => {
                assert.equal(pSkey, 'mock-pskey')
                return {
                    retcode: 0,
                    data: {
                        current_talkative: { uin: 111, nick: '龙王', avatar: 'a1', day_count: 5 },
                        talkative_list: [
                            { uin: 111, nick: '龙王', avatar: 'a1', day_count_history: 10, day_count_max: 5 },
                        ],
                    },
                }
            },
            getGroupHonorContinuous: async (_gin: number, type: number, pSkey: string) => {
                assert.equal(pSkey, 'mock-pskey')
                return {
                    retcode: 0,
                    data: {
                        continuous_list: [
                            { uin: type === 2 ? 222 : 333, nick: `连续${type}`, avatar: `a${type}`, day_count: 7 },
                        ],
                    },
                }
            },
            getGroupHonorEmotion: async (_gin: number, pSkey: string) => {
                assert.equal(pSkey, 'mock-pskey')
                return {
                    retcode: 0,
                    data: {
                        emotion_list: [{ uin: 444, nick: '表情王', avatar: 'a4', day_count: 3 }],
                    },
                }
            },
        },
        ntFileApi: {},
        on: () => () => {},
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        dataDir: tmpDir,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
    })

    try {
        await adapter.start()

        const milkyMsgId = encodeGroupMessageId(77777, 20001, 42, 0)
        const setRes = await adapter.setGroupEssence(77777, milkyMsgId, true)
        assert.equal(setRes.ok, true)
        assert.deepEqual(essenceCalls, [{ fn: 'addGroupEssence', args: [77777, 42, 987654] }])

        const essRes = await adapter.getGroupEssenceMessages(77777, 0, 20)
        assert.equal(essRes.ok, true)
        assert.equal(essRes.isEnd, false)
        assert.equal(essRes.messages?.length, 1)
        assert.equal(essRes.messages?.[0].operator_id, 10001)
        assert.equal(essRes.messages?.[0].operator_nick, '管理员')
        assert.equal(essRes.messages?.[0].operator_time, 1700000100)
        assert.deepEqual(essRes.messages?.[0].content, [{ msg_type: 1, text: '精华内容' }])

        const honorRes = await adapter.getGroupHonorInfo(77777, 'all')
        assert.equal(honorRes.ok, true)
        assert.deepEqual(honorRes.data.current_talkative, {
            user_id: 111,
            nickname: '龙王',
            avatar: 'a1',
            day_count: 5,
        })
        assert.equal(honorRes.data.talkative_list[0].description, '10天，最长蝉联5天')
        assert.equal(honorRes.data.performer_list[0].description, '连续发消息7天')
        assert.equal(honorRes.data.legend_list[0].description, '连续发消息7天')
        assert.deepEqual(honorRes.data.strong_newbie_list, [])
        assert.equal(honorRes.data.emotion_list[0].description, '已连续发送表情包3天')

        const sysMsgs = await new Promise<Record<string, any>>((resolve) => adapter.getSystemMsg(resolve))
        assert.deepEqual(Object.keys(sysMsgs).sort(), [
            'llbot_friend:u_d1:1',
            'llbot_friend:u_f1:0',
            'llbot_group:77777:1001:1:0',
        ])
        assert.equal(sysMsgs['llbot_friend:u_f1:0'].user_id, 50001)
        assert.equal(sysMsgs['llbot_friend:u_f1:0'].nickname, '用户50001')
        assert.equal(sysMsgs['llbot_friend:u_f1:0'].comment, '你好加好友')
        assert.equal(sysMsgs['llbot_friend:u_d1:1'].user_id, 50002)
        assert.equal(sysMsgs['llbot_group:77777:1001:1:0'].user_id, 60001)
        assert.equal(sysMsgs['llbot_group:77777:1001:1:0'].comment, '求过')
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter: 存储实例化(mdb/mongodb/redis)、闪传 getUidByUin 数字类型、老消息表情回应与 QLottie', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-nt-misc-'))
    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const uidQueries: any[] = []
    const getSingleMsgCalls: number[] = []

    const redisUrl = buildRedisConnStr({
        rdsHost: '127.0.0.1',
        rdsPort: 6380,
        rdsPassword: 'p@ss',
        rdsDb: 2,
    })
    assert.equal(redisUrl, 'redis://:p%40ss@127.0.0.1:6380/2')
    assert.equal(buildRedisConnStr({ rdsHost: 'rediss://cache.example.com/1' }), 'rediss://cache.example.com/1')

    const mdbStorage = createStorageInstance(
        10001,
        { ...emptyLoginForm, storageType: 'mdb', mdbConnStr: 'mongodb://127.0.0.1:27017/test' },
        tmpDir,
    ) as any
    assert.equal(mdbStorage.connStr, 'mongodb://127.0.0.1:27017/test')
    assert.equal(mdbStorage.id, '10001')

    const mongoStorage = createStorageInstance(
        10001,
        { ...emptyLoginForm, storageType: 'mongodb' as any, mdbConnStr: 'mongodb://127.0.0.1:27017/test2' },
        tmpDir,
    ) as any
    assert.equal(mongoStorage.connStr, 'mongodb://127.0.0.1:27017/test2')

    const redisStorage = createStorageInstance(
        10001,
        { ...emptyLoginForm, storageType: 'redis', rdsHost: '127.0.0.1', rdsPort: 6380, rdsDb: 3 } as any,
        tmpDir,
    ) as any
    assert.equal(redisStorage.connStr, 'redis://127.0.0.1:6380/3')
    assert.equal(redisStorage.qid, 'eqq:10001')

    // QLottie 超级表情发送与接收
    const diceElems = parseTextContentToNtElements('[QLottie: 33,358,5]', true)
    assert.equal(diceElems[0]?.faceElement?.faceIndex, 358)
    assert.equal(diceElems[0]?.faceElement?.faceType, 3)
    assert.equal(diceElems[0]?.faceElement?.stickerId, '33')
    assert.equal(diceElems[0]?.faceElement?.packId, '1')
    assert.equal(diceElems[0]?.faceElement?.stickerType, 2)
    assert.equal(diceElems[0]?.faceElement?.resultId, '5')

    const lottieElems = parseTextContentToNtElements('[QLottie: 1,311]', true)
    assert.equal(lottieElems[0]?.faceElement?.stickerId, '1')
    assert.equal(lottieElems[0]?.faceElement?.packId, '1')
    assert.equal(lottieElems[0]?.faceElement?.stickerType, 1)

    const parsedSegments = await ntElementsToOicqSegments(
        {
            msgId: '1',
            msgTime: 1,
            msgSeq: 1,
            msgRandom: 1,
            senderUid: 'u_1',
            senderUin: 1,
            peerUid: '1',
            peerUin: 1,
            sendNickName: 'n',
            chatType: NT_CHAT_TYPE.Group,
            elements: [
                {
                    elementType: NT_ELEMENT_TYPE.Face,
                    faceElement: { faceIndex: 311, faceType: 3, stickerId: '1', resultId: '2' },
                },
            ],
        },
        {
            getImageUrl: async () => '',
            getPttUrl: async () => '',
            getVideoUrl: async () => '',
        },
    )
    assert.equal((parsedSegments[0] as any)?.data?.qlottie, '1')
    assert.equal((parsedSegments[0] as any)?.data?.extra, JSON.stringify({ resultId: '2' }))

    const ctx: LlbotNtContext = {
        app: { sendMessage: async () => null as any },
        qqProtocol: {
            selfInfo: { uin: '10001', uid: 'u_self', nick: '自己' },
            sendPB: async (cmd: string, pb?: Buffer | Uint8Array) => {
                const reqBase = decodeOidbBase(Buffer.from(pb || []))
                const peerBuf = decodeRawPbFields(reqBase.body).find((f) => f.fieldNo === 1 && f.bytes)?.bytes
                return {
                    cmd,
                    pb: encodeOidbBase(
                        0x93d7,
                        1,
                        encodeMessageField(1, [
                            encodeVarintField(1, 0),
                            encodeBytesField(3, peerBuf || Buffer.alloc(0)),
                        ]),
                    ),
                }
            },
        },
        store: { getMsgBySeq: () => undefined },
        ntUserApi: {
            getUidByUin: async (u: any) => {
                uidQueries.push(u)
                return `u_${u}`
            },
        },
        ntFriendApi: {},
        ntGroupApi: { getGroup: async () => ({ groupCode: 20001, groupName: 'G', msgMask: 1 }) },
        ntMsgApi: {
            getSingleMsg: async (_peer: any, seq: number) => {
                getSingleMsgCalls.push(seq)
                return { msgList: [{ msgSeq: seq, senderUin: 30001, msgRandom: 123 }] }
            },
        },
        ntFileApi: {},
        on(event, listener) {
            let set = listeners.get(event)
            if (!set) {
                set = new Set()
                listeners.set(event, set)
            }
            set.add(listener)
            return () => set!.delete(listener)
        },
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        dataDir: tmpDir,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
    })

    try {
        await adapter.start()
        const storage = (adapter as any).storage
        const oldMsgId = encodeGroupMessageId(20001, 30001, 777, 0)
        await storage.addRoom({
            roomId: -20001,
            roomName: 'G',
            utime: 1700000000000,
            lastMessage: { content: 'hi', timestamp: '00:00' },
        })
        await storage.addMessage(-20001, {
            _id: oldMsgId,
            senderId: 30001,
            username: 'Alice',
            content: 'old',
            timestamp: '00:00:00',
            date: '2026/01/01',
            time: 1700000000000,
            files: [],
        })

        // store 缓存未命中时应回查 getSingleMsg 拿 senderUin 再更新表情回应
        for (const fn of listeners.get('nt/group-message-reaction') || []) {
            await fn({
                groupCode: 20001,
                msgSeq: 777,
                operatorUin: 10001,
                faceId: '66',
                type: 1,
                count: 1,
                isAdd: true,
            })
        }
        assert.deepEqual(getSingleMsgCalls, [777])
        const updated = await storage.getMessage(-20001, oldMsgId)
        assert.equal(updated.emoji_reactions?.[0]?.id, '66')
        assert.equal(updated.emoji_reactions?.[0]?.is_clicked, true)
        assert.deepEqual(updated.emoji_reactions?.[0]?.user_ids, [10001])

        // 闪传私聊发送卡片传给 getUidByUin 的必须是 number
        const sendRes = await adapter.flashTransferRequest({
            action: 'send',
            fileset_id: '11111111-1111-1111-1111-111111111111',
            group: false,
            target: '20002',
        })
        assert.equal(sendRes.ok, true)
        assert.deepEqual(uidQueries, [20002])
        assert.equal(typeof uidQueries[0], 'number')

        // fetchMessageCalendar 应按 epochDay 升序返回数组
        const calRes = await new Promise<any>((resolve) => adapter.fetchMessageCalendar(-20001, 480, resolve))
        assert.equal(Array.isArray(calRes.days), true)
    } finally {
        await adapter.stop().catch(() => {})
        await mdbStorage.close?.().catch(() => {})
        await mongoStorage.close?.().catch(() => {})
        await redisStorage.close?.().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter: 收到群聊/私聊语音自动异步调用 translatePtt2Text 并附加到 content', async () => {
    const http = await import('node:http')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-ptt-asr-test-'))
    const rawSilk = Buffer.from('#!SILK_V3fake-asr-audio')
    const audioServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(rawSilk)
    })
    await new Promise<void>((resolve) => audioServer.listen(0, '127.0.0.1', () => resolve()))
    const audioAddr = audioServer.address()
    const audioPort = typeof audioAddr === 'object' && audioAddr ? audioAddr.port : 0

    const privKey = ed.utils.randomPrivateKey()
    const pubKeyHex = Buffer.from(await ed.getPublicKey(privKey)).toString('hex')
    const port = await new Promise<number>((resolve, reject) => {
        const probe = net.createServer()
        probe.listen(0, '127.0.0.1', () => {
            const addr = probe.address()
            if (addr && typeof addr === 'object') {
                probe.close(() => resolve(addr.port))
            } else {
                probe.close(() => reject(new Error('failed to allocate port')))
            }
        })
        probe.on('error', reject)
    })

    configureBridge({
        host: '127.0.0.1',
        port,
        pubKey: pubKeyHex,
        autoSyncNotificationSettings: false,
    })

    const createDeferred = <T>() => {
        let resolve!: (val: T) => void
        let reject!: (err: unknown) => void
        const promise = new Promise<T>((res, rej) => {
            resolve = res
            reject = rej
        })
        return { promise, resolve, reject }
    }

    const asrCalls: Array<{
        msgId: string
        peer: any
        senderUin: number
        pttEl: any
        deferred: ReturnType<typeof createDeferred<string>>
    }> = []
    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
        },
        app: {
            sendMessage: async () => {
                throw new Error('unexpected sendMessage')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (u: number) => `u_${u}`,
        },
        ntFriendApi: {
            getFriendByUin: async (u: number) => ({ uin: u, uid: `u_${u}`, nick: `Friend${u}`, remark: '' }),
            isFriend: async () => true,
        },
        ntGroupApi: {
            getGroup: async () => ({ groupCode: 20001, groupName: 'AsrGroup', msgMask: 1 }),
            getGroups: async () => [],
        },
        ntMsgApi: {
            translatePtt2Text: (msgId: string, peer: any, senderUin: number, pttEl: any) => {
                const deferred = createDeferred<string>()
                asrCalls.push({ msgId, peer, senderUin, pttEl, deferred })
                return deferred.promise
            },
        },
        ntFileApi: {
            getImageUrl: async () => '',
            getPttUrl: async () => `http://127.0.0.1:${audioPort}/voice.silk`,
            getVideoUrl: async () => '',
        },
        on(event, listener) {
            let set = listeners.get(event)
            if (!set) {
                set = new Set()
                listeners.set(event, set)
            }
            set.add(listener)
            return () => set!.delete(listener)
        },
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        dataDir: tmpDir,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
        getFFmpeg: () => ({
            version: () => '7.0',
            silkVersion: () => '1.0.9',
            probe: async () => ({ width: 0, height: 0, duration: 2, format: 'silk', size: rawSilk.length }),
            decodeAudio: async () => Buffer.alloc(0),
            encodeAudio: async () => {},
            transcodeAudio: async (_inputPath: string, outputPath: string) => {
                await fs.promises.writeFile(outputPath, Buffer.from('OggS-asr'))
            },
            thumbnail: async () => Buffer.alloc(0),
        }),
    })

    let server: Awaited<ReturnType<typeof startBridgeServer>> | null = null
    let ws: WebSocket | null = null
    const events: Array<{ name: string; args: any[] }> = []
    const waitForEvent = (pred: (ev: { name: string; args: any[] }) => boolean, label: string) =>
        new Promise<{ name: string; args: any[] }>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), 5000)
            const check = () => {
                const hit = events.find(pred)
                if (hit) {
                    clearTimeout(timer)
                    resolve(hit)
                    return
                }
                setTimeout(check, 10)
            }
            check()
        })

    try {
        await adapter.start()
        const storage = (adapter as any).storage
        server = await startBridgeServer(adapter as any, { managedLogin: true })

        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout waiting for auth')), 5000)
            ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`)
            ws.on('error', reject)
            ws.on('message', async (raw) => {
                const msg = raw.toString()
                if (msg.startsWith('0')) {
                    ws!.send('40')
                } else if (msg.startsWith('42["requireAuth"')) {
                    const [, salt] = JSON.parse(msg.slice(2))
                    const sig = Buffer.from(await ed.sign(salt, privKey)).toString('hex')
                    ws!.send(`42${JSON.stringify(['auth', sig, 'main', true])}`)
                } else if (msg.startsWith('42[')) {
                    const [name, ...args] = JSON.parse(msg.slice(2))
                    events.push({ name, args })
                    if (name === 'setAllRooms') {
                        clearTimeout(timer)
                        resolve()
                    }
                }
            })
        })

        // 1. 群聊语音：nt/message-created 应立即返回并先落库发出 addMessage
        const groupPttEl = {
            elementType: NT_ELEMENT_TYPE.Ptt,
            pttElement: { fileUuid: 'g-ptt-uuid', md5HexStr: 'aabbccdd', duration: 3 },
        }
        const groupMsgId = encodeGroupMessageId(20001, 30001, 1001, 0)
        for (const fn of listeners.get('nt/message-created') || []) {
            await fn({
                message: {
                    msgId: '7770001',
                    msgTime: 1700001001,
                    msgSeq: 1001,
                    msgRandom: 0,
                    senderUid: 'u_alice',
                    senderUin: 30001,
                    peerUid: '20001',
                    peerUin: 20001,
                    peerName: 'AsrGroup',
                    sendNickName: 'Alice',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [groupPttEl],
                },
            })
        }
        assert.equal(asrCalls.length, 1)
        assert.equal(asrCalls[0].msgId, '7770001')
        assert.deepEqual(asrCalls[0].peer, { chatType: NT_CHAT_TYPE.Group, peerUid: '20001' })
        assert.equal(asrCalls[0].senderUin, 30001)
        assert.equal(asrCalls[0].pttEl, groupPttEl)
        const storedBefore = await storage.getMessage(-20001, groupMsgId)
        assert.equal(storedBefore.content, '')
        await waitForEvent((e) => e.name === 'addMessage' && e.args[0]?.message?._id === groupMsgId, 'group addMessage')

        asrCalls[0].deferred.resolve('晚上一起吃饭')
        const groupRenew = await waitForEvent(
            (e) =>
                e.name === 'renewMessage' &&
                e.args[0]?.messageId === groupMsgId &&
                e.args[0]?.message?.content === '晚上一起吃饭',
            'group asr renewMessage',
        )
        assert.equal(groupRenew.args[0].message.content, '晚上一起吃饭')
        const storedAfter = await storage.getMessage(-20001, groupMsgId)
        assert.equal(storedAfter.content, '晚上一起吃饭')

        // 2. 私聊语音：验证 peerUid 传对方 uid
        const dmPttEl = {
            elementType: NT_ELEMENT_TYPE.Ptt,
            pttElement: { fileUuid: 'dm-ptt-uuid', md5HexStr: '11223344', duration: 2 },
        }
        const dmMsgId = encodePrivateMessageId(30002, 1002, 0, false)
        for (const fn of listeners.get('nt/message-created') || []) {
            await fn({
                message: {
                    msgId: '7770002',
                    msgTime: 1700001002,
                    msgSeq: 1002,
                    msgRandom: 0,
                    senderUid: 'u_30002',
                    senderUin: 30002,
                    peerUid: 'u_30002',
                    peerUin: 30002,
                    sendNickName: 'Bob',
                    chatType: NT_CHAT_TYPE.C2C,
                    elements: [dmPttEl],
                },
            })
        }
        assert.equal(asrCalls.length, 2)
        assert.equal(asrCalls[1].msgId, '7770002')
        assert.deepEqual(asrCalls[1].peer, { chatType: NT_CHAT_TYPE.C2C, peerUid: 'u_30002' })
        assert.equal(asrCalls[1].senderUin, 30002)
        assert.equal(asrCalls[1].pttEl, dmPttEl)
        asrCalls[1].deferred.resolve('私聊转写结果')
        await waitForEvent(
            (e) =>
                e.name === 'renewMessage' &&
                e.args[0]?.messageId === dmMsgId &&
                e.args[0]?.message?.content === '私聊转写结果',
            'dm asr renewMessage',
        )
        assert.equal((await storage.getMessage(30002, dmMsgId)).content, '私聊转写结果')

        // 3. 自己发出的语音（nt/message-sent）不应触发转写
        for (const fn of listeners.get('nt/message-sent') || []) {
            await fn({
                message: {
                    msgId: '7770003',
                    msgTime: 1700001003,
                    msgSeq: 1003,
                    msgRandom: 0,
                    senderUid: 'u_self',
                    senderUin: 10000,
                    peerUid: '20001',
                    peerUin: 20001,
                    peerName: 'AsrGroup',
                    sendNickName: 'SelfBot',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [groupPttEl],
                },
            })
        }
        assert.equal(asrCalls.length, 2)

        // 4. translatePtt2Text 抛错或返回空白时静默处理，不污染 content
        const errMsgId = encodeGroupMessageId(20001, 30001, 1004, 0)
        const blankMsgId = encodeGroupMessageId(20001, 30001, 1005, 0)
        for (const fn of listeners.get('nt/message-created') || []) {
            await fn({
                message: {
                    msgId: '7770004',
                    msgTime: 1700001004,
                    msgSeq: 1004,
                    msgRandom: 0,
                    senderUid: 'u_alice',
                    senderUin: 30001,
                    peerUid: '20001',
                    peerUin: 20001,
                    peerName: 'AsrGroup',
                    sendNickName: 'Alice',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [groupPttEl],
                },
            })
            await fn({
                message: {
                    msgId: '7770005',
                    msgTime: 1700001005,
                    msgSeq: 1005,
                    msgRandom: 0,
                    senderUid: 'u_alice',
                    senderUin: 30001,
                    peerUid: '20001',
                    peerUin: 20001,
                    peerName: 'AsrGroup',
                    sendNickName: 'Alice',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [groupPttEl],
                },
            })
        }
        assert.equal(asrCalls.length, 4)
        asrCalls[2].deferred.reject(new Error('timeout'))
        asrCalls[3].deferred.resolve('   \n  ')

        // 5. 转写完成前消息已被撤回，不应改写也不应推送 renewMessage
        const recalledMsgId = encodeGroupMessageId(20001, 30001, 1006, 0)
        for (const fn of listeners.get('nt/message-created') || []) {
            await fn({
                message: {
                    msgId: '7770006',
                    msgTime: 1700001006,
                    msgSeq: 1006,
                    msgRandom: 0,
                    senderUid: 'u_alice',
                    senderUin: 30001,
                    peerUid: '20001',
                    peerUin: 20001,
                    peerName: 'AsrGroup',
                    sendNickName: 'Alice',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [groupPttEl],
                },
            })
        }
        assert.equal(asrCalls.length, 5)
        await storage.updateMessage(-20001, recalledMsgId, { deleted: true })
        asrCalls[4].deferred.resolve('已撤回不应写入')
        await new Promise((r) => setTimeout(r, 80))

        assert.equal((await storage.getMessage(-20001, errMsgId)).content, '')
        assert.equal((await storage.getMessage(-20001, blankMsgId)).content, '')
        assert.equal((await storage.getMessage(-20001, recalledMsgId)).content, '')
        assert.equal(
            events.some(
                (e) => e.name === 'renewMessage' && e.args[0]?.messageId === errMsgId && e.args[0]?.message?.content,
            ),
            false,
        )
        assert.equal(
            events.some(
                (e) => e.name === 'renewMessage' && e.args[0]?.messageId === blankMsgId && e.args[0]?.message?.content,
            ),
            false,
        )
        assert.equal(
            events.some(
                (e) =>
                    e.name === 'renewMessage' &&
                    e.args[0]?.messageId === recalledMsgId &&
                    e.args[0]?.message?.content === '已撤回不应写入',
            ),
            false,
        )
    } finally {
        ws?.close()
        audioServer.closeAllConnections?.()
        audioServer.close()
        await server?.close().catch(() => {})
        await adapter.stop().catch(() => {})
        resetBridgeConfig()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter: 语音识别与异步 SILK 解码（成功/失败）并发无竞态', async () => {
    const http = await import('node:http')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-ptt-race-test-'))
    const rawSilkA = Buffer.from('#!SILK_V3fake-race-audio-a')
    const rawSilkB = Buffer.from('#!SILK_V3fake-race-audio-b')
    const rawSilkC = Buffer.from('#!SILK_V3fake-race-audio-c')
    const expectedOggNameA = `${crypto.createHash('md5').update(rawSilkA).digest('hex')}.ogg`
    const audioServer = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(req.url?.includes('voice-c') ? rawSilkC : req.url?.includes('voice-b') ? rawSilkB : rawSilkA)
    })
    await new Promise<void>((resolve) => audioServer.listen(0, '127.0.0.1', () => resolve()))
    const audioAddr = audioServer.address()
    const audioPort = typeof audioAddr === 'object' && audioAddr ? audioAddr.port : 0

    const privKey = ed.utils.randomPrivateKey()
    const pubKeyHex = Buffer.from(await ed.getPublicKey(privKey)).toString('hex')
    const port = await new Promise<number>((resolve, reject) => {
        const probe = net.createServer()
        probe.listen(0, '127.0.0.1', () => {
            const addr = probe.address()
            if (addr && typeof addr === 'object') {
                probe.close(() => resolve(addr.port))
            } else {
                probe.close(() => reject(new Error('failed to allocate port')))
            }
        })
        probe.on('error', reject)
    })

    configureBridge({
        host: '127.0.0.1',
        port,
        pubKey: pubKeyHex,
        autoSyncNotificationSettings: false,
    })

    const createDeferred = <T>() => {
        let resolve!: (val: T) => void
        let reject!: (err: unknown) => void
        const promise = new Promise<T>((res, rej) => {
            resolve = res
            reject = rej
        })
        return { promise, resolve, reject }
    }

    const transcodeGates: Array<ReturnType<typeof createDeferred<void>>> = []
    const asrGates: Array<ReturnType<typeof createDeferred<string>>> = []
    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
        },
        app: {
            sendMessage: async () => {
                throw new Error('unexpected sendMessage')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (u: number) => `u_${u}`,
        },
        ntFriendApi: {
            getFriendByUin: async () => null,
            isFriend: async () => true,
        },
        ntGroupApi: {
            getGroup: async () => ({ groupCode: 20001, groupName: 'RaceGroup', msgMask: 1 }),
            getGroups: async () => [],
        },
        ntMsgApi: {
            translatePtt2Text: () => {
                const d = createDeferred<string>()
                asrGates.push(d)
                return d.promise
            },
        },
        ntFileApi: {
            getImageUrl: async () => '',
            getPttUrl: async (fileUuid: string) =>
                `http://127.0.0.1:${audioPort}/${fileUuid === 'race-ptt-c' ? 'voice-c.silk' : fileUuid === 'race-ptt-b' ? 'voice-b.silk' : 'voice-a.silk'}`,
            getVideoUrl: async () => '',
        },
        on(event, listener) {
            let set = listeners.get(event)
            if (!set) {
                set = new Set()
                listeners.set(event, set)
            }
            set.add(listener)
            return () => set!.delete(listener)
        },
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        dataDir: tmpDir,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
        getFFmpeg: () => ({
            version: () => '7.0',
            silkVersion: () => '1.0.9',
            probe: async () => ({ width: 0, height: 0, duration: 2, format: 'silk', size: rawSilkA.length }),
            decodeAudio: async () => Buffer.alloc(0),
            encodeAudio: async () => {},
            transcodeAudio: async (_inputPath: string, outputPath: string) => {
                const gate = createDeferred<void>()
                transcodeGates.push(gate)
                await gate.promise
                await fs.promises.writeFile(outputPath, Buffer.from('OggS-race'))
            },
            thumbnail: async () => Buffer.alloc(0),
        }),
    })

    let server: Awaited<ReturnType<typeof startBridgeServer>> | null = null
    let ws: WebSocket | null = null
    const events: Array<{ name: string; args: any[] }> = []
    const waitFor = (pred: () => boolean, label: string, timeoutMs = 5000) =>
        new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), timeoutMs)
            const check = () => {
                if (pred()) {
                    clearTimeout(timer)
                    resolve()
                    return
                }
                setTimeout(check, 10)
            }
            check()
        })

    try {
        await adapter.start()
        const storage = (adapter as any).storage
        server = await startBridgeServer(adapter as any, { managedLogin: true })

        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout waiting for auth')), 5000)
            ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`)
            ws.on('error', reject)
            ws.on('message', async (raw) => {
                const msg = raw.toString()
                if (msg.startsWith('0')) {
                    ws!.send('40')
                } else if (msg.startsWith('42["requireAuth"')) {
                    const [, salt] = JSON.parse(msg.slice(2))
                    const sig = Buffer.from(await ed.sign(salt, privKey)).toString('hex')
                    ws!.send(`42${JSON.stringify(['auth', sig, 'main', true])}`)
                } else if (msg.startsWith('42[')) {
                    const [name, ...args] = JSON.parse(msg.slice(2))
                    events.push({ name, args })
                    if (name === 'setAllRooms') {
                        clearTimeout(timer)
                        resolve()
                    }
                }
            })
        })

        // 场景 A：语音识别先完成，SILK 解码后完成 -> 两者结果都要保留且解码 renew 不覆盖 content
        const pttElA = {
            elementType: NT_ELEMENT_TYPE.Ptt,
            pttElement: { fileUuid: 'race-ptt-a', md5HexStr: 'aaaa1111', duration: 3 },
        }
        const msgIdA = encodeGroupMessageId(20001, 30001, 2001, 0)
        for (const fn of listeners.get('nt/message-created') || []) {
            await fn({
                message: {
                    msgId: '8880001',
                    msgTime: 1700002001,
                    msgSeq: 2001,
                    msgRandom: 0,
                    senderUid: 'u_alice',
                    senderUin: 30001,
                    peerUid: '20001',
                    peerUin: 20001,
                    peerName: 'RaceGroup',
                    sendNickName: 'Alice',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [pttElA],
                },
            })
        }
        await waitFor(() => transcodeGates.length === 1 && asrGates.length === 1, 'scene A gates ready')

        asrGates[0].resolve('识别先完成')
        await waitFor(
            () =>
                events.some(
                    (e) =>
                        e.name === 'renewMessage' &&
                        e.args[0]?.messageId === msgIdA &&
                        e.args[0]?.message?.content === '识别先完成',
                ),
            'scene A asr renew',
        )

        transcodeGates[0].resolve()
        await waitFor(
            () =>
                events.some(
                    (e) =>
                        e.name === 'renewMessage' &&
                        e.args[0]?.messageId === msgIdA &&
                        e.args[0]?.message?.file?.url === expectedOggNameA,
                ),
            'scene A decode renew',
        )

        const decodeRenewA = events.find(
            (e) =>
                e.name === 'renewMessage' &&
                e.args[0]?.messageId === msgIdA &&
                e.args[0]?.message?.file?.url === expectedOggNameA,
        )!
        assert.equal(Object.prototype.hasOwnProperty.call(decodeRenewA.args[0].message, 'content'), false)
        const storedA = await storage.getMessage(-20001, msgIdA)
        assert.equal(storedA.file.url, expectedOggNameA)
        assert.equal(storedA.content, '识别先完成')

        // 场景 B：SILK 解码失败写入 [语音转换失败]，语音识别随后完成 -> 两者内容都要保留
        const pttElB = {
            elementType: NT_ELEMENT_TYPE.Ptt,
            pttElement: { fileUuid: 'race-ptt-b', md5HexStr: 'bbbb2222', duration: 3 },
        }
        const msgIdB = encodeGroupMessageId(20001, 30001, 2002, 0)
        for (const fn of listeners.get('nt/message-created') || []) {
            await fn({
                message: {
                    msgId: '8880002',
                    msgTime: 1700002002,
                    msgSeq: 2002,
                    msgRandom: 0,
                    senderUid: 'u_alice',
                    senderUin: 30001,
                    peerUid: '20001',
                    peerUin: 20001,
                    peerName: 'RaceGroup',
                    sendNickName: 'Alice',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [pttElB],
                },
            })
        }
        await waitFor(() => transcodeGates.length === 2 && asrGates.length === 2, 'scene B gates ready')

        transcodeGates[1].reject(new Error('ffmpeg boom'))
        await waitFor(
            () =>
                events.some(
                    (e) =>
                        e.name === 'renewMessage' &&
                        e.args[0]?.messageId === msgIdB &&
                        String(e.args[0]?.message?.content || '').includes('[语音转换失败]'),
                ),
            'scene B decode fail renew',
            10000,
        )

        asrGates[1].resolve('失败后仍保留转写')
        await waitFor(
            () =>
                events.some(
                    (e) =>
                        e.name === 'renewMessage' &&
                        e.args[0]?.messageId === msgIdB &&
                        String(e.args[0]?.message?.content || '').includes('失败后仍保留转写'),
                ),
            'scene B asr renew',
        )

        const storedB = await storage.getMessage(-20001, msgIdB)
        assert.match(storedB.content, /\[语音转换失败\]/)
        assert.match(storedB.content, /失败后仍保留转写/)

        // 场景 C：SILK 解码完成前消息已撤回 -> 局部更新不得覆盖 deleted，且随后完成的转写不应写入 content
        const pttElC = {
            elementType: NT_ELEMENT_TYPE.Ptt,
            pttElement: { fileUuid: 'race-ptt-c', md5HexStr: 'cccc3333', duration: 3 },
        }
        const msgIdC = encodeGroupMessageId(20001, 30001, 2003, 0)
        for (const fn of listeners.get('nt/message-created') || []) {
            await fn({
                message: {
                    msgId: '8880003',
                    msgTime: 1700002003,
                    msgSeq: 2003,
                    msgRandom: 0,
                    senderUid: 'u_alice',
                    senderUin: 30001,
                    peerUid: '20001',
                    peerUin: 20001,
                    peerName: 'RaceGroup',
                    sendNickName: 'Alice',
                    chatType: NT_CHAT_TYPE.Group,
                    elements: [pttElC],
                },
            })
        }
        await waitFor(() => transcodeGates.length === 3 && asrGates.length === 3, 'scene C gates ready')

        await storage.updateMessage(-20001, msgIdC, { deleted: true })
        transcodeGates[2].resolve()
        await waitFor(
            () => events.some((e) => e.name === 'renewMessage' && e.args[0]?.messageId === msgIdC),
            'scene C decode renew',
            10000,
        )

        asrGates[2].resolve('撤回后不应写入')
        await new Promise((r) => setTimeout(r, 120))

        const storedC = await storage.getMessage(-20001, msgIdC)
        assert.ok(storedC.deleted)
        assert.equal(storedC.content, '')
        assert.equal(
            events.some(
                (e) =>
                    e.name === 'renewMessage' &&
                    e.args[0]?.messageId === msgIdC &&
                    e.args[0]?.message?.content === '撤回后不应写入',
            ),
            false,
        )
    } finally {
        for (const g of transcodeGates) g.resolve()
        for (const g of asrGates) g.resolve('')
        ws?.close()
        audioServer.closeAllConnections?.()
        audioServer.close()
        await server?.close().catch(() => {})
        await adapter.stop().catch(() => {})
        resetBridgeConfig()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter sendMessage supports clientMsgId dedup, ack callbacks, status tracking, and retry after failure', async () => {
    sendMessageDedup.clear()
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-nt-dedup-'))
    let sendCount = 0
    let releaseFirstSend: ((msg: any) => void) | null = null
    let shouldFailNext = false

    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'SelfBot' },
        },
        app: {
            async sendMessage(_ctx, peer): Promise<any> {
                sendCount += 1
                if (shouldFailNext) {
                    throw new Error('nt send boom')
                }
                if (sendCount === 1) {
                    return await new Promise((resolve) => {
                        releaseFirstSend = resolve
                    })
                }
                return {
                    msgId: '90002',
                    msgSeq: 778,
                    msgRandom: 0,
                    msgTime: 1700003002,
                    senderUin: 10000,
                    senderUid: 'u_self',
                    peerUin: Number(peer.peerUid),
                    peerUid: peer.peerUid,
                    chatType: peer.chatType,
                    elements: [],
                }
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            getUidByUin: async (uin: number) => `u_${uin}`,
        },
        ntFriendApi: {
            getFriends: async () => [],
        },
        ntGroupApi: {
            getGroups: async () => [{ groupCode: 20001, groupName: 'DedupGroup', msgMask: 1 }],
        },
        ntMsgApi: {},
        ntFileApi: {},
        on: () => () => {},
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { storageType: 'sqlite' } as any,
        dataDir: tmpDir,
    })

    try {
        await adapter.start()

        const acks: SendMessageAck[] = []
        const firstPromise = adapter.sendMessage(
            { content: 'hello dedup', roomId: -20001, at: [], clientMsgId: 'llbot-client-1' },
            (ack) => acks.push(ack),
        )
        assert.equal(acks.length, 1)
        assert.equal(acks[0].status, 'accepted')
        assert.equal(acks[0].clientMsgId, 'llbot-client-1')
        assert.equal(sendMessageDedup.getStatus('llbot-client-1').status, 'in_flight')

        // Duplicate while in-flight should not invoke ctx.app.sendMessage again
        const inFlightAcks: SendMessageAck[] = []
        await adapter.sendMessage(
            { content: 'hello dedup', roomId: -20001, at: [], clientMsgId: 'llbot-client-1' },
            (ack) => inFlightAcks.push(ack),
        )
        assert.equal(inFlightAcks.length, 1)
        assert.equal(inFlightAcks[0].status, 'in_flight')
        assert.equal(sendCount, 1)

        // Complete first send
        releaseFirstSend?.({
            msgId: '90001',
            msgSeq: 777,
            msgRandom: 0,
            msgTime: 1700003001,
            senderUin: 10000,
            senderUid: 'u_self',
            peerUin: 20001,
            peerUid: '20001',
            chatType: NT_CHAT_TYPE.Group,
            elements: [],
        })
        await firstPromise

        const expectedId = encodeGroupMessageId(20001, 10000, 777, 0)
        const sentStatus = sendMessageDedup.getStatus('llbot-client-1')
        assert.equal(sentStatus.status, 'sent')
        assert.equal(sentStatus.messageId, expectedId)

        // Duplicate after sent should return already_sent with canonical messageId
        const alreadySentAcks: SendMessageAck[] = []
        await adapter.sendMessage(
            { content: 'hello dedup', roomId: -20001, at: [], clientMsgId: 'llbot-client-1' },
            (ack) => alreadySentAcks.push(ack),
        )
        assert.equal(alreadySentAcks.length, 1)
        assert.equal(alreadySentAcks[0].status, 'already_sent')
        assert.equal(alreadySentAcks[0].messageId, expectedId)
        assert.equal(sendCount, 1)

        // Failed send should mark failed and allow retry
        shouldFailNext = true
        const failAcks: SendMessageAck[] = []
        await adapter.sendMessage(
            { content: 'will fail', roomId: -20001, at: [], clientMsgId: 'llbot-client-2' },
            (ack) => failAcks.push(ack),
        )
        assert.equal(failAcks[0].status, 'accepted')
        assert.equal(sendMessageDedup.getStatus('llbot-client-2').status, 'failed')
        assert.equal(sendMessageDedup.getStatus('llbot-client-2').error, 'nt send boom')

        shouldFailNext = false
        const retryAcks: SendMessageAck[] = []
        await adapter.sendMessage(
            { content: 'retry ok', roomId: -20001, at: [], clientMsgId: 'llbot-client-2' },
            (ack) => retryAcks.push(ack),
        )
        assert.equal(retryAcks[0].status, 'accepted')
        assert.equal(sendMessageDedup.getStatus('llbot-client-2').status, 'sent')
        assert.equal(sendMessageDedup.getStatus('llbot-client-2').messageId, encodeGroupMessageId(20001, 10000, 778, 0))
    } finally {
        sendMessageDedup.clear()
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('makeForward preserves reply elements with rawPb srcMsg and monotonic node seqs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-fwd-reply-send-'))
    const sentPayloads: any[] = []
    const getSingleMsgCalls: Array<{ peer: any; seq: number }> = []
    const groupRawPb = Buffer.from('0a0408880110', 'hex')
    const dmRawPb = Buffer.from('0a0408990220', 'hex')

    const ctx: LlbotNtContext = {
        qqProtocol: { selfInfo: { uin: 10000, uid: 'u_self', nick: 'Self' } },
        app: {
            async sendMessage(_ctx, peer, elements) {
                sentPayloads.push({ peer, elements })
                return {
                    msgId: '91000',
                    msgSeq: 900,
                    msgRandom: 0,
                    msgTime: 1700004000,
                    senderUin: 10000,
                    senderUid: 'u_self',
                    peerUin: Number(peer.peerUid) || 0,
                    peerUid: peer.peerUid,
                    chatType: peer.chatType,
                    sendNickName: 'Self',
                    elements,
                }
            },
        },
        store: {
            getMsgBySeq(peerUid, msgSeq) {
                // 群消息命中缓存但缺少 rawPb，验证会回源补拉
                if (peerUid === '20001' && msgSeq === 101) {
                    return {
                        msgId: 'm101',
                        msgSeq: 101,
                        msgRandom: 1,
                        msgTime: 1700003101,
                        senderUin: 12345,
                        senderUid: '',
                        peerUin: 20001,
                        peerUid: '20001',
                        chatType: NT_CHAT_TYPE.Group,
                        sendNickName: 'Alice',
                        elements: [{ elementType: NT_ELEMENT_TYPE.Text, textElement: { content: '原消息' } }],
                    }
                }
                return undefined
            },
        },
        ntUserApi: {
            async getUidByUin(targetUin: number) {
                if (targetUin === 30001) return 'u_30001'
                return `u_${targetUin}`
            },
        },
        ntFriendApi: {
            async isFriend() {
                return true
            },
            async getFriends() {
                return { friends: [], categories: [] }
            },
        },
        ntGroupApi: {
            async getGroups() {
                return []
            },
        },
        ntMsgApi: {
            async getSingleMsg(peer: any, seq: number) {
                getSingleMsgCalls.push({ peer, seq })
                if (peer.peerUid === '20001' && seq === 101) {
                    return {
                        msgList: [
                            {
                                msgId: 'm101',
                                msgSeq: 101,
                                msgRandom: 1,
                                msgTime: 1700003101,
                                senderUin: 12345,
                                senderUid: 'u_alice',
                                peerUin: 20001,
                                peerUid: '20001',
                                chatType: NT_CHAT_TYPE.Group,
                                sendNickName: 'Alice',
                                elements: [],
                                rawPb: groupRawPb.toString('hex'),
                            },
                        ],
                    }
                }
                if (peer.peerUid === 'u_30001' && seq === 202) {
                    return {
                        msgList: [
                            {
                                msgId: 'm202',
                                msgSeq: 202,
                                clientSeq: 555,
                                msgRandom: 2,
                                msgTime: 1700003202,
                                senderUin: 30001,
                                senderUid: 'u_30001',
                                peerUin: 30001,
                                peerUid: 'u_30001',
                                chatType: NT_CHAT_TYPE.C2C,
                                sendNickName: 'Bob',
                                elements: [],
                                rawPb: dmRawPb.toString('hex'),
                            },
                        ],
                    }
                }
                return { msgList: [] }
            },
        },
        ntFileApi: {},
        on: () => () => {},
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { storageType: 'sqlite' } as any,
        dataDir: tmpDir,
    })

    try {
        await adapter.start()
        const groupOrigId = encodeGroupMessageId(20001, 12345, 101, 1700003101)
        const groupReplyId = encodeGroupMessageId(20001, 67890, 105, 1700003105)
        const dmOrigId = encodePrivateMessageId(30001, 202, 1700003202, false)
        const missingId = encodeGroupMessageId(20001, 67890, 999, 1700003999)

        await (adapter as any).makeForward(
            [
                {
                    id: groupOrigId,
                    user_id: 12345,
                    nickname: 'Alice',
                    message: [{ type: 'text', data: { text: '原消息' } }],
                },
                {
                    id: groupReplyId,
                    user_id: 67890,
                    nickname: 'Charlie',
                    message: [
                        { type: 'reply', data: { id: groupOrigId } },
                        { type: 'text', data: { text: '回复群消息' } },
                    ],
                },
                {
                    // 没有显式 id / seq，应按前一条 105 单调递增为 106
                    user_id: 10000,
                    nickname: 'Self',
                    message: [
                        { type: 'reply', data: { id: dmOrigId } },
                        { type: 'text', data: { text: '回复私聊消息' } },
                    ],
                },
                {
                    // 原消息不存在时优雅跳过 reply，不中断整条合并转发
                    user_id: 10000,
                    nickname: 'Self',
                    message: [
                        { type: 'reply', data: { id: missingId } },
                        { type: 'text', data: { text: '保留正文' } },
                    ],
                },
            ],
            false,
            20001,
            20002,
        )

        assert.equal(sentPayloads.length, 1)
        const fwd = sentPayloads[0].elements[0].multiForwardMsgElement
        assert.equal(fwd.nodes.length, 4)

        // 节点 msgSeq 保留原始 seq 并单调递增
        assert.deepEqual(
            fwd.nodes.map((n: any) => n.msgSeq),
            [101, 105, 106, 107],
        )

        // 群回复命中缓存但无 rawPb 时回源补拉，并附带 srcMsg Buffer
        const groupReplyElem = fwd.nodes[1].elements.find((e: any) => e.elementType === NT_ELEMENT_TYPE.Reply)
        assert.ok(groupReplyElem)
        assert.equal(groupReplyElem.replyElement.replyMsgSeq, 101)
        assert.equal(groupReplyElem.replyElement.senderUin, 12345)
        assert.equal(groupReplyElem.replyElement.senderUid, 'u_alice')
        assert.equal(groupReplyElem.replyElement.replyMsgTime, 1700003101)
        assert.ok(Buffer.isBuffer(groupReplyElem.replyElement.srcMsg))
        assert.equal(groupReplyElem.replyElement.srcMsg.toString('hex'), groupRawPb.toString('hex'))

        // 私聊回复通过 decodeMessageId 定位原私聊 peer 并附带 srcMsg
        const dmReplyElem = fwd.nodes[2].elements.find((e: any) => e.elementType === NT_ELEMENT_TYPE.Reply)
        assert.ok(dmReplyElem)
        assert.equal(dmReplyElem.replyElement.replyMsgSeq, 202)
        assert.equal(dmReplyElem.replyElement.senderUin, 30001)
        assert.equal(dmReplyElem.replyElement.senderUid, 'u_30001')
        assert.equal(dmReplyElem.replyElement.replyMsgTime, 1700003202)
        assert.equal(dmReplyElem.replyElement.replyMsgClientSeq, 555)
        assert.equal(dmReplyElem.replyElement.srcMsg.toString('hex'), dmRawPb.toString('hex'))

        // 原消息缺失时只保留正文文本
        assert.equal(fwd.nodes[3].elements.length, 1)
        assert.equal(fwd.nodes[3].elements[0].textElement.content, '保留正文')

        assert.equal(getSingleMsgCalls.length, 3)
        assert.equal(getSingleMsgCalls[0].peer.peerUid, '20001')
        assert.equal(getSingleMsgCalls[0].seq, 101)
        assert.equal(getSingleMsgCalls[1].peer.peerUid, 'u_30001')
        assert.equal(getSingleMsgCalls[1].seq, 202)
        assert.equal(getSingleMsgCalls[2].peer.peerUid, '20001')
        assert.equal(getSingleMsgCalls[2].seq, 999)
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('getForwardMsg resolves reply sources from sibling nodes, embedded srcMsg (field 9), and legacy elems (field 5)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-fwd-reply-recv-'))
    const getSingleMsgCalls: number[] = []

    const buildTextElemPb = (text: string, attr6Buf?: Buffer, pbReserve?: Buffer) => {
        const textParts = [encodeStringField(1, text)]
        if (attr6Buf) textParts.push(encodeBytesField(3, attr6Buf))
        if (pbReserve) textParts.push(encodeBytesField(12, pbReserve))
        return encodeMessageField(1, textParts)
    }
    const buildHiddenReplyAtElemPb = (targetUin: number) => {
        const attr6Buf = Buffer.alloc(20)
        attr6Buf.writeUInt16BE(0x0001, 0)
        attr6Buf.writeUInt16BE(0x0000, 2)
        attr6Buf.writeUInt16BE(1, 4)
        attr6Buf.writeUInt8(0x00, 6)
        attr6Buf.writeUInt32BE(targetUin, 7)
        const pbReserve = Buffer.concat([encodeVarintField(3, 2), encodeVarintField(4, 0)])
        return buildTextElemPb('@', attr6Buf, pbReserve)
    }
    const buildFaceElemPb = (faceId: number) => encodeMessageField(2, [encodeVarintField(1, faceId)])
    const buildMsgInfoPicElemPb = (fileUuid: string, summary: string) => {
        const fileType = encodeVarintField(2, 1001)
        const fileInfo = Buffer.concat([
            encodeVarintField(1, 4096),
            encodeStringField(2, 'abcd1234'),
            encodeStringField(4, 'pic.png'),
            encodeBytesField(5, fileType),
            encodeVarintField(6, 200),
            encodeVarintField(7, 100),
        ])
        const indexNode = Buffer.concat([encodeBytesField(1, fileInfo), encodeStringField(2, fileUuid)])
        const picInfo = Buffer.concat([
            encodeStringField(1, '/download?appid=1407&fileid=' + fileUuid),
            encodeMessageField(2, [encodeStringField(1, '&spec=0')]),
        ])
        const body = Buffer.concat([encodeBytesField(1, indexNode), encodeBytesField(2, picInfo)])
        const extBiz = encodeMessageField(1, [encodeVarintField(1, 0), encodeStringField(2, summary)])
        const msgInfo = Buffer.concat([encodeBytesField(1, body), encodeBytesField(2, extBiz)])
        return encodeMessageField(53, [
            encodeVarintField(1, 48),
            encodeBytesField(2, msgInfo),
            encodeVarintField(3, 20),
        ])
    }
    const buildMsgPb = (
        opts: {
            fromUin: number
            fromUid: string
            groupCode: number
            groupCard: string
            groupCardType: number
            msgSeq: number
            msgTime: number
        },
        elems: Buffer[],
    ) => {
        const routingHead = Buffer.concat([
            encodeVarintField(1, opts.fromUin),
            encodeStringField(2, opts.fromUid),
            encodeMessageField(8, [
                encodeVarintField(1, opts.groupCode),
                encodeStringField(4, opts.groupCard),
                encodeVarintField(5, opts.groupCardType),
            ]),
        ])
        const contentHead = Buffer.concat([
            encodeVarintField(1, 82),
            encodeVarintField(4, 12345),
            encodeVarintField(5, opts.msgSeq),
            encodeVarintField(6, opts.msgTime),
        ])
        const body = encodeMessageField(
            1,
            elems.map((e) => encodeBytesField(2, e)),
        )
        return Buffer.concat([
            encodeBytesField(1, routingHead),
            encodeBytesField(2, contentHead),
            encodeBytesField(3, body),
        ])
    }

    // 场景 B 的内嵌原消息：包含隐藏 @ + 空格（应被过滤）+ 正文 + 表情 + serviceType=48 图片
    const embeddedOrigMsgPb = buildMsgPb(
        {
            fromUin: 22222,
            fromUid: 'u_embedded',
            groupCode: 284840486,
            groupCard: 'EmbeddedNick',
            groupCardType: 1,
            msgSeq: 300,
            msgTime: 1700005000,
        },
        [
            buildHiddenReplyAtElemPb(99999),
            buildTextElemPb(' '),
            buildTextElemPb('内嵌引用文本'),
            buildFaceElemPb(14),
            buildMsgInfoPicElemPb('uuid-embed-pic', '[嵌入图]'),
        ],
    )
    const sceneBNodeRawPb = buildMsgPb(
        {
            fromUin: 33333,
            fromUid: 'u_b',
            groupCode: 284840486,
            groupCard: 'NodeB',
            groupCardType: 1,
            msgSeq: 301,
            msgTime: 1700005001,
        },
        [
            encodeMessageField(45, [
                encodeVarintField(1, 300),
                encodeVarintField(2, 22222),
                encodeVarintField(3, 1700005000),
                encodeMessageField(8, [encodeStringField(6, 'u_embedded')]),
                encodeBytesField(9, embeddedOrigMsgPb),
            ]),
            buildTextElemPb('回复 B'),
        ],
    )

    // 场景 C：无 field 9，仅有 field 5 elems
    const sceneCNodeRawPb = buildMsgPb(
        {
            fromUin: 44444,
            fromUid: 'u_c',
            groupCode: 284840486,
            groupCard: 'NodeC',
            groupCardType: 1,
            msgSeq: 401,
            msgTime: 1700005101,
        },
        [
            encodeMessageField(45, [
                encodeVarintField(1, 400),
                encodeVarintField(2, 22222),
                encodeVarintField(3, 1700005100),
                encodeBytesField(5, buildTextElemPb('旧格式预览')),
            ]),
            buildTextElemPb('回复 C'),
        ],
    )

    const ctx: LlbotNtContext = {
        qqProtocol: { selfInfo: { uin: 10000, uid: 'u_self', nick: 'Self' } },
        app: {
            async sendMessage() {
                throw new Error('unexpected sendMessage')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            async getUidByUin(targetUin: number) {
                return `u_${targetUin}`
            },
        },
        ntFriendApi: {
            async getFriends() {
                return { friends: [], categories: [] }
            },
        },
        ntGroupApi: {
            async getGroups() {
                return []
            },
        },
        ntMsgApi: {
            async getSingleMsg(_peer: any, seq: number) {
                getSingleMsgCalls.push(seq)
                return { msgList: [] }
            },
            async getForwardedMsgs() {
                return {
                    msgList: [
                        // 场景 A：同包原消息 + 回复消息
                        {
                            msgId: 's1',
                            msgSeq: 10,
                            msgRandom: 1,
                            msgTime: 1700004900,
                            senderUin: 11111,
                            senderUid: 'u_a',
                            peerUin: 284840486,
                            peerUid: '284840486',
                            sendMemberName: 'SiblingAlice',
                            sendNickName: 'Alice',
                            chatType: NT_CHAT_TYPE.Group,
                            elements: [{ elementType: NT_ELEMENT_TYPE.Text, textElement: { content: '同包原消息' } }],
                        },
                        {
                            msgId: 's2',
                            msgSeq: 11,
                            msgRandom: 2,
                            msgTime: 1700004901,
                            senderUin: 12222,
                            senderUid: 'u_a2',
                            peerUin: 284840486,
                            peerUid: '284840486',
                            sendMemberName: 'Bob',
                            sendNickName: 'Bob',
                            chatType: NT_CHAT_TYPE.Group,
                            elements: [
                                {
                                    elementType: NT_ELEMENT_TYPE.Reply,
                                    replyElement: {
                                        replyMsgSeq: 10,
                                        senderUin: 11111,
                                        senderUid: 'u_a',
                                        replyMsgTime: 1700004900,
                                        replyMsgClientSeq: 0,
                                    },
                                },
                                { elementType: NT_ELEMENT_TYPE.Text, textElement: { content: '回复 A' } },
                            ],
                        },
                        // 场景 B：跨群转发，仅 rawPb field 9 含原消息
                        {
                            msgId: 's3',
                            msgSeq: 301,
                            msgRandom: 3,
                            msgTime: 1700005001,
                            senderUin: 33333,
                            senderUid: 'u_b',
                            peerUin: 284840486,
                            peerUid: '284840486',
                            sendMemberName: 'NodeB',
                            sendNickName: 'NodeB',
                            chatType: NT_CHAT_TYPE.Group,
                            rawPb: sceneBNodeRawPb.toString('hex'),
                            elements: [
                                {
                                    elementType: NT_ELEMENT_TYPE.Reply,
                                    replyElement: {
                                        replyMsgSeq: 300,
                                        senderUin: 22222,
                                        senderUid: 'u_embedded',
                                        replyMsgTime: 1700005000,
                                        replyMsgClientSeq: 0,
                                    },
                                },
                                { elementType: NT_ELEMENT_TYPE.Text, textElement: { content: '回复 B' } },
                            ],
                        },
                        // 场景 C：无 field 9，仅有 field 5 elems
                        {
                            msgId: 's4',
                            msgSeq: 401,
                            msgRandom: 4,
                            msgTime: 1700005101,
                            senderUin: 44444,
                            senderUid: 'u_c',
                            peerUin: 284840486,
                            peerUid: '284840486',
                            sendMemberName: 'NodeC',
                            sendNickName: 'NodeC',
                            chatType: NT_CHAT_TYPE.Group,
                            rawPb: sceneCNodeRawPb.toString('hex'),
                            elements: [
                                {
                                    elementType: NT_ELEMENT_TYPE.Reply,
                                    replyElement: {
                                        replyMsgSeq: 400,
                                        senderUin: 22222,
                                        senderUid: '',
                                        replyMsgTime: 1700005100,
                                        replyMsgClientSeq: 0,
                                    },
                                },
                                { elementType: NT_ELEMENT_TYPE.Text, textElement: { content: '回复 C' } },
                            ],
                        },
                    ],
                }
            },
        },
        ntFileApi: {
            async getImageUrl(_orig: string, _md5: string, opts: any) {
                return `https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=${opts.fileUuid}&rkey=old`
            },
            async getRKey() {
                return {
                    privateRKey: 'priv-new',
                    groupRKey: 'grp-new',
                    expiredTime: Math.floor(Date.now() / 1000) + 3600,
                }
            },
        },
        on: () => () => {},
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { storageType: 'sqlite' } as any,
        dataDir: tmpDir,
    })

    try {
        await adapter.start()
        const msgs: any[] = await new Promise((r) => (adapter as any).getForwardMsg('res-reply-test', '', r))
        assert.equal(msgs.length, 4)

        // 场景 A：命中同包消息
        assert.equal(msgs[1].replyMessage?.username, 'SiblingAlice')
        assert.equal(msgs[1].replyMessage?.content, '同包原消息')

        // 场景 B：从 rawPb field 9 解码内嵌原消息，隐藏 @ 被跳过，图片 rkey 已刷新
        assert.equal(msgs[2].replyMessage?.username, 'EmbeddedNick')
        assert.ok(msgs[2].replyMessage?.content?.includes('内嵌引用文本'), msgs[2].replyMessage?.content)
        assert.ok(!msgs[2].replyMessage?.content?.includes('@ '), msgs[2].replyMessage?.content)
        assert.ok(msgs[2].replyMessage?.content?.includes('[Face: 14]'), msgs[2].replyMessage?.content)
        assert.equal(
            msgs[2].replyMessage?.files?.[0]?.url,
            'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=uuid-embed-pic&rkey=grp-new',
        )

        // 场景 C：无 field 9 时兜底从 field 5 解码文本预览
        assert.equal(msgs[3].replyMessage?.content, '旧格式预览')

        // 合并转发假群号 284840486 下不应触发 getSingleMsg 回源
        assert.deepEqual(getSingleMsgCalls, [])
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter: getNTPicURLbyFileid(1413/1415) 与 getMsgNewURL 视频刷新及存储回退', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-video-url-'))
    const getVideoUrlCalls: Array<{ fileUuid: string; isGroup: boolean }> = []
    const getFileUrlCalls: Array<{ fid: string; isGroup: boolean; receiverUid: string }> = []
    const getImageUrlCalls: string[] = []
    let singleMsgMode: 'video' | 'empty' | 'throw' = 'video'

    const ctx: LlbotNtContext = {
        qqProtocol: { selfInfo: { uin: 10001, uid: 'u_self', nick: 'Bot' } },
        app: { sendMessage: async () => ({}) as any },
        store: { getMsgBySeq: () => undefined },
        ntUserApi: {
            getUidByUin: async (u: number) => `u_${u}`,
            getUinByUid: async () => 0,
            getUserSimpleInfo: async () => ({}),
        },
        ntFriendApi: { getFriends: async () => [] },
        ntGroupApi: { getGroups: async () => [] },
        ntMsgApi: {
            getSingleMsg: async (_peer: any, msgSeq: number) => {
                if (singleMsgMode === 'throw') throw new Error('roam window expired')
                if (singleMsgMode === 'empty') return { msgList: [] }
                return {
                    msgList: [
                        {
                            msgId: `m_${msgSeq}`,
                            msgTime: 1700001000,
                            msgSeq,
                            msgRandom: 1,
                            senderUid: 'u_20002',
                            senderUin: 20002,
                            peerUid: '20001',
                            peerUin: 20001,
                            sendNickName: 'Alice',
                            chatType: NT_CHAT_TYPE.Group,
                            elements: [
                                {
                                    elementType: NT_ELEMENT_TYPE.Video,
                                    videoElement: {
                                        fileUuid: 'vid-live-uuid',
                                        fileName: 'clip.mp4',
                                        fileSize: 1024,
                                    },
                                },
                            ],
                        },
                    ],
                }
            },
        },
        ntFileApi: {
            getImageUrl: async (orig: string) => {
                getImageUrlCalls.push(orig)
                return 'https://gchat.qpic.cn/gchatpic_new/0/0-0-/0'
            },
            getPttUrl: async () => '',
            getVideoUrl: async (fileUuid: string, isGroup: boolean) => {
                getVideoUrlCalls.push({ fileUuid, isGroup })
                if (fileUuid === 'vid-live-uuid' && isGroup) {
                    return 'https://multimedia.nt.qq.com.cn/download?appid=1415&format=origin&spec=0&rkey=FRESH_LIVE_VID'
                }
                if (fileUuid === 'vid-priv-uuid' && !isGroup) {
                    return 'https://multimedia.nt.qq.com.cn/download?appid=1413&format=origin&spec=0&rkey=FRESH_PRIV_VID'
                }
                // 跨场景（例如私聊视频被合并转发进群聊）主场景返回空，备选场景命中
                if (fileUuid === 'vid-cross-scene' && !isGroup) {
                    return 'https://multimedia.nt.qq.com.cn/download?appid=1413&format=origin&spec=0&rkey=FRESH_CROSS_VID'
                }
                if (fileUuid === 'vid-stored-uuid' && isGroup) {
                    return 'https://multimedia.nt.qq.com.cn/download?appid=1415&format=origin&spec=0&rkey=FRESH_STORED_VID'
                }
                return ''
            },
            getFileUrl: async (fid: string, isGroup: boolean, receiverUid: string) => {
                getFileUrlCalls.push({ fid, isGroup, receiverUid })
                if (fid === 'grp-mp4-file-id' && isGroup && receiverUid === '20001') {
                    return { retCode: 0, url: 'https://example.com/ftn_handler/tok/?fname=' }
                }
                return { retCode: -1, url: '' }
            },
        },
        ntWebApi: { getCookies: async () => '' },
        on: () => () => {},
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
        dataDir: tmpDir,
    })

    try {
        process.env.ICALINGUA_SQLITE_DRIVER = 'node:sqlite'
        await adapter.start()

        // 1. getNTPicURLbyFileid(appid=1415/1413) 走 ntFileApi.getVideoUrl，不回退 getImageUrl 也不返回无 rkey 的 400 链接
        const grpVid = await new Promise<string>((r) =>
            (adapter as any).getNTPicURLbyFileid('vid-live-uuid', '1415', r),
        )
        assert.equal(
            grpVid,
            'https://multimedia.nt.qq.com.cn/download?appid=1415&format=origin&spec=0&rkey=FRESH_LIVE_VID',
        )

        const privVid = await new Promise<string>((r) =>
            (adapter as any).getNTPicURLbyFileid('vid-priv-uuid', '1413', r),
        )
        assert.equal(
            privVid,
            'https://multimedia.nt.qq.com.cn/download?appid=1413&format=origin&spec=0&rkey=FRESH_PRIV_VID',
        )

        const crossVid = await new Promise<string>((r) =>
            (adapter as any).getNTPicURLbyFileid('vid-cross-scene', '1415', r),
        )
        assert.equal(
            crossVid,
            'https://multimedia.nt.qq.com.cn/download?appid=1413&format=origin&spec=0&rkey=FRESH_CROSS_VID',
        )

        const missingVid = await new Promise<string>((r) =>
            (adapter as any).getNTPicURLbyFileid('vid-missing', '1415', r),
        )
        assert.equal(missingVid, '')
        assert.deepEqual(getImageUrlCalls, [])

        // 2. getMsgNewURL 优先走 getSingleMsg 刷新视频直链
        const liveMsgId = encodeGroupMessageId(20001, 20002, 701, 0)
        const liveUrl = await new Promise<string>((r) => adapter.getMsgNewURL(liveMsgId, r))
        assert.equal(
            liveUrl,
            'https://multimedia.nt.qq.com.cn/download?appid=1415&format=origin&spec=0&rkey=FRESH_LIVE_VID',
        )

        // 3. 当 getSingleMsg 抛错或为空时，回退本地存储使用 fid 走 getVideoUrl，并支持文件形式发送的 mp4 回退群文件直链
        await (adapter as any).addRoom({
            roomId: -20001,
            roomName: 'VideoGroup',
            users: [],
            unreadCount: 0,
            priority: 2,
            lastMessage: { content: '[Video]', username: 'Alice', timestamp: '12:00' },
        })
        const storedVidMsgId = encodeGroupMessageId(20001, 20002, 702, 0)
        await (adapter as any).appendSystemMessage(-20001, {
            _id: storedVidMsgId,
            content: '',
            senderId: 20002,
            username: 'Alice',
            date: '2026-12-31',
            time: 1700001200000,
            timestamp: '12:01',
            file: {
                type: 'video/mp4',
                url: 'https://multimedia.nt.qq.com.cn/download?appid=1415&format=origin&spec=0&rkey=EXPIRED',
                fid: 'vid-stored-uuid',
                name: 'old.mp4',
            },
            files: [
                {
                    type: 'video/mp4',
                    url: 'https://multimedia.nt.qq.com.cn/download?appid=1415&format=origin&spec=0&rkey=EXPIRED',
                    fid: 'vid-stored-uuid',
                    name: 'old.mp4',
                },
            ],
        })
        const storedFileMp4MsgId = encodeGroupMessageId(20001, 20002, 703, 0)
        await (adapter as any).appendSystemMessage(-20001, {
            _id: storedFileMp4MsgId,
            content: '',
            senderId: 20002,
            username: 'Alice',
            date: '2026-12-31',
            time: 1700001300000,
            timestamp: '12:02',
            file: {
                type: 'video/mp4',
                url: '',
                fid: 'grp-mp4-file-id',
                name: 'record.mp4',
            },
            files: [
                {
                    type: 'video/mp4',
                    url: '',
                    fid: 'grp-mp4-file-id',
                    name: 'record.mp4',
                },
            ],
        })

        singleMsgMode = 'throw'
        const fallbackVidUrl = await new Promise<string>((r) => adapter.getMsgNewURL(storedVidMsgId, r))
        assert.equal(
            fallbackVidUrl,
            'https://multimedia.nt.qq.com.cn/download?appid=1415&format=origin&spec=0&rkey=FRESH_STORED_VID',
        )

        singleMsgMode = 'empty'
        const fallbackFileMp4Url = await new Promise<string>((r) => adapter.getMsgNewURL(storedFileMp4MsgId, r))
        assert.equal(fallbackFileMp4Url, 'https://example.com/ftn_handler/tok/?fname=record.mp4')
        assert.ok(getVideoUrlCalls.length >= 5)
        assert.deepEqual(getFileUrlCalls, [{ fid: 'grp-mp4-file-id', isGroup: true, receiverUid: '20001' }])
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter supports incoming/outgoing native LongMsg with Elem 31 hikaria mirai and caching', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-longmsg-adapter-'))
    const listeners = new Map<string, Set<(...args: any[]) => any>>()
    const emit = (event: string, payload: any) => {
        const set = listeners.get(event)
        if (!set) return
        for (const fn of [...set]) {
            void fn(payload)
        }
    }

    const recvCalls: string[] = []
    const sendLongMsgCalls: Buffer[] = []
    const pbSendMsgCalls: Buffer[] = []
    const appSendCalls: any[][] = []
    let pbSendResultCode = 0
    let autoEchoGroup = true
    let appSendError: Error | null = null
    let nextSeq = 1001

    const wrapRawMsg = (elems: Buffer[]) =>
        encodeMessageField(3, [
            encodeMessageField(
                1,
                elems.map((el) => encodeBytesField(2, el)),
            ),
        ])

    const incomingMirai = buildHikariaMiraiSegment({ markdown: '# 来自 OICQ\n\n**你好**' })!
    const incomingInnerGz = require('node:zlib').gzipSync(
        encodeBytesField(
            1,
            wrapRawMsg([
                encodeMessageField(1, [encodeStringField(1, '来自 OICQ\n你好')]),
                encodeMiraiPbElem(incomingMirai.data.data),
            ]),
        ),
    )

    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: 'Bot' },
            sendPB: async (cmd, pb) => {
                if (cmd === NT_CMD_RECV_LONG_MSG) {
                    const info = decodeRawPbFields(decodeRawPbFields(pb).find((f) => f.fieldNo === 1)!.bytes!)
                    const resId = info.find((f) => f.fieldNo === 2)!.bytes!.toString('utf8')
                    recvCalls.push(resId)
                    return {
                        cmd,
                        pb: encodeMessageField(1, [encodeStringField(3, resId), encodeBytesField(4, incomingInnerGz)]),
                    }
                }
                if (cmd === NT_CMD_SEND_LONG_MSG) {
                    const info = decodeRawPbFields(decodeRawPbFields(pb).find((f) => f.fieldNo === 2)!.bytes!)
                    const gz = info.find((f) => f.fieldNo === 4)!.bytes!
                    sendLongMsgCalls.push(gz)
                    return {
                        cmd,
                        pb: encodeMessageField(2, [encodeStringField(3, `RES_OUT_${sendLongMsgCalls.length}`)]),
                    }
                }
                if (cmd === NT_CMD_PB_SEND_MSG) {
                    const reqBuf = Buffer.from(pb)
                    pbSendMsgCalls.push(reqBuf)
                    const top = decodeRawPbFields(reqBuf)
                    const routing = decodeRawPbFields(top.find((f) => f.fieldNo === 1)!.bytes!)
                    const isGroup = Boolean(routing.find((f) => f.fieldNo === 2))
                    const random = Number(top.find((f) => f.fieldNo === 5)!.varint!)
                    const seq = nextSeq++
                    if (pbSendResultCode !== 0) {
                        const code = pbSendResultCode
                        pbSendResultCode = 0
                        return {
                            cmd,
                            pb: Buffer.concat([encodeVarintField(1, code), encodeStringField(2, 'rejected')]),
                        }
                    }
                    if (isGroup && autoEchoGroup) {
                        const resId = `RES_OUT_${sendLongMsgCalls.length}`
                        setImmediate(() => {
                            emit('nt/message-sent', {
                                message: {
                                    msgId: String(seq),
                                    msgTime: 1700002000,
                                    msgSeq: seq,
                                    msgRandom: random,
                                    senderUid: 'u_self',
                                    senderUin: 10000,
                                    peerUid: '20001',
                                    peerUin: 20001,
                                    sendNickName: 'Bot',
                                    chatType: NT_CHAT_TYPE.Group,
                                    elements: [],
                                    rawPb: wrapRawMsg([encodeLongMsgRefPbElem(resId)]).toString('hex'),
                                },
                            })
                        })
                    }
                    return {
                        cmd,
                        pb: Buffer.concat([
                            encodeVarintField(1, 0),
                            encodeVarintField(3, 1700002000),
                            encodeVarintField(isGroup ? 11 : 14, seq),
                        ]),
                    }
                }
                return { cmd, pb: Buffer.alloc(0) }
            },
        },
        app: {
            sendMessage: async (_c, _peer, elements) => {
                appSendCalls.push(elements)
                if (appSendError) {
                    const err = appSendError
                    appSendError = null
                    throw err
                }
                return {
                    msgId: '999',
                    msgTime: 1700002000,
                    msgSeq: nextSeq++,
                    msgRandom: 777,
                    senderUid: 'u_self',
                    senderUin: 10000,
                    peerUid: String(_peer.peerUid),
                    peerUin: _peer.chatType === NT_CHAT_TYPE.Group ? Number(_peer.peerUid) : 30001,
                    sendNickName: 'Bot',
                    chatType: _peer.chatType,
                    elements,
                }
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: { getUidByUin: async (uin: number) => `u_${uin}` },
        ntFriendApi: {
            isFriend: async () => true,
            getFriendByUin: async () => ({ nick: 'Alice', remark: '' }),
        },
        ntGroupApi: {
            getGroups: async () => [{ groupCode: '20001', groupName: 'TestGroup', msgMask: 1 }],
            getGroup: async () => ({ groupCode: '20001', groupName: 'TestGroup', msgMask: 1 }),
        },
        ntMsgApi: {
            getSingleMsg: async () => ({ msgList: [] }),
        },
        ntFileApi: {},
        on: (event, listener) => {
            if (!listeners.has(event)) listeners.set(event, new Set())
            listeners.get(event)!.add(listener)
            return () => listeners.get(event)?.delete(listener)
        },
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
        dataDir: tmpDir,
        autoTranscribeVoice: false,
        logger: { log: () => {}, warn: () => {}, error: () => {} },
    })

    try {
        assert.equal((adapter as any).supportsMiraiPrivateProtocol, true)
        await adapter.start()

        // 1. 接收实时 LongMsg（含 Elem 31）并验证缓存复用
        const incomingRefRawPb = wrapRawMsg([encodeLongMsgRefPbElem('RES_IN_1')]).toString('hex')
        const incomingNtMsg = {
            msgId: 'in-1',
            msgTime: 1700001000,
            msgSeq: 101,
            msgRandom: 111,
            senderUid: 'u_30001',
            senderUin: 30001,
            peerUid: '20001',
            peerUin: 20001,
            sendNickName: 'Alice',
            chatType: NT_CHAT_TYPE.Group,
            elements: [],
            rawPb: incomingRefRawPb,
        }
        emit('nt/message-created', { message: incomingNtMsg })
        await new Promise((r) => setTimeout(r, 80))

        const inMsgId = encodeGroupMessageId(20001, 30001, 101, 0)
        const storedIn = await (adapter as any).storage!.getMessage(-20001, inMsgId)
        assert.ok(storedIn)
        assert.equal(storedIn!.content, '来自 OICQ\n你好')
        assert.deepEqual(storedIn!.mirai, { hikaria: { v: 1, markdown: '# 来自 OICQ\n\n**你好**' } })
        assert.deepEqual(recvCalls, ['RES_IN_1'])

        // 同 resId 再次到达（模拟重复/历史拉取）不应重复调 SsoRecvLongMsg
        emit('nt/message-created', { message: { ...incomingNtMsg, msgId: 'in-2', msgSeq: 102 } })
        await new Promise((r) => setTimeout(r, 80))
        assert.deepEqual(recvCalls, ['RES_IN_1'])

        // 2. 群聊发送带 hikaria 载荷消息：预缓存确保回声 0 次 SsoRecvLongMsg
        await adapter.sendMessage({
            roomId: -20001,
            content: '公告\n详情',
            messageType: 'text',
            hikaria: { v: 1, markdown: '## 公告\n**详情**' },
        } as any)
        await new Promise((r) => setTimeout(r, 80))
        assert.equal(sendLongMsgCalls.length, 1)
        assert.equal(pbSendMsgCalls.length, 1)
        assert.deepEqual(recvCalls, ['RES_IN_1'])
        const sentGroupNode = extractInnerMessageBytesFromTransmit(sendLongMsgCalls[0])!
        assert.deepEqual(extractMiraiSegmentsFromRawPb(sentGroupNode), [
            buildHikariaMiraiSegment({ markdown: '## 公告\n**详情**' })!,
        ])
        const echoedGroupMsg = await (adapter as any).storage!.getMessage(
            -20001,
            encodeGroupMessageId(20001, 10000, 1001, 0),
        )
        assert.ok(echoedGroupMsg)
        assert.deepEqual(echoedGroupMsg!.mirai, { hikaria: { v: 1, markdown: '## 公告\n**详情**' } })

        // 3. 私聊发送带 hikaria 载荷消息：本地合成入库
        await adapter.sendMessage({
            roomId: 30001,
            content: '私聊文本',
            messageType: 'text',
            hikaria: { v: 1, markdown: '`私聊`' },
        } as any)
        await new Promise((r) => setTimeout(r, 80))
        assert.equal(sendLongMsgCalls.length, 2)
        const privateMsg = await (adapter as any).storage!.getMessage(
            30001,
            encodePrivateMessageId(30001, 1002, 0, true),
        )
        assert.ok(privateMsg)
        assert.deepEqual(privateMsg!.mirai, { hikaria: { v: 1, markdown: '`私聊`' } })

        // 4. hikaria LongMsg 返回 code=10 时回退为普通 sendMessage 并替换为 markdown 纯文本
        pbSendResultCode = 10
        await adapter.sendMessage({
            roomId: 30001,
            content: '降级前',
            messageType: 'text',
            hikaria: { v: 1, markdown: '**降级后**' },
        } as any)
        assert.equal(appSendCalls.length, 1)
        assert.equal(appSendCalls[0][0].textElement.content, '**降级后**')

        // 5. 超长纯文本（>4000 字节）自动走 LongMsg
        const longText = '超长'.repeat(1000) // 6000 UTF-8 bytes
        await adapter.sendMessage({
            roomId: 30001,
            content: longText,
            messageType: 'text',
        } as any)
        assert.equal(sendLongMsgCalls.length, 4)

        // 6. 普通 sendMessage 报 code=10 时自动重试走 LongMsg
        appSendError = new Error('发送消息失败 (code=10): too long')
        await adapter.sendMessage({
            roomId: 30001,
            content: '普通重试',
            messageType: 'text',
        } as any)
        assert.equal(appSendCalls.length, 2)
        assert.equal(sendLongMsgCalls.length, 5)
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('getForwardMsg preserves forwardAvatar as head_img and skips lookups for placeholder sender 1094950020', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-forward-avatar-'))
    const friendLookupCalls: number[] = []

    const ctx: LlbotNtContext = {
        qqProtocol: { selfInfo: { uin: 10001, uid: 'u_self', nick: 'Bot' } },
        app: {
            async sendMessage() {
                throw new Error('unexpected sendMessage')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            async getUidByUin(targetUin: number) {
                friendLookupCalls.push(targetUin)
                return `u_${targetUin}`
            },
            async getUserByUid() {
                throw new Error('should not query placeholder sender profile')
            },
        },
        ntFriendApi: {
            async getFriends() {
                return { friends: [], categories: [] }
            },
            async getFriendByUin(targetUin: number) {
                friendLookupCalls.push(targetUin)
                return null
            },
            async getFriendByUid() {
                throw new Error('should not query placeholder friend')
            },
        },
        ntGroupApi: {
            async getGroups() {
                return []
            },
        },
        ntMsgApi: {
            async getForwardedMsgs() {
                return {
                    msgList: [
                        {
                            msgId: 'f1',
                            msgSeq: 1,
                            msgRandom: 1,
                            msgTime: 1700006001,
                            senderUin: 1094950020,
                            senderUid: 'u_masked_1',
                            peerUin: 284840486,
                            peerUid: '284840486',
                            sendMemberName: '甲群友',
                            sendNickName: '甲昵称',
                            forwardAvatar: 'https://thirdqq.qlogo.cn/ek_qqapp/avatar_a/100',
                            chatType: NT_CHAT_TYPE.Group,
                            elements: [{ elementType: NT_ELEMENT_TYPE.Text, textElement: { content: '第一条' } }],
                        },
                        {
                            msgId: 'f2',
                            msgSeq: 2,
                            msgRandom: 2,
                            msgTime: 1700006002,
                            senderUin: 1094950020,
                            senderUid: 'u_masked_2',
                            peerUin: 1094950020,
                            peerUid: 'u_masked_2',
                            sendMemberName: '',
                            sendNickName: '乙私聊',
                            forwardAvatar: ' https://thirdqq.qlogo.cn/ek_qqapp/avatar_b/100 ',
                            chatType: NT_CHAT_TYPE.C2C,
                            elements: [{ elementType: NT_ELEMENT_TYPE.Text, textElement: { content: '第二条' } }],
                        },
                        {
                            msgId: 'f3',
                            msgSeq: 3,
                            msgRandom: 3,
                            msgTime: 1700006003,
                            senderUin: 1094950020,
                            senderUid: 'u_masked_3',
                            peerUin: 1094950020,
                            peerUid: 'u_masked_3',
                            sendMemberName: '',
                            sendNickName: '',
                            forwardAvatar: '',
                            chatType: NT_CHAT_TYPE.C2C,
                            elements: [{ elementType: NT_ELEMENT_TYPE.Text, textElement: { content: '无头像无昵称' } }],
                        },
                    ],
                }
            },
        },
        ntFileApi: {
            async getImageUrl(orig: string) {
                return orig
            },
            async getRKey() {
                return { privateRKey: '', groupRKey: '', expiredTime: 0 }
            },
        },
        on: () => () => {},
    }

    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { storageType: 'sqlite' } as any,
        dataDir: tmpDir,
    })

    try {
        await adapter.start()
        const msgs: any[] = await new Promise((r) => (adapter as any).getForwardMsg('res-avatar', '', r))
        assert.equal(msgs.length, 3)

        assert.equal(msgs[0].username, '甲群友')
        assert.equal(msgs[0].head_img, 'https://thirdqq.qlogo.cn/ek_qqapp/avatar_a/100')

        assert.equal(msgs[1].username, '乙私聊')
        assert.equal(msgs[1].head_img, 'https://thirdqq.qlogo.cn/ek_qqapp/avatar_b/100')

        assert.equal(msgs[2].username, 'QQ用户')
        assert.equal(msgs[2].head_img, undefined)

        assert.deepEqual(friendLookupCalls, [])
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('llbotNtAdapter refreshes private image-as-file URLs across incoming, renewMessage, getMsgNewURL, and getPrivateFileUrl', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-priv-img-file-'))
    const listeners = new Map<string, Array<(...args: any[]) => any>>()
    const events: Array<{ name: string; args: any[] }> = []
    let singleMsgMode: 'ok' | 'empty' | 'throw' = 'ok'
    let fileUrlSeq = 0
    let failAllFileUrls = false
    let port = 0

    const getFreePort = () =>
        new Promise<number>((resolve, reject) => {
            const s = net.createServer()
            s.once('error', reject)
            s.listen(0, '127.0.0.1', () => {
                const addr = s.address() as net.AddressInfo
                s.close(() => resolve(addr.port))
            })
        })

    const peerUin = 30001
    const peerUid = 'u_30001'
    const selfUin = 10001
    const selfUid = 'u_self'
    const fileUuid = 'pf-img-uuid-1'
    const bareUuid = 'pf-bare-uuid-2'
    const msgSeq = 701
    const msgId = encodePrivateMessageId(peerUin, msgSeq, 0, true)

    const sampleFileMsg = {
        msgId: '9001',
        msgSeq,
        msgRandom: 123,
        msgTime: 1700007001,
        senderUid: selfUid,
        senderUin: selfUin,
        peerUid,
        peerUin,
        sendNickName: 'Bot',
        peerName: 'Alice',
        chatType: NT_CHAT_TYPE.C2C,
        elements: [
            {
                elementType: NT_ELEMENT_TYPE.File,
                fileElement: {
                    fileUuid,
                    fileName: 'photo.png',
                    fileSize: 2048,
                },
            },
        ],
    }

    const ctx: LlbotNtContext = {
        qqProtocol: { selfInfo: { uin: selfUin, uid: selfUid, nick: 'Bot' } },
        app: {
            async sendMessage() {
                throw new Error('unexpected sendMessage')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
            async getFileCacheById(id: string) {
                if (id === bareUuid) return [{ fileUuid: bareUuid, fileName: 'bare.png', peerUid }]
                return []
            },
        },
        ntUserApi: {
            async getUidByUin(targetUin: number) {
                return `u_${targetUin}`
            },
        },
        ntFriendApi: {
            async getFriends() {
                return { friends: [{ uin: peerUin, uid: peerUid, nick: 'Alice' }], categories: [] }
            },
            async isFriend() {
                return true
            },
        },
        ntGroupApi: {
            async getGroups() {
                return []
            },
        },
        ntMsgApi: {
            async getSingleMsg() {
                if (singleMsgMode === 'throw') throw new Error('window exceeded')
                if (singleMsgMode === 'empty') return { msgList: [] }
                return { msgList: [sampleFileMsg] }
            },
        },
        ntFileApi: {
            async getFileUrl(fid: string, isGroup: boolean, receiverUid: string) {
                assert.equal(isGroup, false)
                if (failAllFileUrls) {
                    return { retCode: -1, url: '' }
                }
                // 模拟自己发出的私聊文件：传 selfUid 失败，回退传 peerUid 才能取回有效链接
                if (receiverUid === selfUid) {
                    return { retCode: 0, url: 'https:///ftn_handler//' }
                }
                fileUrlSeq += 1
                return {
                    retCode: 0,
                    url: `https://example.com/ftn_handler/tok${fileUrlSeq}_${fid}_${receiverUid}/?fname=${fid === fileUuid ? 'photo.png' : ''}`,
                }
            },
            async getRKey() {
                return { privateRKey: '', groupRKey: '', expiredTime: 0 }
            },
        },
        on(event: string, listener: (...args: any[]) => any) {
            const list = listeners.get(event) || []
            list.push(listener)
            listeners.set(event, list)
            return () => {
                const cur = listeners.get(event) || []
                listeners.set(
                    event,
                    cur.filter((fn) => fn !== listener),
                )
            }
        },
    }

    const emit = async (event: string, payload: any) => {
        for (const fn of listeners.get(event) || []) {
            await fn(payload)
        }
    }

    const waitForEvent = (predicate: (e: { name: string; args: any[] }) => boolean, label: string) =>
        new Promise<{ name: string; args: any[] }>((resolve, reject) => {
            const existing = events.find(predicate)
            if (existing) return resolve(existing)
            const started = Date.now()
            const timer = setInterval(() => {
                const hit = events.find(predicate)
                if (hit) {
                    clearInterval(timer)
                    resolve(hit)
                } else if (Date.now() - started > 4000) {
                    clearInterval(timer)
                    reject(new Error(`timeout waiting for ${label}`))
                }
            }, 20)
        })

    let serverHandle: Awaited<ReturnType<typeof startBridgeServer>> | null = null
    let ws: WebSocket | null = null
    const adapter = createLlbotNtAdapter({
        ctx,
        loginForm: { ...emptyLoginForm, storageType: 'sqlite' },
        dataDir: tmpDir,
    })

    try {
        port = await getFreePort()
        const privKey = ed.utils.randomPrivateKey()
        const pubKeyHex = Buffer.from(await ed.getPublicKey(privKey)).toString('hex')
        configureBridge({
            pubKey: pubKeyHex,
            host: '127.0.0.1',
            port,
            autoSyncNotificationSettings: false,
        })
        await adapter.start()
        serverHandle = await startBridgeServer(adapter as any, { managedLogin: true })

        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout waiting for auth')), 5000)
            ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`)
            ws.on('error', reject)
            ws.on('message', async (raw) => {
                const msg = raw.toString()
                if (msg.startsWith('0')) {
                    ws!.send('40')
                } else if (msg.startsWith('42["requireAuth"')) {
                    const [, salt] = JSON.parse(msg.slice(2))
                    const sig = Buffer.from(await ed.sign(salt, privKey)).toString('hex')
                    ws!.send(`42${JSON.stringify(['auth', sig, 'main', true])}`)
                } else if (msg.startsWith('42[')) {
                    const [name, ...args] = JSON.parse(msg.slice(2))
                    events.push({ name, args })
                    if (name === 'setAllRooms') {
                        clearTimeout(timer)
                        resolve()
                    }
                }
            })
        })

        // 1. 接收自己发出的私聊图片文件：fid 带 roomId| 前缀，且回退 peerUid 拿到有效 URL
        await emit('nt/message-sent', { message: sampleFileMsg })
        const stored1 = await (adapter as any).storage!.getMessage(peerUin, msgId)
        assert.ok(stored1)
        assert.equal(stored1.file?.type, 'image/png')
        assert.equal(stored1.file?.fid, `${peerUin}|${fileUuid}`)
        const url1 = `https://example.com/ftn_handler/tok1_${fileUuid}_${peerUid}/?fname=photo.png`
        assert.equal(stored1.file?.url, url1)

        // 2. renewMessage（getSingleMsg 成功）应传入 isHistory=false 并刷新出新 URL，不再清空
        events.length = 0
        await adapter.renewMessage(peerUin, msgId, stored1)
        const stored2 = await (adapter as any).storage!.getMessage(peerUin, msgId)
        const url2 = `https://example.com/ftn_handler/tok2_${fileUuid}_${peerUid}/?fname=photo.png`
        assert.equal(stored2.file?.url, url2)
        const renewEv2 = await waitForEvent(
            (e) => e.name === 'renewMessage' && e.args[0]?.messageId === msgId,
            'renewMessage',
        )
        assert.equal(renewEv2.args[0].message.file?.url, url2)

        // 3. renewMessage（getSingleMsg 抛错/超窗）应回退存储用 fid 刷新 image/png 文件
        events.length = 0
        singleMsgMode = 'throw'
        await adapter.renewMessage(peerUin, msgId, stored2)
        const stored3 = await (adapter as any).storage!.getMessage(peerUin, msgId)
        const url3 = `https://example.com/ftn_handler/tok3_${fileUuid}_${peerUid}/?fname=photo.png`
        assert.equal(stored3.file?.url, url3)

        // 4. getSingleMsg 成功但 getFileUrl 全部失败：保留原有 url，不抹空并提示错误
        events.length = 0
        singleMsgMode = 'ok'
        failAllFileUrls = true
        await adapter.renewMessage(peerUin, msgId, stored3)
        const stored4 = await (adapter as any).storage!.getMessage(peerUin, msgId)
        assert.equal(stored4.file?.url, url3)
        await waitForEvent((e) => e.name === 'messageError', 'messageError')

        // 5. getMsgNewURL 在存储回退时优先刷新带 fid 的 image/png 文件，而非原样返回过期 ftn_handler URL
        singleMsgMode = 'empty'
        failAllFileUrls = false
        const refreshedNewUrl = await new Promise<string>((r) => adapter.getMsgNewURL(msgId, r))
        const url4 = `https://example.com/ftn_handler/tok4_${fileUuid}_${peerUid}/?fname=photo.png`
        assert.equal(refreshedNewUrl, url4)

        // 6. getPrivateFileUrl 对裸 fileUuid 通过 getFileCacheById 回退 peerUid 取链
        const bareUrl = await new Promise<string>((r) => adapter.getPrivateFileUrl(bareUuid, r))
        assert.equal(bareUrl, `https://example.com/ftn_handler/tok5_${bareUuid}_${peerUid}/?fname=`)
    } finally {
        ws?.close()
        await serverHandle?.close?.().catch(() => {})
        await adapter.stop().catch(() => {})
        resetBridgeConfig()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})
