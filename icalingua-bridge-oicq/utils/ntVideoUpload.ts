import crypto from 'crypto'
import { execFile } from 'child_process'
import fs from 'fs'
import { promisify } from 'util'
import { pb } from 'oicq-icalingua-plus-plus'
import { int32IpToStr, uploadViaHighwayReliable, type HighwayHttpPost } from './gfsUpload'
import { hashNTMediaBufferReliable, hashNTMediaReliable, NT_MEDIA_BLOCK_SIZE } from './ntMediaHash'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getNTMediaScene } = require('oicq-icalingua-plus-plus/lib/message/nt-media')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getOffNTVideoUrl, getGroupNTVideoUrl } = require('oicq-icalingua-plus-plus/lib/message/ptt')

const execFileAsync = promisify(execFile)

// Minimal valid 16x16 baseline JPEG fallback used only if thumbnail extraction fails.
const DEFAULT_VIDEO_THUMBNAIL_JPEG = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
    'base64',
)

const BUF_EMPTY = Buffer.alloc(0)
const VIDEO_PB_RESERVE = Buffer.from([0x80, 0x01, 0x00])
const PREPARED_VIDEO_CACHE_MAX = 64
const NT_HIGHWAY_BLOCK_SIZE = NT_MEDIA_BLOCK_SIZE

export class NTVideoSceneUnavailableError extends Error {
    constructor(message = '无法解析 QQNT 视频接收方场景信息') {
        super(message)
        this.name = 'NTVideoSceneUnavailableError'
    }
}

export type VideoMetaHints = {
    width?: number
    height?: number
    duration?: number
}

export type PreparedNTVideo = {
    video: {
        size: number
        md5: Buffer
        md5Hex: string
        sha1: Buffer
        sha1Hex: string
        sha1Stream: Buffer[]
        width: number
        height: number
        durationSec: number
    }
    thumb: {
        buffer: Buffer
        size: number
        md5: Buffer
        md5Hex: string
        sha1: Buffer
        sha1Hex: string
        sha1Stream: Buffer[]
        width: number
        height: number
    }
}

type PreparedCacheEntry = {
    size: number
    prepared: PreparedNTVideo
}

const preparedVideoCache = new Map<string, PreparedCacheEntry>()

export const resetPreparedNTVideoCacheForTest = () => {
    preparedVideoCache.clear()
}

export function parseJpegDimensions(buf: Buffer): { width: number; height: number } | null {
    if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
        return null
    }
    let offset = 2
    while (offset + 3 < buf.length) {
        if (buf[offset] !== 0xff) {
            offset += 1
            continue
        }
        while (offset < buf.length && buf[offset] === 0xff) {
            offset += 1
        }
        if (offset >= buf.length) break
        const marker = buf[offset]
        offset += 1
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x00) continue
        if (offset + 1 >= buf.length) break
        const segLen = buf.readUInt16BE(offset)
        if (segLen < 2 || offset + segLen > buf.length) break
        const isSof =
            (marker >= 0xc0 && marker <= 0xc3) ||
            (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) ||
            (marker >= 0xcd && marker <= 0xcf)
        if (isSof && segLen >= 7) {
            const height = buf.readUInt16BE(offset + 3)
            const width = buf.readUInt16BE(offset + 5)
            if (width > 0 && height > 0) {
                return { width, height }
            }
            return null
        }
        offset += segLen
    }
    return null
}

