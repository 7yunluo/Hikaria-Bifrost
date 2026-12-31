import dns from 'dns/promises'
import net from 'net'
import {
    type SyncedAiConfig,
    type SyncedAiProviderConfig,
    type SyncedAiWebSearchConfig,
    type SyncedAiWebSearchFormat,
    resolveAiProfileForSlot,
} from './aiConfigManager'

export type WebSearchHit = {
    title: string
    url: string
    snippet: string
    summary?: string
    content?: string
    date?: string
    siteName?: string
    score?: number
}

export type WebSearchResult = {
    ok: boolean
    format: SyncedAiWebSearchFormat
    query: string
    resolvedUrl: string
    results: WebSearchHit[]
    durationMs: number
}

export type WebFetchResult = {
    ok: boolean
    url: string
    title: string
    content: string
    via: 'tools_fetch' | 'direct_http'
    truncated: boolean
    durationMs: number
}

export type WebSearchTestResult = {
    ok: boolean
    message: string
    resolvedSearchUrl: string
    resolvedFetchUrl: string
    resultCount: number
    topTitle: string
    durationMs: number
}

export type ResolvedWebSearchEndpoints = {
    format: SyncedAiWebSearchFormat
    searchUrl: string
    fetchUrl: string
    apiKey: string
    sourceLabel: string
}

const DEFAULT_REQUEST_TIMEOUT_MS = 25_000
const MAX_FETCH_HTML_BYTES = 2 * 1024 * 1024 // 2 MiB raw HTML cap
const MAX_FETCH_TEXT_CHARS = 24_000
const MAX_RESULT_CONTENT_CHARS = 6_000
const MAX_RESULT_SUMMARY_CHARS = 1_200
const MAX_RESULT_SNIPPET_CHARS = 500

const looksLikeLocalHost = (rawAuthority: string): boolean => {
    const clean = rawAuthority.split('/')[0].split('?')[0].trim().toLowerCase()
    const host = clean.startsWith('[') ? clean.slice(1).split(']')[0] : clean.split(':')[0]
    if (!host) return false
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) return true
    if (host.startsWith('10.') || host.startsWith('192.168.')) return true
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return true
    return false
}

export const normalizeHttpEndpointUrl = (raw: string): string | null => {
    const trimmed = String(raw || '').trim()
    if (!trimmed) return null
    const withScheme = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : `${looksLikeLocalHost(trimmed) ? 'http' : 'https'}://${trimmed}`
    try {
        const parsed = new URL(withScheme)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
        if (!parsed.host) return null
        return parsed.toString().replace(/\/+$/, '')
    } catch {
        return null
    }
}

const stripChatApiSuffix = (url: string): string =>
    url
        .replace(/\/chat\/completions$/i, '')
        .replace(/\/responses$/i, '')
        .replace(/\/messages$/i, '')
        .replace(/\/models$/i, '')
        .replace(/\/+$/, '')

const resolveToolsSearchUrl = (rawBaseOrFull: string): string | null => {
    const normalized = normalizeHttpEndpointUrl(rawBaseOrFull)
    if (!normalized) return null
    const stripped = stripChatApiSuffix(normalized)
    if (/\/tools\/(?:search|search_pro)$/i.test(stripped) || /\/search$/i.test(stripped)) {
        return stripped
    }
    if (/\/tools$/i.test(stripped)) {
        return `${stripped}/search`
    }
    try {
        const parsed = new URL(stripped)
        const hasPath = parsed.pathname && parsed.pathname !== '/'
        return hasPath ? `${stripped}/tools/search` : `${stripped}/v1/tools/search`
    } catch {
        return `${stripped}/v1/tools/search`
    }
}

const resolveToolsFetchUrl = (rawFetchOrBase: string, fallbackSearchUrl: string): string => {
    const explicit = rawFetchOrBase.trim()
    if (explicit) {
        const normalized = normalizeHttpEndpointUrl(explicit)
        if (normalized) {
            const stripped = stripChatApiSuffix(normalized)
            if (/\/fetch$/i.test(stripped)) return stripped
            if (/\/tools$/i.test(stripped)) return `${stripped}/fetch`
            try {
                const parsed = new URL(stripped)
                const hasPath = parsed.pathname && parsed.pathname !== '/'
                return hasPath ? `${stripped}/tools/fetch` : `${stripped}/v1/tools/fetch`
            } catch {
                return `${stripped}/v1/tools/fetch`
            }
        }
    }
    if (/\/tools\/(?:search|search_pro)$/i.test(fallbackSearchUrl)) {
        return fallbackSearchUrl.replace(/\/tools\/(?:search|search_pro)$/i, '/tools/fetch')
    }
    return ''
}

