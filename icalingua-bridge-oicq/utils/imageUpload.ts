import fs from 'fs'
import { pb } from 'oicq-icalingua-plus-plus'
import {
    ensureHighwayChannel,
    int32IpToStr,
    uploadViaHighwayHttp,
    uploadViaHighwayReliable,
    uploadViaHighwayTcp,
    type HighwayEndpoint,
    type HighwayHttpPost,
} from './gfsUpload'
import { hashNTMediaBufferReliable, hashNTMediaReliable, NT_MEDIA_BLOCK_SIZE } from './ntMediaHash'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getNTMediaScene, requestNTMedia } = require('oicq-icalingua-plus-plus/lib/message/nt-media')

const LEGACY_IMAGE_TCP_MAX_CHUNK = 256 * 1024
const LEGACY_IMAGE_HTTP_MAX_CHUNK = 512 * 1024
const LEGACY_IMAGE_MIN_CHUNK = 32 * 1024
const MAX_LEGACY_ENDPOINTS = 4

const IMG_EXTS: Record<number, string> = {
    3: 'png',
    4: 'face',
    1000: 'jpg',
    1001: 'png',
    1002: 'webp',
    1003: 'jpg',
    1005: 'bmp',
    2000: 'gif',
    2001: 'png',
}

export interface ImageUploadDeps {
    httpPost?: HighwayHttpPost
    sleepFn?: (ms: number) => Promise<void>
    preferTransport?: 'tcp' | 'http'
    connectTimeoutMs?: number
}

const normalizeProtoArray = (val: any): any[] => {
    if (val === undefined || val === null) return []
    return Array.isArray(val) ? val : [val]
}

export function resolveLegacyImageChunkSize(serverBlockSize: unknown, defaultMaxBytes: number): number {
    const parsed = Number(serverBlockSize ?? 0)
    if (Number.isFinite(parsed) && parsed >= LEGACY_IMAGE_MIN_CHUNK && parsed <= defaultMaxBytes) {
        return Math.floor(parsed)
    }
    return defaultMaxBytes
}

export function collectLegacyImageEndpoints(bot: any, rspItem: any, c2c: boolean): HighwayEndpoint[] {
    const j = c2c ? 1 : 0
    const rawIps = normalizeProtoArray(rspItem?.[6 + j])
    const rawPorts = normalizeProtoArray(rspItem?.[7 + j])
    const endpoints: HighwayEndpoint[] = []
    const seen = new Set<string>()

    const addEndpoint = (rawIp: any, rawPort: any) => {
        if (rawIp === undefined || rawIp === null || rawIp === '') return
        const ip = int32IpToStr(rawIp)
        const port = Number(rawPort || 0)
        if (!ip || ip === '0.0.0.0' || !Number.isFinite(port) || port <= 0) return
        const key = `${ip}:${port}`
        if (seen.has(key)) return
        seen.add(key)
        endpoints.push({ ip, port })
    }

    if (bot?.storage?.ip === 'v6.htdata.qq.com' && Number(bot?.storage?.port) > 0) {
        addEndpoint(bot.storage.ip, bot.storage.port)
    }

    const fallbackPort = Number(rawPorts[0] ?? bot?.storage?.port ?? 80)
    for (let k = 0; k < rawIps.length; k++) {
        addEndpoint(rawIps[k], rawPorts[k] ?? fallbackPort)
    }

    if (bot?.storage?.ip && Number(bot?.storage?.port) > 0) {
        addEndpoint(bot.storage.ip, bot.storage.port)
    }

    return endpoints.slice(0, MAX_LEGACY_ENDPOINTS)
}

async function readStreamToBuffer(readable: AsyncIterable<Buffer | Uint8Array>): Promise<Buffer> {
    const chunks: Buffer[] = []
    for await (const chunk of readable) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
}

