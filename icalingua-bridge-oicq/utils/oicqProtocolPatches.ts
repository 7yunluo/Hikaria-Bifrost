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

let installed = false

export const installOicqProtocolPatches = (): void => {
    if (installed) return
    installed = true

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const parserMod = require('oicq-icalingua-plus-plus/lib/message/parser')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const builderMod = require('oicq-icalingua-plus-plus/lib/message/builder')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const common = require('oicq-icalingua-plus-plus/lib/common')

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

        return originalParseC2CMsg.call(this, msg, realtime, nt)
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
}

installOicqProtocolPatches()
