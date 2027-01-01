import type { SyncedAiApiFormat, SyncedAiModelConfig } from './aiConfigManager'
import { sanitizeAiModelConfig } from './aiConfigManager'

export type LlmImageAttachment = {
    label?: string
    mimeType: string
    base64Data: string
    width?: number
    height?: number
}

export type LlmToolCall = {
    id: string
    name: string
    argumentsJson: string
    thoughtSignature?: string
}

export type LlmToolParameterSchema = {
    name: string
    type: string
    description: string
    required?: boolean
    enumValues?: string[]
    arrayItemType?: string
}

export type LlmToolDefinition = {
    name: string
    description: string
    parameters: LlmToolParameterSchema[]
}

export type LlmChatTurnRole = 'system' | 'user' | 'assistant' | 'tool'

export type LlmChatTurn = {
    role: LlmChatTurnRole
    text?: string
    images?: LlmImageAttachment[]
    toolCalls?: LlmToolCall[]
    toolCallId?: string
    toolName?: string
}

export type LlmAgentTurnResult = {
    text: string
    reasoningText: string
    toolCalls: LlmToolCall[]
    finishReason: string
    inputTokens: number
    outputTokens: number
    durationMs: number
    generationDurationMs: number
}

export type LlmConnectionTestResult = {
    ok: boolean
    latencyMs: number
    message: string
    replyPreview: string
}

export type LlmRetryEvent = {
    attempt: number
    maxAttempts: number
    reason: string
    delayMs: number
}

export class AiToolsUnsupportedError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'AiToolsUnsupportedError'
    }
}

class AiRetryableError extends Error {
    readonly shortReason: string
    readonly retryAfterMs?: number

    constructor(message: string, shortReason: string, retryAfterMs?: number) {
        super(message)
        this.name = 'AiRetryableError'
        this.shortReason = shortReason
        this.retryAfterMs = retryAfterMs
    }
}

const DEFAULT_MAX_LLM_ATTEMPTS = 3
const DEFAULT_CONNECT_TIMEOUT_MS = 60_000
const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 75_000
const DEFAULT_IDLE_CHUNK_TIMEOUT_MS = 45_000
const DEFAULT_TOTAL_REQUEST_TIMEOUT_MS = 300_000
const DEFAULT_RETRY_BASE_DELAY_MS = 1_200
const RETRYABLE_HTTP_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524])

const ANTHROPIC_VERSION = '2023-06-01'
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096

const looksLikeLocalAuthority = (raw: string): boolean => {
    const lower = raw.toLowerCase()
    return (
        lower.startsWith('localhost') ||
        lower.startsWith('127.') ||
        lower.startsWith('10.') ||
        lower.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(lower) ||
        lower.startsWith('[::1]')
    )
}

export const normalizeBaseUrl = (raw: string): string | null => {
    const trimmed = raw.trim().replace(/\/+$/, '')
    if (!trimmed) return null
    const withScheme = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : looksLikeLocalAuthority(trimmed)
          ? `http://${trimmed}`
          : `https://${trimmed}`
    try {
        const u = new URL(withScheme)
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
        return u.toString().replace(/\/+$/, '')
    } catch {
        return null
    }
}

export const resolveChatEndpoint = (
    format: SyncedAiApiFormat,
    rawBaseUrl: string,
    model: string,
    stream: boolean,
): string | null => {
    const base = normalizeBaseUrl(rawBaseUrl)
    if (!base) return null
    const cleanModel = model.trim()
    if (!cleanModel) return null
    const parsed = new URL(base)
    const hasPath = parsed.pathname.length > 0 && parsed.pathname !== '/'

    if (format === 'openai_compatible') {
        if (/\/chat\/completions$/i.test(base)) return base
        return hasPath ? `${base}/chat/completions` : `${base}/v1/chat/completions`
    }

    if (format === 'anthropic') {
        if (/\/messages$/i.test(base)) return base
        return hasPath ? `${base}/messages` : `${base}/v1/messages`
    }

    // Gemini
    const strippedModel = cleanModel.replace(/^models\//i, '')
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
    if (/:(streamGenerateContent|generateContent)(\?.*)?$/i.test(base)) return base
    if (/\/models$/i.test(base)) {
        return `${base}/${encodeURIComponent(strippedModel)}:${action}`
    }
    if (hasPath) {
        return `${base}/models/${encodeURIComponent(strippedModel)}:${action}`
    }
    return `${base}/v1beta/models/${encodeURIComponent(strippedModel)}:${action}`
}

export const resolveModelsEndpoint = (format: SyncedAiApiFormat, rawBaseUrl: string): string | null => {
    const base = normalizeBaseUrl(rawBaseUrl)
    if (!base) return null
    const parsed = new URL(base)
    const hasPath = parsed.pathname.length > 0 && parsed.pathname !== '/'

    if (format === 'openai_compatible') {
        const root = base.replace(/\/chat\/completions$/i, '')
        if (/\/models$/i.test(root)) return root
        const rootPath = new URL(root).pathname
        return rootPath.length > 0 && rootPath !== '/' ? `${root}/models` : `${root}/v1/models`
    }
    if (format === 'anthropic') {
        const root = base.replace(/\/messages$/i, '')
        if (/\/models$/i.test(root)) return root
        const rootPath = new URL(root).pathname
        return rootPath.length > 0 && rootPath !== '/' ? `${root}/models` : `${root}/v1/models`
    }
    const root = base.replace(/\/models\/[^/]+:(streamGenerateContent|generateContent)(\?.*)?$/i, '')
    if (/\/models$/i.test(root)) return root
    return hasPath ? `${root}/models` : `${root}/v1beta/models`
}

const buildAuthHeaders = (config: SyncedAiModelConfig, acceptSse: boolean): Record<string, string> => {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json; charset=utf-8',
        Accept: acceptSse ? 'text/event-stream, application/json' : 'application/json',
    }
    const key = config.apiKey.trim()
    if (config.apiFormat === 'openai_compatible') {
        if (key) headers.Authorization = `Bearer ${key}`
    } else if (config.apiFormat === 'anthropic') {
        if (key) headers['x-api-key'] = key
        headers['anthropic-version'] = ANTHROPIC_VERSION
    } else if (config.apiFormat === 'gemini') {
        if (key) headers['x-goog-api-key'] = key
    }
    return headers
}

