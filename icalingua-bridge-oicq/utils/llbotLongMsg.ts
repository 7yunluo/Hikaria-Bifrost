/**
 * LLBot 直连模式下的原生 QQ LongMsg（Elem 37）接收展开与发送模块
 *
 * 仅依赖零外部库（oidbPbMini + ntForwardReplyPb + node:zlib + node:crypto），
 * 兼容 llbot-plugin 单文件打包，绕开上游 ntqq-protocol 未定义 Elem 31 的限制。
 */

import crypto from 'node:crypto'
import { deflateSync, gunzipSync, gzipSync, inflateSync } from 'node:zlib'
import { OICQ_MIRAI_ELEM_FIELD, OICQ_MIRAI_MAGIC } from './hikariaPrivateProtocol'
import { decodeRawElemBuffers, extractRichTextElemsFromMessage } from './ntForwardReplyPb'
import { NT_AT_TYPE, NT_CHAT_TYPE, NT_ELEMENT_TYPE, type NtMessageLike } from './ntSegmentConverter'
import {
    decodeRawPbFields,
    encodeBytesField,
    encodeMessageField,
    encodeStringField,
    encodeVarintField,
    pbResponseToBuffer,
} from './oidbPbMini'

export const NT_CMD_SEND_LONG_MSG = 'trpc.group.long_msg_interface.MsgService.SsoSendLongMsg'
export const NT_CMD_RECV_LONG_MSG = 'trpc.group.long_msg_interface.MsgService.SsoRecvLongMsg'
export const NT_CMD_PB_SEND_MSG = 'MessageSvc.PbSendMsg'
export const NT_LONGMSG_AUTO_TEXT_BYTES = 4000
export const OICQ_LONGMSG_FLAGS_FIELD = 37

export type LongMsgSendPbFn = (
    cmd: string,
    pb: Buffer | Uint8Array,
) => Promise<{ cmd?: string; pb?: Buffer | Uint8Array | string }>

export interface LongMsgNtFileApi {
    uploadGroupImage(
        groupCode: string,
        filePath: string,
        width: number,
        height: number,
        summary: string,
        bizType: number,
    ): Promise<{ msgInfo: Buffer | Uint8Array }>
    uploadPrivateImage(
        chatType: number,
        peerUid: string,
        filePath: string,
        width: number,
        height: number,
        summary: string,
        bizType: number,
    ): Promise<{ msgInfo: Buffer | Uint8Array }>
    uploadGroupPtt(groupCode: string, filePath: string, duration: number): Promise<{ msgInfo: Buffer | Uint8Array }>
    uploadPrivatePtt(
        chatType: number,
        peerUid: string,
        filePath: string,
        duration: number,
    ): Promise<{ msgInfo: Buffer | Uint8Array }>
}

const SUPPORTED_LONGMSG_ELEMENT_TYPES = new Set<number>([
    NT_ELEMENT_TYPE.Text,
    NT_ELEMENT_TYPE.Face,
    NT_ELEMENT_TYPE.MarketFace,
    NT_ELEMENT_TYPE.Reply,
    NT_ELEMENT_TYPE.Pic,
    NT_ELEMENT_TYPE.Ptt,
    NT_ELEMENT_TYPE.Ark,
])

const getElemFieldBytes = (elemBuf: Buffer, targetFieldNo: number): Buffer | undefined => {
    for (const field of decodeRawPbFields(elemBuf)) {
        if (field.fieldNo === targetFieldNo && field.bytes) return field.bytes
    }
    return undefined
}

const wrapMessageElems = (elemBufs: Buffer[]): Buffer => {
    if (elemBufs.length === 0) return Buffer.alloc(0)
    const richTextParts = elemBufs.map((elem) => encodeBytesField(2, elem))
    return encodeMessageField(3, [encodeMessageField(1, richTextParts)])
}

/**
 * 从原始 Msg.Message 的 Elem 37（GeneralFlags）提取 LongMsg resId。
 * 合并转发卡片不会设置 field 6 = 1，因此不会误命中。
 */
