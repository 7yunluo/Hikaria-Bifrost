import type Message from '@icalingua/types/Message'
import type Room from '@icalingua/types/Room'
import type StorageProvider from '@icalingua/types/StorageProvider'
import { executeMultiKeywordSearch, type MultiKeywordSearchCluster } from './multiKeywordSearch'
import type { SyncedAiModelConfig } from './aiConfigManager'
import { streamAgentTurn, type LlmImageAttachment } from './aiLlmClient'
import type { SyncedAiJumpRef } from './aiAssistantSyncManager'

export type SummaryRangeWire = 'FROM_UNREAD' | 'TODAY' | 'LAST_24_HOURS' | 'THIS_WEEK' | 'CUSTOM_TIME'
export type SummaryDetailWire = 'concise' | 'detailed'

export type SummaryMessageRef = {
    index: number
    messageId: string
    senderName: string
    timeText: string
    snippet: string
    timeMs: number
}

export type SummaryImageCandidate = {
    refIndex: number
    roomId: number
    messageId: string
    senderName: string
    timeText: string
    url: string
    mimeType: string
}

export type SummaryChunk = {
    chunkIndex: number
    totalChunks: number
    transcript: string
    messageCount: number
    timeSpanLabel: string
    imageCandidates: SummaryImageCandidate[]
}

export type PreparedSummaryTranscript = {
    roomName: string
    isGroup: boolean
    refs: SummaryMessageRef[]
    refByIndex: Map<number, SummaryMessageRef>
    chunks: SummaryChunk[]
    transcript: string
    timeSpanLabel: string
    imageCandidates: SummaryImageCandidate[]
}

export type FuzzySearchMatch = {
    roomId: number
    roomName: string
    isGroup: boolean
    messageId: string
    senderName: string
    timeMs: number
    timeText: string
    snippet: string
    reason: string
    relevance: number
    contextPreview: string
}

export type FuzzySearchResult = {
    summary: string
    intent: string
    keywords: string[]
    candidateClusterCount: number
    totalHitCount: number
    searchSourceLabel: string
    matches: FuzzySearchMatch[]
}

const JUMP_LINK_SCHEME = 'hikaria://jump/'
const MAX_CHUNK_CHARS = 12_000
const MAX_IMAGES_SINGLE_PASS = 8
const MAX_IMAGES_PER_CHUNK = 4
const MAX_IMAGE_BYTES = 2 * 1024 * 1024

export const toEpochMs = (raw: unknown): number => {
    const n = Number(raw || 0)
    if (!Number.isFinite(n) || n <= 0) return 0
    return n < 10_000_000_000 ? Math.round(n * 1000) : Math.round(n)
}

export const estimateTextTokens = (text: string): number => {
    if (!text) return 0
    let cjk = 0
    let other = 0
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) >= 0x2e80) cjk++
        else other++
    }
    return Math.max(1, Math.ceil(cjk * 1.1 + other * 0.3))
}

export const buildJumpUrl = (roomId: number, messageId: string): string =>
    `${JUMP_LINK_SCHEME}${roomId}/${encodeURIComponent(messageId.trim())}`

export const formatShortTime = (epochMs: number): string => {
    const d = new Date(epochMs)
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    const hh = String(d.getHours()).padStart(2, '0')
    const mi = String(d.getMinutes()).padStart(2, '0')
    return `${mm}-${dd} ${hh}:${mi}`
}

export const formatLocalNow = (nowMs: number = Date.now()): string => {
    const d = new Date(nowMs)
    const yyyy = d.getFullYear()
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    const hh = String(d.getHours()).padStart(2, '0')
    const mi = String(d.getMinutes()).padStart(2, '0')
    const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
    return `${yyyy}-${mm}-${dd} ${hh}:${mi} (${days[d.getDay()]})`
}

export const computeRangeStartMs = (range: SummaryRangeWire, nowMs: number = Date.now()): number => {
    const d = new Date(nowMs)
    if (range === 'TODAY') {
        d.setHours(0, 0, 0, 0)
        return d.getTime()
    }
    if (range === 'THIS_WEEK') {
        const day = d.getDay() // 0=Sun..6=Sat
        const diffToMon = day === 0 ? 6 : day - 1
        d.setDate(d.getDate() - diffToMon)
        d.setHours(0, 0, 0, 0)
        return d.getTime()
    }
    return nowMs - 24 * 3600 * 1000
}

export const formatMessageSnippet = (msg: Message): string => {
    const parts: string[] = []
    if (msg.replyMessage) {
        const replySender = (msg.replyMessage.username || '').trim()
        const replyText = (msg.replyMessage.content || '').trim().replace(/\s+/g, ' ').slice(0, 60)
        if (replyText) {
            parts.push(`[回复 ${replySender ? `${replySender}: ` : ''}${replyText}]`)
        }
    }
    const content = (msg.content || '').trim().replace(/\s+/g, ' ')
    if (content) parts.push(content)
    const files = Array.isArray(msg.files) ? msg.files : msg.file ? [msg.file] : []
    if (files.length > 0 && !content) {
        const labels = files.slice(0, 3).map((f) => {
            const t = (f.type || '').toLowerCase()
            if (t.startsWith('image')) return f.isFace ? '[表情]' : '[图片]'
            if (t.startsWith('video')) return '[视频]'
            if (t.startsWith('audio')) return '[语音]'
            return `[文件${f.name ? `: ${f.name}` : ''}]`
        })
        parts.push(labels.join(' '))
    } else if (files.some((f) => (f.type || '').toLowerCase().startsWith('image') && !f.isFace)) {
        parts.push('[附图片]')
    }
    return parts.join(' ').trim()
}

export const loadMessagesInTimeWindow = async (
    storage: StorageProvider,
    roomId: number,
    startMs?: number,
    endMs?: number,
    maxMessages = 20_000,
    onProgress?: (count: number) => void,
): Promise<Message[]> => {
    const collected = new Map<string, Message>()
    let cursor: { time: number; id: string | number } | undefined = undefined
    const pageSize = 120
    const maxPages = Math.max(5, Math.ceil(maxMessages / pageSize) + 5)

    for (let page = 0; page < maxPages; page++) {
        const rows = (await storage.fetchMessages(roomId, cursor ? { before: cursor } : {}, pageSize)) || []
        if (rows.length === 0) break

        let oldestInPage: Message | null = null
        let oldestTime = Number.POSITIVE_INFINITY
        let oldestId = ''
        for (const msg of rows) {
            if (!msg) continue
            const id = String(msg._id ?? '').trim()
            if (!id) continue
            const t = toEpochMs(msg.time)
            if (t > 0 && (t < oldestTime || (t === oldestTime && (!oldestId || id < oldestId)))) {
                oldestTime = t
                oldestId = id
                oldestInPage = msg
            }
            if (msg.deleted || msg.system) continue
            if (endMs && t > endMs) continue
            if (startMs && t > 0 && t < startMs) continue
            if (!collected.has(id)) {
                collected.set(id, msg)
            }
        }
        onProgress?.(collected.size)

        if (collected.size >= maxMessages) break
        if (startMs && oldestTime < startMs) break
        if (rows.length < pageSize || !oldestInPage) break
        cursor = { time: Number(oldestInPage.time || 0), id: oldestInPage._id }
    }

    return Array.from(collected.values()).sort((a, b) => {
        const ta = toEpochMs(a.time)
        const tb = toEpochMs(b.time)
        if (ta !== tb) return ta - tb
        return String(a._id ?? '').localeCompare(String(b._id ?? ''))
    })
}

