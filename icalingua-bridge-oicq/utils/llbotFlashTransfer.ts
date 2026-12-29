/**
 * LLBot 直连模式下的 QQ 闪传客户端直传 v2 控制协议（零依赖 Protobuf 线格式）
 *
 * 字段映射对齐 oicq-icalingua-plus-plus lib/message/qfile-native.js、nt-media.js
 * 与 lucky-lillia-plugin-ntqq-protocol src/qqProtocol/mixins/media.ts
 */

import {
    RawPbField,
    decodeOidbBase,
    decodeRawPbFields,
    encodeBytesField,
    encodeMessageField,
    encodeOidbBase,
    encodeStringField,
    encodeVarintField,
} from './oidbPbMini'

export type SendPbFn = (
    cmd: string,
    pb: Buffer | Uint8Array,
) => Promise<{ cmd?: string; pb?: Buffer | Uint8Array | string }>

export interface FlashTransferSelfInfo {
    uin: number
    nick: string
    uid: string
}

export interface LlbotFlashTransferTicket {
    ukey: string
    appid: number
    file_id: string
    app_type: number
    indexNodeBytes: Buffer
    storage_type: number
    storage_info: Buffer
    biz_trans_info: Buffer
}

export interface LlbotFlashTransferMessageTarget {
    type: 'private' | 'group'
    target: string | number
}

export interface LlbotFlashTransferMessageStatus {
    target: { type: 'private' | 'group'; target: string }
    result: number
    message: string
}

export class LlbotFlashTransferError extends Error {
    code: number
    constructor(code: number, message: string) {
        super(message || 'unknown flash transfer error')
        this.name = 'LlbotFlashTransferError'
        this.code = code
    }
}

let mediaReqSeq = 0
const nextMediaReqSeq = (): number => {
    mediaReqSeq = (mediaReqSeq + 1) & 0x7fffffff
    if (mediaReqSeq === 0) mediaReqSeq = 1
    return mediaReqSeq
}

const getFirstField = (fields: RawPbField[], fieldNo: number): RawPbField | undefined =>
    fields.find((f) => f.fieldNo === fieldNo)

const getVarint = (fields: RawPbField[], fieldNo: number): bigint | undefined => getFirstField(fields, fieldNo)?.varint

const getBytes = (fields: RawPbField[], fieldNo: number): Buffer | undefined => getFirstField(fields, fieldNo)?.bytes

const getString = (fields: RawPbField[], fieldNo: number): string => {
    const b = getBytes(fields, fieldNo)
    return b ? b.toString('utf8') : ''
}

const getAllBytes = (fields: RawPbField[], fieldNo: number): Buffer[] => {
    const out: Buffer[] = []
    for (const f of fields) {
        if (f.fieldNo === fieldNo && f.bytes) out.push(f.bytes)
    }
    return out
}

const checkString = (value: unknown, name: string): string => {
    if (typeof value !== 'string' || !value.trim()) {
        throw new TypeError(`${name} must be a non-empty string`)
    }
    return value
}

const checkInteger = (value: unknown, name: string, minimum = 0): number => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
        throw new RangeError(`${name} is out of range`)
    }
    return value
}

const toHex = (value: unknown, name: string, length: number): string => {
    let hex = ''
    if (Buffer.isBuffer(value)) {
        hex = value.toString('hex')
    } else if (value instanceof Uint8Array) {
        hex = Buffer.from(value).toString('hex')
    } else {
        hex = checkString(value, name).toLowerCase()
    }
    if (!new RegExp(`^[a-f0-9]{${length}}$`).test(hex)) {
        throw new TypeError(`${name} must be a ${length}-char hexadecimal string`)
    }
    return hex
}

