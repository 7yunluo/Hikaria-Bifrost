import { uploadImagesReliable, uploadNTImageReliable } from './imageUpload'
import { hashNTMediaReliable } from './ntMediaHash'
import { installOicqGrayTipPatch } from './oicqGrayTip'
import { buildLongMsgRefElem, expandIncomingLongMsg, isMiraiRawElem, sendElemsAsLongMsg } from './oicqLongMsg'
import { installOicqQSignPatch } from './qsignPatch'

export * from './oicqGrayTip'
export * from './oicqLongMsg'
export * from './qsignPatch'

export type FileReceiptKind = 'received' | 'refused'

export type FileReceiptInfo = {
    kind: FileReceiptKind
    fileName: string
    fileid: string
    subcmd: number
    downloadFlag: number
}

const decodeProtoString = (raw: any): string => {
    if (raw == null) return ''
    if (Buffer.isBuffer(raw)) return raw.toString('utf8')
    if (typeof raw?.toBuffer === 'function') {
        try {
            return Buffer.from(raw.toBuffer()).toString('utf8')
        } catch {
            // fall through
        }
    }
    return String(raw)
}

export const classifyNotOnlineFile = (elem: any): FileReceiptInfo | null => {
    if (!elem || typeof elem !== 'object') return null
    const subcmd = Number(elem[9] ?? 0)
    const downloadFlag = Number(elem[12] ?? 0)
    const fileName = decodeProtoString(elem[5]).trim()
    const fileid = decodeProtoString(elem[3])

    if (subcmd === 2 || downloadFlag === 2) {
        return {
            kind: 'received',
            fileName,
            fileid,
            subcmd,
            downloadFlag,
        }
    }
    if (subcmd === 3) {
        return {
            kind: 'refused',
            fileName,
            fileid,
            subcmd,
            downloadFlag,
        }
    }
    return null
}

export const formatFileReceiptNotice = (kind: FileReceiptKind, fileName: string, isSelf: boolean): string => {
    const quotedName = fileName ? `"${fileName}"` : ''
    if (kind === 'received') {
        if (isSelf) {
            return quotedName ? `已成功接收文件${quotedName}` : '已成功接收文件'
        }
        return quotedName ? `对方已成功接收文件${quotedName}` : '对方已成功接收文件'
    }
    if (isSelf) {
        return quotedName ? `已拒绝接收文件${quotedName}` : '已拒绝接收文件'
    }
    return quotedName ? `对方已拒绝接收文件${quotedName}` : '对方已拒绝接收文件'
}

const MAX_IMAGE_SUMMARY_LENGTH = 60

export const normalizeImageSummary = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined
    const clean = raw
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, MAX_IMAGE_SUMMARY_LENGTH)
        .trim()
    return clean.length > 0 ? clean : undefined
}

export const cloneProtoFields = (node: any): Record<number, any> => {
    const out: Record<number, any> = {}
    if (!node || typeof node !== 'object') return out
    const visited = new Set<object>()
    let cur: any = node
    while (cur && cur !== Object.prototype && !visited.has(cur)) {
        visited.add(cur)
        for (const key of Object.keys(cur)) {
            if (!/^\d+$/.test(key)) continue
            const tag = Number(key)
            if (!(tag in out)) {
                out[tag] = cur[key]
            }
        }
        cur = Object.getPrototypeOf(cur)
    }
    return out
}

export const applyNtImageSummary = (
    extBizInfo: any,
    summary: string,
    c2c: boolean,
    asFace: boolean,
): Record<number, any> => {
    const extObj = cloneProtoFields(extBizInfo)
    const picExt = cloneProtoFields(extObj[1])
    if (picExt[1] === undefined) {
        picExt[1] = asFace ? 1 : 0
    }
    picExt[2] = summary
    const reserveTag = c2c ? 11 : 12
    const summaryTag = c2c ? 8 : 9
    const reserve = cloneProtoFields(picExt[reserveTag])
    reserve[summaryTag] = summary
    picExt[reserveTag] = reserve
    extObj[1] = picExt
    return extObj
}

