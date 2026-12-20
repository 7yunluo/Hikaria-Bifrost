import { uploadImagesReliable, uploadNTImageReliable } from './imageUpload'
import { hashNTMediaReliable } from './ntMediaHash'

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
    const imageMod = require('oicq-icalingua-plus-plus/lib/message/image')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const ntMediaMod = require('oicq-icalingua-plus-plus/lib/message/nt-media')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const common = require('oicq-icalingua-plus-plus/lib/common')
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

        const parsed = await originalParseC2CMsg.call(this, msg, realtime, nt)
        if (parsed?.message && body?.[1]?.[2]) {
            enrichParsedImageMessage(body[1][2], parsed.message)
        }
        return parsed
    }

    const originalParseGroupMsg = parserMod.parseGroupMsg
    if (typeof originalParseGroupMsg === 'function') {
        parserMod.parseGroupMsg = async function patchedParseGroupMsg(msg: any, realtime = false, nt = false) {
            const parsed = await originalParseGroupMsg.call(this, msg, realtime, nt)
            const rawElems = msg?.[3]?.[1]?.[2]
            if (parsed?.message && rawElems) {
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
}

installOicqProtocolPatches()