const buildToolParametersJson = (params: LlmToolParameterSchema[]): Record<string, unknown> => {
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const p of params) {
        const prop: Record<string, unknown> = {
            type: p.type,
            description: p.description,
        }
        if (p.enumValues && p.enumValues.length > 0) {
            prop.enum = p.enumValues
        }
        if (p.type === 'array') {
            prop.items = { type: p.arrayItemType || 'string' }
        }
        properties[p.name] = prop
        if (p.required) required.push(p.name)
    }
    return required.length > 0 ? { type: 'object', properties, required } : { type: 'object', properties }
}

export const buildAgentPayload = (params: {
    config: SyncedAiModelConfig
    systemPrompt: string
    turns: LlmChatTurn[]
    tools?: LlmToolDefinition[]
    temperature: number
    maxTokens?: number | null
    stream: boolean
    includeStreamUsage?: boolean
}): Record<string, unknown> => {
    const { config, systemPrompt, turns, temperature, maxTokens, stream } = params
    const tools = params.tools || []
    const includeStreamUsage = params.includeStreamUsage !== false

    if (config.apiFormat === 'openai_compatible') {
        const messages: Array<Record<string, unknown>> = []
        if (systemPrompt.trim()) {
            messages.push({ role: 'system', content: systemPrompt })
        }
        for (const turn of turns) {
            const text = turn.text || ''
            const images = turn.images || []
            if (turn.role === 'system') {
                if (text.trim()) messages.push({ role: 'system', content: text })
            } else if (turn.role === 'user') {
                if (images.length === 0) {
                    messages.push({ role: 'user', content: text })
                } else {
                    const contentParts: Array<Record<string, unknown>> = []
                    if (text.trim()) contentParts.push({ type: 'text', text })
                    for (const img of images) {
                        if (img.label?.trim()) contentParts.push({ type: 'text', text: img.label })
                        contentParts.push({
                            type: 'image_url',
                            image_url: {
                                url: `data:${img.mimeType};base64,${img.base64Data}`,
                                detail: 'auto',
                            },
                        })
                    }
                    messages.push({ role: 'user', content: contentParts })
                }
            } else if (turn.role === 'assistant') {
                const msg: Record<string, unknown> = {
                    role: 'assistant',
                    content: text || !turn.toolCalls?.length ? text : null,
                }
                if (turn.toolCalls && turn.toolCalls.length > 0) {
                    msg.tool_calls = turn.toolCalls.map((tc) => ({
                        id: tc.id,
                        type: 'function',
                        function: {
                            name: tc.name,
                            arguments: tc.argumentsJson?.trim() || '{}',
                        },
                    }))
                }
                messages.push(msg)
            } else if (turn.role === 'tool') {
                messages.push({
                    role: 'tool',
                    tool_call_id: turn.toolCallId || '',
                    content: text,
                })
            }
        }
        const body: Record<string, unknown> = {
            model: config.model,
            messages,
            stream,
            temperature,
        }
        if (stream && includeStreamUsage) {
            body.stream_options = { include_usage: true }
        }
        if (tools.length > 0) {
            body.tools = tools.map((t) => ({
                type: 'function',
                function: {
                    name: t.name,
                    description: t.description,
                    parameters: buildToolParametersJson(t.parameters),
                },
            }))
            body.tool_choice = 'auto'
        }
        if (maxTokens && maxTokens > 0) {
            body.max_tokens = maxTokens
        }
        return body
    }

    if (config.apiFormat === 'anthropic') {
        const messages: Array<Record<string, unknown>> = []
        let idx = 0
        const pushUserBlocks = (blocks: Array<Record<string, unknown>>, turn: LlmChatTurn) => {
            if (turn.text?.trim()) blocks.push({ type: 'text', text: turn.text })
            for (const img of turn.images || []) {
                if (img.label?.trim()) blocks.push({ type: 'text', text: img.label })
                blocks.push({
                    type: 'image',
                    source: { type: 'base64', media_type: img.mimeType, data: img.base64Data },
                })
            }
        }
        while (idx < turns.length) {
            const turn = turns[idx]
            if (turn.role === 'system') {
                idx++
                continue
            }
            if (turn.role === 'user') {
                const blocks: Array<Record<string, unknown>> = []
                while (idx < turns.length && turns[idx].role === 'user') {
                    pushUserBlocks(blocks, turns[idx])
                    idx++
                }
                if (blocks.length > 0) messages.push({ role: 'user', content: blocks })
            } else if (turn.role === 'assistant') {
                const blocks: Array<Record<string, unknown>> = []
                if (turn.text?.trim()) blocks.push({ type: 'text', text: turn.text })
                for (const tc of turn.toolCalls || []) {
                    let inputObj: Record<string, unknown> = {}
                    try {
                        inputObj = JSON.parse(tc.argumentsJson || '{}')
                    } catch {
                        inputObj = {}
                    }
                    blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: inputObj })
                }
                if (blocks.length > 0) messages.push({ role: 'assistant', content: blocks })
                idx++
            } else if (turn.role === 'tool') {
                const blocks: Array<Record<string, unknown>> = []
                while (idx < turns.length && turns[idx].role === 'tool') {
                    const t = turns[idx]
                    blocks.push({
                        type: 'tool_result',
                        tool_use_id: t.toolCallId || '',
                        content: t.text || '',
                    })
                    idx++
                }
                while (idx < turns.length && turns[idx].role === 'user') {
                    pushUserBlocks(blocks, turns[idx])
                    idx++
                }
                messages.push({ role: 'user', content: blocks })
            }
        }
        const body: Record<string, unknown> = {
            model: config.model,
            max_tokens: maxTokens && maxTokens > 0 ? maxTokens : DEFAULT_ANTHROPIC_MAX_TOKENS,
            messages,
            stream,
            temperature,
        }
        if (systemPrompt.trim()) body.system = systemPrompt
        if (tools.length > 0) {
            body.tools = tools.map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: buildToolParametersJson(t.parameters),
            }))
        }
        return body
    }

    // Gemini
    const contents: Array<Record<string, unknown>> = []
    let idx = 0
    const pushGeminiUserParts = (parts: Array<Record<string, unknown>>, turn: LlmChatTurn) => {
        if (turn.text?.trim()) parts.push({ text: turn.text })
        for (const img of turn.images || []) {
            if (img.label?.trim()) parts.push({ text: img.label })
            parts.push({ inline_data: { mime_type: img.mimeType, data: img.base64Data } })
        }
    }
    while (idx < turns.length) {
        const turn = turns[idx]
        if (turn.role === 'system') {
            idx++
            continue
        }
        if (turn.role === 'user') {
            const parts: Array<Record<string, unknown>> = []
            while (idx < turns.length && turns[idx].role === 'user') {
                pushGeminiUserParts(parts, turns[idx])
                idx++
            }
            if (parts.length > 0) contents.push({ role: 'user', parts })
        } else if (turn.role === 'assistant') {
            const parts: Array<Record<string, unknown>> = []
            if (turn.text?.trim()) parts.push({ text: turn.text })
            for (const tc of turn.toolCalls || []) {
                let argsObj: Record<string, unknown> = {}
                try {
                    argsObj = JSON.parse(tc.argumentsJson || '{}')
                } catch {
                    argsObj = {}
                }
                const part: Record<string, unknown> = {
                    functionCall: { name: tc.name, args: argsObj },
                }
                if (tc.thoughtSignature) part.thoughtSignature = tc.thoughtSignature
                parts.push(part)
            }
            if (parts.length > 0) contents.push({ role: 'model', parts })
            idx++
        } else if (turn.role === 'tool') {
            const parts: Array<Record<string, unknown>> = []
            while (idx < turns.length && turns[idx].role === 'tool') {
                const t = turns[idx]
                let respObj: Record<string, unknown>
                try {
                    const parsed = JSON.parse(t.text || '{}')
                    respObj =
                        parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { result: parsed }
                } catch {
                    respObj = { result: t.text || '' }
                }
                parts.push({ functionResponse: { name: t.toolName || 'tool', response: respObj } })
                idx++
            }
            while (idx < turns.length && turns[idx].role === 'user') {
                pushGeminiUserParts(parts, turns[idx])
                idx++
            }
            contents.push({ role: 'user', parts })
        }
    }
    const generationConfig: Record<string, unknown> = { temperature }
    if (maxTokens && maxTokens > 0) generationConfig.maxOutputTokens = maxTokens
    const body: Record<string, unknown> = {
        contents,
        generationConfig,
    }
    if (systemPrompt.trim()) {
        body.system_instruction = { parts: [{ text: systemPrompt }] }
    }
    if (tools.length > 0) {
        body.tools = [
            {
                functionDeclarations: tools.map((t) => ({
                    name: t.name,
                    description: t.description,
                    parameters: buildToolParametersJson(t.parameters),
                })),
            },
        ]
    }
    return body
}