const sendOidb = async (
    sendPB: SendPbFn,
    command: number,
    subCommand: number,
    body: Buffer,
    isReserved: boolean,
): Promise<Buffer> => {
    const cmd = `OidbSvcTrpcTcp.0x${command.toString(16)}_${subCommand}`
    const req = encodeOidbBase(command, subCommand, body, isReserved)
    const res = await sendPB(cmd, req)
    const decoded = decodeOidbBase(res?.pb)
    if (decoded.errorCode !== 0) {
        throw new LlbotFlashTransferError(
            decoded.errorCode,
            decoded.errorMsg || `${cmd} failed (errorCode=${decoded.errorCode})`,
        )
    }
    return decoded.body
}

const encodeNTMediaHead = (seq: number, appType: number, command: number): Buffer =>
    Buffer.concat([
        encodeMessageField(1, [encodeVarintField(1, seq), encodeVarintField(2, command)]),
        encodeMessageField(2, [
            encodeVarintField(101, 2),
            encodeVarintField(102, 4),
            encodeVarintField(103, appType),
            encodeVarintField(200, 5),
        ]),
        encodeMessageField(3, [encodeVarintField(1, 2)]),
    ])

const checkNTMediaHead = (rspFields: RawPbField[], expectedCommand: number): void => {
    const headBytes = getBytes(rspFields, 1)
    if (!headBytes) {
        throw new LlbotFlashTransferError(-1, 'native media response has no header')
    }
    const headFields = decodeRawPbFields(headBytes)
    const retCode = Number(getVarint(headFields, 2) ?? 0n)
    if (retCode !== 0) {
        throw new LlbotFlashTransferError(retCode, getString(headFields, 3) || `native media error ${retCode}`)
    }
    const commonBytes = getBytes(headFields, 1)
    const commonCmd = commonBytes ? Number(getVarint(decodeRawPbFields(commonBytes), 2) ?? 0n) : 0
    if (commonCmd !== expectedCommand) {
        throw new LlbotFlashTransferError(-1, 'native media response has an unexpected command')
    }
}

interface NormalizedFileNode {
    fileset_id: string
    cli_fileid: string
    is_dir: boolean
    parent_id: string
    cli_file_index: number
    depth: number
    file_type: number
    name: string
    is_cover: boolean
    file_size: string | number
    file_count: number
    sha1?: string
    md5?: string
    physical: { id: string }
    srv_fileid: string
}

const normalizeInputFileNode = (file: any, index: number, filesetId: string): NormalizedFileNode => {
    const isDir = Boolean(file?.is_dir)
    const rawSize = Number(file?.file_size)
    const size = checkInteger(rawSize, 'file size')
    const sha1 = file?.sha1 ? String(file.sha1).toLowerCase() : undefined
    const md5 = file?.md5 ? String(file.md5).toLowerCase() : undefined
    if (!isDir) {
        if (!sha1 || !/^[a-f0-9]{40}$/.test(sha1) || !md5 || !/^[a-f0-9]{32}$/.test(md5)) {
            throw new TypeError('file metadata requires hexadecimal MD5 and SHA1')
        }
    }
    return {
        fileset_id: filesetId,
        cli_fileid: checkString(file?.cli_fileid, 'client file id'),
        is_dir: isDir,
        parent_id: file?.parent_id ? String(file.parent_id) : '',
        cli_file_index: checkInteger(
            file?.cli_file_index === undefined ? index + 1 : Number(file.cli_file_index),
            'client file index',
            1,
        ),
        depth: checkInteger(file?.depth === undefined ? 1 : Number(file.depth), 'file depth'),
        file_type: checkInteger(
            file?.file_type === undefined ? (isDir ? 25 : 11) : Number(file.file_type),
            'file type',
        ),
        name: checkString(file?.name, 'file name'),
        is_cover: Boolean(file?.is_cover),
        file_size: size,
        file_count: checkInteger(file?.file_count === undefined ? 0 : Number(file.file_count), 'file count'),
        sha1,
        md5,
        physical: { id: '' },
        srv_fileid: '',
    }
}

