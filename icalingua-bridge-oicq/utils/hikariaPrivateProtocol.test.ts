import test from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'zlib'
import createProcessMessage from './processMessage'
import {
    HIKARIA_MIRAI_MAX_JSON_BYTES,
    HIKARIA_MIRAI_PROTOCOL_VERSION,
    OICQ_MIRAI_ELEM_FIELD,
    OICQ_MIRAI_MAGIC,
    buildHikariaMiraiSegment,
    extractMiraiSegmentsFromRawPb,
    parseHikariaMiraiJson,
    parseHikariaMiraiPayload,
} from './hikariaPrivateProtocol'
import {
    buildCompressedLongMsgBody,
    buildLongMsgRefElem,
    extractLongMsgInnerElems,
    extractLongMsgResid,
    sendElemsAsLongMsg,
} from './oicqLongMsg'
import type Message from '@icalingua/types/Message'

const encodeVarint = (value: number | bigint): Buffer => {
    let v = BigInt(value)
    const bytes: number[] = []
    do {
        let byte = Number(v & 0x7fn)
        v >>= 7n
        if (v > 0n) byte |= 0x80
        bytes.push(byte)
    } while (v > 0n)
    return Buffer.from(bytes)
}

const pbFieldBytes = (fieldNo: number, payload: Buffer): Buffer =>
    Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(payload.length), payload])

const pbFieldVarint = (fieldNo: number, value: number | bigint): Buffer =>
    Buffer.concat([encodeVarint((fieldNo << 3) | 0), encodeVarint(value)])

test('buildHikariaMiraiSegment and parseHikariaMiraiPayload round-trip hikaria and hikari namespaces', () => {
    const seg = buildHikariaMiraiSegment({
        v: 1,
        markdown: '# 标题\n这是 **加粗**',
    })
    assert.ok(seg)
    assert.equal(seg.type, 'mirai')
    const decoded = JSON.parse(seg.data.data)
    assert.deepEqual(decoded, {
        hikaria: {
            v: HIKARIA_MIRAI_PROTOCOL_VERSION,
            markdown: '# 标题\n这是 **加粗**',
        },
    })

    assert.deepEqual(parseHikariaMiraiPayload(decoded), {
        v: 1,
        markdown: '# 标题\n这是 **加粗**',
    })

    // Receive-side compatibility for `hikari` / `Hikari` alias and legacy `z` deflateRaw payloads
    assert.deepEqual(parseHikariaMiraiJson('{"hikari":{"v":1,"markdown":"**hi**"}}'), {
        v: 1,
        markdown: '**hi**',
    })
    assert.deepEqual(parseHikariaMiraiJson('{"Hikari":{"markdown":"`ok`"}}'), {
        v: 1,
        markdown: '`ok`',
    })
    const compressed = zlib.deflateRawSync(Buffer.from('# 压缩测试\n**内容**', 'utf8')).toString('base64')
    assert.deepEqual(parseHikariaMiraiJson(JSON.stringify({ hikaria: { v: 1, z: compressed } })), {
        v: 1,
        markdown: '# 压缩测试\n**内容**',
    })

    // Rejects unknown, blank, malformed, or oversized payloads cleanly
    assert.equal(parseHikariaMiraiJson('not-json'), null)
    assert.equal(parseHikariaMiraiJson('{"other":true}'), null)
    assert.equal(parseHikariaMiraiJson('{"hikaria":{"v":1,"markdown":"   "}}'), null)
    assert.equal(buildHikariaMiraiSegment({ markdown: '   ' }), null)
    assert.equal(buildHikariaMiraiSegment({ markdown: 'a'.repeat(HIKARIA_MIRAI_MAX_JSON_BYTES + 200) }), null)
})

test('processMessage parses single and legacy chunked mirai.hikaria without leaking JSON into content', async () => {
    const processMessage = createProcessMessage({ getUin: () => 99999 } as any)
    const msg: Message = {
        _id: 'm1',
        senderId: 10001,
        username: 'Alice',
        content: '',
        files: [],
    }
    const lastMessage = { content: '', username: 'Alice' }
    const miraiSeg = buildHikariaMiraiSegment({
        v: 1,
        markdown: '# 公告\n请看 **重点**',
    })!

    await processMessage(
        [{ type: 'text', data: { text: '公告\n请看 重点' } }, miraiSeg as any],
        msg,
        lastMessage,
        -123456,
    )

    assert.equal(msg.content, '公告\n请看 重点')
    assert.equal(lastMessage.content, '公告\n请看 重点')
    assert.equal(msg.markdown, undefined)
    assert.deepEqual(msg.mirai, {
        hikaria: {
            v: 1,
            markdown: '# 公告\n请看 **重点**',
        },
    })

    // Receive-side compatibility for legacy chunked mirai segments
    const chunkedMd = '| A | B |\n| --- | --- |\n| 1 | **2** |'
    const zFull = zlib.deflateRawSync(Buffer.from(chunkedMd, 'utf8')).toString('base64')
    const mid = Math.ceil(zFull.length / 2)
    const msgChunked: Message = {
        _id: 'm-chunked',
        senderId: 10001,
        username: 'Alice',
        content: '',
        files: [],
    }
    await processMessage(
        [
            { type: 'text', data: { text: 'A | B' } },
            {
                type: 'mirai',
                data: { data: JSON.stringify({ hikaria: { v: 1, id: 'abc', i: 0, n: 2, z: zFull.slice(0, mid) } }) },
            } as any,
            {
                type: 'mirai',
                data: { data: JSON.stringify({ hikaria: { v: 1, id: 'abc', i: 1, n: 2, z: zFull.slice(mid) } }) },
            } as any,
        ],
        msgChunked,
        { content: '' },
        762300446,
    )
    assert.deepEqual(msgChunked.mirai, {
        hikaria: {
            v: 1,
            markdown: chunkedMd,
        },
    })

    // Unknown mirai JSON must never leak into content
    const msgUnknown: Message = {
        _id: 'm2',
        senderId: 10001,
        username: 'Alice',
        content: '',
        files: [],
    }
    await processMessage(
        [{ type: 'text', data: { text: '普通文本' } }, { type: 'mirai', data: { data: '{"foo":"bar"}' } } as any],
        msgUnknown,
        { content: '' },
        -123456,
    )
    assert.equal(msgUnknown.content, '普通文本')
    assert.equal(msgUnknown.mirai, null)
})