const safeStr = (val: unknown): string => (typeof val === 'string' ? val : '')

const extractOpenAiContent = (raw: unknown): string => {
    if (typeof raw === 'string') return raw
    if (Array.isArray(raw)) {
        return raw
            .map((part) => {
                if (typeof part === 'string') return part
                if (part && typeof part === 'object') {
                    const p = part as Record<string, unknown>
                    return safeStr(p.text) || safeStr(p.content)
                }
                return ''
            })
            .join('')
    }
    return ''
}

export class UsageStreamAccumulator {
    inputTokens = 0
    outputTokens = 0

    consumeObject(format: SyncedAiApiFormat, obj: Record<string, unknown>) {
        if (format === 'openai_compatible') {
            const usage = obj.usage as Record<string, unknown> | undefined
            if (!usage || typeof usage !== 'object') return
            const prompt = Number(usage.prompt_tokens || usage.input_tokens || 0)
            const comp = Number(usage.completion_tokens || usage.output_tokens || 0)
            if (Number.isFinite(prompt) && prompt > 0) this.inputTokens = Math.max(this.inputTokens, Math.round(prompt))
            if (Number.isFinite(comp) && comp > 0) this.outputTokens = Math.max(this.outputTokens, Math.round(comp))
            return
        }
        if (format === 'anthropic') {
            const readUsage = (u: Record<string, unknown> | undefined) => {
                if (!u || typeof u !== 'object') return
                const totalIn =
                    Math.max(0, Number(u.input_tokens || 0)) +
                    Math.max(0, Number(u.cache_read_input_tokens || 0)) +
                    Math.max(0, Number(u.cache_creation_input_tokens || 0))
                if (Number.isFinite(totalIn) && totalIn > 0) {
                    this.inputTokens = Math.max(this.inputTokens, Math.round(totalIn))
                }
                const out = Number(u.output_tokens || 0)
                if (Number.isFinite(out) && out > 0) {
                    this.outputTokens = Math.max(this.outputTokens, Math.round(out))
                }
            }
            const msg = obj.message as Record<string, unknown> | undefined
            readUsage(msg?.usage as Record<string, unknown> | undefined)
            readUsage(obj.usage as Record<string, unknown> | undefined)
            return
        }
        const meta = obj.usageMetadata as Record<string, unknown> | undefined
        if (!meta || typeof meta !== 'object') return
        const prompt = Number(meta.promptTokenCount || 0)
        const cand = Math.max(0, Number(meta.candidatesTokenCount || 0))
        const thoughts = Math.max(0, Number(meta.thoughtsTokenCount || 0))
        if (Number.isFinite(prompt) && prompt > 0) this.inputTokens = Math.max(this.inputTokens, Math.round(prompt))
        if (Number.isFinite(cand + thoughts) && cand + thoughts > 0) {
            this.outputTokens = Math.max(this.outputTokens, Math.round(cand + thoughts))
        }
    }
}