const encodeFlashFileNode = (node: NormalizedFileNode): Buffer => {
    const parts: Buffer[] = [
        encodeStringField(1, node.fileset_id),
        encodeStringField(2, node.cli_fileid),
        encodeVarintField(3, node.is_dir ? 1 : 0),
        encodeStringField(4, node.parent_id),
        encodeVarintField(5, node.cli_file_index),
        encodeVarintField(6, node.depth),
        encodeVarintField(7, node.file_type),
        encodeStringField(8, node.name),
        encodeStringField(9, node.name),
        encodeVarintField(10, node.is_cover ? 1 : 0),
        encodeVarintField(11, BigInt(node.file_size)),
        encodeVarintField(12, node.file_count),
    ]
    if (node.sha1) parts.push(encodeStringField(20, node.sha1))
    parts.push(encodeStringField(24, ''))
    if (node.md5) parts.push(encodeStringField(25, node.md5))
    return Buffer.concat(parts)
}

const mergeReturnedFileNode = (target: NormalizedFileNode, fields: RawPbField[]): void => {
    const fsId = getString(fields, 1)
    if (fsId) target.fileset_id = fsId
    const isDir = getVarint(fields, 3)
    if (isDir !== undefined) target.is_dir = isDir !== 0n
    const parentId = getBytes(fields, 4)
    if (parentId !== undefined) target.parent_id = parentId.toString('utf8')
    const cliIndex = getVarint(fields, 5)
    if (cliIndex !== undefined) target.cli_file_index = Number(cliIndex)
    const depth = getVarint(fields, 6)
    if (depth !== undefined) target.depth = Number(depth)
    const fileType = getVarint(fields, 7)
    if (fileType !== undefined) target.file_type = Number(fileType)
    const name = getString(fields, 8)
    if (name) target.name = name
    const isCover = getVarint(fields, 10)
    if (isCover !== undefined) target.is_cover = isCover !== 0n
    const fileSize = getVarint(fields, 11)
    if (fileSize !== undefined) {
        target.file_size = fileSize > BigInt(Number.MAX_SAFE_INTEGER) ? fileSize.toString() : Number(fileSize)
    }
    const fileCount = getVarint(fields, 12)
    if (fileCount !== undefined) target.file_count = Number(fileCount)
    const physicalBytes = getBytes(fields, 13)
    if (physicalBytes) {
        const physicalId = getString(decodeRawPbFields(physicalBytes), 1)
        if (physicalId) target.physical = { id: physicalId }
    }
    const srvFileId = getString(fields, 15)
    if (srvFileId) target.srv_fileid = srvFileId
    const sha1 = getString(fields, 20)
    if (sha1) target.sha1 = sha1
    const md5 = getString(fields, 25)
    if (md5) target.md5 = md5
}

const getBizTransInfo = (task: { fileset_id: string }, file: any): Buffer => {
    const filesetId = checkString(task?.fileset_id, 'fileset id')
    if (file?.fileset_id && file.fileset_id !== filesetId) {
        throw new TypeError('file does not belong to this fileset')
    }
    return Buffer.concat([
        encodeStringField(1, filesetId),
        encodeStringField(2, filesetId),
        encodeStringField(3, checkString(file?.cli_fileid, 'client file id')),
        encodeVarintField(4, checkInteger(Number(file?.depth ?? 0), 'file depth')),
        encodeVarintField(5, file?.is_cover ? 1 : 0),
        encodeVarintField(6, 0),
        encodeVarintField(7, checkInteger(Number(file?.file_type ?? 0), 'file type')),
        encodeStringField(8, file?.srv_fileid ? String(file.srv_fileid) : ''),
        encodeVarintField(9, file?.is_cover_original ? 1 : 0),
        encodeVarintField(10, 0),
        encodeVarintField(11, 0),
        encodeVarintField(12, 0),
        encodeVarintField(13, 0),
        encodeVarintField(14, 0),
    ])
}