export const resolveWebSearchEndpoints = (
    webSearch: SyncedAiWebSearchConfig,
    providers: SyncedAiProviderConfig[],
    activeChatProviderId = '',
): ResolvedWebSearchEndpoints | null => {
    const format = webSearch.format || 'tools_search'
    const explicitSearch = webSearch.searchEndpointUrl.trim()
    const explicitKey = webSearch.apiKey.trim()

    if (format === 'tools_search') {
        const matchedProvider =
            (webSearch.providerId && providers.find((p) => p.id === webSearch.providerId)) ||
            (!explicitSearch && activeChatProviderId && providers.find((p) => p.id === activeChatProviderId)) ||
            (!explicitSearch ? providers.find((p) => p.baseUrl.trim()) : undefined)

        const rawUrl = explicitSearch || matchedProvider?.baseUrl || ''
        const searchUrl = resolveToolsSearchUrl(rawUrl)
        if (!searchUrl) return null
        const fetchUrl = resolveToolsFetchUrl(webSearch.fetchEndpointUrl, searchUrl)
        const apiKey = explicitKey || matchedProvider?.apiKey || ''
        const sourceLabel = explicitSearch ? '自定义 v1/tools/search' : matchedProvider?.name || 'v1/tools/search'
        return { format, searchUrl, fetchUrl, apiKey, sourceLabel }
    }

    const normalized = normalizeHttpEndpointUrl(explicitSearch)
    if (!normalized) return null
    let searchUrl = normalized
    if (format === 'searxng') {
        try {
            const parsed = new URL(normalized)
            if (!parsed.pathname || parsed.pathname === '/') {
                searchUrl = `${normalized}/search`
            }
        } catch {
            // keep normalized
        }
    }
    const fetchUrl = webSearch.fetchEndpointUrl.trim() ? resolveToolsFetchUrl(webSearch.fetchEndpointUrl, '') : ''
    return {
        format,
        searchUrl,
        fetchUrl,
        apiKey: explicitKey,
        sourceLabel: format,
    }
}

export const isWebSearchAvailable = (cfg: SyncedAiConfig, overrideChatProfileId = ''): boolean => {
    if (!cfg.webSearch?.enabled) return false
    const activeChat = resolveAiProfileForSlot(cfg, 'chat', overrideChatProfileId)
    return Boolean(resolveWebSearchEndpoints(cfg.webSearch, cfg.providers, activeChat?.providerId || ''))
}

const clampText = (raw: unknown, maxLen: number): string => {
    if (typeof raw !== 'string') return ''
    const clean = raw.trim()
    return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean
}

const extractHttpErrorMessage = (status: number, bodyText: string): string => {
    try {
        const parsed = JSON.parse(bodyText) as Record<string, unknown>
        const nested =
            parsed.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : null
        const msg =
            (typeof nested?.message === 'string' && nested.message) ||
            (typeof parsed.message === 'string' && parsed.message) ||
            (typeof parsed.detail === 'string' && parsed.detail) ||
            (typeof parsed.error === 'string' && parsed.error) ||
            ''
        if (msg.trim()) return `HTTP ${status}: ${msg.trim().slice(0, 260)}`
    } catch {
        // non-JSON error
    }
    const compact = bodyText.replace(/\s+/g, ' ').trim().slice(0, 200)
    return compact ? `HTTP ${status}: ${compact}` : `HTTP ${status}`
}

