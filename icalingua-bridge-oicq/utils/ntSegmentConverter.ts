/**
 * NTQQ 协议原生 RawMessage.elements 与 ICA MessageElem / SendMessageElement 转换器
 * 不依赖 @luckylillia-dev/plugin-nt-protocol 或 oicq 的运行时代码，便于嵌入插件打包
 */

import type { MessageElem } from 'oicq-icalingua-plus-plus'
import { faceIdToLottie } from '@icalingua/types/LottieFaceType'
import { MessageElemPlus } from '../types/MessageElemPlus'
import { buildMilkyForwardJson } from './forwardMessageMeta'
import { convertLegacyIcalinguaAt, decodeIcalinguaAtName, findIcalinguaAtMarkup } from './icalinguaAt'
import { extractMiraiSegmentsFromRawPb } from './hikariaPrivateProtocol'
import { pickUsableAtName } from './mentionDisplay'

export const NT_ELEMENT_TYPE = {
    Text: 1,
    Pic: 2,
    File: 3,
    Ptt: 4,
    Video: 5,
    Face: 6,
    Reply: 7,
    GrayTip: 8,
    Ark: 10,
    MarketFace: 11,
    StructLongMsg: 13,
    Markdown: 14,
    MultiForward: 16,
    InlineKeyboard: 17,
} as const

export const NT_CHAT_TYPE = {
    C2C: 1,
    Group: 2,
    TempC2CFromGroup: 100,
} as const

export const NT_AT_TYPE = {
    Unknown: 0,
    All: 1,
    One: 2,
} as const

export interface NtMessageLike {
    msgId: string
    msgTime: number
    msgSeq: number
    msgRandom: number
    senderUid: string
    senderUin: number
    peerUid: string
    peerUin: number
    sendNickName: string
    sendMemberName?: string
    chatType: number
    elements: any[]
    peerName?: string
    clientSeq?: number
    memberRole?: number
    forwardAvatar?: string
    msgStyle?: { bubbleId?: number }
    rawPb?: string
}

export interface NtSegmentResolverDeps {
    getImageUrl: (picElement: any, message: NtMessageLike) => Promise<string>
    getPttUrl: (pttElement: any, message: NtMessageLike) => Promise<string>
    getVideoUrl: (videoElement: any, message: NtMessageLike) => Promise<string>
    getReplySourceMessage?: (replyElement: any, message: NtMessageLike) => Promise<NtMessageLike | null | undefined>
}

export const normalizeNtImageSummary = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim()
    return trimmed ? trimmed.slice(0, 128) : undefined
}

/**
 * 纯 JS 对 16-bit LE PCM 采样应用线性音量增益并做削波保护
 */
export const applyPcmVolumeGain = (pcm: Buffer, gain: number): Buffer => {
    if (!Number.isFinite(gain) || gain <= 0 || Math.abs(gain - 1) < 1e-4) {
        return pcm
    }
    const sampleCount = Math.floor(pcm.length / 2)
    const out = Buffer.allocUnsafe(sampleCount * 2)
    for (let i = 0; i < sampleCount; i++) {
        const sample = pcm.readInt16LE(i * 2)
        let scaled = Math.round(sample * gain)
        if (scaled > 32767) scaled = 32767
        else if (scaled < -32768) scaled = -32768
        out.writeInt16LE(scaled, i * 2)
    }
    return out
}

const extractXmlForwardMeta = (xmlContent: string) => {
    if (typeof xmlContent !== 'string' || !xmlContent) {
        return {
            title: undefined,
            preview: [] as string[],
            summary: undefined,
            prompt: undefined,
        }
    }
    const titles: string[] = []
    const titleRe = /<title[^>]*>([\s\S]*?)<\/title>/gi
    let match: RegExpExecArray | null
    while ((match = titleRe.exec(xmlContent)) !== null) {
        const text = match[1].trim()
        if (text) titles.push(text)
    }
    const summaryMatch = xmlContent.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i)
    const briefMatch = xmlContent.match(/<msg[^>]*\bbrief="([^"]*)"/i)
    return {
        title: titles[0],
        preview: titles.slice(1),
        summary: summaryMatch?.[1]?.trim() || undefined,
        prompt: briefMatch?.[1]?.trim() || undefined,
    }
}

