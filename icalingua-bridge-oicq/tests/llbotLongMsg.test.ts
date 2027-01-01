import assert from 'node:assert/strict'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import {
    NT_CMD_PB_SEND_MSG,
    NT_CMD_RECV_LONG_MSG,
    NT_CMD_SEND_LONG_MSG,
    NtLongMsgSendError,
    canSendElementsUseLongMsg,
    decodePbSendMsgResp,
    decodeRecvLongMsgRespPayload,
    decodeSendLongMsgRespResId,
    downloadNtLongMsgInnerMessage,
    encodeLongMsgRefPbElem,
    encodeMiraiPbElem,
    encodeSendLongMsgReq,
    estimateSendElementsTextBytes,
    extractInnerMessageBytesFromTransmit,
    extractLongMsgResIdFromRawPb,
    mergeExpandedLongMsg,
    sendNtLongMsg,
} from '../utils/llbotLongMsg'
import { buildHikariaMiraiSegment, extractMiraiSegmentsFromRawPb } from '../utils/hikariaPrivateProtocol'
import { NT_AT_TYPE, NT_CHAT_TYPE, NT_ELEMENT_TYPE, ntElementsToOicqSegments } from '../utils/ntSegmentConverter'
import {
    decodeRawPbFields,
    encodeBytesField,
    encodeMessageField,
    encodeStringField,
    encodeVarintField,
} from '../utils/oidbPbMini'
import createProcessMessage from '../utils/processMessage'

const wrapMsgElems = (elems: Buffer[]): Buffer =>
    encodeMessageField(3, [
        encodeMessageField(
            1,
            elems.map((el) => encodeBytesField(2, el)),
        ),
    ])

const buildRecvRespPb = (payload: Buffer): Buffer =>
    encodeMessageField(1, [encodeStringField(3, 'res-id'), encodeBytesField(4, payload)])

test('extractLongMsgResIdFromRawPb detects Elem 37 long_text_flag=1 and ignores forward cards', () => {
    const refMsg = wrapMsgElems([encodeLongMsgRefPbElem('RES_LONG_001')])
    assert.equal(extractLongMsgResIdFromRawPb(refMsg.toString('hex')), 'RES_LONG_001')

    // long_text_flag=0 不应命中
    const disabledRef = wrapMsgElems([
        encodeMessageField(37, [encodeVarintField(6, 0), encodeStringField(7, 'IGNORED')]),
    ])
    assert.equal(extractLongMsgResIdFromRawPb(disabledRef.toString('hex')), null)

    // 合并转发卡片（lightApp field 51）不应命中
    const forwardCard = wrapMsgElems([
        encodeMessageField(51, [encodeBytesField(1, Buffer.from('\x01{"app":"com.tencent.multimsg"}'))]),
    ])
    assert.equal(extractLongMsgResIdFromRawPb(forwardCard.toString('hex')), null)

    // 普通文本不应命中
    const plainText = wrapMsgElems([encodeMessageField(1, [encodeStringField(1, 'hello')])])
    assert.equal(extractLongMsgResIdFromRawPb(plainText.toString('hex')), null)
})

test('extractInnerMessageBytesFromTransmit supports field 1 msg and field 2 pbItemList', () => {
    const innerMsg = wrapMsgElems([encodeMessageField(1, [encodeStringField(1, 'long content')])])

    // 布局 1: PbMultiMsgTransmit.field1 (msg)
    const transmitField1 = gzipSync(encodeBytesField(1, innerMsg))
    const extracted1 = extractInnerMessageBytesFromTransmit(transmitField1)
    assert.ok(extracted1)
    assert.deepEqual(extracted1, innerMsg)

    // 布局 2: PbMultiMsgTransmit.field2 (pbItemList, 优先 MultiMsg)
    const otherMsg = wrapMsgElems([encodeMessageField(1, [encodeStringField(1, 'other')])])
    const transmitItems = gzipSync(
        Buffer.concat([
            encodeMessageField(2, [
                encodeStringField(1, 'OtherItem'),
                encodeMessageField(2, [encodeBytesField(1, otherMsg)]),
            ]),
            encodeMessageField(2, [
                encodeStringField(1, 'MultiMsg'),
                encodeMessageField(2, [encodeBytesField(1, innerMsg)]),
            ]),
        ]),
    )
    const extracted2 = extractInnerMessageBytesFromTransmit(transmitItems)
    assert.ok(extracted2)
    assert.deepEqual(extracted2, innerMsg)
})

