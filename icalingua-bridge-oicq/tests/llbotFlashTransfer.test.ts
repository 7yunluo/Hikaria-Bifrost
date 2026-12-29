import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import {
    applyFlashUploadV2,
    completeFlashFileV2,
    createFlashFileSetV2,
    addFlashFilesV2,
    sendFlashTransferNativeV2,
    submitFlashUploadV2,
    LlbotFlashTransferError,
    type SendPbFn,
} from '../utils/llbotFlashTransfer'
import {
    decodeOidbBase,
    decodeRawPbFields,
    encodeBytesField,
    encodeMessageField,
    encodeOidbBase,
    encodeStringField,
    encodeVarintField,
} from '../utils/oidbPbMini'
import { createLlbotNtAdapter, type LlbotNtContext } from '../adapters/llbotNtAdapter'
import registerSocketHandlers from '../handlers/registerSocketHandlers'
import { emptyLoginForm } from '../providers/configManager'

const fieldVarint = (buf: Buffer, no: number) => decodeRawPbFields(buf).find((f) => f.fieldNo === no)?.varint
const fieldBytes = (buf: Buffer, no: number) => decodeRawPbFields(buf).find((f) => f.fieldNo === no)?.bytes
const fieldStr = (buf: Buffer, no: number) => fieldBytes(buf, no)?.toString('utf8') ?? ''
const fieldAllBytes = (buf: Buffer, no: number) =>
    decodeRawPbFields(buf)
        .filter((f) => f.fieldNo === no && f.bytes)
        .map((f) => f.bytes!)

const sampleMd5 = '0123456789abcdef0123456789abcdef'
const sampleSha1 = '0123456789abcdef0123456789abcdef01234567'

const buildMediaHead = (seq: number, command: number, retCode = 0, retMsg = '') =>
    Buffer.concat([
        encodeMessageField(1, [encodeVarintField(1, seq), encodeVarintField(2, command)]),
        encodeVarintField(2, retCode),
        ...(retMsg ? [encodeStringField(3, retMsg)] : []),
    ])

