import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type Message from '@icalingua/types/Message'
import type Room from '@icalingua/types/Room'
import type StorageProvider from '@icalingua/types/StorageProvider'
import { AiConfigManager } from './aiConfigManager'
import {
    loadForwardMessagesRecursive,
    loadMessagesForSummaryRange,
    prepareForwardSummaryTranscript,
} from './aiDataAccess'
import { executeWebFetch, executeWebSearch, resolveWebSearchEndpoints } from './aiWebSearchClient'
import { AiAssistantSyncManager } from './aiAssistantSyncManager'
import { AiAssistantRuntime, findDueBriefingSlot } from './aiAssistantRuntime'
import {
    buildAgentPayload,
    resolveChatEndpoint,
    streamAgentTurn,
    ToolCallStreamAccumulator,
    UsageStreamAccumulator,
    type LlmAgentTurnResult,
    type LlmRetryEvent,
} from './aiLlmClient'

const makeMockStorage = (rooms: Room[], messagesByRoom: Record<number, Message[]>): StorageProvider =>
    ({
        getAllRooms: async () => rooms,
        getRoom: async (roomId: number) => rooms.find((r) => r.roomId === roomId)!,
        fetchMessages: async (
            roomId: number,
            options: { before?: { time: number; id: string | number } },
            limit: number,
        ) => {
            const all = messagesByRoom[roomId] || []
            const filtered = options?.before ? all.filter((m) => Number(m.time || 0) < options.before!.time) : all
            return filtered.slice(-limit)
        },
        fetchMessagesAround: async (roomId: number) => messagesByRoom[roomId] || [],
        searchMessages: async (roomId: number, keyword: string) => {
            const roomsToScan = roomId === 0 ? Object.keys(messagesByRoom).map(Number) : [roomId]
            const out: Message[] = []
            for (const rid of roomsToScan) {
                for (const m of messagesByRoom[rid] || []) {
                    if (!keyword || m.content.includes(keyword)) out.push({ ...m, roomId: rid })
                }
            }
            return out
        },
        isMessageSearchIndexReady: () => true,
        resolveUnreadTargetMessageId: async (roomId: number, unreadCount: number) => {
            const list = (messagesByRoom[roomId] || []).filter((m) => !m.system)
            if (unreadCount <= 0 || list.length === 0) return null
            const target = list[Math.max(0, list.length - unreadCount)]
            return target ? String(target._id) : null
        },
        getMessage: async (roomId: number, id: string) =>
            (messagesByRoom[roomId] || []).find((m) => String(m._id) === String(id)) || (null as unknown as Message),
    }) as unknown as StorageProvider

const waitUntil = async (predicate: () => boolean, timeoutMs = 3000) => {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
        if (predicate()) return
        await new Promise((r) => setTimeout(r, 15))
    }
    throw new Error('Timed out waiting for condition')
}