export async function resolveImageUploadSource(img: any): Promise<Buffer | string | null> {
    if (Buffer.isBuffer(img?._rawBuffer) && img._rawBuffer.length > 0) {
        return img._rawBuffer
    }
    if (typeof img?.tmpfile === 'string' && img.tmpfile && fs.existsSync(img.tmpfile)) {
        return img.tmpfile
    }
    if (typeof img?._localFilePath === 'string' && img._localFilePath && fs.existsSync(img._localFilePath)) {
        return img._localFilePath
    }
    if (img?.readable && !img.readable.destroyed && !img.readable.readableEnded) {
        const buf = await readStreamToBuffer(img.readable)
        if (buf.length > 0) {
            img._rawBuffer = buf
            return buf
        }
    }
    return null
}

async function validateImageSourceSize(source: Buffer | string, expectedSize: number): Promise<void> {
    const actualSize = Buffer.isBuffer(source) ? source.length : (await fs.promises.stat(source)).size
    if (actualSize <= 0) {
        throw new Error('待上传图片内容为空')
    }
    if (expectedSize > 0 && actualSize !== expectedSize) {
        throw new Error(`待上传图片大小不一致 (expected=${expectedSize}, actual=${actualSize})`)
    }
}

async function requestLegacyPicUp(bot: any, target: number, imgs: any[], c2c: boolean): Promise<any[]> {
    if (c2c) {
        const req = imgs.map((v) => ({
            1: bot.uin,
            2: target,
            3: 0,
            4: v.md5,
            5: v.size,
            6: v.md5.toString('hex'),
            7: 5,
            8: 9,
            10: 0,
            12: 1,
            13: v.original ? 1 : 0,
            16: v.type,
            17: bot?.apk?.version,
            22: 0,
        }))
        const body = pb.encode({
            1: 1,
            2: req,
        })
        const blob = await bot.sendUni('LongConn.OffPicUp', body)
        return normalizeProtoArray(pb.decode(blob)?.[2])
    }

    const req = imgs.map((v) => ({
        1: target,
        2: bot.uin,
        3: 0,
        4: v.md5,
        5: v.size,
        6: v.md5.toString('hex'),
        7: 5,
        8: 9,
        9: 1,
        10: v.width,
        11: v.height,
        12: v.type,
        13: bot?.apk?.version,
        14: 0,
        15: 1052,
        16: v.original ? 1 : 0,
        18: 0,
        19: 0,
    }))
    const body = pb.encode({
        1: 3,
        2: 1,
        3: req,
    })
    const blob = await bot.sendUni('ImgStore.GroupPicUp', body)
    return normalizeProtoArray(pb.decode(blob)?.[3])
}

async function uploadLegacySingleImageHighway(
    bot: any,
    params: {
        cmd: number
        source: Buffer | string
        size: number
        md5: Buffer
        ticket: Buffer
        endpoints: HighwayEndpoint[]
        tcpChunkSize: number
        httpChunkSize: number
    },
    deps: ImageUploadDeps = {},
): Promise<{ transport: 'tcp' | 'http'; endpoint: HighwayEndpoint }> {
    const { cmd, source, size, md5, ticket, endpoints, tcpChunkSize, httpChunkSize } = params
    const preferTransport: 'tcp' | 'http' = deps.preferTransport ?? (deps.httpPost ? 'http' : 'tcp')

    const tryTcp = async (endpoint: HighwayEndpoint) => {
        await uploadViaHighwayTcp({
            bot,
            cmd,
            source,
            size,
            md5,
            endpoint,
            ticket,
            chunkSize: tcpChunkSize,
            allowQuickFinish: false,
            minimalSegHead: true,
            includeRetryTimes: false,
            includeLocaleId: true,
            dataFlag: 4096,
            connectTimeoutMs: deps.connectTimeoutMs ?? 15_000,
        })
        return { transport: 'tcp' as const, endpoint }
    }

    const tryHttp = async (endpoint: HighwayEndpoint) => {
        const httpEndpoint = endpoint.port === 443 ? { ip: endpoint.ip, port: 80 } : endpoint
        await uploadViaHighwayHttp({
            bot,
            cmd,
            source,
            size,
            md5,
            endpoint: httpEndpoint,
            ticket,
            chunkSize: httpChunkSize,
            allowQuickFinish: false,
            minimalSegHead: true,
            includeRetryTimes: false,
            includeLocaleId: true,
            dataFlag: 4096,
            httpPost: deps.httpPost,
            sleepFn: deps.sleepFn,
        })
        return { transport: 'http' as const, endpoint: httpEndpoint }
    }

    let lastError: unknown = null
    for (const endpoint of endpoints) {
        const attempts = preferTransport === 'http' ? [tryHttp, tryTcp] : [tryTcp, tryHttp]
        for (const attempt of attempts) {
            try {
                return await attempt(endpoint)
            } catch (err) {
                lastError = err
                console.warn('[imageUpload] legacy highway attempt failed:', {
                    cmd,
                    endpoint,
                    size,
                    error: err instanceof Error ? err.message : String(err),
                })
            }
        }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError || '图片 Highway 上传失败'))
}

