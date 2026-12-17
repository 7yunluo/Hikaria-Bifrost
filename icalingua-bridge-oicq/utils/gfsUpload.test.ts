import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pb } from 'oicq-icalingua-plus-plus'
import {
    GfsUploadError,
    parseFeedResponse,
    uploadGroupFileReliable,
    uploadPrivateFileReliable,
    uploadViaHighwayHttp,
    uploadViaHighwayReliable,
    uploadViaHighwayTcp,
    type HighwayHttpPost,
} from './gfsUpload'

const buildHighwayAckFrame = (code = 0, quickUploadTicket?: Buffer): Buffer => {
    const headObj: Record<number, any> = {
        3: code,
    }
    if (quickUploadTicket) {
        headObj[7] = quickUploadTicket
    }
    const head = Buffer.from(pb.encode(headObj))
    const prefix = Buffer.allocUnsafe(9)
    prefix.writeUInt8(40, 0)
    prefix.writeUInt32BE(head.length, 1)
    prefix.writeUInt32BE(0, 5)
    return Buffer.concat([prefix, head, Buffer.from([41])])
}

const createTempFile = (bytes: Buffer): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gfs-upload-test-'))
    const filePath = path.join(dir, 'clip.mp4')
    fs.writeFileSync(filePath, bytes)
    return filePath
}

const cleanupTempFile = (filePath: string) => {
    try {
        fs.rmSync(path.dirname(filePath), { recursive: true, force: true })
    } catch {
        // ignore cleanup error
    }
}

test('parseFeedResponse extracts inner rpt_feeds_result_list details on -1002', () => {
    // 1. Single Proto item inside outer[4]
    const singleBlob = Buffer.from(
        pb.encode({
            4: {
                5: {
                    1: -1002n,
                    2: 'send feed not all success. failed_count=1',
                    3: '请稍后重试',
                    4: {
                        1: -25086n,
                        2: 'file not uploaded',
                        3: '/fid-single',
                    },
                },
            },
        }),
    )
    const singleOuter = pb.decode(singleBlob)[4][5]
    const parsedSingle = parseFeedResponse(singleOuter)
    assert.equal(parsedSingle.ok, false)
    assert.equal(parsedSingle.outerCode, -1002)
    assert.equal(parsedSingle.items.length, 1)
    assert.equal(parsedSingle.failedItem?.code, -25086)
    assert.equal(parsedSingle.failedItem?.detail, 'file not uploaded')
    assert.match(parsedSingle.errorMessage, /send feed not all success/)
    assert.match(parsedSingle.errorMessage, /file not uploaded\(-25086\)/)
    assert.match(parsedSingle.errorMessage, /请稍后重试/)

    // 2. Array of items inside outer[4]
    const arrayBlob = Buffer.from(
        pb.encode({
            4: {
                5: {
                    1: -1002n,
                    2: 'send feed not all success. failed_count=1',
                    4: [
                        { 1: 0, 2: 'ok', 3: '/fid-ok' },
                        { 1: -10001n, 2: 'busy', 3: '/fid-fail' },
                    ],
                },
            },
        }),
    )
    const arrayOuter = pb.decode(arrayBlob)[4][5]
    const parsedArray = parseFeedResponse(arrayOuter)
    assert.equal(parsedArray.ok, false)
    assert.equal(parsedArray.items.length, 2)
    assert.equal(parsedArray.failedItem?.code, -10001)
    assert.equal(parsedArray.failedItem?.detail, 'busy')
    assert.match(parsedArray.errorMessage, /busy\(-10001\)/)
})

