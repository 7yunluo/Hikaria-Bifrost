import crypto from 'crypto'
import zlib from 'zlib'
import type { HikariaMiraiPayload } from '@icalingua/types/MessageMirai'
import { decodeRawPbFields, pbResponseToBuffer } from './oidbPbMini'

export const HIKARIA_MIRAI_PROTOCOL_VERSION = 1
export const HIKARIA_MIRAI_MAX_MARKDOWN_CHARS = 8_000
export const HIKARIA_MIRAI_MAX_JSON_BYTES = 12_288
/**
 * Safe per-segment UTF-8 byte ceiling for an OICQ `mirai` (`Elem 31`) JSON payload.
 * Live QQ `MessageSvc.PbSendMsg` packets carrying `Elem 31` fail with retcode 10 around ~900 bytes total,
 * so each individual `mirai` segment stays well under 620 bytes to pair cleanly with multi-fragment `PbSendMsg`.
 */
export const HIKARIA_MIRAI_SINGLE_SEGMENT_MAX_BYTES = 620
export const HIKARIA_MIRAI_MAX_CHUNKS = 24
export const HIKARIA_MIRAI_MAX_DECOMPRESSED_BYTES = 32_768
export const OICQ_MIRAI_ELEM_FIELD = 31
export const OICQ_MIRAI_MAGIC = 103904510

const HIKARIA_NAMESPACE_KEYS = ['hikaria', 'hikari', 'Hikaria', 'Hikari'] as const

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    Boolean(value && typeof value === 'object' && !Array.isArray(value))

const extractNamespaceObject = (decodedMirai: unknown): Record<string, unknown> | null => {
    if (!isPlainObject(decodedMirai)) return null
    for (const key of HIKARIA_NAMESPACE_KEYS) {
        if (key in decodedMirai && isPlainObject(decodedMirai[key])) {
            return decodedMirai[key] as Record<string, unknown>
        }
    }
    return null
}

const resolveProtocolVersion = (raw: Record<string, unknown>): number => {
    const rawVersion = raw.v ?? raw.version
    return typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion > 0
        ? rawVersion
        : HIKARIA_MIRAI_PROTOCOL_VERSION
}

const inflateMarkdownFromBase64 = (encoded: string): string | null => {
    const trimmed = encoded.trim()
    if (!trimmed || trimmed.length > HIKARIA_MIRAI_MAX_JSON_BYTES * 2) return null
    try {
        const compressed = Buffer.from(trimmed, 'base64')
        if (compressed.length === 0) return null
        const inflated = zlib.inflateRawSync(compressed, {
            maxOutputLength: HIKARIA_MIRAI_MAX_DECOMPRESSED_BYTES,
        })
        return inflated.toString('utf8')
    } catch {
        return null
    }
}

const normalizeHikariaFields = (raw: unknown, allowTruncate: boolean): HikariaMiraiPayload | null => {
    if (!isPlainObject(raw)) return null
    const version = resolveProtocolVersion(raw)

    let rawMarkdown: string | null = null
    if (typeof raw.markdown === 'string') {
        rawMarkdown = raw.markdown
    } else if (typeof raw.z === 'string' && !('id' in raw) && !('n' in raw)) {
        rawMarkdown = inflateMarkdownFromBase64(raw.z)
    }

    if (typeof rawMarkdown !== 'string' || rawMarkdown.trim().length === 0) return null
    if (!allowTruncate && rawMarkdown.length > HIKARIA_MIRAI_MAX_MARKDOWN_CHARS) return null
    const markdown = allowTruncate ? rawMarkdown.slice(0, HIKARIA_MIRAI_MAX_MARKDOWN_CHARS) : rawMarkdown

    return {
        v: version,
        markdown,
    }
}

export type HikariaMiraiChunk = {
    v: number
    id: string
    i: number
    n: number
    encoding: 'z' | 'c'
    data: string
}

/**
 * Parses a chunked Hikaria `mirai` envelope (`{ hikaria: { v, id, i, n, z | c } }`).
 */