const parseToolsSearchResponse = (data: unknown, maxResults: number): WebSearchHit[] => {
    const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    const nestedData = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : null
    const rawList =
        (Array.isArray(obj.results) && obj.results) ||
        (Array.isArray(nestedData?.results) && nestedData.results) ||
        (Array.isArray(obj.items) && obj.items) ||
        []
    const out: WebSearchHit[] = []
    for (const item of rawList) {
        if (out.length >= maxResults) break
        if (!item || typeof item !== 'object') continue
        const r = item as Record<string, unknown>
        const url = clampText(r.url || r.link, 1024)
        const title = clampText(r.title || r.name || url, 240)
        if (!url && !title) continue
        const snippet = clampText(r.snippet || r.description, MAX_RESULT_SNIPPET_CHARS)
        const summary = clampText(r.summary, MAX_RESULT_SUMMARY_CHARS)
        const content = typeof r.content === 'string' ? clampText(r.content, MAX_RESULT_CONTENT_CHARS) : ''
        const date = clampText(r.date || r.published_date || r.publish_time, 64)
        const siteName = clampText(r.site_name || r.siteName || r.source, 80)
        const rawScore =
            typeof r.rerank_score === 'number' ? r.rerank_score : typeof r.score === 'number' ? r.score : undefined
        out.push({
            title,
            url,
            snippet,
            ...(summary ? { summary } : {}),
            ...(content ? { content } : {}),
            ...(date ? { date } : {}),
            ...(siteName ? { siteName } : {}),
            ...(rawScore !== undefined && Number.isFinite(rawScore) ? { score: Number(rawScore.toFixed(3)) } : {}),
        })
    }
    return out
}

const parseTavilyResponse = (data: unknown, maxResults: number): WebSearchHit[] => {
    const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    const list = Array.isArray(obj.results) ? obj.results : []
    const out: WebSearchHit[] = []
    for (const item of list) {
        if (out.length >= maxResults) break
        if (!item || typeof item !== 'object') continue
        const r = item as Record<string, unknown>
        const url = clampText(r.url, 1024)
        const title = clampText(r.title || url, 240)
        if (!url && !title) continue
        const snippet = clampText(r.content, MAX_RESULT_SNIPPET_CHARS)
        const content = clampText(r.raw_content, MAX_RESULT_CONTENT_CHARS)
        const date = clampText(r.published_date, 64)
        const score = typeof r.score === 'number' && Number.isFinite(r.score) ? Number(r.score.toFixed(3)) : undefined
        out.push({
            title,
            url,
            snippet,
            ...(content ? { content } : {}),
            ...(date ? { date } : {}),
            ...(score !== undefined ? { score } : {}),
        })
    }
    return out
}

const parseBochaResponse = (data: unknown, maxResults: number): WebSearchHit[] => {
    const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    const inner = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : obj
    const webPages =
        inner.webPages && typeof inner.webPages === 'object' ? (inner.webPages as Record<string, unknown>) : null
    const list = Array.isArray(webPages?.value) ? webPages.value : []
    const out: WebSearchHit[] = []
    for (const item of list) {
        if (out.length >= maxResults) break
        if (!item || typeof item !== 'object') continue
        const r = item as Record<string, unknown>
        const url = clampText(r.url, 1024)
        const title = clampText(r.name || r.title || url, 240)
        if (!url && !title) continue
        const snippet = clampText(r.snippet, MAX_RESULT_SNIPPET_CHARS)
        const summary = clampText(r.summary, MAX_RESULT_SUMMARY_CHARS)
        const date = clampText(r.datePublished || r.dateLastCrawled, 64)
        const siteName = clampText(r.siteName, 80)
        out.push({
            title,
            url,
            snippet,
            ...(summary ? { summary } : {}),
            ...(date ? { date } : {}),
            ...(siteName ? { siteName } : {}),
        })
    }
    return out
}

const parseExaResponse = (data: unknown, maxResults: number): WebSearchHit[] => {
    const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    const list = Array.isArray(obj.results) ? obj.results : []
    const out: WebSearchHit[] = []
    for (const item of list) {
        if (out.length >= maxResults) break
        if (!item || typeof item !== 'object') continue
        const r = item as Record<string, unknown>
        const url = clampText(r.url, 1024)
        const title = clampText(r.title || url, 240)
        if (!url && !title) continue
        const highlights = Array.isArray(r.highlights)
            ? r.highlights.filter((x): x is string => typeof x === 'string').join(' ... ')
            : ''
        const text = clampText(r.text, MAX_RESULT_CONTENT_CHARS)
        const snippet = clampText(highlights || text, MAX_RESULT_SNIPPET_CHARS)
        const date = clampText(r.publishedDate, 64)
        const score = typeof r.score === 'number' && Number.isFinite(r.score) ? Number(r.score.toFixed(3)) : undefined
        out.push({
            title,
            url,
            snippet,
            ...(text && text.length > snippet.length ? { content: text } : {}),
            ...(date ? { date } : {}),
            ...(score !== undefined ? { score } : {}),
        })
    }
    return out
}