export const extractLongMsgResIdFromRawPb = (rawPb: unknown): string | null => {
    const msgBuf = pbResponseToBuffer(rawPb)
    if (msgBuf.length === 0) return null
    try {
        const elems = extractRichTextElemsFromMessage(msgBuf)
        for (const elemBuf of elems) {
            const generalFlags = getElemFieldBytes(elemBuf, OICQ_LONGMSG_FLAGS_FIELD)
            if (!generalFlags) continue
            let flag = 0n
            let resId = ''
            for (const sub of decodeRawPbFields(generalFlags)) {
                if (sub.fieldNo === 6 && sub.varint !== undefined) {
                    flag = sub.varint
                } else if (sub.fieldNo === 7 && sub.bytes) {
                    resId = sub.bytes.toString('utf8').trim()
                }
            }
            if (flag === 1n && resId.length > 0) {
                return resId
            }
        }
    } catch {
        // 畸形 rawPb 不影响常规消息处理
    }
    return null
}

/**
 * 编码 Action.RecvLongMsgReq。
 */
export const encodeRecvLongMsgReq = (selfUid: string, resId: string, acquireType = 1): Buffer => {
    return Buffer.concat([
        encodeMessageField(1, [
            encodeMessageField(1, [encodeStringField(2, selfUid)]),
            encodeStringField(2, resId),
            encodeVarintField(3, acquireType),
        ]),
        encodeMessageField(15, [
            encodeVarintField(1, 2),
            encodeVarintField(2, 0),
            encodeVarintField(3, 0),
            encodeVarintField(4, 0),
        ]),
    ])
}

/**
 * 解码 Action.RecvLongMsgResp 的压缩载荷 bytes（field 1 -> field 4）。
 */
export const decodeRecvLongMsgRespPayload = (rawPb: unknown): Buffer | null => {
    const buf = pbResponseToBuffer(rawPb)
    if (buf.length === 0) return null
    try {
        for (const top of decodeRawPbFields(buf)) {
            if (top.fieldNo !== 1 || !top.bytes) continue
            for (const sub of decodeRawPbFields(top.bytes)) {
                if (sub.fieldNo === 4 && sub.bytes && sub.bytes.length > 0) {
                    return sub.bytes
                }
            }
        }
    } catch {
        return null
    }
    return null
}

const decompressTransmitPayload = (rawPayload: Buffer): Buffer => {
    try {
        return gunzipSync(rawPayload)
    } catch {
        try {
            return inflateSync(rawPayload)
        } catch {
            return rawPayload
        }
    }
}

const findFirstMessageWithElems = (candidates: Buffer[]): Buffer | null => {
    for (const candidate of candidates) {
        if (candidate.length === 0) continue
        try {
            if (extractRichTextElemsFromMessage(candidate).length > 0) {
                return candidate
            }
        } catch {
            // 跳过无效候选项
        }
    }
    return null
}

/**
 * 从 SsoRecvLongMsg 返回的载荷中提取第一条包含 richText.elems 的原始 Msg.Message 字节。
 * 同时兼容 field 1（msg）和 field 2（pbItemList，优先 MultiMsg）。
 */
export const extractInnerMessageBytesFromTransmit = (rawPayload: Buffer): Buffer | null => {
    if (!rawPayload || rawPayload.length === 0) return null
    const inflated = decompressTransmitPayload(rawPayload)
    if (inflated.length === 0) return null

    try {
        const topFields = decodeRawPbFields(inflated)
        const directMsgs: Buffer[] = []
        const itemEntries: Array<{ fileName: string; msgs: Buffer[] }> = []

        for (const field of topFields) {
            if (field.fieldNo === 1 && field.bytes) {
                directMsgs.push(field.bytes)
            } else if (field.fieldNo === 2 && field.bytes) {
                let fileName = ''
                const msgs: Buffer[] = []
                for (const itemField of decodeRawPbFields(field.bytes)) {
                    if (itemField.fieldNo === 1 && itemField.bytes) {
                        fileName = itemField.bytes.toString('utf8')
                    } else if (itemField.fieldNo === 2 && itemField.bytes) {
                        for (const bufField of decodeRawPbFields(itemField.bytes)) {
                            if (bufField.fieldNo === 1 && bufField.bytes) {
                                msgs.push(bufField.bytes)
                            }
                        }
                    }
                }
                itemEntries.push({ fileName, msgs })
            }
        }

        const directHit = findFirstMessageWithElems(directMsgs)
        if (directHit) return directHit

        const orderedItems = [
            ...itemEntries.filter((entry) => entry.fileName === 'MultiMsg'),
            ...itemEntries.filter((entry) => entry.fileName !== 'MultiMsg'),
        ]
        for (const entry of orderedItems) {
            const hit = findFirstMessageWithElems(entry.msgs)
            if (hit) return hit
        }
    } catch {
        return null
    }
    return null
}