export const loadMessagesForSummaryRange = async (params: {
    storage: StorageProvider
    room: Room
    range: SummaryRangeWire
    customStartMs?: number
    customEndMs?: number
    unreadCount?: number
    unreadAnchorMessageId?: string
    nowMs?: number
    onCollectedCount?: (count: number) => void
}): Promise<{ messages: Message[]; startMs: number; endMs: number }> => {
    const { storage, room, range } = params
    const nowMs = params.nowMs ?? Date.now()
    if (range === 'CUSTOM_TIME' && params.customStartMs && params.customEndMs) {
        const messages = await loadMessagesInTimeWindow(
            storage,
            room.roomId,
            params.customStartMs,
            params.customEndMs,
            20_000,
            params.onCollectedCount,
        )
        return { messages, startMs: params.customStartMs, endMs: params.customEndMs }
    }
    if (range === 'FROM_UNREAD') {
        const explicitUnread = Math.max(0, Math.trunc(Number(params.unreadCount || 0)))
        const liveUnread = Math.max(0, Math.trunc(Number(room.unreadCount || 0)))
        const unreadCount = explicitUnread > 0 ? explicitUnread : liveUnread
        const explicitAnchorId =
            typeof params.unreadAnchorMessageId === 'string' ? params.unreadAnchorMessageId.trim() : ''
        if (unreadCount <= 0 && !explicitAnchorId) {
            return { messages: [], startMs: nowMs, endMs: nowMs }
        }

        let anchorId: string | null = explicitAnchorId || null
        if (!anchorId && unreadCount > 0) {
            anchorId = await storage.resolveUnreadTargetMessageId(room.roomId, unreadCount).catch(() => null)
        }

        let anchorTimeMs = 0
        if (anchorId) {
            const anchorMsg = await storage.getMessage(room.roomId, anchorId).catch(() => null)
            anchorTimeMs = toEpochMs(anchorMsg?.time)
        }

        if (anchorTimeMs > 0) {
            const queryStartMs = Math.max(0, anchorTimeMs - 2_000)
            const messages = await loadMessagesInTimeWindow(
                storage,
                room.roomId,
                queryStartMs,
                undefined,
                Math.max(unreadCount + 200, 20_000),
                params.onCollectedCount,
            )
            let trimmed: Message[]
            if (anchorId) {
                const idx = messages.findIndex((m) => String(m._id) === String(anchorId))
                if (idx >= 0) {
                    trimmed = messages.slice(idx)
                } else {
                    const byTime = messages.filter((m) => toEpochMs(m.time) >= anchorTimeMs)
                    trimmed = byTime.length > 0 ? byTime : unreadCount > 0 ? messages.slice(-unreadCount) : messages
                }
            } else {
                trimmed = unreadCount > 0 ? messages.slice(-unreadCount) : messages
            }
            return { messages: trimmed, startMs: anchorTimeMs, endMs: nowMs }
        }

        if (unreadCount <= 0) {
            return { messages: [], startMs: nowMs, endMs: nowMs }
        }

        const messages = await loadMessagesInTimeWindow(
            storage,
            room.roomId,
            undefined,
            undefined,
            Math.max(unreadCount + 50, 200),
            params.onCollectedCount,
        )
        const trimmed = messages.slice(-unreadCount)
        const actualStartMs = trimmed.length > 0 ? toEpochMs(trimmed[0].time) || nowMs : nowMs
        return { messages: trimmed, startMs: actualStartMs, endMs: nowMs }
    }

    const startMs = computeRangeStartMs(range, nowMs)
    const messages = await loadMessagesInTimeWindow(
        storage,
        room.roomId,
        startMs,
        undefined,
        20_000,
        params.onCollectedCount,
    )
    return { messages, startMs, endMs: nowMs }
}

export const prepareSummaryTranscript = (
    room: Room,
    messages: Message[],
    rangeLabel?: string,
): PreparedSummaryTranscript => {
    const refs: SummaryMessageRef[] = []
    const refByIndex = new Map<number, SummaryMessageRef>()
    const imageCandidates: SummaryImageCandidate[] = []
    const lines: Array<{ refIndex: number; text: string; timeMs: number; images: SummaryImageCandidate[] }> = []

    let idx = 1
    for (const msg of messages) {
        if (!msg || msg.deleted || msg.system) continue
        const messageId = String(msg._id ?? '').trim()
        if (!messageId) continue
        const snippet = formatMessageSnippet(msg)
        if (!snippet) continue
        const timeMs = toEpochMs(msg.time)
        const timeText = timeMs > 0 ? formatShortTime(timeMs) : msg.timestamp || ''
        const senderName = (msg.username || String(msg.senderId || '未知成员')).trim() || '未知成员'
        const ref: SummaryMessageRef = {
            index: idx,
            messageId,
            senderName,
            timeText,
            snippet: snippet.slice(0, 320),
            timeMs,
        }
        refs.push(ref)
        refByIndex.set(idx, ref)

        const msgImages: SummaryImageCandidate[] = []
        const files = Array.isArray(msg.files) ? msg.files : msg.file ? [msg.file] : []
        for (const f of files) {
            const type = (f.type || '').toLowerCase()
            const url = (f.url || '').trim()
            if (type.startsWith('image') && !f.isFace && /^https?:\/\//i.test(url)) {
                const cand: SummaryImageCandidate = {
                    refIndex: idx,
                    roomId: room.roomId,
                    messageId,
                    senderName,
                    timeText,
                    url,
                    mimeType: type.includes('png') ? 'image/png' : type.includes('webp') ? 'image/webp' : 'image/jpeg',
                }
                msgImages.push(cand)
                imageCandidates.push(cand)
            }
        }
        lines.push({
            refIndex: idx,
            text: `[#${idx}] ${timeText ? `${timeText} ` : ''}${senderName}：${ref.snippet}`,
            timeMs,
            images: msgImages,
        })
        idx++
    }

    const firstTime = refs.find((r) => r.timeMs > 0)?.timeMs || 0
    const lastTime = [...refs].reverse().find((r) => r.timeMs > 0)?.timeMs || 0
    const timeSpanLabel =
        firstTime > 0 && lastTime > 0
            ? `${formatShortTime(firstTime)} ~ ${formatShortTime(lastTime)}`
            : rangeLabel || ''

    const chunks: SummaryChunk[] = []
    let curLines: string[] = []
    let curImages: SummaryImageCandidate[] = []
    let curChars = 0
    let curStartMs = 0
    let curEndMs = 0

    const flushChunk = () => {
        if (curLines.length === 0) return
        chunks.push({
            chunkIndex: chunks.length + 1,
            totalChunks: 0,
            transcript: curLines.join('\n'),
            messageCount: curLines.length,
            timeSpanLabel:
                curStartMs > 0 && curEndMs > 0 ? `${formatShortTime(curStartMs)} ~ ${formatShortTime(curEndMs)}` : '',
            imageCandidates: curImages,
        })
        curLines = []
        curImages = []
        curChars = 0
        curStartMs = 0
        curEndMs = 0
    }

    for (const line of lines) {
        if (curChars > 0 && curChars + line.text.length + 1 > MAX_CHUNK_CHARS) {
            flushChunk()
        }
        curLines.push(line.text)
        curImages.push(...line.images)
        curChars += line.text.length + 1
        if (line.timeMs > 0) {
            if (!curStartMs) curStartMs = line.timeMs
            curEndMs = line.timeMs
        }
    }
    flushChunk()
    for (const c of chunks) c.totalChunks = chunks.length

    return {
        roomName: room.roomName || String(room.roomId),
        isGroup: room.roomId < 0,
        refs,
        refByIndex,
        chunks,
        transcript: lines.map((l) => l.text).join('\n'),
        timeSpanLabel,
        imageCandidates,
    }
}

