import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

export type SyncedAiApiFormat = 'openai_compatible' | 'anthropic' | 'gemini'

export type SyncedAiProviderConfig = {
    id: string
    name: string
    apiFormat: SyncedAiApiFormat
    baseUrl: string
    apiKey: string
}

export type SyncedAiModelConfig = {
    apiFormat: SyncedAiApiFormat
    baseUrl: string
    apiKey: string
    model: string
}

export type SyncedAiModelProfile = {
    id: string
    name: string
    providerId: string
    model: string
    config: SyncedAiModelConfig
}

export type SyncedAiModelSlots = {
    chatProfileId: string
    summaryProfileId: string
    searchProfileId: string
    briefingProfileId: string
}

export type SyncedAiModelSlot = 'chat' | 'summary' | 'search' | 'briefing'

export type SyncedAiWebSearchFormat = 'tools_search' | 'tavily' | 'bocha' | 'exa' | 'serper' | 'searxng'

export type SyncedAiWebSearchConfig = {
    enabled: boolean
    format: SyncedAiWebSearchFormat
    providerId: string
    searchEndpointUrl: string
    fetchEndpointUrl: string
    apiKey: string
    maxResults: number
    includeContent: boolean
}

export type SyncedAiConfig = {
    version: number
    providers: SyncedAiProviderConfig[]
    profiles: SyncedAiModelProfile[]
    slots: SyncedAiModelSlots
    webSearch: SyncedAiWebSearchConfig
    updatedAt: number
}

export type AiConfigBroadcastFn = (config: SyncedAiConfig, sourceSocketId?: string) => void

export const DEFAULT_AI_PROVIDER_ID = 'default_provider'
export const DEFAULT_AI_MODEL_PROFILE_ID = 'default'
const AI_CONFIG_VERSION = 3
const MAX_PROVIDERS = 16
const MAX_MODEL_PROFILES = 64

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

const formatLabel = (fmt: SyncedAiApiFormat): string => {
    if (fmt === 'anthropic') return 'Anthropic'
    if (fmt === 'gemini') return 'Gemini'
    return 'OpenAI 兼容'
}

const normalizeBaseUrlKey = (rawBaseUrl: string): string => {
    const trimmed = rawBaseUrl.trim().replace(/\/+$/, '')
    if (!trimmed) return ''
    try {
        const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
        const parsed = new URL(withScheme)
        return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '').toLowerCase()
    } catch {
        return trimmed.toLowerCase()
    }
}

export const inferAiProviderLabel = (rawBaseUrl: string, apiFormat: SyncedAiApiFormat): string => {
    const trimmed = rawBaseUrl.trim()
    if (!trimmed) return formatLabel(apiFormat)
    let host = ''
    try {
        const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
        host = new URL(withScheme).hostname.toLowerCase()
    } catch {
        return formatLabel(apiFormat)
    }
    if (!host) return formatLabel(apiFormat)
    if (host === 'api.openai.com') return 'OpenAI'
    if (host === 'api.anthropic.com') return 'Anthropic'
    if (host === 'generativelanguage.googleapis.com') return 'Google Gemini'
    if (host === 'api.deepseek.com') return 'DeepSeek'
    if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) return 'OpenRouter'
    if (host === 'api.siliconflow.cn' || host === 'api.siliconflow.com') return 'SiliconFlow'
    if (host === 'open.bigmodel.cn') return '智谱 AI'
    if (host === 'dashscope.aliyuncs.com') return '阿里云百炼'
    if (host === 'api.moonshot.cn' || host === 'api.moonshot.ai') return 'Moonshot'
    if (host === 'api.x.ai') return 'xAI'
    if (host === 'api.groq.com') return 'Groq'
    if (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        host.startsWith('192.168.') ||
        host.startsWith('10.')
    ) {
        return '本地接口'
    }
    return host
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

export const sanitizeAiWebSearchFormat = (raw: unknown): SyncedAiWebSearchFormat => {
    const clean = clampString(raw, 32, 'tools_search').trim().toLowerCase()
    if (clean === 'tavily') return 'tavily'
    if (clean === 'bocha') return 'bocha'
    if (clean === 'exa') return 'exa'
    if (clean === 'serper') return 'serper'
    if (clean === 'searxng') return 'searxng'
    return 'tools_search'
}

