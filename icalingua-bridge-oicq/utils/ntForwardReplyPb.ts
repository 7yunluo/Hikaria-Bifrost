/**
 * 零依赖 NTQQ 合并转发内嵌引用消息（elem.srcMsg / field 45）Protobuf 解析工具
 * 严格对齐 lucky-lillia-plugin-ntqq-protocol/src/ntqqapi/proto/{msg,media}.ts，避免把协议包打入插件
 */

import { unzipSync } from 'node:zlib'
import { decodeRawPbFields, pbResponseToBuffer } from './oidbPbMini'
import { NT_AT_TYPE, NT_CHAT_TYPE, NT_ELEMENT_TYPE, type NtMessageLike } from './ntSegmentConverter'

const MSG_TYPE_GROUP = 82
const MSG_TYPE_TEMP = 141
const VALID_LEGACY_PIC_URL_PREFIX = /^(?:\/(?!\/)|https?:\/\/)/i

const pickValidLegacyPicUrl = (...candidates: Array<string | undefined>): string => {
    for (const raw of candidates) {
        const trimmed = raw?.trim()
        if (trimmed && VALID_LEGACY_PIC_URL_PREFIX.test(trimmed)) return trimmed
    }
    return ''
}

const safeUnzipAfterFlagByte = (raw: Buffer | undefined): string => {
    if (!raw || raw.length <= 1) return ''
    try {
        return unzipSync(raw.subarray(1)).toString('utf8')
    } catch {
        return raw.subarray(1).toString('utf8')
    }
}

const decodeTextResvAttr = (pbReserve: Buffer): { atType: number; atMemberUin: number } => {
    let atType = 0
    let atMemberUin = 0
    for (const f of decodeRawPbFields(pbReserve)) {
        if (f.fieldNo === 3 && f.varint !== undefined) atType = Number(f.varint)
        else if (f.fieldNo === 4 && f.varint !== undefined) atMemberUin = Number(f.varint)
    }
    return { atType, atMemberUin }
}

const decodePackedVarints = (buf: Buffer): number[] => {
    const out: number[] = []
    let offset = 0
    while (offset < buf.length) {
        let result = 0n
        let shift = 0n
        let finished = false
        while (offset < buf.length) {
            const byte = buf[offset++]
            result |= BigInt(byte & 0x7f) << shift
            if ((byte & 0x80) === 0) {
                finished = true
                break
            }
            shift += 7n
            if (shift > 64n) return out
        }
        if (!finished) break
        out.push(Number(result))
    }
    return out
}