const parseSerperResponse = (data: unknown, maxResults: number): WebSearchHit[] => {
    const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    const list = Array.isArray(obj.organic) ? obj.organic : []
    const out: WebSearchHit[] = []
    for (const item of list) {
        if (out.length >= maxResults) break
        if (!item || typeof item !== 'object') continue
        const r = item as Record<string, unknown>
        const url = clampText(r.link || r.url, 1024)
        const title = clampText(r.title || url, 240)
        if (!url && !title) continue
        const snippet = clampText(r.snippet, MAX_RESULT_SNIPPET_CHARS)
        const date = clampText(r.date, 64)
        out.push({
            title,
            url,
            snippet,
            ...(date ? { date } : {}),
        })
    }
    return out
}

const parseSearxngResponse = (data: unknown, maxResults: number): WebSearchHit[] => {
    const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    const list = Array.isArray(obj.results) ? obj.results : []
    const out: WebSearchHit[] = []
    for (const item of list) {
        if (out.length >= maxResults) break
        if (!item || typeof item !== 'object') continue
        const r = item as Record<string, unknown>
        const url = clampText(r.url, 1024)
        const title = clampText(r.title || url, 240)
        if (!url && !title) continue
        const snippet = clampText(r.content, MAX_RESULT_SNIPPET_CHARS)
        const date = clampText(r.publishedDate, 64)
        const siteName = clampText(r.engine, 80)
        const score = typeof r.score === 'number' && Number.isFinite(r.score) ? Number(r.score.toFixed(3)) : undefined
        out.push({
            title,
            url,
            snippet,
            ...(date ? { date } : {}),
            ...(siteName ? { siteName } : {}),
            ...(score !== undefined ? { score } : {}),
        })
    }
    return out
}

const withTimeoutSignal = (
    parentSignal: AbortSignal | undefined,
    timeoutMs: number,
): { signal: AbortSignal; clear: () => void } => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error('请求超时')), timeoutMs)
    const onParentAbort = () => ctrl.abort(parentSignal?.reason)
    if (parentSignal) {
        if (parentSignal.aborted) {
            clearTimeout(timer)
            ctrl.abort(parentSignal.reason)
        } else {
            parentSignal.addEventListener('abort', onParentAbort, { once: true })
        }
    }
    return {
        signal: ctrl.signal,
        clear: () => {
            clearTimeout(timer)
            parentSignal?.removeEventListener('abort', onParentAbort)
        },
    }
}