test('llbotFlashTransfer executes full client upload v2 OIDB flow with batching and instant upload', async () => {
    const calls: Array<{ cmd: string; raw: Buffer; base: ReturnType<typeof decodeOidbBase>; isReserved?: bigint }> = []
    let applyCount = 0
    let completeErrCode = 0

    const sendPB: SendPbFn = async (cmd, pb) => {
        const raw = Buffer.from(pb)
        const base = decodeOidbBase(raw)
        const isReserved = fieldVarint(raw, 12)
        calls.push({ cmd, raw, base, isReserved })

        if (cmd === 'OidbSvcTrpcTcp.0x93cf_1') {
            assert.equal(isReserved, 1n)
            assert.equal(fieldVarint(base.body, 1), 1n)
            assert.equal(fieldVarint(base.body, 3), 14n)
            assert.equal(fieldVarint(base.body, 4), 86400n)
            const meta = fieldBytes(base.body, 2)!
            assert.equal(fieldStr(meta, 2), '测试闪传')
            assert.equal(fieldVarint(meta, 4), 205n)
            assert.equal(fieldVarint(meta, 5), 2050n)
            assert.equal(fieldVarint(meta, 16), 205n)
            const uploader = fieldBytes(meta, 10)!
            assert.equal(fieldStr(uploader, 1), '10000')
            assert.equal(fieldStr(uploader, 2), 'Tester')
            assert.equal(fieldStr(uploader, 3), 'u_self')
            // 确保带有 field 24，避免服务端 0x93db_1 报 100200
            assert.ok(fieldBytes(meta, 24))

            const rspBody = Buffer.concat([
                encodeStringField(1, 'task-001'),
                encodeStringField(2, '11111111-2222-3333-4444-555555555555'),
                encodeStringField(3, 'https://qfile.qq.com/q/abc'),
                encodeVarintField(4, 1800000000),
                encodeVarintField(5, 86400),
            ])
            return { cmd, pb: encodeOidbBase(0x93cf, 1, rspBody) }
        }

        if (cmd === 'OidbSvcTrpcTcp.0x93d0_1') {
            assert.equal(isReserved, 1n)
            const seq = Number(fieldVarint(base.body, 5) ?? 0n)
            const total = Number(fieldVarint(base.body, 6) ?? 0n)
            assert.equal(total, 2)
            const batchNodes = fieldAllBytes(base.body, 4)
            assert.equal(batchNodes.length, seq === 1 ? 200 : 5)

            const returnedNodes = batchNodes.map((node) => {
                const cliId = fieldStr(node, 2)
                return encodeMessageField(4, [
                    encodeStringField(1, '11111111-2222-3333-4444-555555555555'),
                    encodeStringField(2, cliId),
                    encodeMessageField(13, [encodeStringField(1, `phys-${cliId}`)]),
                    encodeStringField(15, `srv-${cliId}`),
                ])
            })
            const rspBody = Buffer.concat([
                encodeVarintField(1, seq),
                encodeStringField(2, 'task-001'),
                encodeStringField(3, '11111111-2222-3333-4444-555555555555'),
                ...returnedNodes,
            ])
            return { cmd, pb: encodeOidbBase(0x93d0, 1, rspBody) }
        }

        if (cmd === 'OidbSvcTrpcTcp.0x93db_1') {
            assert.equal(isReserved, 1n)
            assert.equal(fieldStr(base.body, 1), 'task-001')
            return { cmd, pb: encodeOidbBase(0x93db, 1, Buffer.alloc(0)) }
        }

        if (cmd === 'OidbSvcTrpcTcp.0x12a9_100') {
            assert.equal(isReserved, undefined)
            applyCount++
            const reqHead = fieldBytes(base.body, 1)!
            const reqSeq = Number(fieldVarint(fieldBytes(reqHead, 1)!, 1) ?? 0n)
            const scene = fieldBytes(reqHead, 2)!
            assert.equal(fieldVarint(scene, 102), 4n)
            assert.equal(fieldVarint(scene, 103), 22n)
            assert.equal(fieldVarint(scene, 200), 5n)

            const reqUpload = fieldBytes(base.body, 2)!
            const bizReq = fieldBytes(reqUpload, 9)!
            assert.equal(fieldStr(bizReq, 1), '11111111-2222-3333-4444-555555555555')
            assert.equal(fieldStr(bizReq, 3), 'cli-1')
            assert.equal(fieldStr(bizReq, 8), 'srv-cli-1')

            const isInstant = applyCount === 2
            const fileInfo = encodeMessageField(1, [
                encodeVarintField(1, 10),
                encodeStringField(2, sampleMd5),
                encodeStringField(3, sampleSha1),
                encodeStringField(4, 'demo.bin'),
            ])
            const indexNode = Buffer.concat([
                fileInfo,
                encodeStringField(2, 'uuid-12345'),
                encodeVarintField(3, 1),
                encodeVarintField(4, 2),
                encodeVarintField(5, 3),
                encodeVarintField(6, 4),
                // 响应特有的 field 7 与 field 8，回传 0x12a9_103 时必须被剥离
                encodeVarintField(7, isInstant ? 0 : 14901),
                encodeVarintField(8, 99),
            ])
            const uploadBody = Buffer.concat([
                ...(isInstant ? [] : [encodeStringField(1, 'ukey-xyz')]),
                encodeMessageField(6, [encodeMessageField(1, [encodeBytesField(1, indexNode)])]),
                encodeMessageField(7, [
                    encodeVarintField(1, 0),
                    encodeVarintField(2, 7),
                    encodeBytesField(3, Buffer.from([0xaa, 0xbb])),
                ]),
                encodeBytesField(12, Buffer.from('server-biz-trans')),
            ])
            const rspBody = Buffer.concat([
                encodeBytesField(1, buildMediaHead(reqSeq, 100)),
                encodeBytesField(2, uploadBody),
            ])
            return { cmd, pb: encodeOidbBase(0x12a9, 100, rspBody) }
        }

        if (cmd === 'OidbSvcTrpcTcp.0x12a9_103') {
            assert.equal(isReserved, undefined)
            const reqHead = fieldBytes(base.body, 1)!
            const reqSeq = Number(fieldVarint(fieldBytes(reqHead, 1)!, 1) ?? 0n)
            const reqComplete = fieldBytes(base.body, 12)!
            const sentNode = fieldBytes(reqComplete, 1)!
            // 校验已剥离 field 7 和 8，且保留 1..6
            assert.ok(fieldBytes(sentNode, 1))
            assert.equal(fieldStr(sentNode, 2), 'uuid-12345')
            assert.equal(fieldVarint(sentNode, 3), 1n)
            assert.equal(fieldVarint(sentNode, 4), 2n)
            assert.equal(fieldVarint(sentNode, 5), 3n)
            assert.equal(fieldVarint(sentNode, 6), 4n)
            assert.equal(fieldVarint(sentNode, 7), undefined)
            assert.equal(fieldVarint(sentNode, 8), undefined)
            assert.equal(fieldStr(reqComplete, 10), 'server-biz-trans')

            const rspBody = Buffer.concat([
                encodeBytesField(1, buildMediaHead(reqSeq, 103)),
                encodeMessageField(12, [
                    encodeMessageField(2, [
                        encodeVarintField(1, completeErrCode),
                        ...(completeErrCode ? [encodeStringField(2, 'biz fail')] : []),
                    ]),
                ]),
            ])
            return { cmd, pb: encodeOidbBase(0x12a9, 103, rspBody) }
        }

        if (cmd === 'OidbSvcTrpcTcp.0x93d1_1') {
            assert.equal(isReserved, 1n)
            assert.equal(fieldStr(base.body, 1), 'task-001')
            assert.equal(fieldVarint(base.body, 2), 6n)
            return { cmd, pb: encodeOidbBase(0x93d1, 1, Buffer.alloc(0)) }
        }

        if (cmd === 'OidbSvcTrpcTcp.0x93d7_1') {
            assert.equal(isReserved, 1n)
            assert.equal(fieldStr(base.body, 2), '11111111-2222-3333-4444-555555555555')
            const peers = fieldAllBytes(base.body, 1)
            const statuses = peers.map((p) =>
                encodeMessageField(1, [encodeVarintField(1, 0), encodeStringField(2, ''), encodeBytesField(3, p)]),
            )
            return { cmd, pb: encodeOidbBase(0x93d7, 1, Buffer.concat(statuses)) }
        }

        throw new Error(`unexpected cmd: ${cmd}`)
    }

    const task = await createFlashFileSetV2(sendPB, { uin: 10000, nick: 'Tester', uid: 'u_self' }, '测试闪传', {
        duration: 86400,
        total_file_count: 205,
        total_file_size: 2050,
        first_level_item_count: 205,
    })
    assert.equal(task.task_id, 'task-001')
    assert.equal(task.fileset_id, '11111111-2222-3333-4444-555555555555')

    const files = Array.from({ length: 205 }, (_, i) => ({
        cli_fileid: `cli-${i + 1}`,
        name: `f${i + 1}.bin`,
        is_dir: false,
        file_size: 10,
        md5: sampleMd5,
        sha1: sampleSha1,
        depth: 1,
        file_type: 11,
        cli_file_index: i + 1,
    }))
    const added = await addFlashFilesV2(sendPB, task, files)
    assert.equal(added.length, 205)
    assert.equal(added[0].srv_fileid, 'srv-cli-1')
    assert.equal(added[0].physical.id, 'phys-cli-1')
    assert.equal(added[204].srv_fileid, 'srv-cli-205')

    const ticket = await applyFlashUploadV2(sendPB, task, added[0], {
        name: 'demo.bin',
        size: 10,
        md5: sampleMd5,
        sha1: sampleSha1,
    })
    assert.equal(ticket.ukey, 'ukey-xyz')
    assert.equal(ticket.appid, 14901)
    assert.equal(ticket.file_id, 'uuid-12345')
    assert.equal(ticket.storage_type, 7)

    // 秒传场景：ukey 为空且 appid 为 0 时不应报错
    const instantTicket = await applyFlashUploadV2(sendPB, task, added[0], {
        name: 'demo.bin',
        size: 10,
        md5: sampleMd5,
        sha1: sampleSha1,
    })
    assert.equal(instantTicket.ukey, '')
    assert.equal(instantTicket.appid, 0)

    await completeFlashFileV2(sendPB, ticket)
    completeErrCode = 42
    await assert.rejects(
        () => completeFlashFileV2(sendPB, ticket),
        (err: any) => err instanceof LlbotFlashTransferError && err.code === 42,
    )

    await submitFlashUploadV2(sendPB, task.task_id)

    const groupSend = await sendFlashTransferNativeV2(sendPB, task.fileset_id, { type: 'group', target: 123456 })
    assert.deepEqual(groupSend, [{ target: { type: 'group', target: '123456' }, result: 0, message: '' }])

    const privSend = await sendFlashTransferNativeV2(sendPB, task.fileset_id, { type: 'private', target: 'u_friend' })
    assert.deepEqual(privSend, [{ target: { type: 'private', target: 'u_friend' }, result: 0, message: '' }])

    const cmdOrder = calls.map((c) => c.cmd)
    assert.deepEqual(cmdOrder, [
        'OidbSvcTrpcTcp.0x93cf_1',
        'OidbSvcTrpcTcp.0x93d0_1',
        'OidbSvcTrpcTcp.0x93d0_1',
        'OidbSvcTrpcTcp.0x93db_1',
        'OidbSvcTrpcTcp.0x12a9_100',
        'OidbSvcTrpcTcp.0x12a9_100',
        'OidbSvcTrpcTcp.0x12a9_103',
        'OidbSvcTrpcTcp.0x12a9_103',
        'OidbSvcTrpcTcp.0x93d1_1',
        'OidbSvcTrpcTcp.0x93d7_1',
        'OidbSvcTrpcTcp.0x93d7_1',
    ])
})

