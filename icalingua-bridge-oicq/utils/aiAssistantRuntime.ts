import type Message from '@icalingua/types/Message'
import type Room from '@icalingua/types/Room'
import type StorageProvider from '@icalingua/types/StorageProvider'
import type { AiConfigManager, SyncedAiModelConfig } from './aiConfigManager'
import type {
    AiAssistantSyncManager,
    SyncedAiAssistantMessage,
    SyncedAiAssistantProfile,
    SyncedAiBriefingTask,
    SyncedAiFileAttachment,
    SyncedAiJumpRef,
    SyncedAiToolTrace,
} from './aiAssistantSyncManager'
import { PRIMARY_AI_ASSISTANT_ID, PRIMARY_AI_ASSISTANT_ROOM_ID } from './aiAssistantSyncManager'
import type { AiWorkspaceManager } from './aiWorkspaceManager'
import { detectWorkspaceTools, getAiWorkspaceTerminal } from './aiWorkspaceTerminal'
import { executeWebFetch, executeWebSearch, isWebSearchAvailable } from './aiWebSearchClient'
import {
    AiToolsUnsupportedError,
    streamAgentTurn,
    type LlmAgentTurnResult,
    type LlmChatTurn,
    type LlmImageAttachment,
    type LlmToolCall,
    type LlmToolDefinition,
} from './aiLlmClient'
import {
    buildJumpUrl,
    computeRangeStartMs,
    estimateTextTokens,
    formatLocalNow,
    formatMessageSnippet,
    formatShortTime,
    loadForwardMessagesRecursive,
    loadMessagesForSummaryRange,
    loadMessagesInTimeWindow,
    prepareForwardSummaryTranscript,
    prepareSummaryTranscript,
    runServerForwardSummary,
    runServerFuzzySearch,
    runServerRoomSummary,
    toEpochMs,
    type ForwardCardRef,
    type FuzzySearchResult,
    type SummaryDetailWire,
    type SummaryMessageRef,
    type SummaryRangeWire,
} from './aiDataAccess'

export type RuntimePendingFollowUp = {
    id: string
    text: string
    images: LlmImageAttachment[]
    files: SyncedAiFileAttachment[]
    createdAt: number
}

export type RuntimeStateSnapshot = {
    assistantId: string
    generating: boolean
    streamingMessageId: string | null
    streamingContent: string
    streamingModelLabel: string
    streamingCreatedAt: number
    statusHint: string
    toolTraces: SyncedAiToolTrace[]
    queuedMessages: Array<{ id: string; text: string; imageCount: number; fileCount: number; createdAt: number }>
    pendingSteerMessages: Array<{ id: string; text: string; imageCount: number; fileCount: number; createdAt: number }>
    runningBriefingTaskIds: string[]
    briefingProgressByTaskId: Record<string, string>
}

export type RuntimeNotificationEvent = {
    assistantId: string
    roomId: number
    messageId: string
    title: string
    preview: string
    briefingTaskId: string
    createdAt: number
}

export type ServerAiSummaryPhase = 'IDLE' | 'COLLECTING' | 'STREAMING' | 'COMPLETED' | 'STOPPED' | 'FAILED'

export type ServerAiSummaryState = {
    roomId: number
    roomName: string
    range: SummaryRangeWire
    detailLevel: SummaryDetailWire
    includeImages: boolean
    focusHint: string
    customStartText: string
    customEndText: string
    modelName: string
    phase: ServerAiSummaryPhase
    statusDetail: string
    rawMarkdown: string
    refs: SummaryMessageRef[]
    messageCount: number
    attachedImageCount: number
    timeSpanLabel: string
    errorMessage: string | null
    updatedAtMs: number
}

export type ServerAiForwardSummaryState = {
    summaryKey: string
    resId: string
    fileName: string
    nestedFileName: string
    fallbackResId: string
    title: string
    sourceRoomId: number
    sourceRoomName: string
    detailLevel: SummaryDetailWire
    includeImages: boolean
    focusHint: string
    modelName: string
    phase: ServerAiSummaryPhase
    statusDetail: string
    rawMarkdown: string
    messageCount: number
    nestedForwardCount: number
    maxDepth: number
    attachedImageCount: number
    timeSpanLabel: string
    errorMessage: string | null
    updatedAtMs: number
}

export type ServerAiSearchProgressEvent = {
    searchId: string
    query: string
    phase: 'PLANNING' | 'RECALLING' | 'RERANKING' | 'COMPLETED' | 'FAILED'
    statusDetail: string
    intent?: string
    keywords?: string[]
    candidateClusterCount?: number
    totalHitCount?: number
    searchSourceLabel?: string
    summary?: string
    matches?: FuzzySearchResult['matches']
    errorMessage?: string | null
}

export type AiRuntimeEventHandlers = {
    getStorage: () => StorageProvider | null
    getForwardMsg?: (resId: string, fileName?: string) => Promise<Message[]>
    emitToAll: (event: string, payload: unknown) => void
    emitToSocket?: (socketId: string, event: string, payload: unknown) => void
}

type LlmRunnerFn = typeof streamAgentTurn

const MAX_TOOL_ROUNDS = 10
const ON_TIME_POLL_GRACE_MS = 5 * 60 * 1000
const MAX_SINCE_LAST_SPAN_MS = 7 * 24 * 3600 * 1000
const DEFAULT_FIRST_RUN_SPAN_MS = 24 * 3600 * 1000
const COMPACT_ROOM_MESSAGE_THRESHOLD = 90
const JUMP_LINK_REGEX = /\[([^\]]+)]\(hikaria:\/\/jump\/(-?\d+)\/([^)]+)\)/g

const defaultProfile = (): SyncedAiAssistantProfile => ({
    assistantId: PRIMARY_AI_ASSISTANT_ID,
    roomId: PRIMARY_AI_ASSISTANT_ROOM_ID,
    enabled: true,
    name: 'Hikaria 助手',
    subtitle: '内置 AI 聊天与站内情报助手',
    avatarBase64: '',
    systemPrompt:
        '你是内置在 Hikaria 聊天客户端中的私人 AI 助手。风格简洁清晰、条理分明，擅长帮用户梳理群聊动态、精准检索历史聊天记录并回答各类问题。引用聊天记录时保持客观准确，不编造未出现的内容。',
    temperature: 0.6,
    maxContextTokens: 16_000,
    maxContextMessages: 20,
    customPersonas: [],
    followUpMode: 'queue',
    displayStyle: 'bubble',
    pinned: true,
    muted: false,
    allowListChatsTool: true,
    allowReadMessagesTool: true,
    allowSearchHistoryTool: true,
    allowSummarizeTool: true,
    allowWorkspaceFilesTool: true,
    allowWorkspaceShellTool: true,
    allowWebSearchTool: true,
    excludedRoomIds: [],
    preferredModelId: '',
    lastReadTime: 0,
    updatedAt: 0,
})

const estimateTurnTokens = (turn: LlmChatTurn): number =>
    6 + estimateTextTokens(turn.text || '') + (turn.images?.length || 0) * 512

const buildDateKey = (d: Date): string => {
    const yyyy = d.getFullYear()
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    return `${yyyy}-${mm}-${dd}`
}

const isoDayOfWeek = (d: Date): number => {
    const day = d.getDay()
    return day === 0 ? 7 : day
}

export const findDueBriefingSlot = (
    task: SyncedAiBriefingTask,
    nowMs: number = Date.now(),
): { slotKey: string; scheduledAtMs: number } | null => {
    if (!task.enabled) return null
    const hour = Math.min(23, Math.max(0, Math.round(task.hour)))
    const minute = Math.min(59, Math.max(0, Math.round(task.minute)))
    const maxLagMs =
        task.catchUpHours <= 0
            ? ON_TIME_POLL_GRACE_MS
            : Math.max(ON_TIME_POLL_GRACE_MS, task.catchUpHours * 3600 * 1000)

    const today = new Date(nowMs)
    const yesterday = new Date(nowMs - 24 * 3600 * 1000)
    for (const baseDate of [today, yesterday]) {
        const dow = isoDayOfWeek(baseDate)
        if (task.daysOfWeek.length > 0 && !task.daysOfWeek.includes(dow)) continue
        const hh = String(hour).padStart(2, '0')
        const mi = String(minute).padStart(2, '0')
        const slotKey = `${buildDateKey(baseDate)}_${hh}:${mi}`
        if (slotKey === task.lastRunSlotKey) continue
        const sched = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate(), hour, minute, 0, 0)
        const lagMs = nowMs - sched.getTime()
        if (lagMs < 0) continue
        if (lagMs <= maxLagMs) {
            return { slotKey, scheduledAtMs: sched.getTime() }
        }
    }
    return null
}

const computeBriefingLookbackStartMs = (task: SyncedAiBriefingTask, nowMs: number): number => {
    if (task.lookbackMode === 'since_last') {
        if (task.lastCoveredUntilMs > 0 && task.lastCoveredUntilMs < nowMs) {
            return Math.max(task.lastCoveredUntilMs, nowMs - MAX_SINCE_LAST_SPAN_MS)
        }
        return nowMs - DEFAULT_FIRST_RUN_SPAN_MS
    }
    if (task.lookbackMode === 'last_12h') return nowMs - 12 * 3600 * 1000
    if (task.lookbackMode === 'last_24h') return nowMs - 24 * 3600 * 1000
    if (task.lookbackMode === 'today') {
        const d = new Date(nowMs)
        d.setHours(0, 0, 0, 0)
        return d.getTime()
    }
    return nowMs - 7 * 24 * 3600 * 1000
}

const isRoomMuted = (room: Room): boolean => {
    if (room.notifyMode === 2 || room.notifyMode === 3 || room.notifyMode === 4) return true
    return Number(room.priority || 3) <= 2
}

const isRoomBlocked = (room: Room): boolean => room.notifyMode === 4

const resolveBriefingTargetRooms = (
    task: SyncedAiBriefingTask,
    allRooms: Room[],
    excludedRoomIds: Set<number>,
    lookbackStartMs: number,
): Room[] => {
    const visible = allRooms.filter((r) => !excludedRoomIds.has(r.roomId) && r.roomId !== PRIMARY_AI_ASSISTANT_ROOM_ID)
    let matched: Room[]
    if (task.scopeMode === 'selected_rooms') {
        const wanted = new Set(task.roomIds)
        matched = wanted.size === 0 ? [] : visible.filter((r) => wanted.has(r.roomId))
    } else if (task.scopeMode === 'pinned_rooms') {
        matched = visible.filter((r) => Number(r.index || 0) > 0)
    } else if (task.scopeMode === 'unmuted_rooms') {
        matched = visible.filter((r) => !isRoomMuted(r) && !isRoomBlocked(r))
    } else {
        matched = visible.filter((r) => !isRoomBlocked(r) && toEpochMs(r.utime) >= lookbackStartMs)
    }
    return matched.sort((a, b) => toEpochMs(b.utime) - toEpochMs(a.utime)).slice(0, 24)
}

const extractJumpRefsFromMarkdown = (markdown: string, knownRefs: Map<string, SyncedAiJumpRef>): SyncedAiJumpRef[] => {
    const out = new Map<string, SyncedAiJumpRef>()
    let m: RegExpExecArray | null
    const re = new RegExp(JUMP_LINK_REGEX.source, 'g')
    while ((m = re.exec(markdown)) !== null) {
        const label = (m[1] || '').trim()
        const roomId = Number(m[2])
        let msgId = m[3] || ''
        try {
            msgId = decodeURIComponent(msgId).trim()
        } catch {
            msgId = msgId.trim()
        }
        if (!Number.isSafeInteger(roomId) || roomId === 0 || !msgId) continue
        const key = `${roomId}:${msgId}`
        const existing = knownRefs.get(key)
        out.set(
            key,
            existing
                ? { ...existing, label: label || existing.label }
                : { roomId, roomName: '', messageId: msgId, label: label || '定位消息', preview: '' },
        )
        if (out.size >= 20) break
    }
    return Array.from(out.values())
}