const unescapeXmlEntities = (value: string): string =>
    value
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
            const code = Number.parseInt(hex, 16)
            return Number.isFinite(code) ? String.fromCodePoint(code) : _
        })
        .replace(/&#(\d+);/g, (_, dec) => {
            const code = Number.parseInt(dec, 10)
            return Number.isFinite(code) ? String.fromCodePoint(code) : _
        })
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')

/**
 * 将 NTQQ RawMessage.elements 转为供 processMessage 复用的 oicq MessageElem 数组
 */
export async function ntElementsToOicqSegments(
    message: NtMessageLike,
    deps: NtSegmentResolverDeps,
    depth = 0,
): Promise<MessageElem[]> {
    const elements = Array.isArray(message.elements) ? message.elements : []
    const out: MessageElem[] = []

    const markdownElem = elements.find((e) => e?.elementType === NT_ELEMENT_TYPE.Markdown && e.markdownElement)
    if (markdownElem) {
        const mdOut: MessageElem[] = [
            {
                type: 'markdown',
                data: {
                    content: markdownElem.markdownElement.content || '',
                },
            } as unknown as MessageElem,
        ]
        if (message.rawPb) {
            const miraiSegments = extractMiraiSegmentsFromRawPb(message.rawPb)
            for (const seg of miraiSegments) {
                mdOut.push(seg as unknown as MessageElem)
            }
        }
        return mdOut
    }

    for (const element of elements) {
        if (!element) continue
        switch (element.elementType) {
            case NT_ELEMENT_TYPE.Text: {
                const te = element.textElement
                if (!te) break
                if (te.atType === NT_AT_TYPE.All) {
                    out.push({ type: 'at', data: { qq: 'all' } })
                } else if (te.atType === NT_AT_TYPE.One) {
                    const userId = Number(te.atUin)
                    const rawName =
                        typeof te.content === 'string' && te.content.startsWith('@') ? te.content.slice(1) : te.content
                    const usableName = pickUsableAtName(rawName, userId)
                    out.push({
                        type: 'at',
                        data: {
                            qq: userId,
                            text: usableName ? '@' + usableName : undefined,
                        },
                    })
                } else if (te.content) {
                    out.push({ type: 'text', data: { text: te.content } })
                }
                break
            }

            case NT_ELEMENT_TYPE.Face: {
                const fe = element.faceElement
                if (!fe) break
                if (fe.faceIndex === 358 && fe.resultId !== undefined) {
                    out.push({ type: 'dice', data: { id: Number(fe.resultId) } } as MessageElem)
                } else if (fe.faceIndex === 359 && fe.resultId !== undefined) {
                    out.push({ type: 'rps', data: { id: Number(fe.resultId) } } as MessageElem)
                } else {
                    out.push({
                        type: 'face',
                        data: {
                            id: Number(fe.faceIndex),
                            qlottie:
                                fe.faceType === 3
                                    ? String(
                                          fe.stickerId ||
                                              faceIdToLottie.get(Number(fe.faceIndex))?.lottieId ||
                                              fe.faceIndex,
                                      )
                                    : undefined,
                            extra:
                                fe.faceType === 3 && fe.resultId !== undefined
                                    ? JSON.stringify({ resultId: fe.resultId })
                                    : undefined,
                        },
                    } as MessageElem)
                }
                break
            }

            case NT_ELEMENT_TYPE.Reply: {
                const re = element.replyElement
                if (!re) break
                let replyMsg: NtMessageLike | null | undefined = null
                if (depth < 1 && deps.getReplySourceMessage) {
                    try {
                        replyMsg = await deps.getReplySourceMessage(re, message)
                    } catch {
                        replyMsg = null
                    }
                }
                const replySegments = replyMsg ? await ntElementsToOicqSegments(replyMsg, deps, depth + 1) : []
                const replyIdSeq = Number(re.replyMsgSeq || replyMsg?.msgSeq || re.replyMsgClientSeq || 0)
                out.push({
                    type: 'reply',
                    data: {
                        id: String(replyIdSeq),
                        _milkyReply: {
                            senderId: Number(re.senderUin || replyMsg?.senderUin || 0),
                            senderName: replyMsg?.sendMemberName || replyMsg?.sendNickName || null,
                            time: Number(re.replyMsgTime || replyMsg?.msgTime || 0),
                            // 这里已是 OICQ 段格式，不能放进 Milky 专用的 segments 字段以免被 milkySegmentsToOicq 误转
                            oicqSegments: replySegments,
                        },
                    },
                } as unknown as MessageElem)
                break
            }

            case NT_ELEMENT_TYPE.Pic: {
                const pe = element.picElement
                if (!pe) break
                let tempUrl = ''
                try {
                    tempUrl = await deps.getImageUrl(pe, message)
                } catch {
                    tempUrl = pe.originImageUrl || ''
                }
                const summary = normalizeNtImageSummary(pe.summary)
                out.push({
                    type: 'image',
                    data: {
                        file: pe.fileUuid,
                        url: tempUrl,
                        type: pe.picSubType === 1 ? 'face' : 'image',
                        prompt: summary || '[图片]',
                        height: pe.picHeight,
                        width: pe.picWidth,
                    },
                } as MessageElemPlus)
                break
            }

            case NT_ELEMENT_TYPE.Ptt: {
                const pe = element.pttElement
                if (!pe) break
                let tempUrl = ''
                try {
                    tempUrl = await deps.getPttUrl(pe, message)
                } catch {
                    tempUrl = ''
                }
                out.push({
                    type: 'record',
                    data: {
                        file: pe.fileUuid,
                        url: tempUrl,
                    },
                })
                break
            }

            case NT_ELEMENT_TYPE.Video: {
                const ve = element.videoElement
                if (!ve) break
                let tempUrl = ''
                try {
                    tempUrl = await deps.getVideoUrl(ve, message)
                } catch {
                    tempUrl = ''
                }
                out.push({
                    type: 'video',
                    data: {
                        file: ve.fileUuid,
                        url: tempUrl,
                        name: ve.fileName,
                        size: Number(ve.fileSize || 0),
                        width: ve.thumbWidth,
                        height: ve.thumbHeight,
                        duration: ve.fileTime,
                    },
                } as MessageElem)
                break
            }

            case NT_ELEMENT_TYPE.File: {
                const fe = element.fileElement
                if (!fe) break
                out.push({
                    type: 'file',
                    data: {
                        name: fe.fileName,
                        fid: fe.fileUuid,
                        file_id: fe.fileUuid,
                        size: Number(fe.fileSize || 0),
                        url: '',
                        md5: fe.fileMd5 || '',
                        duration: 0,
                        busid: fe.fileBizId || 0,
                        fileid: fe.fileUuid,
                    },
                } as MessageElem)
                break
            }

            case NT_ELEMENT_TYPE.MultiForward: {
                const mf = element.multiForwardMsgElement
                if (!mf) break
                const meta = extractXmlForwardMeta(mf.xmlContent || '')
                // ntqq-protocol 解析 richMsg 时固定填入 title:'' / preview:[] / summary:'' / prompt:''，必须按非空回退到 xmlContent
                const title =
                    (typeof mf.title === 'string' && mf.title.trim()) ||
                    (meta.title ? unescapeXmlEntities(meta.title) : undefined)
                const preview =
                    Array.isArray(mf.preview) && mf.preview.length > 0
                        ? mf.preview
                        : meta.preview.map(unescapeXmlEntities)
                const summary =
                    (typeof mf.summary === 'string' && mf.summary.trim()) ||
                    (meta.summary ? unescapeXmlEntities(meta.summary) : undefined)
                const prompt =
                    (typeof mf.prompt === 'string' && mf.prompt.trim()) ||
                    (meta.prompt ? unescapeXmlEntities(meta.prompt) : undefined)
                let forwardJson = buildMilkyForwardJson({
                    forward_id: mf.resId || '',
                    title,
                    preview,
                    summary,
                    prompt,
                })
                if (!mf.resId && mf.fileName) {
                    const parsed = JSON.parse(forwardJson)
                    if (parsed?.meta?.detail) {
                        delete parsed.meta.detail.resid
                        parsed.meta.detail.uniseq = mf.fileName
                        forwardJson = JSON.stringify(parsed)
                    }
                }
                out.push({
                    type: 'json',
                    data: {
                        data: forwardJson,
                    },
                })
                break
            }

            case NT_ELEMENT_TYPE.MarketFace: {
                const mf = element.marketFaceElement
                if (!mf?.emojiId) break
                const url = `https://gxh.vip.qq.com/club/item/parcel/item/${mf.emojiId.substring(0, 2)}/${mf.emojiId}/raw300.gif`
                out.push({
                    type: 'image',
                    data: {
                        file: url,
                        url,
                        prompt: normalizeNtImageSummary(mf.faceName) || '[动画表情]',
                        type: 'face',
                    },
                } as MessageElemPlus)
                break
            }

            case NT_ELEMENT_TYPE.Ark: {
                const ark = element.arkElement
                if (!ark?.bytesData) break
                try {
                    const parsed = JSON.parse(ark.bytesData)
                    if (parsed?.app === 'com.tencent.multimsg' && parsed?.meta?.detail?.resid) {
                        out.push({
                            type: 'json',
                            data: {
                                data: buildMilkyForwardJson({
                                    forward_id: parsed.meta.detail.resid,
                                    title: parsed.meta.detail.source,
                                    preview: Array.isArray(parsed.meta.detail.news)
                                        ? parsed.meta.detail.news.map((item: any) => String(item?.text ?? ''))
                                        : [],
                                    summary: parsed.meta.detail.summary,
                                    prompt: parsed.prompt || parsed.desc,
                                }),
                            },
                        })
                        break
                    }
                } catch {
                    // 非法 JSON 原样透传给 processMessage 处理
                }
                out.push({
                    type: 'json',
                    data: {
                        data: ark.bytesData,
                    },
                })
                break
            }

            default:
                break
        }
    }

    if (message.rawPb) {
        const miraiSegments = extractMiraiSegmentsFromRawPb(message.rawPb)
        for (const seg of miraiSegments) {
            out.push(seg as unknown as MessageElem)
        }
    }

    return out
}

