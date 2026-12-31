import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

export type SyncedAiApiFormat = 'openai_compatible' | 'anthropic' | 'gemini'

export type SyncedAiModelConfig = {
    apiFormat: SyncedAiApiFormat
    baseUrl: string
    apiKey: string
    model: string
}

export type SyncedAiModelProfile = {
    id: string
    name: string
    config: SyncedAiModelConfig
}

export type SyncedAiModelSlots = {
    chatProfileId: string
    summaryProfileId: string
    searchProfileId: string
    briefingProfileId: string
}

export type SyncedAiModelSlot = 'chat' | 'summary' | 'search' | 'briefing'

export type SyncedAiConfig = {
    version: number
    profiles: SyncedAiModelProfile[]
    slots: SyncedAiModelSlots
    updatedAt: number
}

export type AiConfigBroadcastFn = (config: SyncedAiConfig, sourceSocketId?: string) => void

export const DEFAULT_AI_MODEL_PROFILE_ID = 'default'
const AI_CONFIG_VERSION = 2
const MAX_MODEL_PROFILES = 24

const clampString = (raw: unknown, maxLen: number, fallback = ''): string => {
    if (typeof raw !== 'string') return fallback
    return raw.length > maxLen ? raw.slice(0, maxLen) : raw
}

const sanitizeApiFormat = (raw: unknown): SyncedAiApiFormat => {
    const clean = clampString(raw, 32, 'openai_compatible').trim().toLowerCase()
    if (clean === 'anthropic') return 'anthropic'
    if (clean === 'gemini') return 'gemini'
    return 'openai_compatible'
}

export const sanitizeAiModelConfig = (raw: unknown): SyncedAiModelConfig => {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    return {
        apiFormat: sanitizeApiFormat(obj.apiFormat),
        baseUrl: clampString(obj.baseUrl, 512, '').trim().replace(/\/+$/, ''),
        apiKey: clampString(obj.apiKey, 512, '').trim(),
        model: clampString(obj.model, 160, '').trim(),
    }
}

export const isAiModelConfigConfigured = (cfg: SyncedAiModelConfig | null | undefined): boolean =>
    Boolean(cfg && cfg.baseUrl.trim() && cfg.model.trim())

export const sanitizeAiConfig = (raw: unknown, fallbackUpdatedAt = 0): SyncedAiConfig => {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const profiles: SyncedAiModelProfile[] = []
    const seen = new Set<string>()

    if (Array.isArray(obj.profiles)) {
        for (const item of obj.profiles) {
            if (profiles.length >= MAX_MODEL_PROFILES) break
            if (!item || typeof item !== 'object') continue
            const pObj = item as Record<string, unknown>
            const id = clampString(pObj.id, 64, '').trim()
            if (!id || seen.has(id)) continue
            seen.add(id)
            const configSource = pObj.config && typeof pObj.config === 'object' ? pObj.config : pObj
            const config = sanitizeAiModelConfig(configSource)
            const name = clampString(pObj.name, 64, '').trim() || config.model || '默认模型'
            profiles.push({ id, name, config })
        }
    }

    // 兼容 v1 单模型格式
    if (profiles.length === 0 && obj.defaultModel && typeof obj.defaultModel === 'object') {
        const legacy = sanitizeAiModelConfig(obj.defaultModel)
        if (legacy.baseUrl || legacy.model || legacy.apiKey) {
            profiles.push({
                id: DEFAULT_AI_MODEL_PROFILE_ID,
                name: legacy.model || '默认模型',
                config: legacy,
            })
        }
    }

    const validIds = new Set(profiles.map((p) => p.id))
    const rawSlots = obj.slots && typeof obj.slots === 'object' ? (obj.slots as Record<string, unknown>) : {}
    const pickSlot = (rawId: unknown, fallback: string): string => {
        const clean = clampString(rawId, 64, '').trim()
        return clean && validIds.has(clean) ? clean : fallback
    }
    const primaryFallback = profiles.find((p) => isAiModelConfigConfigured(p.config))?.id || profiles[0]?.id || ''
    const chatProfileId = pickSlot(rawSlots.chatProfileId, primaryFallback)
    const slots: SyncedAiModelSlots = {
        chatProfileId,
        summaryProfileId: pickSlot(rawSlots.summaryProfileId, ''),
        searchProfileId: pickSlot(rawSlots.searchProfileId, ''),
        briefingProfileId: pickSlot(rawSlots.briefingProfileId, ''),
    }

    const updatedRaw = typeof obj.updatedAt === 'number' ? obj.updatedAt : Number(obj.updatedAt)
    const updatedAt =
        Number.isFinite(updatedRaw) && updatedRaw > 0
            ? Math.round(updatedRaw)
            : Math.max(0, Math.round(fallbackUpdatedAt))

    return {
        version: AI_CONFIG_VERSION,
        profiles,
        slots,
        updatedAt,
    }
}