test('registerSocketHandlers preserves llbotNtAdapter client_upload_version 2 and orchestrates direct upload', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-flash-test-'))
    const sentCmds: string[] = []
    let capturedUploaderNick = ''
    let capturedPrivateUid = ''

    const ctx: LlbotNtContext = {
        qqProtocol: {
            selfInfo: { uin: 10000, uid: 'u_self', nick: '' },
            async sendPB(cmd, pb) {
                sentCmds.push(cmd)
                const base = decodeOidbBase(Buffer.from(pb))
                if (cmd === 'OidbSvcTrpcTcp.0x93cf_1') {
                    const meta = fieldBytes(base.body, 2)!
                    capturedUploaderNick = fieldStr(fieldBytes(meta, 10)!, 2)
                    return {
                        cmd,
                        pb: encodeOidbBase(
                            0x93cf,
                            1,
                            Buffer.concat([
                                encodeStringField(1, 'task-int'),
                                encodeStringField(2, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
                                encodeStringField(3, 'https://qfile.qq.com/q/int'),
                            ]),
                        ),
                    }
                }
                if (cmd === 'OidbSvcTrpcTcp.0x93d0_1') {
                    const seq = Number(fieldVarint(base.body, 5) ?? 0n)
                    const returned = fieldAllBytes(base.body, 4).map((n) =>
                        encodeMessageField(4, [
                            encodeStringField(1, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
                            encodeStringField(2, fieldStr(n, 2)),
                            encodeStringField(15, `srv-${fieldStr(n, 2)}`),
                        ]),
                    )
                    return {
                        cmd,
                        pb: encodeOidbBase(0x93d0, 1, Buffer.concat([encodeVarintField(1, seq), ...returned])),
                    }
                }
                if (cmd === 'OidbSvcTrpcTcp.0x93db_1') {
                    return { cmd, pb: encodeOidbBase(0x93db, 1, Buffer.alloc(0)) }
                }
                if (cmd === 'OidbSvcTrpcTcp.0x12a9_100') {
                    const reqHead = fieldBytes(base.body, 1)!
                    const reqSeq = Number(fieldVarint(fieldBytes(reqHead, 1)!, 1) ?? 0n)
                    const indexNode = Buffer.concat([
                        encodeMessageField(1, [
                            encodeVarintField(1, 5),
                            encodeStringField(2, sampleMd5),
                            encodeStringField(3, sampleSha1),
                            encodeStringField(4, 'a.txt'),
                        ]),
                        encodeStringField(2, 'file-uuid-1'),
                        encodeVarintField(7, 14901),
                    ])
                    const uploadBody = Buffer.concat([
                        encodeStringField(1, 'ukey-1'),
                        encodeMessageField(6, [encodeMessageField(1, [encodeBytesField(1, indexNode)])]),
                    ])
                    return {
                        cmd,
                        pb: encodeOidbBase(
                            0x12a9,
                            100,
                            Buffer.concat([
                                encodeBytesField(1, buildMediaHead(reqSeq, 100)),
                                encodeBytesField(2, uploadBody),
                            ]),
                        ),
                    }
                }
                if (cmd === 'OidbSvcTrpcTcp.0x12a9_103') {
                    const reqHead = fieldBytes(base.body, 1)!
                    const reqSeq = Number(fieldVarint(fieldBytes(reqHead, 1)!, 1) ?? 0n)
                    return {
                        cmd,
                        pb: encodeOidbBase(
                            0x12a9,
                            103,
                            Buffer.concat([
                                encodeBytesField(1, buildMediaHead(reqSeq, 103)),
                                encodeMessageField(12, [encodeMessageField(2, [encodeVarintField(1, 0)])]),
                            ]),
                        ),
                    }
                }
                if (cmd === 'OidbSvcTrpcTcp.0x93d1_1') {
                    return { cmd, pb: encodeOidbBase(0x93d1, 1, Buffer.alloc(0)) }
                }
                if (cmd === 'OidbSvcTrpcTcp.0x93d7_1') {
                    const peer = fieldBytes(base.body, 1)!
                    if (fieldVarint(peer, 1) === 1n) {
                        capturedPrivateUid = fieldStr(fieldBytes(peer, 2)!, 1)
                    }
                    return {
                        cmd,
                        pb: encodeOidbBase(
                            0x93d7,
                            1,
                            encodeMessageField(1, [encodeVarintField(1, 0), encodeBytesField(3, peer)]),
                        ),
                    }
                }
                throw new Error(`unexpected cmd: ${cmd}`)
            },
        },
        app: {
            async sendMessage() {
                throw new Error('should not fall back to text message')
            },
        },
        store: {
            getMsgBySeq: () => undefined,
        },
        ntUserApi: {
            async getSelfNick() {
                return 'RealNick'
            },
            async getUidByUin(u: string) {
                return u === '20002' ? 'u_friend_20002' : ''
            },
        },
        ntFriendApi: {},
        ntGroupApi: {},
        ntMsgApi: {},
        ntFileApi: null,
        on: () => () => {},
    }

    const adapter = createLlbotNtAdapter({ ctx, dataDir: tmpDir, loginForm: emptyLoginForm })
    const socket = new EventEmitter() as any
    registerSocketHandlers({} as any, socket, adapter as any)

    try {
        const emitReq = (payload: any) =>
            new Promise<any>((resolve) => {
                socket.emit('flashTransferRequest', payload, resolve)
            })

        const cap = await emitReq({ action: 'capabilities' })
        assert.equal(cap.ok, true)
        assert.equal(cap.data.available, true)
        assert.equal(cap.data.client_upload_version, 2)

        const created = await emitReq({
            action: 'create',
            name: 'bundle',
            options: { total_file_count: 2, total_file_size: 10 },
        })
        assert.equal(created.ok, true)
        assert.equal(capturedUploaderNick, 'RealNick')

        // 模拟客户端分两批上报 metadata
        const meta1 = {
            cli_fileid: 'c1',
            name: 'a.txt',
            is_dir: false,
            file_size: 5,
            md5: sampleMd5,
            sha1: sampleSha1,
            depth: 1,
            file_type: 11,
            cli_file_index: 1,
        }
        const meta2 = {
            cli_fileid: 'c2',
            name: 'b.txt',
            is_dir: false,
            file_size: 5,
            md5: sampleMd5,
            sha1: sampleSha1,
            depth: 1,
            file_type: 11,
            cli_file_index: 2,
        }
        const part1 = await emitReq({
            action: 'add_files',
            task: created.data,
            metadata: [meta1],
            metadata_offset: 0,
            metadata_total: 2,
        })
        assert.equal(part1.ok, true)
        assert.deepEqual(part1.data, [])
        const part2 = await emitReq({
            action: 'add_files',
            task: created.data,
            metadata: [meta2],
            metadata_offset: 1,
            metadata_total: 2,
        })
        assert.equal(part2.ok, true)
        assert.equal(part2.data.length, 2)
        assert.equal(part2.data[0].srv_fileid, 'srv-c1')

        const applied = await emitReq({
            action: 'apply_upload',
            task: created.data,
            file: part2.data[0],
            source: { name: 'a.txt', size: 5, md5: sampleMd5, sha1: sampleSha1 },
        })
        assert.equal(applied.ok, true)
        assert.equal(typeof applied.data.upload_id, 'string')
        assert.equal(applied.data.ukey, 'ukey-1')
        assert.equal(applied.data.appid, 14901)
        assert.equal(applied.data.file_id, 'file-uuid-1')

        const completed = await emitReq({ action: 'complete_file', upload_id: applied.data.upload_id })
        assert.equal(completed.ok, true)

        const submitted = await emitReq({ action: 'submit', task_id: created.data.task_id })
        assert.equal(submitted.ok, true)

        const sentPriv = await emitReq({
            action: 'send',
            fileset_id: created.data.fileset_id,
            group: false,
            target: 20002,
        })
        assert.equal(sentPriv.ok, true)
        assert.equal(capturedPrivateUid, 'u_friend_20002')
        assert.deepEqual(sentCmds, [
            'OidbSvcTrpcTcp.0x93cf_1',
            'OidbSvcTrpcTcp.0x93d0_1',
            'OidbSvcTrpcTcp.0x93db_1',
            'OidbSvcTrpcTcp.0x12a9_100',
            'OidbSvcTrpcTcp.0x12a9_103',
            'OidbSvcTrpcTcp.0x93d1_1',
            'OidbSvcTrpcTcp.0x93d7_1',
        ])
    } finally {
        await adapter.stop().catch(() => {})
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})