async function probeVideoMeta(
    filePath: string,
    hints: VideoMetaHints | undefined,
    ffprobePath: string,
): Promise<{ width: number; height: number; durationSec: number }> {
    let width = Number(hints?.width || 0)
    let height = Number(hints?.height || 0)
    let duration = Number(hints?.duration || 0)

    try {
        const { stdout } = await execFileAsync(
            ffprobePath,
            ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format', filePath],
            { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
        )
        const parsed = JSON.parse(String(stdout || '{}'))
        const streams = Array.isArray(parsed?.streams) ? parsed.streams : []
        const vStream = streams.find((s: any) => s?.codec_type === 'video')
        if (vStream) {
            let w = Number(vStream.width || 0)
            let h = Number(vStream.height || 0)
            const rotateTag = Number(vStream?.tags?.rotate ?? NaN)
            const sideDataRotate = Array.isArray(vStream?.side_data_list)
                ? Number(vStream.side_data_list.find((d: any) => d?.rotation !== undefined)?.rotation ?? NaN)
                : NaN
            const rotation = Number.isFinite(rotateTag) ? rotateTag : sideDataRotate
            if (Number.isFinite(rotation) && Math.abs(Math.round(rotation)) % 180 === 90) {
                const tmp = w
                w = h
                h = tmp
            }
            if (w > 0 && h > 0) {
                width = w
                height = h
            }
            const streamDuration = Number(vStream.duration || 0)
            if (Number.isFinite(streamDuration) && streamDuration > 0) {
                duration = streamDuration
            }
        }
        const fmtDuration = Number(parsed?.format?.duration || 0)
        if ((!Number.isFinite(duration) || duration <= 0) && Number.isFinite(fmtDuration) && fmtDuration > 0) {
            duration = fmtDuration
        }
    } catch {
        // Fall back to client hints / defaults when ffprobe is unavailable or fails
    }

    return {
        width: width > 0 ? Math.round(width) : 1280,
        height: height > 0 ? Math.round(height) : 720,
        durationSec: duration > 0 ? Math.max(1, Math.round(duration)) : 1,
    }
}

async function extractVideoThumbnail(
    filePath: string,
    ffmpegPath: string,
    fallbackWidth: number,
    fallbackHeight: number,
): Promise<{ buffer: Buffer; width: number; height: number }> {
    try {
        const { stdout } = await execFileAsync(
            ffmpegPath,
            [
                '-y',
                '-i',
                filePath,
                '-frames:v',
                '1',
                '-vf',
                "scale='min(720,iw)':'min(720,ih)':force_original_aspect_ratio=decrease",
                '-q:v',
                '4',
                '-f',
                'image2pipe',
                '-vcodec',
                'mjpeg',
                'pipe:1',
            ],
            { encoding: 'buffer', timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
        )
        const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
        if (buf.length > 0) {
            const dims = parseJpegDimensions(buf)
            return {
                buffer: buf,
                width: dims?.width ?? fallbackWidth,
                height: dims?.height ?? fallbackHeight,
            }
        }
    } catch {
        // Fallback to minimal JPEG thumbnail below
    }
    return {
        buffer: DEFAULT_VIDEO_THUMBNAIL_JPEG,
        width: 1,
        height: 1,
    }
}

async function* tapMd5(readable: AsyncIterable<Buffer>, md5Hash: crypto.Hash): AsyncIterable<Buffer> {
    for await (const chunk of readable) {
        md5Hash.update(chunk)
        yield chunk
    }
}

export async function prepareVideoForNTVideo(
    filePath: string,
    fileHash: string,
    hints?: VideoMetaHints,
    execPaths?: { ffmpegPath?: string; ffprobePath?: string },
): Promise<PreparedNTVideo> {
    const stat = await fs.promises.stat(filePath)
    if (!stat.isFile() || stat.size <= 0) {
        throw new Error('待发送视频文件为空或不存在')
    }

    const cached = preparedVideoCache.get(fileHash)
    if (cached && cached.size === stat.size) {
        preparedVideoCache.delete(fileHash)
        preparedVideoCache.set(fileHash, cached)
        return cached.prepared
    }

    const ffmpegPath = execPaths?.ffmpegPath || 'ffmpeg'
    const ffprobePath = execPaths?.ffprobePath || 'ffprobe'

    const meta = await probeVideoMeta(filePath, hints, ffprobePath)
    const thumb = await extractVideoThumbnail(filePath, ffmpegPath, meta.width, meta.height)

    const md5Hash = crypto.createHash('md5')
    const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 })
    const { sha1, sha1Stream } = await hashNTMediaReliable(tapMd5(stream, md5Hash), stat.size)
    const videoMd5 = md5Hash.digest()
    const videoSha1 = Buffer.from(sha1)

    const thumbMd5 = crypto.createHash('md5').update(thumb.buffer).digest()
    const { sha1: thumbSha1, sha1Stream: thumbSha1Stream } = hashNTMediaBufferReliable(thumb.buffer)

    const prepared: PreparedNTVideo = {
        video: {
            size: stat.size,
            md5: videoMd5,
            md5Hex: videoMd5.toString('hex'),
            sha1: videoSha1,
            sha1Hex: videoSha1.toString('hex'),
            sha1Stream: sha1Stream.map((b) => Buffer.from(b)),
            width: meta.width,
            height: meta.height,
            durationSec: meta.durationSec,
        },
        thumb: {
            buffer: thumb.buffer,
            size: thumb.buffer.length,
            md5: thumbMd5,
            md5Hex: thumbMd5.toString('hex'),
            sha1: thumbSha1,
            sha1Hex: thumbSha1.toString('hex'),
            sha1Stream: thumbSha1Stream.map((b) => Buffer.from(b)),
            width: thumb.width,
            height: thumb.height,
        },
    }

    if (preparedVideoCache.size >= PREPARED_VIDEO_CACHE_MAX) {
        const oldestKey = preparedVideoCache.keys().next().value
        if (oldestKey !== undefined) preparedVideoCache.delete(oldestKey)
    }
    preparedVideoCache.set(fileHash, { size: stat.size, prepared })
    return prepared
}