/**
 * 1. 创建文件集 (OidbSvcTrpcTcp.0x93cf_1)
 */
export async function createFlashFileSetV2(
    sendPB: SendPbFn,
    self: FlashTransferSelfInfo,
    name: string,
    options: {
        duration?: number
        total_file_count?: number
        total_file_size?: number
        first_level_item_count?: number
    } = {},
) {
    const cleanName = checkString(name, 'fileset name')
    const duration = options.duration === undefined ? 7 * 86400 : options.duration
    if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 0xffffffff) {
        throw new RangeError('duration must be a positive uint32 integer in seconds')
    }
    const totalFileCount = checkInteger(
        options.total_file_count === undefined ? 1 : options.total_file_count,
        'total file count',
        1,
    )
    const totalFileSize = checkInteger(
        options.total_file_size === undefined ? 0 : options.total_file_size,
        'total file size',
    )
    const firstLevelItemCount = checkInteger(
        options.first_level_item_count === undefined ? totalFileCount : options.first_level_item_count,
        'first level item count',
        1,
    )
    if (firstLevelItemCount > 0xffffffff) {
        throw new RangeError('first level item count exceeds uint32 range')
    }

    const metaParts: Buffer[] = [
        encodeStringField(2, cleanName),
        encodeStringField(3, ''),
        encodeVarintField(4, totalFileCount),
        encodeVarintField(5, totalFileSize),
    ]
    if (self.uin) {
        metaParts.push(
            encodeMessageField(10, [
                encodeStringField(1, String(self.uin)),
                // 服务端 prepFlashFileSet 会校验创建者昵称非空
                encodeStringField(2, self.nick || 'QQ用户'),
                encodeStringField(3, self.uid || ''),
                encodeStringField(4, ''),
            ]),
        )
    }
    metaParts.push(
        encodeVarintField(16, firstLevelItemCount),
        encodeVarintField(20, 0),
        encodeVarintField(21, 0),
        encodeVarintField(23, 0),
        // 缺少字段 24 时后续 0x93db_1 会被拒（errorCode=100200）
        encodeMessageField(24, [encodeVarintField(2, 0), encodeStringField(3, '')]),
    )

    const body = Buffer.concat([
        encodeVarintField(1, 1),
        encodeMessageField(2, metaParts),
        encodeVarintField(3, 14),
        encodeVarintField(4, duration),
    ])
    const rspBody = await sendOidb(sendPB, 0x93cf, 1, body, true)
    const rspFields = decodeRawPbFields(rspBody)
    const task_id = getString(rspFields, 1)
    const fileset_id = getString(rspFields, 2)
    const share_link = getString(rspFields, 3)
    if (!fileset_id || !task_id || !share_link) {
        throw new LlbotFlashTransferError(-1, 'create fileset response is missing its identifiers')
    }
    return {
        fileset_id,
        task_id,
        share_link,
        expire_time: Number(getVarint(rspFields, 4) ?? 0n),
        expire_left_time: Number(getVarint(rspFields, 5) ?? 0n),
    }
}

/**
 * 2. 分批登记文件节点 (OidbSvcTrpcTcp.0x93d0_1，每批最多 200) 并预备文件集 (OidbSvcTrpcTcp.0x93db_1)
 */