async function uploadLegacyImagesBatch(
    bot: any,
    target: number,
    imgs: any[],
    c2c: boolean,
    deps: ImageUploadDeps,
    retriedDownloadSet: Set<any>,
): Promise<void> {
    if (!imgs.length) return
    const j = c2c ? 1 : 0
    const rsp = await requestLegacyPicUp(bot, target, imgs, c2c)

    for (let i = 0; i < imgs.length; i++) {
        const img = imgs[i]
        const v = rsp[i]
        if (!v) {
            throw new Error(`图片上传申请响应缺失 (index=${i})`)
        }
        const resultCode = Number(v[2 + j] ?? 0)
        if (resultCode !== 0) {
            throw new Error(String(v[3 + j] || `图片上传申请失败 (${resultCode})`))
        }

        const rawFid = c2c ? v[10] : v[9]
        const fid = c2c ? (rawFid?.toBuffer ? rawFid.toBuffer() : Buffer.isBuffer(rawFid) ? rawFid : undefined) : rawFid
        if (fid === undefined || fid === null || (Buffer.isBuffer(fid) && fid.length === 0)) {
            throw new Error('图片上传申请响应缺少 fid')
        }
        img.setFid(fid)

        if (v[4 + j]) {
            img.deleteTmpFile()
            continue
        }

        let source = await resolveImageUploadSource(img)
        if (!source && img.address && !retriedDownloadSet.has(img)) {
            retriedDownloadSet.add(img)
            const prevMd5 = Buffer.isBuffer(img.md5) ? Buffer.from(img.md5) : null
            const prevSize = Number(img.size || 0)
            await img.download()
            if (img.downloadError) {
                throw img.downloadError
            }
            source = await resolveImageUploadSource(img)
            if (source && (!prevMd5 || !prevMd5.equals(img.md5) || prevSize !== Number(img.size || 0))) {
                await uploadLegacyImagesBatch(bot, target, [img], c2c, deps, retriedDownloadSet)
                continue
            }
        }
        if (!source) {
            img.deleteCache?.()
            throw new Error('图片二进制数据缺失，无法上传到服务器')
        }

        await validateImageSourceSize(source, Number(img.size || 0))
        if (!Buffer.isBuffer(img.md5) || img.md5.length !== 16) {
            throw new Error('待上传图片缺少有效 MD5')
        }

        const rawTicket = v[8 + j]
        const ticket: Buffer | null = rawTicket?.toBuffer
            ? Buffer.from(rawTicket.toBuffer())
            : Buffer.isBuffer(rawTicket)
              ? rawTicket
              : null
        if (!ticket || !ticket.length) {
            throw new Error('图片上传申请响应缺少上传凭证 (uKey)')
        }

        let endpoints = collectLegacyImageEndpoints(bot, v, c2c)
        if (endpoints.length === 0) {
            const ch = await ensureHighwayChannel(bot)
            endpoints = [{ ip: ch.ip, port: ch.port }]
        }

        const rawBlockSize = v[c2c ? 13 : 11]
        const tcpChunkSize = resolveLegacyImageChunkSize(rawBlockSize, LEGACY_IMAGE_TCP_MAX_CHUNK)
        const httpChunkSize = resolveLegacyImageChunkSize(rawBlockSize, LEGACY_IMAGE_HTTP_MAX_CHUNK)

        const { transport, endpoint } = await uploadLegacySingleImageHighway(
            bot,
            {
                cmd: c2c ? 1 : 2,
                source,
                size: Number(img.size),
                md5: img.md5,
                ticket,
                endpoints,
                tcpChunkSize,
                httpChunkSize,
            },
            deps,
        )

        img.deleteTmpFile()
        console.info('[imageUpload] completed', {
            mode: 'legacy',
            c2c,
            target,
            size: img.size,
            original: Boolean(img.original),
            transport,
            endpoint: `${endpoint.ip}:${endpoint.port}`,
        })
    }
}