export const executeWebSearch = async (params: {
    webSearch: SyncedAiWebSearchConfig
    providers: SyncedAiProviderConfig[]
    activeChatProviderId?: string
    query: string
    oriQuestion?: string
    count?: number
    needContent?: boolean
    signal?: AbortSignal
    fetchFn?: typeof fetch
}): Promise<WebSearchResult> => {
    const query = String(params.query || '').trim()
    if (!query) throw new Error('搜索关键词 query 不能为空')
    const resolved = resolveWebSearchEndpoints(params.webSearch, params.providers, params.activeChatProviderId || '')
    if (!resolved) {
        throw new Error('未配置有效的联网搜索地址，请前往「设置 → AI → 联网搜索技能」检查配置')
    }
    const count = Math.min(
        20,
        Math.max(
            1,
            Math.round(
                typeof params.count === 'number' && Number.isFinite(params.count)
                    ? params.count
                    : params.webSearch.maxResults || 8,
            ),
        ),
    )
    const needContent = typeof params.needContent === 'boolean' ? params.needContent : params.webSearch.includeContent
    const doFetch = params.fetchFn || fetch
    const startedAt = Date.now()
    const { signal, clear } = withTimeoutSignal(params.signal, DEFAULT_REQUEST_TIMEOUT_MS)

    try {
        let targetUrl = resolved.searchUrl
        let init: RequestInit

        switch (resolved.format) {
            case 'tools_search': {
                const headers: Record<string, string> = { 'Content-Type': 'application/json' }
                if (resolved.apiKey) headers.Authorization = `Bearer ${resolved.apiKey}`
                const body: Record<string, unknown> = {
                    type: 'text',
                    query,
                    count,
                    need_content: needContent,
                }
                const ori = String(params.oriQuestion || '').trim()
                if (ori) body.ori_question = ori.slice(0, 1000)
                init = { method: 'POST', headers, body: JSON.stringify(body), signal }
                break
            }
            case 'tavily': {
                const headers: Record<string, string> = { 'Content-Type': 'application/json' }
                if (resolved.apiKey) headers.Authorization = `Bearer ${resolved.apiKey}`
                const body: Record<string, unknown> = {
                    query,
                    max_results: count,
                    include_answer: false,
                    include_raw_content: needContent,
                }
                if (resolved.apiKey) body.api_key = resolved.apiKey
                init = { method: 'POST', headers, body: JSON.stringify(body), signal }
                break
            }
            case 'bocha': {
                const headers: Record<string, string> = { 'Content-Type': 'application/json' }
                if (resolved.apiKey) headers.Authorization = `Bearer ${resolved.apiKey}`
                init = {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ query, count, summary: true }),
                    signal,
                }
                break
            }
            case 'exa': {
                const headers: Record<string, string> = { 'Content-Type': 'application/json' }
                if (resolved.apiKey) headers['x-api-key'] = resolved.apiKey
                init = {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        query,
                        numResults: count,
                        contents: { text: { maxCharacters: needContent ? MAX_RESULT_CONTENT_CHARS : 800 } },
                    }),
                    signal,
                }
                break
            }
            case 'serper': {
                const headers: Record<string, string> = { 'Content-Type': 'application/json' }
                if (resolved.apiKey) headers['X-API-KEY'] = resolved.apiKey
                init = {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ q: query, num: count }),
                    signal,
                }
                break
            }
            case 'searxng': {
                const u = new URL(resolved.searchUrl)
                u.searchParams.set('q', query)
                u.searchParams.set('format', 'json')
                targetUrl = u.toString()
                const headers: Record<string, string> = { Accept: 'application/json' }
                if (resolved.apiKey) headers.Authorization = `Bearer ${resolved.apiKey}`
                init = { method: 'GET', headers, signal }
                break
            }
        }

        const resp = await doFetch(targetUrl, init)
        const rawText = await resp.text()
        if (!resp.ok) {
            throw new Error(`联网搜索失败（${extractHttpErrorMessage(resp.status, rawText)}）`)
        }
        let json: unknown
        try {
            json = JSON.parse(rawText)
        } catch {
            throw new Error('搜索接口返回了非 JSON 内容，请检查搜索地址与协议类型是否匹配')
        }

        const results =
            resolved.format === 'tools_search'
                ? parseToolsSearchResponse(json, count)
                : resolved.format === 'tavily'
                  ? parseTavilyResponse(json, count)
                  : resolved.format === 'bocha'
                    ? parseBochaResponse(json, count)
                    : resolved.format === 'exa'
                      ? parseExaResponse(json, count)
                      : resolved.format === 'serper'
                        ? parseSerperResponse(json, count)
                        : parseSearxngResponse(json, count)

        return {
            ok: true,
            format: resolved.format,
            query,
            resolvedUrl: resolved.searchUrl,
            results,
            durationMs: Math.max(0, Date.now() - startedAt),
        }
    } finally {
        clear()
    }
}

const isPrivateIpAddress = (ip: string): boolean => {
    const clean = ip.trim().toLowerCase()
    if (net.isIPv4(clean)) {
        const parts = clean.split('.').map(Number)
        if (parts.length !== 4) return true
        const [a, b] = parts
        if (a === 0 || a === 10 || a === 127) return true
        if (a === 100 && b >= 64 && b <= 127) return true
        if (a === 169 && b === 254) return true
        if (a === 172 && b >= 16 && b <= 31) return true
        if (a === 192 && b === 168) return true
        if (a >= 224) return true
        return false
    }
    if (net.isIPv6(clean)) {
        if (clean === '::1' || clean === '::') return true
        if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80')) return true
        if (clean.startsWith('::ffff:')) {
            return isPrivateIpAddress(clean.slice(7))
        }
        return false
    }
    return true
}

