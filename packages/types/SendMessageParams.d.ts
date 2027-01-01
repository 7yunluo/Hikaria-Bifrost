import Room from './Room'
import AtCacheItem from './AtCacheElem'
import type { HikariaMiraiPayload } from './MessageMirai'

/** 单张图片/音频附件 */
export interface ImageAttachment {
    /** base64 数据（data:image/xxx;base64,... 或 data:audio;base64,...） */
    b64?: string
    /** 图片/音频 URL 或路径 */
    url?: string
    /** 附件 MIME 类型，用于区分图片和语音 */
    type?: string
    /** 协议侧资源标识，语音 +1 时优先复用，避免重新编码 */
    fid?: string
    /** Attachment position in the message text. */
    order?: number
    /** 自定义图片/表情外显文案 */
    summary?: string
    /** 是否以原图标记发送 */
    original?: boolean
}

type SendMessageParams = {
    content: string
    roomId?: number
    file?: {
        type: string
        path: string
        size: number
        name?: string
        asVideo?: boolean
        width?: number
        height?: number
        duration?: number
    }
    replyMessage?: any
    room?: Room
    /** 图片/音频附件列表 */
    media?: ImageAttachment[]
    at: AtCacheItem[]
    sticker?: boolean
    messageType?: string
    /** 发送图片/表情时的默认自定义外显文案 */
    imageSummary?: string
    /** 客户端生成的幂等消息标识（如 pendingId），用于防止重试或排队导致的重复发送 */
    clientMsgId?: string
    /** Hikaria 客户端私有协议载荷（由支持的适配器通过 mirai 消息段随普通文本一起发送） */
    hikaria?: HikariaMiraiPayload
}

export type SendMessageAckStatus = 'accepted' | 'in_flight' | 'already_sent' | 'failed'

export interface SendMessageAck {
    ok: boolean
    status: SendMessageAckStatus
    clientMsgId?: string
    messageId?: string
    startedAt?: number
    error?: string
}

export type SendMessageStatus = 'unknown' | 'in_flight' | 'sent' | 'failed'

export interface SendMessageStatusResult {
    status: SendMessageStatus
    clientMsgId?: string
    roomId?: number
    messageId?: string
    startedAt?: number
    completedAt?: number
    error?: string
}

export default SendMessageParams