export function buildNTVideoUploadReq(params: {
    seqId: number
    scene: Record<number, any>
    c2c: boolean
    video: {
        size: number
        md5Hex: string
        sha1Hex: string
        width: number
        height: number
        durationSec: number
    }
    thumb: {
        size: number
        md5Hex: string
        sha1Hex: string
        width: number
        height: number
    }
    randomId?: number
}): Uint8Array {
    const { seqId, scene, c2c, video, thumb } = params
    const randomId = params.randomId ?? crypto.randomBytes(4).readUInt32BE()

    return pb.encode({
        1: {
            1: { 1: seqId, 2: 100 },
            2: { 101: 2, 102: 2, 103: 0, 200: c2c ? 1 : 2, ...scene },
            3: { 1: 2 },
        },
        2: {
            1: [
                {
                    1: {
                        1: video.size,
                        2: video.md5Hex,
                        3: video.sha1Hex,
                        4: `${video.md5Hex}.mp4`,
                        5: { 1: 2, 2: 0, 3: 0, 4: 0 },
                        6: video.width,
                        7: video.height,
                        8: video.durationSec,
                        9: 0,
                    },
                    2: 0,
                },
                {
                    1: {
                        1: thumb.size,
                        2: thumb.md5Hex,
                        3: thumb.sha1Hex,
                        4: `${thumb.md5Hex}.jpg`,
                        5: { 1: 1, 2: 1000, 3: 0, 4: 0 },
                        6: thumb.width,
                        7: thumb.height,
                        8: 0,
                        9: 0,
                    },
                    2: 100,
                },
            ],
            2: 1,
            3: 0,
            4: randomId,
            5: 2,
            6: {
                1: { 1: 0, 2: '' },
                2: { 1: 0, 2: 0, 3: VIDEO_PB_RESERVE },
                3: { 11: BUF_EMPTY, 12: BUF_EMPTY, 13: BUF_EMPTY },
                10: 0,
            },
            7: 0,
            8: 0,
            9: {},
        },
    })
}

const normalizeProtoArray = (val: any): any[] => {
    if (!val) return []
    return Array.isArray(val) ? val : [val]
}

export type ParsedNTVideoUploadResp = {
    msgInfoBuf: Buffer
    msgInfoBodies: any[]
    videoBody: any
    thumbBody?: any
    fileUuid: string
    thumbFileUuid: string
    mainUkey: string
    mainServers: any[]
    thumbUkey: string
    thumbServers: any[]
}

export function parseNTVideoUploadResp(rsp: any, videoSha1Hex: string, thumbSha1Hex?: string): ParsedNTVideoUploadResp {
    const head = rsp?.[1]
    if (head?.[2]) {
        throw new Error(`QQNT 视频上传申请失败 (${head[2]}): ${head[3] || ''}`)
    }
    const upload = rsp?.[2]
    const msgInfoProto = upload?.[6]
    if (!msgInfoProto) {
        throw new Error('QQNT 视频上传响应缺少 MsgInfo')
    }
    const msgInfoBuf =
        typeof msgInfoProto?.toBuffer === 'function'
            ? Buffer.from(msgInfoProto.toBuffer())
            : Buffer.from(pb.encode(msgInfoProto))
    const msgInfoBodies = normalizeProtoArray(msgInfoProto?.[1])
    const videoBody =
        msgInfoBodies.find((b) => String(b?.[1]?.[1]?.[3] ?? '').toLowerCase() === videoSha1Hex.toLowerCase()) ||
        msgInfoBodies.find((b) => Number(b?.[1]?.[6] ?? 0) === 0) ||
        msgInfoBodies[0]
    if (!videoBody?.[1]?.[2]) {
        throw new Error('QQNT 视频上传响应缺少匹配的视频文件信息')
    }

    const fileUuid = String(videoBody[1][2])
    const thumbBody =
        (thumbSha1Hex
            ? msgInfoBodies.find((b) => String(b?.[1]?.[1]?.[3] ?? '').toLowerCase() === thumbSha1Hex.toLowerCase())
            : undefined) ||
        msgInfoBodies.find((b) => Number(b?.[1]?.[6] ?? 0) === 100) ||
        msgInfoBodies.find((b) => b !== videoBody)
    const thumbFileUuid = String(thumbBody?.[1]?.[2] ?? fileUuid)
    const mainUkey = String(upload?.[1] ?? '')
    const mainServers = normalizeProtoArray(upload?.[3])

    // NTV2RichMedia.UploadResp.SubFileInfos is field 10 (thumbnail SubType = 100)
    const subFileInfos = normalizeProtoArray(upload?.[10])
    const thumbSub = subFileInfos.find((s) => Number(s?.[1] ?? 0) === 100) || subFileInfos[0]
    const thumbUkey = String(thumbSub?.[2] ?? '')
    const subServers = normalizeProtoArray(thumbSub?.[4])
    const thumbServers = subServers.length > 0 ? subServers : mainServers

    return {
        msgInfoBuf,
        msgInfoBodies,
        videoBody,
        thumbBody,
        fileUuid,
        thumbFileUuid,
        mainUkey,
        mainServers,
        thumbUkey,
        thumbServers,
    }
}