test('uploadGroupFileReliable uploads multi-chunk file sequentially over HTTP Highway and sends unsigned random', async () => {
    const payload = Buffer.alloc(600 * 1024, 0x42)
    const filePath = createTempFile(payload)
    try {
        const oidbCalls: Array<{ cmd: string; body: any }> = []
        const httpRequests: Array<{ url: string; offset: number; chunkLen: number }> = []
        let statFid = ''

        const mockBot = {
            uin: 123456,
            apk: { subid: 537067735 },
            storage: {
                sig_session: Buffer.from('session-ticket'),
                ip: '127.0.0.1',
                port: 8080,
            },
            async sendOidb(cmd: string, rawBody: Uint8Array) {
                const decoded = pb.decode(Buffer.from(rawBody))
                oidbCalls.push({ cmd, body: decoded })
                if (cmd === 'OidbSvc.0x6d6_0') {
                    return Buffer.from(
                        pb.encode({
                            4: {
                                1: {
                                    1: 0,
                                    6: 102,
                                    7: '/test-fid-1',
                                    9: Buffer.from('check-key'),
                                    10: 0,
                                    12: 0x0100007f,
                                    14: 8080,
                                },
                            },
                        }),
                    )
                }
                if (cmd === 'OidbSvc.0x6d9_4') {
                    return Buffer.from(
                        pb.encode({
                            4: {
                                5: {
                                    1: 0,
                                    4: {
                                        1: 0,
                                        3: '/test-fid-1',
                                    },
                                },
                            },
                        }),
                    )
                }
                throw new Error(`unexpected cmd: ${cmd}`)
            },
            acquireGfs() {
                return {
                    async stat(fid: string) {
                        statFid = fid
                        return { fid, name: 'clip.mp4', size: payload.length }
                    },
                }
            },
        }

        const httpPost: HighwayHttpPost = async (url, body) => {
            const headLen = body.readUInt32BE(1)
            const chunkLen = body.readUInt32BE(5)
            const head = pb.decode(body.subarray(9, 9 + headLen))
            assert.equal(head[1][8], 71)
            httpRequests.push({ url, offset: Number(head[2][3] ?? 0), chunkLen })
            return buildHighwayAckFrame(0)
        }

        const progressValues: string[] = []
        const result = await uploadGroupFileReliable(
            mockBot,
            734220204,
            filePath,
            '/',
            'clip.mp4',
            (p) => progressValues.push(p),
            { httpPost, sleepFn: async () => {} },
        )

        assert.equal(statFid, '/test-fid-1')
        assert.equal(result.fid, '/test-fid-1')
        assert.equal(httpRequests.length, 2)
        assert.equal(httpRequests[0].offset, 0)
        assert.equal(httpRequests[0].chunkLen, 512 * 1024)
        assert.equal(httpRequests[1].offset, 512 * 1024)
        assert.equal(httpRequests[1].chunkLen, payload.length - 512 * 1024)
        assert.equal(progressValues.at(-1), '100.00')

        const feedCall = oidbCalls.find((c) => c.cmd === 'OidbSvc.0x6d9_4')
        assert.ok(feedCall)
        const msgRandom = feedCall.body[5][3][3]
        assert.ok(typeof msgRandom === 'number' && msgRandom >= 0)
    } finally {
        cleanupTempFile(filePath)
    }
})

test('uploadGroupFileReliable retries transient -1002 feed error and succeeds', async () => {
    const payload = Buffer.alloc(1024, 0x11)
    const filePath = createTempFile(payload)
    try {
        let feedAttempts = 0
        const mockBot = {
            uin: 123456,
            apk: { subid: 537067735 },
            storage: {
                sig_session: Buffer.from('session-ticket'),
                ip: '127.0.0.1',
                port: 8080,
            },
            async sendOidb(cmd: string) {
                if (cmd === 'OidbSvc.0x6d6_0') {
                    return Buffer.from(
                        pb.encode({
                            4: {
                                1: {
                                    1: 0,
                                    6: 102,
                                    7: '/test-fid-retry',
                                    9: Buffer.from('check-key'),
                                    10: 0,
                                    12: 0x0100007f,
                                    14: 8080,
                                },
                            },
                        }),
                    )
                }
                if (cmd === 'OidbSvc.0x6d9_4') {
                    feedAttempts++
                    if (feedAttempts === 1) {
                        return Buffer.from(
                            pb.encode({
                                4: {
                                    5: {
                                        1: -1002n,
                                        2: 'send feed not all success. failed_count=1',
                                        4: { 1: -1002n, 2: 'transient sync delay', 3: '/test-fid-retry' },
                                    },
                                },
                            }),
                        )
                    }
                    return Buffer.from(
                        pb.encode({
                            4: {
                                5: {
                                    1: 0,
                                    4: { 1: 0, 3: '/test-fid-retry' },
                                },
                            },
                        }),
                    )
                }
                throw new Error(`unexpected cmd: ${cmd}`)
            },
        }

        const result = await uploadGroupFileReliable(mockBot, 734220204, filePath, '/', 'clip.mp4', undefined, {
            httpPost: async () => buildHighwayAckFrame(0),
            sleepFn: async () => {},
        })

        assert.equal(feedAttempts, 2)
        assert.equal(result.fid, '/test-fid-retry')
    } finally {
        cleanupTempFile(filePath)
    }
})

