import test from 'node:test'
import assert from 'node:assert/strict'
import createProcessMessage from './processMessage'
import {
    HIKARIA_MIRAI_MAX_JSON_BYTES,
    HIKARIA_MIRAI_PROTOCOL_VERSION,
    HIKARIA_MIRAI_SINGLE_SEGMENT_MAX_BYTES,
    OICQ_MIRAI_ELEM_FIELD,
    OICQ_MIRAI_MAGIC,
    buildHikariaMiraiSegment,
    buildHikariaMiraiSegments,
    extractMiraiSegmentsFromRawPb,
    parseHikariaMiraiJson,
    parseHikariaMiraiPayload,
} from './hikariaPrivateProtocol'
import { OICQ_MIRAI_FRAGMENT_MAX_BYTES, splitRichElemsIntoFragments } from './oicqProtocolPatches'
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

test('buildHikariaMiraiSegments compresses and chunks long markdown tables and processMessage reassembles them', async () => {
    const mediumTable = `喵～这就给您整一个轻松的小表格 🐾\n\n| 序号 | 项目 | 状态 | 预计耗时 | 备注 |\n| --- | --- | --- | --- | --- |\n| 1 | 泡一杯热牛奶 🥛 | 已完成 | 5 分钟 | 加糖更香 |\n| 2 | 整理今日待办 📝 | 进行中 | 15 分钟 | 三件小事 |\n| 3 | 给小猫梳毛 🐱 | 待开始 | 10 分钟 | 不然要掉毛啦 |\n| 4 | 晚间散步 🚶 | 待开始 | 30 分钟 | 记得穿外套 |\n| 5 | 睡前读书 📖 | 待开始 | 20 分钟 | 只读一章 |\n\n要不要保存成 \`.md\` 文件？`
    const mediumSegs = buildHikariaMiraiSegments({ v: 1, markdown: mediumTable })
    assert.equal(mediumSegs.length, 1)
    assert.ok(Buffer.byteLength(mediumSegs[0].data.data, 'utf8') <= HIKARIA_MIRAI_SINGLE_SEGMENT_MAX_BYTES)
    assert.deepEqual(parseHikariaMiraiJson(mediumSegs[0].data.data), { v: 1, markdown: mediumTable })

    const largeTable =
        mediumTable +
        '\n\n' +
        Array.from({ length: 12 }, (_, i) => `| Row${i} | **氨基酸 ${i}** | \`CODE-${i}\` | 说明文字第 ${i} 行 |`).join(
            '\n',
        )
    const largeSegs = buildHikariaMiraiSegments({ v: 1, markdown: largeTable })
    assert.ok(largeSegs.length >= 2)
    for (const seg of largeSegs) {
        assert.ok(Buffer.byteLength(seg.data.data, 'utf8') <= HIKARIA_MIRAI_SINGLE_SEGMENT_MAX_BYTES)
    }

    const processMessage = createProcessMessage({ getUin: () => 99999 } as any)
    const msg: Message = {
        _id: 'm-large',
        senderId: 10001,
        username: 'Alice',
        content: '',
        files: [],
    }
    const lastMessage = { content: '', username: 'Alice' }
    await processMessage(
        [{ type: 'text', data: { text: '表格纯文本回退' } }, ...(largeSegs as any[])],
        msg,
        lastMessage,
        762300446,
    )
    assert.equal(msg.content, '表格纯文本回退')
    assert.deepEqual(msg.mirai, {
        hikaria: {
            v: 1,
            markdown: largeTable,
        },
    })
})

test('splitRichElemsIntoFragments keeps every fragment within budget and preserves order', () => {
    const elems = [
        { id: 't1', size: 220 },
        { id: 't2', size: 240 },
        { id: 't3', size: 230 },
        { id: 'm1', size: 580 },
        { id: 'm2', size: 340 },
    ]
    const frags = splitRichElemsIntoFragments(elems, (e) => e.size, OICQ_MIRAI_FRAGMENT_MAX_BYTES)
    assert.equal(frags.length, 4)
    assert.deepEqual(
        frags.map((f) => f.map((e) => e.id)),
        [['t1', 't2'], ['t3'], ['m1'], ['m2']],
    )
    for (const frag of frags) {
        const sum = frag.reduce((acc, e) => acc + e.size, 0)
        assert.ok(sum <= OICQ_MIRAI_FRAGMENT_MAX_BYTES)
    }
})