export const parseHikariaMiraiChunk = (decodedMirai: unknown): HikariaMiraiChunk | null => {
    const ns = extractNamespaceObject(decodedMirai)
    if (!ns) return null
    const id = ns.id
    const i = ns.i
    const n = ns.n
    if (typeof id !== 'string' || id.length === 0 || id.length > 32) return null
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 2 || n > HIKARIA_MIRAI_MAX_CHUNKS) return null
    if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= n) return null

    if (typeof ns.z === 'string' && ns.z.length > 0) {
        return { v: resolveProtocolVersion(ns), id, i, n, encoding: 'z', data: ns.z }
    }
    if (typeof ns.c === 'string' && ns.c.length > 0) {
        return { v: resolveProtocolVersion(ns), id, i, n, encoding: 'c', data: ns.c }
    }
    return null
}

/**
 * Reassembles multi-segment chunked Hikaria `mirai` payloads within a single QQ message.
 */
export class HikariaMiraiChunkAssembler {
    private readonly groups = new Map<
        string,
        { v: number; n: number; encoding: 'z' | 'c'; parts: Array<string | undefined> }
    >()

    push(chunk: HikariaMiraiChunk): HikariaMiraiPayload | null {
        let entry = this.groups.get(chunk.id)
        if (!entry) {
            entry = {
                v: chunk.v,
                n: chunk.n,
                encoding: chunk.encoding,
                parts: new Array<string | undefined>(chunk.n).fill(undefined),
            }
            this.groups.set(chunk.id, entry)
        }
        if (entry.n !== chunk.n || entry.encoding !== chunk.encoding) return null
        entry.parts[chunk.i] = chunk.data
        if (entry.parts.some((p) => p === undefined)) return null

        this.groups.delete(chunk.id)
        const joined = entry.parts.join('')
        const markdown = entry.encoding === 'z' ? inflateMarkdownFromBase64(joined) : joined
        if (!markdown) return null
        return normalizeHikariaFields({ v: entry.v, markdown }, true)
    }
}

/**
 * Parses the `hikaria` (or legacy/alias `hikari`) namespace out of a decoded `mirai` JSON object.
 * Supports both plain `markdown` and single-segment deflateRaw base64 `z`.
 * Returns `null` when absent, malformed, or containing no recognized fields.
 */
export const parseHikariaMiraiPayload = (decodedMirai: unknown): HikariaMiraiPayload | null => {
    const ns = extractNamespaceObject(decodedMirai)
    if (!ns) return null
    return normalizeHikariaFields(ns, true)
}

/**
 * Safely parses raw string data from a `mirai` message segment.
 */
export const parseHikariaMiraiJson = (rawData: unknown): HikariaMiraiPayload | null => {
    if (typeof rawData !== 'string') return null
    const trimmed = rawData.trim()
    if (!trimmed.startsWith('{')) return null
    try {
        return parseHikariaMiraiPayload(JSON.parse(trimmed))
    } catch {
        return null
    }
}

/**
 * Builds one or more OICQ `{ type: 'mirai', data: { data } }` segments carrying the Hikaria payload.
 * Uses plain JSON for small payloads, single-segment deflateRaw (`z`) when compression shrinks it below
 * `HIKARIA_MIRAI_SINGLE_SEGMENT_MAX_BYTES`, and multi-segment chunked deflateRaw (`id`/`i`/`n`/`z`) for
 * larger Markdown messages so every `Elem 31` stays safely below QQ's single-packet ceiling.
 */