/**
 * 调用 SsoRecvLongMsg 下载并提取 LongMsg 内层 Msg.Message 字节（依次尝试 acquireType=1 与 3）。
 */
export const downloadNtLongMsgInnerMessage = async (
    sendPB: LongMsgSendPbFn,
    selfUid: string,
    resId: string,
): Promise<Buffer | null> => {
    for (const acquireType of [1, 3]) {
        try {
            const req = encodeRecvLongMsgReq(selfUid, resId, acquireType)
            const resp = await sendPB(NT_CMD_RECV_LONG_MSG, req)
            const payload = decodeRecvLongMsgRespPayload(resp?.pb)
            if (!payload) continue
            const innerMsgBytes = extractInnerMessageBytesFromTransmit(payload)
            if (innerMsgBytes) return innerMsgBytes
        } catch {
            // 尝试下一个 acquireType
        }
    }
    return null
}

/**
 * 将下载到的 LongMsg 内层 Msg.Message 合并回外层 NtMessageLike。
 * - 若内层无 Reply 而外层有 Reply，保留外层 Reply 置前
 * - 将外层缺失于内层的 srcMsg（field 45）与内层全部 elems 重组为新 rawPb，
 *   确保下游 extractMiraiSegmentsFromRawPb 与 extractReplySourceFromRawPb 都能读取完整数据
 */
export const mergeExpandedLongMsg = (outerMsg: NtMessageLike, innerMsgBytes: Buffer): NtMessageLike => {
    const isGroup = outerMsg.chatType === NT_CHAT_TYPE.Group
    const innerElemBufs = extractRichTextElemsFromMessage(innerMsgBytes)
    if (innerElemBufs.length === 0) return outerMsg

    const innerElements = decodeRawElemBuffers(innerElemBufs, isGroup)
    const innerHasReply = innerElements.some((el) => el?.elementType === NT_ELEMENT_TYPE.Reply)

    const outerElements = Array.isArray(outerMsg.elements) ? outerMsg.elements : []
    const outerReplyElements = innerHasReply
        ? []
        : outerElements.filter((el) => el?.elementType === NT_ELEMENT_TYPE.Reply)

    const mergedRawElems: Buffer[] = []
    if (!innerHasReply && outerMsg.rawPb) {
        const outerBuf = pbResponseToBuffer(outerMsg.rawPb)
        if (outerBuf.length > 0) {
            try {
                for (const elemBuf of extractRichTextElemsFromMessage(outerBuf)) {
                    if (getElemFieldBytes(elemBuf, 45)) {
                        mergedRawElems.push(elemBuf)
                    }
                }
            } catch {
                // 外层 rawPb 解析失败时仅使用内层 elems
            }
        }
    }
    mergedRawElems.push(...innerElemBufs)

    return {
        ...outerMsg,
        elements: [...outerReplyElements, ...innerElements],
        rawPb: wrapMessageElems(mergedRawElems).toString('hex'),
    }
}

export const canSendElementsUseLongMsg = (sendElements: any[]): boolean => {
    if (!Array.isArray(sendElements) || sendElements.length === 0) return false
    return sendElements.every((el) => el && SUPPORTED_LONGMSG_ELEMENT_TYPES.has(Number(el.elementType)))
}

export const estimateSendElementsTextBytes = (sendElements: any[]): number => {
    if (!Array.isArray(sendElements)) return 0
    let total = 0
    for (const el of sendElements) {
        if (el?.elementType === NT_ELEMENT_TYPE.Text && typeof el.textElement?.content === 'string') {
            total += Buffer.byteLength(el.textElement.content, 'utf8')
        }
    }
    return total
}

export const encodeMiraiPbElem = (data: string): Buffer => {
    return encodeMessageField(OICQ_MIRAI_ELEM_FIELD, [
        encodeStringField(2, data),
        encodeVarintField(3, OICQ_MIRAI_MAGIC),
    ])
}

export const encodeLongMsgRefPbElem = (resId: string): Buffer => {
    return encodeMessageField(OICQ_LONGMSG_FLAGS_FIELD, [encodeVarintField(6, 1), encodeStringField(7, resId)])
}

const encodeTextResvAttr = (atType: number, atMemberUin: number, atMemberUid: string): Buffer => {
    const parts = [encodeVarintField(3, atType)]
    if (atMemberUin !== undefined) parts.push(encodeVarintField(4, atMemberUin))
    if (atMemberUid) parts.push(encodeStringField(9, atMemberUid))
    return Buffer.concat(parts)
}

