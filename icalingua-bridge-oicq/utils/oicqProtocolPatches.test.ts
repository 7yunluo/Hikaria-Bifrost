import assert from 'node:assert/strict'
import test from 'node:test'
import './oicqProtocolPatches'
import { classifyNotOnlineFile, formatFileReceiptNotice } from './oicqProtocolPatches'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { pb } = require('oicq-icalingua-plus-plus')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const parserMod = require('oicq-icalingua-plus-plus/lib/message/parser')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Builder } = require('oicq-icalingua-plus-plus/lib/message/builder')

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
