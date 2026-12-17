import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import net from 'node:net'
import test from 'node:test'
import { pb } from 'oicq-icalingua-plus-plus'
import './oicqProtocolPatches'
import {
    collectLegacyImageEndpoints,
    resolveLegacyImageChunkSize,
    uploadLegacyImagesReliable,
    uploadNTImageReliable,
} from './imageUpload'
import { hashNTMediaBufferReliable, hashNTMediaReliable, NT_MEDIA_BLOCK_SIZE } from './ntMediaHash'
import type { HighwayHttpPost } from './gfsUpload'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Builder } = require('oicq-icalingua-plus-plus/lib/message/builder')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ImageBuilder } = require('oicq-icalingua-plus-plus/lib/message/image')

const PNG_1X1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
)

const buildPaddedPng = (targetSize: number): Buffer => {
    if (targetSize <= PNG_1X1.length) return PNG_1X1
    const pad = Buffer.alloc(targetSize - PNG_1X1.length, 0x2a)
    return Buffer.concat([PNG_1X1, pad])
}

const buildHighwayAckFrame = (opts: { code?: number; segRetCode?: number; isReset?: number } = {}): Buffer => {
    const headObj: Record<number, any> = { 3: opts.code ?? 0 }
    if (opts.segRetCode !== undefined) {
        headObj[2] = { 5: opts.segRetCode }
    }
    if (opts.isReset !== undefined) {
        headObj[10] = opts.isReset
    }
    const head = Buffer.from(pb.encode(headObj))
    const prefix = Buffer.allocUnsafe(9)
    prefix.writeUInt8(40, 0)
    prefix.writeUInt32BE(head.length, 1)
    prefix.writeUInt32BE(0, 5)
    return Buffer.concat([prefix, head, Buffer.from([41])])
}

const startMockHighwayTcpServer = (
    handler: (
        frame: {
            cmd: number
            size: number
            offset: number
            chunkLen: number
            ticket: Buffer
            chunk: Buffer
        },
        frameIndex: number,
        socket: net.Socket,
    ) => void,
) =>
    new Promise<{ server: net.Server; port: number }>((resolve) => {
        let frameIndex = 0
        const server = net.createServer((socket) => {
            let rx = Buffer.alloc(0)
            socket.on('data', (chunk) => {
                rx = Buffer.concat([rx, chunk])
                while (rx.length >= 9) {
                    const headLen = rx.readUInt32BE(1)
                    const bodyLen = rx.readUInt32BE(5)
                    const frameLen = 10 + headLen + bodyLen
                    if (rx.length < frameLen) break
                    const head = pb.decode(rx.subarray(9, 9 + headLen))
                    const body = rx.subarray(9 + headLen, 9 + headLen + bodyLen)
                    rx = rx.subarray(frameLen)
                    handler(
                        {
                            cmd: Number(head[1][8]),
                            size: Number(head[2][2]),
                            offset: Number(head[2][3] ?? 0),
                            chunkLen: Number(head[2][4]),
                            ticket: Buffer.from(head[2][6].toBuffer()),
                            chunk: Buffer.from(body),
                        },
                        frameIndex++,
                        socket,
                    )
                }
            })
        })
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, port: (server.address() as net.AddressInfo).port })
        })
    })

test('hashNTMediaReliable produces exact sha1Stream count including exact 1 MiB multiples', async () => {
    const sizes = [
        1024,
        NT_MEDIA_BLOCK_SIZE,
        NT_MEDIA_BLOCK_SIZE + 1,
        NT_MEDIA_BLOCK_SIZE * 2,
        NT_MEDIA_BLOCK_SIZE * 2 + 123,
    ]
    for (const size of sizes) {
        const buf = Buffer.alloc(size, (size % 251) + 1)
        const expectedSha1 = crypto.createHash('sha1').update(buf).digest()
        const expectedLen = Math.max(1, Math.ceil(size / NT_MEDIA_BLOCK_SIZE))

        const bufRes = hashNTMediaBufferReliable(buf)
        assert.deepEqual(bufRes.sha1, expectedSha1)
        assert.equal(bufRes.sha1Stream.length, expectedLen, `buffer sha1Stream length for size=${size}`)
        assert.deepEqual(bufRes.sha1Stream.at(-1), expectedSha1)

        // Feed in irregular chunk sizes to verify streaming boundary handling
        async function* irregularChunks() {
            let pos = 0
            while (pos < buf.length) {
                const step = Math.min(73_728, buf.length - pos)
                yield buf.subarray(pos, pos + step)
                pos += step
            }
        }
        const streamRes = await hashNTMediaReliable(irregularChunks(), size)
        assert.deepEqual(streamRes.sha1, expectedSha1)
        assert.equal(streamRes.sha1Stream.length, expectedLen, `stream sha1Stream length for size=${size}`)
        assert.deepEqual(streamRes.sha1Stream, bufRes.sha1Stream)
    }
})