export const defaultAiWebSearchConfig = (): SyncedAiWebSearchConfig => ({
    enabled: false,
    format: 'tools_search',
    providerId: '',
    searchEndpointUrl: '',
    fetchEndpointUrl: '',
    apiKey: '',
    maxResults: 8,
    includeContent: false,
})

export const sanitizeAiWebSearchConfig = (raw: unknown, validProviderIds?: Set<string>): SyncedAiWebSearchConfig => {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const rawProviderId = clampString(obj.providerId, 64, '').trim()
    const providerId = rawProviderId && (!validProviderIds || validProviderIds.has(rawProviderId)) ? rawProviderId : ''
    const maxRaw = typeof obj.maxResults === 'number' ? obj.maxResults : Number(obj.maxResults)
    const maxResults = Number.isFinite(maxRaw) ? Math.min(20, Math.max(1, Math.round(maxRaw))) : 8
    return {
        enabled: obj.enabled === true,
        format: sanitizeAiWebSearchFormat(obj.format),
        providerId,
        searchEndpointUrl: clampString(obj.searchEndpointUrl, 512, '').trim().replace(/\/+$/, ''),
        fetchEndpointUrl: clampString(obj.fetchEndpointUrl, 512, '').trim().replace(/\/+$/, ''),
        apiKey: clampString(obj.apiKey, 512, '').trim(),
        maxResults,
        includeContent: obj.includeContent === true,
    }
}

export const isAiModelConfigConfigured = (cfg: SyncedAiModelConfig | null | undefined): boolean =>
    Boolean(cfg && cfg.baseUrl.trim() && cfg.model.trim())