test('uploadGroupFileReliable forces real Highway upload if fast-upload feed returns -1002', async () => {
    const payload = Buffer.alloc(2048, 0x22)
    const filePath = createTempFile(payload)
    try {
        let feedAttempts = 0
        let httpUploads = 0
        const mockBot = {
            uin: 123456,
            apk: { subid: 537067735 },
            storage: {
                sig_session: Buffer.from('session-ticket'),
                ip: '127.0.0.1',
                port: 8080,
            },
            async sendOidb(cmd: string) {
                if (cmd === 'OidbSvc.0x6d6_0') {
                    return Buffer.from(
                        pb.encode({
                            4: {
                                1: {
                                    1: 0,
                                    6: 102,
                                    7: '/test-fid-fast',
                                    9: Buffer.from('check-key'),
                                    10: 1, // bool_file_exist = true (fast upload)
                                    12: 0x0100007f,
                                    14: 8080,
                                },
                            },
                        }),
                    )
                }
                if (cmd === 'OidbSvc.0x6d9_4') {
                    feedAttempts++
                    if (feedAttempts === 1) {
                        assert.equal(httpUploads, 0)
                        return Buffer.from(
                            pb.encode({
                                4: {
                                    5: {
                                        1: -1002n,
                                        2: 'send feed not all success. failed_count=1',
                                        4: { 1: -1002n, 2: 'missing blob', 3: '/test-fid-fast' },
                                    },
                                },
                            }),
                        )
                    }
                    assert.equal(httpUploads, 1)
                    return Buffer.from(
                        pb.encode({
                            4: {
                                5: {
                                    1: 0,
                                    4: { 1: 0, 3: '/test-fid-fast' },
                                },
                            },
                        }),
                    )
                }
                throw new Error(`unexpected cmd: ${cmd}`)
            },
        }

        const result = await uploadGroupFileReliable(mockBot, 734220204, filePath, '/', 'clip.mp4', undefined, {
            httpPost: async () => {
                httpUploads++
                return buildHighwayAckFrame(0)
            },
            sleepFn: async () => {},
        })

        assert.equal(httpUploads, 1)
        assert.equal(feedAttempts, 2)
        assert.equal(result.fid, '/test-fid-fast')
    } finally {
        cleanupTempFile(filePath)
    }
})