test('resolveLegacyImageChunkSize honors server block_size within safe bounds and collectLegacyImageEndpoints deduplicates', () => {
    assert.equal(resolveLegacyImageChunkSize(131072, 256 * 1024), 131072)
    assert.equal(resolveLegacyImageChunkSize(1024 * 1024, 256 * 1024), 256 * 1024)
    assert.equal(resolveLegacyImageChunkSize(0, 512 * 1024), 512 * 1024)
    assert.equal(resolveLegacyImageChunkSize(4096, 256 * 1024), 256 * 1024)

    const rspItem = {
        6: [0x0100007f, 0x0200007f, 0x0100007f],
        7: [8080, 8081, 8080],
    }
    const endpoints = collectLegacyImageEndpoints({ storage: { ip: '127.0.0.3', port: 80 } }, rspItem, false)
    assert.deepEqual(endpoints, [
        { ip: '127.0.0.1', port: 8080 },
        { ip: '127.0.0.2', port: 8081 },
        { ip: '127.0.0.3', port: 80 },
    ])
})

test('uploadLegacyImagesReliable uploads multi-chunk original image sequentially respecting block_size and sets original_pic=1', async () => {
    const bigPng = buildPaddedPng(600 * 1024)
    const receivedFrames: Array<{ cmd: number; offset: number; chunkLen: number; ticket: string }> = []
    const assembled = Buffer.alloc(bigPng.length)

    const tcp = await startMockHighwayTcpServer((frame, _idx, socket) => {
        receivedFrames.push({
            cmd: frame.cmd,
            offset: frame.offset,
            chunkLen: frame.chunkLen,
            ticket: frame.ticket.toString('utf8'),
        })
        frame.chunk.copy(assembled, frame.offset)
        socket.write(buildHighwayAckFrame({ code: 0 }))
    })

    try {
        let capturedPicUpReq: any = null
        const fakeBot: any = {
            uin: 100001,
            apk: { subid: 537067735, version: '9.0.0' },
            config: { useNTImage: false },
            storage: { ip: '127.0.0.1', port: tcp.port, sig_session: Buffer.from('session') },
            logger: { warn: () => {}, debug: () => {}, info: () => {}, error: () => {} },
            async sendUni(cmd: string, body: Uint8Array) {
                assert.equal(cmd, 'ImgStore.GroupPicUp')
                capturedPicUpReq = pb.decode(Buffer.from(body))
                return Buffer.from(
                    pb.encode({
                        3: [
                            {
                                2: 0,
                                4: 0,
                                6: [0x0100007f],
                                7: [tcp.port],
                                8: Buffer.from('ukey-group-orig'),
                                9: 987654321,
                                11: 128 * 1024, // server block_size = 128 KiB
                            },
                        ],
                    }),
                )
            },
        }

        const img = new ImageBuilder(fakeBot, false, 888999)
        await img.buildNested({ file: bigPng, type: 'image', original: true })
        assert.equal(img.nested[26], 1)

        await uploadLegacyImagesReliable(fakeBot, 888999, [img], false)

        assert.equal(capturedPicUpReq[3][16], 1)
        assert.equal(receivedFrames.length, Math.ceil(bigPng.length / (128 * 1024)))
        assert.equal(receivedFrames[0].cmd, 2)
        assert.equal(receivedFrames[0].chunkLen, 128 * 1024)
        assert.equal(receivedFrames[0].ticket, 'ukey-group-orig')
        assert.deepEqual(assembled, bigPng)
    } finally {
        await new Promise<void>((r) => tcp.server.close(() => r()))
    }
})