export interface NtForwardNodeInput {
    senderUin: number
    senderName: string
    elements: any[]
    msgSeq: number
    msgTime?: number
}

export interface NtFaceExtraOptions {
    packId?: string
    stickerId?: string
    stickerType?: number
    resultId?: string
    faceText?: string
}

export interface NtSendElementBuilders {
    text(content: string): any
    at(uin: number, atType: number, display: string): any
    face(faceId: number, faceType?: number, extra?: NtFaceExtraOptions): any
    dice(resultId?: string | number): any
    rps(resultId?: string | number): any
    shake(): any
    mface(emojiPackageId: number, emojiId: string, key: string, summary?: string): any
    reply(
        replyMsgSeq: number,
        senderUin: number,
        senderUid: string,
        replyMsgTime: number,
        replyMsgClientSeq: number,
        srcMsg?: Buffer,
    ): any
    pic(filePath: string, subType?: number, summary?: string, width?: number, height?: number): any | Promise<any>
    ptt(filePath: string, duration: number, fileName?: string, fileSize?: number): any
    video(filePath: string, thumbPath: string, duration: number, width: number, height: number): any
    file(filePath: string, fileName: string, fileSize?: number, folderId?: string): any
    ark(jsonPayload: string): any
    forward(
        nodes: NtForwardNodeInput[],
        title?: string | null,
        preview?: string[] | null,
        summary?: string | null,
        prompt?: string | null,
    ): any
}

