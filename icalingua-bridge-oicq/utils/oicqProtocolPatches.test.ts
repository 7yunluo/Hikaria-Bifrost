import assert from 'node:assert/strict'
import test from 'node:test'
import './oicqProtocolPatches'
import {
    QR_TRANS_EMP_COMPAT_SUBID,
    applyNtImageSummary,
    classifyNotOnlineFile,
    cloneProtoFields,
    enrichParsedImageMessage,
    formatFileReceiptNotice,
    normalizeImageSummary,
    recoverParsedReplyMessage,
    resolveQrTransEmpSubid,
} from './oicqProtocolPatches'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { pb } = require('oicq-icalingua-plus-plus')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const parserMod = require('oicq-icalingua-plus-plus/lib/message/parser')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Builder } = require('oicq-icalingua-plus-plus/lib/message/builder')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ImageBuilder } = require('oicq-icalingua-plus-plus/lib/message/image')
import { oicqToMilkySegment } from './milkySegmentConverter'
import createProcessMessage from './processMessage'

test('classifyNotOnlineFile distinguishes normal sends from received/refused receipts', () => {
    const normal = pb.decode(
        pb.encode({
            1: 0,
            3: Buffer.from('/uuid-normal'),
            4: Buffer.alloc(16, 1),
            5: 'video.mp4',
            6: 12345,
            9: 1,
            12: 0,
        }),
    )
    assert.equal(classifyNotOnlineFile(normal), null)

    const receivedSubcmd2 = pb.decode(
        pb.encode({
            1: 1,
            3: Buffer.from('/uuid-rec-2'),
            5: 'Screenrecorder-2026-12-02-16-38-24-147.mp4',
            6: 3742890,
            9: 2,
            12: 0,
        }),
    )
    assert.deepEqual(classifyNotOnlineFile(receivedSubcmd2), {
        kind: 'received',
        fileName: 'Screenrecorder-2026-12-02-16-38-24-147.mp4',
        fileid: '/uuid-rec-2',
        subcmd: 2,
        downloadFlag: 0,
    })

    const receivedDownloadFlag2 = pb.decode(
        pb.encode({
            1: 0,
            3: Buffer.from('/uuid-rec-flag2'),
            5: 'doc.pdf',
            9: 1,
            12: 2,
        }),
    )
    assert.deepEqual(classifyNotOnlineFile(receivedDownloadFlag2), {
        kind: 'received',
        fileName: 'doc.pdf',
        fileid: '/uuid-rec-flag2',
        subcmd: 1,
        downloadFlag: 2,
    })

    const refusedSubcmd3 = pb.decode(
        pb.encode({
            1: 1,
            3: Buffer.from('/uuid-refuse'),
            5: 'secret.zip',
            9: 3,
            12: 0,
        }),
    )
    assert.deepEqual(classifyNotOnlineFile(refusedSubcmd3), {
        kind: 'refused',
        fileName: 'secret.zip',
        fileid: '/uuid-refuse',
        subcmd: 3,
        downloadFlag: 0,
    })
})

test('formatFileReceiptNotice formats peer and self receipt texts', () => {
    assert.equal(
        formatFileReceiptNotice('received', 'Screenrecorder-2026-12-02-16-38-24-147.mp4', false),
        '对方已成功接收文件"Screenrecorder-2026-12-02-16-38-24-147.mp4"',
    )
    assert.equal(formatFileReceiptNotice('received', '', false), '对方已成功接收文件')
    assert.equal(formatFileReceiptNotice('received', 'a.mp4', true), '已成功接收文件"a.mp4"')
    assert.equal(formatFileReceiptNotice('refused', 'a.mp4', false), '对方已拒绝接收文件"a.mp4"')
    assert.equal(formatFileReceiptNotice('refused', '', true), '已拒绝接收文件')
})