export async function addFlashFilesV2(
    sendPB: SendPbFn,
    task: { fileset_id: string; task_id: string },
    files: any[],
): Promise<NormalizedFileNode[]> {
    const filesetId = checkString(task?.fileset_id, 'fileset id')
    const taskId = checkString(task?.task_id, 'upload task id')
    if (!Array.isArray(files) || !files.length) {
        throw new TypeError('files must be a non-empty array')
    }
    const nodes = files.map((file, index) => normalizeInputFileNode(file, index, filesetId))
    const ids = new Set(nodes.map((n) => n.cli_fileid))
    if (ids.size !== nodes.length) {
        throw new TypeError('duplicate client file id')
    }

    const totalBatches = Math.ceil(nodes.length / 200)
    for (let seq = 0; seq < totalBatches; ++seq) {
        const batch = nodes.slice(seq * 200, (seq + 1) * 200)
        const requestSeq = seq + 1
        const parts: Buffer[] = [encodeVarintField(1, 1), encodeStringField(2, taskId), encodeStringField(3, filesetId)]
        for (const node of batch) {
            parts.push(encodeBytesField(4, encodeFlashFileNode(node)))
        }
        parts.push(encodeVarintField(5, requestSeq), encodeVarintField(6, totalBatches))

        const rspBody = await sendOidb(sendPB, 0x93d0, 1, Buffer.concat(parts), true)
        const rspFields = decodeRawPbFields(rspBody)
        const rspSeq = Number(getVarint(rspFields, 1) ?? 0n)
        const rspTaskId = getString(rspFields, 2)
        const rspFileSetId = getString(rspFields, 3)
        if (
            rspSeq !== requestSeq ||
            (rspTaskId && rspTaskId !== taskId) ||
            (rspFileSetId && rspFileSetId !== filesetId)
        ) {
            throw new LlbotFlashTransferError(-1, 'add files response does not match its upload task')
        }
        for (const failBuf of getAllBytes(rspFields, 5)) {
            const failFields = decodeRawPbFields(failBuf)
            const failCode = Number(getVarint(failFields, 2) ?? 0n)
            if (failCode !== 0) {
                throw new LlbotFlashTransferError(failCode, `add file failed: ${getString(failFields, 1)}`)
            }
        }
        const batchById = new Map(batch.map((n) => [n.cli_fileid, n]))
        const returned = new Set<string>()
        for (const fileBuf of getAllBytes(rspFields, 4)) {
            const fileFields = decodeRawPbFields(fileBuf)
            const cliFileId = getString(fileFields, 2)
            const fsId = getString(fileFields, 1)
            const target = batchById.get(cliFileId)
            if (!target || returned.has(cliFileId) || (fsId && fsId !== filesetId)) {
                throw new LlbotFlashTransferError(-1, 'add files returned an unexpected file')
            }
            returned.add(cliFileId)
            mergeReturnedFileNode(target, fileFields)
        }
    }

    await sendOidb(sendPB, 0x93db, 1, Buffer.concat([encodeStringField(1, taskId), encodeStringField(2, '')]), true)
    return nodes
}

/**
 * 3. 申请文件上传凭证 (OidbSvcTrpcTcp.0x12a9_100，isReserved=false)
 */