const encodeReplyElemParts = (replyElement: any, isGroup: boolean): Buffer[] => {
    const origSeq = Number(replyElement.replyMsgClientSeq || replyElement.replyMsgSeq || 0)
    const attrParts: Buffer[] = [encodeStringField(6, String(replyElement.senderUid || ''))]
    if (replyElement.replyMsgClientSeq && replyElement.replyMsgSeq) {
        attrParts.push(encodeVarintField(8, Number(replyElement.replyMsgSeq)))
    }
    const srcParts: Buffer[] = [
        encodeVarintField(1, origSeq),
        encodeVarintField(2, Number(replyElement.senderUin || 0)),
        encodeVarintField(3, Number(replyElement.replyMsgTime || 0)),
        encodeMessageField(8, attrParts),
    ]
    if (replyElement.srcMsg && replyElement.srcMsg.length > 0) {
        srcParts.push(encodeBytesField(9, replyElement.srcMsg))
    }
    const out = [encodeMessageField(45, srcParts)]

    if (isGroup) {
        // 群聊引用消息需附带隐藏 @ + 空格，对齐 ntqq-protocol messageBuilding.ts
        const attr6Buf = Buffer.alloc(20)
        attr6Buf.writeUInt16BE(0x0001, 0)
        attr6Buf.writeUInt16BE(0x0000, 2)
        attr6Buf.writeUInt16BE(1, 4)
        attr6Buf.writeUInt8(0x00, 6)
        attr6Buf.writeUInt32BE(Number(replyElement.senderUin || 0) >>> 0, 7)
        attr6Buf.writeUInt16BE(0x0000, 11)
        const pbReserve = encodeTextResvAttr(2, 0, String(replyElement.senderUid || ''))
        out.push(
            encodeMessageField(1, [
                encodeStringField(1, '@'),
                encodeBytesField(3, attr6Buf),
                encodeBytesField(12, pbReserve),
            ]),
        )
        out.push(encodeMessageField(1, [encodeStringField(1, ' ')]))
    }
    return out
}

export interface EncodeSendElementsOptions {
    chatType: number
    peerUid: string
    ntFileApi?: LongMsgNtFileApi
    miraiData?: string
}

export interface EncodedSendElementsResult {
    innerElemBufs: Buffer[]
    outerReplyElemBufs: Buffer[]
    localReplyElements: any[]
    localContentElements: any[]
}

/**
 * 将 SendMessageElement[] 编码为原始 Msg.Elem Protobuf bytes（与 messageBuilding.ts 对齐）。
 * Reply 段会被拆分到 outerReplyElemBufs，便于与 LongMsg 引用段一起放在外层包体。
 */