export class ToolCallStreamAccumulator {
    private readonly openAiByIndex = new Map<number, { id: string; name: string; args: string }>()
    private readonly anthByIndex = new Map<number, { id: string; name: string; args: string }>()
    private readonly geminiCalls: LlmToolCall[] = []

    consumeObject(format: SyncedAiApiFormat, obj: Record<string, unknown>): boolean {
        if (format === 'openai_compatible') {
            const choices = Array.isArray(obj.choices) ? obj.choices : []
            const choice = choices[0] as Record<string, unknown> | undefined
            if (!choice) return false
            const delta = (choice.delta || choice.message) as Record<string, unknown> | undefined
            const list = Array.isArray(delta?.tool_calls) ? delta!.tool_calls : []
            let touched = false
            for (let i = 0; i < list.length; i++) {
                const item = list[i] as Record<string, unknown>
                if (!item || typeof item !== 'object') continue
                const idx = typeof item.index === 'number' ? item.index : i
                const cur = this.openAiByIndex.get(idx) || { id: '', name: '', args: '' }
                if (typeof item.id === 'string' && item.id) {
                    cur.id = item.id
                    touched = true
                }
                const fn = item.function as Record<string, unknown> | undefined
                if (fn && typeof fn === 'object') {
                    if (typeof fn.name === 'string' && fn.name) {
                        cur.name += fn.name
                        touched = true
                    }
                    if (typeof fn.arguments === 'string' && fn.arguments) {
                        cur.args += fn.arguments
                        touched = true
                    }
                }
                this.openAiByIndex.set(idx, cur)
            }
            return touched
        }

        if (format === 'anthropic') {
            const type = safeStr(obj.type)
            if (type === 'content_block_start') {
                const idx = Number(obj.index ?? 0)
                const block = obj.content_block as Record<string, unknown> | undefined
                if (block?.type === 'tool_use') {
                    this.anthByIndex.set(idx, {
                        id: safeStr(block.id) || `toolu_${idx}`,
                        name: safeStr(block.name),
                        args:
                            block.input && typeof block.input === 'object' && Object.keys(block.input).length > 0
                                ? JSON.stringify(block.input)
                                : '',
                    })
                    return true
                }
            } else if (type === 'content_block_delta') {
                const idx = Number(obj.index ?? 0)
                const delta = obj.delta as Record<string, unknown> | undefined
                if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
                    const cur = this.anthByIndex.get(idx)
                    if (cur) {
                        cur.args += delta.partial_json
                        return true
                    }
                }
            } else if (Array.isArray(obj.content)) {
                let touched = false
                for (let i = 0; i < obj.content.length; i++) {
                    const block = obj.content[i] as Record<string, unknown>
                    if (block?.type === 'tool_use') {
                        this.anthByIndex.set(i, {
                            id: safeStr(block.id) || `toolu_${i}`,
                            name: safeStr(block.name),
                            args: JSON.stringify(block.input || {}),
                        })
                        touched = true
                    }
                }
                return touched
            }
            return false
        }

        const candidates = Array.isArray(obj.candidates) ? obj.candidates : []
        const parts = (
            (candidates[0] as Record<string, unknown> | undefined)?.content as Record<string, unknown> | undefined
        )?.parts
        if (!Array.isArray(parts)) return false
        let touched = false
        for (const part of parts as Array<Record<string, unknown>>) {
            const fc = part?.functionCall as Record<string, unknown> | undefined
            if (!fc || typeof fc !== 'object') continue
            const name = safeStr(fc.name).trim()
            if (!name) continue
            const sig = safeStr(part.thoughtSignature || part.thought_signature)
            this.geminiCalls.push({
                id: `gem_${this.geminiCalls.length + 1}_${name}`,
                name,
                argumentsJson: JSON.stringify(fc.args && typeof fc.args === 'object' ? fc.args : {}),
                thoughtSignature: sig || undefined,
            })
            touched = true
        }
        return touched
    }

    toToolCalls(): LlmToolCall[] {
        const out: LlmToolCall[] = []
        for (const [, v] of Array.from(this.openAiByIndex.entries()).sort((a, b) => a[0] - b[0])) {
            if (!v.name.trim()) continue
            out.push({
                id: v.id || `call_${out.length + 1}`,
                name: v.name.trim(),
                argumentsJson: v.args.trim() || '{}',
            })
        }
        for (const [, v] of Array.from(this.anthByIndex.entries()).sort((a, b) => a[0] - b[0])) {
            if (!v.name.trim()) continue
            out.push({
                id: v.id || `toolu_${out.length + 1}`,
                name: v.name.trim(),
                argumentsJson: v.args.trim() || '{}',
            })
        }
        out.push(...this.geminiCalls)
        return out
    }
}