export const defaultNtSendElementBuilders: NtSendElementBuilders = {
    text: (content) => ({
        elementType: NT_ELEMENT_TYPE.Text,
        textElement: { content, atType: NT_AT_TYPE.Unknown, atUin: 0 },
    }),
    at: (uin, atType, display) => ({
        elementType: NT_ELEMENT_TYPE.Text,
        textElement: { content: display, atType, atUin: uin },
    }),
    face: (faceId, faceType = 1, extra) => ({
        elementType: NT_ELEMENT_TYPE.Face,
        faceElement: {
            faceIndex: faceId,
            faceType,
            faceText: extra?.faceText ?? '',
            ...(extra?.packId !== undefined ? { packId: extra.packId } : {}),
            ...(extra?.stickerId !== undefined ? { stickerId: extra.stickerId } : {}),
            ...(extra?.stickerType !== undefined ? { stickerType: extra.stickerType } : {}),
            ...(extra?.resultId !== undefined ? { resultId: extra.resultId } : {}),
        },
    }),
    dice: (resultId) => ({
        elementType: NT_ELEMENT_TYPE.Face,
        faceElement: {
            faceIndex: 358,
            faceType: 3,
            faceText: '[骰子]',
            packId: '1',
            stickerId: '33',
            stickerType: 2,
            resultId: String(resultId ?? Math.floor(Math.random() * 6) + 1),
        },
    }),
    rps: (resultId) => ({
        elementType: NT_ELEMENT_TYPE.Face,
        faceElement: {
            faceIndex: 359,
            faceType: 3,
            faceText: '[包剪锤]',
            packId: '1',
            stickerId: '34',
            stickerType: 2,
            resultId: String(resultId ?? Math.floor(Math.random() * 3) + 1),
        },
    }),
    shake: () => ({
        elementType: NT_ELEMENT_TYPE.Face,
        faceElement: {
            faceIndex: 1,
            faceType: 5,
            faceText: '',
            pokeType: 1,
        },
    }),
    mface: (emojiPackageId, emojiId, key, summary = '[商城表情]') => ({
        elementType: NT_ELEMENT_TYPE.MarketFace,
        marketFaceElement: {
            imageWidth: 300,
            imageHeight: 300,
            emojiPackageId,
            emojiId,
            key,
            faceName: summary,
        },
    }),
    reply: (replyMsgSeq, senderUin, senderUid, replyMsgTime, replyMsgClientSeq, srcMsg) => ({
        elementType: NT_ELEMENT_TYPE.Reply,
        replyElement: {
            replyMsgSeq,
            senderUin,
            senderUid,
            replyMsgTime,
            replyMsgClientSeq,
            srcMsg,
        },
    }),
    pic: (filePath, subType = 0, summary = '', width = 0, height = 0) => ({
        elementType: NT_ELEMENT_TYPE.Pic,
        picElement: {
            sourcePath: filePath,
            picSubType: subType,
            summary,
            picWidth: width,
            picHeight: height,
        },
    }),
    ptt: (filePath, duration, fileName, fileSize) => ({
        elementType: NT_ELEMENT_TYPE.Ptt,
        pttElement: {
            filePath,
            duration: Math.max(1, Math.round(duration || 1)),
            ...(fileName ? { fileName } : {}),
            ...(fileSize ? { fileSize } : {}),
        },
    }),
    video: (filePath, thumbPath, duration, width, height) => ({
        elementType: NT_ELEMENT_TYPE.Video,
        videoElement: {
            filePath,
            thumbPath,
            fileTime: Math.max(1, Math.trunc(duration || 1)),
            thumbWidth: width || 0,
            thumbHeight: height || 0,
        },
    }),
    file: (filePath, fileName, fileSize = 0, folderId = '/') => ({
        elementType: NT_ELEMENT_TYPE.File,
        fileElement: {
            filePath,
            fileName,
            fileSize,
            folderId,
        },
    }),
    ark: (jsonPayload) => ({
        elementType: NT_ELEMENT_TYPE.Ark,
        arkElement: {
            bytesData: jsonPayload,
        },
    }),
    forward: (nodes, title = null, preview = null, summary = null, prompt = null) => ({
        elementType: NT_ELEMENT_TYPE.MultiForward,
        multiForwardMsgElement: {
            nodes,
            title,
            preview,
            summary,
            prompt,
        },
    }),
}