const assertSafePublicUrl = async (rawUrl: string): Promise<URL> => {
    const trimmed = String(rawUrl || '').trim()
    if (!trimmed || trimmed.length > 8192) {
        throw new Error('无效的网页链接')
    }
    let parsed: URL
    try {
        parsed = new URL(trimmed)
    } catch {
        throw new Error('无效的网页链接格式')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('只允许抓取 http 或 https 网页链接')
    }
    if (parsed.username || parsed.password) {
        throw new Error('网页链接不能包含用户名或密码')
    }
    const host = parsed.hostname.toLowerCase()
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
        throw new Error('禁止直接抓取内网或本机地址')
    }
    if (net.isIP(host)) {
        if (isPrivateIpAddress(host)) throw new Error('禁止直接抓取内网 IP 地址')
        return parsed
    }
    try {
        const records = await dns.lookup(host, { all: true })
        if (records.length === 0 || records.some((r) => isPrivateIpAddress(r.address))) {
            throw new Error('禁止直接抓取解析到内网 IP 的域名')
        }
    } catch (err) {
        if (err instanceof Error && err.message.startsWith('禁止')) throw err
    }
    return parsed
}

const htmlToReadableText = (html: string): { title: string; content: string } => {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
    const decodeEntities = (s: string) =>
        s
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#39;/gi, "'")
            .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n) || 32))
    const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : ''
    const cleaned = html
        .replace(/<script\b[\s\S]*?<\/script>/gi, '\n')
        .replace(/<style\b[\s\S]*?<\/style>/gi, '\n')
        .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '\n')
        .replace(/<svg\b[\s\S]*?<\/svg>/gi, '\n')
        .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|blockquote|pre)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
    const text = decodeEntities(cleaned)
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim()
    return { title, content: text }
}