test('patched parseC2CMsg parses 529/4 receipts cleanly in both NT and legacy push packets', async () => {
    const fakeClient: any = {
        uin: 100001,
        config: { brief: true },
        fl: new Map([[731766106, { user_id: 731766106, nickname: '金蛋', remark: '金蛋' }]]),
        sl: new Map(),
        sendUni: async () => {
            throw new Error('must not call getC2CFileUrl for receipts')
        },
        getStrangerInfo: async () => ({ data: null }),
    }

    const legacyMsg = pb.decode(
        pb.encode({
            1: { 1: 731766106, 2: 100001, 3: 529, 4: 4, 5: 123, 6: 1764664736, 7: 72057594037927936n },
            2: { 9: 999888 },
            3: {
                2: {
                    1: {
                        1: 1,
                        3: Buffer.from('/uuid-123'),
                        5: 'Screenrecorder-2026-12-02-16-38-24-147.mp4',
                        9: 2,
                        12: 2,
                    },
                },
            },
        }),
    )
    const legacyParsed = await parserMod.parseC2CMsg.call(fakeClient, legacyMsg, true, false)
    assert.equal(legacyParsed.user_id, 731766106)
    assert.equal(legacyParsed.sub_type, 'friend')
    assert.equal(legacyParsed.raw_message, '对方已成功接收文件"Screenrecorder-2026-12-02-16-38-24-147.mp4"')
    assert.deepEqual(legacyParsed.message, [
        {
            type: 'file_receipt',
            data: {
                action: 'received',
                name: 'Screenrecorder-2026-12-02-16-38-24-147.mp4',
                fileid: '/uuid-123',
                subcmd: 2,
                downloadFlag: 2,
                text: '对方已成功接收文件"Screenrecorder-2026-12-02-16-38-24-147.mp4"',
            },
        },
    ])

    const ntMsg = pb.decode(
        pb.encode({
            1: { 1: 731766106, 5: 100001 },
            2: { 1: 529, 3: 4, 5: 456, 6: 1764664737, 8: 777666, 12: 72057594037927937n },
            3: {
                2: {
                    1: {
                        1: 1,
                        3: Buffer.from('/uuid-nt'),
                        5: 'refused.pdf',
                        9: 3,
                    },
                },
            },
        }),
    )
    const ntParsed = await parserMod.parseC2CMsg.call(fakeClient, ntMsg, true, true)
    assert.equal(ntParsed.message[0].type, 'file_receipt')
    assert.equal(ntParsed.message[0].data.action, 'refused')
    assert.equal(ntParsed.raw_message, '对方已拒绝接收文件"refused.pdf"')
})

test('patched Builder.buildVideoElem embeds NT CommonElem(48, 11|21) without legacy elem 19', async () => {
    const fakeClient: any = {
        uin: 100001,
        config: { useNT: true },
        fl: new Map([[731766106, { user_id: 731766106, uid: 'u_abc' }]]),
        sl: new Map(),
        gml: new Map(),
        uin2uid_map: new Map(),
        logger: { warn: () => {}, debug: () => {}, info: () => {}, error: () => {} },
    }
    const rawMsgInfo = Buffer.from([0x0a, 0x02, 0x08, 0x01])

    const c2cBuilder = new Builder(fakeClient, 731766106, 0)
    await c2cBuilder.buildVideoElem({ file: 'protobuf://dummy', ntMsgInfo: rawMsgInfo })
    assert.equal(c2cBuilder.elems2.length, 1)
    assert.deepEqual(c2cBuilder.elems2[0], [{ 53: { 1: 48, 2: rawMsgInfo, 3: 11 } }])

    const grpBuilder = new Builder(fakeClient, 888999, 1)
    await grpBuilder.buildVideoElem({ file: 'protobuf://dummy', ntMsgInfo: rawMsgInfo })
    assert.equal(grpBuilder.elems2.length, 1)
    assert.deepEqual(grpBuilder.elems2[0], [{ 53: { 1: 48, 2: rawMsgInfo, 3: 21 } }])
})

