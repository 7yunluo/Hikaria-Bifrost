/**
 * NTQQ 协议原生 RawMessage.elements 与 ICA MessageElem / SendMessageElement 转换器
 * 不依赖 @luckylillia-dev/plugin-nt-protocol 或 oicq 的运行时代码，便于嵌入插件打包
 */

import type { MessageElem } from 'oicq-icalingua-plus-plus'
import { MessageElemPlus } from '../types/MessageElemPlus'
import { buildMilkyForwardJson } from './forwardMessageMeta'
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
        return { title: undefined, preview: [] as string[], summary: undefined }
    }
    const titles: string[] = []
    const titleRe = /<title[^>]*>([\s\S]*?)<\/title>/gi
    let match: RegExpExecArray | null
    while ((match = titleRe.exec(xmlContent)) !== null) {
        const text = match[1].trim()
        if (text) titles.push(text)
    }
    const summaryMatch = xmlContent.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i)
    return {
        title: titles[0],
        preview: titles.slice(1),
        summary: summaryMatch?.[1]?.trim() || undefined,
    }
}

const unescapeXmlEntities = (value: string): string =>
    value
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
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
        return [
            {
                type: 'markdown',
                data: {
                    content: markdownElem.markdownElement.content || '',
                },
            } as unknown as MessageElem,
        ]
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
                            qlottie: fe.faceType === 3 ? String(fe.faceIndex) : undefined,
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
                out.push({
                    type: 'reply',
                    data: {
                        id: String(re.replyMsgSeq),
                        _milkyReply: {
                            senderId: Number(re.senderUin || replyMsg?.senderUin || 0),
                            senderName: replyMsg?.sendMemberName || replyMsg?.sendNickName || null,
                            time: Number(re.replyMsgTime || replyMsg?.msgTime || 0),
                            segments: replySegments,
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
                out.push({
                    type: 'json',
                    data: {
                        data: buildMilkyForwardJson({
                            forward_id: mf.resId,
                            title: mf.title ?? (meta.title ? unescapeXmlEntities(meta.title) : undefined),
                            preview: mf.preview ?? meta.preview.map(unescapeXmlEntities),
                            summary: mf.summary ?? (meta.summary ? unescapeXmlEntities(meta.summary) : undefined),
                            prompt: mf.prompt,
                        }),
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

    return out
}

export interface NtSendElementBuilders {
    text(content: string): any
    at(uin: number, atType: number, display: string): any
    face(faceId: number, faceType?: number): any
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
    face: (faceId, faceType = 1) => ({
        elementType: NT_ELEMENT_TYPE.Face,
        faceElement: { faceIndex: faceId, faceType, faceText: '' },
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
