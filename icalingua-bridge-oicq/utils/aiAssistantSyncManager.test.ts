import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
    AiAssistantSyncManager,
    PRIMARY_AI_ASSISTANT_ID,
    PRIMARY_AI_ASSISTANT_ROOM_ID,
    type AiAssistantSyncUpdateEvent,
} from './aiAssistantSyncManager'

test('AiAssistantSyncManager persists profiles, messages, briefings and atomic briefing claim locks', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-ai-sync-'))
    const storeFile = path.join(tmpDir, 'ai_assistant.json')
    try {
        const events: AiAssistantSyncUpdateEvent[] = []
        const mgr = new AiAssistantSyncManager(storeFile)
        mgr.setBroadcastHandler((ev) => events.push(ev))

        const pRes = mgr.upsertProfile(
            {
                assistantId: PRIMARY_AI_ASSISTANT_ID,
                roomId: PRIMARY_AI_ASSISTANT_ROOM_ID,
                name: '小光',
                systemPrompt: '你是贴心的群聊情报官',
                temperature: 0.7,
                maxContextTokens: 32_000,
                followUpMode: 'steer',
                customPersonas: [
                    {
                        id: 'p_dev',
                        title: '开发搭档',
                        subtitle: '架构与排错',
                        systemPrompt: '你擅长排错与架构分析',
                        temperature: 0.3,
                        maxContextTokens: 64_000,
                    },
                ],
                excludedRoomIds: [-1001, -1002],
                updatedAt: 1000,
            },
            'sock-1',
        )
        assert.equal(pRes.applied, true)
        assert.equal(pRes.profile.name, '小光')
        assert.equal(pRes.profile.maxContextTokens, 32_000)
        assert.equal(pRes.profile.followUpMode, 'steer')
        assert.equal(pRes.profile.customPersonas.length, 1)
        assert.equal(pRes.profile.customPersonas[0].title, '开发搭档')
        assert.equal(pRes.profile.roomId, PRIMARY_AI_ASSISTANT_ROOM_ID)

        const mRes = mgr.upsertMessage(
            {
                id: 'msg-1',
                assistantId: PRIMARY_AI_ASSISTANT_ID,
                role: 'assistant',
                content: '已帮你定位到 [月之嗦面](hikaria://jump/-10086/m99)',
                jumpRefs: [
                    {
                        roomId: -10086,
                        roomName: '月之嗦面',
                        messageId: 'm99',
                        label: '月之嗦面',
                        preview: '手台到了',
                    },
                ],
                inputTokens: 1850,
                outputTokens: 420,
                contextUsedTokens: 2270,
                contextLimitTokens: 16000,
                tokensPerSecond: 62.4,
                createdAt: 2000,
                updatedAt: 2000,
            },
            'sock-1',
        )
        assert.equal(mRes.message.jumpRefs.length, 1)
        assert.equal(mRes.message.inputTokens, 1850)
        assert.equal(mRes.message.outputTokens, 420)
        assert.equal(mRes.message.tokensPerSecond, 62.4)

        const tRes = mgr.upsertBriefingTask({
            id: 'morning-1',
            assistantId: PRIMARY_AI_ASSISTANT_ID,
            title: 'AI 早报',
            hour: 8,
            minute: 15,
            daysOfWeek: [1, 2, 3, 4, 5],
            scopeMode: 'selected_rooms',
            roomIds: [-10086],
        })
        assert.equal(tRes.task.hour, 8)
        assert.equal(tRes.task.minute, 15)

        // Device A claims slot; Device B must be rejected while lease active
        const claimA = mgr.claimBriefingRun({
            taskId: 'morning-1',
            slotKey: '2026-12-31_08:15',
            deviceId: 'desktop-A',
        })
        assert.equal(claimA.granted, true)

        const claimB = mgr.claimBriefingRun({
            taskId: 'morning-1',
            slotKey: '2026-12-31_08:15',
            deviceId: 'android-B',
        })
        assert.equal(claimB.granted, false)
        assert.equal(claimB.ownerDeviceId, 'desktop-A')

        mgr.finishBriefingRun({
            taskId: 'morning-1',
            slotKey: '2026-12-31_08:15',
            deviceId: 'desktop-A',
            status: 'success',
            coveredUntilMs: 5000,
        })

        // Completed slot cannot be claimed again even by Device A
        const claimAgain = mgr.claimBriefingRun({
            taskId: 'morning-1',
            slotKey: '2026-12-31_08:15',
            deviceId: 'desktop-A',
        })
        assert.equal(claimAgain.granted, false)
        assert.equal(claimAgain.completed, true)

        // Reload from disk and verify full durability
        const reloaded = new AiAssistantSyncManager(storeFile)
        const snap = reloaded.getSnapshot()
        assert.equal(snap.profiles.length, 1)
        assert.equal(snap.profiles[0].name, '小光')
        assert.equal(snap.profiles[0].maxContextTokens, 32_000)
        assert.equal(snap.profiles[0].followUpMode, 'steer')
        assert.equal(snap.profiles[0].customPersonas.length, 1)
        assert.equal(snap.profiles[0].customPersonas[0].maxContextTokens, 64_000)
        assert.equal(snap.messagesByAssistant[PRIMARY_AI_ASSISTANT_ID].length, 1)
        assert.equal(snap.briefingTasks.length, 1)
        assert.equal(snap.briefingTasks[0].lastRunSlotKey, '2026-12-31_08:15')
        assert.equal(snap.briefingTasks[0].lastCoveredUntilMs, 5000)
        assert.ok(events.length >= 4)

        // Older updatedAt with monotonically newer lastReadTime must still advance lastReadTime (clock-skew resilience)
        const olderUpdatedAt = reloaded.getSnapshot().profiles[0].updatedAt - 10_000
        const readAdv = reloaded.upsertProfile(
            {
                assistantId: PRIMARY_AI_ASSISTANT_ID,
                name: '旧名字不应覆盖',
                lastReadTime: 999_999,
                updatedAt: olderUpdatedAt,
            },
            'sock-2',
        )
        assert.equal(readAdv.applied, true)
        assert.equal(readAdv.profile.name, '小光')
        assert.equal(readAdv.profile.lastReadTime, 999_999)

        // Delete message and verify snapshot reflects deletion
        const delRes = reloaded.deleteMessages({
            assistantId: PRIMARY_AI_ASSISTANT_ID,
            messageIds: ['msg-1'],
        })
        assert.equal(delRes.deletedCount, 1)
        assert.equal(reloaded.getSnapshot().messagesByAssistant[PRIMARY_AI_ASSISTANT_ID].length, 0)
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})