test('downloadNtLongMsgInnerMessage falls back from acquireType 1 to 3', async () => {
    const acquireTypes: number[] = []
    const innerMsg = wrapMsgElems([encodeMessageField(1, [encodeStringField(1, 'via type 3')])])
    const gz = gzipSync(encodeBytesField(1, innerMsg))

    const result = await downloadNtLongMsgInnerMessage(
        async (cmd, pb) => {
            assert.equal(cmd, NT_CMD_RECV_LONG_MSG)
            const top = decodeRawPbFields(pb)
            const info = decodeRawPbFields(top.find((f) => f.fieldNo === 1)!.bytes!)
            const acquireType = Number(info.find((f) => f.fieldNo === 3)!.varint!)
            acquireTypes.push(acquireType)
            if (acquireType === 1) {
                return { cmd, pb: Buffer.alloc(0) }
            }
            return { cmd, pb: buildRecvRespPb(gz) }
        },
        'u_self',
        'RES_FALLBACK',
    )

    assert.deepEqual(acquireTypes, [1, 3])
    assert.ok(result)
    assert.deepEqual(result, innerMsg)
    assert.deepEqual(decodeRecvLongMsgRespPayload(buildRecvRespPb(gz)), gz)
})

test('mergeExpandedLongMsg preserves outer Reply, expands Markdown + Elem 31 mirai, and flows through processMessage', async () => {
    const miraiSeg = buildHikariaMiraiSegment({ markdown: '# 标题\n\n**加粗**内容' })!
    const innerPicMsgInfo = encodeMessageField(1, [
        encodeMessageField(1, [
            encodeMessageField(1, [encodeStringField(4, 'inner.png')]),
            encodeStringField(2, 'inner-pic-uuid'),
        ]),
    ])
    const innerMsg = wrapMsgElems([
        encodeMessageField(1, [encodeStringField(1, '标题\n加粗内容')]),
        encodeMessageField(53, [
            encodeVarintField(1, 48),
            encodeBytesField(2, innerPicMsgInfo),
            encodeVarintField(3, 20),
        ]),
        encodeMiraiPbElem(miraiSeg.data.data),
    ])

    const outerReplyElem = encodeMessageField(45, [
        encodeVarintField(1, 88),
        encodeVarintField(2, 20002),
        encodeVarintField(3, 1700000000),
        encodeMessageField(8, [encodeStringField(6, 'u_bob')]),
    ])
    const outerMsg = {
        msgId: '999',
        msgTime: 1700000100,
        msgSeq: 99,
        msgRandom: 123,
        senderUid: 'u_alice',
        senderUin: 10001,
        peerUid: '20001',
        peerUin: 20001,
        sendNickName: 'Alice',
        chatType: NT_CHAT_TYPE.Group,
        elements: [
            {
                elementType: NT_ELEMENT_TYPE.Reply,
                replyElement: {
                    replyMsgSeq: 88,
                    replyMsgTime: 1700000000,
                    senderUin: 20002,
                    senderUid: 'u_bob',
                    replyMsgClientSeq: 0,
                },
            },
        ],
        rawPb: wrapMsgElems([outerReplyElem, encodeLongMsgRefPbElem('RES_MERGED')]).toString('hex'),
    }

    const merged = mergeExpandedLongMsg(outerMsg, innerMsg)
    assert.equal(merged.elements[0].elementType, NT_ELEMENT_TYPE.Reply)
    assert.equal(merged.elements[1].elementType, NT_ELEMENT_TYPE.Text)
    assert.equal(merged.elements[2].elementType, NT_ELEMENT_TYPE.Pic)
    assert.deepEqual(extractMiraiSegmentsFromRawPb(merged.rawPb), [miraiSeg])

    const oicqElems = await ntElementsToOicqSegments(merged, {
        getImageUrl: async () => 'https://example.com/inner.png',
        getPttUrl: async () => '',
        getVideoUrl: async () => '',
        getReplySourceMessage: async () => null,
    })

    const processMessage = createProcessMessage({
        getUin: () => 10000,
        getMessageFromStorage: async () => null,
    } as any)
    const msg: any = { senderId: 10001, username: 'Alice', content: '', files: [] }
    const lastMessage: any = { content: '' }
    await processMessage(oicqElems, msg, lastMessage, -20001, true)

    assert.equal(msg.content, '标题\n加粗内容')
    assert.equal(msg.files[0]?.url, 'https://example.com/inner.png')
    assert.deepEqual(msg.mirai, { hikaria: { v: 1, markdown: '# 标题\n\n**加粗**内容' } })
})