export const extractStreamDelta = (format: SyncedAiApiFormat, obj: Record<string, unknown>): string => {
    if (format === 'openai_compatible') {
        const choices = Array.isArray(obj.choices) ? obj.choices : []
        const choice = choices[0] as Record<string, unknown> | undefined
        if (!choice) return ''
        const delta = choice.delta as Record<string, unknown> | undefined
        if (delta) {
            return extractOpenAiContent(delta.content) || safeStr(delta.text)
        }
        const message = choice.message as Record<string, unknown> | undefined
        return extractOpenAiContent(message?.content) || safeStr(choice.text)
    }
    if (format === 'anthropic') {
        if (obj.type === 'content_block_delta') {
            const delta = obj.delta as Record<string, unknown> | undefined
            if (delta?.type === 'text_delta' || typeof delta?.text === 'string') {
                return safeStr(delta.text)
            }
        }
        if (Array.isArray(obj.content)) {
            return (obj.content as Array<Record<string, unknown>>)
                .filter((b) => b?.type === 'text')
                .map((b) => safeStr(b.text))
                .join('')
        }
        return ''
    }
    const candidates = Array.isArray(obj.candidates) ? obj.candidates : []
    const parts = (
        (candidates[0] as Record<string, unknown> | undefined)?.content as Record<string, unknown> | undefined
    )?.parts
    if (!Array.isArray(parts)) return ''
    return (parts as Array<Record<string, unknown>>)
        .filter((p) => p && !p.thought && typeof p.text === 'string')
        .map((p) => String(p.text))
        .join('')
}

export const extractReasoningDelta = (format: SyncedAiApiFormat, obj: Record<string, unknown>): string => {
    if (format === 'openai_compatible') {
        const choices = Array.isArray(obj.choices) ? obj.choices : []
        const choice = choices[0] as Record<string, unknown> | undefined
        const delta = (choice?.delta || choice?.message) as Record<string, unknown> | undefined
        return safeStr(delta?.reasoning_content) || safeStr(delta?.reasoning)
    }
    if (format === 'anthropic') {
        const delta = obj.delta as Record<string, unknown> | undefined
        return safeStr(delta?.thinking)
    }
    const candidates = Array.isArray(obj.candidates) ? obj.candidates : []
    const parts = (
        (candidates[0] as Record<string, unknown> | undefined)?.content as Record<string, unknown> | undefined
    )?.parts
    if (!Array.isArray(parts)) return ''
    return (parts as Array<Record<string, unknown>>)
        .filter((p) => p && p.thought === true && typeof p.text === 'string')
        .map((p) => String(p.text))
        .join('')
}

const extractFinishReason = (format: SyncedAiApiFormat, obj: Record<string, unknown>): string => {
    if (format === 'openai_compatible') {
        const choices = Array.isArray(obj.choices) ? obj.choices : []
        return safeStr((choices[0] as Record<string, unknown> | undefined)?.finish_reason)
    }
    if (format === 'anthropic') {
        return safeStr((obj.delta as Record<string, unknown> | undefined)?.stop_reason) || safeStr(obj.stop_reason)
    }
    const candidates = Array.isArray(obj.candidates) ? obj.candidates : []
    return safeStr((candidates[0] as Record<string, unknown> | undefined)?.finishReason)
}

const extractErrorMessage = (raw: string): string => {
    try {
        const obj = JSON.parse(raw) as Record<string, unknown>
        if (typeof obj.error === 'string') return obj.error.slice(0, 240)
        if (obj.error && typeof obj.error === 'object') {
            const e = obj.error as Record<string, unknown>
            const msg = safeStr(e.message) || safeStr(e.type) || safeStr(e.code)
            if (msg) return msg.slice(0, 240)
        }
        if (typeof obj.message === 'string') return obj.message.slice(0, 240)
    } catch {
        // ignore
    }
    return raw.trim().slice(0, 240)
}

const looksLikeToolsUnsupportedError = (body: string): boolean => {
    const lower = body.toLowerCase()
    return (
        lower.includes('tool') &&
        (lower.includes('not support') ||
            lower.includes('unsupported') ||
            lower.includes('unknown field') ||
            lower.includes('unrecognized'))
    )
}

const parseRetryAfterMs = (headerVal: string | null): number | undefined => {
    if (!headerVal) return undefined
    const trimmed = headerVal.trim()
    if (!trimmed) return undefined
    const asSec = Number(trimmed)
    if (Number.isFinite(asSec) && asSec >= 0) {
        return Math.min(8_000, Math.max(500, Math.round(asSec * 1000)))
    }
    const asDate = Date.parse(trimmed)
    if (Number.isFinite(asDate)) {
        const diff = asDate - Date.now()
        if (diff > 0) return Math.min(8_000, Math.max(500, diff))
    }
    return undefined
}

const looksLikePermanentQuotaOrContextError = (body: string): boolean => {
    const lower = body.toLowerCase()
    return (
        lower.includes('insufficient_quota') ||
        lower.includes('billing') ||
        lower.includes('invalid_api_key') ||
        lower.includes('context_length_exceeded') ||
        lower.includes('maximum context length') ||
        lower.includes('prompt is too long')
    )
}

const looksLikeTransientNetworkError = (err: unknown): boolean => {
    const msg = (err instanceof Error ? `${err.name} ${err.message}` : String(err || '')).toLowerCase()
    const causeMsg =
        err instanceof Error && err.cause
            ? String((err.cause as { code?: unknown; message?: unknown }).code || '') +
              ' ' +
              String((err.cause as { message?: unknown }).message || '')
            : ''
    const combined = `${msg} ${causeMsg.toLowerCase()}`
    return (
        combined.includes('fetch failed') ||
        combined.includes('econnreset') ||
        combined.includes('etimedout') ||
        combined.includes('econnrefused') ||
        combined.includes('epipe') ||
        combined.includes('enotfound') ||
        combined.includes('socket') ||
        combined.includes('terminated') ||
        combined.includes('premature close') ||
        combined.includes('und_err_') ||
        combined.includes('network') ||
        combined.includes('timeout')
    )
}