const decodeMsgInfoElement = (pbElem: Buffer, bizType: number): any | null => {
    let firstBody: Buffer | undefined
    let picBizType = 0
    let picSummary = ''

    for (const f of decodeRawPbFields(pbElem)) {
        if (f.fieldNo === 1 && f.bytes && !firstBody) {
            firstBody = f.bytes
        } else if (f.fieldNo === 2 && f.bytes) {
            for (const ef of decodeRawPbFields(f.bytes)) {
                if (ef.fieldNo === 1 && ef.bytes) {
                    for (const pf of decodeRawPbFields(ef.bytes)) {
                        if (pf.fieldNo === 1 && pf.varint !== undefined) picBizType = Number(pf.varint)
                        else if (pf.fieldNo === 2 && pf.bytes) picSummary = pf.bytes.toString('utf8')
                    }
                }
            }
        }
    }
    if (!firstBody) return null

    let indexBuf: Buffer | undefined
    let picBuf: Buffer | undefined
    for (const f of decodeRawPbFields(firstBody)) {
        if (f.fieldNo === 1 && f.bytes) indexBuf = f.bytes
        else if (f.fieldNo === 2 && f.bytes) picBuf = f.bytes
    }
    if (!indexBuf) return null

    let fileUuid = ''
    let infoBuf: Buffer | undefined
    for (const f of decodeRawPbFields(indexBuf)) {
        if (f.fieldNo === 1 && f.bytes) infoBuf = f.bytes
        else if (f.fieldNo === 2 && f.bytes) fileUuid = f.bytes.toString('utf8')
    }

    let fileSize = 0
    let md5HexStr = ''
    let fileName = ''
    let picFormat = 0
    let videoFormat = 0
    let pttFormat = 0
    let width = 0
    let height = 0
    let time = 0

    if (infoBuf) {
        for (const f of decodeRawPbFields(infoBuf)) {
            if (f.fieldNo === 1 && f.varint !== undefined) fileSize = Number(f.varint)
            else if (f.fieldNo === 2 && f.bytes) md5HexStr = f.bytes.toString('utf8')
            else if (f.fieldNo === 4 && f.bytes) fileName = f.bytes.toString('utf8')
            else if (f.fieldNo === 5 && f.bytes) {
                for (const tf of decodeRawPbFields(f.bytes)) {
                    if (tf.fieldNo === 2 && tf.varint !== undefined) picFormat = Number(tf.varint)
                    else if (tf.fieldNo === 3 && tf.varint !== undefined) videoFormat = Number(tf.varint)
                    else if (tf.fieldNo === 4 && tf.varint !== undefined) pttFormat = Number(tf.varint)
                }
            } else if (f.fieldNo === 6 && f.varint !== undefined) width = Number(f.varint)
            else if (f.fieldNo === 7 && f.varint !== undefined) height = Number(f.varint)
            else if (f.fieldNo === 8 && f.varint !== undefined) time = Number(f.varint)
        }
    }

    if (bizType === 10 || bizType === 20) {
        let urlPath = ''
        let originalParam = ''
        if (picBuf) {
            for (const f of decodeRawPbFields(picBuf)) {
                if (f.fieldNo === 1 && f.bytes) urlPath = f.bytes.toString('utf8')
                else if (f.fieldNo === 2 && f.bytes) {
                    for (const extF of decodeRawPbFields(f.bytes)) {
                        if (extF.fieldNo === 1 && extF.bytes) originalParam = extF.bytes.toString('utf8')
                    }
                }
            }
        }
        return {
            elementType: NT_ELEMENT_TYPE.Pic,
            picElement: {
                fileName,
                fileSize,
                picWidth: width,
                picHeight: height,
                md5HexStr,
                sourcePath: '',
                picType: picFormat,
                picSubType: picBizType,
                fileUuid,
                originImageUrl: urlPath + originalParam,
                summary: picSummary,
            },
        }
    }

    if (bizType === 12 || bizType === 22) {
        return {
            elementType: NT_ELEMENT_TYPE.Ptt,
            pttElement: {
                fileName,
                filePath: '',
                md5HexStr,
                fileSize,
                duration: time,
                formatType: pttFormat,
                fileUuid,
            },
        }
    }

    if (bizType === 11 || bizType === 21) {
        return {
            elementType: NT_ELEMENT_TYPE.Video,
            videoElement: {
                filePath: '',
                fileName,
                videoMd5: md5HexStr,
                fileTime: time,
                fileFormat: videoFormat,
                fileSize,
                thumbWidth: 0,
                thumbHeight: 0,
                thumbPath: '',
                fileUuid,
            },
        }
    }

    return null
}