export const encodeSendElementsToPbElems = async (
    sendElements: any[],
    opts: EncodeSendElementsOptions,
): Promise<EncodedSendElementsResult> => {
    const isGroup = opts.chatType === NT_CHAT_TYPE.Group
    const innerElemBufs: Buffer[] = []
    const outerReplyElemBufs: Buffer[] = []
    const localReplyElements: any[] = []
    const localContentElements: any[] = []

    const requireFileApi = (): LongMsgNtFileApi => {
        if (!opts.ntFileApi) {
            throw new Error('缺少 ntFileApi，无法上传 LongMsg 媒体附件')
        }
        return opts.ntFileApi
    }

    for (const el of sendElements) {
        if (!el) continue
        switch (Number(el.elementType)) {
            case NT_ELEMENT_TYPE.Text: {
                const te = el.textElement
                if (!te) break
                const content = String(te.content ?? '')
                if (te.atType === NT_AT_TYPE.All) {
                    const attr6 = Buffer.from([
                        0x00, 0x01, 0x00, 0x00, 0x00, 0x05, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                    ])
                    innerElemBufs.push(
                        encodeMessageField(1, [encodeStringField(1, content), encodeBytesField(3, attr6)]),
                    )
                } else if (te.atType === NT_AT_TYPE.One) {
                    const attr6Buf = Buffer.alloc(20)
                    attr6Buf.writeUInt16BE(0x0001, 0)
                    attr6Buf.writeUInt16BE(0x0000, 2)
                    attr6Buf.writeUInt16BE(content.length, 4)
                    attr6Buf.writeUInt8(0x00, 6)
                    attr6Buf.writeUInt32BE(Number(te.atUin || 0) >>> 0, 7)
                    attr6Buf.writeUInt16BE(0x0000, 11)
                    innerElemBufs.push(
                        encodeMessageField(1, [encodeStringField(1, content), encodeBytesField(3, attr6Buf)]),
                    )
                } else {
                    innerElemBufs.push(encodeMessageField(1, [encodeStringField(1, content)]))
                }
                localContentElements.push(el)
                break
            }

            case NT_ELEMENT_TYPE.Face: {
                const fe = el.faceElement
                if (!fe) break
                if (fe.faceType === 5) {
                    const pokeExtra = encodeVarintField(1, Number(fe.faceIndex || 0))
                    innerElemBufs.push(
                        encodeMessageField(53, [
                            encodeVarintField(1, 2),
                            encodeBytesField(2, pokeExtra),
                            encodeVarintField(3, Number(fe.faceIndex || 0)),
                        ]),
                    )
                } else if (fe.faceType === 3 && sendElements.length === 1 && !opts.miraiData) {
                    // 超级表情只能单独发送；混排时降级为小表情
                    const parts: Buffer[] = [
                        encodeStringField(1, fe.packId ? String(fe.packId) : '1'),
                        encodeStringField(2, String(fe.stickerId ?? '')),
                        encodeVarintField(3, Number(fe.faceIndex || 0)),
                        encodeVarintField(5, Number(fe.stickerType ?? 2)),
                    ]
                    if (fe.resultId) parts.push(encodeStringField(6, String(fe.resultId)))
                    innerElemBufs.push(
                        encodeMessageField(53, [
                            encodeVarintField(1, 37),
                            encodeMessageField(2, parts),
                            encodeVarintField(3, Number(fe.stickerType ?? 1)),
                        ]),
                    )
                } else if (fe.faceType === 2 || fe.faceType === 3) {
                    const faceText = String(fe.faceText ?? '')
                    const smallFace = Buffer.concat([
                        encodeVarintField(1, Number(fe.faceIndex || 0)),
                        encodeStringField(2, faceText),
                        encodeStringField(3, faceText),
                    ])
                    innerElemBufs.push(
                        encodeMessageField(53, [
                            encodeVarintField(1, 33),
                            encodeBytesField(2, smallFace),
                            encodeVarintField(3, Number(fe.stickerType ?? 1)),
                        ]),
                    )
                } else {
                    innerElemBufs.push(encodeMessageField(2, [encodeVarintField(1, Number(fe.faceIndex || 0))]))
                }
                localContentElements.push(el)
                break
            }

            case NT_ELEMENT_TYPE.MarketFace: {
                const mf = el.marketFaceElement
                if (!mf) break
                const faceId = Buffer.from(String(mf.emojiId || ''), 'hex')
                innerElemBufs.push(
                    encodeMessageField(6, [
                        encodeStringField(1, String(mf.faceName ?? '')),
                        encodeVarintField(2, 6),
                        encodeVarintField(3, 1),
                        encodeBytesField(4, faceId),
                        encodeVarintField(5, Number(mf.emojiPackageId || 0)),
                        encodeVarintField(6, 3),
                        encodeStringField(7, String(mf.key ?? '')),
                        encodeVarintField(10, Number(mf.imageWidth || 0)),
                        encodeVarintField(11, Number(mf.imageHeight || 0)),
                    ]),
                )
                localContentElements.push(el)
                break
            }

            case NT_ELEMENT_TYPE.Reply: {
                const re = el.replyElement
                if (!re) break
                outerReplyElemBufs.push(...encodeReplyElemParts(re, isGroup))
                localReplyElements.push(el)
                break
            }

            case NT_ELEMENT_TYPE.Pic: {
                const p = el.picElement
                if (!p) break
                const fileApi = requireFileApi()
                const uploaded = isGroup
                    ? await fileApi.uploadGroupImage(
                          opts.peerUid,
                          String(p.sourcePath || ''),
                          Number(p.picWidth || 0),
                          Number(p.picHeight || 0),
                          String(p.summary || ''),
                          Number(p.picSubType || 0),
                      )
                    : await fileApi.uploadPrivateImage(
                          opts.chatType,
                          opts.peerUid,
                          String(p.sourcePath || ''),
                          Number(p.picWidth || 0),
                          Number(p.picHeight || 0),
                          String(p.summary || ''),
                          Number(p.picSubType || 0),
                      )
                innerElemBufs.push(
                    encodeMessageField(53, [
                        encodeVarintField(1, 48),
                        encodeBytesField(2, uploaded.msgInfo),
                        encodeVarintField(3, isGroup ? 20 : 10),
                    ]),
                )
                localContentElements.push(el)
                break
            }

            case NT_ELEMENT_TYPE.Ptt: {
                const p = el.pttElement
                if (!p) break
                const fileApi = requireFileApi()
                const uploaded = isGroup
                    ? await fileApi.uploadGroupPtt(opts.peerUid, String(p.filePath || ''), Number(p.duration || 1))
                    : await fileApi.uploadPrivatePtt(
                          opts.chatType,
                          opts.peerUid,
                          String(p.filePath || ''),
                          Number(p.duration || 1),
                      )
                innerElemBufs.push(
                    encodeMessageField(53, [
                        encodeVarintField(1, 48),
                        encodeBytesField(2, uploaded.msgInfo),
                        encodeVarintField(3, isGroup ? 22 : 12),
                    ]),
                )
                localContentElements.push(el)
                break
            }

            case NT_ELEMENT_TYPE.Ark: {
                const ark = el.arkElement
                if (!ark?.bytesData) break
                const compressed = Buffer.concat([Buffer.from([0x01]), deflateSync(Buffer.from(ark.bytesData, 'utf8'))])
                innerElemBufs.push(encodeMessageField(51, [encodeBytesField(1, compressed)]))
                localContentElements.push(el)
                break
            }

            default:
                throw new Error(`LongMsg 不支持的元素类型: ${String(el.elementType)}`)
        }
    }

    if (opts.miraiData) {
        innerElemBufs.push(encodeMiraiPbElem(opts.miraiData))
    }

    return { innerElemBufs, outerReplyElemBufs, localReplyElements, localContentElements }
}

