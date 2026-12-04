import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pb } from 'oicq-icalingua-plus-plus'
import { GfsUploadError, type HighwayHttpPost } from './gfsUpload'
import {
    buildNTVideoHighwayExt,
    buildNTVideoUploadReq,
    decodeNTVideoMsgInfoMeta,
    parseJpegDimensions,
    parseNTVideoUploadResp,
    resetPreparedNTVideoCacheForTest,
    uploadNTVideo,
} from './ntVideoUpload'

const buildHighwayAckFrame = (code = 0, segRetCode?: number): Buffer => {
    const headObj: Record<number, any> = { 3: code }
    if (segRetCode !== undefined) {
        headObj[2] = { 5: segRetCode }
    }
    const head = Buffer.from(pb.encode(headObj))
    const prefix = Buffer.allocUnsafe(9)
    prefix.writeUInt8(40, 0)
    prefix.writeUInt32BE(head.length, 1)
    prefix.writeUInt32BE(0, 5)
    return Buffer.concat([prefix, head, Buffer.from([41])])
}

const decodeHighwayUploadReqFrame = (frame: Buffer) => {
    const headLen = frame.readUInt32BE(1)
    const bodyLen = frame.readUInt32BE(5)
    const head = pb.decode(frame.subarray(9, 9 + headLen))
    return {
        headLen,
        bodyLen,
        cmd: Number(head[1][8]),
        dataFlag: Number(head[1][7]),
        hasRetryTimes: head[1][5] !== undefined,
        hasLocaleId: head[1][10] !== undefined,
        localeId: head[1][10] !== undefined ? Number(head[1][10]) : undefined,
        timestamp: head[4] !== undefined ? Number(head[4]) : undefined,
        loginSigType: head[5]?.[1] !== undefined ? Number(head[5][1]) : undefined,
        loginSigHex: head[5]?.[2] ? Buffer.from(head[5][2].toBuffer()).toString('hex') : undefined,
        segKeys: [1, 2, 3, 4, 5, 6, 8, 9, 10, 13].filter((tag) => head[2][tag] !== undefined).map(String),
        ext: pb.decode(head[3].toBuffer()),
    }
}

test('buildNTVideoUploadReq encodes dual UploadInfo entries and VideoExtBizInfo', () => {
    const body = buildNTVideoUploadReq({
        seqId: 42,
        scene: { 201: { 1: 2, 2: 'uid_peer_1' } },
        c2c: true,
        video: {
            size: 3_742_890,
            md5Hex: '01'.repeat(16),
            sha1Hex: '02'.repeat(20),
            width: 720,
            height: 1280,
            durationSec: 10,
        },
        thumb: {
            size: 1234,
            md5Hex: '03'.repeat(16),
            sha1Hex: '04'.repeat(20),
            width: 720,
            height: 1280,
        },
        randomId: 987654,
    })

    const decoded = pb.decode(Buffer.from(body))
    assert.equal(decoded[1][1][1], 42)
    assert.equal(decoded[1][2][102], 2)
    assert.equal(decoded[1][2][200], 1)
    assert.equal(String(decoded[1][2][201][2]), 'uid_peer_1')

    const infos = decoded[2][1]
    assert.equal(Array.isArray(infos), true)
    assert.equal(infos.length, 2)
    assert.equal(infos[0][2], 0)
    assert.equal(infos[0][1][6], 720)
    assert.equal(infos[0][1][7], 1280)
    assert.equal(infos[0][1][8], 10)
    assert.equal(infos[1][2], 100)
    assert.equal(infos[1][1][5][2], 1000)

    assert.equal(decoded[2][2], 1)
    assert.equal(decoded[2][4], 987654)
    assert.equal(decoded[2][5], 2)
    assert.deepEqual(Buffer.from(decoded[2][6][2][3].toBuffer()), Buffer.from([0x80, 0x01, 0x00]))
})

