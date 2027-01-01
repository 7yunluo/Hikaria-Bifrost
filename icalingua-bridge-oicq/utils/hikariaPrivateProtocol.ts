import zlib from 'zlib'
import type { HikariaMiraiPayload } from '@icalingua/types/MessageMirai'
import { decodeRawPbFields, pbResponseToBuffer } from './oidbPbMini'

export const HIKARIA_MIRAI_PROTOCOL_VERSION = 1
export const HIKARIA_MIRAI_MAX_MARKDOWN_CHARS = 8_000
export const HIKARIA_MIRAI_MAX_JSON_BYTES = 24_576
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
 * Parses a legacy/chunked Hikaria `mirai` envelope (`{ hikaria: { v, id, i, n, z | c } }`).
 * Kept on the receive path for backward compatibility with chunked senders.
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
 * Builds a single clean OICQ `{ type: 'mirai', data: { data } }` segment carrying `{ hikaria: { v, markdown } }`.
 * Outgoing messages with `hikaria` are transmitted natively over QQ LongMsg (`SsoSendLongMsg` + gzip),
 * so no custom base64 compression or chunk splitting is needed on the send path.
 */
export const buildHikariaMiraiSegment = (input: unknown): { type: 'mirai'; data: { data: string } } | null => {
    const normalized = normalizeHikariaFields(input, false)
    if (!normalized) return null
    const json = JSON.stringify({ hikaria: normalized })
    if (Buffer.byteLength(json, 'utf8') > HIKARIA_MIRAI_MAX_JSON_BYTES) {
        return null
    }
    return {
        type: 'mirai',
        data: {
            data: json,
        },
    }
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