const extractProtoText = (raw: any): string | undefined => {
    if (raw == null) return undefined
    return normalizeImageSummary(decodeProtoString(raw))
}

export const enrichParsedImageMessage = (rawElems: any, parsedMessage: any): void => {
    if (!rawElems || !Array.isArray(parsedMessage)) return
    const elems = Array.isArray(rawElems) ? rawElems : [rawElems]
    const hasNtRichMedia = elems.some((wrapper) => wrapper?.[53]?.[1] === 48)
    const ntPrompts: (string | undefined)[] = []
    const legacyPrompts: (string | undefined)[] = []
    for (const wrapper of elems) {
        if (!wrapper || typeof wrapper !== 'object') continue
        const common = wrapper?.[53]
        if (common?.[1] === 48 && [10, 20].includes(common?.[3])) {
            const dm = common[3] === 10
            const picExt = common?.[2]?.[2]?.[1]
            const extra = picExt ? picExt[dm ? 11 : 12] : undefined
            ntPrompts.push(extractProtoText(picExt?.[2]) ?? extractProtoText(extra?.[dm ? 8 : 9]))
            continue
        }
        const legacy4 = wrapper?.[4]
        const legacy8 = wrapper?.[8]
        if (legacy4) {
            legacyPrompts.push(extractProtoText(legacy4?.[29]?.[8]))
        } else if (legacy8) {
            legacyPrompts.push(extractProtoText(legacy8?.[34]?.[9]))
        }
    }
    let idx = 0
    for (const seg of parsedMessage) {
        if (seg?.type !== 'image' || !seg.data) continue
        const p = hasNtRichMedia ? (ntPrompts[idx] ?? legacyPrompts[idx]) : legacyPrompts[idx]
        idx++
        if (p && !seg.data.prompt) {
            seg.data.prompt = p
        }
    }
}

const toUInt32 = (raw: any): number => {
    if (raw === undefined || raw === null) return 0
    if (typeof raw === 'bigint') {
        return Number(raw & 0xffffffffn) >>> 0
    }
    if (typeof raw === 'number') {
        return Number.isFinite(raw) ? raw >>> 0 : 0
    }
    const str = decodeProtoString(raw).trim()
    if (!str) return 0
    const n = Number(str)
    return Number.isFinite(n) ? n >>> 0 : 0
}

const extractReplyRandom = (replyElem: any, genRandomFn?: (v: any) => number): number => {
    const rawMsgUid = replyElem?.[8]?.[3]
    if (rawMsgUid === undefined || rawMsgUid === null) return 0
    try {
        if (typeof rawMsgUid === 'bigint') {
            return Number(rawMsgUid & 0xffffffffn) >>> 0
        }
        if (typeof rawMsgUid === 'number' && Number.isFinite(rawMsgUid)) {
            return typeof genRandomFn === 'function' ? genRandomFn(rawMsgUid) >>> 0 : rawMsgUid >>> 0
        }
        const str = decodeProtoString(rawMsgUid).trim()
        if (str && /^\d+$/.test(str)) {
            const big = BigInt(str)
            return typeof genRandomFn === 'function' ? genRandomFn(big) >>> 0 : Number(big & 0xffffffffn) >>> 0
        }
    } catch {
        // ignore malformed msg_uid
    }
    return 0
}

const extractReplyPreviewText = (rawSourceElems: any): string => {
    if (!rawSourceElems) return ''
    const list = Array.isArray(rawSourceElems) ? rawSourceElems : [rawSourceElems]
    let text = ''
    for (const m of list) {
        if (!m || typeof m !== 'object') continue
        if (m[1]?.[1] !== undefined && m[1]?.[1] !== null) {
            text += decodeProtoString(m[1][1])
        } else if (m[2] || m[6] || m[34] || m[53]?.[1] === 33 || m[53]?.[1] === 37) {
            text += '[表情]'
        } else if (m[4] || m[8] || (m[53]?.[1] === 48 && [10, 20].includes(m[53]?.[3]))) {
            text += '[图片]'
        }
    }
    return text
}