export interface BuildLongMsgNodeParams {
    selfUin: number
    selfUid: string
    selfNick: string
    chatType: number
    groupCode?: number
    toUin?: number
    toUid?: string
    innerElemBufs: Buffer[]
    random: number
    clientSequence: number
    msgTime: number
}

/**
 * 构造放入 PbMultiMsgTransmit 的内层 Msg.Message 字节。
 */
export const buildLongMsgTransmitNode = (params: BuildLongMsgNodeParams): Buffer => {
    const isGroup = params.chatType === NT_CHAT_TYPE.Group
    const routingParts: Buffer[] = [encodeVarintField(1, params.selfUin), encodeStringField(2, params.selfUid)]
    if (isGroup) {
        const groupCode = Number(params.groupCode || 0)
        routingParts.push(
            encodeMessageField(8, [
                encodeVarintField(1, groupCode),
                encodeStringField(4, params.selfNick || String(params.selfUin)),
                encodeVarintField(5, 1),
            ]),
        )
    } else {
        if (params.toUin) routingParts.push(encodeVarintField(5, params.toUin))
        if (params.toUid) routingParts.push(encodeStringField(6, params.toUid))
        routingParts.push(encodeMessageField(7, [encodeStringField(6, params.selfNick || String(params.selfUin))]))
    }

    const contentHeadParts = [
        encodeVarintField(1, isGroup ? 82 : 166),
        encodeVarintField(4, params.random),
        encodeVarintField(5, params.clientSequence),
        encodeVarintField(6, params.msgTime),
        encodeVarintField(7, 1),
        encodeVarintField(8, 0),
        encodeVarintField(9, 0),
    ]

    const richTextParts = params.innerElemBufs.map((elem) => encodeBytesField(2, elem))

    return Buffer.concat([
        encodeMessageField(1, routingParts),
        encodeMessageField(2, contentHeadParts),
        encodeMessageField(3, [encodeMessageField(1, richTextParts)]),
    ])
}

/**
 * 编码 Action.SendLongMsgReq；同时写入 field 1 与 pbItemList 以兼容 oicq/NTQQ/官方客户端。
 */
export const encodeSendLongMsgReq = (params: {
    selfUid: string
    isGroup: boolean
    groupCode?: number
    transmitNodeBytes: Buffer
}): Buffer => {
    const transmit = Buffer.concat([
        encodeBytesField(1, params.transmitNodeBytes),
        encodeMessageField(2, [
            encodeStringField(1, 'MultiMsg'),
            encodeMessageField(2, [encodeBytesField(1, params.transmitNodeBytes)]),
        ]),
    ])
    const gz = gzipSync(transmit)
    const groupCode = params.isGroup ? Number(params.groupCode || 0) : 0
    const peerUid = params.isGroup ? String(groupCode) : params.selfUid

    return Buffer.concat([
        encodeMessageField(2, [
            encodeVarintField(1, params.isGroup ? 3 : 1),
            encodeMessageField(2, [encodeStringField(2, peerUid)]),
            encodeVarintField(3, groupCode),
            encodeBytesField(4, gz),
        ]),
        encodeMessageField(15, [
            encodeVarintField(1, 4),
            encodeVarintField(2, 1),
            encodeVarintField(3, 7),
            encodeVarintField(4, 0),
        ]),
    ])
}