export async function applyFlashUploadV2(
    sendPB: SendPbFn,
    task: { fileset_id: string },
    file: any,
    source: { name: string; size: number; md5: string | Buffer; sha1: string | Buffer },
): Promise<LlbotFlashTransferTicket> {
    const size = checkInteger(Number(source?.size), 'file size')
    const md5Hex = toHex(source?.md5, 'file MD5', 32)
    const sha1Hex = toHex(source?.sha1, 'file SHA1', 40)
    const name = checkString(source?.name, 'file name')
    const appType = file?.is_cover ? 23 : 22
    const bizTransInfo = getBizTransInfo(task, file)
    const emptyBuf = Buffer.alloc(0)

    const fileInfo = Buffer.concat([
        encodeVarintField(1, size),
        encodeStringField(2, md5Hex),
        encodeStringField(3, sha1Hex),
        encodeStringField(4, name),
        encodeMessageField(5, [
            encodeVarintField(1, 0),
            encodeVarintField(2, 0),
            encodeVarintField(3, 0),
            encodeVarintField(4, 0),
        ]),
        encodeVarintField(6, 0),
        encodeVarintField(7, 0),
        encodeVarintField(8, 0),
        encodeVarintField(9, 0),
    ])

    const body = Buffer.concat([
        encodeBytesField(1, encodeNTMediaHead(nextMediaReqSeq(), appType, 100)),
        encodeMessageField(2, [
            encodeMessageField(1, [encodeBytesField(1, fileInfo), encodeVarintField(2, 0)]),
            encodeVarintField(2, 0),
            encodeVarintField(3, 0),
            encodeVarintField(4, 0),
            encodeVarintField(5, 0),
            encodeMessageField(6, [
                encodeMessageField(1, [encodeVarintField(1, 0), encodeStringField(2, '')]),
                encodeMessageField(2, [encodeBytesField(3, emptyBuf)]),
                encodeMessageField(3, [encodeBytesField(11, emptyBuf), encodeBytesField(12, emptyBuf)]),
                encodeMessageField(4, [encodeStringField(1, '')]),
                encodeVarintField(10, 0),
            ]),
            encodeVarintField(7, 0),
            encodeVarintField(8, 0),
            encodeBytesField(9, bizTransInfo),
        ]),
    ])

    const rspBody = await sendOidb(sendPB, 0x12a9, 100, body, false)
    const rspFields = decodeRawPbFields(rspBody)
    checkNTMediaHead(rspFields, 100)

    const uploadBytes = getBytes(rspFields, 2)
    if (!uploadBytes) {
        throw new LlbotFlashTransferError(-1, 'QQNT 媒体上传响应缺少 upload 字段')
    }
    const uploadFields = decodeRawPbFields(uploadBytes)
    const ukey = getString(uploadFields, 1)

    const infoContainer = getBytes(uploadFields, 6)
    const infoList = infoContainer ? getAllBytes(decodeRawPbFields(infoContainer), 1) : []
    let matchedNodeFields: RawPbField[] | null = null
    for (const infoBuf of infoList) {
        const infoFields = decodeRawPbFields(infoBuf)
        const nodeBytes = getBytes(infoFields, 1)
        if (!nodeBytes) continue
        const nodeFields = decodeRawPbFields(nodeBytes)
        const nodeFileInfoBytes = getBytes(nodeFields, 1)
        if (!nodeFileInfoBytes) continue
        const nodeSha1 = getString(decodeRawPbFields(nodeFileInfoBytes), 3).toLowerCase()
        if (nodeSha1 === sha1Hex) {
            matchedNodeFields = nodeFields
            break
        }
    }
    if (!matchedNodeFields) {
        throw new LlbotFlashTransferError(-1, 'QQNT 媒体上传响应缺少匹配的文件信息')
    }

    const fileId = getString(matchedNodeFields, 2)
    if (!fileId) {
        throw new LlbotFlashTransferError(-1, 'QQNT 媒体上传响应缺少 file_id')
    }

    const appid = Number(getVarint(matchedNodeFields, 7) ?? 0n)
    // 秒传命中或 0 字节文件时 ukey 为空，此时服务端可能不返回 appid
    if (ukey && (!Number.isSafeInteger(appid) || appid <= 0 || appid > 0xffffffff)) {
        throw new LlbotFlashTransferError(-1, 'upload response has no store appid')
    }

    // 7、8 是响应中的应用标识，0x12a9_103 回传 IndexNode 时必须只保留 1–6 且保留原始字段 1 字节
    const nodeFileInfoRaw = getBytes(matchedNodeFields, 1) ?? Buffer.alloc(0)
    const nodeFileUuidRaw = getBytes(matchedNodeFields, 2) ?? Buffer.alloc(0)
    const indexNodeBytes = Buffer.concat([
        encodeBytesField(1, nodeFileInfoRaw),
        encodeBytesField(2, nodeFileUuidRaw),
        encodeVarintField(3, getVarint(matchedNodeFields, 3) ?? 0n),
        encodeVarintField(4, getVarint(matchedNodeFields, 4) ?? 0n),
        encodeVarintField(5, getVarint(matchedNodeFields, 5) ?? 0n),
        encodeVarintField(6, getVarint(matchedNodeFields, 6) ?? 0n),
    ])

    let storageType = 0
    let storageInfo: Buffer = Buffer.alloc(0)
    for (const sBuf of getAllBytes(uploadFields, 7)) {
        const sFields = decodeRawPbFields(sBuf)
        const sErr = Number(getVarint(sFields, 1) ?? 0n)
        if (!sErr) {
            storageType = Number(getVarint(sFields, 2) ?? 0n)
            storageInfo = getBytes(sFields, 3) ?? Buffer.alloc(0)
        }
    }

    const respBizTrans = getBytes(uploadFields, 12)
    return {
        ukey,
        appid,
        file_id: fileId,
        app_type: appType,
        indexNodeBytes,
        storage_type: storageType,
        storage_info: storageInfo,
        biz_trans_info: respBizTrans && respBizTrans.length > 0 ? respBizTrans : bizTransInfo,
    }
}