export interface RecoverReplyDeps {
    genGroupMessageId: (groupId: number, userId: number, seq: number, random: number, time: number) => string
    genC2CMessageId: (userId: number, seq: number, random: number, time: number, flag?: number) => string
    genRandom?: (msgUuid: any) => number
    getGroupMsgs?: (this: any, groupId: number, fromSeq: number, toSeq: number) => Promise<any[]>
    uid2uin?: (this: any, uid: string) => Promise<number>
    genCQMsg?: (msg: any) => string
}

export interface RecoverReplyContext {
    gid: number
    peerUid?: number
}

/**
 * 兜底恢复被 oicq 原始 `parseReplyElem` 静默吞掉的引用回复段（elem[45]）。
 *
 * oicq 1.26.x 的 `parseReplyElem` 将整段逻辑包在空 `catch {}` 中，且存在多处易触发异常的缺陷：
 * 1. `elem[8]` 存在但缺少 `elem[8][3]`（msg_uid）时调用 `genRandom(undefined)` 抛 TypeError；
 * 2. `elem[8][6]`（senderUid）为 Proto 对象而非 string，导致 `uid2uin_map.has()` 恒 miss 且 RPC 失败抛异常；
 * 3. `!random || !time` 时调用 `getGroupMsgs` 未判空也未捕获异常（例如刚发送的同秒自回复拉取失败）；
 * 4. `elem[2]`（senderUin）缺失时 `genGroupMessageId` 写入 undefined 抛 RangeError/TypeError；
 * 5. wrapper 含多字段或排他元素前置时 `case 45` 被跳过。
 */
export const recoverParsedReplyMessage = async (
    client: any,
    rawElems: any,
    parsed: { message?: any[]; raw_message?: string } | null | undefined,
    context: RecoverReplyContext,
    deps: RecoverReplyDeps,
): Promise<boolean> => {
    if (!rawElems || !parsed || !Array.isArray(parsed.message)) return false
    if (parsed.message.some((seg) => seg?.type === 'reply')) return false

    const elems = Array.isArray(rawElems) ? rawElems : [rawElems]
    let replyElem: any = null
    for (const wrapper of elems) {
        if (wrapper && typeof wrapper === 'object' && wrapper[45]) {
            replyElem = wrapper[45]
            break
        }
    }
    if (!replyElem || typeof replyElem !== 'object') return false

    const gid = toUInt32(context.gid)
    const rawSeq = Array.isArray(replyElem[1]) ? replyElem[1][0] : replyElem[1]
    let seq = toUInt32(rawSeq)
    if (!seq && !gid) {
        // C2C NTQQ pbReserve.friendSequence fallback
        seq = toUInt32(replyElem[8]?.[8])
    }
    if (!seq) return false

    let userId = toUInt32(replyElem[2])
    if (!userId) {
        const userUid = decodeProtoString(replyElem[8]?.[6]).trim()
        if (userUid) {
            const cachedUin = client?.uid2uin_map?.get?.(userUid)
            if (cachedUin) {
                userId = toUInt32(cachedUin)
            } else if (typeof deps.uid2uin === 'function' && client) {
                try {
                    userId = toUInt32(await deps.uid2uin.call(client, userUid))
                } catch {
                    // uid2uin 失败时继续降级，不丢弃整个 reply
                }
            }
        }
    }
    if (!userId) {
        userId = toUInt32(replyElem[9]?.[1]?.[1])
    }

    let random = extractReplyRandom(replyElem, deps.genRandom)
    let time = toUInt32(replyElem[3])

    let id: string
    if (gid) {
        if ((!random || !time || !userId) && typeof deps.getGroupMsgs === 'function' && client) {
            try {
                const msgs = await deps.getGroupMsgs.call(client, gid, seq, seq)
                const m = Array.isArray(msgs) ? msgs[0] : msgs
                if (m) {
                    if (!random) random = toUInt32(m?.[3]?.[1]?.[1]?.[3])
                    if (!time) time = toUInt32(m?.[1]?.[6] ?? m?.[2]?.[6])
                    if (!userId) userId = toUInt32(m?.[1]?.[1])
                }
            } catch {
                // getGroupMsgs 失败时仍用已知 seq 构造等效 21 字节消息 ID，交由本地存储按 seq 匹配
            }
        }
        id = deps.genGroupMessageId(gid, userId, seq, random, time)
    } else {
        const peerUid = toUInt32(context.peerUid)
        if (!peerUid) return false
        const flag = userId && client?.uin && userId === toUInt32(client.uin) ? 1 : 0
        id = deps.genC2CMessageId(peerUid, seq, random, time, flag)
    }

    const text = extractReplyPreviewText(replyElem[5]) || extractReplyPreviewText(replyElem[9]?.[3]?.[1]?.[2])
    const replySeg = {
        type: 'reply',
        data: {
            id,
            text,
        },
    }
    parsed.message.unshift(replySeg)
    if (typeof parsed.raw_message === 'string') {
        const prefix = client?.config?.brief
            ? '[回复]'
            : typeof deps.genCQMsg === 'function'
              ? deps.genCQMsg(replySeg)
              : '[回复]'
        parsed.raw_message = prefix + parsed.raw_message
    }
    return true
}

