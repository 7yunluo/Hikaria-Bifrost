import crypto from 'crypto'
import util from 'util'
import zlib from 'zlib'

const gzipAsync = util.promisify(zlib.gzip)

export const OICQ_MIRAI_ELEM_TAG = 31
export const OICQ_LONGMSG_FLAGS_TAG = 37

export const isMiraiRawElem = (elem: any): boolean =>
    Boolean(
        elem &&
        typeof elem === 'object' &&
        !Buffer.isBuffer(elem) &&
        !(elem instanceof Uint8Array) &&
        elem[OICQ_MIRAI_ELEM_TAG] != null,
    )

/**
 * Builds the `Elem 37` (`GeneralFlags`) LongMsg reference element (`{ 37: { 6: 1, 7: resId } }`).
 */
export const buildLongMsgRefElem = (resId: string | Buffer): Record<number, any> => ({
    [OICQ_LONGMSG_FLAGS_TAG]: {
        6: 1,
        7: resId,
    },
})

/**
 * Extracts the LongMsg `resid` from a `RichText.elems` list when `Elem 37` has `long_text_flag === 1`.
 */
export const extractLongMsgResid = (rawElems: any): Buffer | string | null => {
    if (!rawElems) return null
    const elemList = Array.isArray(rawElems) ? rawElems : [rawElems]
    for (const wrapper of elemList) {
        const gflags = wrapper?.[OICQ_LONGMSG_FLAGS_TAG]
        if (gflags && gflags[6] === 1 && gflags[7]) {
            return typeof gflags[7].toBuffer === 'function' ? gflags[7].toBuffer() : String(gflags[7])
        }
    }
    return null
}

/**
 * Decodes an unzipped `SsoRecvLongMsg` buffer and extracts the inner `RichText.elems` array.
 */
export const extractLongMsgInnerElems = (pb: any, buf: Buffer): any[] | null => {
    const decoded = pb.decode(buf)
    let innerMsg = decoded?.[1]
    if (Array.isArray(innerMsg)) innerMsg = innerMsg[0]
    if (!innerMsg?.[3]?.[1]?.[2] && decoded?.[2]) {
        const multiEntries = Array.isArray(decoded[2]) ? decoded[2] : [decoded[2]]
        for (const entry of multiEntries) {
            const candidateList = entry?.[2]?.[1]
            const candidate = Array.isArray(candidateList) ? candidateList[0] : candidateList
            if (candidate?.[3]?.[1]?.[2]) {
                innerMsg = candidate
                break
            }
        }
    }
    const rawInner = innerMsg?.[3]?.[1]?.[2]
    if (!rawInner) return null
    return Array.isArray(rawInner) ? rawInner : [rawInner]
}

/**
 * Downloads and unzips a QQ LongMsg payload via `SsoRecvLongMsg` (trying LongMsg type=1, fallback MultiMsg type=3).
 */
export const downloadLongMsgPayload = async (
    client: any,
    pb: any,
    common: any,
    resid: Buffer | string,
): Promise<Buffer> => {
    const residStr = Buffer.isBuffer(resid) ? resid.toString('utf8') : String(resid)
    let lastErr: unknown
    for (const msgType of [1, 3]) {
        try {
            const body = pb.encode({
                1: {
                    1: {
                        2: client.uin,
                    },
                    2: residStr,
                    3: msgType,
                },
                15: {
                    1: 2,
                    2: 2,
                    3: 9,
                    4: 0,
                },
            })
            const payload = await client.sendUni('trpc.group.long_msg_interface.MsgService.SsoRecvLongMsg', body)
            const rsp = pb.decode(payload)?.[1]
            if (rsp?.[4]) {
                return await common.unzip(rsp[4].toBuffer())
            }
        } catch (err) {
            lastErr = err
        }
    }
    throw lastErr instanceof Error ? lastErr : new Error('failed to download longmsg')
}

/**
 * Expands an incoming C2C/Group protobuf message carrying `Elem 37 { 6: 1, 7: resid }` into its inner elements,
 * preserving outer metadata elems (such as reply `Elem 45`, bubble `Elem 9`, extraInfo `Elem 16`, reactions `Elem 53`).
 */