test('ntElementsToOicqSegments keeps rawPb Elem 31 mirai when Markdown element exits early', async () => {
    const miraiSeg = buildHikariaMiraiSegment({ markdown: '**md**' })!
    const segs = await ntElementsToOicqSegments(
        {
            msgId: 'md-1',
            msgTime: 1700000000,
            msgSeq: 1,
            msgRandom: 2,
            senderUid: 'u_a',
            senderUin: 10001,
            peerUid: '20001',
            peerUin: 20001,
            sendNickName: 'Alice',
            chatType: NT_CHAT_TYPE.Group,
            elements: [
                {
                    elementType: NT_ELEMENT_TYPE.Markdown,
                    markdownElement: { content: 'plain md' },
                },
            ],
            rawPb: wrapMsgElems([encodeMiraiPbElem(miraiSeg.data.data)]).toString('hex'),
        },
        {
            getImageUrl: async () => '',
            getPttUrl: async () => '',
            getVideoUrl: async () => '',
        },
    )

    assert.equal(segs.length, 2)
    assert.equal(segs[0].type, 'markdown')
    assert.deepEqual(segs[1], miraiSeg)
})

test('sendNtLongMsg round-trips Text, Mention, Face, Pic, Reply and Elem 31 mirai', async () => {
    assert.equal(
        canSendElementsUseLongMsg([
            { elementType: NT_ELEMENT_TYPE.Text, textElement: { content: 'hi' } },
            { elementType: NT_ELEMENT_TYPE.Video, videoElement: {} },
        ]),
        false,
    )
    assert.equal(
        estimateSendElementsTextBytes([
            { elementType: NT_ELEMENT_TYPE.Text, textElement: { content: '你好' } },
            { elementType: NT_ELEMENT_TYPE.Text, textElement: { content: 'abc' } },
        ]),
        9,
    )

    const miraiSeg = buildHikariaMiraiSegment({ markdown: '## 标题' })!
    const uploadedPicInfo = encodeMessageField(1, [
        encodeMessageField(1, [
            encodeMessageField(1, [encodeStringField(4, 'up.png')]),
            encodeStringField(2, 'up-pic-uuid'),
        ]),
    ])
    const events: string[] = []
    let capturedTransmitGz: Buffer | undefined
    let capturedOuterSendPb: Buffer | undefined
    let preCachedResId = ''

    const res = await sendNtLongMsg({
        selfUin: 10000,
        selfUid: 'u_self',
        selfNick: 'Self',
        chatType: NT_CHAT_TYPE.Group,
        peerUid: '20001',
        peerUin: 20001,
        groupCode: 20001,
        miraiData: miraiSeg.data.data,
        random: 0x12345678,
        clientSequence: 54321,
        ntFileApi: {
            uploadGroupImage: async () => ({ msgInfo: uploadedPicInfo }),
            uploadPrivateImage: async () => ({ msgInfo: uploadedPicInfo }),
            uploadGroupPtt: async () => ({ msgInfo: Buffer.alloc(0) }),
            uploadPrivatePtt: async () => ({ msgInfo: Buffer.alloc(0) }),
        },
        onResIdReady: (resId, nodeBytes) => {
            events.push(`cache:${resId}`)
            preCachedResId = resId
            assert.ok(nodeBytes.length > 0)
        },
        sendPB: async (cmd, pb) => {
            events.push(`send:${cmd}`)
            if (cmd === NT_CMD_SEND_LONG_MSG) {
                const top = decodeRawPbFields(pb)
                const info = decodeRawPbFields(top.find((f) => f.fieldNo === 2)!.bytes!)
                assert.equal(Number(info.find((f) => f.fieldNo === 1)!.varint), 3)
                assert.equal(Number(info.find((f) => f.fieldNo === 3)!.varint), 20001)
                capturedTransmitGz = info.find((f) => f.fieldNo === 4)!.bytes!
                return {
                    cmd,
                    pb: encodeMessageField(2, [encodeStringField(3, 'RES_SENT_001')]),
                }
            }
            if (cmd === NT_CMD_PB_SEND_MSG) {
                capturedOuterSendPb = Buffer.from(pb)
                return {
                    cmd,
                    pb: Buffer.concat([
                        encodeVarintField(1, 0),
                        encodeVarintField(3, 1700001234),
                        encodeVarintField(11, 555),
                    ]),
                }
            }
            throw new Error(`unexpected cmd: ${cmd}`)
        },
        sendElements: [
            {
                elementType: NT_ELEMENT_TYPE.Reply,
                replyElement: {
                    replyMsgSeq: 500,
                    senderUin: 30003,
                    senderUid: 'u_other',
                    replyMsgTime: 1700000000,
                    replyMsgClientSeq: 0,
                },
            },
            {
                elementType: NT_ELEMENT_TYPE.Text,
                textElement: { content: '@Bob', atType: NT_AT_TYPE.One, atUin: 30003 },
            },
            {
                elementType: NT_ELEMENT_TYPE.Text,
                textElement: { content: ' 标题', atType: NT_AT_TYPE.Unknown, atUin: 0 },
            },
            { elementType: NT_ELEMENT_TYPE.Face, faceElement: { faceIndex: 14, faceType: 1, faceText: '' } },
            {
                elementType: NT_ELEMENT_TYPE.Pic,
                picElement: { sourcePath: '/tmp/a.png', picWidth: 10, picHeight: 10, summary: '', picSubType: 0 },
            },
        ],
    })

    // 确保 pre-cache 发生在 PbSendMsg 之前
    assert.deepEqual(events, [`send:${NT_CMD_SEND_LONG_MSG}`, 'cache:RES_SENT_001', `send:${NT_CMD_PB_SEND_MSG}`])
    assert.equal(preCachedResId, 'RES_SENT_001')
    assert.equal(res.sequence, 555)
    assert.equal(res.timestamp, 1700001234)
    assert.equal(res.resId, 'RES_SENT_001')

    // 解码上传载荷验证闭环
    assert.ok(capturedTransmitGz)
    const extracted = extractInnerMessageBytesFromTransmit(capturedTransmitGz!)
    assert.ok(extracted)
    assert.deepEqual(extractMiraiSegmentsFromRawPb(extracted!), [miraiSeg])

    // 外层 PbSendMsg 必须携带 Reply(field 45) 与 LongMsg ref(field 37)
    assert.ok(capturedOuterSendPb)
    assert.equal(extractLongMsgResIdFromRawPb(capturedOuterSendPb!), 'RES_SENT_001')

    // 验证 encodeSendLongMsgReq / decodeSendLongMsgRespResId 独立辅助函数
    const req = encodeSendLongMsgReq({
        selfUid: 'u_self',
        isGroup: false,
        transmitNodeBytes: extracted!,
    })
    const reqInfo = decodeRawPbFields(decodeRawPbFields(req).find((f) => f.fieldNo === 2)!.bytes!)
    assert.equal(Number(reqInfo.find((f) => f.fieldNo === 1)!.varint), 1)
    assert.equal(decodeSendLongMsgRespResId(encodeMessageField(2, [encodeStringField(3, 'RES_XYZ')])), 'RES_XYZ')
})

test('decodePbSendMsgResp decodes negative int32 resultCode properly', () => {
    // -10122 encoded as 64-bit two's complement varint
    const raw = Buffer.concat([encodeVarintField(1, -10122), encodeStringField(2, 'unsupported')])
    const decoded = decodePbSendMsgResp(raw)
    assert.equal(decoded.resultCode, -10122)
    assert.equal(decoded.errMsg, 'unsupported')

    const err = new NtLongMsgSendError(10, 'too long')
    assert.equal(err.resultCode, 10)
})