const INLINE_TOKEN_RE = /\[Face:\s*(\d+)\]|\[Dice(?::\s*(\d+))?\]|\[Rps(?::\s*(\d+))?\]/gi

const pushTextWithInlineTokens = (out: any[], text: string, builders: NtSendElementBuilders) => {
    if (!text) return
    let lastIndex = 0
    INLINE_TOKEN_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
        if (match.index > lastIndex) {
            out.push(builders.text(text.slice(lastIndex, match.index)))
        }
        if (match[1] !== undefined) {
            out.push(builders.face(Number(match[1]), 1))
        } else if (match[0].toLowerCase().startsWith('[dice')) {
            out.push(builders.dice(match[2] ? Number(match[2]) : undefined))
        } else if (match[0].toLowerCase().startsWith('[rps')) {
            out.push(builders.rps(match[3] ? Number(match[3]) : undefined))
        }
        lastIndex = match.index + match[0].length
    }
    if (lastIndex < text.length) {
        out.push(builders.text(text.slice(lastIndex)))
    }
}

/**
 * 解析文本中的 QLottie、<IcaAt>/<IcalinguaAt>、@提及列表以及 [Face: N]/[Dice]/[Rps] 内联标记
 */
export const parseTextContentToNtElements = (
    rawContent: string,
    isGroup: boolean,
    atList: Array<{ text?: string; id?: number | string; qq?: number | string }> = [],
    builders: NtSendElementBuilders = defaultNtSendElementBuilders,
    allowStandaloneQlottie = true,
): any[] => {
    if (!rawContent) return []
    const qlottieMatch = allowStandaloneQlottie
        ? rawContent.match(/^\[QLottie:\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*(\d+))?\]$/i)
        : null
    if (qlottieMatch) {
        const faceId = Number(qlottieMatch[2])
        const lottieMeta = faceIdToLottie.get(faceId) as
            { packId?: string; lottieId?: string; lottieType?: number } | undefined
        const stickerId = lottieMeta?.lottieId || qlottieMatch[1]
        const packId = lottieMeta?.packId || '1'
        const resultId = qlottieMatch[3]
        const stickerType = lottieMeta?.lottieType ?? (resultId ? 2 : 1)
        return [builders.face(faceId, 3, { packId, stickerId, stickerType, resultId })]
    }

    const out: any[] = []
    let content = convertLegacyIcalinguaAt(rawContent)
    const normalizedAts = Array.isArray(atList) ? [...atList] : []

    if (isGroup) {
        let marker = findIcalinguaAtMarkup(content)
        while (marker) {
            const name = decodeIcalinguaAtName(marker.encodedName)
            const displayText = name.startsWith('@') ? name : `@${name}`
            content = content.slice(0, marker.index) + displayText + content.slice(marker.index + marker.raw.length)
            normalizedAts.push({ id: marker.qq, text: displayText })
            marker = findIcalinguaAtMarkup(content)
        }
    }

    if (isGroup && normalizedAts.length > 0) {
        // 按出现顺序贪心切分 @ 提及，保持原文相对位置
        let cursor = 0
        while (cursor < content.length) {
            let bestIdx = -1
            let bestToken: { text?: string; id?: number | string; qq?: number | string } | null = null
            for (const token of normalizedAts) {
                const rawText = typeof token?.text === 'string' ? token.text : ''
                if (!rawText) continue
                const idx = content.indexOf(rawText, cursor)
                if (idx >= 0 && (bestIdx === -1 || idx < bestIdx)) {
                    bestIdx = idx
                    bestToken = token
                }
            }
            if (bestIdx === -1 || !bestToken) {
                pushTextWithInlineTokens(out, content.slice(cursor), builders)
                break
            }
            if (bestIdx > cursor) {
                pushTextWithInlineTokens(out, content.slice(cursor, bestIdx), builders)
            }
            const rawText = String(bestToken.text || '')
            if (bestToken.id === 'all' || bestToken.qq === 'all') {
                out.push(builders.at(0, NT_AT_TYPE.All, '@全体成员'))
            } else {
                const targetUin = Number(bestToken.id ?? bestToken.qq)
                const displayName = pickUsableAtName(rawText, targetUin) || String(targetUin)
                out.push(builders.at(targetUin, NT_AT_TYPE.One, `@${displayName}`))
            }
            cursor = bestIdx + rawText.length
        }
        return out
    }

    pushTextWithInlineTokens(out, content, builders)
    return out
}