export const expandIncomingLongMsg = async (client: any, pb: any, common: any, msg: any): Promise<any> => {
    const rich = msg?.[3]?.[1]
    const rawElems = rich?.[2]
    const longMsgResid = extractLongMsgResid(rawElems)
    if (!longMsgResid) return msg
    const elemList = Array.isArray(rawElems) ? rawElems : [rawElems]
    try {
        const buf = await downloadLongMsgPayload(client, pb, common, longMsgResid)
        const innerElems = extractLongMsgInnerElems(pb, buf)
        if (!innerElems || innerElems.length === 0) return msg
        const keptOuter = elemList.filter((wrapper: any) => {
            const gflags = wrapper?.[OICQ_LONGMSG_FLAGS_TAG]
            return !(gflags && gflags[6] === 1 && gflags[7])
        })
        const expandedRich = Object.assign(Object.create(Object.getPrototypeOf(rich) || Object.prototype), rich, {
            2: [...keptOuter, ...innerElems],
        })
        const expandedBody = Object.assign(Object.create(Object.getPrototypeOf(msg[3]) || Object.prototype), msg[3], {
            1: expandedRich,
        })
        return Object.assign(Object.create(Object.getPrototypeOf(msg) || Object.prototype), msg, {
            3: expandedBody,
        })
    } catch (err) {
        client?.logger?.error?.('解析超长消息失败', err)
        return msg
    }
}

/**
 * Builds the gzipped `MultiMsg` payload wrapping `innerElems` for `SsoSendLongMsg` / `uploadMultiMsg`.
 */
export const buildCompressedLongMsgBody = async (
    pb: any,
    common: any,
    params: {
        selfUin: number
        selfNick: string
        target: number
        targetUid: string | null
        dm: boolean
        innerElems: any[]
    },
): Promise<Buffer> => {
    const seq = crypto.randomBytes(2).readUInt16BE() & 0x7fff
    const rand = crypto.randomBytes(4).readUInt32BE()
    const node = {
        1: {
            1: params.selfUin,
            5: params.dm ? params.target : null,
            6: params.targetUid,
            7: params.dm ? { 6: params.selfNick } : null,
            8: params.dm ? null : { 1: params.target, 4: params.selfNick },
        },
        2: {
            1: params.dm ? 166 : 82,
            2: params.dm ? 11 : null,
            3: params.dm ? 11 : null,
            4: rand,
            5: seq,
            6: common.timestamp(),
            7: 1,
            8: 0,
            9: 0,
            15: {
                1: 0,
                2: 0,
                3: 0,
                4: '',
                5: '',
            },
        },
        3: {
            1: {
                2: params.innerElems,
            },
        },
    }

    return await gzipAsync(
        pb.encode({
            1: [node],
            2: [
                {
                    1: 'MultiMsg',
                    2: {
                        1: [node],
                    },
                },
            ],
        }),
    )
}

/**
 * Uploads `rawElems` as a QQ native LongMsg (`SsoSendLongMsg`, fallback `uploadMultiMsg`) and sends
 * the compact outer `PbSendMsg` carrying `{ 37: { 6: 1, 7: resid } }` (plus outer reply `Elem 45` if present).
 * Passes `flag = false` to `originalSend` so Group chats wait the full 5s for the echo and never misfire `sendByFrag`.
 */
export const sendElemsAsLongMsg = async (
    builder: any,
    pb: any,
    common: any,
    multiMod: any,
    rawElems: any[],
    originalSend: (rich: any, flag?: boolean) => Promise<any>,
): Promise<any | null> => {
    const dm = builder.type === 0
    const target = builder.target
    const selfUin = builder.c.uin
    const selfNick = String(builder.c.nickname || selfUin)
    const replyElem = builder.reply
    const innerElems = replyElem ? rawElems.filter((e) => e !== replyElem) : rawElems
    if (innerElems.length === 0) return null

    const targetUid = dm ? builder.c.uin2uid_map?.get?.(target) || null : null
    const compressed = await buildCompressedLongMsgBody(pb, common, {
        selfUin,
        selfNick,
        target,
        targetUid,
        dm,
        innerElems,
    })

    let resid: string | Buffer
    try {
        resid = await multiMod.uploadMultiMsgNt.call(builder.c, target, compressed, dm)
    } catch (err) {
        builder.c?.logger?.warn?.(
            `[longmsg] uploadMultiMsgNt failed, trying legacy uploadMultiMsg: ${err instanceof Error ? err.message : String(err)}`,
        )
        resid = await multiMod.uploadMultiMsg.call(builder.c, target, compressed, dm)
    }
    if (!resid) return null

    const outerElems: any[] = []
    if (replyElem) {
        outerElems.push(replyElem)
    }
    outerElems.push(buildLongMsgRefElem(resid))
    return await originalSend.call(builder, { 2: outerElems }, false)
}