test('uploadLegacyImagesReliable falls back from rejected TCP to HTTP Highway and throws instead of swallowing when all transports fail', async () => {
    const bigPng = buildPaddedPng(320 * 1024)
    const badTcp = await startMockHighwayTcpServer((_frame, _idx, socket) => {
        socket.write(buildHighwayAckFrame({ code: 0, segRetCode: 1001 }))
    })

    try {
        const fakeBot: any = {
            uin: 100001,
            apk: { subid: 537067735, version: '9.0.0' },
            config: { useNTImage: false },
            storage: { ip: '127.0.0.1', port: badTcp.port, sig_session: Buffer.from('session') },
            logger: { warn: () => {}, debug: () => {}, info: () => {}, error: () => {} },
            async sendUni(cmd: string) {
                assert.equal(cmd, 'LongConn.OffPicUp')
                return Buffer.from(
                    pb.encode({
                        2: [
                            {
                                3: 0,
                                5: 0,
                                7: [0x0100007f],
                                8: [badTcp.port],
                                9: Buffer.from('ukey-c2c-orig'),
                                10: Buffer.from('/c2c-resid-1'),
                            },
                        ],
                    }),
                )
            },
        }

        // Case 1: TCP rejects with segRetCode=1001 -> falls back to HTTP and succeeds
        const httpChunks: number[] = []
        const okHttp: HighwayHttpPost = async (_url, body) => {
            httpChunks.push(body.readUInt32BE(5))
            return buildHighwayAckFrame({ code: 0 })
        }
        const img1 = new ImageBuilder(fakeBot, true, 731766106)
        await img1.buildNested({ file: bigPng, type: 'image', original: true })
        assert.equal(img1.nested[13], 1)

        await uploadLegacyImagesReliable(fakeBot, 731766106, [img1], true, {
            httpPost: okHttp,
            preferTransport: 'tcp',
            sleepFn: async () => {},
        })
        assert.deepEqual(httpChunks, [bigPng.length])

        // Case 2: Both TCP and HTTP reject -> MUST throw (never swallow error)
        const img2 = new ImageBuilder(fakeBot, true, 731766106)
        await img2.buildNested({ file: bigPng, type: 'image', original: true })
        await assert.rejects(
            () =>
                uploadLegacyImagesReliable(fakeBot, 731766106, [img2], true, {
                    httpPost: async () => buildHighwayAckFrame({ code: 0, isReset: 1 }),
                    preferTransport: 'tcp',
                    sleepFn: async () => {},
                }),
            /isReset=1|highway/i,
        )
    } finally {
        await new Promise<void>((r) => badTcp.server.close(() => r()))
    }
})

test('patched Builder.buildAndSend aborts before MessageSvc.PbSendMsg when legacy image upload fails', async () => {
    const bigPng = buildPaddedPng(128 * 1024)
    const closedPort = await new Promise<number>((resolve) => {
        const s = net.createServer()
        s.listen(0, '127.0.0.1', () => {
            const p = (s.address() as net.AddressInfo).port
            s.close(() => resolve(p))
        })
    })

    let pbSendMsgCalled = false
    const fakeBot: any = {
        uin: 100001,
        seq_id: 1,
        apk: { subid: 537067735, version: '9.0.0' },
        config: { useNTImage: false },
        fl: new Map(),
        sl: new Map(),
        gml: new Map(),
        uin2uid_map: new Map(),
        stat: { sent_msg_cnt: 0 },
        storage: { ip: '127.0.0.1', port: closedPort, sig_session: Buffer.from('session') },
        logger: { warn: () => {}, debug: () => {}, info: () => {}, error: () => {} },
        async sendUni(cmd: string) {
            if (cmd === 'ImgStore.GroupPicUp') {
                return Buffer.from(
                    pb.encode({
                        3: [
                            {
                                2: 0,
                                4: 0,
                                6: [0x0100007f],
                                7: [closedPort],
                                8: Buffer.from('ukey-dead'),
                                9: 112233,
                            },
                        ],
                    }),
                )
            }
            if (cmd === 'MessageSvc.PbSendMsg') {
                pbSendMsgCalled = true
            }
            throw new Error(`unexpected sendUni: ${cmd}`)
        },
    }

    const builder = new Builder(fakeBot, 888999, 1)
    await assert.rejects(() => builder.buildAndSend([{ type: 'image', data: { file: bigPng, original: true } }], true))
    assert.equal(pbSendMsgCalled, false, 'PbSendMsg must NEVER be called if Highway image upload fails')
})