const fetchImageCandidatesAsBase64 = async (
    candidates: SummaryImageCandidate[],
    maxCount: number,
    signal?: AbortSignal,
): Promise<LlmImageAttachment[]> => {
    if (candidates.length === 0 || maxCount <= 0) return []
    const step = candidates.length > maxCount ? candidates.length / maxCount : 1
    const picked: SummaryImageCandidate[] = []
    for (let i = 0; i < Math.min(maxCount, candidates.length); i++) {
        picked.push(candidates[Math.min(candidates.length - 1, Math.floor(i * step))])
    }
    const out: LlmImageAttachment[] = []
    for (const cand of picked) {
        if (signal?.aborted) break
        try {
            const ctrl = new AbortController()
            const timer = setTimeout(() => ctrl.abort(), 10_000)
            const onOuterAbort = () => ctrl.abort()
            signal?.addEventListener('abort', onOuterAbort, { once: true })
            try {
                const res = await fetch(cand.url, { signal: ctrl.signal })
                if (!res.ok) continue
                const buf = Buffer.from(await res.arrayBuffer())
                if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) continue
                const ct = (res.headers.get('content-type') || cand.mimeType || 'image/jpeg').split(';')[0].trim()
                if (!ct.startsWith('image/')) continue
                out.push({
                    label: `[图片 · 来自 #${cand.refIndex} ${cand.senderName} ${cand.timeText}]`,
                    mimeType: ct,
                    base64Data: buf.toString('base64'),
                })
            } finally {
                clearTimeout(timer)
                signal?.removeEventListener('abort', onOuterAbort)
            }
        } catch {
            // 忽略单张图片拉取失败
        }
    }
    return out
}

export const buildSummarySystemPrompt = (detailLevel: SummaryDetailWire): string => {
    const densityRule =
        detailLevel === 'detailed'
            ? '详细模式：充分展开各话题讨论脉络、不同成员观点、资源链接与最终结论，跳过纯刷屏水群。'
            : '精简模式：高度凝练，每个话题用 1~2 句直击核心结论，过滤无意义寒暄。'
    return [
        '你是 Hikaria 的聊天记录总结助手，请将给定聊天记录整理为清晰易读的中文 Markdown 总结。',
        `1. ${densityRule}`,
        '2. 推荐结构：`## 总体概览`、`## 主要话题`（按主题分点）、如有明确事项补充 `## 待办与链接`。',
        '3. 关键节点引用规范：在**核心结论或关键发言**后使用 `[#编号]` 标注来源（整篇保留 3~10 个最有代表性的关键节点即可，切勿每句话都加编号）。',
        '4. 严禁编造输入中未出现的事实或编号。',
    ].join('\n')
}

export const runServerRoomSummary = async (params: {
    modelConfig: SyncedAiModelConfig
    room: Room
    prepared: PreparedSummaryTranscript
    detailLevel: SummaryDetailWire
    includeImages: boolean
    focusHint: string
    signal?: AbortSignal
    onStatus?: (statusDetail: string, attachedImages?: number) => void
    onDelta?: (fullMarkdown: string) => void
}): Promise<{ markdown: string; attachedImageCount: number; jumpRefs: SyncedAiJumpRef[] }> => {
    const { modelConfig, room, prepared, detailLevel, includeImages, focusHint, signal } = params
    let totalImages = 0
    let singlePassImages: LlmImageAttachment[] = []
    let finalUserPrompt = ''

    if (prepared.chunks.length <= 1) {
        if (includeImages && prepared.imageCandidates.length > 0) {
            params.onStatus?.('正在 Bifröst 服务端拉取聊天图片…')
            singlePassImages = await fetchImageCandidatesAsBase64(
                prepared.imageCandidates,
                MAX_IMAGES_SINGLE_PASS,
                signal,
            )
            totalImages = singlePassImages.length
            params.onStatus?.(
                `已收集 ${prepared.refs.length} 条消息${totalImages > 0 ? `与 ${totalImages} 张图片` : ''}，正在生成总结…`,
                totalImages,
            )
        }
        finalUserPrompt = [
            `会话：${prepared.roomName}（${prepared.isGroup ? '群聊' : '私聊'}）`,
            prepared.timeSpanLabel ? `时间范围：${prepared.timeSpanLabel}` : '',
            `共 ${prepared.refs.length} 条消息${totalImages > 0 ? `，附带 ${totalImages} 张聊天图片` : ''}`,
            focusHint.trim() ? `特别关注点：${focusHint.trim()}` : '',
            '',
            prepared.transcript,
        ]
            .filter(Boolean)
            .join('\n')
    } else {
        const mapSys =
            '你是聊天记录分段提炼助手。请提炼本段聊天中的核心话题、结论、链接资源和待办，并在关键事实后保留原始 `[#编号]` 引用。'
        const partials: string[] = []
        for (const chunk of prepared.chunks) {
            if (signal?.aborted) throw new Error('已取消总结')
            let chunkImages: LlmImageAttachment[] = []
            if (includeImages && chunk.imageCandidates.length > 0) {
                chunkImages = await fetchImageCandidatesAsBase64(chunk.imageCandidates, MAX_IMAGES_PER_CHUNK, signal)
                totalImages += chunkImages.length
            }
            params.onStatus?.(
                `分段整理中（第 ${chunk.chunkIndex}/${chunk.totalChunks} 段 · 共 ${prepared.refs.length} 条）…`,
                totalImages,
            )
            const chunkPrompt = [
                `会话：${prepared.roomName}（第 ${chunk.chunkIndex}/${chunk.totalChunks} 段，${chunk.timeSpanLabel}）`,
                focusHint.trim() ? `关注点：${focusHint.trim()}` : '',
                '',
                chunk.transcript,
            ]
                .filter(Boolean)
                .join('\n')
            const res = await streamAgentTurn({
                config: modelConfig,
                systemPrompt: mapSys,
                turns: [{ role: 'user', text: chunkPrompt, images: chunkImages }],
                temperature: 0.25,
                signal,
                onRetry: (info) => {
                    params.onStatus?.(
                        `第 ${chunk.chunkIndex}/${chunk.totalChunks} 段${info.reason}，正在自动重试（第 ${info.attempt}/${info.maxAttempts} 次）…`,
                        totalImages,
                    )
                },
            })
            partials.push(`### 第 ${chunk.chunkIndex}/${chunk.totalChunks} 段（${chunk.timeSpanLabel}）\n${res.text}`)
        }
        params.onStatus?.(`正在汇总 ${prepared.chunks.length} 段要点（共 ${prepared.refs.length} 条）…`, totalImages)
        finalUserPrompt = [
            `会话：${prepared.roomName}（${prepared.isGroup ? '群聊' : '私聊'}，${prepared.timeSpanLabel}，共 ${prepared.refs.length} 条消息）`,
            focusHint.trim() ? `用户特别关注点：${focusHint.trim()}` : '',
            '以下是各分段的提炼结果，请合并整理为一份完整连贯的最终中文 Markdown 总结，并保留最关键的 `[#编号]` 引用：',
            '',
            partials.join('\n\n'),
        ]
            .filter(Boolean)
            .join('\n')
    }

    let streamed = ''
    let lastEmit = 0
    const finalRes = await streamAgentTurn({
        config: modelConfig,
        systemPrompt: buildSummarySystemPrompt(detailLevel),
        turns: [{ role: 'user', text: finalUserPrompt, images: singlePassImages }],
        temperature: 0.3,
        signal,
        onRetry: (info) => {
            streamed = ''
            lastEmit = 0
            params.onDelta?.('')
            params.onStatus?.(`${info.reason}，正在自动重试（第 ${info.attempt}/${info.maxAttempts} 次）…`, totalImages)
        },
        onDelta: (delta) => {
            streamed += delta
            const now = Date.now()
            if (now - lastEmit >= 75) {
                lastEmit = now
                params.onDelta?.(streamed)
            }
        },
    })

    const rawMd = finalRes.text
    const jumpRefs: SyncedAiJumpRef[] = []
    const seenIds = new Set<string>()
    const tagRegex = /\[#(\d+)]/g
    let m: RegExpExecArray | null
    while ((m = tagRegex.exec(rawMd)) !== null) {
        const ref = prepared.refByIndex.get(Number(m[1]))
        if (!ref || seenIds.has(ref.messageId)) continue
        seenIds.add(ref.messageId)
        jumpRefs.push({
            roomId: room.roomId,
            roomName: prepared.roomName,
            messageId: ref.messageId,
            label: `${prepared.roomName} · ${ref.senderName}`,
            preview: ref.snippet.slice(0, 80),
        })
    }

    return {
        markdown: rawMd,
        attachedImageCount: totalImages,
        jumpRefs,
    }
}

const extractJsonObjectFromText = (raw: string): Record<string, unknown> | null => {
    const trimmed = raw.trim()
    try {
        const direct = JSON.parse(trimmed)
        if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct as Record<string, unknown>
    } catch {
        // try fenced or substring
    }
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fenced) {
        try {
            const obj = JSON.parse(fenced[1].trim())
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj as Record<string, unknown>
        } catch {
            // ignore
        }
    }
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
        try {
            const obj = JSON.parse(trimmed.slice(start, end + 1))
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj as Record<string, unknown>
        } catch {
            // ignore
        }
    }
    return null
}