test('uploadGroupFileReliable falls back to TCP Highway and rejects if TCP closes prematurely', async () => {
    const payload = Buffer.alloc(300 * 1024, 0x33)
    const filePath = createTempFile(payload)

    const startTcpServer = (ackAll: boolean) =>
        new Promise<{ server: net.Server; port: number; framesReceived: number[] }>((resolve) => {
            const framesReceived: number[] = []
            const server = net.createServer((socket) => {
                let buf = Buffer.alloc(0)
                socket.on('data', (chunk) => {
                    buf = Buffer.concat([buf, chunk])
                    while (buf.length >= 9) {
                        const headLen = buf.readUInt32BE(1)
                        const bodyLen = buf.readUInt32BE(5)
                        const frameLen = 10 + headLen + bodyLen
                        if (buf.length < frameLen) break
                        buf = buf.subarray(frameLen)
                        framesReceived.push(bodyLen)
                        if (ackAll) {
                            socket.write(buildHighwayAckFrame(0))
                        } else {
                            socket.destroy()
                            return
                        }
                    }
                })
            })
            server.listen(0, '127.0.0.1', () => {
                const addr = server.address() as net.AddressInfo
                resolve({ server, port: addr.port, framesReceived })
            })
        })

    // 1. Success via TCP fallback
    const okTcp = await startTcpServer(true)
    try {
        const mockBot = {
            uin: 123456,
            apk: { subid: 537067735 },
            storage: {
                sig_session: Buffer.from('session-ticket'),
                ip: '127.0.0.1',
                port: okTcp.port,
            },
            async sendOidb(cmd: string) {
                if (cmd === 'OidbSvc.0x6d6_0') {
                    return Buffer.from(
                        pb.encode({
                            4: {
                                1: {
                                    1: 0,
                                    6: 102,
                                    7: '/test-fid-tcp',
                                    9: Buffer.from('check-key'),
                                    10: 0,
                                    12: 0x0100007f,
                                    14: okTcp.port,
                                },
                            },
                        }),
                    )
                }
                return Buffer.from(
                    pb.encode({
                        4: {
                            5: {
                                1: 0,
                                4: { 1: 0, 3: '/test-fid-tcp' },
                            },
                        },
                    }),
                )
            },
        }

        const result = await uploadGroupFileReliable(mockBot, 734220204, filePath, '/', 'clip.mp4', undefined, {
            httpPost: async () => {
                throw new Error('http highway rejected')
            },
            sleepFn: async () => {},
        })
        assert.equal(result.fid, '/test-fid-tcp')
        assert.equal(okTcp.framesReceived.length, 2)
    } finally {
        await new Promise<void>((r) => okTcp.server.close(() => r()))
    }

    // 2. Rejects if TCP closes before completing
    const badTcp = await startTcpServer(false)
    try {
        let feedCalled = false
        const mockBot = {
            uin: 123456,
            apk: { subid: 537067735 },
            storage: {
                sig_session: Buffer.from('session-ticket'),
                ip: '127.0.0.1',
                port: badTcp.port,
            },
            async sendOidb(cmd: string) {
                if (cmd === 'OidbSvc.0x6d6_0') {
                    return Buffer.from(
                        pb.encode({
                            4: {
                                1: {
                                    1: 0,
                                    6: 102,
                                    7: '/test-fid-tcp-fail',
                                    9: Buffer.from('check-key'),
                                    10: 0,
                                    12: 0x0100007f,
                                    14: badTcp.port,
                                },
                            },
                        }),
                    )
                }
                feedCalled = true
                return Buffer.alloc(0)
            },
        }

        await assert.rejects(
            () =>
                uploadGroupFileReliable(mockBot, 734220204, filePath, '/', 'clip.mp4', undefined, {
                    httpPost: async () => {
                        throw new Error('http highway rejected')
                    },
                    sleepFn: async () => {},
                }),
            (err: any) => err instanceof GfsUploadError && /closed before completion/.test(err.message),
        )
        assert.equal(feedCalled, false)
    } finally {
        await new Promise<void>((r) => badTcp.server.close(() => r()))
        cleanupTempFile(filePath)
    }
})

test('uploadViaHighwayHttp and uploadViaHighwayTcp reject non-zero MsgSegHead.RetCode and IsReset', async () => {
    const buildDetailedAck = (opts: { errorCode?: number; segRetCode?: number; isReset?: number }) => {
        const headObj: Record<number, any> = {
            3: opts.errorCode ?? 0,
        }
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

    const buf = Buffer.alloc(16 * 1024, 0x55)
    const md5 = Buffer.alloc(16, 0x11)
    const ext = Buffer.from('ext')

    await assert.rejects(
        () =>
            uploadViaHighwayHttp({
                bot: {
                    uin: 123456,
                    apk: { subid: 537067735 },
                    storage: { sig_session: Buffer.from('t'), ip: '127.0.0.1', port: 8080 },
                },
                cmd: 1005,
                source: buf,
                size: buf.length,
                md5,
                ext,
                httpPost: async () => buildDetailedAck({ errorCode: 0, segRetCode: 1001 }),
                sleepFn: async () => {},
            }),
        (err: any) => err instanceof GfsUploadError && /segRetCode=1001/.test(err.message),
    )

    const resetTcp = await new Promise<{ server: net.Server; port: number }>((resolve) => {
        const server = net.createServer((socket) => {
            let rx = Buffer.alloc(0)
            socket.on('data', (chunk) => {
                rx = Buffer.concat([rx, chunk])
                while (rx.length >= 9) {
                    const frameLen = 10 + rx.readUInt32BE(1) + rx.readUInt32BE(5)
                    if (rx.length < frameLen) break
                    rx = rx.subarray(frameLen)
                    socket.write(buildDetailedAck({ errorCode: 0, isReset: 1 }))
                }
            })
        })
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, port: (server.address() as net.AddressInfo).port })
        })
    })
    try {
        await assert.rejects(
            () =>
                uploadViaHighwayTcp({
                    bot: {
                        uin: 123456,
                        apk: { subid: 537067735 },
                        storage: { sig_session: Buffer.from('t'), ip: '127.0.0.1', port: resetTcp.port },
                    },
                    cmd: 1005,
                    source: buf,
                    size: buf.length,
                    md5,
                    ext,
                }),
            (err: any) => err instanceof GfsUploadError && /isReset=1/.test(err.message),
        )
    } finally {
        await new Promise<void>((r) => resetTcp.server.close(() => r()))
    }
})

