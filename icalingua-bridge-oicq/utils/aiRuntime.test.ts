import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type Message from '@icalingua/types/Message'
import type Room from '@icalingua/types/Room'
import type StorageProvider from '@icalingua/types/StorageProvider'
import { AiConfigManager } from './aiConfigManager'
import { AiAssistantSyncManager } from './aiAssistantSyncManager'
import { AiAssistantRuntime, findDueBriefingSlot } from './aiAssistantRuntime'
import {
    buildAgentPayload,
    resolveChatEndpoint,
    ToolCallStreamAccumulator,
    UsageStreamAccumulator,
    type LlmAgentTurnResult,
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
        resolveUnreadTargetMessageId: async () => null,
        getMessage: async () => null as unknown as Message,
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