export const QR_TRANS_EMP_COMPAT_SUBID = 537065138

export const resolveQrTransEmpSubid = (apk?: { id?: string; subid?: number } | null): number => {
    const id = String(apk?.id || '')
    const subid = Number(apk?.subid)
    if ((id === 'com.tencent.qqlite' || id === 'com.tencent.qq') && Number.isSafeInteger(subid) && subid > 0) {
        return subid
    }
    return QR_TRANS_EMP_COMPAT_SUBID
}

let installed = false

export const installOicqProtocolPatches = (): void => {
    if (installed) return
    installed = true

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const parserMod = require('oicq-icalingua-plus-plus/lib/message/parser')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const builderMod = require('oicq-icalingua-plus-plus/lib/message/builder')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const multiMod = require('oicq-icalingua-plus-plus/lib/message/multi')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const imageMod = require('oicq-icalingua-plus-plus/lib/message/image')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const ntMediaMod = require('oicq-icalingua-plus-plus/lib/message/nt-media')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const common = require('oicq-icalingua-plus-plus/lib/common')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pb = require('oicq-icalingua-plus-plus/lib/algo/pb')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const historyMod = require('oicq-icalingua-plus-plus/lib/message/history')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const friendlistMod = require('oicq-icalingua-plus-plus/lib/core/friendlist')
    const replyRecoveryDeps: RecoverReplyDeps = {
        genGroupMessageId: common.genGroupMessageId,
        genC2CMessageId: common.genC2CMessageId,
        genRandom: common.genRandom,
        getGroupMsgs: historyMod?.getGroupMsgs,
        uid2uin: friendlistMod?.uid2uin,
        genCQMsg: parserMod?.genCQMsg,
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const wtMod = require('oicq-icalingua-plus-plus/lib/wtlogin/wt')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('oicq-icalingua-plus-plus/lib/wtlogin/login-qrcode')

    const WtLogin = wtMod?.WtLogin
    if (WtLogin?.prototype && typeof WtLogin.prototype._buildTransEmpPacket === 'function') {
        const originalBuildTransEmpPacket = WtLogin.prototype._buildTransEmpPacket
        WtLogin.prototype._buildTransEmpPacket = async function patchedBuildTransEmpPacket(
            cmdid: number,
            head: Buffer,
            body: Buffer,
            seq = 0,
        ) {
            const origApk = this.c?.apk
            const targetSubid = resolveQrTransEmpSubid(origApk)
            if (!origApk || Number(origApk.subid) === targetSubid) {
                return originalBuildTransEmpPacket.call(this, cmdid, head, body, seq)
            }
            this._qrTransEmpDepth = (this._qrTransEmpDepth || 0) + 1
            Object.defineProperty(this, 'apk', {
                value: { ...origApk, subid: targetSubid },
                configurable: true,
                enumerable: false,
                writable: true,
            })
            try {
                return await originalBuildTransEmpPacket.call(this, cmdid, head, body, seq)
            } finally {
                this._qrTransEmpDepth = Math.max(0, (this._qrTransEmpDepth || 1) - 1)
                if (this._qrTransEmpDepth === 0) {
                    delete this.apk
                }
            }
        }
    }

    if (ntMediaMod && typeof ntMediaMod.hashNTMedia === 'function') {
        ntMediaMod.hashNTMedia = hashNTMediaReliable
    }
    if (imageMod && typeof imageMod.uploadImages === 'function') {
        imageMod.uploadImages = uploadImagesReliable
    }

    const originalParseC2CMsg = parserMod.parseC2CMsg
    parserMod.parseC2CMsg = async function patchedParseC2CMsg(msg: any, realtime = false, nt = false) {
        const head = msg?.[1]
        const content = msg?.[2]
        const body = msg?.[3]
        const type = nt ? content?.[1] : head?.[3]
        const subtype = nt ? content?.[3] : head?.[4]
        const fileElem = body?.[2]?.[1]

        if (type === 529 && subtype === 4 && fileElem) {
            const receipt = classifyNotOnlineFile(fileElem)
            if (receipt) {
                const from_uin = head[1]
                const to_uin = head[nt ? 5 : 2]
                const seq = nt ? content[5] : head[5]
                const rawUuid = nt ? content?.[12] : head?.[7]
                const random = rawUuid !== undefined ? parserMod.readC2CMsgRandom(msg, nt) : common.genRandom(0)
                const time = body[1]?.[1]?.[2] ?? (nt ? content[6] : head[6])
                let flag = 0
                let uid = from_uin
                const isSelf = from_uin === this?.uin
                if (isSelf) {
                    uid = to_uin
                    flag = 1
                }
                const message_id = common.genC2CMessageId(uid, seq, random, time, flag)
                const sender = Object.assign(
                    { user_id: from_uin, nickname: String(from_uin) },
                    this?.fl?.get?.(from_uin),
                )
                const sub_type = this?.fl?.has?.(from_uin) ? 'friend' : 'single'
                const noticeText = formatFileReceiptNotice(receipt.kind, receipt.fileName, isSelf)
                return {
                    sub_type,
                    message_id,
                    user_id: from_uin,
                    message: [
                        {
                            type: 'file_receipt',
                            data: {
                                action: receipt.kind,
                                name: receipt.fileName,
                                fileid: receipt.fileid,
                                subcmd: receipt.subcmd,
                                downloadFlag: receipt.downloadFlag,
                                text: noticeText,
                            },
                        },
                    ],
                    raw_message: noticeText,
                    bubble_id: 0,
                    font: 'unknown',
                    sender,
                    time,
                    auto_reply: false,
                }
            }
        }

        const effectiveMsg = await expandIncomingLongMsg(this, pb, common, msg)
        const parsed = await originalParseC2CMsg.call(this, effectiveMsg, realtime, nt)
        const effectiveElems = effectiveMsg?.[3]?.[1]?.[2]
        if (parsed?.message && effectiveElems) {
            const fromUin = head?.[1]
            const toUin = head?.[nt ? 5 : 2]
            const peerUid = fromUin === this?.uin ? toUin : fromUin
            await recoverParsedReplyMessage(this, effectiveElems, parsed, { gid: 0, peerUid }, replyRecoveryDeps)
            enrichParsedImageMessage(effectiveElems, parsed.message)
        }
        return parsed
    }

    const originalParseGroupMsg = parserMod.parseGroupMsg
    if (typeof originalParseGroupMsg === 'function') {
        parserMod.parseGroupMsg = async function patchedParseGroupMsg(msg: any, realtime = false, nt = false) {
            const effectiveMsg = await expandIncomingLongMsg(this, pb, common, msg)
            const parsed = await originalParseGroupMsg.call(this, effectiveMsg, realtime, nt)
            const rawElems = effectiveMsg?.[3]?.[1]?.[2]
            if (parsed?.message && rawElems) {
                await recoverParsedReplyMessage(
                    this,
                    rawElems,
                    parsed,
                    { gid: Number(parsed.group_id || 0), peerUid: Number(parsed.user_id || 0) },
                    replyRecoveryDeps,
                )
                enrichParsedImageMessage(rawElems, parsed.message)
            }
            return parsed
        }
    }

    const Builder = builderMod?.Builder
    if (Builder?.prototype?.buildVideoElem) {
        const originalBuildVideoElem = Builder.prototype.buildVideoElem
        Builder.prototype.buildVideoElem = async function patchedBuildVideoElem(cq: any) {
            const rawInfo = cq?.ntMsgInfo
            if (rawInfo && (Buffer.isBuffer(rawInfo) || rawInfo instanceof Uint8Array)) {
                this.elems2.push([
                    {
                        53: {
                            1: 48,
                            2: Buffer.from(rawInfo),
                            3: this.type === 0 ? 11 : 21,
                        },
                    },
                ])
                return
            }
            return originalBuildVideoElem.call(this, cq)
        }
    }

    if (Builder?.prototype) {
        if (typeof Builder.prototype.buildElem === 'function') {
            const originalBuildElem = Builder.prototype.buildElem
            Builder.prototype.buildElem = async function patchedBuildElem(type: string, data: any) {
                if (type === 'longmsg') {
                    const resId = data?.resId ?? data?.resid
                    if (resId) {
                        this.elems.push(buildLongMsgRefElem(resId))
                    }
                    return
                }
                return originalBuildElem.call(this, type, data)
            }
        }
        if (typeof Builder.prototype.send === 'function') {
            const originalSend = Builder.prototype.send
            Builder.prototype.send = async function patchedSend(rich: any, flag = false) {
                const elems = rich?.[2]
                if (this.file === null && Array.isArray(elems) && elems.length > 0 && !this._sendingLongMsg) {
                    const rawElems = [...elems]
                    const hasMirai = rawElems.some(isMiraiRawElem)
                    if (hasMirai) {
                        // All Hikaria/mirai private-protocol messages use native QQ LongMsg transport directly
                        // (no byte-threshold branching or retry-after-failure conversion).
                        this._sendingLongMsg = true
                        try {
                            const longRes = await sendElemsAsLongMsg(this, pb, common, multiMod, rawElems, originalSend)
                            if (longRes) return longRes
                        } catch (err) {
                            const msg = err instanceof Error ? err.message : String(err)
                            this.c?.logger?.error?.(`[longmsg] native send failed: ${msg}`)
                            return { result: 10, emsg: msg }
                        } finally {
                            this._sendingLongMsg = false
                        }
                    }
                    const res = await originalSend.call(this, rich, flag)
                    if ((res?.result === 10 || res?.result === 34) && rawElems.length > 0) {
                        this._sendingLongMsg = true
                        try {
                            const longRes = await sendElemsAsLongMsg(this, pb, common, multiMod, rawElems, originalSend)
                            if (longRes) return longRes
                        } catch (err) {
                            this.c?.logger?.warn?.(
                                `[longmsg] retry after retcode=${res.result} failed: ${err instanceof Error ? err.message : String(err)}`,
                            )
                        } finally {
                            this._sendingLongMsg = false
                        }
                    }
                    return res
                }
                return originalSend.call(this, rich, flag)
            }
        }
        if (typeof Builder.prototype.buildImageElem === 'function') {
            const originalBuildImageElem = Builder.prototype.buildImageElem
            Builder.prototype.buildImageElem = async function patchedBuildImageElem(cq: any) {
                const prevLen = Array.isArray(this.imgs) ? this.imgs.length : 0
                await originalBuildImageElem.call(this, cq)
                if (Array.isArray(this.imgs) && this.imgs.length > prevLen) {
                    const added = this.imgs.splice(prevLen)
                    if (!Array.isArray(this._reliableImgs)) {
                        this._reliableImgs = []
                    }
                    this._reliableImgs.push(...added)
                }
            }
        }
        if (typeof Builder.prototype.setRouting === 'function') {
            const originalSetRouting = Builder.prototype.setRouting
            Builder.prototype.setRouting = async function patchedSetRouting() {
                if (Array.isArray(this._reliableImgs) && this._reliableImgs.length > 0) {
                    const pendingImgs = this._reliableImgs.splice(0)
                    await uploadImagesReliable.call(this.c, this.target, pendingImgs, !this.type)
                }
                return originalSetRouting.call(this)
            }
        }
        if (typeof Builder.prototype.buildAndSend === 'function') {
            const originalBuildAndSend = Builder.prototype.buildAndSend
            Builder.prototype.buildAndSend = async function patchedBuildAndSend(message: any, escape?: boolean) {
                try {
                    return await originalBuildAndSend.call(this, message, escape)
                } finally {
                    if (Array.isArray(this._reliableImgs) && this._reliableImgs.length > 0) {
                        const leftover = this._reliableImgs.splice(0)
                        for (const img of leftover) {
                            img?.deleteTmpFile?.()
                        }
                    }
                }
            }
        }
    }

    const ImageBuilder = imageMod?.ImageBuilder
    if (ImageBuilder?.prototype) {
        if (typeof ImageBuilder.prototype.probeSync === 'function') {
            const originalProbeSync = ImageBuilder.prototype.probeSync
            ImageBuilder.prototype.probeSync = function patchedProbeSync(buf: any) {
                originalProbeSync.call(this, buf)
                this._rawBuffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
            }
        }
        if (typeof ImageBuilder.prototype.buildNested === 'function') {
            const originalBuildNested = ImageBuilder.prototype.buildNested
            ImageBuilder.prototype.buildNested = async function patchedBuildNested(cq: any) {
                this.summary = normalizeImageSummary(cq?.summary ?? cq?.prompt)
                this.original = Boolean(cq?.original)
                const rawFile = cq?.file
                if (
                    typeof rawFile === 'string' &&
                    !rawFile.startsWith('base64://') &&
                    !rawFile.startsWith('http') &&
                    !/^[a-f0-9]{32}\d*-\d+-\d+\./i.test(rawFile)
                ) {
                    this._localFilePath = rawFile.replace(/^file:\/{2,3}/, '')
                }
                return originalBuildNested.call(this, cq)
            }
        }
        if (typeof ImageBuilder.prototype.setNested === 'function') {
            const originalSetNested = ImageBuilder.prototype.setNested
            ImageBuilder.prototype.setNested = function patchedSetNested() {
                originalSetNested.call(this)
                if (this.nested) {
                    if (this.original) {
                        if (this.c2c) {
                            this.nested[13] = 1
                        } else {
                            this.nested[26] = 1
                        }
                    }
                    if (this.summary) {
                        if (this.c2c) {
                            const prev = cloneProtoFields(this.nested[29])
                            if (prev[1] === undefined) prev[1] = this.as_face ? 1 : 0
                            prev[8] = this.summary
                            this.nested[29] = prev
                        } else {
                            const prev = cloneProtoFields(this.nested[34])
                            if (prev[1] === undefined) prev[1] = this.as_face ? 1 : 0
                            prev[9] = this.summary
                            this.nested[34] = prev
                        }
                    }
                }
            }
        }
        if (typeof ImageBuilder.prototype.deleteTmpFile === 'function') {
            const originalDeleteTmpFile = ImageBuilder.prototype.deleteTmpFile
            ImageBuilder.prototype.deleteTmpFile = function patchedDeleteTmpFile() {
                this._rawBuffer = undefined
                return originalDeleteTmpFile.call(this)
            }
        }
        if (typeof ImageBuilder.prototype.uploadNT === 'function') {
            ImageBuilder.prototype.uploadNT = async function patchedUploadNT(scene: any) {
                await uploadNTImageReliable(this, scene)
                if (this.summary && this.elem?.[53]?.[2]) {
                    this.elem[53][2][2] = applyNtImageSummary(
                        this.elem[53][2][2],
                        this.summary,
                        Boolean(this.c2c),
                        Boolean(this.as_face),
                    )
                }
            }
        }
    }
    installOicqGrayTipPatch()
    installOicqQSignPatch()
}

installOicqProtocolPatches()