export const sanitizeAiConfig = (raw: unknown, fallbackUpdatedAt = 0): SyncedAiConfig => {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}

    const providers: SyncedAiProviderConfig[] = []
    const seenProviderIds = new Set<string>()
    const providerById = new Map<string, SyncedAiProviderConfig>()
    const providerByKey = new Map<string, SyncedAiProviderConfig>()

    const endpointKey = (fmt: SyncedAiApiFormat, baseUrl: string, apiKey: string): string =>
        `${fmt}|${normalizeBaseUrlKey(baseUrl)}|${apiKey.trim()}`

    const registerProvider = (candidate: {
        id: string
        name: string
        apiFormat: SyncedAiApiFormat
        baseUrl: string
        apiKey: string
    }): SyncedAiProviderConfig | null => {
        if (providers.length >= MAX_PROVIDERS) return null
        const baseId =
            candidate.id.trim() ||
            (providers.length === 0 ? DEFAULT_AI_PROVIDER_ID : `provider_${providers.length + 1}`)
        let uniqueId = baseId
        let suffix = 2
        while (seenProviderIds.has(uniqueId)) {
            uniqueId = `${baseId}_${suffix}`
            suffix += 1
        }
        seenProviderIds.add(uniqueId)
        const baseUrl = candidate.baseUrl.trim().replace(/\/+$/, '')
        const apiKey = candidate.apiKey.trim()
        const name = candidate.name.trim() || inferAiProviderLabel(baseUrl, candidate.apiFormat)
        const clean: SyncedAiProviderConfig = {
            id: uniqueId,
            name,
            apiFormat: candidate.apiFormat,
            baseUrl,
            apiKey,
        }
        providers.push(clean)
        providerById.set(clean.id, clean)
        if (baseUrl || apiKey) {
            const key = endpointKey(clean.apiFormat, baseUrl, apiKey)
            if (!providerByKey.has(key)) providerByKey.set(key, clean)
        }
        return clean
    }

    if (Array.isArray(obj.providers)) {
        for (const item of obj.providers) {
            if (providers.length >= MAX_PROVIDERS) break
            if (!item || typeof item !== 'object') continue
            const pObj = item as Record<string, unknown>
            const apiFormat = sanitizeApiFormat(pObj.apiFormat)
            const baseUrl = clampString(pObj.baseUrl, 512, '').trim().replace(/\/+$/, '')
            const apiKey = clampString(pObj.apiKey, 512, '').trim()
            const name = clampString(pObj.name, 64, '').trim()
            if (!name && !baseUrl && !apiKey && obj.providers.length > 1) continue
            const id = clampString(pObj.id, 64, '').trim()
            registerProvider({ id, name, apiFormat, baseUrl, apiKey })
        }
    }

    const profiles: SyncedAiModelProfile[] = []
    const seenProfileIds = new Set<string>()

    const resolveOrSynthesizeProvider = (
        rawProviderId: string,
        fallbackConfig: SyncedAiModelConfig,
    ): SyncedAiProviderConfig | null => {
        const cleanPid = rawProviderId.trim()
        if (cleanPid && providerById.has(cleanPid)) {
            return providerById.get(cleanPid)!
        }
        if (fallbackConfig.baseUrl || fallbackConfig.apiKey) {
            const key = endpointKey(fallbackConfig.apiFormat, fallbackConfig.baseUrl, fallbackConfig.apiKey)
            const existing = providerByKey.get(key)
            if (existing) return existing
            return registerProvider({
                id: providers.length === 0 ? DEFAULT_AI_PROVIDER_ID : `provider_${providers.length + 1}`,
                name: inferAiProviderLabel(fallbackConfig.baseUrl, fallbackConfig.apiFormat),
                apiFormat: fallbackConfig.apiFormat,
                baseUrl: fallbackConfig.baseUrl,
                apiKey: fallbackConfig.apiKey,
            })
        }
        return null
    }

    if (Array.isArray(obj.profiles)) {
        for (const item of obj.profiles) {
            if (profiles.length >= MAX_MODEL_PROFILES) break
            if (!item || typeof item !== 'object') continue
            const pObj = item as Record<string, unknown>
            const id = clampString(pObj.id, 64, '').trim()
            if (!id || seenProfileIds.has(id)) continue
            seenProfileIds.add(id)
            const configSource = pObj.config && typeof pObj.config === 'object' ? pObj.config : pObj
            const rawCfg = sanitizeAiModelConfig(configSource)
            const model = clampString(pObj.model, 160, '').trim() || rawCfg.model
            const providerId = clampString(pObj.providerId, 64, '').trim()
            const provider = resolveOrSynthesizeProvider(providerId, rawCfg)
            const config: SyncedAiModelConfig = provider
                ? {
                      apiFormat: provider.apiFormat,
                      baseUrl: provider.baseUrl,
                      apiKey: provider.apiKey,
                      model,
                  }
                : { ...rawCfg, model }
            const name = clampString(pObj.name, 64, '').trim() || model || '默认模型'
            profiles.push({
                id,
                name,
                providerId: provider ? provider.id : providerId,
                model,
                config,
            })
        }
    }

    // 兼容 v1 单模型格式（仅当既无提供商也无模型时生效）
    if (providers.length === 0 && profiles.length === 0 && obj.defaultModel && typeof obj.defaultModel === 'object') {
        const legacy = sanitizeAiModelConfig(obj.defaultModel)
        if (legacy.baseUrl || legacy.model || legacy.apiKey) {
            const provider = resolveOrSynthesizeProvider('', legacy)
            profiles.push({
                id: DEFAULT_AI_MODEL_PROFILE_ID,
                name: legacy.model || '默认模型',
                providerId: provider ? provider.id : '',
                model: legacy.model,
                config: provider
                    ? {
                          apiFormat: provider.apiFormat,
                          baseUrl: provider.baseUrl,
                          apiKey: provider.apiKey,
                          model: legacy.model,
                      }
                    : legacy,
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
    const validProviderIds = new Set(providers.map((p) => p.id))
    const webSearch = sanitizeAiWebSearchConfig(obj.webSearch, validProviderIds)

    return {
        version: AI_CONFIG_VERSION,
        providers,
        profiles,
        slots,
        webSearch,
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
            providers: this.state.providers.map((p) => ({ ...p })),
            profiles: this.state.profiles.map((p) => ({ ...p, config: { ...p.config } })),
            slots: { ...this.state.slots },
            webSearch: { ...this.state.webSearch },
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
