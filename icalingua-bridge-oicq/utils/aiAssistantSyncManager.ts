import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

export const PRIMARY_AI_ASSISTANT_ID = 'primary'
export const AI_ASSISTANT_ROOM_ID_BASE = 900_000_000_000_000
export const AI_ASSISTANT_ROOM_ID_MAX = 900_000_000_999_999
export const PRIMARY_AI_ASSISTANT_ROOM_ID = 900_000_000_000_001

export type SyncedAiToolTrace = {
    id: string
    toolName: string
    label: string
    status: 'running' | 'done' | 'error'
    summary: string
    durationMs: number
}

export type SyncedAiJumpRef = {
    roomId: number
    roomName: string
    messageId: string
    label: string
    preview: string
}

export type SyncedAiImagePreview = {
    label: string
    mimeType: string
    base64Data: string
    width?: number
    height?: number
}

export type SyncedAiFileAttachment = {
    path: string
    name: string
    size: number
    mimeType: string
}

export type SyncedAiPersonaPreset = {
    id: string
    title: string
    subtitle: string
    systemPrompt: string
    temperature: number
    maxContextTokens: number
}

export type SyncedAiFollowUpMode = 'queue' | 'steer'
export type SyncedAiDisplayStyle = 'bubble' | 'fullscreen'

export type SyncedAiAssistantProfile = {
    assistantId: string
    roomId: number
    enabled: boolean
    name: string
    subtitle: string
    avatarBase64: string
    systemPrompt: string
    temperature: number
    maxContextTokens: number
    maxContextMessages: number
    customPersonas: SyncedAiPersonaPreset[]
    followUpMode: SyncedAiFollowUpMode
    displayStyle: SyncedAiDisplayStyle
    pinned: boolean
    muted: boolean
    allowListChatsTool: boolean
    allowReadMessagesTool: boolean
    allowSearchHistoryTool: boolean
    allowSummarizeTool: boolean
    allowWorkspaceFilesTool: boolean
    allowWorkspaceShellTool: boolean
    allowWebSearchTool: boolean
    excludedRoomIds: number[]
    preferredModelId: string
    lastReadTime: number
    updatedAt: number
}

export type SyncedAiAssistantMessageRole = 'user' | 'assistant' | 'divider' | 'briefing'

export type SyncedAiAssistantMessage = {
    id: string
    assistantId: string
    role: SyncedAiAssistantMessageRole
    content: string
    reasoningSummary: string
    toolTraces: SyncedAiToolTrace[]
    jumpRefs: SyncedAiJumpRef[]
    imagePreviews: SyncedAiImagePreview[]
    fileAttachments: SyncedAiFileAttachment[]
    briefingTaskId: string
    briefingTitle: string
    modelLabel: string
    inputTokens: number
    outputTokens: number
    contextUsedTokens: number
    contextLimitTokens: number
    tokensPerSecond: number
    createdAt: number
    updatedAt: number
    deleted: boolean
}

export type SyncedAiBriefingScopeMode = 'selected_rooms' | 'pinned_rooms' | 'unmuted_rooms' | 'all_active'
export type SyncedAiBriefingLookbackMode = 'since_last' | 'last_12h' | 'last_24h' | 'today' | 'last_7d'
export type SyncedAiBriefingDetailLevel = 'concise' | 'detailed'

export type SyncedAiBriefingTask = {
    id: string
    assistantId: string
    title: string
    enabled: boolean
    hour: number
    minute: number
    daysOfWeek: number[]
    scopeMode: SyncedAiBriefingScopeMode
    roomIds: number[]
    lookbackMode: SyncedAiBriefingLookbackMode
    detailLevel: SyncedAiBriefingDetailLevel
    includeImages: boolean
    customFocus: string
    skipWhenQuiet: boolean
    catchUpHours: number
    lastRunSlotKey: string
    lastCoveredUntilMs: number
    lastRunAt: number
    lastStatus: string
    lastError: string
    updatedAt: number
}

export type AiBriefingClaimRecord = {
    taskId: string
    slotKey: string
    deviceId: string
    claimedAt: number
    leaseUntil: number
    completed: boolean
}

export type AiAssistantSyncSnapshot = {
    revision: number
    serverTime: number
    profiles: SyncedAiAssistantProfile[]
    messagesByAssistant: Record<string, SyncedAiAssistantMessage[]>
    briefingTasks: SyncedAiBriefingTask[]
}

export type AiAssistantSyncUpdateEvent =
    | {
          revision: number
          type: 'profile'
          profile: SyncedAiAssistantProfile
      }
    | {
          revision: number
          type: 'message'
          assistantId: string
          message: SyncedAiAssistantMessage
      }
    | {
          revision: number
          type: 'messages_deleted'
          assistantId: string
          messageIds: string[]
          clearAll: boolean
          updatedAt: number
      }
    | {
          revision: number
          type: 'briefing_task'
          task: SyncedAiBriefingTask
      }
    | {
          revision: number
          type: 'briefing_task_deleted'
          taskId: string
          updatedAt: number
      }

export type AiAssistantBroadcastFn = (event: AiAssistantSyncUpdateEvent, sourceSocketId?: string) => void