test('normalizeImageSummary trims, flattens newlines, caps length, and drops blanks', () => {
    assert.equal(normalizeImageSummary(undefined), undefined)
    assert.equal(normalizeImageSummary(null), undefined)
    assert.equal(normalizeImageSummary('   \r\n  '), undefined)
    assert.equal(normalizeImageSummary('  [外显]\r\n测试  '), '[外显] 测试')
    const over = 'a'.repeat(80)
    assert.equal(normalizeImageSummary(over)?.length, 60)
})

test('patched ImageBuilder.setNested writes legacy C2C/group summary tags only when present', async () => {
    const fakeClient: any = {
        uin: 100001,
        config: { useNTImage: false },
        logger: { warn: () => {}, debug: () => {}, info: () => {}, error: () => {} },
    }
    const png1x1 = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
    )

    const c2cBuilder = new ImageBuilder(fakeClient, true, 731766106)
    await c2cBuilder.buildNested({ file: png1x1, type: 'face', summary: ' [自定义表情] ' })
    assert.equal(c2cBuilder.nested[29][1], 1)
    assert.equal(c2cBuilder.nested[29][8], '[自定义表情]')

    const grpBuilder = new ImageBuilder(fakeClient, false, 888999)
    await grpBuilder.buildNested({ file: png1x1, type: 'image', summary: '自定义图片' })
    assert.equal(grpBuilder.nested[34][1], 0)
    assert.equal(grpBuilder.nested[34][9], '自定义图片')

    const plainBuilder = new ImageBuilder(fakeClient, false, 888999)
    await plainBuilder.buildNested({ file: png1x1, type: 'image', summary: '   ' })
    assert.equal(plainBuilder.nested[34][9], undefined)
})

test('applyNtImageSummary clones Proto ExtBizInfo and preserves server fields after pb round-trip', () => {
    const rawExtBizInfo = pb.decode(
        pb.encode({
            1: {
                1: 0,
                11: {
                    1: 0,
                    30: '/download?appid=1406&fileid=abc',
                },
                12: {
                    1: 0,
                    30: '/download?appid=1407&fileid=xyz',
                },
                1001: 1,
                1002: 1,
                1003: 'old-fid',
            },
        }),
    )

    const updatedC2c = applyNtImageSummary(rawExtBizInfo, '[C2C外显]', true, false)
    const encodedC2c = pb.encode(updatedC2c)
    const decodedC2c = pb.decode(Buffer.from(encodedC2c))
    assert.equal(String(decodedC2c[1][2]), '[C2C外显]')
    assert.equal(String(decodedC2c[1][11][8]), '[C2C外显]')
    assert.equal(String(decodedC2c[1][11][30]), '/download?appid=1406&fileid=abc')
    assert.equal(decodedC2c[1][1001], 1)
    assert.equal(String(decodedC2c[1][1003]), 'old-fid')

    const updatedGrp = applyNtImageSummary(rawExtBizInfo, '[群图外显]', false, true)
    const decodedGrp = pb.decode(Buffer.from(pb.encode(updatedGrp)))
    assert.equal(String(decodedGrp[1][2]), '[群图外显]')
    assert.equal(String(decodedGrp[1][12][9]), '[群图外显]')
    assert.equal(String(decodedGrp[1][12][30]), '/download?appid=1407&fileid=xyz')
    assert.deepEqual(Object.keys(cloneProtoFields(rawExtBizInfo)), ['1'])
})

