/**
 * 零依赖轻量 Protobuf 线格式工具，用于 llbotNtAdapter 的 OIDB 协议编解码
 */

import type { RoomNotifyMode } from '@icalingua/types/Room'
import { NOTIFY_MODE_NOTIFY, NOTIFY_MODE_RECEIVE_NO_NOTIFY } from './notifyMode'
import {
    QQ_FRIEND_DND_SNS_FLAG_KEY,
    QQ_USER_INFO_NICKNAME_KEY,
    encodePackedVarints,
    isFriendDndFlagEnabled,
} from './qqNotificationSync'

const encodeVarint = (value: number | bigint): Buffer => {
    let v = typeof value === 'bigint' ? value : BigInt(Math.trunc(value))
    if (v < 0n) {
        v = BigInt.asUintN(64, v)
    }
    const bytes: number[] = []
    while (v >= 0x80n) {
        bytes.push(Number((v & 0x7fn) | 0x80n))
        v >>= 7n
    }
    bytes.push(Number(v))
    return Buffer.from(bytes)
}

const encodeTag = (fieldNo: number, wireType: number): Buffer => encodeVarint((fieldNo << 3) | wireType)

export const encodeVarintField = (fieldNo: number, value: number | bigint): Buffer =>
    Buffer.concat([encodeTag(fieldNo, 0), encodeVarint(value)])

export const encodeBytesField = (fieldNo: number, value: Buffer | Uint8Array): Buffer => {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value)
    return Buffer.concat([encodeTag(fieldNo, 2), encodeVarint(buf.length), buf])
}

export const encodeStringField = (fieldNo: number, value: string): Buffer =>
    encodeBytesField(fieldNo, Buffer.from(value, 'utf8'))

export const encodeMessageField = (fieldNo: number, parts: Buffer[]): Buffer =>
    encodeBytesField(fieldNo, Buffer.concat(parts))

export interface RawPbField {
    fieldNo: number
    wireType: number
    varint?: bigint
    bytes?: Buffer
}

export const decodeRawPbFields = (input: Buffer | Uint8Array): RawPbField[] => {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
    const fields: RawPbField[] = []
    let offset = 0

    const readVarint = (): bigint => {
        let result = 0n
        let shift = 0n
        while (offset < buf.length) {
            const byte = buf[offset++]
            result |= BigInt(byte & 0x7f) << shift
            if ((byte & 0x80) === 0) return result
            shift += 7n
            if (shift > 64n) throw new Error('varint 溢出')
        }
        throw new Error('varint 提前结束')
    }

    while (offset < buf.length) {
        const tag = readVarint()
        const fieldNo = Number(tag >> 3n)
        const wireType = Number(tag & 7n)
        if (fieldNo <= 0) break
        if (wireType === 0) {
            fields.push({ fieldNo, wireType, varint: readVarint() })
        } else if (wireType === 1) {
            if (offset + 8 > buf.length) break
            fields.push({ fieldNo, wireType, bytes: buf.subarray(offset, offset + 8) })
            offset += 8
        } else if (wireType === 2) {
            const len = Number(readVarint())
            if (len < 0 || offset + len > buf.length) break
            fields.push({ fieldNo, wireType, bytes: buf.subarray(offset, offset + len) })
            offset += len
        } else if (wireType === 5) {
            if (offset + 4 > buf.length) break
            fields.push({ fieldNo, wireType, bytes: buf.subarray(offset, offset + 4) })
            offset += 4
        } else {
            break
        }
    }
    return fields
}

export const pbResponseToBuffer = (raw: unknown): Buffer => {
    if (!raw) return Buffer.alloc(0)
    if (Buffer.isBuffer(raw)) return raw
    if (raw instanceof Uint8Array) return Buffer.from(raw)
    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        return trimmed ? Buffer.from(trimmed, 'hex') : Buffer.alloc(0)
    }
    return Buffer.alloc(0)
}

export const encodeOidbBase = (command: number, subCommand: number, body: Buffer, isReserved = false): Buffer => {
    const parts = [encodeVarintField(1, command), encodeVarintField(2, subCommand), encodeBytesField(4, body)]
    if (isReserved) parts.push(encodeVarintField(12, 1))
    return Buffer.concat(parts)
}

export const decodeOidbBase = (
    raw: unknown,
): { command: number; subCommand: number; errorCode: number; body: Buffer; errorMsg: string } => {
    const buf = pbResponseToBuffer(raw)
    const out: { command: number; subCommand: number; errorCode: number; body: Buffer; errorMsg: string } = {
        command: 0,
        subCommand: 0,
        errorCode: 0,
        body: Buffer.alloc(0),
        errorMsg: '',
    }
    for (const f of decodeRawPbFields(buf)) {
        if (f.fieldNo === 1 && f.varint !== undefined) out.command = Number(f.varint)
        else if (f.fieldNo === 2 && f.varint !== undefined) out.subCommand = Number(f.varint)
        else if (f.fieldNo === 3 && f.varint !== undefined) out.errorCode = Number(f.varint)
        else if (f.fieldNo === 4 && f.bytes) out.body = f.bytes
        else if (f.fieldNo === 5 && f.bytes) out.errorMsg = f.bytes.toString('utf8')
    }
    return out
}

/**
 * 编码 OidbSvcTrpcTcp.0xfd4_1 好友免打扰分页拉取请求（完整 Oidb.Base 包体）
 */