export const decodeRawElemBuffers = (elemBuffers: Buffer[], isGroup: boolean): any[] => {
    let result: any[] = []
    let skipIndex = -1

    for (let index = 0; index < elemBuffers.length; index++) {
        if (index === skipIndex) continue
        const fields = decodeRawPbFields(elemBuffers[index])

        let textBuf: Buffer | undefined
        let faceBuf: Buffer | undefined
        let notOnlineImageBuf: Buffer | undefined
        let marketFaceBuf: Buffer | undefined
        let customFaceBuf: Buffer | undefined
        let richMsgBuf: Buffer | undefined
        let lightAppBuf: Buffer | undefined
        let srcMsgBuf: Buffer | undefined
        let commonElemBuf: Buffer | undefined

        for (const f of fields) {
            if (!f.bytes) continue
            if (f.fieldNo === 1) textBuf = f.bytes
            else if (f.fieldNo === 2) faceBuf = f.bytes
            else if (f.fieldNo === 4) notOnlineImageBuf = f.bytes
            else if (f.fieldNo === 6) marketFaceBuf = f.bytes
            else if (f.fieldNo === 8) customFaceBuf = f.bytes
            else if (f.fieldNo === 12) richMsgBuf = f.bytes
            else if (f.fieldNo === 45) srcMsgBuf = f.bytes
            else if (f.fieldNo === 51) lightAppBuf = f.bytes
            else if (f.fieldNo === 53) commonElemBuf = f.bytes
        }

        if (textBuf) {
            let str = ''
            let attr6Buf: Buffer | undefined
            let pbReserve: Buffer | undefined
            for (const f of decodeRawPbFields(textBuf)) {
                if (f.fieldNo === 1 && f.bytes) str = f.bytes.toString('utf8')
                else if (f.fieldNo === 3 && f.bytes) attr6Buf = f.bytes
                else if (f.fieldNo === 12 && f.bytes) pbReserve = f.bytes
            }
            const isAt = Boolean(attr6Buf && attr6Buf.length > 0)
            let atTargetUin = 0
            if (isAt && attr6Buf!.length >= 11 && attr6Buf![6] !== 1) {
                if (pbReserve) {
                    const attr = decodeTextResvAttr(pbReserve)
                    // 隐藏引用 @ 的 atMemberUin 为 0，跳过该 @ 与其后的空格
                    if (attr.atType === 2 && attr.atMemberUin === 0) {
                        skipIndex = index + 1
                        continue
                    }
                }
                atTargetUin = attr6Buf!.readUInt32BE(7)
            }
            result.push({
                elementType: NT_ELEMENT_TYPE.Text,
                textElement: {
                    content: str,
                    atType: isAt ? (attr6Buf![6] === 1 ? NT_AT_TYPE.All : NT_AT_TYPE.One) : NT_AT_TYPE.Unknown,
                    atUin: atTargetUin,
                },
            })
            continue
        }

        if (faceBuf) {
            let faceIndex = 0
            for (const f of decodeRawPbFields(faceBuf)) {
                if (f.fieldNo === 1 && f.varint !== undefined) faceIndex = Number(f.varint)
            }
            result.push({
                elementType: NT_ELEMENT_TYPE.Face,
                faceElement: {
                    faceIndex,
                    faceType: 1,
                    faceText: '',
                },
            })
            continue
        }

        if (notOnlineImageBuf) {
            let filePath = ''
            let fileLen = 0
            let picMd5 = Buffer.alloc(0)
            let picHeight = 0
            let picWidth = 0
            let resId = ''
            let thumbUrl = ''
            let bigUrl = ''
            let origUrl = ''
            let bizType = 0
            let imgType = 0
            let fileId = 0
            for (const f of decodeRawPbFields(notOnlineImageBuf)) {
                if (f.fieldNo === 1 && f.bytes) filePath = f.bytes.toString('utf8')
                else if (f.fieldNo === 2 && f.varint !== undefined) fileLen = Number(f.varint)
                else if (f.fieldNo === 5 && f.varint !== undefined) imgType = Number(f.varint)
                else if (f.fieldNo === 7 && f.bytes) picMd5 = f.bytes
                else if (f.fieldNo === 8 && f.varint !== undefined) picHeight = Number(f.varint)
                else if (f.fieldNo === 9 && f.varint !== undefined) picWidth = Number(f.varint)
                else if (f.fieldNo === 10 && f.bytes) resId = f.bytes.toString('utf8')
                else if (f.fieldNo === 12 && f.bytes) thumbUrl = f.bytes.toString('utf8')
                else if (f.fieldNo === 14 && f.bytes) bigUrl = f.bytes.toString('utf8')
                else if (f.fieldNo === 15 && f.bytes) origUrl = f.bytes.toString('utf8')
                else if (f.fieldNo === 16 && f.varint !== undefined) bizType = Number(f.varint)
                else if (f.fieldNo === 23 && f.varint !== undefined) fileId = Number(f.varint)
            }
            const trimmedResId = resId.trim()
            const fileUuid = trimmedResId.includes('-')
                ? trimmedResId.split('-')[1] || trimmedResId
                : trimmedResId || (fileId ? String(fileId) : '')
            result.push({
                elementType: NT_ELEMENT_TYPE.Pic,
                picElement: {
                    fileName: filePath,
                    fileSize: fileLen,
                    picWidth,
                    picHeight,
                    md5HexStr: picMd5.toString('hex'),
                    sourcePath: '',
                    picType: imgType,
                    picSubType: bizType,
                    fileUuid,
                    originImageUrl: pickValidLegacyPicUrl(origUrl, bigUrl, thumbUrl),
                    summary: '',
                },
            })
            continue
        }

        if (customFaceBuf) {
            let filePath = ''
            let fileId = 0
            let md5 = Buffer.alloc(0)
            let thumbUrl = ''
            let bigUrl = ''
            let origUrl = ''
            let bizType = 0
            let imageType = 0
            let width = 0
            let height = 0
            let size = 0
            let summary = ''
            for (const f of decodeRawPbFields(customFaceBuf)) {
                if (f.fieldNo === 2 && f.bytes) filePath = f.bytes.toString('utf8')
                else if (f.fieldNo === 7 && f.varint !== undefined) fileId = Number(f.varint)
                else if (f.fieldNo === 13 && f.bytes) md5 = f.bytes
                else if (f.fieldNo === 14 && f.bytes) thumbUrl = f.bytes.toString('utf8')
                else if (f.fieldNo === 15 && f.bytes) bigUrl = f.bytes.toString('utf8')
                else if (f.fieldNo === 16 && f.bytes) origUrl = f.bytes.toString('utf8')
                else if (f.fieldNo === 17 && f.varint !== undefined) bizType = Number(f.varint)
                else if (f.fieldNo === 20 && f.varint !== undefined) imageType = Number(f.varint)
                else if (f.fieldNo === 22 && f.varint !== undefined) width = Number(f.varint)
                else if (f.fieldNo === 23 && f.varint !== undefined) height = Number(f.varint)
                else if (f.fieldNo === 25 && f.varint !== undefined) size = Number(f.varint)
                else if (f.fieldNo === 34 && f.bytes) {
                    for (const rf of decodeRawPbFields(f.bytes)) {
                        if (rf.fieldNo === 9 && rf.bytes) summary = rf.bytes.toString('utf8')
                    }
                }
            }
            result.push({
                elementType: NT_ELEMENT_TYPE.Pic,
                picElement: {
                    fileName: filePath,
                    fileSize: size,
                    picWidth: width,
                    picHeight: height,
                    md5HexStr: md5.toString('hex'),
                    sourcePath: '',
                    picSubType: bizType,
                    fileUuid: fileId ? String(fileId) : '',
                    originImageUrl: pickValidLegacyPicUrl(origUrl, bigUrl, thumbUrl),
                    picType: imageType,
                    summary,
                },
            })
            continue
        }

        if (marketFaceBuf) {
            let summary = ''
            let faceId = Buffer.alloc(0)
            let tabId = 0
            let key = ''
            let width = 0
            let height = 0
            for (const f of decodeRawPbFields(marketFaceBuf)) {
                if (f.fieldNo === 1 && f.bytes) summary = f.bytes.toString('utf8')
                else if (f.fieldNo === 4 && f.bytes) faceId = f.bytes
                else if (f.fieldNo === 5 && f.varint !== undefined) tabId = Number(f.varint)
                else if (f.fieldNo === 7 && f.bytes) key = f.bytes.toString('utf8')
                else if (f.fieldNo === 10 && f.varint !== undefined) width = Number(f.varint)
                else if (f.fieldNo === 11 && f.varint !== undefined) height = Number(f.varint)
            }
            result.push({
                elementType: NT_ELEMENT_TYPE.MarketFace,
                marketFaceElement: {
                    emojiPackageId: tabId,
                    imageWidth: width,
                    imageHeight: height,
                    faceName: summary,
                    emojiId: faceId.toString('hex'),
                    key,
                },
            })
            break
        }

        if (richMsgBuf) {
            let templateBuf: Buffer | undefined
            let serviceId = 0
            for (const f of decodeRawPbFields(richMsgBuf)) {
                if (f.fieldNo === 1 && f.bytes) templateBuf = f.bytes
                else if (f.fieldNo === 2 && f.varint !== undefined) serviceId = Number(f.varint)
            }
            if (serviceId === 35) {
                const template = safeUnzipAfterFlagByte(templateBuf)
                const resId = template.match(/m_resid="([^"]+)"/)?.[1] || ''
                const fileName = template.match(/m_fileName="([^"]+)"/)?.[1] || ''
                result.push({
                    elementType: NT_ELEMENT_TYPE.MultiForward,
                    multiForwardMsgElement: {
                        xmlContent: template,
                        resId,
                        fileName,
                        nodes: [],
                        title: '',
                        preview: [],
                        summary: '',
                        prompt: '',
                    },
                })
            }
            continue
        }

        if (lightAppBuf) {
            let dataBuf: Buffer | undefined
            for (const f of decodeRawPbFields(lightAppBuf)) {
                if (f.fieldNo === 1 && f.bytes) dataBuf = f.bytes
            }
            result.push({
                elementType: NT_ELEMENT_TYPE.Ark,
                arkElement: {
                    bytesData: safeUnzipAfterFlagByte(dataBuf),
                },
            })
            break
        }

        if (srcMsgBuf) {
            const decodedSrc = decodeSrcMsgField(srcMsgBuf)
            result.push({
                elementType: NT_ELEMENT_TYPE.Reply,
                replyElement: {
                    replyMsgSeq: isGroup ? decodedSrc.origSeqs[0] || 0 : decodedSrc.ntMsgSeq || 0,
                    replyMsgTime: decodedSrc.time,
                    senderUin: decodedSrc.senderUin,
                    senderUid: decodedSrc.senderUid,
                    replyMsgClientSeq: isGroup ? 0 : decodedSrc.origSeqs[0] || 0,
                    ...(decodedSrc.srcMsg && decodedSrc.srcMsg.length > 0 ? { srcMsg: decodedSrc.srcMsg } : {}),
                },
            })
            continue
        }

        if (commonElemBuf) {
            let serviceType = 0
            let pbElem = Buffer.alloc(0)
            let businessType = 0
            for (const f of decodeRawPbFields(commonElemBuf)) {
                if (f.fieldNo === 1 && f.varint !== undefined) serviceType = Number(f.varint)
                else if (f.fieldNo === 2 && f.bytes) pbElem = f.bytes
                else if (f.fieldNo === 3 && f.varint !== undefined) businessType = Number(f.varint)
            }
            if (serviceType === 2) {
                result.push({
                    elementType: NT_ELEMENT_TYPE.Face,
                    faceElement: {
                        faceIndex: businessType,
                        faceType: 5,
                        faceText: '',
                        pokeType: 1,
                    },
                })
                break
            } else if (serviceType === 33) {
                let faceId = 0
                let text = ''
                for (const f of decodeRawPbFields(pbElem)) {
                    if (f.fieldNo === 1 && f.varint !== undefined) faceId = Number(f.varint)
                    else if (f.fieldNo === 2 && f.bytes) text = f.bytes.toString('utf8')
                }
                result.push({
                    elementType: NT_ELEMENT_TYPE.Face,
                    faceElement: {
                        faceIndex: faceId,
                        faceType: 2,
                        faceText: text,
                    },
                })
            } else if (serviceType === 37) {
                let aniStickerPackId: string | undefined
                let aniStickerId: string | undefined
                let faceId = 0
                let aniStickerType: number | undefined
                let resultId: string | undefined
                for (const f of decodeRawPbFields(pbElem)) {
                    if (f.fieldNo === 1 && f.bytes) aniStickerPackId = f.bytes.toString('utf8')
                    else if (f.fieldNo === 2 && f.bytes) aniStickerId = f.bytes.toString('utf8')
                    else if (f.fieldNo === 3 && f.varint !== undefined) faceId = Number(f.varint)
                    else if (f.fieldNo === 5 && f.varint !== undefined) aniStickerType = Number(f.varint)
                    else if (f.fieldNo === 6 && f.bytes) resultId = f.bytes.toString('utf8')
                }
                result.push({
                    elementType: NT_ELEMENT_TYPE.Face,
                    faceElement: {
                        faceIndex: faceId,
                        faceType: 3,
                        faceText: '',
                        packId: aniStickerPackId,
                        stickerId: aniStickerId,
                        stickerType: aniStickerType,
                        resultId,
                    },
                })
                // 丢掉紧随其后的降级兼容文本段（如 "[骰子]"）
                break
            } else if (serviceType === 45) {
                let content = ''
                for (const f of decodeRawPbFields(pbElem)) {
                    if (f.fieldNo === 1 && f.bytes) content = f.bytes.toString('utf8')
                }
                result.push({
                    elementType: NT_ELEMENT_TYPE.Markdown,
                    markdownElement: { content },
                })
            } else if (serviceType === 48) {
                const parsed = decodeMsgInfoElement(pbElem, businessType)
                if (parsed) result.push(parsed)
            }
        }
    }

    if (isGroup) {
        if (result[0]?.textElement && result[2]?.replyElement) {
            result = result.slice(2)
        }
    } else {
        // 私聊引用段在末尾时移到首位，对齐 ntqq-protocol messageParsing.ts
        const replyIdx = result.findIndex((e) => e.replyElement)
        if (replyIdx > 0) {
            const [replyItem] = result.splice(replyIdx, 1)
            result.unshift(replyItem)
        }
    }

    if (result.some((e) => e.markdownElement?.content?.trim())) {
        result = result.filter((e) => !(e.elementType === NT_ELEMENT_TYPE.Text && !e.textElement?.atType))
    }

    return result
}