export const decodeSendLongMsgRespResId = (rawPb: unknown): string => {
    const buf = pbResponseToBuffer(rawPb)
    if (buf.length === 0) return ''
    for (const top of decodeRawPbFields(buf)) {
        if (top.fieldNo !== 2 || !top.bytes) continue
        for (const sub of decodeRawPbFields(top.bytes)) {
            if (sub.fieldNo === 3 && sub.bytes) {
                return sub.bytes.toString('utf8').trim()
            }
        }
    }
    return ''
}

export const encodePbSendMsgReq = (params: {
    chatType: number
    groupCode?: number
    toUin?: number
    toUid?: string
    elemBufs: Buffer[]
    clientSequence: number
    random: number
}): Buffer => {
    let routingHead: Buffer
    if (params.chatType === NT_CHAT_TYPE.Group) {
        routingHead = encodeMessageField(1, [
            encodeMessageField(2, [encodeVarintField(1, Number(params.groupCode || 0))]),
        ])
    } else if (params.chatType === NT_CHAT_TYPE.TempC2CFromGroup) {
        routingHead = encodeMessageField(1, [
            encodeMessageField(3, [
                encodeVarintField(3, Number(params.groupCode || 0)),
                encodeStringField(4, String(params.toUid || '')),
            ]),
        ])
    } else {
        const c2cParts: Buffer[] = []
        if (params.toUin) c2cParts.push(encodeVarintField(1, params.toUin))
        if (params.toUid) c2cParts.push(encodeStringField(2, params.toUid))
        routingHead = encodeMessageField(1, [encodeMessageField(1, c2cParts)])
    }

    const contentHead = encodeMessageField(2, [
        encodeVarintField(1, 1),
        encodeVarintField(2, 0),
        encodeVarintField(3, 0),
        encodeVarintField(4, 0),
    ])

    const richTextParts = params.elemBufs.map((elem) => encodeBytesField(2, elem))
    const body = encodeMessageField(3, [encodeMessageField(1, richTextParts)])

    return Buffer.concat([
        routingHead,
        contentHead,
        body,
        encodeVarintField(4, params.clientSequence),
        encodeVarintField(5, params.random),
    ])
}

export interface DecodedPbSendMsgResp {
    resultCode: number
    errMsg: string
    sendTime: number
    groupMsgSeq: number
    c2cMsgSeq: number
}

export const decodePbSendMsgResp = (rawPb: unknown): DecodedPbSendMsgResp => {
    const buf = pbResponseToBuffer(rawPb)
    const out: DecodedPbSendMsgResp = {
        resultCode: 0,
        errMsg: '',
        sendTime: 0,
        groupMsgSeq: 0,
        c2cMsgSeq: 0,
    }
    for (const f of decodeRawPbFields(buf)) {
        if (f.fieldNo === 1 && f.varint !== undefined) {
            // resultCode 在 proto 中为有符号 int32，避免负错误码被解成超大无符号值
            out.resultCode = Number(BigInt.asIntN(32, f.varint))
        } else if (f.fieldNo === 2 && f.bytes) {
            out.errMsg = f.bytes.toString('utf8')
        } else if (f.fieldNo === 3 && f.varint !== undefined) {
            out.sendTime = Number(f.varint)
        } else if (f.fieldNo === 11 && f.varint !== undefined) {
            out.groupMsgSeq = Number(f.varint)
        } else if (f.fieldNo === 14 && f.varint !== undefined) {
            out.c2cMsgSeq = Number(f.varint)
        }
    }
    return out
}

export class NtLongMsgSendError extends Error {
    resultCode: number
    constructor(resultCode: number, message: string) {
        super(message)
        this.name = 'NtLongMsgSendError'
        this.resultCode = resultCode
    }
}

export interface SendNtLongMsgParams {
    sendPB: LongMsgSendPbFn
    ntFileApi?: LongMsgNtFileApi
    selfUin: number
    selfUid: string
    selfNick: string
    chatType: number
    peerUid: string
    peerUin: number
    groupCode?: number
    sendElements: any[]
    miraiData?: string
    random?: number
    clientSequence?: number
    onResIdReady?: (resId: string, transmitNodeBytes: Buffer) => void
}