test('extractMiraiSegmentsFromRawPb decodes OICQ Elem 31 with mirai magic', () => {
    const json = JSON.stringify({ hikaria: { v: 1, markdown: '**from oicq**' } })
    const miraiSub = Buffer.concat([pbFieldBytes(2, Buffer.from(json, 'utf8')), pbFieldVarint(3, OICQ_MIRAI_MAGIC)])
    const wrongMagicSub = Buffer.concat([
        pbFieldBytes(2, Buffer.from('{"hikaria":{"markdown":"ignore"}}', 'utf8')),
        pbFieldVarint(3, 12345),
    ])
    const elem1 = pbFieldBytes(OICQ_MIRAI_ELEM_FIELD, miraiSub)
    const elem2 = pbFieldBytes(OICQ_MIRAI_ELEM_FIELD, wrongMagicSub)
    const richText = Buffer.concat([pbFieldBytes(2, elem1), pbFieldBytes(2, elem2)])
    const msgBody = pbFieldBytes(1, richText)
    const rawMsg = pbFieldBytes(3, msgBody)

    const extracted = extractMiraiSegmentsFromRawPb(rawMsg.toString('hex'))
    assert.equal(extracted.length, 1)
    assert.equal(extracted[0].type, 'mirai')
    assert.equal(extracted[0].data.data, json)
})

test('oicqLongMsg wraps elems into gzipped MultiMsg, extracts inner elems, and sends with flag=false', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pb = require('oicq-icalingua-plus-plus/lib/algo/pb')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const common = require('oicq-icalingua-plus-plus/lib/common')

    const refElem = buildLongMsgRefElem('resid-123')
    assert.equal(extractLongMsgResid([refElem]), 'resid-123')

    const innerElems = [
        { 1: { 1: '纯文本回退' } },
        { 31: { 2: '{"hikaria":{"v":1,"markdown":"**加粗**"}}', 3: OICQ_MIRAI_MAGIC } },
    ]
    const compressed = await buildCompressedLongMsgBody(pb, common, {
        selfUin: 762300446,
        selfNick: 'Tester',
        target: 734220204,
        targetUid: null,
        dm: false,
        innerElems,
    })
    const unzipped = zlib.gunzipSync(compressed)
    const extracted = extractLongMsgInnerElems(pb, unzipped)
    assert.ok(extracted && extracted.length === 2)
    assert.equal(String(extracted[0][1][1]), '纯文本回退')
    assert.equal(String(extracted[1][31][2]), '{"hikaria":{"v":1,"markdown":"**加粗**"}}')

    let sentRich: any = null
    let sentFlag: boolean | undefined
    let uploadedTarget = 0
    let uploadedDm: boolean | undefined
    const fakeReply = Buffer.from([1, 2, 3])
    const fakeBuilder = {
        type: 1,
        target: 734220204,
        reply: fakeReply,
        c: { uin: 762300446, nickname: 'Tester', uin2uid_map: new Map() },
    }
    const fakeMultiMod = {
        uploadMultiMsgNt: async function (target: number, _buf: Buffer, dm: boolean) {
            uploadedTarget = target
            uploadedDm = dm
            return 'nt-resid-xyz'
        },
        uploadMultiMsg: async function () {
            throw new Error('should not fall back')
        },
    }
    const res = await sendElemsAsLongMsg(
        fakeBuilder,
        pb,
        common,
        fakeMultiMod,
        [fakeReply, ...innerElems],
        async (rich: any, flag?: boolean) => {
            sentRich = rich
            sentFlag = flag
            return { result: 0, data: { message_id: 'ok-id' } }
        },
    )
    assert.deepEqual(res, { result: 0, data: { message_id: 'ok-id' } })
    assert.equal(uploadedTarget, 734220204)
    assert.equal(uploadedDm, false)
    assert.equal(sentFlag, false)
    assert.equal(sentRich[2].length, 2)
    assert.equal(sentRich[2][0], fakeReply)
    assert.deepEqual(sentRich[2][1], { 37: { 6: 1, 7: 'nt-resid-xyz' } })
})