interface DecodedSrcMsgField {
    origSeqs: number[]
    senderUin: number
    time: number
    elems: Buffer[]
    senderUid: string
    ntMsgSeq: number
    srcMsg?: Buffer
}

const decodeSrcMsgField = (buf: Buffer): DecodedSrcMsgField => {
    const out: DecodedSrcMsgField = {
        origSeqs: [],
        senderUin: 0,
        time: 0,
        elems: [],
        senderUid: '',
        ntMsgSeq: 0,
    }
    for (const f of decodeRawPbFields(buf)) {
        if (f.fieldNo === 1) {
            if (f.varint !== undefined) out.origSeqs.push(Number(f.varint))
            else if (f.bytes) out.origSeqs.push(...decodePackedVarints(f.bytes))
        } else if (f.fieldNo === 2 && f.varint !== undefined) {
            out.senderUin = Number(f.varint)
        } else if (f.fieldNo === 3 && f.varint !== undefined) {
            out.time = Number(f.varint)
        } else if (f.fieldNo === 5 && f.bytes) {
            out.elems.push(f.bytes)
        } else if (f.fieldNo === 8 && f.bytes) {
            for (const af of decodeRawPbFields(f.bytes)) {
                if (af.fieldNo === 6 && af.bytes) out.senderUid = af.bytes.toString('utf8')
                else if (af.fieldNo === 8 && af.varint !== undefined) out.ntMsgSeq = Number(af.varint)
            }
        } else if (f.fieldNo === 9 && f.bytes) {
            out.srcMsg = f.bytes
        }
    }
    return out
}