export function buildNTVideoHighwayExt(params: {
    fileUuid: string
    ukey: string
    servers: any[]
    msgInfoBodies: any[]
    sha1Stream: Buffer[]
}): Uint8Array {
    const { fileUuid, ukey, servers, msgInfoBodies, sha1Stream } = params
    return pb.encode({
        1: fileUuid,
        2: ukey,
        5: {
            1: servers.filter(Boolean).map((server) => ({
                1: { 1: 1, 2: int32IpToStr(server[1]) },
                2: Number(server[2]),
            })),
        },
        6: msgInfoBodies,
        10: NT_HIGHWAY_BLOCK_SIZE,
        11: { 1: sha1Stream },
    })
}

export type DecodedNTVideoMeta = {
    size?: number
    width?: number
    height?: number
    duration?: number
}

export function decodeNTVideoMsgInfoMeta(fid?: string): DecodedNTVideoMeta | null {
    if (!fid || typeof fid !== 'string' || !fid.startsWith('protobuf://')) {
        return null
    }
    try {
        const buf = Buffer.from(fid.slice('protobuf://'.length), 'base64')
        if (!buf.length) return null
        const decoded = pb.decode(buf)
        const bodies = normalizeProtoArray(decoded?.[1])
        const videoBody = bodies.find((b) => Number(b?.[1]?.[6] ?? 0) !== 100) || bodies[0]
        const info = videoBody?.[1]?.[1]
        if (!info) return null
        const size = Number(info[1] || 0)
        const width = Number(info[6] || 0)
        const height = Number(info[7] || 0)
        const duration = Number(info[8] || 0)
        return {
            ...(size > 0 ? { size } : {}),
            ...(width > 0 ? { width } : {}),
            ...(height > 0 ? { height } : {}),
            ...(duration > 0 ? { duration } : {}),
        }
    } catch {
        return null
    }
}

export type UploadNTVideoResult = {
    msgInfoBuf: Buffer
    playUrl: string
    width: number
    height: number
    durationSec: number
    size: number
    fastUploaded: boolean
}