/**
 * 4. 通知单个文件上传完成 (OidbSvcTrpcTcp.0x12a9_103，isReserved=false)
 */
export async function completeFlashFileV2(sendPB: SendPbFn, ticket: LlbotFlashTransferTicket): Promise<void> {
    if (!ticket?.indexNodeBytes || !Buffer.isBuffer(ticket.indexNodeBytes)) {
        throw new LlbotFlashTransferError(-1, 'invalid flash transfer upload ticket')
    }
    const emptyBuf = Buffer.alloc(0)
    const body = Buffer.concat([
        encodeBytesField(1, encodeNTMediaHead(nextMediaReqSeq(), ticket.app_type || 22, 103)),
        encodeMessageField(12, [
            encodeBytesField(1, ticket.indexNodeBytes),
            encodeMessageField(2, [encodeVarintField(1, 2)]),
            encodeMessageField(3, [
                encodeVarintField(1, 0),
                encodeVarintField(2, 0),
                encodeVarintField(3, 0),
                encodeStringField(4, ''),
            ]),
            encodeMessageField(4, [
                encodeVarintField(1, ticket.storage_type || 0),
                encodeBytesField(2, ticket.storage_info || emptyBuf),
            ]),
            encodeBytesField(10, ticket.biz_trans_info || emptyBuf),
        ]),
    ])

    const rspBody = await sendOidb(sendPB, 0x12a9, 103, body, false)
    const rspFields = decodeRawPbFields(rspBody)
    checkNTMediaHead(rspFields, 103)

    const completeBytes = getBytes(rspFields, 12)
    if (!completeBytes) {
        throw new LlbotFlashTransferError(-1, 'file completion response has no completion body')
    }
    const completeFields = decodeRawPbFields(completeBytes)
    const businessBytes = getBytes(completeFields, 2)
    if (businessBytes) {
        const businessFields = decodeRawPbFields(businessBytes)
        const bizCode = Number(getVarint(businessFields, 1) ?? 0n)
        if (bizCode !== 0) {
            throw new LlbotFlashTransferError(
                bizCode,
                getString(businessFields, 2) || `complete file failed (${bizCode})`,
            )
        }
    }
}

/**
 * 5. 提交整个上传任务 (OidbSvcTrpcTcp.0x93d1_1，状态 6 表示完成)
 */
export async function submitFlashUploadV2(sendPB: SendPbFn, taskId: string): Promise<void> {
    const body = Buffer.concat([encodeStringField(1, checkString(taskId, 'upload task id')), encodeVarintField(2, 6)])
    await sendOidb(sendPB, 0x93d1, 1, body, true)
}

/**
 * 6. 由服务端下发原生闪传卡片消息 (OidbSvcTrpcTcp.0x93d7_1)
 */