export const extractRichTextElemsFromMessage = (rawBytes: Buffer): Buffer[] => {
    const elems: Buffer[] = []
    for (const f of decodeRawPbFields(rawBytes)) {
        if (f.fieldNo === 3 && f.bytes) {
            for (const bf of decodeRawPbFields(f.bytes)) {
                if (bf.fieldNo === 1 && bf.bytes) {
                    for (const rf of decodeRawPbFields(bf.bytes)) {
                        if (rf.fieldNo === 2 && rf.bytes) elems.push(rf.bytes)
                    }
                }
            }
        }
    }
    return elems
}

/**
 * 将单条内嵌 Msg.Message Protobuf 字节解码为 NtMessageLike
 */
export function decodeEmbeddedNtMessage(rawBytes: Buffer | Uint8Array): NtMessageLike | null {
    const buf = pbResponseToBuffer(rawBytes)
    if (buf.length === 0) return null

    try {
        let fromUin = 0
        let fromUid = ''
        let toUin = 0
        let toUid = ''
        let c2cName = ''
        let groupCode = 0
        let groupCard = ''
        let groupCardType = 0
        let groupName = ''

        let msgType = 0
        let random = 0
        let groupMsgSeqOrC2cClientSeq = 0
        let msgTime = 0
        let c2cMsgSeq = 0
        let msgUid = 0n

        const elemBuffers: Buffer[] = []

        for (const f of decodeRawPbFields(buf)) {
            if (f.fieldNo === 1 && f.bytes) {
                for (const rf of decodeRawPbFields(f.bytes)) {
                    if (rf.fieldNo === 1 && rf.varint !== undefined) fromUin = Number(rf.varint)
                    else if (rf.fieldNo === 2 && rf.bytes) fromUid = rf.bytes.toString('utf8')
                    else if (rf.fieldNo === 5 && rf.varint !== undefined) toUin = Number(rf.varint)
                    else if (rf.fieldNo === 6 && rf.bytes) toUid = rf.bytes.toString('utf8')
                    else if (rf.fieldNo === 7 && rf.bytes) {
                        for (const cf of decodeRawPbFields(rf.bytes)) {
                            if (cf.fieldNo === 6 && cf.bytes) c2cName = cf.bytes.toString('utf8')
                        }
                    } else if (rf.fieldNo === 8 && rf.bytes) {
                        for (const gf of decodeRawPbFields(rf.bytes)) {
                            if (gf.fieldNo === 1 && gf.varint !== undefined) groupCode = Number(gf.varint)
                            else if (gf.fieldNo === 4 && gf.bytes) groupCard = gf.bytes.toString('utf8')
                            else if (gf.fieldNo === 5 && gf.varint !== undefined) groupCardType = Number(gf.varint)
                            else if (gf.fieldNo === 7 && gf.bytes) groupName = gf.bytes.toString('utf8')
                        }
                    }
                }
            } else if (f.fieldNo === 2 && f.bytes) {
                for (const cf of decodeRawPbFields(f.bytes)) {
                    if (cf.fieldNo === 1 && cf.varint !== undefined) msgType = Number(cf.varint)
                    else if (cf.fieldNo === 4 && cf.varint !== undefined) random = Number(cf.varint)
                    else if (cf.fieldNo === 5 && cf.varint !== undefined) groupMsgSeqOrC2cClientSeq = Number(cf.varint)
                    else if (cf.fieldNo === 6 && cf.varint !== undefined) msgTime = Number(cf.varint)
                    else if (cf.fieldNo === 11 && cf.varint !== undefined) c2cMsgSeq = Number(cf.varint)
                    else if (cf.fieldNo === 12 && cf.varint !== undefined) msgUid = cf.varint
                }
            } else if (f.fieldNo === 3 && f.bytes) {
                for (const bf of decodeRawPbFields(f.bytes)) {
                    if (bf.fieldNo === 1 && bf.bytes) {
                        for (const rtf of decodeRawPbFields(bf.bytes)) {
                            if (rtf.fieldNo === 2 && rtf.bytes) elemBuffers.push(rtf.bytes)
                        }
                    }
                }
            }
        }

        const isGroup = msgType === MSG_TYPE_GROUP || (msgType === 0 && groupCode > 0)
        const chatType = isGroup
            ? NT_CHAT_TYPE.Group
            : msgType === MSG_TYPE_TEMP
              ? NT_CHAT_TYPE.TempC2CFromGroup
              : NT_CHAT_TYPE.C2C

        const sendMemberName = isGroup && groupCardType === 1 ? groupCard : ''
        const sendNickName = isGroup ? (groupCardType === 1 ? '' : groupCard) : c2cName
        const peerUin = isGroup ? groupCode : fromUin || toUin
        const peerUid = isGroup ? String(groupCode) : fromUid || toUid
        const msgSeq = c2cMsgSeq || groupMsgSeqOrC2cClientSeq
        const clientSeq = c2cMsgSeq ? groupMsgSeqOrC2cClientSeq : 0

        return {
            msgId: String(msgUid || (0x01000000n << 32n) | BigInt(random >>> 0)),
            msgTime,
            msgSeq,
            msgRandom: random,
            senderUid: fromUid,
            senderUin: fromUin,
            peerUid,
            peerUin,
            sendNickName,
            sendMemberName,
            chatType,
            elements: decodeRawElemBuffers(elemBuffers, isGroup),
            peerName: groupName,
            clientSeq,
        }
    } catch {
        return null
    }
}