test('uploadViaHighwayReliable supports tcp-first 1 MiB minimal frames and falls back to http with LoginSigHead', async () => {
    const payload = Buffer.alloc(1024 * 1024 + 64 * 1024, 0x6a)
    const md5 = Buffer.alloc(16, 0x22)
    const ext = Buffer.from('nt-ext')

    // 1. TCP-first with 1 MiB chunking and minimal SegHead
    const tcpChunks: Array<{
        bodyLen: number
        dataFlag: number
        hasRetry: boolean
        hasTimestamp: boolean
        segKeys: string[]
    }> = []
    const okTcp = await new Promise<{ server: net.Server; port: number }>((resolve) => {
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
                    rx = rx.subarray(frameLen)
                    tcpChunks.push({
                        bodyLen,
                        dataFlag: Number(head[1][7]),
                        hasRetry: head[1][5] !== undefined,
                        hasTimestamp: head[4] !== undefined,
                        segKeys: [1, 2, 3, 4, 5, 6, 8, 9, 10, 13]
                            .filter((tag) => head[2][tag] !== undefined)
                            .map(String),
                    })
                    socket.write(buildHighwayAckFrame(0))
                }
            })
        })
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, port: (server.address() as net.AddressInfo).port })
        })
    })
    try {
        const transport = await uploadViaHighwayReliable({
            bot: {
                uin: 123456,
                apk: { subid: 537067735 },
                storage: { sig_session: Buffer.from('ticket'), ip: '127.0.0.1', port: okTcp.port },
            },
            cmd: 1005,
            source: payload,
            size: payload.length,
            md5,
            ext,
            chunkSize: 1024 * 1024,
            allowQuickFinish: false,
            preferTransport: 'tcp',
            fallbackOnServerError: true,
            minimalSegHead: true,
            includeRetryTimes: false,
        })
        assert.equal(transport, 'tcp')
        assert.deepEqual(
            tcpChunks.map((c) => c.bodyLen),
            [1024 * 1024, 64 * 1024],
        )
        assert.equal(tcpChunks[0].dataFlag, 4096)
        assert.equal(tcpChunks[0].hasRetry, false)
        assert.equal(tcpChunks[0].hasTimestamp, false)
        assert.deepEqual(tcpChunks[0].segKeys, ['2', '3', '4', '6', '8', '9'])
    } finally {
        await new Promise<void>((r) => okTcp.server.close(() => r()))
    }

    // 2. TCP fails -> fallback to HTTP with DataFlag=16, Timestamp=0, LoginSigHead
    const rejectTcp = await new Promise<{ server: net.Server; port: number }>((resolve) => {
        const server = net.createServer((socket) => {
            let rx = Buffer.alloc(0)
            socket.on('data', (chunk) => {
                rx = Buffer.concat([rx, chunk])
                if (rx.length >= 9) {
                    const frameLen = 10 + rx.readUInt32BE(1) + rx.readUInt32BE(5)
                    if (rx.length >= frameLen) {
                        socket.write(buildHighwayAckFrame(199))
                    }
                }
            })
        })
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, port: (server.address() as net.AddressInfo).port })
        })
    })
    try {
        const httpFrames: Array<{ dataFlag: number; timestamp: number; loginType: number; loginSigHex: string }> = []
        const a2 = Buffer.from('a2-sig-bytes')
        const transport = await uploadViaHighwayReliable({
            bot: {
                uin: 123456,
                apk: { subid: 537067735 },
                sig: { tgt: a2 },
                storage: { sig_session: Buffer.from('ticket'), ip: '127.0.0.1', port: rejectTcp.port },
            },
            cmd: 1005,
            source: payload.subarray(0, 8192),
            size: 8192,
            md5,
            ext,
            chunkSize: 1024 * 1024,
            allowQuickFinish: false,
            preferTransport: 'tcp',
            fallbackOnServerError: true,
            minimalSegHead: true,
            includeRetryTimes: false,
            httpDataFlag: 16,
            httpTimestamp: 0,
            includeLocaleIdOnHttp: false,
            httpLoginSigHead: { type: 8, sig: a2, appid: 537067735 },
            httpPost: async (_url, body) => {
                const headLen = body.readUInt32BE(1)
                const head = pb.decode(body.subarray(9, 9 + headLen))
                httpFrames.push({
                    dataFlag: Number(head[1][7]),
                    timestamp: Number(head[4] ?? -1),
                    loginType: Number(head[5]?.[1] ?? 0),
                    loginSigHex: Buffer.from(head[5][2].toBuffer()).toString('hex'),
                })
                return buildHighwayAckFrame(0)
            },
            sleepFn: async () => {},
        })
        assert.equal(transport, 'http')
        assert.equal(httpFrames.length, 1)
        assert.equal(httpFrames[0].dataFlag, 16)
        assert.equal(httpFrames[0].timestamp, 0)
        assert.equal(httpFrames[0].loginType, 8)
        assert.equal(httpFrames[0].loginSigHex, a2.toString('hex'))
    } finally {
        await new Promise<void>((r) => rejectTcp.server.close(() => r()))
    }
})