test('patched parseC2CMsg / parseGroupMsg and enrichParsedImageMessage read custom summary into data.prompt', async () => {
    const ntRawElems = [
        pb.decode(
            pb.encode({
                53: {
                    1: 48,
                    2: {
                        2: {
                            1: {
                                1: 1,
                                2: '[NT外显]',
                                12: { 1: 1, 9: '[NT外显]', 30: '/download?a=1' },
                            },
                        },
                    },
                    3: 20,
                },
            }),
        ),
    ]
    const ntParsedMsg: any[] = [{ type: 'image', data: { file: 'abc', url: 'https://gchat.qpic.cn/a' } }]
    enrichParsedImageMessage(ntRawElems, ntParsedMsg)
    assert.equal(ntParsedMsg[0].data.prompt, '[NT外显]')

    const legacyRawElems = [
        pb.decode(
            pb.encode({
                4: { 29: { 1: 1, 8: '[私聊传统外显]' } },
            }),
        ),
        pb.decode(
            pb.encode({
                8: { 34: { 1: 0, 9: '[群聊传统外显]' } },
            }),
        ),
    ]
    const legacyParsedMsg: any[] = [
        { type: 'image', data: { file: 'a', url: 'https://gchat.qpic.cn/1' } },
        { type: 'image', data: { file: 'b', url: 'https://gchat.qpic.cn/2' } },
    ]
    enrichParsedImageMessage(legacyRawElems, legacyParsedMsg)
    assert.equal(legacyParsedMsg[0].data.prompt, '[私聊传统外显]')
    assert.equal(legacyParsedMsg[1].data.prompt, '[群聊传统外显]')

    const fakeClient: any = {
        uin: 100001,
        config: { brief: true },
        fl: new Map([[731766106, { user_id: 731766106, nickname: '金蛋', remark: '金蛋' }]]),
        sl: new Map(),
        gml: new Map([[888999, new Map([[731766106, { user_id: 731766106, nickname: '金蛋' }]])]]),
        gl: new Map([[888999, { group_id: 888999, group_name: '测试群' }]]),
        msgExists: () => false,
        getGroupInfo: async () => {},
        getGroupMemberInfo: async () => ({ data: null }),
        getStrangerInfo: async () => ({ data: null }),
        sendUni: async () => pb.encode({ 3: { 11: '/gchatpic_new/0/0-0-0123456789ABCDEF0123456789ABCDEF/0' } }),
    }
    const c2cImgMsg = pb.decode(
        pb.encode({
            1: { 1: 731766106, 2: 100001, 3: 166, 4: 0, 5: 123, 6: 1764664736, 7: 72057594037927936n },
            2: { 9: 999888 },
            3: {
                1: {
                    1: { 2: 1764664736, 9: 'font' },
                    2: [
                        {
                            4: {
                                1: 'test.jpg',
                                2: 123,
                                5: 1000,
                                7: Buffer.from('0123456789abcdef0123456789abcdef', 'hex'),
                                8: 10,
                                9: 10,
                                15: '/gchatpic_new/0/0-0-0123456789ABCDEF0123456789ABCDEF/0',
                                29: { 1: 0, 8: '[C2C外显测试]', 30: '/download?appid=1406&fileid=abc' },
                            },
                        },
                    ],
                },
            },
        }),
    )
    const c2cParsed = await parserMod.parseC2CMsg.call(fakeClient, c2cImgMsg, false, false)
    assert.equal(c2cParsed.message[0].data.prompt, '[C2C外显测试]')
})

test('oicqToMilkySegment preserves image summary and sub_type', () => {
    const seg = oicqToMilkySegment({
        type: 'image',
        data: {
            file: 'https://example.com/a.png',
            type: 'face',
            summary: '自定义外显',
        } as any,
    })
    assert.deepEqual(seg, {
        type: 'image',
        data: {
            uri: 'https://example.com/a.png',
            sub_type: 'sticker',
            summary: '自定义外显',
        },
    })
})

test('enrichParsedImageMessage prioritizes NT prompts when compat elem[8] coexists and processMessage persists summary', async () => {
    const mixedRawElems = [
        pb.decode(
            pb.encode({
                8: { 34: { 1: 0 } },
            }),
        ),
        pb.decode(
            pb.encode({
                53: {
                    1: 48,
                    2: {
                        2: {
                            1: {
                                1: 0,
                                2: '我是小猫',
                                12: { 1: 0, 9: '我是小猫' },
                            },
                        },
                    },
                    3: 20,
                },
            }),
        ),
    ]
    const mixedParsedMsg: any[] = [{ type: 'image', data: { file: 'abc', url: 'https://gchat.qpic.cn/a' } }]
    enrichParsedImageMessage(mixedRawElems, mixedParsedMsg)
    assert.equal(mixedParsedMsg[0].data.prompt, '我是小猫')

    const processMessage = createProcessMessage({} as any)
    const msg: any = { content: '', files: [] }
    const lastMessage: any = { content: '' }
    await processMessage(
        [
            {
                type: 'image',
                data: {
                    file: 'abc.jpg',
                    url: 'https://gchat.qpic.cn/a.jpg',
                    prompt: '我是小猫',
                } as any,
            },
        ],
        msg,
        lastMessage,
    )
    assert.equal(lastMessage.content, '我是小猫')
    assert.equal(msg.file.summary, '我是小猫')
    assert.equal(msg.files[0].summary, '我是小猫')
})