export interface ReplyElementHint {
    replyMsgSeq?: number
    replyMsgClientSeq?: number
    senderUin?: number
    replyMsgTime?: number
    senderUid?: string
    srcMsg?: Buffer | Uint8Array
}

/**
 * 从合并转发节点的 rawPb（或 replyElement.srcMsg）提取被引用原消息
 */
export function extractReplySourceFromRawPb(
    rawPb: string | Buffer | Uint8Array,
    replyElement: ReplyElementHint,
    fallbackPeer?: { chatType: number; peerUid: string; peerUin: number },
): NtMessageLike | null {
    const mergeReplyHints = (decoded: NtMessageLike): NtMessageLike => {
        if (!decoded.senderUin && replyElement.senderUin) decoded.senderUin = Number(replyElement.senderUin)
        if (!decoded.senderUid && replyElement.senderUid) decoded.senderUid = String(replyElement.senderUid)
        if (!decoded.msgTime && replyElement.replyMsgTime) decoded.msgTime = Number(replyElement.replyMsgTime)
        if (!decoded.msgSeq && replyElement.replyMsgSeq) decoded.msgSeq = Number(replyElement.replyMsgSeq)
        if (!decoded.clientSeq && replyElement.replyMsgClientSeq) {
            decoded.clientSeq = Number(replyElement.replyMsgClientSeq)
        }
        return decoded
    }

    if (replyElement.srcMsg && replyElement.srcMsg.length > 0) {
        const direct = decodeEmbeddedNtMessage(replyElement.srcMsg)
        if (direct) return mergeReplyHints(direct)
    }

    const msgBuf = pbResponseToBuffer(rawPb)
    if (msgBuf.length === 0) return null

    try {
        const elemBuffers = extractRichTextElemsFromMessage(msgBuf)
        const srcMsgs: DecodedSrcMsgField[] = []
        for (const elemBuf of elemBuffers) {
            for (const f of decodeRawPbFields(elemBuf)) {
                if (f.fieldNo === 45 && f.bytes) {
                    srcMsgs.push(decodeSrcMsgField(f.bytes))
                }
            }
        }
        if (srcMsgs.length === 0) return null

        const targetSeq = Number(replyElement.replyMsgSeq || 0)
        const targetClientSeq = Number(replyElement.replyMsgClientSeq || 0)
        const targetSenderUin = Number(replyElement.senderUin || 0)

        let matched: DecodedSrcMsgField | undefined
        if (srcMsgs.length === 1) {
            matched = srcMsgs[0]
        } else {
            matched = srcMsgs.find((item) => {
                const seqMatch =
                    (targetSeq > 0 && (item.origSeqs.includes(targetSeq) || item.ntMsgSeq === targetSeq)) ||
                    (targetClientSeq > 0 && item.origSeqs.includes(targetClientSeq))
                const senderMatch = !targetSenderUin || item.senderUin === targetSenderUin
                return seqMatch && senderMatch
            })
            if (!matched) {
                matched = srcMsgs.find((item) => !targetSenderUin || item.senderUin === targetSenderUin) ?? srcMsgs[0]
            }
        }

        if (matched.srcMsg && matched.srcMsg.length > 0) {
            const decoded = decodeEmbeddedNtMessage(matched.srcMsg)
            if (decoded) {
                if (!decoded.senderUin && matched.senderUin) decoded.senderUin = matched.senderUin
                if (!decoded.senderUid && matched.senderUid) decoded.senderUid = matched.senderUid
                if (!decoded.msgTime && matched.time) decoded.msgTime = matched.time
                if (!decoded.msgSeq && (matched.ntMsgSeq || matched.origSeqs[0])) {
                    decoded.msgSeq = matched.ntMsgSeq || matched.origSeqs[0]
                }
                return mergeReplyHints(decoded)
            }
        }

        if (matched.elems.length > 0) {
            const chatType = fallbackPeer?.chatType ?? NT_CHAT_TYPE.Group
            const isGroup = chatType === NT_CHAT_TYPE.Group
            return mergeReplyHints({
                msgId: String(matched.ntMsgSeq || matched.origSeqs[0] || 0),
                msgTime: matched.time || Number(replyElement.replyMsgTime || 0),
                msgSeq: matched.ntMsgSeq || matched.origSeqs[0] || targetSeq,
                msgRandom: 0,
                senderUid: matched.senderUid || String(replyElement.senderUid || ''),
                senderUin: matched.senderUin || targetSenderUin,
                peerUid: fallbackPeer?.peerUid || '',
                peerUin: fallbackPeer?.peerUin || 0,
                sendNickName: '',
                sendMemberName: '',
                chatType,
                elements: decodeRawElemBuffers(matched.elems, isGroup),
                clientSeq: targetClientSeq,
            })
        }
    } catch {
        return null
    }

    return null
}