const formatByteSizeShort = (bytes: number): string => {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

const formatFileAttachmentsBlock = (files: SyncedAiFileAttachment[] | undefined): string => {
    if (!files || files.length === 0) return ''
    const lines = files.map(
        (f) => `- ${f.path}（${formatByteSizeShort(f.size)}，${f.mimeType || 'application/octet-stream'}）`,
    )
    return `[附件文件（已存放在助手工作区中，可用 workspace_read_file 读取）]\n${lines.join('\n')}`
}

const appendFilesContext = (text: string, files: SyncedAiFileAttachment[] | undefined): string => {
    const block = formatFileAttachmentsBlock(files)
    if (!block) return text
    const trimmed = text.trim()
    return trimmed ? `${trimmed}\n\n${block}` : block
}

const describeToolCall = (name: string, argsJson: string): string => {
    let args: Record<string, unknown> = {}
    try {
        args = JSON.parse(argsJson || '{}')
    } catch {
        args = {}
    }
    if (name === 'list_chats') {
        const q = typeof args.query === 'string' ? args.query.trim() : ''
        return q ? `查找会话「${q}」` : '查看会话列表'
    }
    if (name === 'get_chat_messages') {
        const rn = typeof args.room_name === 'string' ? args.room_name.trim() : ''
        return rn ? `读取「${rn}」消息` : '读取聊天记录'
    }
    if (name === 'summarize_chat') {
        const rn = typeof args.room_name === 'string' ? args.room_name.trim() : ''
        return rn ? `总结「${rn}」` : '总结指定聊天'
    }
    if (name === 'search_chat_history') {
        const q = typeof args.query === 'string' ? args.query.trim() : ''
        return q ? `检索「${q.slice(0, 20)}」` : '检索聊天记录'
    }
    if (name === 'get_message_context') return '展开消息上下文'
    if (name === 'view_chat_images') return '查看聊天图片'
    const shortPath = (p: unknown): string => {
        if (typeof p !== 'string') return ''
        const clean = p.trim().replace(/\\/g, '/')
        const base = clean.split('/').pop() || clean
        return base.slice(0, 28)
    }
    if (name === 'workspace_list_files') {
        const dir = typeof args.dir === 'string' ? args.dir.trim() : ''
        return dir ? `查看目录「${dir.slice(0, 24)}」` : '查看工作区文件'
    }
    if (name === 'workspace_read_file') {
        const p = shortPath(args.path)
        return p ? `读取「${p}」` : '读取工作区文件'
    }
    if (name === 'workspace_search_files') {
        const q = typeof args.query === 'string' ? args.query.trim() : ''
        return q ? `搜索工作区「${q.slice(0, 18)}」` : '搜索工作区文件'
    }
    if (name === 'workspace_write_file') {
        const p = shortPath(args.path)
        return p ? `写入「${p}」` : '写入工作区文件'
    }
    if (name === 'workspace_edit_file') {
        const p = shortPath(args.path)
        return p ? `编辑「${p}」` : '编辑工作区文件'
    }
    if (name === 'workspace_manage_files') {
        const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : ''
        const p = shortPath(args.path)
        if (action === 'zip') return p ? `打包「${p}」` : '打包 ZIP 文件'
        if (action === 'mkdir') return p ? `新建目录「${p}」` : '新建目录'
        if (action === 'move') return p ? `移动「${p}」` : '移动/重命名文件'
        if (action === 'copy') return p ? `复制「${p}」` : '复制文件'
        if (action === 'delete') return p ? `删除「${p}」` : '删除文件'
        return '整理工作区文件'
    }
    if (name === 'workspace_send_file') {
        const p = shortPath(args.path)
        return p ? `发送文件「${p}」` : '发送工作区文件'
    }
    if (name === 'workspace_view_image') {
        const p = shortPath(args.path)
        return p ? `查看图片「${p}」` : '查看工作区图片'
    }
    if (name === 'workspace_exec') {
        const cmd = typeof args.command === 'string' ? args.command.trim().replace(/\s+/g, ' ') : ''
        return cmd ? `终端执行：${cmd.slice(0, 32)}` : '终端执行命令'
    }
    if (name === 'web_search') {
        const q = typeof args.query === 'string' ? args.query.trim() : ''
        return q ? `联网搜索「${q.slice(0, 24)}」` : '联网搜索'
    }
    if (name === 'web_fetch') {
        const rawUrl = typeof args.url === 'string' ? args.url.trim() : ''
        let host = rawUrl.slice(0, 28)
        try {
            host = new URL(rawUrl).hostname || host
        } catch {
            // keep slice
        }
        return host ? `读取网页「${host}」` : '读取网页内容'
    }
    return `调用工具 ${name}`
}

const buildEnabledTools = (
    profile: SyncedAiAssistantProfile,
    options: { hasStorage: boolean; hasWorkspace: boolean; hasWebSearch: boolean },
): LlmToolDefinition[] => {
    const tools: LlmToolDefinition[] = []
    if (options.hasStorage) {
        if (profile.allowListChatsTool) {
            tools.push({
                name: 'list_chats',
                description:
                    '列出用户的 QQ 群聊与私聊会话列表（含 roomId、名称、未读数、最后活跃时间），用于定位目标会话。',
                parameters: [
                    { name: 'query', type: 'string', description: '可选：按会话名称模糊过滤' },
                    { name: 'only_unread', type: 'boolean', description: '可选：是否只列出有未读消息的会话' },
                    { name: 'limit', type: 'integer', description: '可选：返回数量上限，默认 30' },
                ],
            })
        }
        if (profile.allowReadMessagesTool) {
            tools.push({
                name: 'get_chat_messages',
                description: '读取指定群聊或私聊的近期消息原文，每条消息附带可跳转 jumpUrl。',
                parameters: [
                    { name: 'room_id', type: 'integer', description: '会话数字 ID（群聊为负数，私聊为正数）' },
                    { name: 'room_name', type: 'string', description: '若未提供 room_id，可按会话名称匹配' },
                    {
                        name: 'time_range',
                        type: 'string',
                        description: '时间范围预设：recent / today / last_12h / last_24h / last_7d',
                        enumValues: ['recent', 'today', 'last_12h', 'last_24h', 'last_7d'],
                    },
                    { name: 'limit', type: 'integer', description: '最多读取条数，默认 60，上限 160' },
                ],
            })
        }
        if (profile.allowSummarizeTool) {
            tools.push({
                name: 'summarize_chat',
                description: '对指定群聊或私聊进行结构化消息总结（自动处理大消息量分块），并返回带可跳转链接的总结。',
                parameters: [
                    { name: 'room_id', type: 'integer', description: '会话数字 ID（群聊为负数，私聊为正数）' },
                    { name: 'room_name', type: 'string', description: '若未提供 room_id，可按会话名称匹配' },
                    {
                        name: 'time_range',
                        type: 'string',
                        description: '总结时间范围：unread / today / last_24h / this_week',
                        enumValues: ['unread', 'today', 'last_24h', 'this_week'],
                    },
                    { name: 'focus', type: 'string', description: '可选：用户的特别关注点' },
                    {
                        name: 'detail_level',
                        type: 'string',
                        description: '总结详略程度：concise 或 detailed',
                        enumValues: ['concise', 'detailed'],
                    },
                    {
                        name: 'include_images',
                        type: 'boolean',
                        description: '可选：是否附带聊天中的图片一起多模态总结（需要当前模型支持看图），默认 false',
                    },
                ],
            })
        }
        if (profile.allowSearchHistoryTool) {
            tools.push({
                name: 'search_chat_history',
                description:
                    '在全部或指定聊天记录中按模糊话题、事件、关键词进行语义搜索，返回匹配的消息片段与 jumpUrl。',
                parameters: [
                    { name: 'query', type: 'string', description: '要检索的模糊描述、事件或关键词', required: true },
                    {
                        name: 'room_ids',
                        type: 'array',
                        description: '可选：限定检索的会话 roomId 列表',
                        arrayItemType: 'integer',
                    },
                ],
            })
        }
        if (profile.allowReadMessagesTool) {
            tools.push(
                {
                    name: 'get_message_context',
                    description: '展开某条已定位消息的前后若干条对话上下文。',
                    parameters: [
                        { name: 'room_id', type: 'integer', description: '会话 roomId', required: true },
                        { name: 'message_id', type: 'string', description: '锚点消息 messageId', required: true },
                        { name: 'before', type: 'integer', description: '向前读取条数，默认 8' },
                        { name: 'after', type: 'integer', description: '向后读取条数，默认 8' },
                    ],
                },
                {
                    name: 'view_chat_images',
                    description:
                        '查看指定群聊或私聊消息中包含的图片画面（单次最多查看 4 张）。当 get_chat_messages 或 get_message_context 返回的消息带有 imageCount > 0 且用户想了解图片内容时调用。',
                    parameters: [
                        { name: 'room_id', type: 'integer', description: '会话 roomId', required: true },
                        {
                            name: 'message_ids',
                            type: 'array',
                            description: '包含图片的 messageId 列表（最多 4 条）',
                            arrayItemType: 'string',
                            required: true,
                        },
                    ],
                },
            )
        }
    }

    if (options.hasWorkspace && profile.allowWorkspaceFilesTool) {
        tools.push(
            {
                name: 'workspace_list_files',
                description:
                    '列出助手云端工作区中的文件与目录（含相对路径、大小、类型、更新时间）。用户上传的文件默认位于 inbox/ 目录。',
                parameters: [{ name: 'dir', type: 'string', description: '可选：子目录相对路径，留空查看全部' }],
            },
            {
                name: 'workspace_read_file',
                description:
                    '读取助手工作区中的文件内容（支持纯文本/代码/JSON/CSV 自动识别 UTF-8/UTF-16/GBK，以及 Word .docx、Excel .xlsx/.xlsm、PDF .pdf、PPT .pptx 与 ZIP 压缩包目录/内部文件）。大文件可按行号分页读取。',
                parameters: [
                    {
                        name: 'path',
                        type: 'string',
                        description: '工作区相对路径，例如 inbox/report.docx',
                        required: true,
                    },
                    { name: 'start_line', type: 'integer', description: '可选：起始行号（1 开始），默认 1' },
                    { name: 'end_line', type: 'integer', description: '可选：结束行号，默认读取约 250 行' },
                    { name: 'sheet', type: 'string', description: '可选：读取 Excel 时指定工作表名称' },
                    { name: 'zip_entry', type: 'string', description: '可选：读取 .zip 压缩包内的指定子文件路径' },
                ],
            },
            {
                name: 'workspace_search_files',
                description: '按文件名或文本/办公文档正文内容搜索助手工作区中的文件。',
                parameters: [
                    { name: 'query', type: 'string', description: '要搜索的关键词或正则', required: true },
                    { name: 'dir', type: 'string', description: '可选：限定子目录' },
                    { name: 'regex', type: 'boolean', description: '可选：是否按正则表达式匹配，默认 false' },
                    { name: 'limit', type: 'integer', description: '可选：最多返回命中数，默认 30' },
                ],
            },
            {
                name: 'workspace_write_file',
                description:
                    '在助手工作区创建或覆盖写入文件（推荐输出到 output/ 目录）。支持文本/Markdown/JSON/CSV/代码（UTF-8 或 GBK），并且：写入 .docx 时传入标准 Markdown 会自动排版生成 Word 文档（支持标题、列表、粗体、表格）；写入 .xlsx 时传入 JSON（{"sheets":[{"name":"Sheet1","headers":[...],"rows":[...]}]}）或 Markdown 表格/CSV 会自动生成带样式的 Excel 工作簿。',
                parameters: [
                    {
                        name: 'path',
                        type: 'string',
                        description: '目标相对路径，例如 output/整理版.docx',
                        required: true,
                    },
                    {
                        name: 'content',
                        type: 'string',
                        description: '要写入的内容（.docx 传 Markdown；.xlsx 传 JSON/表格/CSV）',
                        required: true,
                    },
                    {
                        name: 'encoding',
                        type: 'string',
                        description: '仅文本文件有效：utf-8（默认）或 gbk',
                        enumValues: ['utf-8', 'gbk'],
                    },
                    { name: 'overwrite', type: 'boolean', description: '若目标已存在是否覆盖，默认 true' },
                ],
            },
            {
                name: 'workspace_edit_file',
                description: '对助手工作区中的文本/代码/Markdown/JSON/CSV 文件执行精确局部搜索替换，无需重写整个文件。',
                parameters: [
                    { name: 'path', type: 'string', description: '要修改的文本文件相对路径', required: true },
                    { name: 'old_text', type: 'string', description: '要被替换的原始精确文本片段', required: true },
                    { name: 'new_text', type: 'string', description: '替换后的新文本', required: true },
                    { name: 'replace_all', type: 'boolean', description: '是否替换全部匹配项，默认 false' },
                ],
            },
            {
                name: 'workspace_manage_files',
                description: '在助手工作区中创建目录、移动/重命名、复制、删除文件或将多个文件/目录打包为 .zip 压缩包。',
                parameters: [
                    {
                        name: 'action',
                        type: 'string',
                        description: '操作类型：mkdir / move / copy / delete / zip',
                        enumValues: ['mkdir', 'move', 'copy', 'delete', 'zip'],
                        required: true,
                    },
                    {
                        name: 'path',
                        type: 'string',
                        description:
                            '目标路径（mkdir/delete 为目录或文件；move/copy 为源路径；zip 为输出的 .zip 路径）',
                        required: true,
                    },
                    { name: 'target_path', type: 'string', description: '仅 move/copy 使用：目标相对路径' },
                    {
                        name: 'source_paths',
                        type: 'array',
                        description: '仅 zip 使用：要打包的源文件或目录相对路径列表',
                        arrayItemType: 'string',
                    },
                ],
            },
            {
                name: 'workspace_send_file',
                description:
                    '将助手工作区中已创建、整理或修改好的文件作为聊天附件卡片直接发送给用户，用户可在聊天中点击下载、打开或转发。',
                parameters: [
                    { name: 'path', type: 'string', description: '要发送给用户的工作区文件相对路径', required: true },
                    { name: 'caption', type: 'string', description: '可选：文件简短说明' },
                ],
            },
            {
                name: 'workspace_view_image',
                description: '直接查看助手工作区中的图片文件（PNG/JPEG/WebP/GIF，或 ZIP 压缩包内的图片）画面内容。',
                parameters: [
                    { name: 'path', type: 'string', description: '工作区图片或 ZIP 相对路径', required: true },
                    { name: 'zip_entry', type: 'string', description: '可选：当 path 为 .zip 时，指定包内图片路径' },
                ],
            },
        )
        if (profile.allowWorkspaceShellTool) {
            const avail = detectWorkspaceTools()
            const toolHint = avail.length > 0 ? `当前可用工具：${avail.join(', ')}。` : ''
            tools.push({
                name: 'workspace_exec',
                description: `在助手隔离沙盒工作区内的专属终端（Bash）中执行单条或组合命令（支持管道 |、&&、;、重定向及多行脚本）。${toolHint}工作目录严格限定在工作区内，适合批量文本/CSV/JSON处理、脚本计算、格式转换、压缩打包、文件整理等任务。`,
                parameters: [
                    {
                        name: 'command',
                        type: 'string',
                        description: '要执行的 Bash 命令或组合脚本（例如：ls -la inbox/ && python3 -c "print(1+1)"）',
                        required: true,
                    },
                    {
                        name: 'cwd',
                        type: 'string',
                        description: '可选：工作区内的相对子目录路径（留空则为工作区根目录，如 inbox 或 output）',
                    },
                    {
                        name: 'timeout_sec',
                        type: 'number',
                        description: '可选：超时秒数（默认 20，允许范围 1~60）',
                    },
                ],
            })
        }
    }
    if (options.hasWebSearch && profile.allowWebSearchTool) {
        tools.push(
            {
                name: 'web_search',
                description:
                    '通过用户配置的联网搜索接口（如 v1/tools/search、Tavily、博查、Exa、Serper、SearXNG）实时检索互联网公开网页信息。遇到时效性问题、新闻动态、版本发布、官方文档或需要外部查证的事实时请主动调用。',
                parameters: [
                    {
                        name: 'query',
                        type: 'string',
                        description: '搜索关键词或检索表达式（支持 site:、引号精确匹配等）',
                        required: true,
                    },
                    {
                        name: 'count',
                        type: 'number',
                        description:
                            '可选：返回条数（1~20，由你根据问题复杂度自行决定：简单事实查证建议 3~5，综合调研/多方比对建议 8~15，默认 8）',
                    },
                    {
                        name: 'need_content',
                        type: 'boolean',
                        description:
                            '可选：是否直接返回网页正文（由你按需决定：通常先保持 false 拿摘要，需要精读某网页时优先调用 web_fetch，或设为 true）',
                    },
                ],
            },
            {
                name: 'web_fetch',
                description:
                    '读取指定 http/https 网页链接的正文内容（优先调用 v1/tools/fetch 返回干净 Markdown）。当搜索摘要不足或用户直接给出网页链接要求阅读总结时调用。',
                parameters: [
                    {
                        name: 'url',
                        type: 'string',
                        description: '要读取的完整 http/https 网页链接',
                        required: true,
                    },
                ],
            },
        )
    }
    return tools
}

const buildAgentSystemPrompt = (
    profile: SyncedAiAssistantProfile,
    options: {
        hasChatTools: boolean
        hasWorkspaceTools: boolean
        hasWorkspaceShellTool: boolean
        hasWebSearchTool: boolean
    },
    nowMs: number,
): string => {
    const parts: string[] = [`你的名字是「${profile.name}」。当前本地时间：${formatLocalNow(nowMs)}。`]
    if (profile.systemPrompt.trim()) {
        parts.push('', profile.systemPrompt.trim())
    }
    if (options.hasChatTools) {
        parts.push(
            '',
            '你可以使用内置只读工具访问用户的 Hikaria 聊天记录（绝不能也不会代发任何 QQ 消息）：',
            '- 当用户询问某个群/好友聊了什么、要总结聊天、或模糊查找历史消息时，请主动调用对应工具查证后再回答，不要凭空猜测。',
            '- 不确定群聊的 room_id 时，先调用 list_chats 查找；当消息记录中出现 `imageCount > 0` 且用户询问图片内容时，可调用 `view_chat_images` 查看图片画面。',
            '- 当你在最终回复中提及具体聊天记录或关键结论时，使用工具返回的 jumpUrl 生成可点击 Markdown 链接，例如 [群名·关键点](hikaria://jump/-123456/msgId)，仅保留关键节点链接，避免每句话都堆满链接。',
            '- 使用清晰易读的中文 Markdown 回复。',
        )
    }
    if (options.hasWorkspaceTools) {
        parts.push(
            '',
            '你还拥有独立的云端沙盒工作区（跨桌面端与手机端共享），具备完整的文件读写、整理与交付能力：',
            '- 用户发送给你的文件会自动保存在工作区 `inbox/` 目录中，并在消息的 `[附件文件]` 区块给出精确路径。处理前请先调用 `workspace_read_file` 真实读取内容（不要仅凭文件名猜测）。',
            '- 你新建、整理或导出的文件推荐放到 `output/` 目录。修改纯文本/代码/Markdown/CSV 优先使用 `workspace_edit_file`；生成 Word (`.docx`) 请向 `workspace_write_file` 传标准 Markdown，生成 Excel (`.xlsx`) 请传 JSON（`{"sheets":[{"name":"...","headers":[...],"rows":[...]}]}`）或 Markdown 表格/CSV；多文件交付可用 `workspace_manage_files(action="zip", ...)` 打包。',
            '- **交付规范**：每当你为用户整理、修改、转换或新建了文件，**必须调用 `workspace_send_file(path)`** 把成品文件发回聊天窗口，这样用户才能直接在聊天中一键下载、打开或转发给 QQ 好友/群聊。',
        )
        if (options.hasWorkspaceShellTool) {
            const avail = detectWorkspaceTools()
            parts.push(
                `- **专属沙盒终端**：你还可以使用 \`workspace_exec\` 在工作区内用 Bash 执行或组合执行命令（如管道、\`&&\`、Python/Node 脚本、\`jq\`、\`ffmpeg\`、\`zip\` 等${avail.length > 0 ? `；当前可用：${avail.join(' / ')}` : ''}）。通过终端生成或修改完目标文件后，同样调用 \`workspace_send_file\` 发送给用户。`,
            )
        }
    }
    if (options.hasWebSearchTool) {
        parts.push(
            '',
            '你还拥有实时联网搜索与网页阅读技能（`web_search` / `web_fetch`）：',
            '- 当用户询问近期新闻、最新软件版本、天气/赛果、技术文档或需要实时查证的外部事实时，请主动调用 `web_search` 获取最新来源，必要时对关键链接调用 `web_fetch` 精读全文。',
            '- 引用联网搜索结论时，请在正文关键处使用可点击 Markdown 链接标明来源（例如 `[来源标题](https://...)`），不编造链接。',
        )
    }
    return parts.join('\n')
}

const buildContextTurns = (
    historyMessages: SyncedAiAssistantMessage[],
    maxContextTokens: number,
    latestUserText: string,
    latestUserImages: LlmImageAttachment[],
    latestUserFiles: SyncedAiFileAttachment[],
    systemPromptTokens: number,
): LlmChatTurn[] => {
    const clean = historyMessages.filter((m) => !m.deleted)
    let lastDividerIdx = -1
    for (let i = clean.length - 1; i >= 0; i--) {
        if (clean[i].role === 'divider') {
            lastDividerIdx = i
            break
        }
    }
    const afterDivider = lastDividerIdx >= 0 ? clean.slice(lastDividerIdx + 1) : clean
    const latestTurn: LlmChatTurn = {
        role: 'user',
        text: appendFilesContext(latestUserText, latestUserFiles),
        images: latestUserImages,
    }
    const totalBudget = Math.min(512_000, Math.max(1_000, Math.round(maxContextTokens || 16_000)))
    const historyBudget = Math.max(0, totalBudget - Math.max(0, systemPromptTokens) - estimateTurnTokens(latestTurn))

    const selectedRev: LlmChatTurn[] = []
    let used = 0
    let remainingHistoryImages = Math.max(0, 4 - latestUserImages.length)
    for (let i = afterDivider.length - 1; i >= 0; i--) {
        const msg = afterDivider[i]
        let cand: LlmChatTurn | null = null
        if (msg.role === 'user') {
            const hasFiles = Array.isArray(msg.fileAttachments) && msg.fileAttachments.length > 0
            const hasImgs = Array.isArray(msg.imagePreviews) && msg.imagePreviews.length > 0
            if (msg.content.trim() || hasImgs || hasFiles) {
                let histImgs: LlmImageAttachment[] | undefined = undefined
                if (hasImgs && remainingHistoryImages > 0) {
                    const take = msg.imagePreviews.slice(0, remainingHistoryImages)
                    histImgs = take.map((p) => ({
                        label: p.label,
                        mimeType: p.mimeType,
                        base64Data: p.base64Data,
                    }))
                    remainingHistoryImages -= histImgs.length
                }
                const baseText =
                    msg.content.trim() ||
                    (hasImgs && (!histImgs || histImgs.length === 0)
                        ? `[用户曾发送 ${msg.imagePreviews.length} 张图片]`
                        : '')
                cand = {
                    role: 'user',
                    text: appendFilesContext(baseText, msg.fileAttachments),
                    ...(histImgs && histImgs.length > 0 ? { images: histImgs } : {}),
                }
            }
        } else if (msg.role === 'assistant' || msg.role === 'briefing') {
            const hasFiles = Array.isArray(msg.fileAttachments) && msg.fileAttachments.length > 0
            if (msg.content.trim() || hasFiles) {
                cand = {
                    role: 'assistant',
                    text: appendFilesContext(msg.content.slice(0, 12_000), msg.fileAttachments),
                }
            }
        }
        if (!cand) continue
        const cost = estimateTurnTokens(cand)
        if (used + cost > historyBudget) break
        used += cost
        selectedRev.push(cand)
    }

    selectedRev.reverse()
    selectedRev.push(latestTurn)

    // 合并连续 USER 轮次，保证三协议兼容
    const coalesced: LlmChatTurn[] = []
    for (const turn of selectedRev) {
        const prev = coalesced[coalesced.length - 1]
        if (prev && prev.role === 'user' && turn.role === 'user') {
            const parts = [prev.text, turn.text].filter((s) => Boolean(s && s.trim()))
            coalesced[coalesced.length - 1] = {
                role: 'user',
                text: parts.join('\n\n'),
                images: [...(prev.images || []), ...(turn.images || [])],
            }
        } else {
            coalesced.push(turn)
        }
    }
    return coalesced
}

export class AiAssistantRuntime {
    private readonly syncManager: AiAssistantSyncManager
    private readonly configManager: AiConfigManager
    private readonly llmRunner: LlmRunnerFn
    private workspaceManager: AiWorkspaceManager | null
    private handlers: AiRuntimeEventHandlers | null = null

    private genSeq = 0
    private generating = false
    private executingTools = false
    private streamingMessageId: string | null = null
    private streamingContent = ''
    private streamingModelLabel = ''
    private streamingCreatedAt = 0
    private statusHint = ''
    private toolTraces: SyncedAiToolTrace[] = []
    private activeAbort: AbortController | null = null
    private queuedMessages: RuntimePendingFollowUp[] = []
    private steerInbox: RuntimePendingFollowUp[] = []

    private briefingTimer: NodeJS.Timeout | null = null
    private briefingBootTimer: NodeJS.Timeout | null = null
    private runningBriefingTaskIds = new Set<string>()
    private briefingProgressByTaskId = new Map<string, string>()

    private summaryStates = new Map<number, ServerAiSummaryState>()
    private summaryAborts = new Map<number, AbortController>()
    private forwardSummaryStates = new Map<string, ServerAiForwardSummaryState>()
    private forwardSummaryAborts = new Map<string, AbortController>()
    private searchAborts = new Map<string, AbortController>()
    private recentUnreadSnapshots = new Map<
        number,
        { unreadCount: number; anchorMessageId?: string; recordedAtMs: number }
    >()

    private lastRuntimeEmitMs = 0

    recordRecentUnreadSnapshot(roomId: number, unreadCount: number, anchorMessageId?: string | null) {
        const rid = Number(roomId)
        const count = Math.max(0, Math.trunc(Number(unreadCount) || 0))
        if (!Number.isSafeInteger(rid) || rid === 0 || count <= 0) return
        if (this.recentUnreadSnapshots.size >= 200 && !this.recentUnreadSnapshots.has(rid)) {
            const oldestKey = this.recentUnreadSnapshots.keys().next().value
            if (oldestKey !== undefined) this.recentUnreadSnapshots.delete(oldestKey)
        }
        const cleanAnchor =
            typeof anchorMessageId === 'string' && anchorMessageId.trim() ? anchorMessageId.trim() : undefined
        this.recentUnreadSnapshots.set(rid, {
            unreadCount: count,
            anchorMessageId: cleanAnchor,
            recordedAtMs: Date.now(),
        })
    }

    private getRecentUnreadSnapshot(
        roomId: number,
    ): { unreadCount: number; anchorMessageId?: string; recordedAtMs: number } | null {
        const entry = this.recentUnreadSnapshots.get(roomId)
        if (!entry) return null
        if (Date.now() - entry.recordedAtMs > 2 * 3600 * 1000) {
            this.recentUnreadSnapshots.delete(roomId)
            return null
        }
        return entry
    }

    constructor(
        syncManager: AiAssistantSyncManager,
        configManager: AiConfigManager,
        llmRunner: LlmRunnerFn = streamAgentTurn,
        workspaceManager: AiWorkspaceManager | null = null,
    ) {
        this.syncManager = syncManager
        this.configManager = configManager
        this.llmRunner = llmRunner
        this.workspaceManager = workspaceManager
    }

    setWorkspaceManager(workspaceManager: AiWorkspaceManager | null) {
        this.workspaceManager = workspaceManager
    }

    setHandlers(handlers: AiRuntimeEventHandlers | null) {
        this.handlers = handlers
    }

    start() {
        this.stop()
        this.briefingBootTimer = setTimeout(() => {
            void this.checkAndRunDueBriefings().catch((e) => console.warn('[aiRuntime] boot briefing check error:', e))
        }, 8_000)
        this.briefingBootTimer.unref?.()
        this.briefingTimer = setInterval(() => {
            void this.checkAndRunDueBriefings().catch((e) => console.warn('[aiRuntime] briefing ticker error:', e))
        }, 30_000)
        this.briefingTimer.unref?.()
    }

    stop() {
        if (this.briefingBootTimer) {
            clearTimeout(this.briefingBootTimer)
            this.briefingBootTimer = null
        }
        if (this.briefingTimer) {
            clearInterval(this.briefingTimer)
            this.briefingTimer = null
        }
        this.activeAbort?.abort()
        this.activeAbort = null
        for (const ctrl of this.summaryAborts.values()) ctrl.abort()
        this.summaryAborts.clear()
        for (const ctrl of this.forwardSummaryAborts.values()) ctrl.abort()
        this.forwardSummaryAborts.clear()
        for (const ctrl of this.searchAborts.values()) ctrl.abort()
        this.searchAborts.clear()
    }

    getProfile(): SyncedAiAssistantProfile {
        const snap = this.syncManager.getSnapshot()
        return (
            snap.profiles.find((p) => p.assistantId === PRIMARY_AI_ASSISTANT_ID) || snap.profiles[0] || defaultProfile()
        )
    }

    getMessages(): SyncedAiAssistantMessage[] {
        const profile = this.getProfile()
        const snap = this.syncManager.getSnapshot()
        return (snap.messagesByAssistant[profile.assistantId] || []).filter((m) => !m.deleted)
    }

    getRuntimeState(): RuntimeStateSnapshot {
        const profile = this.getProfile()
        return {
            assistantId: profile.assistantId,
            generating: this.generating,
            streamingMessageId: this.streamingMessageId,
            streamingContent: this.streamingContent,
            streamingModelLabel: this.streamingModelLabel,
            streamingCreatedAt: this.streamingCreatedAt,
            statusHint: this.statusHint,
            toolTraces: this.toolTraces.map((t) => ({ ...t })),
            queuedMessages: this.queuedMessages.map((q) => ({
                id: q.id,
                text: q.text,
                imageCount: q.images.length,
                fileCount: q.files.length,
                createdAt: q.createdAt,
            })),
            pendingSteerMessages: this.steerInbox.map((s) => ({
                id: s.id,
                text: s.text,
                imageCount: s.images.length,
                fileCount: s.files.length,
                createdAt: s.createdAt,
            })),
            runningBriefingTaskIds: Array.from(this.runningBriefingTaskIds),
            briefingProgressByTaskId: Object.fromEntries(this.briefingProgressByTaskId.entries()),
        }
    }

    private emitRuntimeState(force = false) {
        const now = Date.now()
        if (!force && now - this.lastRuntimeEmitMs < 65) return
        this.lastRuntimeEmitMs = now
        this.handlers?.emitToAll('aiAssistantRuntimeState', this.getRuntimeState())
    }

    private sanitizeImages(raw: unknown): LlmImageAttachment[] {
        if (!Array.isArray(raw)) return []
        const out: LlmImageAttachment[] = []
        for (const item of raw) {
            if (out.length >= 6) break
            if (!item || typeof item !== 'object') continue
            const obj = item as Record<string, unknown>
            const b64 = typeof obj.base64Data === 'string' ? obj.base64Data.trim() : ''
            if (!b64 || b64.length > 1_200_000) continue
            const wRaw = typeof obj.width === 'number' ? obj.width : Number(obj.width)
            const hRaw = typeof obj.height === 'number' ? obj.height : Number(obj.height)
            const width = Number.isFinite(wRaw) && wRaw > 0 ? Math.min(16384, Math.round(wRaw)) : undefined
            const height = Number.isFinite(hRaw) && hRaw > 0 ? Math.min(16384, Math.round(hRaw)) : undefined
            out.push({
                label: typeof obj.label === 'string' ? obj.label.slice(0, 80) : `图片 ${out.length + 1}`,
                mimeType: typeof obj.mimeType === 'string' && obj.mimeType.trim() ? obj.mimeType.trim() : 'image/jpeg',
                base64Data: b64,
                ...(width ? { width } : {}),
                ...(height ? { height } : {}),
            })
        }
        return out
    }

    private sanitizeFiles(raw: unknown, assistantId: string): SyncedAiFileAttachment[] {
        if (!Array.isArray(raw)) return []
        const out: SyncedAiFileAttachment[] = []
        const seen = new Set<string>()
        for (const item of raw) {
            if (out.length >= 12) break
            if (!item || typeof item !== 'object') continue
            const obj = item as Record<string, unknown>
            const relPath = typeof obj.path === 'string' ? obj.path.replace(/\\/g, '/').replace(/^\/+/, '').trim() : ''
            if (!relPath || relPath.includes('..') || seen.has(relPath)) continue
            seen.add(relPath)
            if (this.workspaceManager) {
                try {
                    const verified = this.workspaceManager.getFileMeta(assistantId, relPath)
                    out.push(verified)
                    continue
                } catch {
                    // Fall through to sanitized metadata if file was removed or virtual
                }
            }
            const fallbackName = relPath.split('/').pop() || 'file'
            const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 200) : fallbackName
            const sizeRaw = typeof obj.size === 'number' ? obj.size : Number(obj.size)
            const size = Number.isFinite(sizeRaw) && sizeRaw >= 0 ? Math.round(sizeRaw) : 0
            const mimeType =
                typeof obj.mimeType === 'string' && obj.mimeType.trim()
                    ? obj.mimeType.trim().slice(0, 128)
                    : 'application/octet-stream'
            out.push({ path: relPath, name, size, mimeType })
        }
        return out
    }

    handleProfileUpdated(profile: SyncedAiAssistantProfile) {
        if (!profile.enabled && this.generating) {
            this.stopGeneration()
        }
    }

    handleMessagesCleared() {
        this.stopGeneration()
        this.queuedMessages = []
        this.emitRuntimeState(true)
    }

    sendMessage(input: { text?: unknown; images?: unknown; files?: unknown }): {
        ok: boolean
        id?: string
        queued?: boolean
        steered?: boolean
        error?: string
    } {
        const profile = this.getProfile()
        const text = typeof input.text === 'string' ? input.text.trim() : ''
        const images = this.sanitizeImages(input.images)
        const files = this.sanitizeFiles(input.files, profile.assistantId)
        if (!text && images.length === 0 && files.length === 0) {
            return { ok: false, error: '消息内容为空' }
        }
        if (
            images.length === 0 &&
            files.length === 0 &&
            (text.toLowerCase() === '/new' || text === '/新对话' || text.toLowerCase() === '/clear')
        ) {
            if (this.generating) this.stopGeneration()
            const now = Date.now()
            const divider: SyncedAiAssistantMessage = {
                id: `ai_div_${now}`,
                assistantId: profile.assistantId,
                role: 'divider',
                content: '已开启新对话，以上消息不再作为上下文',
                reasoningSummary: '',
                toolTraces: [],
                jumpRefs: [],
                imagePreviews: [],
                fileAttachments: [],
                briefingTaskId: '',
                briefingTitle: '',
                modelLabel: '',
                inputTokens: 0,
                outputTokens: 0,
                contextUsedTokens: 0,
                contextLimitTokens: 0,
                tokensPerSecond: 0,
                createdAt: now,
                updatedAt: now,
                deleted: false,
            }
            this.syncManager.upsertMessage(divider)
            return { ok: true, id: divider.id }
        }

        const resolvedModel = this.configManager.resolveProfile('chat', profile.preferredModelId)
        if (!resolvedModel) {
            return { ok: false, error: '请先前往「设置 → AI」填写 API 信息' }
        }

        if (this.generating) {
            const pending: RuntimePendingFollowUp = {
                id: `ai_q_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
                text,
                images,
                files,
                createdAt: Date.now(),
            }
            if (profile.followUpMode === 'steer') {
                this.steerNow(text, images, files)
                return { ok: true, id: pending.id, steered: true }
            }
            this.queuedMessages.push(pending)
            this.emitRuntimeState(true)
            return { ok: true, id: pending.id, queued: true }
        }

        const userMsgId = this.dispatchTurn(text, images, files)
        return { ok: true, id: userMsgId }
    }

    handleQueueAction(input: { action?: unknown; id?: unknown }): { ok: boolean; error?: string } {
        const action = typeof input.action === 'string' ? input.action.trim() : ''
        const id = typeof input.id === 'string' ? input.id.trim() : ''
        if (action === 'remove') {
            this.queuedMessages = this.queuedMessages.filter((q) => q.id !== id)
            this.emitRuntimeState(true)
            return { ok: true }
        }
        if (action === 'clear') {
            this.queuedMessages = []
            this.emitRuntimeState(true)
            return { ok: true }
        }
        if (action === 'promote_steer') {
            const target = this.queuedMessages.find((q) => q.id === id)
            if (!target) return { ok: false, error: '队列中未找到该消息' }
            this.queuedMessages = this.queuedMessages.filter((q) => q.id !== id)
            this.steerNow(target.text, target.images, target.files)
            return { ok: true }
        }
        if (action === 'send_next') {
            if (this.generating) return { ok: true }
            const next = this.queuedMessages.shift()
            if (next) {
                this.dispatchTurn(next.text, next.images, next.files)
            } else {
                this.emitRuntimeState(true)
            }
            return { ok: true }
        }
        return { ok: false, error: '未知队列操作' }
    }

    stopGeneration(): { ok: boolean } {
        this.genSeq += 1
        this.activeAbort?.abort()
        this.activeAbort = null
        this.executingTools = false
        this.steerInbox = []

        const oldId = this.streamingMessageId
        const partialContent = this.streamingContent.trim()
        const oldTraces = this.toolTraces.map((t) => ({ ...t }))
        const oldModelLabel = this.streamingModelLabel
        const oldCreatedAt = this.streamingCreatedAt || Date.now()

        this.generating = false
        this.streamingMessageId = null
        this.streamingContent = ''
        this.streamingModelLabel = ''
        this.streamingCreatedAt = 0
        this.statusHint = ''
        this.toolTraces = []

        if (oldId && (partialContent || oldTraces.length > 0)) {
            const profile = this.getProfile()
            const now = Date.now()
            this.syncManager.upsertMessage({
                id: oldId,
                assistantId: profile.assistantId,
                role: 'assistant',
                content: partialContent || '（已停止生成）',
                reasoningSummary: '',
                toolTraces: oldTraces,
                jumpRefs: [],
                imagePreviews: [],
                fileAttachments: [],
                briefingTaskId: '',
                briefingTitle: '',
                modelLabel: oldModelLabel,
                inputTokens: 0,
                outputTokens: 0,
                contextUsedTokens: 0,
                contextLimitTokens: 0,
                tokensPerSecond: 0,
                createdAt: oldCreatedAt,
                updatedAt: now,
                deleted: false,
            })
        }
        this.emitRuntimeState(true)
        return { ok: true }
    }

    regenerateMessage(messageId: string): { ok: boolean; error?: string } {
        const cleanId = messageId.trim()
        const messages = this.getMessages()
        const target = messages.find((m) => m.id === cleanId)
        if (!target) return { ok: false, error: '未找到目标消息' }

        if (target.role === 'briefing') {
            const snap = this.syncManager.getSnapshot()
            const task = snap.briefingTasks.find((t) => t.id === target.briefingTaskId)
            if (!task) return { ok: false, error: '原定时简报任务已删除，无法重新生成' }
            return this.triggerBriefing(task.id, cleanId)
        }

        const idx = messages.findIndex((m) => m.id === cleanId && m.role === 'assistant')
        if (idx <= 0) return { ok: false, error: '无法定位对应的用户提问' }
        let userIdx = -1
        for (let i = idx - 1; i >= 0; i--) {
            if (messages[i].role === 'user') {
                userIdx = i
                break
            }
        }
        if (userIdx < 0) return { ok: false, error: '无法定位对应的用户提问' }
        const userMsg = messages[userIdx]
        const profile = this.getProfile()
        const resolvedModel = this.configManager.resolveProfile('chat', profile.preferredModelId)
        if (!resolvedModel) {
            return { ok: false, error: '请先前往「设置 → AI」填写 API 信息' }
        }

        const historyBeforeUser = messages.slice(0, userIdx)
        const images: LlmImageAttachment[] = userMsg.imagePreviews.map((p) => ({
            label: p.label,
            mimeType: p.mimeType,
            base64Data: p.base64Data,
            ...(p.width ? { width: p.width } : {}),
            ...(p.height ? { height: p.height } : {}),
        }))

        this.launchAgentRun({
            assistantMsgId: cleanId,
            assistantCreatedAt: target.createdAt,
            profile,
            modelConfig: resolvedModel.config,
            modelLabel: resolvedModel.name || resolvedModel.config.model,
            historyBeforeUser,
            userText:
                userMsg.content ||
                (userMsg.fileAttachments?.length
                    ? '请查看并处理我发送的文件，先说明内容概要或询问需要如何处理'
                    : '请仔细查看我发送的图片并描述或解答其中的内容。'),
            userImages: images,
            userFiles: userMsg.fileAttachments || [],
            initialHint: '正在重新生成…',
        })
        return { ok: true }
    }

    private steerNow(text: string, images: LlmImageAttachment[], files: SyncedAiFileAttachment[] = []) {
        if (!this.generating) {
            this.dispatchTurn(text, images, files)
            return
        }
        if (this.executingTools) {
            this.steerInbox.push({
                id: `ai_s_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
                text,
                images,
                files,
                createdAt: Date.now(),
            })
            this.statusHint = '已收到插话引导，当前工具完成后注入…'
            this.emitRuntimeState(true)
            return
        }

        // 正文流式输出或首包等待阶段：保留非空正文、丢弃空占位，立即开始新引导
        const oldId = this.streamingMessageId
        const partial = this.streamingContent.trim()
        const oldTraces = this.toolTraces.map((t) => ({ ...t }))
        const oldModel = this.streamingModelLabel
        const oldCreated = this.streamingCreatedAt || Date.now()

        this.genSeq += 1
        this.activeAbort?.abort()
        this.activeAbort = null
        this.executingTools = false
        this.steerInbox = []
        this.generating = false
        this.streamingMessageId = null
        this.streamingContent = ''
        this.toolTraces = []
        this.statusHint = ''

        if (oldId && partial) {
            const profile = this.getProfile()
            this.syncManager.upsertMessage({
                id: oldId,
                assistantId: profile.assistantId,
                role: 'assistant',
                content: partial,
                reasoningSummary: '',
                toolTraces: oldTraces,
                jumpRefs: [],
                imagePreviews: [],
                fileAttachments: [],
                briefingTaskId: '',
                briefingTitle: '',
                modelLabel: oldModel,
                inputTokens: 0,
                outputTokens: 0,
                contextUsedTokens: 0,
                contextLimitTokens: 0,
                tokensPerSecond: 0,
                createdAt: oldCreated,
                updatedAt: Date.now(),
                deleted: false,
            })
        }

        this.dispatchTurn(text, images, files)
    }

    private dispatchTurn(text: string, images: LlmImageAttachment[], files: SyncedAiFileAttachment[] = []): string {
        const profile = this.getProfile()
        const resolvedModel = this.configManager.resolveProfile('chat', profile.preferredModelId)
        if (!resolvedModel) {
            throw new Error('请先前往「设置 → AI」填写 API 信息')
        }
        const now = Date.now()
        const userMsgId = `ai_u_${now}_${Math.floor(Math.random() * 10000)}`
        const assistantMsgId = `ai_a_${now + 1}_${Math.floor(Math.random() * 10000)}`
        const historyBeforeUser = this.getMessages()

        const displayContent = text || ''
        const userMsg: SyncedAiAssistantMessage = {
            id: userMsgId,
            assistantId: profile.assistantId,
            role: 'user',
            content: displayContent,
            reasoningSummary: '',
            toolTraces: [],
            jumpRefs: [],
            imagePreviews: images.slice(0, 6).map((img) => ({
                label: img.label || '图片',
                mimeType: img.mimeType,
                base64Data: img.base64Data,
                ...(img.width ? { width: img.width } : {}),
                ...(img.height ? { height: img.height } : {}),
            })),
            fileAttachments: files.slice(0, 12),
            briefingTaskId: '',
            briefingTitle: '',
            modelLabel: '',
            inputTokens: 0,
            outputTokens: 0,
            contextUsedTokens: 0,
            contextLimitTokens: 0,
            tokensPerSecond: 0,
            createdAt: now,
            updatedAt: now,
            deleted: false,
        }
        this.syncManager.upsertMessage(userMsg)

        const promptText =
            text ||
            (files.length > 0
                ? '用户发送了文件，请先读取并查看这些文件，总结核心内容并询问用户希望如何整理或修改。'
                : '请仔细查看我发送的图片并描述或解答其中的内容。')

        this.launchAgentRun({
            assistantMsgId,
            assistantCreatedAt: now + 1,
            profile,
            modelConfig: resolvedModel.config,
            modelLabel: resolvedModel.name || resolvedModel.config.model,
            historyBeforeUser,
            userText: promptText,
            userImages: images,
            userFiles: files,
            initialHint: files.length > 0 ? '正在查看文件…' : images.length > 0 ? '正在查看图片…' : '正在思考…',
        })
        return userMsgId
    }

    private launchAgentRun(params: {
        assistantMsgId: string
        assistantCreatedAt: number
        profile: SyncedAiAssistantProfile
        modelConfig: SyncedAiModelConfig
        modelLabel: string
        historyBeforeUser: SyncedAiAssistantMessage[]
        userText: string
        userImages: LlmImageAttachment[]
        userFiles: SyncedAiFileAttachment[]
        initialHint: string
    }) {
        this.genSeq += 1
        const seq = this.genSeq
        this.activeAbort?.abort()
        const abort = new AbortController()
        this.activeAbort = abort

        this.generating = true
        this.executingTools = false
        this.steerInbox = []
        this.streamingMessageId = params.assistantMsgId
        this.streamingContent = ''
        this.streamingModelLabel = params.modelLabel
        this.streamingCreatedAt = params.assistantCreatedAt
        this.statusHint = params.initialHint
        this.toolTraces = []
        this.emitRuntimeState(true)

        const isCurrent = () => this.genSeq === seq

        void (async () => {
            try {
                const res = await this.runAgentLoop({
                    seq,
                    profile: params.profile,
                    modelConfig: params.modelConfig,
                    historyBeforeUser: params.historyBeforeUser,
                    userText: params.userText,
                    userImages: params.userImages,
                    userFiles: params.userFiles,
                    signal: abort.signal,
                    onSteerInjected: (steeredItems) => {
                        if (!isCurrent()) return
                        const baseNow = Date.now()
                        for (let i = 0; i < steeredItems.length; i++) {
                            const item = steeredItems[i]
                            const ts = baseNow + i
                            this.syncManager.upsertMessage({
                                id: `ai_u_steer_${ts}_${Math.floor(Math.random() * 10000)}`,
                                assistantId: params.profile.assistantId,
                                role: 'user',
                                content: item.text || '',
                                reasoningSummary: '',
                                toolTraces: [],
                                jumpRefs: [],
                                imagePreviews: item.images.slice(0, 6).map((img) => ({
                                    label: img.label || '图片',
                                    mimeType: img.mimeType,
                                    base64Data: img.base64Data,
                                    ...(img.width ? { width: img.width } : {}),
                                    ...(img.height ? { height: img.height } : {}),
                                })),
                                fileAttachments: item.files.slice(0, 12),
                                briefingTaskId: '',
                                briefingTitle: '',
                                modelLabel: '',
                                inputTokens: 0,
                                outputTokens: 0,
                                contextUsedTokens: 0,
                                contextLimitTokens: 0,
                                tokensPerSecond: 0,
                                createdAt: ts,
                                updatedAt: ts,
                                deleted: false,
                            })
                        }
                        this.streamingCreatedAt = baseNow + steeredItems.length + 1
                        this.statusHint = '已吸收插话引导，继续思考…'
                        this.emitRuntimeState(true)
                    },
                })

                if (!isCurrent()) return
                const finishNow = Date.now()
                const finalMsg: SyncedAiAssistantMessage = {
                    id: params.assistantMsgId,
                    assistantId: params.profile.assistantId,
                    role: 'assistant',
                    content: res.text,
                    reasoningSummary: res.reasoningText,
                    toolTraces: res.toolTraces,
                    jumpRefs: res.jumpRefs,
                    imagePreviews: [],
                    fileAttachments: res.fileAttachments,
                    briefingTaskId: '',
                    briefingTitle: '',
                    modelLabel: params.modelLabel,
                    inputTokens: res.inputTokens,
                    outputTokens: res.outputTokens,
                    contextUsedTokens: res.contextUsedTokens,
                    contextLimitTokens: res.contextLimitTokens,
                    tokensPerSecond: res.tokensPerSecond,
                    createdAt: this.streamingCreatedAt || params.assistantCreatedAt,
                    updatedAt: finishNow,
                    deleted: false,
                }
                this.syncManager.upsertMessage(finalMsg)
                this.finishRunAndMaybeDrainQueue(seq, finalMsg)
            } catch (error) {
                if (!isCurrent() || abort.signal.aborted) return
                const rawErrText =
                    error instanceof Error && error.message ? error.message : '生成失败，请检查 AI 模型配置'
                const hadImages =
                    params.userImages.length > 0 ||
                    params.historyBeforeUser.some((m) => !m.deleted && m.imagePreviews.length > 0)
                const looksLikeVisionReject =
                    hadImages &&
                    (/HTTP\s*(400|422)/i.test(rawErrText) ||
                        /image|vision|multimodal|media_type|image_url/i.test(rawErrText))
                const errText = looksLikeVisionReject
                    ? `${rawErrText}\n\n> 提示：当前对话包含图片，所选模型可能不支持视觉看图，可在助手设置中切换支持多模态看图的模型（如 GPT-4o / Claude / Gemini / Qwen-VL 等）。`
                    : rawErrText
                const finishNow = Date.now()
                const errMsg: SyncedAiAssistantMessage = {
                    id: params.assistantMsgId,
                    assistantId: params.profile.assistantId,
                    role: 'assistant',
                    content: `⚠️ 回复失败：${errText}`,
                    reasoningSummary: '',
                    toolTraces: this.toolTraces.map((t) => ({ ...t })),
                    jumpRefs: [],
                    imagePreviews: [],
                    fileAttachments: [],
                    briefingTaskId: '',
                    briefingTitle: '',
                    modelLabel: params.modelLabel,
                    inputTokens: 0,
                    outputTokens: 0,
                    contextUsedTokens: 0,
                    contextLimitTokens: 0,
                    tokensPerSecond: 0,
                    createdAt: this.streamingCreatedAt || params.assistantCreatedAt,
                    updatedAt: finishNow,
                    deleted: false,
                }
                this.syncManager.upsertMessage(errMsg)
                this.finishRunAndMaybeDrainQueue(seq, errMsg)
            }
        })()
    }

    private finishRunAndMaybeDrainQueue(seq: number, _finalMsg: SyncedAiAssistantMessage) {
        if (this.genSeq !== seq) return
        this.activeAbort = null
        this.executingTools = false
        this.generating = false
        this.streamingMessageId = null
        this.streamingContent = ''
        this.streamingModelLabel = ''
        this.streamingCreatedAt = 0
        this.statusHint = ''
        this.toolTraces = []
        this.steerInbox = []
        this.emitRuntimeState(true)

        const profile = this.getProfile()
        if (profile.enabled && this.queuedMessages.length > 0) {
            const next = this.queuedMessages.shift()!
            try {
                this.dispatchTurn(next.text, next.images, next.files)
            } catch {
                this.emitRuntimeState(true)
            }
        }
    }

    private drainSteerInbox(): RuntimePendingFollowUp[] {
        if (this.steerInbox.length === 0) return []
        const items = this.steerInbox
        this.steerInbox = []
        return items
    }

    private async runAgentLoop(params: {
        seq: number
        profile: SyncedAiAssistantProfile
        modelConfig: SyncedAiModelConfig
        historyBeforeUser: SyncedAiAssistantMessage[]
        userText: string
        userImages: LlmImageAttachment[]
        userFiles: SyncedAiFileAttachment[]
        signal: AbortSignal
        onSteerInjected: (items: RuntimePendingFollowUp[]) => void
    }): Promise<{
        text: string
        reasoningText: string
        toolTraces: SyncedAiToolTrace[]
        jumpRefs: SyncedAiJumpRef[]
        fileAttachments: SyncedAiFileAttachment[]
        inputTokens: number
        outputTokens: number
        contextUsedTokens: number
        contextLimitTokens: number
        tokensPerSecond: number
    }> {
        const { seq, profile, modelConfig, signal } = params
        const isCurrent = () => this.genSeq === seq && !signal.aborted
        const storage = this.handlers?.getStorage() || null
        const hasWorkspace = Boolean(this.workspaceManager)
        const fullAiConfig = this.configManager.getConfig()
        const hasWebSearchConfigured = isWebSearchAvailable(fullAiConfig, profile.preferredModelId)
        const enabledTools = buildEnabledTools(profile, {
            hasStorage: Boolean(storage),
            hasWorkspace,
            hasWebSearch: hasWebSearchConfigured,
        })
        const hasChatTools =
            Boolean(storage) &&
            (profile.allowListChatsTool ||
                profile.allowReadMessagesTool ||
                profile.allowSearchHistoryTool ||
                profile.allowSummarizeTool)
        const hasWorkspaceTools = hasWorkspace && profile.allowWorkspaceFilesTool
        const hasWorkspaceShellTool = hasWorkspaceTools && profile.allowWorkspaceShellTool
        const hasWebSearchTool = hasWebSearchConfigured && profile.allowWebSearchTool
        const nowMs = Date.now()
        const systemPrompt = buildAgentSystemPrompt(
            profile,
            { hasChatTools, hasWorkspaceTools, hasWorkspaceShellTool, hasWebSearchTool },
            nowMs,
        )
        const systemTokens = estimateTextTokens(systemPrompt)
        const turns = buildContextTurns(
            params.historyBeforeUser,
            profile.maxContextTokens,
            params.userText,
            params.userImages,
            params.userFiles,
            systemTokens,
        )

        const allTraces: SyncedAiToolTrace[] = []
        const knownJumpRefs = new Map<string, SyncedAiJumpRef>()
        const sentFiles: SyncedAiFileAttachment[] = []
        let reasoningAcc = ''
        let toolsAllowed = enabledTools.length > 0
        let finalText = ''
        let totalIn = 0
        let totalOut = 0
        let lastIn = 0
        let lastOut = 0
        let lastGenMs = 0
        let lastTotalMs = 0

        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
            const preSteer = this.drainSteerInbox()
            if (preSteer.length > 0) {
                params.onSteerInjected(preSteer)
                for (const item of preSteer) {
                    const fallback =
                        item.files.length > 0 ? '请查看我补充发送的文件并继续处理' : '请分析我补充发送的图片'
                    turns.push({
                        role: 'user',
                        text: appendFilesContext(item.text || fallback, item.files),
                        images: item.images,
                    })
                }
            }

            this.executingTools = false
            const activeTools = toolsAllowed ? enabledTools : []
            let roundText = ''
            let output: LlmAgentTurnResult
            try {
                output = await this.llmRunner({
                    config: modelConfig,
                    systemPrompt,
                    turns,
                    tools: activeTools,
                    temperature: profile.temperature,
                    maxTokens: null,
                    signal,
                    onDelta: (delta) => {
                        if (!isCurrent()) return
                        roundText += delta
                        this.streamingContent = roundText
                        this.statusHint = roundText.trim() ? '正在回复…' : '正在整理结果…'
                        this.emitRuntimeState(false)
                    },
                    onReasoningDelta: (rDelta) => {
                        if (!isCurrent()) return
                        if (reasoningAcc.length < 8000) reasoningAcc += rDelta
                        if (!this.streamingContent && (this.statusHint === '正在思考…' || !this.statusHint)) {
                            this.statusHint = '正在深度思考…'
                            this.emitRuntimeState(false)
                        }
                    },
                    onRetry: (info) => {
                        if (!isCurrent()) return
                        roundText = ''
                        this.streamingContent = ''
                        this.statusHint = `${info.reason}，正在自动重试（第 ${info.attempt}/${info.maxAttempts} 次）…`
                        this.emitRuntimeState(true)
                    },
                })
            } catch (err) {
                if (err instanceof AiToolsUnsupportedError && toolsAllowed) {
                    toolsAllowed = false
                    continue
                }
                throw err
            }

            const roundIn =
                output.inputTokens > 0
                    ? output.inputTokens
                    : systemTokens + turns.reduce((acc, t) => acc + estimateTurnTokens(t), 0)
            const roundOut =
                output.outputTokens > 0
                    ? output.outputTokens
                    : estimateTextTokens(output.text) +
                      estimateTextTokens(output.reasoningText) +
                      output.toolCalls.reduce(
                          (acc, tc) => acc + estimateTextTokens(tc.name) + estimateTextTokens(tc.argumentsJson) + 12,
                          0,
                      )
            totalIn += roundIn
            totalOut += roundOut
            lastIn = roundIn
            lastOut = roundOut
            lastGenMs = output.generationDurationMs
            lastTotalMs = output.durationMs

            if (output.toolCalls.length === 0 || (!storage && !this.workspaceManager)) {
                const candidateText = output.text || roundText.trim()
                const tailSteer = this.drainSteerInbox()
                if (tailSteer.length > 0 && round < MAX_TOOL_ROUNDS - 1) {
                    if (candidateText) turns.push({ role: 'assistant', text: candidateText })
                    params.onSteerInjected(tailSteer)
                    for (const item of tailSteer) {
                        const fallback =
                            item.files.length > 0 ? '请查看我补充发送的文件并继续处理' : '请分析我补充发送的图片'
                        turns.push({
                            role: 'user',
                            text: appendFilesContext(item.text || fallback, item.files),
                            images: item.images,
                        })
                    }
                    this.streamingContent = ''
                    this.emitRuntimeState(true)
                    continue
                }
                finalText = candidateText
                break
            }

            turns.push({ role: 'assistant', text: output.text, toolCalls: output.toolCalls })
            if (roundText) {
                this.streamingContent = ''
            }
            this.executingTools = true

            const excluded = new Set(profile.excludedRoomIds)
            const roundToolImages: LlmImageAttachment[] = []
            for (const call of output.toolCalls) {
                if (!isCurrent()) break
                const trace: SyncedAiToolTrace = {
                    id: `trace_${allTraces.length + 1}_${call.id.slice(0, 16)}`,
                    toolName: call.name,
                    label: describeToolCall(call.name, call.argumentsJson),
                    status: 'running',
                    summary: '正在执行…',
                    durationMs: 0,
                }
                allTraces.push(trace)
                this.toolTraces = allTraces.map((t) => ({ ...t }))
                this.statusHint = `正在${trace.label}…`
                this.emitRuntimeState(true)

                const t0 = Date.now()
                try {
                    const outcome = await this.executeToolCall({
                        call,
                        profile,
                        modelConfig,
                        userQuestion: params.userText,
                        storage,
                        excludedRoomIds: excluded,
                        knownJumpRefs,
                        sentFiles,
                        signal,
                    })
                    trace.status = 'done'
                    trace.summary = outcome.shortSummary
                    trace.durationMs = Math.max(1, Date.now() - t0)
                    turns.push({
                        role: 'tool',
                        text: outcome.payloadJson,
                        toolCallId: call.id,
                        toolName: call.name,
                    })
                    if (outcome.attachedImages && outcome.attachedImages.length > 0) {
                        for (const img of outcome.attachedImages) {
                            if (roundToolImages.length >= 4) break
                            roundToolImages.push(img)
                        }
                    }
                } catch (err) {
                    if (signal.aborted) throw err
                    const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 180)
                    trace.status = 'error'
                    trace.summary = errMsg
                    trace.durationMs = Math.max(1, Date.now() - t0)
                    turns.push({
                        role: 'tool',
                        text: JSON.stringify({ error: errMsg }),
                        toolCallId: call.id,
                        toolName: call.name,
                    })
                }
                this.toolTraces = allTraces.map((t) => ({ ...t }))
                this.emitRuntimeState(true)
            }

            if (roundToolImages.length > 0) {
                turns.push({
                    role: 'user',
                    text: '[系统附带：以上工具调用获取到的图片画面，请直接结合图片内容回答用户]',
                    images: roundToolImages,
                })
            }

            const midSteer = this.drainSteerInbox()
            if (midSteer.length > 0) {
                params.onSteerInjected(midSteer)
                for (const item of midSteer) {
                    const fallback =
                        item.files.length > 0 ? '请查看我补充发送的文件并继续处理' : '请分析我补充发送的图片'
                    turns.push({
                        role: 'user',
                        text: appendFilesContext(item.text || fallback, item.files),
                        images: item.images,
                    })
                }
            }
            this.executingTools = false
        }

        if (!finalText) {
            let wrapText = ''
            const wrapOut = await this.llmRunner({
                config: modelConfig,
                systemPrompt,
                turns: [...turns, { role: 'user', text: '请基于以上已获取的工具结果，直接给出清晰完整的最终回答。' }],
                tools: [],
                temperature: profile.temperature,
                maxTokens: null,
                signal,
                onDelta: (delta) => {
                    if (!isCurrent()) return
                    wrapText += delta
                    this.streamingContent = wrapText
                    this.statusHint = '正在整理最终回复…'
                    this.emitRuntimeState(false)
                },
                onRetry: (info) => {
                    if (!isCurrent()) return
                    wrapText = ''
                    this.streamingContent = ''
                    this.statusHint = `${info.reason}，正在自动重试（第 ${info.attempt}/${info.maxAttempts} 次）…`
                    this.emitRuntimeState(true)
                },
            })
            finalText = wrapOut.text || wrapText.trim()
            const wIn =
                wrapOut.inputTokens > 0
                    ? wrapOut.inputTokens
                    : systemTokens + turns.reduce((acc, t) => acc + estimateTurnTokens(t), 0) + 24
            const wOut = wrapOut.outputTokens > 0 ? wrapOut.outputTokens : estimateTextTokens(finalText)
            totalIn += wIn
            totalOut += wOut
            lastIn = wIn
            lastOut = wOut
            lastGenMs = wrapOut.generationDurationMs
            lastTotalMs = wrapOut.durationMs
        }

        const speedMs = lastGenMs >= 80 ? lastGenMs : lastTotalMs
        const tps =
            lastOut > 0 && speedMs > 0
                ? Math.round(Math.min(9999, Math.max(0.1, lastOut / (speedMs / 1000))) * 10) / 10
                : 0
        const jumpRefs = extractJumpRefsFromMarkdown(finalText, knownJumpRefs)

        return {
            text: finalText,
            reasoningText: reasoningAcc.trim(),
            toolTraces: allTraces,
            jumpRefs,
            fileAttachments: sentFiles,
            inputTokens: totalIn,
            outputTokens: totalOut,
            contextUsedTokens: Math.max(0, lastIn + lastOut),
            contextLimitTokens: profile.maxContextTokens,
            tokensPerSecond: tps,
        }
    }

    private async executeToolCall(params: {
        call: LlmToolCall
        profile: SyncedAiAssistantProfile
        modelConfig: SyncedAiModelConfig
        userQuestion?: string
        storage: StorageProvider | null
        excludedRoomIds: Set<number>
        knownJumpRefs: Map<string, SyncedAiJumpRef>
        sentFiles: SyncedAiFileAttachment[]
        signal: AbortSignal
    }): Promise<{ shortSummary: string; payloadJson: string; attachedImages?: LlmImageAttachment[] }> {
        const { call, profile, storage, excludedRoomIds, knownJumpRefs, sentFiles, signal } = params
        let args: Record<string, unknown> = {}
        try {
            args = JSON.parse(call.argumentsJson || '{}')
        } catch {
            args = {}
        }

        // =====================================================================
        // 联网搜索与网页阅读技能（BYOK：v1/tools/search、v1/tools/fetch 等）
        // =====================================================================
        if (call.name === 'web_search' || call.name === 'web_fetch') {
            if (!profile.allowWebSearchTool) {
                throw new Error('用户已关闭 AI 助手的「联网搜索与网页抓取」权限')
            }
            const cfg = this.configManager.getConfig()
            if (!cfg.webSearch.enabled) {
                throw new Error('尚未开启联网搜索技能，请前往「设置 → AI → 联网搜索技能」启用')
            }
            const activeChatProfile = this.configManager.resolveProfile('chat', profile.preferredModelId)
            const activeChatProviderId = activeChatProfile?.providerId || ''

            if (call.name === 'web_search') {
                const query = typeof args.query === 'string' ? args.query.trim() : ''
                if (!query) throw new Error('缺少必需参数 query')
                const count = typeof args.count === 'number' && Number.isFinite(args.count) ? args.count : undefined
                const needContent = typeof args.need_content === 'boolean' ? args.need_content : undefined
                const res = await executeWebSearch({
                    webSearch: cfg.webSearch,
                    providers: cfg.providers,
                    activeChatProviderId,
                    query,
                    oriQuestion: params.userQuestion,
                    count,
                    needContent,
                    signal,
                })
                return {
                    shortSummary: `命中 ${res.results.length} 条网页结果`,
                    payloadJson: JSON.stringify({
                        ok: true,
                        query: res.query,
                        resultCount: res.results.length,
                        results: res.results,
                    }),
                }
            }

            if (call.name === 'web_fetch') {
                const url = typeof args.url === 'string' ? args.url.trim() : ''
                if (!url) throw new Error('缺少必需参数 url')
                const res = await executeWebFetch({
                    webSearch: cfg.webSearch,
                    providers: cfg.providers,
                    activeChatProviderId,
                    url,
                    signal,
                })
                const lenLabel =
                    res.content.length >= 1000
                        ? `${(res.content.length / 1000).toFixed(1)}K 字`
                        : `${res.content.length} 字`
                return {
                    shortSummary: res.title
                        ? `已读取「${res.title.slice(0, 22)}」（${lenLabel}）`
                        : `已读取网页（${lenLabel}）`,
                    payloadJson: JSON.stringify({
                        ok: true,
                        url: res.url,
                        title: res.title,
                        via: res.via,
                        truncated: res.truncated,
                        content: res.content,
                    }),
                }
            }
        }

        // =====================================================================
        // 沙盒工作区文件工具（不依赖 QQ 存储，跨端共享）
        // =====================================================================
        if (call.name.startsWith('workspace_')) {
            if (!profile.allowWorkspaceFilesTool) {
                throw new Error('用户已关闭「工作区文件读写」工具权限')
            }
            const ws = this.workspaceManager
            if (!ws) {
                throw new Error('服务端助手工作区尚未初始化')
            }
            const aid = profile.assistantId

            if (call.name === 'workspace_list_files') {
                const dir = typeof args.dir === 'string' ? args.dir.trim() : ''
                const summary = ws.listFiles(aid, dir)
                return {
                    shortSummary: `工作区共 ${summary.totalFiles} 个文件（${formatByteSizeShort(summary.totalBytes)}）`,
                    payloadJson: JSON.stringify(summary),
                }
            }

            if (call.name === 'workspace_read_file') {
                const relPath = typeof args.path === 'string' ? args.path.trim() : ''
                if (!relPath) throw new Error('缺少必需参数 path')
                const startLine = typeof args.start_line === 'number' ? args.start_line : undefined
                const endLine = typeof args.end_line === 'number' ? args.end_line : undefined
                const sheet = typeof args.sheet === 'string' ? args.sheet.trim() : undefined
                const zipEntry = typeof args.zip_entry === 'string' ? args.zip_entry.trim() : undefined
                const res = await ws.readFile(aid, relPath, { startLine, endLine, sheet, zipEntry })
                const lineDesc =
                    res.totalLines > 0
                        ? `第 ${res.startLine}-${res.endLine}/${res.totalLines} 行`
                        : formatByteSizeShort(res.size)
                return {
                    shortSummary: `已读取「${res.name}」（${lineDesc}）`,
                    payloadJson: JSON.stringify(res),
                }
            }

            if (call.name === 'workspace_search_files') {
                const query = typeof args.query === 'string' ? args.query.trim() : ''
                if (!query) throw new Error('缺少必需参数 query')
                const dir = typeof args.dir === 'string' ? args.dir.trim() : ''
                const isRegex = args.regex === true
                const limit = typeof args.limit === 'number' ? args.limit : 30
                const hits = await ws.searchFiles(aid, query, { dir, isRegex, limit })
                return {
                    shortSummary: `工作区命中 ${hits.length} 处匹配`,
                    payloadJson: JSON.stringify({ query, hitCount: hits.length, hits }),
                }
            }

            if (call.name === 'workspace_write_file') {
                const relPath = typeof args.path === 'string' ? args.path.trim() : ''
                const content = typeof args.content === 'string' ? args.content : ''
                if (!relPath) throw new Error('缺少必需参数 path')
                const encoding = typeof args.encoding === 'string' ? args.encoding.trim() : 'utf-8'
                const overwrite = args.overwrite !== false
                const meta = await ws.writeFile(aid, relPath, content, { encoding, overwrite })
                return {
                    shortSummary: `已写入「${meta.name}」（${formatByteSizeShort(meta.size)}）`,
                    payloadJson: JSON.stringify({ ok: true, file: meta }),
                }
            }

            if (call.name === 'workspace_edit_file') {
                const relPath = typeof args.path === 'string' ? args.path.trim() : ''
                const oldText = typeof args.old_text === 'string' ? args.old_text : ''
                const newText = typeof args.new_text === 'string' ? args.new_text : ''
                const replaceAll = args.replace_all === true
                if (!relPath) throw new Error('缺少必需参数 path')
                const res = ws.editTextFile(aid, relPath, oldText, newText, replaceAll)
                return {
                    shortSummary: `已编辑「${res.file.name}」（替换 ${res.replacements} 处）`,
                    payloadJson: JSON.stringify({ ok: true, ...res }),
                }
            }

            if (call.name === 'workspace_manage_files') {
                const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : ''
                const relPath = typeof args.path === 'string' ? args.path.trim() : ''
                if (!relPath) throw new Error('缺少必需参数 path')
                if (action === 'mkdir') {
                    const res = ws.mkdir(aid, relPath)
                    return {
                        shortSummary: `已创建目录「${res.path}」`,
                        payloadJson: JSON.stringify({ ok: true, ...res }),
                    }
                }
                if (action === 'move') {
                    const targetPath = typeof args.target_path === 'string' ? args.target_path.trim() : ''
                    if (!targetPath) throw new Error('move 操作需要提供 target_path')
                    const res = ws.moveOrRename(aid, relPath, targetPath)
                    return {
                        shortSummary: `已移动至「${res.to}」`,
                        payloadJson: JSON.stringify({ ok: true, ...res }),
                    }
                }
                if (action === 'copy') {
                    const targetPath = typeof args.target_path === 'string' ? args.target_path.trim() : ''
                    if (!targetPath) throw new Error('copy 操作需要提供 target_path')
                    const res = ws.copyEntry(aid, relPath, targetPath)
                    return {
                        shortSummary: `已复制至「${res.to}」`,
                        payloadJson: JSON.stringify({ ok: true, ...res }),
                    }
                }
                if (action === 'delete') {
                    const res = ws.deleteEntry(aid, relPath)
                    return {
                        shortSummary: `已删除「${res.deleted}」`,
                        payloadJson: JSON.stringify({ ok: true, ...res }),
                    }
                }
                if (action === 'zip') {
                    const sourcePaths = Array.isArray(args.source_paths)
                        ? args.source_paths.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
                        : []
                    if (sourcePaths.length === 0) throw new Error('zip 操作需要提供 source_paths 列表')
                    const file = await ws.packZip(aid, relPath, sourcePaths)
                    return {
                        shortSummary: `已打包「${file.name}」（${formatByteSizeShort(file.size)}）`,
                        payloadJson: JSON.stringify({ ok: true, file }),
                    }
                }
                throw new Error(`不支持的 workspace_manage_files action：${action}`)
            }

            if (call.name === 'workspace_send_file') {
                const relPath = typeof args.path === 'string' ? args.path.trim() : ''
                if (!relPath) throw new Error('缺少必需参数 path')
                const meta = ws.getFileMeta(aid, relPath)
                if (sentFiles.length < 12 && !sentFiles.some((f) => f.path === meta.path)) {
                    sentFiles.push(meta)
                }
                return {
                    shortSummary: `已附带文件「${meta.name}」（${formatByteSizeShort(meta.size)}）`,
                    payloadJson: JSON.stringify({
                        ok: true,
                        attached: true,
                        file: meta,
                        caption: typeof args.caption === 'string' ? args.caption.trim() : '',
                    }),
                }
            }

            if (call.name === 'workspace_view_image') {
                const relPath = typeof args.path === 'string' ? args.path.trim() : ''
                if (!relPath) throw new Error('缺少必需参数 path')
                const zipEntry = typeof args.zip_entry === 'string' ? args.zip_entry.trim() : undefined
                const img = await ws.readImageForVision(aid, relPath, zipEntry)
                return {
                    shortSummary: `已加载工作区图片「${img.name}」（${formatByteSizeShort(img.size)}）`,
                    payloadJson: JSON.stringify({
                        ok: true,
                        path: img.path,
                        name: img.name,
                        mimeType: img.mimeType,
                        size: img.size,
                        note: '图片画面已附加在随后的消息中，可直接进行视觉分析。',
                    }),
                    attachedImages: [
                        {
                            label: `[工作区图片: ${img.path}]`,
                            mimeType: img.mimeType,
                            base64Data: img.base64Data,
                        },
                    ],
                }
            }

            if (call.name === 'workspace_exec') {
                if (!profile.allowWorkspaceShellTool) {
                    throw new Error('用户未开启 AI 助手的「工作区终端执行（Bash）」权限')
                }
                const command = typeof args.command === 'string' ? args.command.trim() : ''
                if (!command) throw new Error('缺少必需参数 command')
                const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : ''
                const timeoutSec =
                    typeof args.timeout_sec === 'number' && Number.isFinite(args.timeout_sec)
                        ? args.timeout_sec
                        : undefined
                const terminal = getAiWorkspaceTerminal(ws)
                const rec = await terminal.exec({
                    assistantId: aid,
                    command,
                    cwd,
                    timeoutMs: timeoutSec ? timeoutSec * 1000 : undefined,
                    source: 'assistant',
                })
                const singleLineCmd = command.replace(/\s+/g, ' ').slice(0, 48)
                const statusTag =
                    rec.status === 'timeout'
                        ? '超时终止'
                        : rec.status === 'killed'
                          ? '已中止'
                          : `exit ${rec.exitCode ?? -1}`
                return {
                    shortSummary: `$ ${singleLineCmd} · ${statusTag}`,
                    payloadJson: JSON.stringify({
                        ok: rec.status === 'done',
                        status: rec.status,
                        shell: rec.shell,
                        cwd: rec.cwd || '.',
                        exitCode: rec.exitCode,
                        durationMs: rec.durationMs,
                        truncated: rec.truncated,
                        stdout: rec.stdout,
                        stderr: rec.stderr,
                    }),
                }
            }

            throw new Error(`未知工作区工具：${call.name}`)
        }

        if (!storage) {
            throw new Error('Bifröst 聊天记录存储尚未就绪')
        }

        const allRooms = ((await storage.getAllRooms()) || []).filter(
            (r) => !excludedRoomIds.has(r.roomId) && r.roomId !== PRIMARY_AI_ASSISTANT_ROOM_ID,
        )
        const roomById = new Map<number, Room>(allRooms.map((r) => [r.roomId, r]))
        const resolveTargetRoom = (): Room | null => {
            const rid = Number(args.room_id || 0)
            if (Number.isSafeInteger(rid) && rid !== 0) {
                if (excludedRoomIds.has(rid)) throw new Error('该会话已在隐私排除列表中，禁止助手访问')
                return roomById.get(rid) || null
            }
            const nameQ = typeof args.room_name === 'string' ? args.room_name.trim().toLowerCase() : ''
            if (!nameQ) return null
            return (
                allRooms.find((r) => (r.roomName || '').toLowerCase() === nameQ) ||
                allRooms.find((r) => (r.roomName || '').toLowerCase().includes(nameQ)) ||
                null
            )
        }

        if (call.name === 'list_chats') {
            if (!profile.allowListChatsTool) throw new Error('用户已关闭「查看会话列表」工具权限')
            const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
            const onlyUnread = args.only_unread === true
            const limit = Math.min(80, Math.max(1, Math.round(Number(args.limit || 30))))
            const filtered = allRooms
                .filter(
                    (r) =>
                        (!onlyUnread || Number(r.unreadCount || 0) > 0) &&
                        (!q || (r.roomName || '').toLowerCase().includes(q)),
                )
                .sort((a, b) => toEpochMs(b.utime) - toEpochMs(a.utime))
                .slice(0, limit)
            const chats = filtered.map((r) => ({
                roomId: r.roomId,
                roomName: r.roomName,
                type: r.roomId < 0 ? 'group' : 'private',
                unreadCount: Number(r.unreadCount || 0),
                pinned: Number(r.index || 0) > 0,
                lastActive: toEpochMs(r.utime) ? formatShortTime(toEpochMs(r.utime)) : '',
                lastPreview: (r.lastMessage?.content || '').slice(0, 60),
            }))
            return {
                shortSummary: `找到 ${chats.length} 个会话`,
                payloadJson: JSON.stringify({ totalVisible: allRooms.length, chats }),
            }
        }

        if (call.name === 'get_chat_messages') {
            if (!profile.allowReadMessagesTool) throw new Error('用户已关闭「读取聊天记录」工具权限')
            const target = resolveTargetRoom()
            if (!target) throw new Error('未找到匹配的会话，请先调用 list_chats 确认 room_id')
            const timeRange = typeof args.time_range === 'string' ? args.time_range.trim().toLowerCase() : 'recent'
            const limit = Math.min(160, Math.max(10, Math.round(Number(args.limit || 60))))
            const nowMs = Date.now()
            let startMs: number | undefined = undefined
            if (timeRange === 'today') startMs = computeRangeStartMs('TODAY', nowMs)
            else if (timeRange === 'last_12h') startMs = nowMs - 12 * 3600 * 1000
            else if (timeRange === 'last_24h') startMs = nowMs - 24 * 3600 * 1000
            else if (timeRange === 'last_7d') startMs = nowMs - 7 * 24 * 3600 * 1000

            const msgs = (await loadMessagesInTimeWindow(storage, target.roomId, startMs, nowMs, limit)).slice(-limit)
            const serialized = msgs.map((m) => {
                const msgId = String(m._id)
                const t = toEpochMs(m.time)
                const snippet = formatMessageSnippet(m).slice(0, 260)
                const jumpUrl = buildJumpUrl(target.roomId, msgId)
                knownJumpRefs.set(`${target.roomId}:${msgId}`, {
                    roomId: target.roomId,
                    roomName: target.roomName,
                    messageId: msgId,
                    label: `${target.roomName} · ${m.username || ''}`,
                    preview: snippet.slice(0, 80),
                })
                const msgFiles = Array.isArray(m.files) ? m.files : m.file ? [m.file] : []
                const imgCount = msgFiles.filter(
                    (f) =>
                        f &&
                        (f.type || '').toLowerCase().startsWith('image') &&
                        !f.isFace &&
                        /^https?:\/\//i.test((f.url || '').trim()),
                ).length
                return {
                    messageId: msgId,
                    sender: m.username || String(m.senderId || ''),
                    time: t ? formatShortTime(t) : '',
                    content: snippet,
                    ...(imgCount > 0 ? { imageCount: imgCount } : {}),
                    jumpUrl,
                }
            })
            return {
                shortSummary: `已读取「${target.roomName}」${serialized.length} 条消息`,
                payloadJson: JSON.stringify({
                    roomId: target.roomId,
                    roomName: target.roomName,
                    count: serialized.length,
                    messages: serialized,
                }),
            }
        }

        if (call.name === 'summarize_chat') {
            if (!profile.allowSummarizeTool) throw new Error('用户已关闭「消息总结」工具权限')
            const target = resolveTargetRoom()
            if (!target) throw new Error('未找到匹配的会话，请先调用 list_chats 确认 room_id')
            const rangeRaw = typeof args.time_range === 'string' ? args.time_range.trim().toLowerCase() : 'last_24h'
            const range: SummaryRangeWire =
                rangeRaw === 'unread'
                    ? 'FROM_UNREAD'
                    : rangeRaw === 'today'
                      ? 'TODAY'
                      : rangeRaw === 'this_week'
                        ? 'THIS_WEEK'
                        : 'LAST_24_HOURS'
            const detail: SummaryDetailWire =
                typeof args.detail_level === 'string' && args.detail_level.trim().toLowerCase() === 'detailed'
                    ? 'detailed'
                    : 'concise'
            const focus = typeof args.focus === 'string' ? args.focus.trim() : ''
            const summaryModel = this.configManager.resolveProfile('summary')?.config || params.modelConfig

            const fallbackUnread =
                range === 'FROM_UNREAD' && Number(target.unreadCount || 0) <= 0
                    ? this.getRecentUnreadSnapshot(target.roomId)
                    : null
            const loaded = await loadMessagesForSummaryRange({
                storage,
                room: target,
                range,
                unreadCount: fallbackUnread?.unreadCount,
                unreadAnchorMessageId: fallbackUnread?.anchorMessageId,
            })
            const prepared = prepareSummaryTranscript(target, loaded.messages)
            if (prepared.refs.length === 0) {
                return {
                    shortSummary: `「${target.roomName}」该时段暂无消息`,
                    payloadJson: JSON.stringify({
                        roomId: target.roomId,
                        roomName: target.roomName,
                        messageCount: 0,
                        summary: '该时段暂无可总结消息',
                    }),
                }
            }
            const sumRes = await runServerRoomSummary({
                modelConfig: summaryModel,
                room: target,
                prepared,
                detailLevel: detail,
                includeImages: args.include_images === true,
                focusHint: focus,
                signal,
            })
            const linkedMd = sumRes.markdown.replace(/\[#(\d+)]/g, (orig, numStr) => {
                const ref = prepared.refByIndex.get(Number(numStr))
                if (!ref) return orig
                const url = buildJumpUrl(target.roomId, ref.messageId)
                knownJumpRefs.set(`${target.roomId}:${ref.messageId}`, {
                    roomId: target.roomId,
                    roomName: target.roomName,
                    messageId: ref.messageId,
                    label: `${target.roomName} · ${ref.senderName}`,
                    preview: ref.snippet.slice(0, 80),
                })
                return `[${ref.senderName}](${url})`
            })
            return {
                shortSummary: `已总结「${target.roomName}」(${prepared.refs.length} 条)`,
                payloadJson: JSON.stringify({
                    roomId: target.roomId,
                    roomName: target.roomName,
                    messageCount: prepared.refs.length,
                    timeSpan: prepared.timeSpanLabel,
                    summaryMarkdown: linkedMd,
                }),
            }
        }

        if (call.name === 'search_chat_history') {
            if (!profile.allowSearchHistoryTool) throw new Error('用户已关闭「模糊检索」工具权限')
            const q = typeof args.query === 'string' ? args.query.trim() : ''
            if (!q) throw new Error('搜索 query 不能为空')
            const roomIds = Array.isArray(args.room_ids)
                ? args.room_ids
                      .map((v) => Number(v))
                      .filter((id) => Number.isSafeInteger(id) && id !== 0 && !excludedRoomIds.has(id))
                : []
            const searchModel = this.configManager.resolveProfile('search')?.config || params.modelConfig
            const res = await runServerFuzzySearch({
                storage,
                modelConfig: searchModel,
                query: q,
                targetRoomIds: roomIds,
                excludedRoomIds,
                signal,
            })
            const hits = res.matches.map((h) => {
                const jumpUrl = buildJumpUrl(h.roomId, h.messageId)
                knownJumpRefs.set(`${h.roomId}:${h.messageId}`, {
                    roomId: h.roomId,
                    roomName: h.roomName,
                    messageId: h.messageId,
                    label: `${h.roomName} · ${h.senderName}`,
                    preview: h.snippet.slice(0, 80),
                })
                return {
                    roomId: h.roomId,
                    roomName: h.roomName,
                    messageId: h.messageId,
                    sender: h.senderName,
                    time: h.timeText,
                    snippet: h.snippet,
                    reason: h.reason,
                    jumpUrl,
                }
            })
            return {
                shortSummary: `命中 ${hits.length} 条相关记录`,
                payloadJson: JSON.stringify({ summary: res.summary, hits }),
            }
        }

        if (call.name === 'get_message_context') {
            if (!profile.allowReadMessagesTool) throw new Error('用户已关闭「读取聊天记录」工具权限')
            const rid = Number(args.room_id || 0)
            const msgId = typeof args.message_id === 'string' ? args.message_id.trim() : ''
            if (!Number.isSafeInteger(rid) || rid === 0 || !msgId) throw new Error('缺少有效的 room_id 或 message_id')
            if (excludedRoomIds.has(rid)) throw new Error('该会话已在隐私排除列表中，禁止助手访问')
            const before = Math.min(20, Math.max(1, Math.round(Number(args.before || 8))))
            const after = Math.min(20, Math.max(1, Math.round(Number(args.after || 8))))
            const around = (await storage.fetchMessagesAround(rid, msgId, before, after)) || []
            const rName = roomById.get(rid)?.roomName || String(rid)
            const serialized = around
                .filter((m) => m && !m.deleted)
                .map((m) => {
                    const id = String(m._id)
                    const t = toEpochMs(m.time)
                    const jumpUrl = buildJumpUrl(rid, id)
                    knownJumpRefs.set(`${rid}:${id}`, {
                        roomId: rid,
                        roomName: rName,
                        messageId: id,
                        label: `${rName} · ${m.username || ''}`,
                        preview: formatMessageSnippet(m).slice(0, 80),
                    })
                    const msgFiles = Array.isArray(m.files) ? m.files : m.file ? [m.file] : []
                    const imgCount = msgFiles.filter(
                        (f) =>
                            f &&
                            (f.type || '').toLowerCase().startsWith('image') &&
                            !f.isFace &&
                            /^https?:\/\//i.test((f.url || '').trim()),
                    ).length
                    return {
                        messageId: id,
                        sender: m.username || String(m.senderId || ''),
                        time: t ? formatShortTime(t) : '',
                        content: formatMessageSnippet(m).slice(0, 260),
                        ...(imgCount > 0 ? { imageCount: imgCount } : {}),
                        jumpUrl,
                    }
                })
            return {
                shortSummary: `已展开 ${serialized.length} 条上下文`,
                payloadJson: JSON.stringify({ roomId: rid, roomName: rName, messages: serialized }),
            }
        }

        if (call.name === 'view_chat_images') {
            if (!profile.allowReadMessagesTool) throw new Error('用户已关闭「读取聊天记录」工具权限')
            const rid = Number(args.room_id || 0)
            if (!Number.isSafeInteger(rid) || rid === 0) throw new Error('缺少有效的 room_id')
            if (excludedRoomIds.has(rid)) throw new Error('该会话已在隐私排除列表中，禁止助手访问')
            const rawIds = Array.isArray(args.message_ids)
                ? args.message_ids.map((v) => String(v || '').trim()).filter((v) => v.length > 0)
                : typeof args.message_id === 'string' && args.message_id.trim()
                  ? [args.message_id.trim()]
                  : []
            if (rawIds.length === 0) throw new Error('请提供至少一个 message_ids')
            const targetIds = Array.from(new Set(rawIds)).slice(0, 4)
            const rName = roomById.get(rid)?.roomName || String(rid)
            const attached: LlmImageAttachment[] = []
            const loadedMeta: Array<{ messageId: string; sender: string; mimeType: string; size: number }> = []
            for (const msgId of targetIds) {
                if (attached.length >= 4 || signal.aborted) break
                const m = await storage.getMessage(rid, msgId).catch(() => null)
                if (!m || m.deleted) continue
                const files = Array.isArray(m.files) ? m.files : m.file ? [m.file] : []
                for (const f of files) {
                    if (attached.length >= 4 || signal.aborted) break
                    const fType = (f?.type || '').toLowerCase()
                    const fUrl = (f?.url || '').trim()
                    if (!fType.startsWith('image') || f.isFace || !/^https?:\/\//i.test(fUrl)) continue
                    try {
                        const ctrl = new AbortController()
                        const timer = setTimeout(() => ctrl.abort(), 10_000)
                        const onOuterAbort = () => ctrl.abort()
                        signal.addEventListener('abort', onOuterAbort, { once: true })
                        try {
                            const res = await fetch(fUrl, { signal: ctrl.signal })
                            if (!res.ok) continue
                            const buf = Buffer.from(await res.arrayBuffer())
                            if (buf.length === 0 || buf.length > 3 * 1024 * 1024) continue
                            const ct = (res.headers.get('content-type') || fType || 'image/jpeg').split(';')[0].trim()
                            if (!ct.startsWith('image/')) continue
                            const sender = m.username || String(m.senderId || '')
                            attached.push({
                                label: `[聊天图片 · ${rName} · ${sender}]`,
                                mimeType: ct,
                                base64Data: buf.toString('base64'),
                            })
                            loadedMeta.push({ messageId: msgId, sender, mimeType: ct, size: buf.length })
                        } finally {
                            clearTimeout(timer)
                            signal.removeEventListener('abort', onOuterAbort)
                        }
                    } catch {
                        // 忽略单张过期或拉取失败的聊天图片
                    }
                }
            }
            if (attached.length === 0) {
                return {
                    shortSummary: '未能加载到可用的聊天图片（可能已过期或消息不含图片）',
                    payloadJson: JSON.stringify({
                        ok: false,
                        roomId: rid,
                        loadedCount: 0,
                        note: '未找到可下载的聊天图片，或图片链接已过期。',
                    }),
                }
            }
            return {
                shortSummary: `已加载「${rName}」${attached.length} 张图片`,
                payloadJson: JSON.stringify({
                    ok: true,
                    roomId: rid,
                    roomName: rName,
                    loadedCount: attached.length,
                    images: loadedMeta,
                }),
                attachedImages: attached,
            }
        }

        throw new Error(`未知工具：${call.name}`)
    }

    // =========================================================================
    // 24×7 服务端定时 AI 早报 / 晚报调度与执行
    // =========================================================================

    triggerBriefing(taskId: string, replaceMessageId?: string): { ok: boolean; error?: string } {
        const snap = this.syncManager.getSnapshot()
        const task = snap.briefingTasks.find((t) => t.id === taskId)
        if (!task) return { ok: false, error: '未找到对应的简报任务' }
        if (this.runningBriefingTaskIds.has(task.id)) {
            return { ok: false, error: `「${task.title}」正在生成中…` }
        }
        const resolved = this.configManager.resolveProfile('briefing')
        if (!resolved) {
            return { ok: false, error: '请先前往「设置 → AI」填写 API 信息' }
        }
        void this.executeBriefingTask({
            task,
            slotKey: '',
            isScheduled: false,
            replaceMessageId,
        })
        return { ok: true }
    }

    async checkAndRunDueBriefings(nowMs: number = Date.now()) {
        const profile = this.getProfile()
        if (!profile.enabled) return
        const resolved = this.configManager.resolveProfile('briefing')
        if (!resolved) return
        const snap = this.syncManager.getSnapshot()
        const enabledTasks = snap.briefingTasks.filter((t) => t.enabled)
        if (enabledTasks.length === 0) return

        for (const task of enabledTasks) {
            if (this.runningBriefingTaskIds.has(task.id)) continue
            const due = findDueBriefingSlot(task, nowMs)
            if (!due) continue
            await this.executeBriefingTask({
                task,
                slotKey: due.slotKey,
                isScheduled: true,
            })
        }
    }

    private async executeBriefingTask(params: {
        task: SyncedAiBriefingTask
        slotKey: string
        isScheduled: boolean
        replaceMessageId?: string
    }) {
        const { task, slotKey, isScheduled, replaceMessageId } = params
        const profile = this.getProfile()
        if (isScheduled && !profile.enabled) return
        const resolved = this.configManager.resolveProfile('briefing')
        if (!resolved) return
        const storage = this.handlers?.getStorage() || null
        if (!storage) return

        const nowMs = Date.now()
        const lookbackStartMs = computeBriefingLookbackStartMs(task, nowMs)
        const excluded = new Set(profile.excludedRoomIds)
        const allRooms = (await storage.getAllRooms()) || []
        const targetRooms = resolveBriefingTargetRooms(task, allRooms, excluded, lookbackStartMs)

        this.runningBriefingTaskIds.add(task.id)
        this.briefingProgressByTaskId.set(task.id, `正在收集 ${targetRooms.length} 个会话的新消息…`)
        this.emitRuntimeState(true)

        const updateTaskStatus = (status: string, error: string, coveredUntilMs: number) => {
            const snap = this.syncManager.getSnapshot()
            const current = snap.briefingTasks.find((t) => t.id === task.id) || task
            const finishNow = Date.now()
            this.syncManager.upsertBriefingTask({
                ...current,
                lastStatus: status,
                lastError: status === 'error' ? error.slice(0, 240) : '',
                lastRunAt: finishNow,
                lastRunSlotKey: status !== 'error' && slotKey ? slotKey : current.lastRunSlotKey,
                lastCoveredUntilMs:
                    status !== 'error' && coveredUntilMs > 0
                        ? Math.max(current.lastCoveredUntilMs, coveredUntilMs)
                        : current.lastCoveredUntilMs,
                updatedAt: finishNow,
            })
        }

        try {
            if (targetRooms.length === 0) {
                const msg = task.scopeMode === 'selected_rooms' ? '尚未选择要纳入简报的聊天' : '暂无符合条件的活跃聊天'
                updateTaskStatus(
                    isScheduled && task.skipWhenQuiet ? 'skipped' : 'error',
                    isScheduled && task.skipWhenQuiet ? '' : msg,
                    isScheduled ? nowMs : task.lastCoveredUntilMs,
                )
                return
            }

            const roomInputs: Array<{ room: Room; messages: Awaited<ReturnType<typeof loadMessagesInTimeWindow>> }> = []
            let totalMessages = 0
            for (let i = 0; i < targetRooms.length; i++) {
                const room = targetRooms[i]
                this.briefingProgressByTaskId.set(
                    task.id,
                    `收集「${room.roomName}」（${i + 1}/${targetRooms.length}）…`,
                )
                this.emitRuntimeState(true)
                const msgs = await loadMessagesInTimeWindow(storage, room.roomId, lookbackStartMs, nowMs, 5000).catch(
                    () => [],
                )
                if (msgs.length > 0) {
                    roomInputs.push({ room, messages: msgs })
                    totalMessages += msgs.length
                }
            }

            const spanText = `${formatShortTime(lookbackStartMs)} ~ ${formatShortTime(nowMs)}`
            if (totalMessages === 0) {
                if (task.skipWhenQuiet) {
                    updateTaskStatus('skipped', '', Date.now())
                    return
                }
                const finishNow = Date.now()
                const quietMsg = this.saveBriefingMessage({
                    task,
                    profile,
                    replaceMessageId,
                    markdown: `### ${task.title}\n\n> 时段：${spanText}\n\n本时段关注的聊天风平浪静，暂无新消息。`,
                    jumpRefs: [],
                    modelLabel: resolved.name || resolved.config.model,
                    inputTokens: 0,
                    outputTokens: 0,
                    tokensPerSecond: 0,
                    finishNow,
                })
                this.emitBriefingNotification(profile, task, quietMsg, 0, 0)
                updateTaskStatus('success', '', finishNow)
                return
            }

            const globalRefIndex = new Map<number, SyncedAiJumpRef>()
            const knownJumpRefs = new Map<string, SyncedAiJumpRef>()
            let nextGlobalIdx = 1
            const roomSections: string[] = []

            for (let i = 0; i < roomInputs.length; i++) {
                const { room, messages } = roomInputs[i]
                const prepared = prepareSummaryTranscript(room, messages)
                if (prepared.refs.length === 0) continue

                if (prepared.chunks.length > 1 || prepared.refs.length > COMPACT_ROOM_MESSAGE_THRESHOLD) {
                    this.briefingProgressByTaskId.set(
                        task.id,
                        `提炼「${room.roomName}」（${i + 1}/${roomInputs.length}，${prepared.refs.length} 条）…`,
                    )
                    this.emitRuntimeState(true)
                    try {
                        const digest = await runServerRoomSummary({
                            modelConfig: resolved.config,
                            room,
                            prepared,
                            detailLevel: task.detailLevel,
                            includeImages: task.includeImages,
                            focusHint: task.customFocus,
                        })
                        const linkedDigest = digest.markdown.replace(/\[#(\d+)]/g, (_, numStr) => {
                            const ref = prepared.refByIndex.get(Number(numStr))
                            if (!ref) return ''
                            const url = buildJumpUrl(room.roomId, ref.messageId)
                            knownJumpRefs.set(`${room.roomId}:${ref.messageId}`, {
                                roomId: room.roomId,
                                roomName: room.roomName,
                                messageId: ref.messageId,
                                label: `${room.roomName} · ${ref.senderName}`,
                                preview: ref.snippet.slice(0, 80),
                            })
                            return `[${room.roomName}·${ref.senderName}](${url})`
                        })
                        roomSections.push(
                            `### 会话：${room.roomName}（${room.roomId < 0 ? '群聊' : '私聊'}，共 ${prepared.refs.length} 条，已预提炼）\n${linkedDigest}`,
                        )
                    } catch {
                        const tailLines: string[] = []
                        for (const ref of prepared.refs.slice(-60)) {
                            const jr: SyncedAiJumpRef = {
                                roomId: room.roomId,
                                roomName: room.roomName,
                                messageId: ref.messageId,
                                label: `${room.roomName} · ${ref.senderName}`,
                                preview: ref.snippet.slice(0, 80),
                            }
                            globalRefIndex.set(nextGlobalIdx, jr)
                            knownJumpRefs.set(`${room.roomId}:${ref.messageId}`, jr)
                            tailLines.push(
                                `[#${nextGlobalIdx}] ${ref.timeText} ${ref.senderName}：${ref.snippet.slice(0, 220)}`,
                            )
                            nextGlobalIdx++
                        }
                        roomSections.push(
                            `### 会话：${room.roomName}（共 ${prepared.refs.length} 条，取近期记录）\n${tailLines.join('\n')}`,
                        )
                    }
                } else {
                    const compactLines: string[] = []
                    for (const ref of prepared.refs) {
                        const jr: SyncedAiJumpRef = {
                            roomId: room.roomId,
                            roomName: room.roomName,
                            messageId: ref.messageId,
                            label: `${room.roomName} · ${ref.senderName}`,
                            preview: ref.snippet.slice(0, 80),
                        }
                        globalRefIndex.set(nextGlobalIdx, jr)
                        knownJumpRefs.set(`${room.roomId}:${ref.messageId}`, jr)
                        compactLines.push(
                            `[#${nextGlobalIdx}] ${ref.timeText} ${ref.senderName}：${ref.snippet.slice(0, 220)}`,
                        )
                        nextGlobalIdx++
                    }
                    roomSections.push(
                        `### 会话：${room.roomName}（${room.roomId < 0 ? '群聊' : '私聊'}，共 ${prepared.refs.length} 条）\n${compactLines.join('\n')}`,
                    )
                }
            }

            this.briefingProgressByTaskId.set(task.id, `正在汇总 ${roomSections.length} 个会话，生成「${task.title}」…`)
            this.emitRuntimeState(true)

            const densityRule =
                task.detailLevel === 'detailed'
                    ? '详细模式：按会话与话题充分展开关键过程、不同观点、资源链接与决定，但依然跳过纯水群寒暄。'
                    : '精简模式：高信息密度，每个话题控制在 1~2 句直击结论，过滤纯水群与无意义刷屏。'
            const sysPrompt = [
                '你是 Hikaria 内置 AI 简报编辑官，负责把多路群聊与私聊的增量消息整理成一份易读、克制、有跳转证据的中文 Markdown 简报。',
                `1. ${densityRule}`,
                '2. 推荐结构：开头一行摘要、`## 核心速览`、`## 分会话动态`，如有链接资源或待办补充 `## 链接与待办`。',
                '3. 对于原文里的 `[#数字]` 编号，仅在**关键结论/核心发言**后附上对应 `[#数字]`（精选 4~12 个关键点即可）；对于现成的 `[名称](hikaria://jump/...)` 链接原样保留。',
                '4. 严禁编造输入中不存在的事实、链接或编号。',
            ].join('\n')

            const userPrompt = [
                `简报名称：${task.title}`,
                `统计时段：${spanText}`,
                `覆盖会话：${roomSections.length} 个，共 ${totalMessages} 条新消息`,
                task.customFocus.trim() ? `用户特别关注点：${task.customFocus.trim()}` : '',
                '',
                '以下是各会话的消息记录与预提炼内容：',
                '',
                roomSections.join('\n\n'),
                '',
                '请输出最终的中文 Markdown 简报：',
            ]
                .filter((x) => x !== '')
                .join('\n')

            const turnRes = await this.llmRunner({
                config: resolved.config,
                systemPrompt: sysPrompt,
                turns: [{ role: 'user', text: userPrompt }],
                tools: [],
                temperature: 0.35,
                onRetry: (info) => {
                    this.briefingProgressByTaskId.set(
                        task.id,
                        `${info.reason}，正在自动重试（第 ${info.attempt}/${info.maxAttempts} 次）…`,
                    )
                    this.emitRuntimeState(true)
                },
            })

            const latestProfile = this.getProfile()
            if (isScheduled && !latestProfile.enabled) {
                updateTaskStatus('skipped', '', task.lastCoveredUntilMs)
                return
            }

            const linkedMd = turnRes.text.replace(/\[#(\d+)]/g, (orig, numStr) => {
                const ref = globalRefIndex.get(Number(numStr))
                if (!ref) return orig
                const url = buildJumpUrl(ref.roomId, ref.messageId)
                knownJumpRefs.set(`${ref.roomId}:${ref.messageId}`, ref)
                const shortLabel = (ref.roomName || '定位').slice(0, 10)
                return `[${shortLabel}·#${numStr}](${url})`
            })
            const jumpRefs = extractJumpRefsFromMarkdown(linkedMd, knownJumpRefs)

            const inTok =
                turnRes.inputTokens > 0
                    ? turnRes.inputTokens
                    : estimateTextTokens(sysPrompt) + estimateTextTokens(userPrompt) + 12
            const outTok =
                turnRes.outputTokens > 0
                    ? turnRes.outputTokens
                    : estimateTextTokens(turnRes.text) + estimateTextTokens(turnRes.reasoningText)
            const speedMs = turnRes.generationDurationMs >= 80 ? turnRes.generationDurationMs : turnRes.durationMs
            const tps =
                outTok > 0 && speedMs > 0
                    ? Math.round(Math.min(9999, Math.max(0.1, outTok / (speedMs / 1000))) * 10) / 10
                    : 0

            const finishNow = Date.now()
            const saved = this.saveBriefingMessage({
                task,
                profile: latestProfile,
                replaceMessageId,
                markdown: linkedMd,
                jumpRefs,
                modelLabel: resolved.name || resolved.config.model,
                inputTokens: inTok,
                outputTokens: outTok,
                tokensPerSecond: tps,
                finishNow,
            })
            this.emitBriefingNotification(latestProfile, task, saved, roomSections.length, totalMessages)
            updateTaskStatus('success', '', finishNow)
        } catch (error) {
            const errMsg = error instanceof Error ? error.message : String(error)
            updateTaskStatus('error', errMsg, task.lastCoveredUntilMs)
        } finally {
            this.runningBriefingTaskIds.delete(task.id)
            this.briefingProgressByTaskId.delete(task.id)
            this.emitRuntimeState(true)
        }
    }

    private saveBriefingMessage(params: {
        task: SyncedAiBriefingTask
        profile: SyncedAiAssistantProfile
        replaceMessageId?: string
        markdown: string
        jumpRefs: SyncedAiJumpRef[]
        modelLabel: string
        inputTokens: number
        outputTokens: number
        tokensPerSecond: number
        finishNow: number
    }): SyncedAiAssistantMessage {
        const existing = params.replaceMessageId
            ? this.getMessages().find((m) => m.id === params.replaceMessageId)
            : undefined
        const msg: SyncedAiAssistantMessage = {
            id: existing?.id || `ai_brief_${params.finishNow}_${Math.floor(Math.random() * 10000)}`,
            assistantId: params.profile.assistantId,
            role: 'briefing',
            content: params.markdown,
            reasoningSummary: '',
            toolTraces: [],
            jumpRefs: params.jumpRefs,
            imagePreviews: [],
            fileAttachments: [],
            briefingTaskId: params.task.id,
            briefingTitle: params.task.title,
            modelLabel: params.modelLabel,
            inputTokens: params.inputTokens,
            outputTokens: params.outputTokens,
            contextUsedTokens: params.inputTokens + params.outputTokens,
            contextLimitTokens: params.profile.maxContextTokens,
            tokensPerSecond: params.tokensPerSecond,
            createdAt: existing?.createdAt || params.finishNow,
            updatedAt: params.finishNow,
            deleted: false,
        }
        this.syncManager.upsertMessage(msg)
        return msg
    }

    private emitBriefingNotification(
        profile: SyncedAiAssistantProfile,
        task: SyncedAiBriefingTask,
        msg: SyncedAiAssistantMessage,
        roomCount: number,
        msgCount: number,
    ) {
        const event: RuntimeNotificationEvent = {
            assistantId: profile.assistantId,
            roomId: profile.roomId,
            messageId: msg.id,
            title: profile.name,
            preview: `📰 ${task.title}已送达（涵盖 ${roomCount} 个会话，共 ${msgCount} 条新消息）`,
            briefingTaskId: task.id,
            createdAt: msg.updatedAt,
        }
        this.handlers?.emitToAll('aiAssistantNotification', event)
    }

    // =========================================================================
    // 服务端房间消息总结（aiSummaryStart / aiSummaryStop / aiSummaryGetStates）
    // =========================================================================

    getSummaryStates(): ServerAiSummaryState[] {
        return Array.from(this.summaryStates.values())
    }

    stopSummary(roomId: number): { ok: boolean } {
        const ctrl = this.summaryAborts.get(roomId)
        if (ctrl) {
            ctrl.abort()
            this.summaryAborts.delete(roomId)
        }
        const cur = this.summaryStates.get(roomId)
        if (cur && (cur.phase === 'COLLECTING' || cur.phase === 'STREAMING')) {
            const next: ServerAiSummaryState = {
                ...cur,
                phase: cur.rawMarkdown.trim() ? 'STOPPED' : 'IDLE',
                statusDetail: '',
                updatedAtMs: Date.now(),
            }
            this.summaryStates.set(roomId, next)
            this.handlers?.emitToAll('aiSummaryUpdated', next)
        }
        return { ok: true }
    }

    startSummary(input: {
        roomId: number
        roomName?: string
        range: SummaryRangeWire
        detailLevel?: SummaryDetailWire
        includeImages?: boolean
        focusHint?: string
        customStartMs?: number
        customEndMs?: number
        customStartText?: string
        customEndText?: string
        unreadCount?: number
        unreadAnchorMessageId?: string
    }): { ok: boolean; error?: string } {
        const roomId = Number(input.roomId)
        if (!Number.isSafeInteger(roomId) || roomId === 0) {
            return { ok: false, error: '无效的会话 ID' }
        }
        const resolved = this.configManager.resolveProfile('summary')
        if (!resolved) {
            return { ok: false, error: '请先前往「设置 → AI」填写 API 信息' }
        }
        const storage = this.handlers?.getStorage() || null
        if (!storage) {
            return { ok: false, error: 'Bifröst 存储尚未就绪' }
        }

        this.summaryAborts.get(roomId)?.abort()
        const abort = new AbortController()
        this.summaryAborts.set(roomId, abort)

        const detailLevel: SummaryDetailWire = input.detailLevel === 'detailed' ? 'detailed' : 'concise'
        const includeImages = input.includeImages === true
        const focusHint = (input.focusHint || '').trim()
        const range: SummaryRangeWire = input.range || 'LAST_24_HOURS'

        const publish = (next: ServerAiSummaryState) => {
            if (this.summaryStates.size >= 30 && !this.summaryStates.has(roomId)) {
                const oldestKey = this.summaryStates.keys().next().value
                if (oldestKey !== undefined) this.summaryStates.delete(oldestKey)
            }
            this.summaryStates.set(roomId, next)
            this.handlers?.emitToAll('aiSummaryUpdated', next)
        }

        const initialState: ServerAiSummaryState = {
            roomId,
            roomName: input.roomName || String(roomId),
            range,
            detailLevel,
            includeImages,
            focusHint,
            customStartText: input.customStartText || '',
            customEndText: input.customEndText || '',
            modelName: resolved.config.model,
            phase: 'COLLECTING',
            statusDetail: '正在 Bifröst 服务端收集消息…',
            rawMarkdown: '',
            refs: [],
            messageCount: 0,
            attachedImageCount: 0,
            timeSpanLabel: '',
            errorMessage: null,
            updatedAtMs: Date.now(),
        }
        publish(initialState)

        void (async () => {
            let cur = initialState
            try {
                const room =
                    (await storage.getRoom(roomId).catch(() => null)) ||
                    ({
                        roomId,
                        roomName: input.roomName || String(roomId),
                        index: 0,
                        unreadCount: 0,
                        priority: 3,
                        utime: Date.now(),
                        users: [
                            { _id: 1, username: '1' },
                            { _id: 2, username: '2' },
                        ],
                        lastMessage: { content: '', timestamp: '', username: '' },
                    } as Room)
                cur = { ...cur, roomName: room.roomName || cur.roomName }

                const explicitUnread = Math.max(0, Math.trunc(Number(input.unreadCount || 0)))
                const explicitAnchor =
                    typeof input.unreadAnchorMessageId === 'string' && input.unreadAnchorMessageId.trim()
                        ? input.unreadAnchorMessageId.trim()
                        : undefined
                const snapshotUnread =
                    range === 'FROM_UNREAD' &&
                    explicitUnread <= 0 &&
                    !explicitAnchor &&
                    Number(room.unreadCount || 0) <= 0
                        ? this.getRecentUnreadSnapshot(roomId)
                        : null
                let lastCollectEmit = 0
                const loaded = await loadMessagesForSummaryRange({
                    storage,
                    room,
                    range,
                    customStartMs: input.customStartMs,
                    customEndMs: input.customEndMs,
                    unreadCount: explicitUnread > 0 ? explicitUnread : snapshotUnread?.unreadCount,
                    unreadAnchorMessageId: explicitAnchor || snapshotUnread?.anchorMessageId,
                    onCollectedCount: (count) => {
                        if (abort.signal.aborted) return
                        const now = Date.now()
                        if (now - lastCollectEmit >= 200) {
                            lastCollectEmit = now
                            cur = { ...cur, statusDetail: `正在收集消息（已收集 ${count} 条）…`, updatedAtMs: now }
                            publish(cur)
                        }
                    },
                })
                if (abort.signal.aborted) return

                const prepared = prepareSummaryTranscript(room, loaded.messages)
                if (prepared.refs.length === 0) {
                    cur = {
                        ...cur,
                        phase: 'FAILED',
                        statusDetail: '',
                        errorMessage: range === 'FROM_UNREAD' ? '当前会话没有未读消息可总结' : '该时段内暂无可总结消息',
                        updatedAtMs: Date.now(),
                    }
                    publish(cur)
                    return
                }

                cur = {
                    ...cur,
                    phase: 'STREAMING',
                    statusDetail:
                        prepared.chunks.length > 1
                            ? `共 ${prepared.refs.length} 条消息，分 ${prepared.chunks.length} 段整理中…`
                            : `已收集 ${prepared.refs.length} 条消息，正在生成总结…`,
                    refs: prepared.refs,
                    messageCount: prepared.refs.length,
                    timeSpanLabel: prepared.timeSpanLabel,
                    updatedAtMs: Date.now(),
                }
                publish(cur)

                const res = await runServerRoomSummary({
                    modelConfig: resolved.config,
                    room,
                    prepared,
                    detailLevel,
                    includeImages,
                    focusHint,
                    signal: abort.signal,
                    onStatus: (detail, attachedImages) => {
                        if (abort.signal.aborted) return
                        cur = {
                            ...cur,
                            statusDetail: detail,
                            attachedImageCount: attachedImages ?? cur.attachedImageCount,
                            updatedAtMs: Date.now(),
                        }
                        publish(cur)
                    },
                    onDelta: (md) => {
                        if (abort.signal.aborted) return
                        cur = { ...cur, rawMarkdown: md, updatedAtMs: Date.now() }
                        publish(cur)
                    },
                })
                if (abort.signal.aborted) return

                cur = {
                    ...cur,
                    phase: 'COMPLETED',
                    statusDetail: '',
                    rawMarkdown: res.markdown,
                    attachedImageCount: res.attachedImageCount,
                    errorMessage: null,
                    updatedAtMs: Date.now(),
                }
                publish(cur)
            } catch (error) {
                if (abort.signal.aborted) return
                const rawErr = error instanceof Error ? error.message : String(error)
                const msg =
                    includeImages && (rawErr.includes('HTTP 400') || rawErr.includes('HTTP 422'))
                        ? `${rawErr}（当前模型可能不支持图片输入，可关闭「带图」或更换多模态模型）`
                        : rawErr
                cur = {
                    ...cur,
                    phase: 'FAILED',
                    statusDetail: '',
                    errorMessage: msg || '生成总结失败',
                    updatedAtMs: Date.now(),
                }
                publish(cur)
            } finally {
                if (this.summaryAborts.get(roomId) === abort) {
                    this.summaryAborts.delete(roomId)
                }
            }
        })()

        return { ok: true }
    }

    // =========================================================================
    // 服务端多级合并转发 AI 总结（aiForwardSummaryStart / Stop / GetStates）
    // =========================================================================

    getForwardSummaryStates(): ServerAiForwardSummaryState[] {
        return Array.from(this.forwardSummaryStates.values())
    }

    stopForwardSummary(summaryKey: string): { ok: boolean } {
        const key = String(summaryKey || '').trim()
        if (!key) return { ok: true }
        const ctrl = this.forwardSummaryAborts.get(key)
        if (ctrl) {
            ctrl.abort()
            this.forwardSummaryAborts.delete(key)
        }
        const cur = this.forwardSummaryStates.get(key)
        if (cur && (cur.phase === 'COLLECTING' || cur.phase === 'STREAMING')) {
            const next: ServerAiForwardSummaryState = {
                ...cur,
                phase: cur.rawMarkdown.trim() ? 'STOPPED' : 'IDLE',
                statusDetail: '',
                updatedAtMs: Date.now(),
            }
            this.forwardSummaryStates.set(key, next)
            this.handlers?.emitToAll('aiForwardSummaryUpdated', next)
        }
        return { ok: true }
    }

    startForwardSummary(input: {
        summaryKey?: string
        resId: string
        fileName?: string
        nestedFileName?: string
        fallbackResId?: string
        title?: string
        sourceRoomId?: number
        sourceRoomName?: string
        detailLevel?: SummaryDetailWire
        includeImages?: boolean
        focusHint?: string
    }): { ok: boolean; summaryKey?: string; error?: string } {
        const resId = String(input.resId || '').trim()
        const fileName = String(input.fileName || '').trim() || 'MultiMsg'
        const nestedFileName = String(input.nestedFileName || '').trim()
        const fallbackResId = String(input.fallbackResId || '').trim()
        if (!resId) {
            return { ok: false, error: '无效的合并转发标识（resId 为空）' }
        }
        const summaryKey = String(input.summaryKey || '').trim() || `${resId}|${fileName}`
        const resolved = this.configManager.resolveProfile('summary')
        if (!resolved) {
            return { ok: false, error: '请先前往「设置 → AI」填写 API 信息' }
        }
        const fetchForwardMsg = this.handlers?.getForwardMsg
        if (!fetchForwardMsg) {
            return { ok: false, error: '当前 Bifröst 适配器暂不支持拉取合并转发消息' }
        }

        this.forwardSummaryAborts.get(summaryKey)?.abort()
        const abort = new AbortController()
        this.forwardSummaryAborts.set(summaryKey, abort)

        const detailLevel: SummaryDetailWire = input.detailLevel === 'detailed' ? 'detailed' : 'concise'
        const includeImages = input.includeImages === true
        const focusHint = (input.focusHint || '').trim()
        const title = (input.title || '').trim() || '聊天记录'
        const sourceRoomId = Number.isSafeInteger(Number(input.sourceRoomId)) ? Number(input.sourceRoomId) : 0
        const sourceRoomName = (input.sourceRoomName || '').trim()

        const publish = (next: ServerAiForwardSummaryState) => {
            if (this.forwardSummaryStates.size >= 30 && !this.forwardSummaryStates.has(summaryKey)) {
                const oldestKey = this.forwardSummaryStates.keys().next().value
                if (oldestKey !== undefined) this.forwardSummaryStates.delete(oldestKey)
            }
            this.forwardSummaryStates.set(summaryKey, next)
            this.handlers?.emitToAll('aiForwardSummaryUpdated', next)
        }

        const initialState: ServerAiForwardSummaryState = {
            summaryKey,
            resId,
            fileName,
            nestedFileName,
            fallbackResId,
            title,
            sourceRoomId,
            sourceRoomName,
            detailLevel,
            includeImages,
            focusHint,
            modelName: resolved.config.model,
            phase: 'COLLECTING',
            statusDetail: '正在 Bifröst 服务端展开合并转发内容…',
            rawMarkdown: '',
            messageCount: 0,
            nestedForwardCount: 0,
            maxDepth: 0,
            attachedImageCount: 0,
            timeSpanLabel: '',
            errorMessage: null,
            updatedAtMs: Date.now(),
        }
        publish(initialState)

        void (async () => {
            let cur = initialState
            try {
                const card: ForwardCardRef = {
                    resId,
                    fileName,
                    nestedFileName,
                    fallbackResId,
                    title,
                }
                let lastProgressEmit = 0
                const tree = await loadForwardMessagesRecursive({
                    card,
                    fetchForwardMsg,
                    signal: abort.signal,
                    onProgress: (stats) => {
                        if (abort.signal.aborted) return
                        const now = Date.now()
                        if (now - lastProgressEmit >= 180) {
                            lastProgressEmit = now
                            const nestedNote =
                                stats.nestedForwardCount > 0 ? ` · ${stats.nestedForwardCount} 个嵌套转发` : ''
                            cur = {
                                ...cur,
                                statusDetail: `正在展开合并转发（已收集 ${stats.messageCount} 条${nestedNote}）…`,
                                messageCount: stats.messageCount,
                                nestedForwardCount: stats.nestedForwardCount,
                                maxDepth: stats.maxDepth,
                                updatedAtMs: now,
                            }
                            publish(cur)
                        }
                    },
                })
                if (abort.signal.aborted) return

                const prepared = prepareForwardSummaryTranscript(tree)
                if (prepared.refs.length === 0) {
                    cur = {
                        ...cur,
                        phase: 'FAILED',
                        statusDetail: '',
                        errorMessage: '合并转发消息为空或已过期，无法总结',
                        updatedAtMs: Date.now(),
                    }
                    publish(cur)
                    return
                }

                const nestedSummary = tree.nestedForwardCount > 0 ? `（含 ${tree.nestedForwardCount} 个嵌套转发）` : ''
                cur = {
                    ...cur,
                    phase: 'STREAMING',
                    statusDetail:
                        prepared.chunks.length > 1
                            ? `共 ${prepared.refs.length} 条转发消息${nestedSummary}，分 ${prepared.chunks.length} 段整理中…`
                            : `已展开 ${prepared.refs.length} 条转发消息${nestedSummary}，正在生成总结…`,
                    messageCount: prepared.refs.length,
                    nestedForwardCount: tree.nestedForwardCount,
                    maxDepth: tree.maxDepth,
                    timeSpanLabel: prepared.timeSpanLabel,
                    updatedAtMs: Date.now(),
                }
                publish(cur)

                const res = await runServerForwardSummary({
                    modelConfig: resolved.config,
                    tree,
                    prepared,
                    detailLevel,
                    includeImages,
                    focusHint,
                    signal: abort.signal,
                    llmRunner: this.llmRunner,
                    onStatus: (detail, attachedImages) => {
                        if (abort.signal.aborted) return
                        cur = {
                            ...cur,
                            statusDetail: detail,
                            attachedImageCount: attachedImages ?? cur.attachedImageCount,
                            updatedAtMs: Date.now(),
                        }
                        publish(cur)
                    },
                    onDelta: (md) => {
                        if (abort.signal.aborted) return
                        cur = { ...cur, rawMarkdown: md, updatedAtMs: Date.now() }
                        publish(cur)
                    },
                })
                if (abort.signal.aborted) return

                cur = {
                    ...cur,
                    phase: 'COMPLETED',
                    statusDetail: '',
                    rawMarkdown: res.markdown,
                    attachedImageCount: res.attachedImageCount,
                    errorMessage: null,
                    updatedAtMs: Date.now(),
                }
                publish(cur)
            } catch (error) {
                if (abort.signal.aborted) return
                const rawErr = error instanceof Error ? error.message : String(error)
                const msg =
                    includeImages && (rawErr.includes('HTTP 400') || rawErr.includes('HTTP 422'))
                        ? `${rawErr}（当前模型可能不支持图片输入，可关闭「带图」或更换多模态模型）`
                        : rawErr
                cur = {
                    ...cur,
                    phase: 'FAILED',
                    statusDetail: '',
                    errorMessage: msg || '合并转发总结失败',
                    updatedAtMs: Date.now(),
                }
                publish(cur)
            } finally {
                if (this.forwardSummaryAborts.get(summaryKey) === abort) {
                    this.forwardSummaryAborts.delete(summaryKey)
                }
            }
        })()

        return { ok: true, summaryKey }
    }

    // =========================================================================
    // 服务端全局 AI 模糊检索（aiSearchRun / aiSearchStop）
    // =========================================================================

    stopSearch(searchId: string): { ok: boolean } {
        const ctrl = this.searchAborts.get(searchId)
        if (ctrl) {
            ctrl.abort()
            this.searchAborts.delete(searchId)
        }
        return { ok: true }
    }

    async runGlobalSearch(
        input: { searchId?: string; query?: string; targetRoomIds?: number[] },
        socketId?: string,
    ): Promise<{ ok: boolean; result?: FuzzySearchResult; error?: string }> {
        const query = (input.query || '').trim()
        if (!query) return { ok: false, error: '搜索内容不能为空' }
        const searchId = (input.searchId || `s_${Date.now()}`).trim()
        const resolved = this.configManager.resolveProfile('search')
        if (!resolved) {
            return { ok: false, error: '尚未配置 AI 接口，请先前往「设置 → AI」填写 API 信息' }
        }
        const storage = this.handlers?.getStorage() || null
        if (!storage) {
            return { ok: false, error: 'Bifröst 存储尚未就绪' }
        }

        this.searchAborts.get(searchId)?.abort()
        const abort = new AbortController()
        this.searchAborts.set(searchId, abort)

        const emitProgress = (payload: ServerAiSearchProgressEvent) => {
            if (socketId && this.handlers?.emitToSocket) {
                this.handlers.emitToSocket(socketId, 'aiSearchProgress', payload)
            } else {
                this.handlers?.emitToAll('aiSearchProgress', payload)
            }
        }

        try {
            const res = await runServerFuzzySearch({
                storage,
                modelConfig: resolved.config,
                query,
                targetRoomIds: Array.isArray(input.targetRoomIds) ? input.targetRoomIds : [],
                signal: abort.signal,
                onStage: (phase, statusDetail, extra) => {
                    if (abort.signal.aborted) return
                    emitProgress({
                        searchId,
                        query,
                        phase,
                        statusDetail,
                        intent: extra?.intent,
                        keywords: extra?.keywords,
                        candidateClusterCount: extra?.candidateClusterCount,
                        totalHitCount: extra?.totalHitCount,
                        searchSourceLabel: extra?.searchSourceLabel,
                    })
                },
            })
            if (abort.signal.aborted) return { ok: false, error: '已取消检索' }
            emitProgress({
                searchId,
                query,
                phase: 'COMPLETED',
                statusDetail: '',
                intent: res.intent,
                keywords: res.keywords,
                candidateClusterCount: res.candidateClusterCount,
                totalHitCount: res.totalHitCount,
                searchSourceLabel: res.searchSourceLabel,
                summary: res.summary,
                matches: res.matches,
            })
            return { ok: true, result: res }
        } catch (error) {
            if (abort.signal.aborted) return { ok: false, error: '已取消检索' }
            const msg = error instanceof Error ? error.message : String(error)
            emitProgress({
                searchId,
                query,
                phase: 'FAILED',
                statusDetail: '',
                errorMessage: msg || 'AI 检索失败',
            })
            return { ok: false, error: msg || 'AI 检索失败' }
        } finally {
            if (this.searchAborts.get(searchId) === abort) {
                this.searchAborts.delete(searchId)
            }
        }
    }
}

let runtimeSingleton: AiAssistantRuntime | null = null

export const getAiAssistantRuntime = (
    syncManager: AiAssistantSyncManager,
    configManager: AiConfigManager,
    workspaceManager?: AiWorkspaceManager | null,
): AiAssistantRuntime => {
    if (!runtimeSingleton) {
        runtimeSingleton = new AiAssistantRuntime(syncManager, configManager, streamAgentTurn, workspaceManager ?? null)
    } else if (workspaceManager) {
        runtimeSingleton.setWorkspaceManager(workspaceManager)
    }
    return runtimeSingleton
}

export const resetAiAssistantRuntime = () => {
    runtimeSingleton?.stop()
    runtimeSingleton?.setHandlers(null)
    runtimeSingleton = null
}