test('AiConfigManager persists BYOK profiles and resolves scene slots with fallback', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-ai-cfg-'))
    const file = path.join(tmpDir, 'ai_config.json')
    try {
        const mgr = new AiConfigManager(file)
        assert.equal(mgr.isConfigured(), false)
        const saved = mgr.saveConfig({
            version: 2,
            profiles: [
                {
                    id: 'main',
                    name: '主力',
                    config: {
                        apiFormat: 'openai_compatible',
                        baseUrl: 'https://api.example.com/v1/',
                        apiKey: 'sk-test-123',
                        model: 'deepseek-v4.1-flash',
                    },
                },
                {
                    id: 'fast',
                    name: '快模型',
                    config: {
                        apiFormat: 'gemini',
                        baseUrl: 'https://generativelanguage.googleapis.com',
                        apiKey: 'gk-test',
                        model: 'gemini-2.5-flash',
                    },
                },
            ],
            slots: {
                chatProfileId: 'main',
                summaryProfileId: 'fast',
                searchProfileId: '',
                briefingProfileId: '',
            },
        })
        assert.equal(saved.profiles.length, 2)
        assert.equal(saved.providers.length, 2)
        assert.equal(saved.profiles[0].config.baseUrl, 'https://api.example.com/v1')
        assert.equal(saved.profiles[0].providerId, saved.providers[0].id)
        assert.equal(mgr.resolveProfile('summary')?.id, 'fast')
        assert.equal(mgr.resolveProfile('briefing')?.id, 'main')

        // 相同提供商（v2 平铺）自动归并，并且修改提供商凭据会同步到旗下所有模型
        const grouped = mgr.saveConfig({
            version: 2,
            profiles: [
                {
                    id: 'd1',
                    name: 'deepseek-chat',
                    apiFormat: 'openai_compatible',
                    baseUrl: 'https://api.deepseek.com/v1/',
                    apiKey: 'sk-ds-1',
                    model: 'deepseek-chat',
                },
                {
                    id: 'd2',
                    name: 'deepseek-reasoner',
                    apiFormat: 'openai_compatible',
                    baseUrl: 'https://api.deepseek.com/v1',
                    apiKey: 'sk-ds-1',
                    model: 'deepseek-reasoner',
                },
            ],
            slots: { chatProfileId: 'd1', summaryProfileId: 'd2' },
        })
        assert.equal(grouped.providers.length, 1)
        assert.equal(grouped.providers[0].name, 'DeepSeek')
        assert.equal(grouped.profiles[0].providerId, grouped.providers[0].id)
        assert.equal(grouped.profiles[1].providerId, grouped.providers[0].id)

        const rotated = mgr.saveConfig({
            version: 3,
            providers: [{ ...grouped.providers[0], apiKey: 'sk-ds-rotated' }],
            profiles: grouped.profiles.map((p) => ({
                id: p.id,
                name: p.name,
                providerId: p.providerId,
                model: p.model,
            })),
            slots: grouped.slots,
        })
        assert.equal(rotated.profiles[0].config.apiKey, 'sk-ds-rotated')
        assert.equal(rotated.profiles[1].config.apiKey, 'sk-ds-rotated')

        const reloaded = new AiConfigManager(file)
        assert.equal(reloaded.isConfigured(), true)
        assert.equal(reloaded.resolveProfile('chat')?.config.apiKey, 'sk-ds-rotated')
        assert.equal(reloaded.resolveProfile('summary')?.config.apiKey, 'sk-ds-rotated')
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('aiLlmClient resolves endpoints, builds 3-protocol payloads with tool+steer merge, and parses usage', () => {
    assert.equal(
        resolveChatEndpoint('openai_compatible', 'https://api.openai.com/v1', 'gpt-4o', true),
        'https://api.openai.com/v1/chat/completions',
    )
    assert.equal(
        resolveChatEndpoint('anthropic', 'https://api.anthropic.com', 'claude-sonnet', true),
        'https://api.anthropic.com/v1/messages',
    )
    assert.equal(
        resolveChatEndpoint('gemini', 'https://generativelanguage.googleapis.com', 'gemini-2.5-flash', true),
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    )

    const turns = [
        { role: 'user' as const, text: '查一下群' },
        {
            role: 'assistant' as const,
            toolCalls: [{ id: 'c1', name: 'list_chats', argumentsJson: '{"query":"月之嗦面"}' }],
        },
        { role: 'tool' as const, text: '{"chats":[]}', toolCallId: 'c1', toolName: 'list_chats' },
        { role: 'user' as const, text: '顺便看输入法群' },
    ]
    const anth = buildAgentPayload({
        config: { apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'k', model: 'claude' },
        systemPrompt: 'sys',
        turns,
        temperature: 0.5,
        stream: true,
    })
    assert.equal((anth.messages as unknown[]).length, 3)

    const gem = buildAgentPayload({
        config: {
            apiFormat: 'gemini',
            baseUrl: 'https://generativelanguage.googleapis.com',
            apiKey: 'k',
            model: 'gemini',
        },
        systemPrompt: 'sys',
        turns,
        temperature: 0.5,
        stream: true,
    })
    assert.equal((gem.contents as unknown[]).length, 3)

    const usage = new UsageStreamAccumulator()
    usage.consumeObject('openai_compatible', { usage: { prompt_tokens: 1100, completion_tokens: 230 } })
    assert.equal(usage.inputTokens, 1100)
    assert.equal(usage.outputTokens, 230)

    const toolsAcc = new ToolCallStreamAccumulator()
    toolsAcc.consumeObject('openai_compatible', {
        choices: [
            { delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'list_chats', arguments: '{}' } }] } },
        ],
    })
    assert.equal(toolsAcc.toToolCalls().length, 1)
    assert.equal(toolsAcc.toToolCalls()[0].name, 'list_chats')
})