test('resolveQrTransEmpSubid preserves qqlite/qq subids and maps mobileqq/tim to compat subid', () => {
    assert.equal(resolveQrTransEmpSubid({ id: 'com.tencent.qqlite', subid: 537243416 }), 537243416)
    assert.equal(resolveQrTransEmpSubid({ id: 'com.tencent.qq', subid: 537128930 }), 537128930)
    assert.equal(resolveQrTransEmpSubid({ id: 'com.tencent.mobileqq', subid: 537384534 }), QR_TRANS_EMP_COMPAT_SUBID)
    assert.equal(resolveQrTransEmpSubid({ id: 'com.tencent.mobileqq', subid: 537384495 }), QR_TRANS_EMP_COMPAT_SUBID)
    assert.equal(resolveQrTransEmpSubid({ id: 'com.tencent.mobileqq', subid: 537155074 }), QR_TRANS_EMP_COMPAT_SUBID)
    assert.equal(resolveQrTransEmpSubid({ id: 'com.tencent.tim', subid: 537150355 }), QR_TRANS_EMP_COMPAT_SUBID)
    assert.equal(resolveQrTransEmpSubid(null), QR_TRANS_EMP_COMPAT_SUBID)
})

test('patched _buildTransEmpPacket writes compat subid in SSO header without mutating client.apk', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { WtLogin } = require('oicq-icalingua-plus-plus/lib/wtlogin/wt')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const tea = require('oicq-icalingua-plus-plus/lib/algo/tea')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { BUF0, BUF16 } = require('oicq-icalingua-plus-plus/lib/common')

    let seenClientSubidInReserve = 0
    const fakeClient: any = {
        apk: { id: 'com.tencent.mobileqq', name: 'A9.3.50.x', subid: 537384534 },
        device: { android_id: Buffer.from('android-id') },
        sig: { _ksid: BUF0 },
        nextSeq: () => 42,
        buildSSOReserveField: async () => {
            seenClientSubidInReserve = fakeClient.apk.subid
            return BUF0
        },
    }
    const wt = new WtLogin(fakeClient)
    const pkt: Buffer = await wt._buildTransEmpPacket(
        0x31,
        Buffer.from('0001110000001000000072000000', 'hex'),
        BUF0,
        42,
    )
    assert.equal(seenClientSubidInReserve, 537384534)
    assert.equal(fakeClient.apk.subid, 537384534)
    assert.equal(wt.apk.subid, 537384534)
    assert.equal(Object.prototype.hasOwnProperty.call(wt, 'apk'), false)

    // Skip outerLen(4) + 0x0A(4) + encryptFlag(1) + tokenLen(4) + extra(1) + uinLen(4) + '0'(1) = 19 bytes
    const encrypted = pkt.subarray(19)
    const decrypted: Buffer = tea.decrypt(encrypted, BUF16)
    // Inside decrypted SSO frame: headLen(4) + seq(4) + subid1(4) + subid2(4)
    const subid1 = decrypted.readUInt32BE(8)
    const subid2 = decrypted.readUInt32BE(12)
    assert.equal(subid1, QR_TRANS_EMP_COMPAT_SUBID)
    assert.equal(subid2, QR_TRANS_EMP_COMPAT_SUBID)

    // Verify cleanup also happens when buildSSOReserveField throws
    fakeClient.buildSSOReserveField = async () => {
        throw new Error('boom')
    }
    await assert.rejects(
        () => wt._buildTransEmpPacket(0x31, Buffer.from('0001110000001000000072000000', 'hex'), BUF0, 43),
        /boom/,
    )
    assert.equal(fakeClient.apk.subid, 537384534)
    assert.equal(wt.apk.subid, 537384534)
    assert.equal(Object.prototype.hasOwnProperty.call(wt, 'apk'), false)
})