const sleepWithSignal = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error('已取消请求'))
            return
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        const onAbort = () => {
            clearTimeout(timer)
            reject(new Error('已取消请求'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
    })

export type StreamAgentTurnParams = {
    config: SyncedAiModelConfig
    systemPrompt: string
    turns: LlmChatTurn[]
    tools?: LlmToolDefinition[]
    temperature?: number
    maxTokens?: number | null
    signal?: AbortSignal
    onDelta?: (delta: string) => void | Promise<void>
    onReasoningDelta?: (delta: string) => void | Promise<void>
    onRetry?: (info: LlmRetryEvent) => void | Promise<void>
    includeStreamUsage?: boolean
    maxAttempts?: number
    connectTimeoutMs?: number
    firstTokenTimeoutMs?: number
    idleChunkTimeoutMs?: number
    totalRequestTimeoutMs?: number
    retryBaseDelayMs?: number
    fetchFn?: typeof fetch
}

const streamAgentTurnOnce = async (params: StreamAgentTurnParams): Promise<LlmAgentTurnResult> => {
    const clean = sanitizeAiModelConfig(params.config)
    const endpoint = resolveChatEndpoint(clean.apiFormat, clean.baseUrl, clean.model, true)
    if (!endpoint) {
        throw new Error('AI 配置不完整，请检查 API 地址和模型名称')
    }
    const tools = params.tools || []
    const includeStreamUsage = params.includeStreamUsage !== false
    const payload = buildAgentPayload({
        config: clean,
        systemPrompt: params.systemPrompt,
        turns: params.turns,
        tools,
        temperature: params.temperature ?? 0.6,
        maxTokens: params.maxTokens ?? null,
        stream: true,
        includeStreamUsage,
    })

    const connectTimeoutMs = Math.max(50, params.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS)
    const firstTokenTimeoutMs = Math.max(50, params.firstTokenTimeoutMs ?? DEFAULT_FIRST_TOKEN_TIMEOUT_MS)
    const idleChunkTimeoutMs = Math.max(50, params.idleChunkTimeoutMs ?? DEFAULT_IDLE_CHUNK_TIMEOUT_MS)
    const totalRequestTimeoutMs = Math.max(
        Math.max(connectTimeoutMs, firstTokenTimeoutMs, idleChunkTimeoutMs),
        params.totalRequestTimeoutMs ?? DEFAULT_TOTAL_REQUEST_TIMEOUT_MS,
    )
    const doFetch = params.fetchFn || fetch

    const requestStartMs = Date.now()
    let firstContentMs = 0

    const attemptCtrl = new AbortController()
    let abortReason: { kind: 'user' | 'timeout'; shortReason: string; message: string } | null = null
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null

    const abortForTimeout = (shortReason: string, message: string) => {
        if (abortReason) return
        abortReason = { kind: 'timeout', shortReason, message }
        attemptCtrl.abort()
        if (activeReader) {
            void activeReader.cancel().catch(() => {})
        }
    }

    const onOuterAbort = () => {
        if (!abortReason) {
            abortReason = { kind: 'user', shortReason: '已取消', message: '已取消请求' }
        }
        attemptCtrl.abort()
        if (activeReader) {
            void activeReader.cancel().catch(() => {})
        }
    }

    if (params.signal?.aborted) {
        onOuterAbort()
        throw new Error('已取消请求')
    }
    params.signal?.addEventListener('abort', onOuterAbort, { once: true })

    let connectTimer: NodeJS.Timeout | null = setTimeout(
        () => abortForTimeout('连接超时', `连接 AI 接口超时（超过 ${Math.round(connectTimeoutMs / 1000)} 秒无响应）`),
        connectTimeoutMs,
    )
    let firstTokenTimer: NodeJS.Timeout | null = null
    let idleTimer: NodeJS.Timeout | null = null
    const totalTimer: NodeJS.Timeout = setTimeout(
        () =>
            abortForTimeout(
                '单次生成超时',
                `单次生成总耗时超出上限（超过 ${Math.round(totalRequestTimeoutMs / 1000)} 秒）`,
            ),
        totalRequestTimeoutMs,
    )

    const clearAllTimers = () => {
        if (connectTimer) {
            clearTimeout(connectTimer)
            connectTimer = null
        }
        if (firstTokenTimer) {
            clearTimeout(firstTokenTimer)
            firstTokenTimer = null
        }
        if (idleTimer) {
            clearTimeout(idleTimer)
            idleTimer = null
        }
        clearTimeout(totalTimer)
    }

    const armIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(
            () =>
                abortForTimeout(
                    '生成卡顿超时',
                    `流式生成长时间停滞（超过 ${Math.round(idleChunkTimeoutMs / 1000)} 秒未输出新内容）`,
                ),
            idleChunkTimeoutMs,
        )
    }

    const markMeaningfulProgress = () => {
        if (!firstContentMs) {
            firstContentMs = Date.now()
            if (firstTokenTimer) {
                clearTimeout(firstTokenTimer)
                firstTokenTimer = null
            }
        }
        armIdleTimer()
    }

    try {
        const response = await doFetch(endpoint, {
            method: 'POST',
            headers: buildAuthHeaders(clean, true),
            body: JSON.stringify(payload),
            signal: attemptCtrl.signal,
        })

        if (connectTimer) {
            clearTimeout(connectTimer)
            connectTimer = null
        }

        if (!response.ok) {
            const errBody = await response.text().catch(() => '')
            if (
                includeStreamUsage &&
                clean.apiFormat === 'openai_compatible' &&
                response.status >= 400 &&
                response.status <= 422 &&
                errBody.toLowerCase().includes('stream_options')
            ) {
                clearAllTimers()
                params.signal?.removeEventListener('abort', onOuterAbort)
                return streamAgentTurnOnce({ ...params, includeStreamUsage: false })
            }
            const detail = extractErrorMessage(errBody)
            const formatted = detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`
            if (
                tools.length > 0 &&
                response.status >= 400 &&
                response.status <= 422 &&
                looksLikeToolsUnsupportedError(errBody)
            ) {
                throw new AiToolsUnsupportedError(formatted)
            }
            if (RETRYABLE_HTTP_STATUSES.has(response.status) && !looksLikePermanentQuotaOrContextError(errBody)) {
                const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
                const reasonLabel = response.status === 429 ? '接口触发限流' : `接口返回 HTTP ${response.status}`
                throw new AiRetryableError(formatted, reasonLabel, retryAfterMs)
            }
            throw new Error(formatted)
        }

        firstTokenTimer = setTimeout(
            () =>
                abortForTimeout(
                    '等待模型响应超时',
                    `长时间未收到模型输出（超过 ${Math.round(firstTokenTimeoutMs / 1000)} 秒无内容）`,
                ),
            firstTokenTimeoutMs,
        )

        const contentType = (response.headers.get('content-type') || '').toLowerCase()
        const usageAcc = new UsageStreamAccumulator()
        const toolAcc = new ToolCallStreamAccumulator()
        let fullText = ''
        let reasoningText = ''
        let finishReason = ''
        let streamError = ''
        let receivedDone = false

        const handleParsedObject = async (obj: Record<string, unknown>) => {
            if (obj.error) {
                const errText = extractErrorMessage(JSON.stringify(obj))
                if (errText) streamError = errText
            }
            if (clean.apiFormat === 'anthropic' && obj.type === 'message_stop') {
                receivedDone = true
            }
            const fr = extractFinishReason(clean.apiFormat, obj)
            if (fr) finishReason = fr
            usageAcc.consumeObject(clean.apiFormat, obj)
            const gotToolChunk = toolAcc.consumeObject(clean.apiFormat, obj)
            if (gotToolChunk) {
                markMeaningfulProgress()
            }
            const delta = extractStreamDelta(clean.apiFormat, obj)
            if (delta) {
                markMeaningfulProgress()
                fullText += delta
                await params.onDelta?.(delta)
            } else {
                const rDelta = extractReasoningDelta(clean.apiFormat, obj)
                if (rDelta) {
                    markMeaningfulProgress()
                    if (reasoningText.length < 8000) reasoningText += rDelta
                    await params.onReasoningDelta?.(rDelta)
                }
            }
        }

        if (contentType.includes('text/event-stream') && response.body) {
            const reader = response.body.getReader()
            activeReader = reader
            const decoder = new TextDecoder('utf-8')
            let buffer = ''
            try {
                while (!receivedDone && !attemptCtrl.signal.aborted) {
                    const { done, value } = await reader.read()
                    if (done) break
                    if (firstContentMs > 0) {
                        // Raw bytes still arriving after first token, keep watchdog alive if valid SSE lines arrive below
                    }
                    buffer += decoder.decode(value, { stream: true })
                    let nlIdx = buffer.indexOf('\n')
                    while (nlIdx >= 0) {
                        const line = buffer.slice(0, nlIdx).trim()
                        buffer = buffer.slice(nlIdx + 1)
                        nlIdx = buffer.indexOf('\n')
                        if (!line || line.startsWith(':') || line.startsWith('event:') || !line.startsWith('data:')) {
                            continue
                        }
                        const data = line.slice(5).trim()
                        if (!data) continue
                        if (data === '[DONE]') {
                            receivedDone = true
                            break
                        }
                        try {
                            const parsed = JSON.parse(data)
                            if (parsed && typeof parsed === 'object') {
                                await handleParsedObject(parsed as Record<string, unknown>)
                                if (receivedDone) break
                            }
                        } catch {
                            // ignore partial/malformed SSE chunk
                        }
                    }
                }
                if (receivedDone) {
                    void reader.cancel().catch(() => {})
                } else if (!attemptCtrl.signal.aborted) {
                    const tail = buffer.trim()
                    if (tail.startsWith('data:')) {
                        const data = tail.slice(5).trim()
                        if (data && data !== '[DONE]') {
                            try {
                                const parsed = JSON.parse(data)
                                if (parsed && typeof parsed === 'object') {
                                    await handleParsedObject(parsed as Record<string, unknown>)
                                }
                            } catch {
                                // ignore
                            }
                        }
                    }
                }
            } finally {
                activeReader = null
                try {
                    reader.releaseLock()
                } catch {
                    // ignore already-released lock
                }
            }
        } else {
            const raw = await response.text()
            try {
                const parsed = JSON.parse(raw)
                if (parsed && typeof parsed === 'object') {
                    await handleParsedObject(parsed as Record<string, unknown>)
                }
            } catch {
                // 某些反代虽然 Content-Type 不是 text/event-stream 但仍返回 SSE 文本
                for (const rawLine of raw.split('\n')) {
                    const line = rawLine.trim()
                    if (!line.startsWith('data:')) continue
                    const data = line.slice(5).trim()
                    if (!data || data === '[DONE]') continue
                    try {
                        const parsed = JSON.parse(data)
                        if (parsed && typeof parsed === 'object') {
                            await handleParsedObject(parsed as Record<string, unknown>)
                        }
                    } catch {
                        // ignore
                    }
                }
                if (!fullText && !toolAcc.toToolCalls().length) {
                    streamError = extractErrorMessage(raw)
                }
            }
        }

        if (abortReason) {
            if (abortReason.kind === 'user') throw new Error(abortReason.message)
            throw new AiRetryableError(abortReason.message, abortReason.shortReason)
        }

        const endMs = Date.now()
        const durationMs = Math.max(1, endMs - requestStartMs)
        const generationDurationMs = firstContentMs > 0 ? Math.max(0, endMs - firstContentMs) : durationMs
        const calls = toolAcc.toToolCalls()
        const text = fullText.trim()
        const reasoning = reasoningText.trim()

        if (!text && calls.length === 0) {
            if (streamError) {
                if (looksLikePermanentQuotaOrContextError(streamError)) {
                    throw new Error(`模型返回异常：${streamError}`)
                }
                throw new AiRetryableError(`模型返回异常：${streamError}`, '流式返回异常')
            }
            if (reasoning && (finishReason.toLowerCase() === 'length' || finishReason === 'MAX_TOKENS')) {
                throw new Error('模型思考耗尽了输出长度上限，未能输出正文（请重试或切换常规对话模型）')
            }
            if (reasoning) {
                throw new AiRetryableError(
                    '模型仅输出了思考过程，未返回最终正文内容（可重试或切换常规对话模型）',
                    '模型未输出正文',
                )
            }
            throw new AiRetryableError('模型未返回有效文本内容', '模型返回空内容')
        }

        return {
            text,
            reasoningText: reasoning,
            toolCalls: calls,
            finishReason,
            inputTokens: usageAcc.inputTokens,
            outputTokens: usageAcc.outputTokens,
            durationMs,
            generationDurationMs,
        }
    } catch (err) {
        if (abortReason) {
            if (abortReason.kind === 'user') throw new Error(abortReason.message)
            throw new AiRetryableError(abortReason.message, abortReason.shortReason)
        }
        if (err instanceof AiRetryableError || err instanceof AiToolsUnsupportedError) {
            throw err
        }
        if (!params.signal?.aborted && looksLikeTransientNetworkError(err)) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new AiRetryableError(`网络请求中断：${msg}`, '网络波动中断')
        }
        throw err
    } finally {
        clearAllTimers()
        params.signal?.removeEventListener('abort', onOuterAbort)
    }
}

export const streamAgentTurn = async (params: StreamAgentTurnParams): Promise<LlmAgentTurnResult> => {
    const maxAttempts = Math.min(5, Math.max(1, Math.round(params.maxAttempts ?? DEFAULT_MAX_LLM_ATTEMPTS)))
    const baseDelayMs = Math.max(20, params.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS)

    let lastError: unknown = null
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (params.signal?.aborted) {
            throw new Error('已取消请求')
        }
        try {
            return await streamAgentTurnOnce(params)
        } catch (err) {
            lastError = err
            if (params.signal?.aborted) throw err
            if (attempt >= maxAttempts || !(err instanceof AiRetryableError)) {
                throw err
            }
            const jitter = 0.85 + Math.random() * 0.3
            const delayMs =
                err.retryAfterMs !== undefined
                    ? err.retryAfterMs
                    : Math.round(baseDelayMs * Math.pow(2.2, attempt - 1) * jitter)
            await params.onRetry?.({
                attempt: attempt + 1,
                maxAttempts,
                reason: err.shortReason,
                delayMs,
            })
            await sleepWithSignal(delayMs, params.signal)
        }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError || 'AI 请求失败'))
}

export const testAiConnection = async (rawConfig: SyncedAiModelConfig): Promise<LlmConnectionTestResult> => {
    const clean = sanitizeAiModelConfig(rawConfig)
    if (!normalizeBaseUrl(clean.baseUrl)) {
        return { ok: false, latencyMs: 0, message: '请先填写有效的 API 地址', replyPreview: '' }
    }
    if (!clean.model) {
        return { ok: false, latencyMs: 0, message: '请先填写模型名称', replyPreview: '' }
    }
    const endpoint = resolveChatEndpoint(clean.apiFormat, clean.baseUrl, clean.model, false)
    if (!endpoint) {
        return { ok: false, latencyMs: 0, message: '无法解析请求地址，请检查配置', replyPreview: '' }
    }
    const payload = buildAgentPayload({
        config: clean,
        systemPrompt: 'You are a connectivity test helper.',
        turns: [{ role: 'user', text: 'Reply with OK.' }],
        temperature: 0,
        maxTokens: 16,
        stream: false,
        includeStreamUsage: false,
    })
    const startMs = Date.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    try {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: buildAuthHeaders(clean, false),
            body: JSON.stringify(payload),
            signal: controller.signal,
        })
        const latencyMs = Math.max(1, Date.now() - startMs)
        const raw = await res.text().catch(() => '')
        if (!res.ok) {
            const err = extractErrorMessage(raw)
            return {
                ok: false,
                latencyMs,
                message: err ? `HTTP ${res.status}: ${err}` : `HTTP ${res.status}`,
                replyPreview: '',
            }
        }
        let preview = ''
        try {
            const parsed = JSON.parse(raw) as Record<string, unknown>
            preview = extractStreamDelta(clean.apiFormat, parsed).trim().slice(0, 40)
        } catch {
            preview = ''
        }
        return {
            ok: true,
            latencyMs,
            message: `Bifröst 连接正常 (${latencyMs}ms)`,
            replyPreview: preview,
        }
    } catch (error) {
        const latencyMs = Math.max(0, Date.now() - startMs)
        return {
            ok: false,
            latencyMs,
            message: error instanceof Error ? error.message : String(error),
            replyPreview: '',
        }
    } finally {
        clearTimeout(timer)
    }
}

export const fetchAvailableAiModels = async (rawConfig: SyncedAiModelConfig): Promise<string[]> => {
    const clean = sanitizeAiModelConfig(rawConfig)
    const endpoint = resolveModelsEndpoint(clean.apiFormat, clean.baseUrl)
    if (!endpoint) throw new Error('请先填写有效的 API 地址')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 25_000)
    try {
        const res = await fetch(endpoint, {
            method: 'GET',
            headers: buildAuthHeaders(clean, false),
            signal: controller.signal,
        })
        const raw = await res.text().catch(() => '')
        if (!res.ok) {
            const err = extractErrorMessage(raw)
            throw new Error(err ? `HTTP ${res.status}: ${err}` : `HTTP ${res.status}`)
        }
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const out = new Set<string>()
        if (Array.isArray(parsed.data)) {
            for (const item of parsed.data as Array<Record<string, unknown>>) {
                const id = safeStr(item?.id).trim()
                if (id) out.add(id)
            }
        }
        if (Array.isArray(parsed.models)) {
            for (const item of parsed.models as Array<Record<string, unknown>>) {
                const id = (safeStr(item?.name) || safeStr(item?.id)).replace(/^models\//i, '').trim()
                if (id) out.add(id)
            }
        }
        const list = Array.from(out).sort()
        if (list.length === 0) {
            throw new Error('接口未返回可用模型列表，请手动填写模型名称')
        }
        return list
    } finally {
        clearTimeout(timer)
    }
}