test('parseNTVideoUploadResp reads SubFileInfos from field 10 and preserves raw MsgInfo bytes', () => {
    const rawMsgInfo = {
        1: [
            {
                1: {
                    1: {
                        1: 12345,
                        2: 'aa'.repeat(16),
                        3: 'bb'.repeat(20),
                        4: 'clip.mp4',
                        5: { 1: 2 },
                        6: 720,
                        7: 1280,
                        8: 9,
                    },
                    2: '/file-uuid-main',
                    6: 0,
                },
                2: { 1: 1, 2: 2 },
            },
            {
                1: {
                    1: {
                        1: 555,
                        2: 'cc'.repeat(16),
                        3: 'dd'.repeat(20),
                        4: 'thumb.jpg',
                        5: { 1: 1, 2: 1000 },
                        6: 720,
                        7: 1280,
                        8: 0,
                    },
                    2: '/file-uuid-thumb',
                    6: 100,
                },
                2: { 1: 1, 2: 2 },
            },
        ],
    }

    const blob = Buffer.from(
        pb.encode({
            1: { 2: 0 },
            2: {
                1: 'main_ukey_hex',
                3: [{ 1: 0x0100007f, 2: 8080 }],
                6: rawMsgInfo,
                10: [
                    {
                        1: 100,
                        2: 'thumb_ukey_hex',
                        3: 3600,
                        4: [{ 1: 0x0200007f, 2: 8081 }],
                    },
                ],
            },
        }),
    )

    const rsp = pb.decode(blob)
    const parsed = parseNTVideoUploadResp(rsp, 'bb'.repeat(20), 'dd'.repeat(20))
    assert.equal(parsed.fileUuid, '/file-uuid-main')
    assert.equal(parsed.thumbFileUuid, '/file-uuid-thumb')
    assert.equal(parsed.mainUkey, 'main_ukey_hex')
    assert.equal(parsed.thumbUkey, 'thumb_ukey_hex')
    assert.equal(parsed.mainServers.length, 1)
    assert.equal(parsed.thumbServers.length, 1)
    assert.deepEqual(parsed.msgInfoBuf, Buffer.from(rsp[2][6].toBuffer()))

    const meta = decodeNTVideoMsgInfoMeta(`protobuf://${parsed.msgInfoBuf.toString('base64')}`)
    assert.deepEqual(meta, { size: 12345, width: 720, height: 1280, duration: 9 })
    assert.equal(decodeNTVideoMsgInfoMeta('not-protobuf'), null)
})

test('buildNTVideoHighwayExt encodes expected fields and block size', () => {
    const sha1Buf = Buffer.alloc(20, 0x7f)
    const encoded = buildNTVideoHighwayExt({
        fileUuid: '/uuid-hw',
        ukey: 'ukey-123',
        servers: [{ 1: 0x0100007f, 2: 443 }],
        msgInfoBodies: [{ 1: { 2: '/uuid-hw' } }],
        sha1Stream: [sha1Buf],
    })
    const decoded = pb.decode(Buffer.from(encoded))
    assert.equal(String(decoded[1]), '/uuid-hw')
    assert.equal(String(decoded[2]), 'ukey-123')
    assert.equal(String(decoded[5][1][1][2]), '127.0.0.1')
    assert.equal(decoded[5][1][2], 443)
    assert.equal(decoded[10], 1048576)
    assert.deepEqual(Buffer.from(decoded[11][1].toBuffer()), sha1Buf)
})

test('parseJpegDimensions detects minimal fallback JPEG safely', () => {
    const tinyJpeg = Buffer.from(
        '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
        'base64',
    )
    assert.deepEqual(parseJpegDimensions(tinyJpeg), { width: 1, height: 1 })
    assert.equal(parseJpegDimensions(Buffer.from('hello')), null)
})