/**
 * NTQQ 群 msgMask 与 ICA RoomNotifyMode 枚举值一致：
 * 1=接收并提醒, 2=收进群助手, 3=屏蔽, 4=接收但不提醒
 */
export const groupMsgMaskToNotifyMode = (mask: number | undefined): 1 | 2 | 3 | 4 => {
    if (mask === 1 || mask === 2 || mask === 3 || mask === 4) return mask
    return 1
}

export const notifyModeToGroupMsgMask = (mode: number): 1 | 2 | 3 | 4 => {
    if (mode === 1 || mode === 2 || mode === 3 || mode === 4) return mode
    return 1
}

/**
 * 为合并转发节点生成单调递增的 msgSeq，优先保留原始正整数 seq
 */
export const assignForwardNodeSeqs = (rawSeqs: Array<number | undefined>): number[] => {
    const isValidSeq = (value: number | undefined): value is number =>
        value !== undefined && Number.isFinite(value) && value > 0

    const firstDefinedIndex = rawSeqs.findIndex(isValidSeq)
    if (firstDefinedIndex === -1) {
        const initSeq = Math.trunc(Math.random() * 65430)
        return rawSeqs.map((_, index) => initSeq + index)
    }

    const firstDefinedSeq = Math.trunc(rawSeqs[firstDefinedIndex] as number)
    let nextSeq = Math.max(1, firstDefinedSeq - firstDefinedIndex)

    return rawSeqs.map((seq) => {
        const assigned = isValidSeq(seq) ? Math.max(Math.trunc(seq), nextSeq) : nextSeq
        nextSeq = assigned + 1
        return assigned
    })
}