export async function sendFlashTransferNativeV2(
    sendPB: SendPbFn,
    filesetId: string,
    target: LlbotFlashTransferMessageTarget | LlbotFlashTransferMessageTarget[],
): Promise<LlbotFlashTransferMessageStatus[]> {
    const cleanFilesetId = checkString(filesetId, 'fileset id')
    const targets = Array.isArray(target) ? target : [target]
    if (!targets.length) {
        throw new TypeError('message targets must be a non-empty array')
    }

    const peerKeys = new Set<string>()
    const peerBufs: Buffer[] = []
    const orderedKeys: string[] = []

    for (const item of targets) {
        let key: string
        let buf: Buffer
        if (item?.type === 'group') {
            const id = String(item.target)
            if (!/^[1-9]\d*$/.test(id) || BigInt(id) > 0xffffffffffffffffn) {
                throw new TypeError('invalid flash transfer group id')
            }
            if (typeof item.target === 'number' && !Number.isSafeInteger(item.target)) {
                throw new TypeError('invalid flash transfer group id')
            }
            key = `2:${id}`
            buf = Buffer.concat([encodeVarintField(1, 2), encodeMessageField(3, [encodeVarintField(1, BigInt(id))])])
        } else if (item?.type === 'private') {
            const uid = typeof item.target === 'string' ? item.target : ''
            if (!uid.startsWith('u_') || uid.length <= 2) {
                throw new TypeError('flash transfer requires a known user UID')
            }
            key = `1:${uid}`
            buf = Buffer.concat([encodeVarintField(1, 1), encodeMessageField(2, [encodeStringField(1, uid)])])
        } else {
            throw new TypeError('message target type must be private or group')
        }
        if (peerKeys.has(key)) {
            throw new TypeError('duplicate flash transfer message target')
        }
        peerKeys.add(key)
        peerBufs.push(buf)
        orderedKeys.push(key)
    }

    const parts = peerBufs.map((p) => encodeBytesField(1, p))
    parts.push(encodeStringField(2, cleanFilesetId))

    const rspBody = await sendOidb(sendPB, 0x93d7, 1, Buffer.concat(parts), true)
    const rspFields = decodeRawPbFields(rspBody)

    const byKey = new Map<string, LlbotFlashTransferMessageStatus>()
    for (const statusBuf of getAllBytes(rspFields, 1)) {
        const sFields = decodeRawPbFields(statusBuf)
        const resultCode = Number(getVarint(sFields, 1) ?? 0n)
        const message = getString(sFields, 2)
        const peerBytes = getBytes(sFields, 3)
        if (!peerBytes) {
            throw new LlbotFlashTransferError(-1, 'invalid flash transfer message status')
        }
        const pFields = decodeRawPbFields(peerBytes)
        const peerType = Number(getVarint(pFields, 1) ?? 0n)
        if (peerType !== 1 && peerType !== 2) {
            throw new LlbotFlashTransferError(-1, 'invalid flash transfer message status')
        }
        let targetId = ''
        if (peerType === 1) {
            const privBytes = getBytes(pFields, 2)
            targetId = privBytes ? getString(decodeRawPbFields(privBytes), 1) : ''
        } else {
            const grpBytes = getBytes(pFields, 3)
            const gid = grpBytes ? getVarint(decodeRawPbFields(grpBytes), 1) : undefined
            targetId = gid !== undefined ? gid.toString() : ''
        }
        const key = `${peerType}:${targetId}`
        if (!peerKeys.has(key) || byKey.has(key)) {
            throw new LlbotFlashTransferError(-1, 'invalid flash transfer message status')
        }
        byKey.set(key, {
            target: { type: peerType === 1 ? 'private' : 'group', target: targetId },
            result: resultCode,
            message,
        })
    }

    if (byKey.size !== orderedKeys.length) {
        throw new LlbotFlashTransferError(-1, 'incomplete flash transfer message statuses')
    }
    const result = orderedKeys.map((k) => byKey.get(k)!)
    const failed = result.find((s) => s.result !== 0)
    if (failed) {
        throw new LlbotFlashTransferError(failed.result, failed.message || 'flash transfer message failed')
    }
    return result
}