test('uploadNTImageReliable uploads exact 1 MiB original image with valid single-entry sha1Stream and original=1', async () => {
    const exact1MiB = buildPaddedPng(NT_MEDIA_BLOCK_SIZE)
    const expectedSha1Hex = crypto.createHash('sha1').update(exact1MiB).digest('hex')
    let capturedReq: any = null
    let capturedHttpExt: any = null

    const fakeBot: any = {
        uin: 100001,
        seq_id: 9,
        apk: { subid: 537067735, version: '9.0.0' },
        sig: { tgt: Buffer.from('a2-sig') },
        config: { useNTImage: true },
        fl: new Map([[731766106, { user_id: 731766106, uid: 'u_peer' }]]),
        sl: new Map(),
        gml: new Map(),
        uin2uid_map: new Map([[731766106, 'u_peer']]),
        storage: { ip: '127.0.0.1', port: 18080, sig_session: Buffer.from('sig') },
        logger: { warn: () => {}, debug: () => {}, info: () => {}, error: () => {} },
        async sendOidbSvcTrpcTcp(service: string, body: Uint8Array) {
            assert.equal(service, 'OidbSvcTrpcTcp.0x11c5_100')
            capturedReq = pb.decode(Buffer.from(body))
            return pb.decode(
                Buffer.from(
                    pb.encode({
                        1: { 2: 0 },
                        2: {
                            1: 'nt-ukey-1',
                            3: { 1: 0x0100007f, 2: 18080 },
                            6: {
                                1: {
                                    1: {
                                        1: {
                                            1: exact1MiB.length,
                                            2: crypto.createHash('md5').update(exact1MiB).digest('hex'),
                                            3: expectedSha1Hex,
                                            4: 'test.png',
                                            5: { 1: 1, 2: 1001 },
                                            6: 1,
                                            7: 1,
                                        },
                                        2: '/nt-pic-uuid',
                                    },
                                },
                            },
                        },
                    }),
                ),
            )
        },
    }

    const img = new ImageBuilder(fakeBot, true, 731766106)
    await img.buildNested({ file: exact1MiB, type: 'image', original: true })
    // Simulate legacy bug where sha1Stream had 2 entries for an exact 1 MiB file
    img.sha1Stream = [Buffer.alloc(20, 1), Buffer.from(expectedSha1Hex, 'hex')]

    await uploadNTImageReliable(
        img,
        { 201: { 1: 2, 2: 'u_peer' } },
        {
            preferTransport: 'http',
            httpPost: async (_url, body) => {
                const headLen = body.readUInt32BE(1)
                const head = pb.decode(body.subarray(9, 9 + headLen))
                capturedHttpExt = pb.decode(head[3].toBuffer())
                return buildHighwayAckFrame({ code: 0 })
            },
            sleepFn: async () => {},
        },
    )

    assert.equal(capturedReq[2][1][1][9], 1)
    assert.equal(String(capturedHttpExt[1]), '/nt-pic-uuid')
    assert.equal(Array.isArray(capturedHttpExt[11][1]), false)
    assert.deepEqual(Buffer.from(capturedHttpExt[11][1].toBuffer()).toString('hex'), expectedSha1Hex)
    assert.equal(img.fid, '/nt-pic-uuid')
    assert.equal(img.elem[53][1], 48)
    assert.equal(img.elem[53][3], 10)
    // Verify readable stream was cleaned up in finally
    assert.equal(img.readable.destroyed, true)
})