test('AiAssistantRuntime executes tools, drains queue, and runs scheduled briefings on server', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-ai-rt-'))
    try {
        const syncMgr = new AiAssistantSyncManager(path.join(tmpDir, 'ai_assistant.json'))
        const cfgMgr = new AiConfigManager(path.join(tmpDir, 'ai_config.json'))
        cfgMgr.saveConfig({
            version: 2,
            profiles: [
                {
                    id: 'main',
                    name: 'TestModel',
                    config: {
                        apiFormat: 'openai_compatible',
                        baseUrl: 'https://api.example.com/v1',
                        apiKey: 'sk-1',
                        model: 'test-model',
                    },
                },
            ],
            slots: { chatProfileId: 'main' },
        })

        const now = Date.now()
        const mockRoom: Room = {
            roomId: -10086,
            roomName: '月之嗦面',
            index: 1,
            unreadCount: 2,
            priority: 5,
            utime: now - 1000,
            users: [
                { _id: 1, username: '1' },
                { _id: 2, username: '2' },
                { _id: 3, username: '3' },
            ],
            lastMessage: { content: '早安', timestamp: '09:00', username: '七七' },
        }
        const mockMessages: Message[] = [
            {
                _id: 'm1',
                roomId: -10086,
                senderId: 123,
                username: '七七',
                content: '今天做服务端 AI 迁移',
                time: now - 60_000,
                files: [],
            },
        ]
        const storage = makeMockStorage([mockRoom], { [-10086]: mockMessages })

        let callCount = 0
        const emittedEvents: Array<{ event: string; payload: unknown }> = []
        const mockLlm = async (params: {
            turns: Array<{ role: string; text?: string }>
            tools?: unknown[]
            onDelta?: (d: string) => void | Promise<void>
        }): Promise<LlmAgentTurnResult> => {
            callCount++
            await new Promise((r) => setTimeout(r, 35))
            if (callCount === 1 && params.tools && params.tools.length > 0) {
                return {
                    text: '',
                    reasoningText: '',
                    toolCalls: [{ id: 'c1', name: 'list_chats', argumentsJson: '{}' }],
                    finishReason: 'tool_calls',
                    inputTokens: 120,
                    outputTokens: 30,
                    durationMs: 40,
                    generationDurationMs: 20,
                }
            }
            const reply = `回复 #${callCount} [月之嗦面](hikaria://jump/-10086/m1)`
            await params.onDelta?.(reply)
            return {
                text: reply,
                reasoningText: '',
                toolCalls: [],
                finishReason: 'stop',
                inputTokens: 300,
                outputTokens: 50,
                durationMs: 120,
                generationDurationMs: 100,
            }
        }

        const runtime = new AiAssistantRuntime(
            syncMgr,
            cfgMgr,
            mockLlm as typeof import('./aiLlmClient').streamAgentTurn,
        )
        runtime.setHandlers({
            getStorage: () => storage,
            emitToAll: (event, payload) => emittedEvents.push({ event, payload }),
        })

        // Queue mode: send 2 messages back-to-back, second queues and auto-runs after first finishes
        const r1 = runtime.sendMessage({ text: '看看群列表' })
        assert.equal(r1.ok, true)
        const r2 = runtime.sendMessage({ text: '第二条追问' })
        assert.equal(r2.ok, true)
        assert.equal(r2.queued, true)
        assert.equal(runtime.getRuntimeState().queuedMessages.length, 1)

        await waitUntil(
            () => !runtime.getRuntimeState().generating && runtime.getRuntimeState().queuedMessages.length === 0,
        )

        const msgs = runtime.getMessages()
        assert.equal(msgs.length, 4) // u1, a1, u2, a2
        assert.equal(msgs[1].toolTraces.length, 1)
        assert.equal(msgs[1].toolTraces[0].toolName, 'list_chats')
        assert.ok(msgs[1].inputTokens > 0)
        assert.ok(msgs[1].tokensPerSecond > 0)

        // Briefing schedule check + server execution
        const curDate = new Date()
        const taskRes = syncMgr.upsertBriefingTask({
            id: 'brief_test_1',
            title: '测试简报',
            enabled: true,
            hour: curDate.getHours(),
            minute: curDate.getMinutes(),
            daysOfWeek: [],
            scopeMode: 'all_active',
            lookbackMode: 'last_24h',
            catchUpHours: 6,
        })
        assert.ok(findDueBriefingSlot(taskRes.task, Date.now()))
        await runtime.checkAndRunDueBriefings(Date.now())
        const afterBriefing = runtime.getMessages()
        assert.ok(afterBriefing.some((m) => m.role === 'briefing' && m.briefingTaskId === 'brief_test_1'))
        assert.ok(emittedEvents.some((e) => e.event === 'aiAssistantNotification'))

        runtime.stop()
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('aiWebSearchClient resolves v1/tools/search + v1/tools/fetch from provider and executes multi-format search', async () => {
    const providers = [
        {
            id: 'p_77',
            name: '77API',
            apiFormat: 'openai_compatible' as const,
            baseUrl: 'http://10.10.1.8:3001/v1',
            apiKey: 'sk-test-77',
        },
    ]

    // Auto-derive /v1/tools/search and /v1/tools/fetch from provider baseUrl
    const resolved = resolveWebSearchEndpoints(
        {
            enabled: true,
            format: 'tools_search',
            providerId: 'p_77',
            searchEndpointUrl: '',
            fetchEndpointUrl: '',
            apiKey: '',
            maxResults: 6,
            includeContent: false,
        },
        providers,
    )
    assert.ok(resolved)
    assert.equal(resolved.searchUrl, 'http://10.10.1.8:3001/v1/tools/search')
    assert.equal(resolved.fetchUrl, 'http://10.10.1.8:3001/v1/tools/fetch')
    assert.equal(resolved.apiKey, 'sk-test-77')

    const calls: Array<{ url: string; body: string; auth: string }> = []
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const headers = (init?.headers || {}) as Record<string, string>
        calls.push({ url, body: String(init?.body || ''), auth: headers.Authorization || '' })
        if (url.endsWith('/tools/search')) {
            return new Response(
                JSON.stringify({
                    results: [
                        {
                            title: 'DeepSeek V4 Release Notes',
                            url: 'https://api-docs.deepseek.com/v4',
                            snippet: 'DeepSeek V4 search API overview',
                            summary: 'Full overview of /v1/tools/search and /v1/tools/fetch.',
                            content: '',
                            date: '2026-10-17',
                            rerank_score: 2.6,
                        },
                    ],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
        }
        if (url.endsWith('/tools/fetch')) {
            return new Response(
                JSON.stringify({
                    title: 'DeepSeek V4 Release Notes',
                    content: '# DeepSeek V4\n\nSupports `/v1/tools/search` and `/v1/tools/fetch`.',
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
        }
        return new Response('not found', { status: 404 })
    }) as typeof fetch

    const searchRes = await executeWebSearch({
        webSearch: {
            enabled: true,
            format: 'tools_search',
            providerId: 'p_77',
            searchEndpointUrl: '',
            fetchEndpointUrl: '',
            apiKey: '',
            maxResults: 5,
            includeContent: false,
        },
        providers,
        query: 'DeepSeek V4 tools/search',
        oriQuestion: 'DeepSeek V4 怎么用 search API？',
        fetchFn: mockFetch,
    })
    assert.equal(searchRes.results.length, 1)
    assert.equal(searchRes.results[0].title, 'DeepSeek V4 Release Notes')
    assert.equal(calls[0].url, 'http://10.10.1.8:3001/v1/tools/search')
    assert.equal(calls[0].auth, 'Bearer sk-test-77')
    const sentPayload = JSON.parse(calls[0].body)
    assert.equal(sentPayload.query, 'DeepSeek V4 tools/search')
    assert.equal(sentPayload.ori_question, 'DeepSeek V4 怎么用 search API？')
    assert.equal(sentPayload.count, 5)

    const fetchRes = await executeWebFetch({
        webSearch: {
            enabled: true,
            format: 'tools_search',
            providerId: 'p_77',
            searchEndpointUrl: '',
            fetchEndpointUrl: '',
            apiKey: '',
            maxResults: 5,
            includeContent: false,
        },
        providers,
        url: 'https://api-docs.deepseek.com/v4',
        fetchFn: mockFetch,
    })
    assert.equal(fetchRes.via, 'tools_fetch')
    assert.equal(fetchRes.title, 'DeepSeek V4 Release Notes')
    assert.match(fetchRes.content, /\/v1\/tools\/search/)

    // Direct fallback SSRF guard blocks private/loopback IPs when no tools/fetch endpoint is configured
    await assert.rejects(
        () =>
            executeWebFetch({
                webSearch: {
                    enabled: true,
                    format: 'tavily',
                    providerId: '',
                    searchEndpointUrl: 'https://api.tavily.com/search',
                    fetchEndpointUrl: '',
                    apiKey: 'tvly-test',
                    maxResults: 5,
                    includeContent: false,
                },
                providers: [],
                url: 'http://127.0.0.1:6789/ping',
                fetchFn: mockFetch,
            }),
        /禁止直接抓取/,
    )
})

test('FROM_UNREAD summary works even after room.unreadCount is cleared to 0 and spans >120 messages', async () => {
    const now = Date.now()
    const total = 150
    // Spread messages across 10 days to prove no artificial 7-day truncation
    const msgs: Message[] = Array.from({ length: total }, (_, idx) => ({
        _id: `m_${String(idx + 1).padStart(4, '0')}`,
        roomId: -20001,
        senderId: 1001,
        username: '成员',
        content: `消息 #${idx + 1}`,
        time: now - (total - idx) * 2 * 3600 * 1000,
        files: [],
    }))
    const clearedRoom: Room = {
        roomId: -20001,
        roomName: '测试群',
        index: 0,
        unreadCount: 0, // Already cleared when user opened the room
        priority: 3,
        utime: now,
        users: [
            { _id: 1, username: '1' },
            { _id: 2, username: '2' },
        ],
        lastMessage: { content: '消息 #150', timestamp: '08:30', username: '成员' },
    }
    const storage = makeMockStorage([clearedRoom], { [-20001]: msgs })

    // 1. Explicit unreadCount + anchorMessageId (125 unread -> m_0026..m_0150)
    const byAnchor = await loadMessagesForSummaryRange({
        storage,
        room: clearedRoom,
        range: 'FROM_UNREAD',
        unreadCount: 125,
        unreadAnchorMessageId: 'm_0026',
        nowMs: now,
    })
    assert.equal(byAnchor.messages.length, 125)
    assert.equal(byAnchor.messages[0]._id, 'm_0026')
    assert.equal(byAnchor.messages[124]._id, 'm_0150')

    // 2. Explicit unreadCount only without anchor -> resolves anchor across >120 msgs and >7 days
    const byCountOnly = await loadMessagesForSummaryRange({
        storage,
        room: clearedRoom,
        range: 'FROM_UNREAD',
        unreadCount: 125,
        nowMs: now,
    })
    assert.equal(byCountOnly.messages.length, 125)
    assert.equal(byCountOnly.messages[0]._id, 'm_0026')

    // 3. No unread info at all -> returns empty cleanly
    const emptyRes = await loadMessagesForSummaryRange({
        storage,
        room: clearedRoom,
        range: 'FROM_UNREAD',
        nowMs: now,
    })
    assert.equal(emptyRes.messages.length, 0)
})

test('streamAgentTurn exits immediately on keep-alive [DONE], auto-retries stalls/502/empty, and fails fast on 401/abort', async () => {
    const cfg = {
        apiFormat: 'openai_compatible' as const,
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        model: 'test-model',
    }
    const encoder = new TextEncoder()

    // 1. Keep-alive SSE stream that sends [DONE] without closing must resolve immediately (not hang!)
    const keepAliveFetch = (async () => {
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(
                    encoder.encode('data: {"choices":[{"delta":{"content":"总结完成"}}]}\n\ndata: [DONE]\n\n'),
                )
                // Intentionally never calls controller.close() to simulate HTTP keep-alive proxy
            },
        })
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }) as typeof fetch
    const doneRes = await streamAgentTurn({
        config: cfg,
        systemPrompt: 'sys',
        turns: [{ role: 'user', text: 'hi' }],
        fetchFn: keepAliveFetch,
        firstTokenTimeoutMs: 500,
        idleChunkTimeoutMs: 500,
    })
    assert.equal(doneRes.text, '总结完成')

    // 2. First attempt stalls mid-stream after partial token, second returns HTTP 502, third succeeds cleanly
    let attempts = 0
    const retries: LlmRetryEvent[] = []
    let collected = ''
    const flakyFetch = (async () => {
        attempts++
        if (attempts === 1) {
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"半截"}}]}\n\n'))
                    // Stalls forever without [DONE] or close
                },
            })
            return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
        }
        if (attempts === 2) {
            return new Response(JSON.stringify({ error: { message: 'Bad Gateway' } }), {
                status: 502,
                headers: { 'Content-Type': 'application/json' },
            })
        }
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(
                    encoder.encode('data: {"choices":[{"delta":{"content":"最终成功"}}]}\n\ndata: [DONE]\n\n'),
                )
                controller.close()
            },
        })
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }) as typeof fetch

    const recovered = await streamAgentTurn({
        config: cfg,
        systemPrompt: 'sys',
        turns: [{ role: 'user', text: 'summarize' }],
        fetchFn: flakyFetch,
        maxAttempts: 3,
        firstTokenTimeoutMs: 250,
        idleChunkTimeoutMs: 90,
        retryBaseDelayMs: 25,
        onDelta: (d) => {
            collected += d
        },
        onRetry: (info) => {
            retries.push(info)
            collected = ''
        },
    })
    assert.equal(attempts, 3)
    assert.equal(retries.length, 2)
    assert.equal(retries[0].attempt, 2)
    assert.equal(retries[1].attempt, 3)
    assert.equal(recovered.text, '最终成功')
    assert.equal(collected, '最终成功')

    // 3. HTTP 401 fails fast on attempt 1 without retrying
    let authAttempts = 0
    const authFailFetch = (async () => {
        authAttempts++
        return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
        })
    }) as typeof fetch
    await assert.rejects(
        () =>
            streamAgentTurn({
                config: cfg,
                systemPrompt: 'sys',
                turns: [{ role: 'user', text: 'hi' }],
                fetchFn: authFailFetch,
                maxAttempts: 3,
                retryBaseDelayMs: 20,
            }),
        /HTTP 401/,
    )
    assert.equal(authAttempts, 1)

    // 4. User abort cancels immediately with zero retries
    const userAbort = new AbortController()
    let abortAttempts = 0
    const slowFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        abortAttempts++
        return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
    }) as typeof fetch
    setTimeout(() => userAbort.abort(), 35)
    await assert.rejects(
        () =>
            streamAgentTurn({
                config: cfg,
                systemPrompt: 'sys',
                turns: [{ role: 'user', text: 'hi' }],
                fetchFn: slowFetch,
                signal: userAbort.signal,
                maxAttempts: 3,
                retryBaseDelayMs: 20,
            }),
        /已取消/,
    )
    assert.equal(abortAttempts, 1)
})

