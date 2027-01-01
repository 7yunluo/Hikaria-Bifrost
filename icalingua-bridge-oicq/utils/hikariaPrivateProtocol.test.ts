import test from 'node:test'
import assert from 'node:assert/strict'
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

    // Receive-side compatibility for `hikari` / `Hikari` alias
    assert.deepEqual(parseHikariaMiraiJson('{"hikari":{"v":1,"markdown":"**hi**"}}'), {
        v: 1,
        markdown: '**hi**',
    })
    assert.deepEqual(parseHikariaMiraiJson('{"Hikari":{"markdown":"`ok`"}}'), {
        v: 1,
        markdown: '`ok`',
    })

    // Rejects unknown, blank, malformed, or oversized payloads cleanly
    assert.equal(parseHikariaMiraiJson('not-json'), null)
    assert.equal(parseHikariaMiraiJson('{"other":true}'), null)
    assert.equal(parseHikariaMiraiJson('{"hikaria":{"v":1,"markdown":"   "}}'), null)
    assert.equal(buildHikariaMiraiSegment({ markdown: '   ' }), null)
    assert.equal(buildHikariaMiraiSegment({ markdown: 'a'.repeat(HIKARIA_MIRAI_MAX_JSON_BYTES + 200) }), null)
})

test('processMessage parses mirai.hikaria without leaking JSON into content or breaking eqq', async () => {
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