type PersistedAiAssistantStore = {
    version: number
    revision: number
    profiles: Record<string, SyncedAiAssistantProfile>
    messagesByAssistant: Record<string, SyncedAiAssistantMessage[]>
    briefingTasks: Record<string, SyncedAiBriefingTask>
    briefingClaims: Record<string, AiBriefingClaimRecord>
}

const STORE_VERSION = 1
const MAX_PROFILES = 16
const MAX_MESSAGES_PER_ASSISTANT = 2_000
const MAX_BRIEFING_TASKS = 50
const MAX_AVATAR_BASE64_LENGTH = 360_000
const MAX_SYSTEM_PROMPT_LENGTH = 16_000
const MAX_CONTENT_LENGTH = 120_000
const MAX_REASONING_LENGTH = 8_000
const MAX_IMAGE_PREVIEWS = 6
const MAX_IMAGE_PREVIEW_BASE64_LENGTH = 1_200_000
const MAX_FILE_ATTACHMENTS = 12
const MAX_EXCLUDED_ROOMS = 500
const CLAIM_TTL_MS = 14 * 24 * 60 * 60 * 1000
const DEFAULT_CLAIM_LEASE_MS = 10 * 60 * 1000

const clampString = (raw: unknown, maxLen: number, fallback = ''): string => {
    if (typeof raw !== 'string') return fallback
    return raw.length > maxLen ? raw.slice(0, maxLen) : raw
}

const sanitizeAssistantId = (raw: unknown): string => {
    const clean = clampString(raw, 64, PRIMARY_AI_ASSISTANT_ID)
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '')
    return clean || PRIMARY_AI_ASSISTANT_ID
}

const sanitizeRoomIdForAssistant = (raw: unknown, assistantId: string): number => {
    const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN
    if (Number.isSafeInteger(num) && num >= AI_ASSISTANT_ROOM_ID_BASE && num <= AI_ASSISTANT_ROOM_ID_MAX) {
        return num
    }
    if (assistantId === PRIMARY_AI_ASSISTANT_ID) {
        return PRIMARY_AI_ASSISTANT_ROOM_ID
    }
    const hash = crypto.createHash('sha1').update(assistantId).digest().readUInt32BE(0) % 900_000
    return AI_ASSISTANT_ROOM_ID_BASE + 100 + hash
}

const sanitizeRoomIdList = (raw: unknown, maxCount: number): number[] => {
    if (!Array.isArray(raw)) return []
    const out: number[] = []
    const seen = new Set<number>()
    for (const item of raw) {
        if (out.length >= maxCount) break
        const n = typeof item === 'number' ? item : typeof item === 'string' ? Number(item.trim()) : NaN
        if (!Number.isSafeInteger(n) || n === 0) continue
        if (seen.has(n)) continue
        seen.add(n)
        out.push(n)
    }
    return out
}

const sanitizeToolTraces = (raw: unknown): SyncedAiToolTrace[] => {
    if (!Array.isArray(raw)) return []
    const out: SyncedAiToolTrace[] = []
    for (const item of raw) {
        if (out.length >= 24) break
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        const statusRaw = clampString(obj.status, 16, 'done')
        const status: SyncedAiToolTrace['status'] =
            statusRaw === 'running' || statusRaw === 'error' ? statusRaw : 'done'
        out.push({
            id: clampString(obj.id, 64, `t_${out.length + 1}`),
            toolName: clampString(obj.toolName, 64, ''),
            label: clampString(obj.label, 120, ''),
            status,
            summary: clampString(obj.summary, 400, ''),
            durationMs:
                typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs)
                    ? Math.max(0, Math.round(obj.durationMs))
                    : 0,
        })
    }
    return out
}