test('recoverParsedReplyMessage restores group self-reply when elem[8] omits msg_uid', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const {
        genGroupMessageId,
        genC2CMessageId,
        genRandom,
        parseGroupMessageId,
    } = require('oicq-icalingua-plus-plus/lib/common')

    const groupId = 123456789
    const selfSenderUin = 987654321
    const origSeq = 4201
    const origTime = 1766614320
    const canonicalOrigId = genGroupMessageId(groupId, selfSenderUin, origSeq, 112233, origTime)

    // Case 1: elem[8] has senderUid (Proto) but NO elem[8][3] (msg_uid), and getGroupMsgs fails
    const rawElemsMissingMsgUid = [
        pb.decode(
            pb.encode({
                45: {
                    1: [origSeq],
                    2: selfSenderUin,
                    3: origTime,
                    4: 1,
                    5: [{ 1: { 1: '我想招募一个 win11 24h2 玩家' } }],
                    8: { 6: 'u_self_sender_uid' },
                },
            }),
        ),
    ]
    const parsed: any = {
        message: [
            { type: 'at', data: { qq: selfSenderUin, text: '@广告位: 请看群公告加通知群' } },
            { type: 'text', data: { text: ' maimai' } },
        ],
        raw_message: '@广告位: 请看群公告加通知群 maimai',
    }
    const recovered = await recoverParsedReplyMessage(
        { uin: 100001, config: { brief: true }, uid2uin_map: new Map() },
        rawElemsMissingMsgUid,
        parsed,
        { gid: groupId, peerUid: selfSenderUin },
        {
            genGroupMessageId,
            genC2CMessageId,
            genRandom,
            getGroupMsgs: async () => {
                throw new Error('msg not exists')
            },
        },
    )
    assert.equal(recovered, true)
    assert.equal(parsed.message[0].type, 'reply')
    assert.equal(parsed.message[0].data.text, '我想招募一个 win11 24h2 玩家')
    assert.ok(parsed.raw_message.startsWith('[回复]'))
    const decodedReplyId = parseGroupMessageId(parsed.message[0].data.id)
    assert.equal(decodedReplyId.group_id, groupId)
    assert.equal(decodedReplyId.user_id, selfSenderUin)
    assert.equal(decodedReplyId.seq, origSeq)
    assert.equal(decodedReplyId.time, origTime)

    // End-to-end with processMessage: attaches canonical replyMessage and strips redundant self @mention
    const processMessage = createProcessMessage({
        getUin: () => 100001,
        getMessageFromStorage: async (_roomId: number, _msgId: string) => ({
            _id: canonicalOrigId,
            senderId: selfSenderUin,
            username: '广告位: 请看群公告加通知群',
            content: '我想招募一个 win11 24h2 玩家',
            files: [],
        }),
        getMsg: async () => ({ data: null }),
    } as any)
    const msg: any = { senderId: selfSenderUin, content: '', files: [] }
    const lastMessage: any = { content: '' }
    await processMessage(parsed.message, msg, lastMessage, -groupId)
    assert.equal(msg.replyMessage?._id, canonicalOrigId)
    assert.equal(msg.replyMessage?.senderId, selfSenderUin)
    assert.equal(msg.replyMessage?.content, '我想招募一个 win11 24h2 玩家')
    assert.equal(msg.content, 'maimai')
    assert.equal(lastMessage.content, 'maimai')

    // Case 2: elem[2] omitted, elem[8][6] is Proto object -> resolves from uid2uin_map string cache
    let rpcCalled = false
    const rawElemsUidOnly = [
        pb.decode(
            pb.encode({
                45: {
                    1: [origSeq],
                    3: origTime,
                    8: { 6: 'u_cached_member' },
                },
            }),
        ),
    ]
    const parsedUidOnly: any = { message: [{ type: 'text', data: { text: 'hello' } }], raw_message: 'hello' }
    const recoveredUidOnly = await recoverParsedReplyMessage(
        {
            uin: 100001,
            config: { brief: true },
            uid2uin_map: new Map([['u_cached_member', selfSenderUin]]),
        },
        rawElemsUidOnly,
        parsedUidOnly,
        { gid: groupId, peerUid: selfSenderUin },
        {
            genGroupMessageId,
            genC2CMessageId,
            genRandom,
            uid2uin: async () => {
                rpcCalled = true
                return 0
            },
            getGroupMsgs: async () => {
                throw new Error('unavailable')
            },
        },
    )
    assert.equal(recoveredUidOnly, true)
    assert.equal(rpcCalled, false)
    assert.equal(parseGroupMessageId(parsedUidOnly.message[0].data.id).user_id, selfSenderUin)

    // Case 3: No-op when reply segment already exists
    const alreadyHasReply = await recoverParsedReplyMessage(
        { uin: 100001, config: { brief: true } },
        rawElemsMissingMsgUid,
        parsed,
        { gid: groupId, peerUid: selfSenderUin },
        { genGroupMessageId, genC2CMessageId, genRandom },
    )
    assert.equal(alreadyHasReply, false)
    assert.equal(parsed.message.filter((s: any) => s.type === 'reply').length, 1)

    // Case 4: C2C reply without elem[8][3] uses elem[8][8] friendSequence fallback
    const rawC2CElems = [
        pb.decode(
            pb.encode({
                45: {
                    2: selfSenderUin,
                    3: origTime,
                    5: [{ 1: { 1: '私聊原消息' } }],
                    8: { 8: 7788 },
                },
            }),
        ),
    ]
    const parsedC2C: any = { message: [{ type: 'text', data: { text: 'ok' } }], raw_message: 'ok' }
    const recoveredC2C = await recoverParsedReplyMessage(
        { uin: 100001, config: { brief: true } },
        rawC2CElems,
        parsedC2C,
        { gid: 0, peerUid: selfSenderUin },
        { genGroupMessageId, genC2CMessageId, genRandom },
    )
    assert.equal(recoveredC2C, true)
    assert.equal(parsedC2C.message[0].type, 'reply')
    assert.equal(parsedC2C.message[0].data.text, '私聊原消息')
    assert.equal(Buffer.from(parsedC2C.message[0].data.id, 'base64').length, 17)
})