export const encodeFriendDndIncPullRequest = (reqCount = 300, nextUin = 0): Buffer => {
    const parts: Buffer[] = [
        encodeVarintField(2, reqCount),
        encodeMessageField(5, nextUin > 0 ? [encodeVarintField(1, nextUin)] : []),
        encodeVarintField(6, 1),
        encodeMessageField(10001, [
            encodeVarintField(1, 1),
            encodeMessageField(2, [encodeBytesField(1, encodePackedVarints([QQ_USER_INFO_NICKNAME_KEY]))]),
        ]),
        encodeBytesField(10002, encodePackedVarints([QQ_FRIEND_DND_SNS_FLAG_KEY])),
    ]
    return encodeOidbBase(0xfd4, 1, Buffer.concat(parts))
}

/**
 * 解码 OidbSvcTrpcTcp.0xfd4_1 响应（输入为 Oidb.Base 的 body 或完整 sendPB 返回值）
 */
export const decodeFriendDndIncPullResponse = (
    rawBody: Buffer | Uint8Array,
): { modes: Map<number, RoomNotifyMode>; nextUin: number; isEnd: boolean; rawCount: number } => {
    const modes = new Map<number, RoomNotifyMode>()
    let nextUin = 0
    let isEnd = false
    let rawCount = 0

    for (const f of decodeRawPbFields(rawBody)) {
        if (f.fieldNo === 2 && f.bytes) {
            for (const cf of decodeRawPbFields(f.bytes)) {
                if (cf.fieldNo === 1 && cf.varint !== undefined) nextUin = Number(cf.varint)
            }
        } else if (f.fieldNo === 3 && f.varint !== undefined) {
            isEnd = f.varint !== 0n
        } else if (f.fieldNo === 101 && f.bytes) {
            rawCount++
            let uin = 0
            let dndBuf: Buffer | null = null
            for (const ff of decodeRawPbFields(f.bytes)) {
                if (ff.fieldNo === 3 && ff.varint !== undefined) {
                    uin = Number(ff.varint)
                } else if (ff.fieldNo === 10002 && ff.bytes) {
                    let key = 0
                    let val: Buffer | null = null
                    for (const ef of decodeRawPbFields(ff.bytes)) {
                        if (ef.fieldNo === 1 && ef.varint !== undefined) key = Number(ef.varint)
                        else if (ef.fieldNo === 2 && ef.bytes) val = ef.bytes
                    }
                    if (key === QQ_FRIEND_DND_SNS_FLAG_KEY && val) {
                        dndBuf = val
                    }
                }
            }
            if (uin > 0) {
                modes.set(uin, isFriendDndFlagEnabled(dndBuf) ? NOTIFY_MODE_RECEIVE_NO_NOTIFY : NOTIFY_MODE_NOTIFY)
            }
        }
    }

    return { modes, nextUin, isEnd, rawCount }
}

export interface DecodedFriendNudgePush {
    fromUin: number
    toUin: number
    operatorUin: number
    targetUin: number
    action: string
    suffix: string
}

/**
 * 解码 OlPush 0x210_290 好友戳一戳原始推送，补齐 nt/friend-nudge 缺失的对方 QQ 号（主动戳好友时 fromUin 为自己）
 */
export const decodeFriendNudgePush = (payload: Buffer | Uint8Array): DecodedFriendNudgePush | null => {
    try {
        const pushFields = decodeRawPbFields(payload)
        const messageBytes = pushFields.find((f) => f.fieldNo === 1 && f.bytes)?.bytes
        if (!messageBytes) return null

        let fromUin = 0
        let toUin = 0
        let msgType = 0
        let subType = 0
        let c2cCmd = 0
        let msgContent: Buffer | null = null

        for (const f of decodeRawPbFields(messageBytes)) {
            if (f.fieldNo === 1 && f.bytes) {
                for (const rf of decodeRawPbFields(f.bytes)) {
                    if (rf.fieldNo === 1 && rf.varint !== undefined) fromUin = Number(rf.varint)
                    else if (rf.fieldNo === 5 && rf.varint !== undefined) toUin = Number(rf.varint)
                }
            } else if (f.fieldNo === 2 && f.bytes) {
                for (const cf of decodeRawPbFields(f.bytes)) {
                    if (cf.fieldNo === 1 && cf.varint !== undefined) msgType = Number(cf.varint)
                    else if (cf.fieldNo === 2 && cf.varint !== undefined) subType = Number(cf.varint)
                    else if (cf.fieldNo === 3 && cf.varint !== undefined) c2cCmd = Number(cf.varint)
                }
            } else if (f.fieldNo === 3 && f.bytes) {
                for (const bf of decodeRawPbFields(f.bytes)) {
                    if (bf.fieldNo === 2 && bf.bytes) msgContent = bf.bytes
                }
            }
        }

        if (msgType !== 528 || (subType !== 290 && c2cCmd !== 290) || !msgContent) return null

        let bizType = 0
        const params = new Map<string, string>()
        for (const gf of decodeRawPbFields(msgContent)) {
            if (gf.fieldNo === 1 && gf.varint !== undefined) {
                bizType = Number(gf.varint)
            } else if (gf.fieldNo === 7 && gf.bytes) {
                let key = ''
                let val = ''
                for (const ef of decodeRawPbFields(gf.bytes)) {
                    if (ef.fieldNo === 1 && ef.bytes) key = ef.bytes.toString('utf8')
                    else if (ef.fieldNo === 2 && ef.bytes) val = ef.bytes.toString('utf8')
                }
                if (key) params.set(key, val)
            }
        }

        if (bizType !== 12) return null

        const action = (params.get('action_str') || params.get('alt_str1') || '').trim()
        const suffix = params.get('suffix_str') ?? ''
        const operatorUin = Number(params.get('uin_str1') || 0) || 0
        const targetUin = Number(params.get('uin_str2') || 0) || 0

        return {
            fromUin,
            toUin,
            operatorUin,
            targetUin,
            action,
            suffix,
        }
    } catch {
        return null
    }
}