export interface SendNtLongMsgResult {
    resId: string
    sequence: number
    timestamp: number
    random: number
    clientSequence: number
    transmitNodeBytes: Buffer
    localMessage: NtMessageLike
}

/**
 * 通过原生 QQ LongMsg 协议发送消息（SsoSendLongMsg + MessageSvc.PbSendMsg）。
 */
export const sendNtLongMsg = async (params: SendNtLongMsgParams): Promise<SendNtLongMsgResult> => {
    const isGroup = params.chatType === NT_CHAT_TYPE.Group
    const random = params.random ?? crypto.randomBytes(4).readUInt32BE(0)
    const clientSequence = params.clientSequence ?? 10000 + Math.floor(Math.random() * 90000)
    const msgTime = Math.floor(Date.now() / 1000)

    const { innerElemBufs, outerReplyElemBufs, localReplyElements, localContentElements } =
        await encodeSendElementsToPbElems(params.sendElements, {
            chatType: params.chatType,
            peerUid: params.peerUid,
            ntFileApi: params.ntFileApi,
            miraiData: params.miraiData,
        })

    if (innerElemBufs.length === 0) {
        throw new Error('LongMsg 内层消息元素为空')
    }

    const transmitNodeBytes = buildLongMsgTransmitNode({
        selfUin: params.selfUin,
        selfUid: params.selfUid,
        selfNick: params.selfNick,
        chatType: params.chatType,
        groupCode: params.groupCode,
        toUin: isGroup ? undefined : params.peerUin,
        toUid: isGroup ? undefined : params.peerUid,
        innerElemBufs,
        random,
        clientSequence,
        msgTime,
    })

    const uploadReq = encodeSendLongMsgReq({
        selfUid: params.selfUid,
        isGroup,
        groupCode: params.groupCode,
        transmitNodeBytes,
    })
    const uploadResp = await params.sendPB(NT_CMD_SEND_LONG_MSG, uploadReq)
    const resId = decodeSendLongMsgRespResId(uploadResp?.pb)
    if (!resId) {
        throw new Error('SsoSendLongMsg 未返回 resId')
    }

    // 必须在 PbSendMsg 发出前预缓存，确保群聊回声到达时零额外请求命中缓存
    params.onResIdReady?.(resId, transmitNodeBytes)

    const outerElemBufs = [...outerReplyElemBufs, encodeLongMsgRefPbElem(resId)]
    const pbSendReq = encodePbSendMsgReq({
        chatType: params.chatType,
        groupCode: params.groupCode,
        toUin: isGroup ? undefined : params.peerUin,
        toUid: isGroup ? undefined : params.peerUid,
        elemBufs: outerElemBufs,
        clientSequence,
        random,
    })
    const sendRespRaw = await params.sendPB(NT_CMD_PB_SEND_MSG, pbSendReq)
    const sendResp = decodePbSendMsgResp(sendRespRaw?.pb)
    if (sendResp.resultCode !== 0) {
        throw new NtLongMsgSendError(
            sendResp.resultCode,
            `发送 LongMsg 失败 (code=${sendResp.resultCode}): ${sendResp.errMsg}`,
        )
    }

    const sequence = sendResp.groupMsgSeq || sendResp.c2cMsgSeq || 0
    if (sequence === 0) {
        throw new Error('发送 LongMsg 失败 (sequence=0)')
    }

    const timestamp = sendResp.sendTime || msgTime
    const mergedRawElems = [...outerReplyElemBufs, ...innerElemBufs]
    const localMessage: NtMessageLike = {
        msgId: ((0x01000000n << 32n) | BigInt(random >>> 0)).toString(),
        msgTime: timestamp,
        msgSeq: sequence,
        msgRandom: random,
        senderUid: params.selfUid,
        senderUin: params.selfUin,
        peerUid: params.peerUid,
        peerUin: params.peerUin,
        sendNickName: params.selfNick || String(params.selfUin),
        sendMemberName: '',
        chatType: params.chatType,
        elements: [...localReplyElements, ...localContentElements],
        clientSeq: isGroup ? 0 : clientSequence,
        rawPb: wrapMessageElems(mergedRawElems).toString('hex'),
    }

    return {
        resId,
        sequence,
        timestamp,
        random,
        clientSequence,
        transmitNodeBytes,
        localMessage,
    }
}