export const buildHikariaMiraiSegments = (
    input: unknown,
    options?: { maxSegmentBytes?: number; chunkId?: string },
): Array<{ type: 'mirai'; data: { data: string } }> => {
    const normalized = normalizeHikariaFields(input, false)
    if (!normalized) return []
    const rawJson = JSON.stringify({ hikaria: normalized })
    if (Buffer.byteLength(rawJson, 'utf8') > HIKARIA_MIRAI_MAX_JSON_BYTES) {
        return []
    }

    const maxSegmentBytes = Math.max(160, options?.maxSegmentBytes ?? HIKARIA_MIRAI_SINGLE_SEGMENT_MAX_BYTES)
    const rawBytes = Buffer.byteLength(rawJson, 'utf8')

    let compressedBase64 = ''
    let zJson = ''
    let zBytes = Number.POSITIVE_INFINITY
    try {
        compressedBase64 = zlib
            .deflateRawSync(Buffer.from(normalized.markdown, 'utf8'), { level: 9 })
            .toString('base64')
        zJson = JSON.stringify({ hikaria: { v: normalized.v, z: compressedBase64 } })
        zBytes = Buffer.byteLength(zJson, 'utf8')
    } catch {
        // Fall back to raw JSON if compression fails unexpectedly.
    }

    // Prefer plain JSON for tiny payloads or when compression doesn't shrink; switch to `z` when smaller.
    if (rawBytes <= maxSegmentBytes && rawBytes <= zBytes) {
        return [{ type: 'mirai', data: { data: rawJson } }]
    }
    if (zBytes <= maxSegmentBytes) {
        return [{ type: 'mirai', data: { data: zJson } }]
    }
    if (!compressedBase64) return []

    const chunkId =
        options?.chunkId && options.chunkId.length > 0 && options.chunkId.length <= 16
            ? options.chunkId
            : crypto.randomBytes(3).toString('hex')
    const envelopeOverhead = Buffer.byteLength(
        JSON.stringify({ hikaria: { v: normalized.v, id: chunkId, i: 99, n: 99, z: '' } }),
        'utf8',
    )
    const perChunkChars = maxSegmentBytes - envelopeOverhead
    if (perChunkChars < 64) return []

    const totalChunks = Math.ceil(compressedBase64.length / perChunkChars)
    if (totalChunks < 2 || totalChunks > HIKARIA_MIRAI_MAX_CHUNKS) {
        return []
    }

    const segments: Array<{ type: 'mirai'; data: { data: string } }> = []
    for (let i = 0; i < totalChunks; i++) {
        const slice = compressedBase64.slice(i * perChunkChars, (i + 1) * perChunkChars)
        const chunkJson = JSON.stringify({
            hikaria: {
                v: normalized.v,
                id: chunkId,
                i,
                n: totalChunks,
                z: slice,
            },
        })
        if (Buffer.byteLength(chunkJson, 'utf8') > maxSegmentBytes) {
            return []
        }
        segments.push({
            type: 'mirai',
            data: { data: chunkJson },
        })
    }
    return segments
}

/**
 * Builds a single OICQ `{ type: 'mirai', data: { data } }` segment when the payload fits in one segment.
 * Returns `null` if the payload is empty, invalid, or requires chunking / exceeds the wire byte budget.
 */
export const buildHikariaMiraiSegment = (input: unknown): { type: 'mirai'; data: { data: string } } | null => {
    const segs = buildHikariaMiraiSegments(input)
    return segs.length === 1 ? segs[0] : null
}

const extractRichTextElems = (msgBuf: Buffer): Buffer[] => {
    const elems: Buffer[] = []
    for (const topField of decodeRawPbFields(msgBuf)) {
        if (topField.fieldNo !== 3 || !topField.bytes) continue
        for (const bodyField of decodeRawPbFields(topField.bytes)) {
            if (bodyField.fieldNo !== 1 || !bodyField.bytes) continue
            for (const richField of decodeRawPbFields(bodyField.bytes)) {
                if (richField.fieldNo === 2 && richField.bytes) {
                    elems.push(richField.bytes)
                }
            }
        }
    }
    return elems
}

/**
 * Extracts OICQ `mirai` segments (MsgBody.RichText.elems[].elem[31] with magic 103904510)
 * from a raw NTQQ protobuf message so NTQQ/LLBot receivers can interoperate with OICQ senders.
 */
export const extractMiraiSegmentsFromRawPb = (rawPb: unknown): Array<{ type: 'mirai'; data: { data: string } }> => {
    if (!rawPb) return []
    const msgBuf = pbResponseToBuffer(rawPb as string | Buffer | Uint8Array)
    if (msgBuf.length === 0) return []
    const out: Array<{ type: 'mirai'; data: { data: string } }> = []
    try {
        const elems = extractRichTextElems(msgBuf)
        for (const elemBuf of elems) {
            for (const field of decodeRawPbFields(elemBuf)) {
                if (field.fieldNo !== OICQ_MIRAI_ELEM_FIELD || !field.bytes) continue
                let payloadText = ''
                let magic: bigint | undefined
                for (const sub of decodeRawPbFields(field.bytes)) {
                    if (sub.fieldNo === 2 && sub.bytes) {
                        payloadText = sub.bytes.toString('utf8')
                    } else if (sub.fieldNo === 3 && sub.varint !== undefined) {
                        magic = sub.varint
                    }
                }
                if (magic === BigInt(OICQ_MIRAI_MAGIC) && payloadText) {
                    out.push({
                        type: 'mirai',
                        data: { data: payloadText },
                    })
                }
            }
        }
    } catch {
        // Malformed rawPb must never break normal message decoding.
    }
    return out
}