test('uploadPrivateFileReliable uploads via HTTP Highway, falls back to TCP on segRetCode, and returns fid', async () => {
    const payload = Buffer.alloc(600 * 1024, 0x5a)
    const filePath = createTempFile(payload)
    const tcpChunks: number[] = []
    const okTcp = await new Promise<{ server: net.Server; port: number }>((resolve) => {
        const server = net.createServer((socket) => {
            let rx = Buffer.alloc(0)
            socket.on('data', (chunk) => {
                rx = Buffer.concat([rx, chunk])
                while (rx.length >= 9) {
                    const headLen = rx.readUInt32BE(1)
                    const bodyLen = rx.readUInt32BE(5)
                    const frameLen = 10 + headLen + bodyLen
                    if (rx.length < frameLen) break
                    rx = rx.subarray(frameLen)
                    tcpChunks.push(bodyLen)
                    socket.write(buildHighwayAckFrame(0))
                }
            })
        })
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, port: (server.address() as net.AddressInfo).port })
        })
    })

    try {
        const uniCalls: string[] = []
        const mockBot = {
            uin: 123456,
            apk: { subid: 537067735 },
            storage: {
                sig_session: Buffer.from('session-ticket'),
                ip: '127.0.0.1',
                port: okTcp.port,
            },
            async sendUni(cmd: string) {
                uniCalls.push(cmd)
                if (cmd === 'OfflineFilleHandleSvr.pb_ftn_CMD_REQ_APPLY_UPLOAD_V3-1700') {
                    return Buffer.from(
                        pb.encode({
                            19: {
                                10: 0,
                                90: Buffer.from('/private-video-fid'),
                                110: 0,
                                220: Buffer.from('check-key-priv'),
                            },
                        }),
                    )
                }
                if (cmd === 'OfflineFilleHandleSvr.pb_ftn_CMD_REQ_UPLOAD_SUCC-800') {
                    return Buffer.alloc(0)
                }
                throw new Error(`unexpected cmd: ${cmd}`)
            },
        }

        let capturedProto3: any = null
        const res = await uploadPrivateFileReliable(mockBot, 731766106, filePath, 'original.mp4', undefined, {
            httpPost: async () => {
                const head = Buffer.from(pb.encode({ 2: { 5: 1001 }, 3: 0 }))
                const prefix = Buffer.allocUnsafe(9)
                prefix.writeUInt8(40, 0)
                prefix.writeUInt32BE(head.length, 1)
                prefix.writeUInt32BE(0, 5)
                return Buffer.concat([prefix, head, Buffer.from([41])])
            },
            sleepFn: async () => {},
            sendFileMessage: async (_bot, _userId, proto3) => {
                capturedProto3 = proto3
                return { result: 0, data: { message_id: 'c2c-msg-id-1' } }
            },
        })

        assert.equal(res.message_id, 'c2c-msg-id-1')
        assert.equal(res.fid, '/private-video-fid')
        assert.equal(res.size, payload.length)
        assert.equal(
            tcpChunks.reduce((a, b) => a + b, 0),
            payload.length,
        )
        assert.deepEqual(uniCalls, [
            'OfflineFilleHandleSvr.pb_ftn_CMD_REQ_APPLY_UPLOAD_V3-1700',
            'OfflineFilleHandleSvr.pb_ftn_CMD_REQ_UPLOAD_SUCC-800',
        ])
        assert.equal(String(capturedProto3[2][1][5]), 'original.mp4')
    } finally {
        await new Promise<void>((r) => okTcp.server.close(() => r()))
        cleanupTempFile(filePath)
    }
})