const sanitizeJumpRefs = (raw: unknown): SyncedAiJumpRef[] => {
    if (!Array.isArray(raw)) return []
    const out: SyncedAiJumpRef[] = []
    const seen = new Set<string>()
    for (const item of raw) {
        if (out.length >= 60) break
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        const roomId = typeof obj.roomId === 'number' ? obj.roomId : Number(obj.roomId)
        const messageId = clampString(obj.messageId, 256, '').trim()
        if (!Number.isSafeInteger(roomId) || roomId === 0 || !messageId) continue
        const key = `${roomId}:${messageId}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({
            roomId,
            roomName: clampString(obj.roomName, 120, ''),
            messageId,
            label: clampString(obj.label, 120, ''),
            preview: clampString(obj.preview, 240, ''),
        })
    }
    return out
}

const sanitizeImagePreviews = (raw: unknown): SyncedAiImagePreview[] => {
    if (!Array.isArray(raw)) return []
    const out: SyncedAiImagePreview[] = []
    for (const item of raw) {
        if (out.length >= MAX_IMAGE_PREVIEWS) break
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        const base64Data = clampString(obj.base64Data, MAX_IMAGE_PREVIEW_BASE64_LENGTH, '').trim()
        if (!base64Data) continue
        const wRaw = typeof obj.width === 'number' ? obj.width : Number(obj.width)
        const hRaw = typeof obj.height === 'number' ? obj.height : Number(obj.height)
        const width = Number.isFinite(wRaw) && wRaw > 0 ? Math.min(16384, Math.round(wRaw)) : undefined
        const height = Number.isFinite(hRaw) && hRaw > 0 ? Math.min(16384, Math.round(hRaw)) : undefined
        out.push({
            label: clampString(obj.label, 80, `图片 ${out.length + 1}`),
            mimeType: clampString(obj.mimeType, 64, 'image/jpeg') || 'image/jpeg',
            base64Data,
            ...(width ? { width } : {}),
            ...(height ? { height } : {}),
        })
    }
    return out
}

const sanitizeFileAttachments = (raw: unknown): SyncedAiFileAttachment[] => {
    if (!Array.isArray(raw)) return []
    const out: SyncedAiFileAttachment[] = []
    const seen = new Set<string>()
    for (const item of raw) {
        if (out.length >= MAX_FILE_ATTACHMENTS) break
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        const relPath = clampString(obj.path, 512, '').replace(/\\/g, '/').replace(/^\/+/, '').trim()
        if (!relPath || relPath.includes('..') || seen.has(relPath)) continue
        seen.add(relPath)
        const fallbackName = relPath.split('/').pop() || 'file'
        const name = clampString(obj.name, 200, fallbackName).trim() || fallbackName
        const sizeRaw = typeof obj.size === 'number' ? obj.size : Number(obj.size)
        const size = Number.isFinite(sizeRaw) && sizeRaw >= 0 ? Math.min(500 * 1024 * 1024, Math.round(sizeRaw)) : 0
        out.push({
            path: relPath,
            name,
            size,
            mimeType: clampString(obj.mimeType, 128, 'application/octet-stream').trim() || 'application/octet-stream',
        })
    }
    return out
}

const sanitizeCustomPersonas = (raw: unknown): SyncedAiPersonaPreset[] => {
    if (!Array.isArray(raw)) return []
    const out: SyncedAiPersonaPreset[] = []
    const seen = new Set<string>()
    for (const item of raw) {
        if (out.length >= 30) break
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        const id = clampString(obj.id, 64, '').trim()
        const title = clampString(obj.title, 32, '').trim()
        if (!id || id === 'default' || !title || seen.has(id)) continue
        seen.add(id)
        const tempRaw = typeof obj.temperature === 'number' ? obj.temperature : Number(obj.temperature)
        const temperature = Number.isFinite(tempRaw) ? Math.min(2, Math.max(0, Math.round(tempRaw * 100) / 100)) : 0.6
        const tokRaw = typeof obj.maxContextTokens === 'number' ? obj.maxContextTokens : Number(obj.maxContextTokens)
        const maxContextTokens = Number.isFinite(tokRaw)
            ? Math.min(512_000, Math.max(1_000, Math.round(tokRaw)))
            : 16_000
        out.push({
            id,
            title,
            subtitle: clampString(obj.subtitle, 120, '').trim(),
            systemPrompt: clampString(obj.systemPrompt, MAX_SYSTEM_PROMPT_LENGTH, ''),
            temperature,
            maxContextTokens,
        })
    }
    return out
}

const sanitizeProfile = (raw: unknown, nowMs: number): SyncedAiAssistantProfile => {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const assistantId = sanitizeAssistantId(obj.assistantId)
    const roomId = sanitizeRoomIdForAssistant(obj.roomId, assistantId)
    const tempRaw = typeof obj.temperature === 'number' ? obj.temperature : Number(obj.temperature)
    const temperature = Number.isFinite(tempRaw) ? Math.min(2, Math.max(0, Math.round(tempRaw * 100) / 100)) : 0.6
    const maxTokRaw = typeof obj.maxContextTokens === 'number' ? obj.maxContextTokens : Number(obj.maxContextTokens)
    const maxContextTokens = Number.isFinite(maxTokRaw)
        ? Math.min(512_000, Math.max(1_000, Math.round(maxTokRaw)))
        : 16_000
    const maxCtxRaw =
        typeof obj.maxContextMessages === 'number' ? obj.maxContextMessages : Number(obj.maxContextMessages)
    const maxContextMessages = Number.isFinite(maxCtxRaw) ? Math.min(80, Math.max(4, Math.round(maxCtxRaw))) : 20
    const updatedAt =
        typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
            ? Math.round(obj.updatedAt)
            : nowMs
    const lastReadTime =
        typeof obj.lastReadTime === 'number' && Number.isFinite(obj.lastReadTime) && obj.lastReadTime >= 0
            ? Math.round(obj.lastReadTime)
            : 0
    const followUpRaw = clampString(obj.followUpMode, 16, 'queue').trim().toLowerCase()
    const followUpMode: SyncedAiFollowUpMode =
        followUpRaw === 'steer' || followUpRaw === 'interrupt' || followUpRaw === 'immediate' ? 'steer' : 'queue'
    const displayStyleRaw = clampString(obj.displayStyle, 24, 'bubble').trim().toLowerCase()
    const displayStyle: SyncedAiDisplayStyle =
        displayStyleRaw === 'fullscreen' ||
        displayStyleRaw === 'full' ||
        displayStyleRaw === 'document' ||
        displayStyleRaw === 'immersive'
            ? 'fullscreen'
            : 'bubble'
    return {
        assistantId,
        roomId,
        enabled: obj.enabled !== false,
        name: clampString(obj.name, 48, 'Hikaria 助手').trim() || 'Hikaria 助手',
        subtitle: clampString(obj.subtitle, 120, '内置 AI 聊天与站内情报助手').trim(),
        avatarBase64: clampString(obj.avatarBase64, MAX_AVATAR_BASE64_LENGTH, '').trim(),
        systemPrompt: clampString(obj.systemPrompt, MAX_SYSTEM_PROMPT_LENGTH, ''),
        temperature,
        maxContextTokens,
        maxContextMessages,
        customPersonas: sanitizeCustomPersonas(obj.customPersonas),
        followUpMode,
        displayStyle,
        pinned: obj.pinned !== false,
        muted: obj.muted === true,
        allowListChatsTool: obj.allowListChatsTool !== false,
        allowReadMessagesTool: obj.allowReadMessagesTool !== false,
        allowSearchHistoryTool: obj.allowSearchHistoryTool !== false,
        allowSummarizeTool: obj.allowSummarizeTool !== false,
        allowWorkspaceFilesTool: obj.allowWorkspaceFilesTool !== false,
        allowWorkspaceShellTool: obj.allowWorkspaceShellTool !== false,
        allowWebSearchTool: obj.allowWebSearchTool !== false,
        excludedRoomIds: sanitizeRoomIdList(obj.excludedRoomIds, MAX_EXCLUDED_ROOMS),
        preferredModelId: clampString(obj.preferredModelId, 128, '').trim(),
        lastReadTime,
        updatedAt,
    }
}

const sanitizeMessage = (raw: unknown, nowMs: number): SyncedAiAssistantMessage => {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const id = clampString(obj.id, 128, '').trim() || `ai_${nowMs}_${crypto.randomBytes(4).toString('hex')}`
    const assistantId = sanitizeAssistantId(obj.assistantId)
    const roleRaw = clampString(obj.role, 24, 'assistant').trim()
    const role: SyncedAiAssistantMessageRole =
        roleRaw === 'user' || roleRaw === 'divider' || roleRaw === 'briefing' ? roleRaw : 'assistant'
    const createdAt =
        typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) && obj.createdAt > 0
            ? Math.round(obj.createdAt)
            : nowMs
    const updatedAt =
        typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
            ? Math.round(obj.updatedAt)
            : createdAt
    const clampNonNegInt = (val: unknown, max: number): number => {
        const n = typeof val === 'number' ? val : Number(val)
        return Number.isFinite(n) && n > 0 ? Math.min(max, Math.round(n)) : 0
    }
    const tpsRaw = typeof obj.tokensPerSecond === 'number' ? obj.tokensPerSecond : Number(obj.tokensPerSecond)
    const tokensPerSecond = Number.isFinite(tpsRaw) && tpsRaw > 0 ? Math.min(9999, Math.round(tpsRaw * 10) / 10) : 0
    return {
        id,
        assistantId,
        role,
        content: clampString(obj.content, MAX_CONTENT_LENGTH, ''),
        reasoningSummary: clampString(obj.reasoningSummary, MAX_REASONING_LENGTH, ''),
        toolTraces: sanitizeToolTraces(obj.toolTraces),
        jumpRefs: sanitizeJumpRefs(obj.jumpRefs),
        imagePreviews: sanitizeImagePreviews(obj.imagePreviews),
        fileAttachments: sanitizeFileAttachments(obj.fileAttachments),
        briefingTaskId: clampString(obj.briefingTaskId, 96, '').trim(),
        briefingTitle: clampString(obj.briefingTitle, 120, '').trim(),
        modelLabel: clampString(obj.modelLabel, 120, '').trim(),
        inputTokens: clampNonNegInt(obj.inputTokens, 50_000_000),
        outputTokens: clampNonNegInt(obj.outputTokens, 50_000_000),
        contextUsedTokens: clampNonNegInt(obj.contextUsedTokens, 50_000_000),
        contextLimitTokens: clampNonNegInt(obj.contextLimitTokens, 50_000_000),
        tokensPerSecond,
        createdAt,
        updatedAt,
        deleted: obj.deleted === true,
    }
}

const sanitizeBriefingTask = (raw: unknown, nowMs: number): SyncedAiBriefingTask => {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const id = clampString(obj.id, 96, '').trim() || `brief_${nowMs}_${crypto.randomBytes(3).toString('hex')}`
    const assistantId = sanitizeAssistantId(obj.assistantId)
    const hourRaw = typeof obj.hour === 'number' ? obj.hour : Number(obj.hour)
    const minuteRaw = typeof obj.minute === 'number' ? obj.minute : Number(obj.minute)
    const hour = Number.isFinite(hourRaw) ? Math.min(23, Math.max(0, Math.round(hourRaw))) : 8
    const minute = Number.isFinite(minuteRaw) ? Math.min(59, Math.max(0, Math.round(minuteRaw))) : 30
    const daysOfWeek = Array.isArray(obj.daysOfWeek)
        ? Array.from(
              new Set(
                  obj.daysOfWeek
                      .map((d) => (typeof d === 'number' ? Math.round(d) : Number(d)))
                      .filter((d) => Number.isInteger(d) && d >= 1 && d <= 7),
              ),
          ).sort((a, b) => a - b)
        : []
    const scopeRaw = clampString(obj.scopeMode, 32, 'selected_rooms')
    const scopeMode: SyncedAiBriefingScopeMode =
        scopeRaw === 'pinned_rooms' || scopeRaw === 'unmuted_rooms' || scopeRaw === 'all_active'
            ? scopeRaw
            : 'selected_rooms'
    const lookbackRaw = clampString(obj.lookbackMode, 32, 'since_last')
    const lookbackMode: SyncedAiBriefingLookbackMode =
        lookbackRaw === 'last_12h' || lookbackRaw === 'last_24h' || lookbackRaw === 'today' || lookbackRaw === 'last_7d'
            ? lookbackRaw
            : 'since_last'
    const detailLevel: SyncedAiBriefingDetailLevel = obj.detailLevel === 'detailed' ? 'detailed' : 'concise'
    const catchUpRaw = typeof obj.catchUpHours === 'number' ? obj.catchUpHours : Number(obj.catchUpHours)
    const catchUpHours = Number.isFinite(catchUpRaw) ? Math.min(72, Math.max(0, Math.round(catchUpRaw))) : 6
    const updatedAt =
        typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
            ? Math.round(obj.updatedAt)
            : nowMs
    return {
        id,
        assistantId,
        title: clampString(obj.title, 64, 'AI 简报').trim() || 'AI 简报',
        enabled: obj.enabled !== false,
        hour,
        minute,
        daysOfWeek,
        scopeMode,
        roomIds: sanitizeRoomIdList(obj.roomIds, 200),
        lookbackMode,
        detailLevel,
        includeImages: obj.includeImages === true,
        customFocus: clampString(obj.customFocus, 1_000, '').trim(),
        skipWhenQuiet: obj.skipWhenQuiet !== false,
        catchUpHours,
        lastRunSlotKey: clampString(obj.lastRunSlotKey, 64, '').trim(),
        lastCoveredUntilMs:
            typeof obj.lastCoveredUntilMs === 'number' && Number.isFinite(obj.lastCoveredUntilMs)
                ? Math.max(0, Math.round(obj.lastCoveredUntilMs))
                : 0,
        lastRunAt:
            typeof obj.lastRunAt === 'number' && Number.isFinite(obj.lastRunAt)
                ? Math.max(0, Math.round(obj.lastRunAt))
                : 0,
        lastStatus: clampString(obj.lastStatus, 32, '').trim(),
        lastError: clampString(obj.lastError, 400, '').trim(),
        updatedAt,
    }
}

export class AiAssistantSyncManager {
    private readonly filePath: string
    private store: PersistedAiAssistantStore
    private broadcastHandler: AiAssistantBroadcastFn | null = null

    constructor(filePath?: string) {
        this.filePath = path.resolve(filePath || path.join('data', 'ai_assistant.json'))
        this.store = this.loadFromDisk()
    }

    setBroadcastHandler(handler: AiAssistantBroadcastFn | null) {
        this.broadcastHandler = handler
    }

    private createEmptyStore(): PersistedAiAssistantStore {
        return {
            version: STORE_VERSION,
            revision: 0,
            profiles: {},
            messagesByAssistant: {},
            briefingTasks: {},
            briefingClaims: {},
        }
    }

    private loadFromDisk(): PersistedAiAssistantStore {
        try {
            if (!fs.existsSync(this.filePath)) {
                return this.createEmptyStore()
            }
            const raw = fs.readFileSync(this.filePath, 'utf-8')
            const parsed = JSON.parse(raw) as Partial<PersistedAiAssistantStore>
            const nowMs = Date.now()
            const next = this.createEmptyStore()
            next.revision =
                typeof parsed.revision === 'number' && Number.isFinite(parsed.revision) && parsed.revision >= 0
                    ? Math.round(parsed.revision)
                    : 0
            if (parsed.profiles && typeof parsed.profiles === 'object') {
                for (const [, value] of Object.entries(parsed.profiles)) {
                    if (Object.keys(next.profiles).length >= MAX_PROFILES) break
                    const profile = sanitizeProfile(value, nowMs)
                    next.profiles[profile.assistantId] = profile
                }
            }
            if (parsed.messagesByAssistant && typeof parsed.messagesByAssistant === 'object') {
                for (const [aid, list] of Object.entries(parsed.messagesByAssistant)) {
                    if (!Array.isArray(list)) continue
                    const cleanAid = sanitizeAssistantId(aid)
                    const sanitized = list
                        .map((item) => sanitizeMessage(item, nowMs))
                        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
                        .slice(-MAX_MESSAGES_PER_ASSISTANT)
                    next.messagesByAssistant[cleanAid] = sanitized
                }
            }
            if (parsed.briefingTasks && typeof parsed.briefingTasks === 'object') {
                for (const [, value] of Object.entries(parsed.briefingTasks)) {
                    if (Object.keys(next.briefingTasks).length >= MAX_BRIEFING_TASKS) break
                    const task = sanitizeBriefingTask(value, nowMs)
                    next.briefingTasks[task.id] = task
                }
            }
            if (parsed.briefingClaims && typeof parsed.briefingClaims === 'object') {
                for (const [k, v] of Object.entries(parsed.briefingClaims)) {
                    if (!v || typeof v !== 'object') continue
                    const rec = v as Partial<AiBriefingClaimRecord>
                    const claimedAt = typeof rec.claimedAt === 'number' ? rec.claimedAt : 0
                    if (nowMs - claimedAt > CLAIM_TTL_MS) continue
                    next.briefingClaims[k] = {
                        taskId: clampString(rec.taskId, 96, ''),
                        slotKey: clampString(rec.slotKey, 64, ''),
                        deviceId: clampString(rec.deviceId, 96, ''),
                        claimedAt,
                        leaseUntil: typeof rec.leaseUntil === 'number' ? rec.leaseUntil : claimedAt,
                        completed: rec.completed === true,
                    }
                }
            }
            return next
        } catch (error) {
            console.warn('[aiAssistantSync] failed to load store, starting fresh:', error)
            return this.createEmptyStore()
        }
    }

    private persistToDisk() {
        const dir = path.dirname(this.filePath)
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true })
        }
        const tmpPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
        fs.writeFileSync(tmpPath, JSON.stringify(this.store), 'utf-8')
        fs.renameSync(tmpPath, this.filePath)
    }

    getSnapshot(): AiAssistantSyncSnapshot {
        const profiles = Object.values(this.store.profiles).map((p) => ({
            ...p,
            excludedRoomIds: [...p.excludedRoomIds],
            customPersonas: p.customPersonas.map((item) => ({ ...item })),
        }))
        const messagesByAssistant: Record<string, SyncedAiAssistantMessage[]> = {}
        for (const [aid, list] of Object.entries(this.store.messagesByAssistant)) {
            messagesByAssistant[aid] = list
                .filter((m) => !m.deleted)
                .map((m) => ({
                    ...m,
                    imagePreviews: (m.imagePreviews || []).map((img) => ({ ...img })),
                    fileAttachments: (m.fileAttachments || []).map((f) => ({ ...f })),
                }))
        }
        const briefingTasks = Object.values(this.store.briefingTasks)
            .map((t) => ({ ...t, daysOfWeek: [...t.daysOfWeek], roomIds: [...t.roomIds] }))
            .sort((a, b) => a.hour - b.hour || a.minute - b.minute || a.id.localeCompare(b.id))
        return {
            revision: this.store.revision,
            serverTime: Date.now(),
            profiles,
            messagesByAssistant,
            briefingTasks,
        }
    }

    upsertProfile(
        raw: unknown,
        sourceSocketId?: string,
    ): { ok: true; applied: boolean; revision: number; profile: SyncedAiAssistantProfile } {
        const nowMs = Date.now()
        const incoming = sanitizeProfile(raw, nowMs)
        const existing = this.store.profiles[incoming.assistantId]
        if (!existing && Object.keys(this.store.profiles).length >= MAX_PROFILES) {
            throw new Error(`最多支持同步 ${MAX_PROFILES} 个 AI 助手配置`)
        }
        if (existing && incoming.updatedAt < existing.updatedAt) {
            // Even when full profile payload is older (e.g. slight cross-device clock skew),
            // never discard a monotonically newer lastReadTime read receipt.
            if (incoming.lastReadTime > existing.lastReadTime) {
                const updatedRead: SyncedAiAssistantProfile = {
                    ...existing,
                    lastReadTime: incoming.lastReadTime,
                }
                this.store.profiles[updatedRead.assistantId] = updatedRead
                this.store.revision += 1
                this.persistToDisk()
                const event: AiAssistantSyncUpdateEvent = {
                    revision: this.store.revision,
                    type: 'profile',
                    profile: {
                        ...updatedRead,
                        excludedRoomIds: [...updatedRead.excludedRoomIds],
                        customPersonas: updatedRead.customPersonas.map((item) => ({ ...item })),
                    },
                }
                this.broadcastHandler?.(event, sourceSocketId)
                return { ok: true, applied: true, revision: this.store.revision, profile: event.profile }
            }
            return {
                ok: true,
                applied: false,
                revision: this.store.revision,
                profile: {
                    ...existing,
                    excludedRoomIds: [...existing.excludedRoomIds],
                    customPersonas: existing.customPersonas.map((item) => ({ ...item })),
                },
            }
        }
        const merged: SyncedAiAssistantProfile = {
            ...incoming,
            lastReadTime: Math.max(existing?.lastReadTime || 0, incoming.lastReadTime),
            updatedAt: Math.max(nowMs, incoming.updatedAt),
        }
        this.store.profiles[merged.assistantId] = merged
        this.store.revision += 1
        this.persistToDisk()
        const event: AiAssistantSyncUpdateEvent = {
            revision: this.store.revision,
            type: 'profile',
            profile: {
                ...merged,
                excludedRoomIds: [...merged.excludedRoomIds],
                customPersonas: merged.customPersonas.map((item) => ({ ...item })),
            },
        }
        this.broadcastHandler?.(event, sourceSocketId)
        return { ok: true, applied: true, revision: this.store.revision, profile: event.profile }
    }

    upsertMessage(
        raw: unknown,
        sourceSocketId?: string,
    ): { ok: true; revision: number; message: SyncedAiAssistantMessage } {
        const nowMs = Date.now()
        const incoming = sanitizeMessage(raw, nowMs)
        const list = this.store.messagesByAssistant[incoming.assistantId] || []
        const existingIdx = list.findIndex((m) => m.id === incoming.id)
        let appliedMessage = incoming
        if (existingIdx >= 0) {
            const existing = list[existingIdx]
            if (!sourceSocketId) {
                appliedMessage = {
                    ...incoming,
                    updatedAt: Math.max(incoming.updatedAt, nowMs, existing.updatedAt + 1),
                }
                list[existingIdx] = appliedMessage
            } else if (incoming.updatedAt >= existing.updatedAt) {
                list[existingIdx] = incoming
            } else {
                appliedMessage = existing
            }
        } else {
            list.push(incoming)
        }
        list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        if (list.length > MAX_MESSAGES_PER_ASSISTANT) {
            list.splice(0, list.length - MAX_MESSAGES_PER_ASSISTANT)
        }
        this.store.messagesByAssistant[incoming.assistantId] = list
        this.store.revision += 1
        this.persistToDisk()
        const event: AiAssistantSyncUpdateEvent = {
            revision: this.store.revision,
            type: 'message',
            assistantId: appliedMessage.assistantId,
            message: { ...appliedMessage },
        }
        this.broadcastHandler?.(event, sourceSocketId)
        return { ok: true, revision: this.store.revision, message: event.message }
    }

    deleteMessages(
        input: { assistantId?: unknown; messageIds?: unknown; clearAll?: unknown },
        sourceSocketId?: string,
    ): { ok: true; revision: number; deletedCount: number } {
        const nowMs = Date.now()
        const assistantId = sanitizeAssistantId(input.assistantId)
        const clearAll = input.clearAll === true
        const list = this.store.messagesByAssistant[assistantId] || []
        let deletedIds: string[] = []
        if (clearAll) {
            deletedIds = list.filter((m) => !m.deleted).map((m) => m.id)
            this.store.messagesByAssistant[assistantId] = []
        } else if (Array.isArray(input.messageIds)) {
            const idSet = new Set(
                input.messageIds.map((id) => clampString(id, 128, '').trim()).filter((id) => id.length > 0),
            )
            if (idSet.size > 0) {
                const kept: SyncedAiAssistantMessage[] = []
                for (const msg of list) {
                    if (idSet.has(msg.id)) {
                        deletedIds.push(msg.id)
                    } else {
                        kept.push(msg)
                    }
                }
                this.store.messagesByAssistant[assistantId] = kept
            }
        }
        if (deletedIds.length === 0 && !clearAll) {
            return { ok: true, revision: this.store.revision, deletedCount: 0 }
        }
        this.store.revision += 1
        this.persistToDisk()
        this.broadcastHandler?.(
            {
                revision: this.store.revision,
                type: 'messages_deleted',
                assistantId,
                messageIds: deletedIds,
                clearAll,
                updatedAt: nowMs,
            },
            sourceSocketId,
        )
        return { ok: true, revision: this.store.revision, deletedCount: deletedIds.length }
    }

    upsertBriefingTask(
        raw: unknown,
        sourceSocketId?: string,
    ): { ok: true; revision: number; task: SyncedAiBriefingTask } {
        const nowMs = Date.now()
        const incoming = sanitizeBriefingTask(raw, nowMs)
        const existing = this.store.briefingTasks[incoming.id]
        if (!existing && Object.keys(this.store.briefingTasks).length >= MAX_BRIEFING_TASKS) {
            throw new Error(`最多支持创建 ${MAX_BRIEFING_TASKS} 个定时简报任务`)
        }
        const merged: SyncedAiBriefingTask = {
            ...incoming,
            updatedAt: Math.max(nowMs, incoming.updatedAt),
        }
        this.store.briefingTasks[merged.id] = merged
        this.store.revision += 1
        this.persistToDisk()
        const event: AiAssistantSyncUpdateEvent = {
            revision: this.store.revision,
            type: 'briefing_task',
            task: { ...merged, daysOfWeek: [...merged.daysOfWeek], roomIds: [...merged.roomIds] },
        }
        this.broadcastHandler?.(event, sourceSocketId)
        return { ok: true, revision: this.store.revision, task: event.task }
    }

    deleteBriefingTask(taskIdRaw: unknown, sourceSocketId?: string): { ok: true; revision: number; removed: boolean } {
        const taskId = clampString(taskIdRaw, 96, '').trim()
        if (!taskId || !this.store.briefingTasks[taskId]) {
            return { ok: true, revision: this.store.revision, removed: false }
        }
        delete this.store.briefingTasks[taskId]
        this.store.revision += 1
        this.persistToDisk()
        this.broadcastHandler?.(
            {
                revision: this.store.revision,
                type: 'briefing_task_deleted',
                taskId,
                updatedAt: Date.now(),
            },
            sourceSocketId,
        )
        return { ok: true, revision: this.store.revision, removed: true }
    }

    claimBriefingRun(input: { taskId?: unknown; slotKey?: unknown; deviceId?: unknown; leaseMs?: unknown }): {
        ok: true
        granted: boolean
        ownerDeviceId: string
        completed: boolean
    } {
        const nowMs = Date.now()
        const taskId = clampString(input.taskId, 96, '').trim()
        const slotKey = clampString(input.slotKey, 64, '').trim()
        const deviceId = clampString(input.deviceId, 96, '').trim() || 'unknown'
        const leaseRaw = typeof input.leaseMs === 'number' ? input.leaseMs : DEFAULT_CLAIM_LEASE_MS
        const leaseMs = Math.min(30 * 60 * 1000, Math.max(30 * 1000, Math.round(leaseRaw)))
        if (!taskId || !slotKey) {
            return { ok: true, granted: false, ownerDeviceId: '', completed: false }
        }
        const key = `${taskId}:${slotKey}`
        const existing = this.store.briefingClaims[key]
        if (existing) {
            if (existing.completed) {
                return { ok: true, granted: false, ownerDeviceId: existing.deviceId, completed: true }
            }
            if (existing.deviceId !== deviceId && existing.leaseUntil > nowMs) {
                return { ok: true, granted: false, ownerDeviceId: existing.deviceId, completed: false }
            }
        }
        this.store.briefingClaims[key] = {
            taskId,
            slotKey,
            deviceId,
            claimedAt: nowMs,
            leaseUntil: nowMs + leaseMs,
            completed: false,
        }
        this.pruneExpiredClaims(nowMs)
        const task = this.store.briefingTasks[taskId]
        if (task) {
            task.lastStatus = 'running'
            task.lastRunAt = nowMs
            task.updatedAt = nowMs
        }
        this.persistToDisk()
        return { ok: true, granted: true, ownerDeviceId: deviceId, completed: false }
    }

    finishBriefingRun(
        input: {
            taskId?: unknown
            slotKey?: unknown
            deviceId?: unknown
            status?: unknown
            coveredUntilMs?: unknown
            error?: unknown
        },
        sourceSocketId?: string,
    ): { ok: true; revision: number } {
        const nowMs = Date.now()
        const taskId = clampString(input.taskId, 96, '').trim()
        const slotKey = clampString(input.slotKey, 64, '').trim()
        const status = clampString(input.status, 32, 'success').trim() || 'success'
        const error = clampString(input.error, 400, '').trim()
        const coveredUntilMs =
            typeof input.coveredUntilMs === 'number' && Number.isFinite(input.coveredUntilMs)
                ? Math.max(0, Math.round(input.coveredUntilMs))
                : 0
        if (taskId && slotKey) {
            const key = `${taskId}:${slotKey}`
            const existing = this.store.briefingClaims[key]
            if (status === 'error') {
                // 出错时释放租约允许后续重试
                if (existing) existing.leaseUntil = nowMs
            } else {
                this.store.briefingClaims[key] = {
                    taskId,
                    slotKey,
                    deviceId: clampString(input.deviceId, 96, existing?.deviceId || 'unknown'),
                    claimedAt: existing?.claimedAt || nowMs,
                    leaseUntil: nowMs,
                    completed: true,
                }
            }
        }
        const task = taskId ? this.store.briefingTasks[taskId] : undefined
        if (task) {
            task.lastStatus = status
            task.lastError = status === 'error' ? error : ''
            task.lastRunAt = nowMs
            if (status !== 'error') {
                if (slotKey) task.lastRunSlotKey = slotKey
                if (coveredUntilMs > 0) task.lastCoveredUntilMs = Math.max(task.lastCoveredUntilMs, coveredUntilMs)
            }
            task.updatedAt = nowMs
            this.store.revision += 1
            this.persistToDisk()
            this.broadcastHandler?.(
                {
                    revision: this.store.revision,
                    type: 'briefing_task',
                    task: { ...task, daysOfWeek: [...task.daysOfWeek], roomIds: [...task.roomIds] },
                },
                sourceSocketId,
            )
            return { ok: true, revision: this.store.revision }
        }
        this.persistToDisk()
        return { ok: true, revision: this.store.revision }
    }

    private pruneExpiredClaims(nowMs: number) {
        for (const [k, rec] of Object.entries(this.store.briefingClaims)) {
            if (nowMs - rec.claimedAt > CLAIM_TTL_MS) {
                delete this.store.briefingClaims[k]
            }
        }
    }
}

let singletonManager: AiAssistantSyncManager | null = null
let singletonPath: string | null = null

export const getAiAssistantSyncManager = (filePath?: string): AiAssistantSyncManager => {
    const resolved = path.resolve(filePath || path.join('data', 'ai_assistant.json'))
    if (!singletonManager || singletonPath !== resolved) {
        singletonManager = new AiAssistantSyncManager(resolved)
        singletonPath = resolved
    }
    return singletonManager
}

export const resetAiAssistantSyncManager = () => {
    singletonManager?.setBroadcastHandler(null)
    singletonManager = null
    singletonPath = null
}