test('uploadNTVideo skips Highway on fast-upload hit and uploads video+thumb via Highway otherwise', async () => {
    resetPreparedNTVideoCacheForTest()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-video-test-'))
    const filePath = path.join(dir, 'sample.mp4')
    const fileData = Buffer.alloc(32 * 1024, 0x5c)
    fs.writeFileSync(filePath, fileData)
    const fileHash = crypto.createHash('sha256').update(fileData).digest('hex')
    const fileSha1Hex = crypto.createHash('sha1').update(fileData).digest('hex')

    try {
        // Case A: Fast upload hit (empty mainUkey and empty SubFileInfos)
        let httpCalls: Array<ReturnType<typeof decodeHighwayUploadReqFrame>> = []
        const a2Sig = Buffer.from('a2-tgt-token')
        const fastBot: any = {
            uin: 100001,
            uid: 'u_self',
            seq_id: 10,
            fl: new Map([[731766106, { user_id: 731766106, uid: 'u_peer' }]]),
            sl: new Map(),
            gml: new Map(),
            uin2uid_map: new Map([[731766106, 'u_peer']]),
            config: { ffmpeg_path: 'nonexistent_ffmpeg_bin', ffprobe_path: 'nonexistent_ffprobe_bin' },
            storage: { ip: '127.0.0.1', port: 18080, sig_session: Buffer.from('sig') },
            sig: { tgt: a2Sig },
            apk: { subid: 537067735 },
            sendOidbSvcTrpcTcp: async (service: string) => {
                if (service === 'OidbSvcTrpcTcp.0x11e9_100') {
                    return pb.decode(
                        Buffer.from(
                            pb.encode({
                                1: { 2: 0 },
                                2: {
                                    1: '',
                                    3: { 1: 0x0100007f, 2: 18080 },
                                    6: {
                                        1: [
                                            {
                                                1: {
                                                    1: {
                                                        1: fileData.length,
                                                        2: 'aa'.repeat(16),
                                                        3: fileSha1Hex,
                                                        4: 'sample.mp4',
                                                        5: { 1: 2 },
                                                        6: 640,
                                                        7: 360,
                                                        8: 5,
                                                    },
                                                    2: '/uuid-fast',
                                                    6: 0,
                                                },
                                            },
                                        ],
                                    },
                                },
                            }),
                        ),
                    )
                }
                if (service === 'OidbSvcTrpcTcp.0x11e9_200') {
                    return pb.decode(
                        Buffer.from(
                            pb.encode({
                                3: {
                                    1: '&rkey=fast',
                                    3: { 1: 'v.qq.com', 2: '/dl?file=fast' },
                                },
                            }),
                        ),
                    )
                }
                throw new Error(`unexpected service: ${service}`)
            },
        }
        const httpPost: HighwayHttpPost = async (_url, body) => {
            const req = decodeHighwayUploadReqFrame(body)
            httpCalls.push(req)
            return buildHighwayAckFrame(0)
        }

        const fastRes = await uploadNTVideo(fastBot, {
            filePath,
            fileHash,
            roomId: 731766106,
            hints: { width: 640, height: 360, duration: 5 },
            httpPost,
        })
        assert.equal(fastRes.fastUploaded, true)
        assert.equal(httpCalls.length, 0)
        assert.equal(fastRes.playUrl, 'https://v.qq.com/dl?file=fast&rkey=fast')
        assert.equal(fastRes.width, 640)
        assert.equal(fastRes.height, 360)
        assert.equal(fastRes.durationSec, 5)

        // Case B: Group non-fast upload (uploads main cmd=1005 and thumb cmd=1006 via Highway)
        httpCalls = []
        const groupBot: any = {
            ...fastBot,
            sendOidbSvcTrpcTcp: async (service: string) => {
                if (service === 'OidbSvcTrpcTcp.0x11ea_100') {
                    return pb.decode(
                        Buffer.from(
                            pb.encode({
                                1: { 2: 0 },
                                2: {
                                    1: 'ukey-grp-main',
                                    3: { 1: 0x0100007f, 2: 18080 },
                                    6: {
                                        1: [
                                            {
                                                1: {
                                                    1: {
                                                        1: fileData.length,
                                                        2: 'aa'.repeat(16),
                                                        3: fileSha1Hex,
                                                        4: 'sample.mp4',
                                                        5: { 1: 2 },
                                                        6: 640,
                                                        7: 360,
                                                        8: 5,
                                                    },
                                                    2: '/uuid-grp',
                                                    6: 0,
                                                },
                                            },
                                            {
                                                1: {
                                                    1: {
                                                        1: 128,
                                                        2: 'cc'.repeat(16),
                                                        3: 'dd'.repeat(20),
                                                        4: 'thumb.jpg',
                                                        5: { 1: 1, 2: 1000 },
                                                        6: 640,
                                                        7: 360,
                                                        8: 0,
                                                    },
                                                    2: '/uuid-grp-thumb',
                                                    6: 100,
                                                },
                                            },
                                        ],
                                    },
                                    10: [
                                        {
                                            1: 100,
                                            2: 'ukey-grp-thumb',
                                            3: 3600,
                                            4: [{ 1: 0x0100007f, 2: 18080 }],
                                        },
                                    ],
                                },
                            }),
                        ),
                    )
                }
                if (service === 'OidbSvcTrpcTcp.0x11ea_200') {
                    return pb.decode(
                        Buffer.from(
                            pb.encode({
                                3: {
                                    1: '&rkey=grp',
                                    3: { 1: 'v.qq.com', 2: '/dl?file=grp' },
                                },
                            }),
                        ),
                    )
                }
                throw new Error(`unexpected service: ${service}`)
            },
        }
        const grpRes = await uploadNTVideo(groupBot, {
            filePath,
            fileHash,
            roomId: -556677,
            hints: { width: 640, height: 360, duration: 5 },
            httpPost,
        })
        assert.equal(grpRes.fastUploaded, false)
        assert.deepEqual(
            httpCalls.map((c) => c.cmd),
            [1005, 1006],
        )
        assert.equal(String(httpCalls[0].ext[1]), '/uuid-grp')
        assert.equal(String(httpCalls[1].ext[1]), '/uuid-grp-thumb')
        assert.equal(httpCalls[0].dataFlag, 16)
        assert.equal(httpCalls[0].timestamp, 0)
        assert.equal(httpCalls[0].loginSigType, 8)
        assert.equal(httpCalls[0].loginSigHex, a2Sig.toString('hex'))
        assert.deepEqual(httpCalls[0].segKeys, ['2', '3', '4', '6', '8', '9'])
        const thumbSha1InExt = Buffer.from(httpCalls[1].ext[11][1].toBuffer()).toString('hex')
        assert.notEqual(thumbSha1InExt, fileSha1Hex)
        assert.equal(grpRes.playUrl, 'https://v.qq.com/dl?file=grp&rkey=grp')
    } finally {
        resetPreparedNTVideoCacheForTest()
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('uploadNTVideo defaults to TCP Highway with 1 MiB chunks and fails on MsgSegHead.RetCode', async () => {
    resetPreparedNTVideoCacheForTest()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-video-tcp-test-'))
    const filePath = path.join(dir, 'big.mp4')
    const fileData = Buffer.alloc(1024 * 1024 + 200 * 1024, 0x3b)
    fs.writeFileSync(filePath, fileData)
    const fileHash = crypto.createHash('sha256').update(fileData).digest('hex')
    const fileSha1Hex = crypto.createHash('sha1').update(fileData).digest('hex')

    const startTcpServer = (rejectSecondChunk: boolean) =>
        new Promise<{
            server: net.Server
            port: number
            frames: Array<ReturnType<typeof decodeHighwayUploadReqFrame>>
        }>((resolve) => {
            const frames: Array<ReturnType<typeof decodeHighwayUploadReqFrame>> = []
            const server = net.createServer((socket) => {
                let rx = Buffer.alloc(0)
                socket.on('data', (chunk) => {
                    rx = Buffer.concat([rx, chunk])
                    while (rx.length >= 9) {
                        const headLen = rx.readUInt32BE(1)
                        const bodyLen = rx.readUInt32BE(5)
                        const frameLen = 10 + headLen + bodyLen
                        if (rx.length < frameLen) break
                        const frame = rx.subarray(0, frameLen)
                        rx = rx.subarray(frameLen)
                        const decoded = decodeHighwayUploadReqFrame(frame)
                        frames.push(decoded)
                        if (rejectSecondChunk && frames.length === 2) {
                            socket.write(buildHighwayAckFrame(0, 1001))
                        } else {
                            socket.write(buildHighwayAckFrame(0))
                        }
                    }
                })
            })
            server.listen(0, '127.0.0.1', () => {
                resolve({ server, port: (server.address() as net.AddressInfo).port, frames })
            })
        })

    const okTcp = await startTcpServer(false)
    try {
        const makeBot = (port: number): any => ({
            uin: 100001,
            uid: 'u_self',
            seq_id: 10,
            fl: new Map([[731766106, { user_id: 731766106, uid: 'u_peer' }]]),
            sl: new Map(),
            gml: new Map(),
            uin2uid_map: new Map([[731766106, 'u_peer']]),
            config: { ffmpeg_path: 'nonexistent_ffmpeg_bin', ffprobe_path: 'nonexistent_ffmpeg_bin' },
            storage: { ip: '127.0.0.1', port, sig_session: Buffer.from('sig') },
            apk: { subid: 537067735 },
            sendOidbSvcTrpcTcp: async (service: string) => {
                if (service === 'OidbSvcTrpcTcp.0x11e9_100') {
                    return pb.decode(
                        Buffer.from(
                            pb.encode({
                                1: { 2: 0 },
                                2: {
                                    1: 'ukey-c2c-main',
                                    3: { 1: 0x0100007f, 2: port },
                                    6: {
                                        1: [
                                            {
                                                1: {
                                                    1: {
                                                        1: fileData.length,
                                                        2: 'aa'.repeat(16),
                                                        3: fileSha1Hex,
                                                        4: 'big.mp4',
                                                        5: { 1: 2 },
                                                        6: 720,
                                                        7: 1280,
                                                        8: 7,
                                                    },
                                                    2: '/uuid-c2c',
                                                    6: 0,
                                                },
                                            },
                                            {
                                                1: {
                                                    1: {
                                                        1: 128,
                                                        2: 'cc'.repeat(16),
                                                        3: 'dd'.repeat(20),
                                                        4: 'thumb.jpg',
                                                        5: { 1: 1, 2: 1000 },
                                                        6: 720,
                                                        7: 1280,
                                                        8: 0,
                                                    },
                                                    2: '/uuid-c2c-thumb',
                                                    6: 100,
                                                },
                                            },
                                        ],
                                    },
                                    10: [{ 1: 100, 2: 'ukey-c2c-thumb', 3: 3600, 4: [{ 1: 0x0100007f, 2: port }] }],
                                },
                            }),
                        ),
                    )
                }
                return pb.decode(
                    Buffer.from(
                        pb.encode({
                            3: { 1: '&rkey=c2c', 3: { 1: 'v.qq.com', 2: '/dl?file=c2c' } },
                        }),
                    ),
                )
            },
        })

        const res = await uploadNTVideo(makeBot(okTcp.port), {
            filePath,
            fileHash,
            roomId: 731766106,
            hints: { width: 720, height: 1280, duration: 7 },
        })
        assert.equal(res.fastUploaded, false)
        assert.equal(okTcp.frames.length, 3)
        assert.equal(okTcp.frames[0].cmd, 1001)
        assert.equal(okTcp.frames[0].bodyLen, 1024 * 1024)
        assert.equal(String(okTcp.frames[0].ext[1]), '/uuid-c2c')
        assert.equal(okTcp.frames[1].cmd, 1001)
        assert.equal(okTcp.frames[1].bodyLen, 200 * 1024)
        assert.equal(okTcp.frames[2].cmd, 1002)
        assert.equal(String(okTcp.frames[2].ext[1]), '/uuid-c2c-thumb')

        assert.equal(okTcp.frames[0].dataFlag, 4096)
        assert.equal(okTcp.frames[0].hasRetryTimes, false)
        assert.equal(okTcp.frames[0].localeId, 2052)
        assert.equal(okTcp.frames[0].timestamp, undefined)
        assert.deepEqual(okTcp.frames[0].segKeys, ['2', '3', '4', '6', '8', '9'])

        // Rejecting chunk 2 via MsgSegHead.RetCode=1001 fails TCP and fallback HTTP to closed port also rejects
        const badTcp = await startTcpServer(true)
        try {
            await assert.rejects(
                () =>
                    uploadNTVideo(makeBot(badTcp.port), {
                        filePath,
                        fileHash,
                        roomId: 731766106,
                        hints: { width: 720, height: 1280, duration: 7 },
                        sleepFn: async () => {},
                    }),
                (err: any) => err instanceof Error,
            )
        } finally {
            await new Promise<void>((r) => badTcp.server.close(() => r()))
        }
    } finally {
        await new Promise<void>((r) => okTcp.server.close(() => r()))
        resetPreparedNTVideoCacheForTest()
        fs.rmSync(dir, { recursive: true, force: true })
    }
})