export async function uploadLegacyImagesReliable(
    bot: any,
    target: number,
    imgs: any[],
    c2c: boolean,
    deps: ImageUploadDeps = {},
): Promise<void> {
    if (!imgs.length) return
    await uploadLegacyImagesBatch(bot, target, imgs, c2c, deps, new Set())
}

async function ensureNTImageHashes(img: any, source: Buffer | string | null): Promise<void> {
    const expectedCount = Math.max(1, Math.ceil(Number(img.size || 0) / NT_MEDIA_BLOCK_SIZE))
    const hasValidStream =
        Buffer.isBuffer(img.sha1) &&
        img.sha1.length === 20 &&
        Array.isArray(img.sha1Stream) &&
        img.sha1Stream.length === expectedCount
    if (hasValidStream) return
    if (!source) return
    if (Buffer.isBuffer(source)) {
        const hashed = hashNTMediaBufferReliable(source)
        img.sha1 = hashed.sha1
        img.sha1Stream = hashed.sha1Stream
        return
    }
    const hashed = await hashNTMediaReliable(
        fs.createReadStream(source, { highWaterMark: 256 * 1024 }),
        Number(img.size),
    )
    img.sha1 = hashed.sha1
    img.sha1Stream = hashed.sha1Stream
}

export async function uploadNTImageReliable(img: any, scene: any, deps: ImageUploadDeps = {}): Promise<void> {
    const bot = img.c
    try {
        if (img.downloadError) {
            throw img.downloadError
        }

        let source = await resolveImageUploadSource(img)
        if (source) {
            await ensureNTImageHashes(img, source)
        }

        const request = () =>
            requestNTMedia.call(
                bot,
                scene,
                img.c2c,
                1,
                {
                    1: img.size,
                    2: img.md5.toString('hex'),
                    3: img.sha1.toString('hex'),
                    4: img.md5.toString('hex') + '.' + (IMG_EXTS[img.type] || 'jpg'),
                    5: { 1: 1, 2: img.type, 3: 0, 4: 0 },
                    6: img.width,
                    7: img.height,
                    8: 0,
                    9: img.original ? 1 : 0,
                },
                {
                    1: img.as_face ? 1 : 0,
                    [img.c2c ? 11 : 12]: { 1: img.as_face ? 1 : 0, 3: 0, 4: 0, 10: 0, 34: 0 },
                },
            )

        let rsp = await request()
        if (rsp.ukey && !source) {
            if (!img.address) {
                img.deleteCache?.()
                throw new Error('QQNT 图片数据缺失，无法上传到服务器')
            }
            const prevSha1 = Buffer.isBuffer(img.sha1) ? Buffer.from(img.sha1) : null
            await img.download()
            if (img.downloadError) {
                throw img.downloadError
            }
            source = await resolveImageUploadSource(img)
            if (!source) {
                throw new Error('QQNT 图片下载后仍缺少可读数据')
            }
            await ensureNTImageHashes(img, source)
            if (!prevSha1 || !prevSha1.equals(img.sha1)) {
                rsp = await request()
            }
        }

        let transport: 'fast' | 'tcp' | 'http' = 'fast'
        if (rsp.ukey) {
            if (!source) {
                throw new Error('QQNT 图片数据缺失，无法上传到服务器')
            }
            await validateImageSourceSize(source, Number(img.size || 0))
            await ensureNTImageHashes(img, source)
            const servers = normalizeProtoArray(rsp.upload?.[3])
            const ext = pb.encode({
                1: String(rsp.info[1][2]),
                2: rsp.ukey,
                5: {
                    1: servers.filter(Boolean).map((server: any) => ({
                        1: { 1: 1, 2: int32IpToStr(server[1]) },
                        2: Number(server[2]),
                    })),
                },
                6: rsp.info,
                10: NT_MEDIA_BLOCK_SIZE,
                11: { 1: img.sha1Stream },
            })
            const rawA2 = bot?.sig?.tgt
            const a2Buf = Buffer.isBuffer(rawA2) ? rawA2 : rawA2 instanceof Uint8Array ? Buffer.from(rawA2) : null
            const httpLoginSigHead =
                a2Buf && a2Buf.length > 0
                    ? { type: 8, sig: a2Buf, appid: Number(bot?.apk?.subid ?? 537067735) }
                    : undefined
            const preferTransport: 'http' | 'tcp' = deps.preferTransport ?? (deps.httpPost ? 'http' : 'tcp')
            transport = await uploadViaHighwayReliable({
                bot,
                cmd: img.c2c ? 1003 : 1004,
                source,
                size: Number(img.size),
                md5: img.md5,
                ext,
                chunkSize: NT_MEDIA_BLOCK_SIZE,
                allowQuickFinish: false,
                preferTransport,
                fallbackOnServerError: true,
                minimalSegHead: true,
                includeRetryTimes: false,
                httpDataFlag: 16,
                httpTimestamp: 0,
                includeLocaleIdOnHttp: false,
                httpLoginSigHead,
                httpPost: deps.httpPost,
                sleepFn: deps.sleepFn,
                connectTimeoutMs: deps.connectTimeoutMs,
            })
        }

        img.fid = String(rsp.info[1][2])
        delete img.elem[img.c2c ? 4 : 8]
        img.elem[53] = {
            1: 48,
            2: {
                1: rsp.upload[6][1],
                2: rsp.upload[6][2] || {
                    1: { 1: img.as_face ? 1 : 0, [img.c2c ? 11 : 12]: {} },
                    1001: img.c2c ? 1 : 2,
                    1002: img.c2c ? 1 : 2,
                    1003: img.fid,
                },
            },
            3: img.c2c ? 10 : 20,
        }

        console.info('[imageUpload] completed', {
            mode: 'nt',
            c2c: Boolean(img.c2c),
            size: img.size,
            original: Boolean(img.original),
            transport,
        })
    } finally {
        img.deleteTmpFile()
    }
}

export async function uploadImagesReliable(
    this: any,
    target: number,
    imgs: any[],
    c2c = false,
    deps: ImageUploadDeps = {},
): Promise<void> {
    if (!Array.isArray(imgs) || imgs.length === 0) return
    const scene = imgs.some((img) => img.nt) && getNTMediaScene.call(this, target, c2c)
    try {
        for (let n = 0; n < imgs.length; n += 20) {
            const legacy: any[] = []
            const tasks: Promise<void>[] = []
            for (const img of imgs.slice(n, n + 20)) {
                if (scene && img.nt && (img.sha1 || img.downloadError)) {
                    tasks.push(img.uploadNT(scene))
                } else {
                    legacy.push(img)
                }
            }
            if (legacy.length > 0) {
                tasks.push(uploadLegacyImagesReliable(this, target, legacy, c2c, deps))
            }
            const results = await Promise.allSettled(tasks)
            const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
            if (failure) {
                throw failure.reason
            }
        }
    } catch (e) {
        for (const img of imgs) {
            img.deleteTmpFile?.()
        }
        throw e
    }
}
