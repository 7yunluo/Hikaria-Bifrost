import { MessageCalendarDay } from '@icalingua/types/MessageCalendar'

const MILLIS_PER_DAY = 86_400_000
const MAX_TZ_OFFSET_MINUTES = 14 * 60

export interface CalendarPreviewCandidate {
    type?: string
    url?: string
    fid?: string
    isFace?: boolean
    picSubType?: number
}

export function normalizeCalendarTzOffsetMinutes(tzOffsetMinutes?: number): number {
    if (typeof tzOffsetMinutes === 'number' && Number.isFinite(tzOffsetMinutes)) {
        const truncated = Math.trunc(tzOffsetMinutes)
        return Math.max(-MAX_TZ_OFFSET_MINUTES, Math.min(MAX_TZ_OFFSET_MINUTES, truncated))
    }
    return -new Date().getTimezoneOffset()
}

export function computeCalendarEpochDay(timeMs: number, tzOffsetMinutes: number): number {
    return Math.floor((timeMs + tzOffsetMinutes * 60_000) / MILLIS_PER_DAY)
}

export function pickCalendarPreviewImage(
    files?: CalendarPreviewCandidate[] | null,
    legacyFile?: CalendarPreviewCandidate | null,
): { url: string; fid?: string } | null {
    const candidates: CalendarPreviewCandidate[] = []
    if (Array.isArray(files) && files.length > 0) {
        candidates.push(...files)
    } else if (legacyFile && typeof legacyFile === 'object') {
        candidates.push(legacyFile)
    }
    for (const file of candidates) {
        if (!file || typeof file !== 'object') continue
        const type = typeof file.type === 'string' ? file.type : ''
        const url = typeof file.url === 'string' ? file.url.trim() : ''
        if (!type.startsWith('image/') || !url) continue
        if (file.isFace === true) continue
        if (file.picSubType === 1 || file.picSubType === 7) continue
        return {
            url,
            fid: typeof file.fid === 'string' && file.fid.trim() ? file.fid.trim() : undefined,
        }
    }
    return null
}

export function buildMessageCalendarDays(
    rows: Array<{ _id: string | number; time?: number | string }>,
    tzOffsetMinutes: number,
): Map<number, MessageCalendarDay> {
    const dayMap = new Map<number, MessageCalendarDay>()
    for (const row of rows) {
        const time = Number(row.time || 0)
        if (!Number.isFinite(time) || time <= 0) continue
        const messageId = row._id === undefined || row._id === null ? '' : String(row._id)
        if (!messageId) continue
        const epochDay = computeCalendarEpochDay(time, tzOffsetMinutes)
        const existing = dayMap.get(epochDay)
        if (!existing) {
            dayMap.set(epochDay, {
                epochDay,
                firstMessageId: messageId,
                firstTime: time,
                count: 1,
            })
        } else {
            existing.count += 1
            if (time < existing.firstTime || (time === existing.firstTime && messageId < existing.firstMessageId)) {
                existing.firstTime = time
                existing.firstMessageId = messageId
            }
        }
    }
    return dayMap
}

export function applyCalendarPreviewImages(
    dayMap: Map<number, MessageCalendarDay>,
    imageRows: Array<{
        _id: string | number
        time?: number | string
        files?: CalendarPreviewCandidate[] | null
        file?: CalendarPreviewCandidate | null
    }>,
    tzOffsetMinutes: number,
): void {
    for (const row of imageRows) {
        const time = Number(row.time || 0)
        if (!Number.isFinite(time) || time <= 0) continue
        const epochDay = computeCalendarEpochDay(time, tzOffsetMinutes)
        const day = dayMap.get(epochDay)
        if (!day || day.previewImageUrl) continue
        const picked = pickCalendarPreviewImage(row.files, row.file)
        if (!picked) continue
        day.previewImageUrl = picked.url
        const messageId = row._id === undefined || row._id === null ? '' : String(row._id)
        if (messageId) day.previewMessageId = messageId
        if (picked.fid) day.previewFileId = picked.fid
    }
}

export function sortCalendarDaysAscending(dayMap: Map<number, MessageCalendarDay>): MessageCalendarDay[] {
    return Array.from(dayMap.values()).sort((a, b) => a.epochDay - b.epochDay)
}
