export interface MessageCalendarDay {
    /** Local-timezone day key: Math.floor((time + tzOffsetMinutes * 60000) / 86400000) */
    epochDay: number
    /** Earliest non-deleted message ID on this day */
    firstMessageId: string
    /** Timestamp (epoch ms) of the earliest message on this day */
    firstTime: number
    /** Number of non-deleted messages on this day */
    count: number
    /** Optional representative photo URL for circular calendar day thumbnail */
    previewImageUrl?: string
    /** Message ID owning previewImageUrl */
    previewMessageId?: string
    /** File ID (fid) if available */
    previewFileId?: string
}

export interface MessageCalendarResponse {
    roomId: number
    tzOffsetMinutes: number
    days: MessageCalendarDay[]
}