export const executeWebFetch = async (params: {
    webSearch: SyncedAiWebSearchConfig
    providers: SyncedAiProviderConfig[]
    activeChatProviderId?: string
    url: string
    signal?: AbortSignal
    fetchFn?: typeof fetch
}): Promise<WebFetchResult> => {
    const rawUrl = String(params.url || '').trim()
    if (!rawUrl || rawUrl.length > 8192) throw new Error('网页链接 url 不能为空')
    let parsedUrl: URL
    try {
        parsedUrl = new URL(rawUrl)
    } catch {
        throw new Error('无效的网页链接格式')
    }
    if (
        (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
        parsedUrl.username ||
        parsedUrl.password
    ) {
        throw new Error('仅支持不含凭据的 http/https 网页链接')
    }

    const resolved = resolveWebSearchEndpoints(params.webSearch, params.providers, params.activeChatProviderId || '')
    const doFetch = params.fetchFn || fetch
    const startedAt = Date.now()
    const { signal, clear } = withTimeoutSignal(params.signal, DEFAULT_REQUEST_TIMEOUT_MS)

    try {
        // Path A: Prefer configured `/v1/tools/fetch` API (DeepSeek / Kimi / compatible gateways)
        if (resolved?.fetchUrl) {
            const headers: Record<string, string> = { 'Content-Type': 'application/json' }
            if (resolved.apiKey) headers.Authorization = `Bearer ${resolved.apiKey}`
            try {
                const resp = await doFetch(resolved.fetchUrl, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ url: parsedUrl.toString() }),
                    signal,
                })
                const rawText = await resp.text()
                if (resp.ok) {
                    const parsed = JSON.parse(rawText) as Record<string, unknown>
                    const title = clampText(parsed.title, 240)
                    const rawContent = typeof parsed.content === 'string' ? parsed.content.trim() : ''
                    const truncated = rawContent.length > MAX_FETCH_TEXT_CHARS
                    const content = truncated
                        ? `${rawContent.slice(0, MAX_FETCH_TEXT_CHARS)}\n\n...[网页正文过长已截断]`
                        : rawContent
                    return {
                        ok: true,
                        url: parsedUrl.toString(),
                        title,
                        content,
                        via: 'tools_fetch',
                        truncated,
                        durationMs: Math.max(0, Date.now() - startedAt),
                    }
                }
                // Only fall back to direct HTTP fetch if gateway explicitly returns 404/405/501 (route unsupported)
                if (resp.status !== 404 && resp.status !== 405 && resp.status !== 501) {
                    throw new Error(`网页抓取失败（${extractHttpErrorMessage(resp.status, rawText)}）`)
                }
            } catch (err) {
                if (err instanceof Error && err.message.startsWith('网页抓取失败')) {
                    throw err
                }
            }
        }

        // Path B: Safe public HTTP fallback with strict SSRF protection
        const safeUrl = await assertSafePublicUrl(parsedUrl.toString())
        const resp = await doFetch(safeUrl.toString(), {
            method: 'GET',
            headers: {
                Accept: 'text/markdown, text/plain, text/html;q=0.9, */*;q=0.5',
                'User-Agent': 'Hikaria-AI-Assistant/1.0',
            },
            redirect: 'follow',
            signal,
        })
        if (!resp.ok) {
            throw new Error(`网页读取失败（HTTP ${resp.status}）`)
        }
        const contentType = (resp.headers.get('content-type') || '').toLowerCase()
        const buf = Buffer.from(await resp.arrayBuffer())
        const clippedBuf = buf.length > MAX_FETCH_HTML_BYTES ? buf.subarray(0, MAX_FETCH_HTML_BYTES) : buf
        const bodyText = clippedBuf.toString('utf-8')
        let title = ''
        let text = bodyText
        if (contentType.includes('text/html') || /^\s*<!doctype\s+html/i.test(bodyText) || /<html\b/i.test(bodyText)) {
            const parsedHtml = htmlToReadableText(bodyText)
            title = parsedHtml.title
            text = parsedHtml.content
        }
        const truncated = text.length > MAX_FETCH_TEXT_CHARS
        const finalText = truncated ? `${text.slice(0, MAX_FETCH_TEXT_CHARS)}\n\n...[网页正文过长已截断]` : text
        return {
            ok: true,
            url: safeUrl.toString(),
            title,
            content: finalText,
            via: 'direct_http',
            truncated,
            durationMs: Math.max(0, Date.now() - startedAt),
        }
    } finally {
        clear()
    }
}

export const testWebSearchConfig = async (params: {
    webSearch: SyncedAiWebSearchConfig
    providers: SyncedAiProviderConfig[]
    activeChatProviderId?: string
    query?: string
    fetchFn?: typeof fetch
}): Promise<WebSearchTestResult> => {
    const resolved = resolveWebSearchEndpoints(params.webSearch, params.providers, params.activeChatProviderId || '')
    if (!resolved) {
        return {
            ok: false,
            message: '请先选择要复用的服务提供商或填写有效的搜索接口地址',
            resolvedSearchUrl: '',
            resolvedFetchUrl: '',
            resultCount: 0,
            topTitle: '',
            durationMs: 0,
        }
    }
    const startedAt = Date.now()
    try {
        const res = await executeWebSearch({
            webSearch: params.webSearch,
            providers: params.providers,
            activeChatProviderId: params.activeChatProviderId,
            query: (params.query || '').trim() || 'OpenAI DeepSeek',
            count: 3,
            needContent: false,
            fetchFn: params.fetchFn,
        })
        const topTitle = res.results[0]?.title || ''
        return {
            ok: true,
            message:
                res.results.length > 0
                    ? `连通正常 · 返回 ${res.results.length} 条结果（${res.durationMs}ms）`
                    : `接口响应正常，但返回 0 条结果（${res.durationMs}ms）`,
            resolvedSearchUrl: resolved.searchUrl,
            resolvedFetchUrl: resolved.fetchUrl,
            resultCount: res.results.length,
            topTitle,
            durationMs: res.durationMs,
        }
    } catch (err) {
        return {
            ok: false,
            message: err instanceof Error ? err.message : String(err),
            resolvedSearchUrl: resolved.searchUrl,
            resolvedFetchUrl: resolved.fetchUrl,
            resultCount: 0,
            topTitle: '',
            durationMs: Math.max(0, Date.now() - startedAt),
        }
    }
}