export const isAiConfigConfigured = (cfg: SyncedAiConfig): boolean =>
    cfg.profiles.some((p) => isAiModelConfigConfigured(p.config))

export const resolveAiProfileForSlot = (
    cfg: SyncedAiConfig,
    slot: SyncedAiModelSlot,
    overrideProfileId = '',
): SyncedAiModelProfile | null => {
    const cleanOverride = overrideProfileId.trim()
    if (cleanOverride) {
        const matched = cfg.profiles.find((p) => p.id === cleanOverride && isAiModelConfigConfigured(p.config))
        if (matched) return matched
    }
    const slotId =
        slot === 'chat'
            ? cfg.slots.chatProfileId
            : slot === 'summary'
              ? cfg.slots.summaryProfileId
              : slot === 'search'
                ? cfg.slots.searchProfileId
                : cfg.slots.briefingProfileId
    if (slotId) {
        const matched = cfg.profiles.find((p) => p.id === slotId && isAiModelConfigConfigured(p.config))
        if (matched) return matched
    }
    if (cfg.slots.chatProfileId) {
        const primary = cfg.profiles.find(
            (p) => p.id === cfg.slots.chatProfileId && isAiModelConfigConfigured(p.config),
        )
        if (primary) return primary
    }
    return cfg.profiles.find((p) => isAiModelConfigConfigured(p.config)) || null
}

export class AiConfigManager {
    private readonly filePath: string
    private state: SyncedAiConfig
    private broadcastHandler: AiConfigBroadcastFn | null = null

    constructor(filePath?: string) {
        this.filePath = path.resolve(filePath || path.join('data', 'ai_config.json'))
        this.state = this.loadFromDisk()
    }

    setBroadcastHandler(handler: AiConfigBroadcastFn | null) {
        this.broadcastHandler = handler
    }

    private loadFromDisk(): SyncedAiConfig {
        try {
            if (!fs.existsSync(this.filePath)) {
                return sanitizeAiConfig({}, 0)
            }
            const raw = fs.readFileSync(this.filePath, 'utf-8')
            return sanitizeAiConfig(JSON.parse(raw), 0)
        } catch (error) {
            console.warn('[aiConfig] failed to load ai_config.json, starting empty:', error)
            return sanitizeAiConfig({}, 0)
        }
    }

    private persistToDisk() {
        const dir = path.dirname(this.filePath)
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true })
        }
        const tmpPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
        fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), { encoding: 'utf-8', mode: 0o600 })
        fs.renameSync(tmpPath, this.filePath)
        try {
            fs.chmodSync(this.filePath, 0o600)
        } catch {
            // Windows 或只读文件系统忽略 chmod
        }
    }

    getConfig(): SyncedAiConfig {
        return {
            version: this.state.version,
            profiles: this.state.profiles.map((p) => ({ ...p, config: { ...p.config } })),
            slots: { ...this.state.slots },
            updatedAt: this.state.updatedAt,
        }
    }

    isConfigured(): boolean {
        return isAiConfigConfigured(this.state)
    }

    resolveProfile(slot: SyncedAiModelSlot, overrideProfileId = ''): SyncedAiModelProfile | null {
        const matched = resolveAiProfileForSlot(this.state, slot, overrideProfileId)
        return matched ? { ...matched, config: { ...matched.config } } : null
    }

    saveConfig(raw: unknown, sourceSocketId?: string): SyncedAiConfig {
        const now = Math.max(Date.now(), this.state.updatedAt + 1)
        const next = sanitizeAiConfig(raw, now)
        this.state = {
            ...next,
            updatedAt: now,
        }
        this.persistToDisk()
        const snapshot = this.getConfig()
        this.broadcastHandler?.(snapshot, sourceSocketId)
        return snapshot
    }
}

let singleton: AiConfigManager | null = null
let singletonPath: string | null = null

export const getAiConfigManager = (filePath?: string): AiConfigManager => {
    const resolved = path.resolve(filePath || path.join('data', 'ai_config.json'))
    if (!singleton || singletonPath !== resolved) {
        singleton = new AiConfigManager(resolved)
        singletonPath = resolved
    }
    return singleton
}

export const resetAiConfigManager = () => {
    singleton?.setBroadcastHandler(null)
    singleton = null
    singletonPath = null
}