test('patched Client.prototype.em drops actionless 0x122 poke and internal.sso emits notice.friend.gray_tip', async () => {
    const { EventEmitter } = require('node:events')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Client } = require('oicq-icalingua-plus-plus/lib/client')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { NTMsgListener } = require('oicq-icalingua-plus-plus/lib/onlinepush')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { attachOicqGrayTipListener } = require('./oicqGrayTip')

    const fakeClient: any = Object.assign(new EventEmitter(), {
        uin: 100001,
        uid: 'u_self_uid_001',
        sync_finished: true,
        config: { useNT: true },
        fl: new Map([[731766106, { user_id: 731766106, nickname: '金蛋', remark: '金蛋', uid: 'u_peer_uid_731' }]]),
        sl: new Map(),
        uid2uin_map: new Map(),
        logger: { debug: () => {}, info: () => {}, warn: () => {} },
        writeUni: () => {},
        parseEventType: Client.prototype.parseEventType,
        em: Client.prototype.em,
    })
    attachOicqGrayTipListener(fakeClient)

    const pokes: any[] = []
    const grayTips: any[] = []
    fakeClient.on('notice.friend.poke', (ev: any) => pokes.push(ev))
    fakeClient.on('notice.friend.gray_tip', (ev: any) => grayTips.push(ev))

    // 1. Non-poke first-chat 0x122 gray tip with 2+ template params (previously produced "你undefined自己")
    const grayTipInner = pb.encode({
        1: 1,
        2: 1014,
        6: 2001,
        7: [
            { 1: 'type', 2: 'first_chat' },
            { 1: 'uin', 2: '731766106' },
        ],
        8: '<gtip align="center"><nor txt="你们已经是好友了，现在可以开始聊天了。"/></gtip>',
        10: 778899,
    })
    const ntGrayTipPayload = Buffer.from(
        pb.encode({
            1: {
                1: { 1: 731766106, 2: 'u_peer_uid_731', 5: 100001, 6: 'u_self_uid_001' },
                2: { 1: 528, 3: 0x122, 6: 1766701000 },
                3: { 2: grayTipInner },
            },
        }),
    )
    const ssoGrayTip = { cmd: 'trpc.msg.olpush.OlPushService.MsgPush', payload: ntGrayTipPayload, seq: 1 }
    await NTMsgListener.call(fakeClient, ssoGrayTip.payload, ssoGrayTip.seq, ssoGrayTip)
    fakeClient.emit('internal.sso', ssoGrayTip)
    await new Promise((resolve) => setImmediate(resolve))

    assert.equal(pokes.length, 0)
    assert.equal(grayTips.length, 1)
    assert.equal(grayTips[0].user_id, 731766106)
    assert.equal(grayTips[0].content, '你们已经是好友了，现在可以开始聊天了。')
    assert.equal(grayTips[0].tips_seq_id, '778899')

    // 2. Real friend poke 0x122 continues to emit notice.friend.poke once and never duplicates as gray_tip
    const pokeInner = pb.encode({
        1: 12,
        2: 1061,
        7: [
            { 1: 'uin_str1', 2: '731766106' },
            { 1: 'uin_str2', 2: '100001' },
            { 1: 'action_str', 2: '拍了拍' },
            { 1: 'suffix_str', 2: '的肩膀' },
        ],
    })
    const ntPokePayload = Buffer.from(
        pb.encode({
            1: {
                1: { 1: 731766106, 2: 'u_peer_uid_731', 5: 100001, 6: 'u_self_uid_001' },
                2: { 1: 528, 3: 0x122, 6: 1766701005 },
                3: { 2: pokeInner },
            },
        }),
    )
    const ssoPoke = { cmd: 'trpc.msg.olpush.OlPushService.MsgPush', payload: ntPokePayload, seq: 2 }
    await NTMsgListener.call(fakeClient, ssoPoke.payload, ssoPoke.seq, ssoPoke)
    fakeClient.emit('internal.sso', ssoPoke)
    await new Promise((resolve) => setImmediate(resolve))

    assert.equal(pokes.length, 1)
    assert.equal(pokes[0].action, '拍了拍')
    assert.equal(pokes[0].suffix, '的肩膀')
    assert.equal(grayTips.length, 1)

    // 3. Legacy JCE OnlinePush.ReqPush 528/0x122 path (useNT === false)
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { jce } = require('oicq-icalingua-plus-plus')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { onlinePushListener } = require('oicq-icalingua-plus-plus/lib/onlinepush')
    fakeClient.config.useNT = false
    const sub528Jce = jce.encode([
        0x122,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        Buffer.from(grayTipInner),
    ])
    const reqPushPayload = jce.encodeWrapper(
        {
            req: jce.encodeStruct([100001, 0, [[731766106, 0, 528, 0, 0, 1766701010, sub528Jce, 0, 0]], 12345]),
        },
        { req_id: 3, service: 'OnlinePush', method: 'SvcReqPushMsg' },
    )
    const ssoLegacy = { cmd: 'OnlinePush.ReqPush', payload: reqPushPayload, seq: 3 }
    onlinePushListener.call(fakeClient, ssoLegacy.payload, ssoLegacy.seq)
    fakeClient.emit('internal.sso', ssoLegacy)
    await new Promise((resolve) => setImmediate(resolve))

    assert.equal(pokes.length, 1)
    assert.equal(grayTips.length, 2)
    assert.equal(grayTips[1].user_id, 731766106)
    assert.equal(grayTips[1].content, '你们已经是好友了，现在可以开始聊天了。')
})