export async function uploadNTVideo(
    bot: any,
    params: {
        filePath: string
        fileHash: string
        roomId: number
        hints?: VideoMetaHints
        httpPost?: HighwayHttpPost
        sleepFn?: (ms: number) => Promise<void>
    },
): Promise<UploadNTVideoResult> {
    const { filePath, fileHash, roomId, hints, httpPost, sleepFn } = params
    const c2c = roomId > 0
    const target = Math.abs(roomId)

    let scene = getNTMediaScene.call(bot, target, c2c)
    if (c2c && !scene && typeof bot.getStrangerInfo === 'function') {
        try {
            await bot.getStrangerInfo(target)
        } catch {
            // ignore stranger lookup error
        }
        scene = getNTMediaScene.call(bot, target, c2c)
    }
    if (!scene) {
        throw new NTVideoSceneUnavailableError(`无法解析对方(${target})的 UID，回退到文件传输`)
    }

    const prepared = await prepareVideoForNTVideo(filePath, fileHash, hints, {
        ffmpegPath: bot?.config?.ffmpeg_path,
        ffprobePath: bot?.config?.ffprobe_path,
    })

    const reqBody = buildNTVideoUploadReq({
        seqId: Number(bot?.seq_id ?? 0) + 1,
        scene,
        c2c,
        video: prepared.video,
        thumb: prepared.thumb,
    })

    const service = c2c ? 'OidbSvcTrpcTcp.0x11e9_100' : 'OidbSvcTrpcTcp.0x11ea_100'
    const rsp = await bot.sendOidbSvcTrpcTcp(service, reqBody, true)
    const parsed = parseNTVideoUploadResp(rsp, prepared.video.sha1Hex, prepared.thumb.sha1Hex)

    const rawA2 = bot?.sig?.tgt
    const a2Buf = Buffer.isBuffer(rawA2) ? rawA2 : rawA2 instanceof Uint8Array ? Buffer.from(rawA2) : null
    const httpLoginSigHead =
        a2Buf && a2Buf.length > 0 ? { type: 8, sig: a2Buf, appid: Number(bot?.apk?.subid ?? 537067735) } : undefined
    const preferTransport: 'http' | 'tcp' = httpPost ? 'http' : 'tcp'
    const mainCmd = c2c ? 1001 : 1005
    const thumbCmd = c2c ? 1002 : 1006
    let mainTransport: 'fast' | 'http' | 'tcp' = 'fast'
    let thumbTransport: 'fast' | 'http' | 'tcp' = 'fast'

    if (parsed.mainUkey) {
        const mainExt = buildNTVideoHighwayExt({
            fileUuid: parsed.fileUuid,
            ukey: parsed.mainUkey,
            servers: parsed.mainServers,
            msgInfoBodies: parsed.msgInfoBodies,
            sha1Stream: prepared.video.sha1Stream,
        })
        mainTransport = await uploadViaHighwayReliable({
            bot,
            cmd: mainCmd,
            source: filePath,
            size: prepared.video.size,
            md5: prepared.video.md5,
            ext: mainExt,
            chunkSize: NT_HIGHWAY_BLOCK_SIZE,
            allowQuickFinish: false,
            preferTransport,
            fallbackOnServerError: true,
            minimalSegHead: true,
            includeRetryTimes: false,
            httpDataFlag: 16,
            httpTimestamp: 0,
            includeLocaleIdOnHttp: false,
            httpLoginSigHead,
            httpPost,
            sleepFn,
        })
    }

    if (parsed.thumbUkey) {
        const thumbExt = buildNTVideoHighwayExt({
            fileUuid: parsed.thumbFileUuid,
            ukey: parsed.thumbUkey,
            servers: parsed.thumbServers,
            msgInfoBodies: parsed.msgInfoBodies,
            sha1Stream: prepared.thumb.sha1Stream,
        })
        thumbTransport = await uploadViaHighwayReliable({
            bot,
            cmd: thumbCmd,
            source: prepared.thumb.buffer,
            size: prepared.thumb.size,
            md5: prepared.thumb.md5,
            ext: thumbExt,
            chunkSize: NT_HIGHWAY_BLOCK_SIZE,
            allowQuickFinish: false,
            preferTransport,
            fallbackOnServerError: true,
            minimalSegHead: true,
            includeRetryTimes: false,
            httpDataFlag: 16,
            httpTimestamp: 0,
            includeLocaleIdOnHttp: false,
            httpLoginSigHead,
            httpPost,
            sleepFn,
        })
    }

    let playUrl = ''
    try {
        const resolved = c2c
            ? await getOffNTVideoUrl.call(bot, parsed.videoBody[1], String(scene?.[201]?.[2] ?? ''))
            : await getGroupNTVideoUrl.call(bot, parsed.videoBody[1], target)
        if (typeof resolved === 'string') {
            playUrl = resolved
        }
    } catch {
        // Non-fatal: message send can proceed without pre-resolved download URL
    }

    console.info('[ntVideoUpload] completed', {
        roomId,
        c2c,
        mainCmd,
        thumbCmd,
        size: prepared.video.size,
        mainUpload: mainTransport,
        thumbUpload: thumbTransport,
        hasPlayUrl: Boolean(playUrl),
    })

    return {
        msgInfoBuf: parsed.msgInfoBuf,
        playUrl,
        width: prepared.video.width,
        height: prepared.video.height,
        durationSec: prepared.video.durationSec,
        size: prepared.video.size,
        fastUploaded: !parsed.mainUkey,
    }
}