test('Multi-level merged forward recursive expansion handles 3 levels, cycles, expired nodes, and server summary', async () => {
    const now = Date.now()
    const forwardStore: Record<string, Message[]> = {
        'root_res|MultiMsg': [
            {
                _id: 'f1',
                roomId: 0,
                senderId: 101,
                username: 'Alice',
                content: '大家看看下面这个整理好的技术方案',
                time: now - 300_000,
                files: [],
            },
            {
                _id: 'f2',
                roomId: 0,
                senderId: 102,
                username: 'Bob',
                content: '[NestedForward:sub_1]',
                code: JSON.stringify({
                    meta: { detail: { resid: 'sub_res_1', uniseq: 'sub_1', source: '架构讨论记录' } },
                }),
                time: now - 240_000,
                files: [],
            },
            {
                _id: 'f3',
                roomId: 0,
                senderId: 103,
                username: 'Carol',
                content: '[Forward:expired_res]',
                time: now - 180_000,
                files: [],
            },
        ],
        'root_res|sub_1': [
            {
                _id: 's1',
                roomId: 0,
                senderId: 201,
                username: 'Dave',
                content: '一层结论：服务端递归展开更稳',
                time: now - 220_000,
                files: [],
            },
            {
                _id: 's2',
                roomId: 0,
                senderId: 202,
                username: 'Eve',
                content: '[Forward:deep_res_2]',
                code: JSON.stringify({
                    meta: { detail: { resid: 'deep_res_2', source: '底层细节记录' } },
                }),
                time: now - 200_000,
                files: [],
            },
        ],
        'deep_res_2|MultiMsg': [
            {
                _id: 'd1',
                roomId: 0,
                senderId: 301,
                username: 'Frank',
                content: '二层细节：记得加循环检测防止死循环',
                time: now - 190_000,
                files: [],
            },
            {
                // Circular reference back to root_res must be safely skipped
                _id: 'd2',
                roomId: 0,
                senderId: 301,
                username: 'Frank',
                content: '[Forward:root_res]',
                time: now - 185_000,
                files: [],
            },
        ],
    }

    const fetchForwardMsg = async (resId: string, fileName = 'MultiMsg'): Promise<Message[]> =>
        forwardStore[`${resId}|${fileName}`] || []

    const tree = await loadForwardMessagesRecursive({
        card: { resId: 'root_res', fileName: 'MultiMsg', title: '技术方案汇总' },
        fetchForwardMsg,
    })
    assert.equal(tree.messageCount, 3)
    assert.equal(tree.nestedForwardCount, 2)
    assert.equal(tree.maxDepth, 2)

    const prepared = prepareForwardSummaryTranscript(tree)
    assert.equal(prepared.refs.length, 3)
    assert.match(prepared.transcript, /\[嵌套转发 L1] 《架构讨论记录》/)
    assert.match(prepared.transcript, /\[嵌套转发 L2] 《底层细节记录》/)
    assert.match(prepared.transcript, /二层细节：记得加循环检测防止死循环/)
    assert.match(prepared.transcript, /无法展开|已过期|循环引用/)

    // End-to-end runtime startForwardSummary
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-fwd-sum-'))
    try {
        const syncMgr = new AiAssistantSyncManager(path.join(tmpDir, 'assistant.json'))
        const cfgMgr = new AiConfigManager(path.join(tmpDir, 'config.json'))
        cfgMgr.saveConfig({
            version: 2,
            profiles: [
                {
                    id: 'main',
                    name: 'TestModel',
                    config: {
                        apiFormat: 'openai_compatible',
                        baseUrl: 'https://api.example.com/v1',
                        apiKey: 'sk-1',
                        model: 'test-model',
                    },
                },
            ],
            slots: { chatProfileId: 'main', summaryProfileId: 'main' },
        })
        const events: Array<{ event: string; payload: any }> = []
        const mockLlm = async (p: {
            turns: Array<{ text?: string }>
            onDelta?: (d: string) => void | Promise<void>
        }): Promise<LlmAgentTurnResult> => {
            assert.match(p.turns[0].text || '', /二层细节：记得加循环检测防止死循环/)
            await p.onDelta?.('## 总体概览\n已完成 3 层合并转发总结。')
            return {
                text: '## 总体概览\n已完成 3 层合并转发总结。',
                reasoningText: '',
                toolCalls: [],
                finishReason: 'stop',
                inputTokens: 150,
                outputTokens: 30,
                durationMs: 40,
                generationDurationMs: 30,
            }
        }
        const runtime = new AiAssistantRuntime(
            syncMgr,
            cfgMgr,
            mockLlm as typeof import('./aiLlmClient').streamAgentTurn,
        )
        runtime.setHandlers({
            getStorage: () => null,
            getForwardMsg: fetchForwardMsg,
            emitToAll: (event, payload) => events.push({ event, payload }),
        })
        const started = runtime.startForwardSummary({
            resId: 'root_res',
            fileName: 'MultiMsg',
            title: '技术方案汇总',
            sourceRoomId: -10086,
            sourceRoomName: '研发群',
        })
        assert.equal(started.ok, true)
        await waitUntil(() => runtime.getForwardSummaryStates().some((s) => s.phase === 'COMPLETED'))
        const finalState = runtime.getForwardSummaryStates()[0]
        assert.equal(finalState.messageCount, 3)
        assert.equal(finalState.nestedForwardCount, 2)
        assert.equal(finalState.maxDepth, 2)
        assert.match(finalState.rawMarkdown, /已完成 3 层合并转发总结/)
        assert.ok(events.some((e) => e.event === 'aiForwardSummaryUpdated' && e.payload.phase === 'COMPLETED'))
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})
