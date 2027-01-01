import type { HikariaMiraiPayload } from '@icalingua/types/MessageMirai'
import { decodeRawPbFields, pbResponseToBuffer } from './oidbPbMini'

export const HIKARIA_MIRAI_PROTOCOL_VERSION = 1
export const HIKARIA_MIRAI_MAX_MARKDOWN_CHARS = 8_000
export const HIKARIA_MIRAI_MAX_JSON_BYTES = 12_288
export const OICQ_MIRAI_ELEM_FIELD = 31
export const OICQ_MIRAI_MAGIC = 103904510

const HIKARIA_NAMESPACE_KEYS = ['hikaria', 'hikari', 'Hikaria', 'Hikari'] as const

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    Boolean(value && typeof value === 'object' && !Array.isArray(value))

const normalizeHikariaFields = (raw: unknown, allowTruncate: boolean): HikariaMiraiPayload | null => {
    if (!isPlainObject(raw)) return null
    const rawVersion = raw.v ?? raw.version
    const version =
        typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion > 0
            ? rawVersion
            : HIKARIA_MIRAI_PROTOCOL_VERSION

    const rawMarkdown = raw.markdown
    if (typeof rawMarkdown !== 'string' || rawMarkdown.trim().length === 0) return null
    if (!allowTruncate && rawMarkdown.length > HIKARIA_MIRAI_MAX_MARKDOWN_CHARS) return null
    const markdown = allowTruncate ? rawMarkdown.slice(0, HIKARIA_MIRAI_MAX_MARKDOWN_CHARS) : rawMarkdown

    return {
        v: version,
        markdown,
    }
}

/**
 * Parses the `hikaria` (or legacy/alias `hikari`) namespace out of a decoded `mirai` JSON object.
 * Returns `null` when absent, malformed, or containing no recognized fields.
 */
export const parseHikariaMiraiPayload = (decodedMirai: unknown): HikariaMiraiPayload | null => {
    if (!isPlainObject(decodedMirai)) return null
    for (const key of HIKARIA_NAMESPACE_KEYS) {
        if (key in decodedMirai) {
            const parsed = normalizeHikariaFields(decodedMirai[key], true)
            if (parsed) return parsed
        }
    }
    return null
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
 * Builds an OICQ `{ type: 'mirai', data: { data } }` segment carrying `{ hikaria: { v, markdown } }`.
 * Returns `null` if the payload is empty, invalid, or exceeds the safe wire byte budget.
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
