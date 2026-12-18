const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { DraftSyncManager } = require('../utils/draftSyncManager.ts')

test('DraftSyncManager 支持私聊与群聊草稿保存、持久化重载、回复与 @ 提及清洗', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'draft_sync_mgr_'))
    const filePath = path.join(tmpRoot, 'drafts.json')
    try {
        const manager = new DraftSyncManager(filePath)
        const broadcasts = []
        manager.setBroadcastHandler((event, sourceSocketId) => {
            broadcasts.push({ event, sourceSocketId })
        })

        // 群聊草稿（负数 roomId）包含文本、回复与 @ 提及
        const res1 = await manager.setDraft(
            {
                roomId: -12345678,
                text: '@张三 晚上一起吃饭',
                replyTo: {
                    messageId: 'msg-1',
                    content: '今晚有空吗',
                    senderId: 10001,
                    username: '张三',
                },
                atMentions: [
                    { text: '@张三', userId: 10001, isAll: false },
                    { text: '@不存在的提及', userId: 10002, isAll: false },
                ],
                force: true,
            },
            'sock-1',
        )
        assert.equal(res1.applied, true)
        assert.equal(res1.record.roomId, -12345678)
        assert.equal(res1.record.deleted, false)
        assert.equal(res1.record.replyTo.messageId, 'msg-1')
        // 未出现在文本中的 @ 提及应被自动过滤
        assert.deepEqual(res1.record.atMentions, [{ text: '@张三', userId: 10001, isAll: false }])
        assert.equal(broadcasts.length, 1)
        assert.equal(broadcasts[0].sourceSocketId, 'sock-1')

        // 重复提交相同内容应去重，不递增 revision 也不重复广播
        const revBeforeDup = res1.revision
        const dupRes = await manager.setDraft(
            {
                roomId: -12345678,
                text: '@张三 晚上一起吃饭',
                replyTo: {
                    messageId: 'msg-1',
                    content: '今晚有空吗',
                    senderId: 10001,
                    username: '张三',
                },
                atMentions: [{ text: '@张三', userId: 10001, isAll: false }],
                force: true,
            },
            'sock-1',
        )
        assert.equal(dupRes.applied, false)
        assert.equal(dupRes.revision, revBeforeDup)
        assert.equal(broadcasts.length, 1)

        // 私聊草稿（正数 roomId）仅包含回复引用（空文本）
        const res2 = await manager.setDraft(
            {
                roomId: 888888,
                text: '',
                replyTo: {
                    messageId: 'dm-msg-9',
                    content: '文件发你了',
                    senderId: 888888,
                    username: '李四',
                },
                force: true,
            },
            'sock-2',
        )
        assert.equal(res2.applied, true)
        assert.equal(res2.record.deleted, false)
        assert.equal(res2.record.text, '')
        assert.equal(res2.record.replyTo.messageId, 'dm-msg-9')

        // 重新实例化后应从磁盘正确恢复全部草稿与 revision
        const reloaded = new DraftSyncManager(filePath)
        const snapshot = await reloaded.getAll()
        assert.equal(snapshot.revision, res2.revision)
        assert.equal(snapshot.drafts.length, 2)
        const groupDraft = snapshot.drafts.find((d) => d.roomId === -12345678)
        const dmDraft = snapshot.drafts.find((d) => d.roomId === 888888)
        assert.equal(groupDraft.text, '@张三 晚上一起吃饭')
        assert.equal(dmDraft.replyTo.messageId, 'dm-msg-9')
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
})

test('DraftSyncManager 处理墓碑删除、离线冲突 LWW、时钟偏移强制覆盖与清空全部', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'draft_sync_lww_'))
    const filePath = path.join(tmpRoot, 'drafts.json')
    try {
        const manager = new DraftSyncManager(filePath)
        const broadcasts = []
        manager.setBroadcastHandler((event, sourceSocketId) => {
            broadcasts.push({ event, sourceSocketId })
        })

        // 1. 写入草稿
        const first = await manager.setDraft(
            {
                roomId: 10001,
                text: '第一版',
                force: true,
            },
            'sock-a',
        )
        assert.equal(first.applied, true)

        // 2. 非 force 的过期离线更新不得覆盖更新的服务端草稿
        const stale = await manager.setDraft(
            {
                roomId: 10001,
                text: '过期离线版',
                updatedAt: first.record.updatedAt - 5000,
                force: false,
            },
            'sock-b',
        )
        assert.equal(stale.applied, false)
        assert.equal(stale.record.text, '第一版')

        // 3. 实时编辑（force: true）即使客户端时钟落后，也会分配严格单调递增时间戳并覆盖
        const liveOverride = await manager.setDraft(
            {
                roomId: 10001,
                text: '实时修改版',
                updatedAt: first.record.updatedAt - 60_000,
                force: true,
            },
            'sock-b',
        )
        assert.equal(liveOverride.applied, true)
        assert.equal(liveOverride.record.text, '实时修改版')
        assert.ok(liveOverride.record.updatedAt > first.record.updatedAt)

        // 4. 清空文本且无回复引用 -> 记录墓碑（deleted: true）并广播给其他设备
        const cleared = await manager.setDraft(
            {
                roomId: 10001,
                text: '',
                replyTo: null,
                force: true,
            },
            'sock-a',
        )
        assert.equal(cleared.applied, true)
        assert.equal(cleared.record.deleted, true)
        assert.equal(cleared.record.text, '')
        assert.equal(cleared.record.replyTo, null)
        assert.ok(cleared.record.updatedAt > liveOverride.record.updatedAt)

        // 5. 再写入两个草稿，然后 clearAll 全部转为墓碑
        await manager.setDraft({ roomId: 20002, text: '草稿 A', force: true }, 'sock-a')
        await manager.setDraft({ roomId: -30003, text: '草稿 B', force: true }, 'sock-b')
        const clearAllRes = await manager.clearAll('sock-a')
        assert.equal(clearAllRes.clearedCount, 2)
        const snap = await manager.getAll()
        assert.ok(snap.drafts.every((d) => d.deleted === true))
        const lastBroadcast = broadcasts[broadcasts.length - 1]
        assert.equal(lastBroadcast.event.clearedAll, true)
        assert.equal(lastBroadcast.sourceSocketId, 'sock-a')

        // 6. 非法 roomId 应抛出异常
        await assert.rejects(() => manager.setDraft({ roomId: 0, text: 'x' }), /会话 ID 无效/)
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
})