const extractFallbackKeywords = (query: string): string[] => {
    const clean = query.replace(/[，。！？、,.!?()（）\[\]【】"“”'‘’：:；;]/g, ' ').trim()
    const tokens = clean.split(/\s+/).filter((t) => t.length >= 2)
    if (tokens.length > 0) return Array.from(new Set(tokens)).slice(0, 8)
    return clean ? [clean.slice(0, 16)] : []
}

export const runServerFuzzySearch = async (params: {
    storage: StorageProvider
    modelConfig: SyncedAiModelConfig
    query: string
    targetRoomIds?: number[]
    excludedRoomIds?: Set<number>
    signal?: AbortSignal
    onStage?: (
        phase: 'PLANNING' | 'RECALLING' | 'RERANKING',
        detail: string,
        extra?: Partial<FuzzySearchResult>,
    ) => void
}): Promise<FuzzySearchResult> => {
    const { storage, modelConfig, query, signal } = params
    const excluded = params.excludedRoomIds || new Set<number>()
    const allRooms = ((await storage.getAllRooms()) || []).filter((r) => !excluded.has(r.roomId))
    const roomLookup = new Map<number, Room>(allRooms.map((r) => [r.roomId, r]))
    const pinnedRooms = (params.targetRoomIds || []).filter((id) => id !== 0 && !excluded.has(id)).slice(0, 6)

    params.onStage?.('PLANNING', '正在理解描述并拆解搜索线索…')

    const roomListHint = allRooms
        .sort((a, b) => Number(b.utime || 0) - Number(a.utime || 0))
        .slice(0, 40)
        .map((r) => `${r.roomId}:${r.roomName}`)
        .join(' | ')

    const planSys = [
        '你是聊天记录语义检索规划器。将用户的模糊描述拆解为高召回关键词与可选过滤条件，仅输出严格 JSON：',
        '{"intent":"一句话意图","keywords":["精确关键词1","同义词/口语表达2"],"broadKeywords":["更宽泛词"],"roomIds":[]}',
        'keywords 最多 10 个，尽量覆盖聊天里真实会出现的短词、黑话、缩写或对象名。',
    ].join('\n')
    const planUser = [
        `用户搜索描述：${query}`,
        pinnedRooms.length > 0 ? `用户已限定会话 ID：${pinnedRooms.join(', ')}` : `常见会话参考：${roomListHint}`,
    ].join('\n')

    let intent = query
    let keywords: string[] = extractFallbackKeywords(query)
    let broadKeywords: string[] = []
    let planRoomIds: number[] = []

    try {
        const planRes = await streamAgentTurn({
            config: modelConfig,
            systemPrompt: planSys,
            turns: [{ role: 'user', text: planUser }],
            temperature: 0.15,
            signal,
            onRetry: (info) => {
                params.onStage?.(
                    'PLANNING',
                    `${info.reason}，正在自动重试（第 ${info.attempt}/${info.maxAttempts} 次）…`,
                )
            },
        })
        const obj = extractJsonObjectFromText(planRes.text)
        if (obj) {
            if (typeof obj.intent === 'string' && obj.intent.trim()) intent = obj.intent.trim()
            if (Array.isArray(obj.keywords)) {
                const parsed = obj.keywords.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
                if (parsed.length > 0) keywords = Array.from(new Set(parsed.map((k) => k.trim()))).slice(0, 12)
            }
            if (Array.isArray(obj.broadKeywords)) {
                broadKeywords = obj.broadKeywords
                    .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
                    .map((k) => k.trim())
                    .slice(0, 10)
            }
            if (Array.isArray(obj.roomIds)) {
                planRoomIds = obj.roomIds
                    .map((id) => Number(id))
                    .filter((id) => Number.isSafeInteger(id) && roomLookup.has(id))
                    .slice(0, 6)
            }
        }
    } catch (e) {
        if (signal?.aborted) throw e
    }

    const effectiveRoomIds = pinnedRooms.length > 0 ? pinnedRooms : planRoomIds
    params.onStage?.('RECALLING', `正在 Bifröst 检索「${keywords.slice(0, 4).join(' / ')}」…`, {
        intent,
        keywords,
    })

    let searchRes = await executeMultiKeywordSearch(storage, {
        keywords,
        roomIds: effectiveRoomIds,
        perKeywordLimit: 40,
        maxClusters: 16,
        contextBefore: 3,
        contextAfter: 3,
    })

    let clusters = searchRes.clusters.filter((c) => !excluded.has(c.roomId))
    if (clusters.length === 0) {
        const retryKws = Array.from(new Set([...broadKeywords, ...extractFallbackKeywords(query), ...keywords])).slice(
            0,
            12,
        )
        if (retryKws.length > 0) {
            params.onStage?.('RECALLING', '首轮未命中，正在放宽线索二次检索…', { keywords: retryKws })
            searchRes = await executeMultiKeywordSearch(storage, {
                keywords: retryKws,
                roomIds: pinnedRooms,
                perKeywordLimit: 40,
                maxClusters: 16,
                contextBefore: 3,
                contextAfter: 3,
            })
            clusters = searchRes.clusters.filter((c) => !excluded.has(c.roomId))
        }
    }

    const sourceLabel = searchRes.indexReady ? 'Bifröst 全文索引' : 'Bifröst 数据库'
    if (clusters.length === 0) {
        return {
            summary: '未检索到相关聊天片段，可以换个更贴近当时聊法或补充具体对象的描述再试试。',
            intent,
            keywords,
            candidateClusterCount: 0,
            totalHitCount: 0,
            searchSourceLabel: sourceLabel,
            matches: [],
        }
    }

    params.onStage?.(
        'RERANKING',
        `已召回 ${clusters.length} 段候选对话（${searchRes.totalHits} 条命中），AI 正在语义精排…`,
        {
            candidateClusterCount: clusters.length,
            totalHitCount: searchRes.totalHits,
            searchSourceLabel: sourceLabel,
        },
    )

    const clusterByIdx = new Map<number, MultiKeywordSearchCluster>()
    const clusterBlocks = clusters.slice(0, 14).map((cluster, idx) => {
        const num = idx + 1
        clusterByIdx.set(num, cluster)
        const rName = cluster.roomName || roomLookup.get(cluster.roomId)?.roomName || String(cluster.roomId)
        const lines = cluster.messages
            .slice(0, 10)
            .map((m) => {
                const t = toEpochMs(m.time)
                return `  [${String(m._id)}] ${t ? formatShortTime(t) : ''} ${m.username || ''}: ${formatMessageSnippet(m).slice(0, 180)}`
            })
            .join('\n')
        return `### 片段 #${num} | 会话=${rName} (${cluster.roomId}) | 锚点=${cluster.anchorMessageId}\n${lines}`
    })

    const rerankSys = [
        '你是聊天记录语义精排器。根据用户搜索意图，从候选片段中筛选最相关的结果，仅输出严格 JSON：',
        '{"summary":"一句话总结找到的线索","matches":[{"clusterIndex":1,"messageId":"精确消息ID","reason":"为什么匹配(20字内)","relevance":95}]}',
        '只保留真正相关的片段，按相关度从高到低最多返回 8 条。',
    ].join('\n')
    const rerankUser = `用户搜索：${query}\n意图：${intent}\n\n候选片段：\n${clusterBlocks.join('\n\n')}`

    const rerankRes = await streamAgentTurn({
        config: modelConfig,
        systemPrompt: rerankSys,
        turns: [{ role: 'user', text: rerankUser }],
        temperature: 0.2,
        signal,
        onRetry: (info) => {
            params.onStage?.('RERANKING', `${info.reason}，正在自动重试（第 ${info.attempt}/${info.maxAttempts} 次）…`)
        },
    })

    const parsed = extractJsonObjectFromText(rerankRes.text)
    const matches: FuzzySearchMatch[] = []
    const rawMatches = Array.isArray(parsed?.matches) ? parsed!.matches : []

    for (const item of rawMatches as Array<Record<string, unknown>>) {
        const cIdx = Number(item?.clusterIndex || 0)
        const cluster = clusterByIdx.get(cIdx)
        if (!cluster) continue
        const wantedId = String(item?.messageId || '').trim()
        const msg =
            cluster.messages.find((m) => String(m._id) === wantedId) ||
            cluster.messages.find((m) => String(m._id) === cluster.anchorMessageId) ||
            cluster.messages[0]
        if (!msg) continue
        const rName = cluster.roomName || roomLookup.get(cluster.roomId)?.roomName || String(cluster.roomId)
        const t = toEpochMs(msg.time)
        const contextPreview = cluster.messages
            .slice(0, 4)
            .map((m) => `${m.username || ''}: ${formatMessageSnippet(m).slice(0, 70)}`)
            .join('\n')
        matches.push({
            roomId: cluster.roomId,
            roomName: rName,
            isGroup: cluster.roomId < 0,
            messageId: String(msg._id),
            senderName: msg.username || String(msg.senderId || ''),
            timeMs: t,
            timeText: t > 0 ? formatShortTime(t) : '',
            snippet: formatMessageSnippet(msg).slice(0, 220),
            reason: typeof item?.reason === 'string' ? item.reason.trim().slice(0, 120) : '',
            relevance: Math.min(100, Math.max(1, Math.round(Number(item?.relevance || 80)))),
            contextPreview,
        })
    }

    if (matches.length === 0) {
        for (const cluster of clusters.slice(0, 5)) {
            const msg = cluster.messages.find((m) => String(m._id) === cluster.anchorMessageId) || cluster.messages[0]
            if (!msg) continue
            const rName = cluster.roomName || roomLookup.get(cluster.roomId)?.roomName || String(cluster.roomId)
            const t = toEpochMs(msg.time)
            matches.push({
                roomId: cluster.roomId,
                roomName: rName,
                isGroup: cluster.roomId < 0,
                messageId: String(msg._id),
                senderName: msg.username || String(msg.senderId || ''),
                timeMs: t,
                timeText: t > 0 ? formatShortTime(t) : '',
                snippet: formatMessageSnippet(msg).slice(0, 220),
                reason: `命中关键词：${cluster.matchedKeywords.slice(0, 3).join('、')}`,
                relevance: 70,
                contextPreview: formatMessageSnippet(msg).slice(0, 160),
            })
        }
    }

    const summary =
        typeof parsed?.summary === 'string' && parsed.summary.trim()
            ? parsed.summary.trim()
            : `共找到 ${matches.length} 条相关聊天记录`

    return {
        summary,
        intent,
        keywords,
        candidateClusterCount: clusters.length,
        totalHitCount: searchRes.totalHits,
        searchSourceLabel: sourceLabel,
        matches,
    }
}

// =============================================================================
// 多级合并转发递归解析与 AI 总结
// =============================================================================

export type ForwardCardRef = {
    resId: string
    fileName?: string
    nestedFileName?: string
    fallbackResId?: string
    title?: string
}

export type LoadedForwardEntry =
    | {
          kind: 'section_start'
          depth: number
          title: string
          senderName: string
          timeMs: number
      }
    | {
          kind: 'section_end'
          depth: number
          title: string
      }
    | {
          kind: 'message'
          depth: number
          message: Message
      }
    | {
          kind: 'unexpanded_forward'
          depth: number
          title: string
          senderName: string
          timeMs: number
          reason: string
      }

export type LoadedForwardTree = {
    title: string
    entries: LoadedForwardEntry[]
    messageCount: number
    nestedForwardCount: number
    maxDepth: number
}

const FORWARD_MARKER_RE = /\[Forward:([^\]]+)]/
const NESTED_FORWARD_MARKER_RE = /\[NestedForward:([^\]]+)]/
const XML_RESID_RE = /\bresid\s*=\s*(["'])([^"']+)\1/i
const XML_FILENAME_RE = /\bm_fileName\s*=\s*(["'])([^"']+)\1/i
const XML_TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/gi
const MAX_FORWARD_RECURSION_DEPTH = 8
const MAX_FORWARD_NODE_FETCHES = 120
const MAX_FORWARD_TOTAL_MESSAGES = 20_000

const decodeSimpleXmlEntities = (raw: string): string =>
    raw
        .replace(/<!\[CDATA\[([\s\S]*?)]]>/g, '$1')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .trim()

export const isForwardErrorResult = (messages: Message[]): boolean =>
    messages.length === 1 &&
    Number(messages[0]?.senderId || 0) === 0 &&
    (String(messages[0]?._id ?? '') === '0' || String(messages[0]?.username || '') === '错误')

export const parseForwardCardFromMessage = (content: string, code?: string | null): ForwardCardRef | null => {
    const cleanContent = String(content || '')
    const cleanCode = String(code || '').trim()
    if (!cleanCode && !cleanContent.includes('[Forward:') && !cleanContent.includes('[NestedForward:')) {
        return null
    }
    const forwardMatch = cleanContent.includes('[Forward:') ? FORWARD_MARKER_RE.exec(cleanContent) : null
    const nestedMatch = cleanContent.includes('[NestedForward:') ? NESTED_FORWARD_MARKER_RE.exec(cleanContent) : null
    const markerResId = (forwardMatch?.[1] || '').trim()
    const markerNested = (nestedMatch?.[1] || '').trim()

    let codeResId = ''
    let codeFileName = ''
    let title = ''

    if (cleanCode.startsWith('{')) {
        try {
            const root = JSON.parse(cleanCode) as Record<string, unknown>
            const meta = root?.meta as Record<string, unknown> | undefined
            const detail = meta?.detail as Record<string, unknown> | undefined
            if (detail && typeof detail === 'object') {
                codeResId = typeof detail.resid === 'string' ? detail.resid.trim() : ''
                codeFileName = typeof detail.uniseq === 'string' ? detail.uniseq.trim() : ''
                title =
                    (typeof detail.source === 'string' && detail.source.trim()) ||
                    (typeof detail.title === 'string' && detail.title.trim()) ||
                    ''
            }
        } catch {
            // ignore non-JSON
        }
    } else if (cleanCode.includes('<')) {
        codeResId = (XML_RESID_RE.exec(cleanCode)?.[2] || '').trim()
        codeFileName = (XML_FILENAME_RE.exec(cleanCode)?.[2] || '').trim()
        XML_TITLE_RE.lastIndex = 0
        const firstTitle = XML_TITLE_RE.exec(cleanCode)
        if (firstTitle?.[1]) {
            title = decodeSimpleXmlEntities(firstTitle[1])
        }
    }

    const ownResId = markerResId || codeResId
    const nestedFileName = codeFileName || markerNested
    const effectiveResId = ownResId || markerNested
    if (!effectiveResId && !forwardMatch && !nestedMatch) {
        return null
    }
    return {
        resId: effectiveResId,
        fileName: 'MultiMsg',
        nestedFileName,
        fallbackResId: ownResId,
        title: title || '聊天记录',
    }
}

export const resolveNestedForwardCardRef = (parent: ForwardCardRef, nested: ForwardCardRef): ForwardCardRef => {
    const parentResId = (parent.resId || '').trim()
    const nestedFileName = (nested.nestedFileName || '').trim()
    if (parentResId && nestedFileName) {
        const fallback =
            (nested.fallbackResId || '').trim() ||
            (nested.resId && nested.resId.trim() !== nestedFileName ? nested.resId.trim() : '')
        return {
            resId: parentResId,
            fileName: nestedFileName,
            nestedFileName,
            fallbackResId: fallback,
            title: nested.title || '嵌套转发',
        }
    }
    return {
        resId: (nested.resId || '').trim() || parentResId,
        fileName: 'MultiMsg',
        nestedFileName,
        fallbackResId: '',
        title: nested.title || '嵌套转发',
    }
}

const fetchForwardNodeWithFallbacks = async (
    card: ForwardCardRef,
    fetchForwardMsg: (resId: string, fileName?: string) => Promise<Message[]>,
): Promise<{ messages: Message[]; resolvedResId: string }> => {
    const primaryResId = (card.resId || '').trim()
    const primaryFileName = (card.fileName || '').trim() || 'MultiMsg'
    if (!primaryResId) return { messages: [], resolvedResId: '' }

    const primary = (await fetchForwardMsg(primaryResId, primaryFileName).catch(() => [])) || []
    if (primary.length > 0 && !isForwardErrorResult(primary)) {
        return { messages: primary, resolvedResId: primaryResId }
    }

    const fallbackResId = (card.fallbackResId || '').trim()
    const nestedFileName = (card.nestedFileName || '').trim()
    const hasNestedFallback =
        Boolean(fallbackResId) && (fallbackResId !== primaryResId || primaryFileName !== 'MultiMsg')
    if (hasNestedFallback) {
        const fb = (await fetchForwardMsg(fallbackResId, 'MultiMsg').catch(() => [])) || []
        if (fb.length > 0 && !isForwardErrorResult(fb)) {
            return { messages: fb, resolvedResId: fallbackResId }
        }
    } else if (primaryFileName === 'MultiMsg' && nestedFileName && nestedFileName !== 'MultiMsg') {
        const fb = (await fetchForwardMsg(primaryResId, nestedFileName).catch(() => [])) || []
        if (fb.length > 0 && !isForwardErrorResult(fb)) {
            return { messages: fb, resolvedResId: primaryResId }
        }
    }

    return { messages: [], resolvedResId: primaryResId }
}

export const loadForwardMessagesRecursive = async (params: {
    card: ForwardCardRef
    fetchForwardMsg: (resId: string, fileName?: string) => Promise<Message[]>
    signal?: AbortSignal
    maxDepth?: number
    maxNodes?: number
    maxMessages?: number
    onProgress?: (stats: { messageCount: number; nestedForwardCount: number; maxDepth: number }) => void
}): Promise<LoadedForwardTree> => {
    const maxDepth = Math.max(0, Math.min(12, params.maxDepth ?? MAX_FORWARD_RECURSION_DEPTH))
    const maxNodes = Math.max(1, Math.min(300, params.maxNodes ?? MAX_FORWARD_NODE_FETCHES))
    const maxMessages = Math.max(10, Math.min(30_000, params.maxMessages ?? MAX_FORWARD_TOTAL_MESSAGES))

    const visited = new Set<string>()
    const entries: LoadedForwardEntry[] = []
    let nodeFetches = 0
    let messageCount = 0
    let nestedForwardCount = 0
    let maxDepthReached = 0

    const walk = async (card: ForwardCardRef, depth: number): Promise<boolean> => {
        if (params.signal?.aborted) throw new Error('已取消总结')
        if (messageCount >= maxMessages) return false
        const key = `${(card.resId || '').trim()}|${(card.fileName || '').trim() || 'MultiMsg'}|${(card.fallbackResId || '').trim()}`
        if (!card.resId?.trim() || visited.has(key)) return false
        if (nodeFetches >= maxNodes) return false

        visited.add(key)
        nodeFetches++

        const { messages, resolvedResId } = await fetchForwardNodeWithFallbacks(card, params.fetchForwardMsg)
        if (params.signal?.aborted) throw new Error('已取消总结')
        if (messages.length === 0) return false

        if (depth > maxDepthReached) maxDepthReached = depth
        const parentRef: ForwardCardRef = { ...card, resId: resolvedResId || card.resId }

        for (const msg of messages) {
            if (params.signal?.aborted) throw new Error('已取消总结')
            if (!msg || msg.deleted || msg.system) continue
            if (messageCount >= maxMessages) break

            const nestedCard = parseForwardCardFromMessage(msg.content || '', (msg as { code?: string }).code)
            if (nestedCard) {
                const childTitle = nestedCard.title || '嵌套转发'
                const senderName = (msg.username || String(msg.senderId || '未知成员')).trim() || '未知成员'
                const timeMs = toEpochMs(msg.time)
                if (depth >= maxDepth) {
                    entries.push({
                        kind: 'unexpanded_forward',
                        depth: depth + 1,
                        title: childTitle,
                        senderName,
                        timeMs,
                        reason: `已达最大嵌套深度（${maxDepth} 层）`,
                    })
                    continue
                }
                const resolvedChild = resolveNestedForwardCardRef(parentRef, nestedCard)
                const beforeCount = entries.length
                entries.push({
                    kind: 'section_start',
                    depth: depth + 1,
                    title: childTitle,
                    senderName,
                    timeMs,
                })
                const expanded = await walk(resolvedChild, depth + 1)
                if (expanded) {
                    nestedForwardCount++
                    entries.push({ kind: 'section_end', depth: depth + 1, title: childTitle })
                    params.onProgress?.({ messageCount, nestedForwardCount, maxDepth: maxDepthReached })
                } else {
                    entries.splice(beforeCount)
                    entries.push({
                        kind: 'unexpanded_forward',
                        depth: depth + 1,
                        title: childTitle,
                        senderName,
                        timeMs,
                        reason: '嵌套转发内容为空、已过期或存在循环引用',
                    })
                }
                continue
            }

            entries.push({ kind: 'message', depth, message: msg })
            messageCount++
            if (messageCount % 25 === 0) {
                params.onProgress?.({ messageCount, nestedForwardCount, maxDepth: maxDepthReached })
            }
        }
        params.onProgress?.({ messageCount, nestedForwardCount, maxDepth: maxDepthReached })
        return true
    }

    await walk(params.card, 0)

    return {
        title: (params.card.title || '').trim() || '聊天记录',
        entries,
        messageCount,
        nestedForwardCount,
        maxDepth: maxDepthReached,
    }
}

export const prepareForwardSummaryTranscript = (tree: LoadedForwardTree): PreparedSummaryTranscript => {
    const refs: SummaryMessageRef[] = []
    const refByIndex = new Map<number, SummaryMessageRef>()
    const imageCandidates: SummaryImageCandidate[] = []
    const lines: Array<{ refIndex: number; text: string; timeMs: number; images: SummaryImageCandidate[] }> = []

    let idx = 1
    for (const entry of tree.entries) {
        const indent = entry.depth > 0 ? '  '.repeat(Math.min(entry.depth, 6)) : ''
        if (entry.kind === 'section_start') {
            const tText = entry.timeMs > 0 ? ` ${formatShortTime(entry.timeMs)}` : ''
            lines.push({
                refIndex: 0,
                text: `${indent}━━ [嵌套转发 L${entry.depth}] 《${entry.title}》（由 ${entry.senderName}${tText} 转发）━━`,
                timeMs: entry.timeMs,
                images: [],
            })
            continue
        }
        if (entry.kind === 'section_end') {
            lines.push({
                refIndex: 0,
                text: `${indent}━━ [嵌套转发 L${entry.depth} 结束] ━━`,
                timeMs: 0,
                images: [],
            })
            continue
        }
        if (entry.kind === 'unexpanded_forward') {
            const tText = entry.timeMs > 0 ? `${formatShortTime(entry.timeMs)} ` : ''
            lines.push({
                refIndex: 0,
                text: `${indent}${tText}${entry.senderName}: [嵌套转发 《${entry.title}》 · ${entry.reason}]`,
                timeMs: entry.timeMs,
                images: [],
            })
            continue
        }

        const msg = entry.message
        const snippet = formatMessageSnippet(msg)
        if (!snippet) continue
        const messageId = String(msg._id ?? `fwd_${idx}`).trim() || `fwd_${idx}`
        const timeMs = toEpochMs(msg.time)
        const timeText = timeMs > 0 ? formatShortTime(timeMs) : msg.timestamp || ''
        const senderName = (msg.username || String(msg.senderId || '未知成员')).trim() || '未知成员'
        const ref: SummaryMessageRef = {
            index: idx,
            messageId,
            senderName,
            timeText,
            snippet: snippet.slice(0, 140),
            timeMs,
        }
        refs.push(ref)
        refByIndex.set(idx, ref)

        const msgImages: SummaryImageCandidate[] = []
        for (const f of msg.files || []) {
            if (!f || !f.url || f.isFace) continue
            const ft = (f.type || '').toLowerCase()
            if (!ft.startsWith('image')) continue
            const cand: SummaryImageCandidate = {
                refIndex: idx,
                roomId: Number(msg.roomId || 0),
                messageId,
                senderName,
                timeText,
                url: f.url,
                mimeType: ft || 'image/jpeg',
            }
            msgImages.push(cand)
            imageCandidates.push(cand)
        }

        lines.push({
            refIndex: idx,
            text: `${indent}[#${idx}] ${timeText ? `${timeText} ` : ''}${senderName}: ${snippet}`,
            timeMs,
            images: msgImages,
        })
        idx++
    }

    const validTimes = refs.map((r) => r.timeMs).filter((t) => t > 0)
    const timeSpanLabel =
        validTimes.length > 0
            ? `${formatShortTime(Math.min(...validTimes))} ~ ${formatShortTime(Math.max(...validTimes))}`
            : ''

    const rawChunks: Array<{ lines: typeof lines; chars: number }> = []
    let curLines: typeof lines = []
    let curChars = 0
    for (const line of lines) {
        const lineLen = line.text.length + 1
        if (curLines.length > 0 && curChars + lineLen > MAX_CHUNK_CHARS) {
            rawChunks.push({ lines: curLines, chars: curChars })
            curLines = []
            curChars = 0
        }
        curLines.push(line)
        curChars += lineLen
    }
    if (curLines.length > 0) {
        rawChunks.push({ lines: curLines, chars: curChars })
    }

    const totalChunks = rawChunks.length
    const chunks: SummaryChunk[] = rawChunks.map((rc, i) => {
        const ts = rc.lines.map((l) => l.timeMs).filter((t) => t > 0)
        const span = ts.length > 0 ? `${formatShortTime(Math.min(...ts))} ~ ${formatShortTime(Math.max(...ts))}` : ''
        const msgCnt = rc.lines.filter((l) => l.refIndex > 0).length
        return {
            chunkIndex: i + 1,
            totalChunks,
            transcript: rc.lines.map((l) => l.text).join('\n'),
            messageCount: msgCnt,
            timeSpanLabel: span,
            imageCandidates: rc.lines.flatMap((l) => l.images),
        }
    })

    return {
        roomName: tree.title,
        isGroup: true,
        refs,
        refByIndex,
        chunks,
        transcript: lines.map((l) => l.text).join('\n'),
        timeSpanLabel,
        imageCandidates,
    }
}

export const buildForwardSummarySystemPrompt = (
    detailLevel: SummaryDetailWire,
    nestedForwardCount: number,
    maxDepth: number,
): string => {
    const densityRule =
        detailLevel === 'detailed'
            ? '详细模式：充分梳理各方发言脉络、核心论据、嵌套转发中的关键上下文、资源链接与最终结论，跳过纯水群寒暄。'
            : '精简模式：高度凝练，每个要点用 1~2 句直击核心结论与关键信息，过滤无意义寒暄。'
    const hierarchyRule =
        nestedForwardCount > 0
            ? `输入包含 ${nestedForwardCount} 个多级嵌套合并转发（最深 ${maxDepth} 层，已用缩进和「━━ [嵌套转发 Lx] ━━」标明层级），请理清外层讨论与内层转发内容的因果/引用关系，不要混淆层级。`
            : '输入是一条合并转发的聊天记录，请客观准确地提炼讨论主线。'
    return [
        '你是 Hikaria 的合并转发记录总结助手，请将给定合并转发内容整理为清晰易读的中文 Markdown 总结。',
        `1. ${densityRule}`,
        `2. ${hierarchyRule}`,
        '3. 推荐结构：`## 总体概览`、`## 主要内容`（按话题或脉络分点）、如有明确结论/待办/资源补充 `## 结论与链接`。',
        '4. 正文中不要输出 `[#编号]` 样式的标签，也不要编造输入中未出现的事实。',
    ].join('\n')
}

export const runServerForwardSummary = async (params: {
    modelConfig: SyncedAiModelConfig
    tree: LoadedForwardTree
    prepared: PreparedSummaryTranscript
    detailLevel: SummaryDetailWire
    includeImages: boolean
    focusHint: string
    signal?: AbortSignal
    llmRunner?: typeof streamAgentTurn
    onStatus?: (statusDetail: string, attachedImages?: number) => void
    onDelta?: (fullMarkdown: string) => void
}): Promise<{ markdown: string; attachedImageCount: number }> => {
    const { modelConfig, tree, prepared, detailLevel, includeImages, focusHint, signal } = params
    const runLlm = params.llmRunner || streamAgentTurn
    let totalImages = 0
    let singlePassImages: LlmImageAttachment[] = []
    let finalUserPrompt = ''

    const nestedLabel =
        tree.nestedForwardCount > 0 ? `，包含 ${tree.nestedForwardCount} 个嵌套转发（共 ${tree.maxDepth + 1} 层）` : ''

    if (prepared.chunks.length <= 1) {
        if (includeImages && prepared.imageCandidates.length > 0) {
            params.onStatus?.('正在 Bifröst 服务端拉取转发内的图片…')
            singlePassImages = await fetchImageCandidatesAsBase64(
                prepared.imageCandidates,
                MAX_IMAGES_SINGLE_PASS,
                signal,
            )
            totalImages = singlePassImages.length
            params.onStatus?.(
                `已展开 ${prepared.refs.length} 条转发消息${totalImages > 0 ? `与 ${totalImages} 张图片` : ''}，正在生成总结…`,
                totalImages,
            )
        }
        finalUserPrompt = [
            `合并转发标题：${tree.title}`,
            prepared.timeSpanLabel ? `记录时间范围：${prepared.timeSpanLabel}` : '',
            `共 ${prepared.refs.length} 条消息${nestedLabel}${totalImages > 0 ? `，附带 ${totalImages} 张图片` : ''}`,
            focusHint.trim() ? `特别关注点：${focusHint.trim()}` : '',
            '',
            prepared.transcript,
        ]
            .filter(Boolean)
            .join('\n')
    } else {
        const mapSys =
            '你是合并转发记录分段提炼助手。请提炼本段内容中的核心话题、关键人物观点、嵌套转发上下文、链接资源与结论，保留清晰层次。'
        const partials: string[] = []
        for (const chunk of prepared.chunks) {
            if (signal?.aborted) throw new Error('已取消总结')
            let chunkImages: LlmImageAttachment[] = []
            if (includeImages && chunk.imageCandidates.length > 0) {
                chunkImages = await fetchImageCandidatesAsBase64(chunk.imageCandidates, MAX_IMAGES_PER_CHUNK, signal)
                totalImages += chunkImages.length
            }
            params.onStatus?.(
                `分段整理中（第 ${chunk.chunkIndex}/${chunk.totalChunks} 段 · 共 ${prepared.refs.length} 条）…`,
                totalImages,
            )
            const chunkPrompt = [
                `合并转发：${tree.title}（第 ${chunk.chunkIndex}/${chunk.totalChunks} 段${chunk.timeSpanLabel ? `，${chunk.timeSpanLabel}` : ''}）`,
                focusHint.trim() ? `关注点：${focusHint.trim()}` : '',
                '',
                chunk.transcript,
            ]
                .filter(Boolean)
                .join('\n')
            const res = await runLlm({
                config: modelConfig,
                systemPrompt: mapSys,
                turns: [{ role: 'user', text: chunkPrompt, images: chunkImages }],
                temperature: 0.25,
                signal,
                onRetry: (info) => {
                    params.onStatus?.(
                        `第 ${chunk.chunkIndex}/${chunk.totalChunks} 段${info.reason}，正在自动重试（第 ${info.attempt}/${info.maxAttempts} 次）…`,
                        totalImages,
                    )
                },
            })
            partials.push(
                `### 第 ${chunk.chunkIndex}/${chunk.totalChunks} 段${chunk.timeSpanLabel ? `（${chunk.timeSpanLabel}）` : ''}\n${res.text}`,
            )
        }
        params.onStatus?.(`正在汇总 ${prepared.chunks.length} 段要点（共 ${prepared.refs.length} 条）…`, totalImages)
        finalUserPrompt = [
            `合并转发标题：${tree.title}（共 ${prepared.refs.length} 条消息${nestedLabel}）`,
            prepared.timeSpanLabel ? `记录时间范围：${prepared.timeSpanLabel}` : '',
            focusHint.trim() ? `用户特别关注点：${focusHint.trim()}` : '',
            '以下是各分段的提炼结果，请合并整理为一份完整连贯的最终中文 Markdown 总结：',
            '',
            partials.join('\n\n'),
        ]
            .filter(Boolean)
            .join('\n')
    }

    let streamed = ''
    let lastEmit = 0
    const finalRes = await runLlm({
        config: modelConfig,
        systemPrompt: buildForwardSummarySystemPrompt(detailLevel, tree.nestedForwardCount, tree.maxDepth),
        turns: [{ role: 'user', text: finalUserPrompt, images: singlePassImages }],
        temperature: 0.3,
        signal,
        onRetry: (info) => {
            streamed = ''
            lastEmit = 0
            params.onDelta?.('')
            params.onStatus?.(`${info.reason}，正在自动重试（第 ${info.attempt}/${info.maxAttempts} 次）…`, totalImages)
        },
        onDelta: (delta) => {
            streamed += delta
            const now = Date.now()
            if (now - lastEmit >= 75) {
                lastEmit = now
                params.onDelta?.(streamed)
            }
        },
    })

    return {
        markdown: finalRes.text,
        attachedImageCount: totalImages,
    }
}
