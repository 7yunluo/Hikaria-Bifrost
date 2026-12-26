import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type SendMessageParams from '@icalingua/types/SendMessageParams'
import {
    ScheduledMessageManager,
    type ScheduledMessagesUpdateEvent,
} from './scheduledMessageManager'
import {
    acquireUploadedFile,
    releaseUploadedFile,
    requestUpload,
    resetUploadCacheForTest,
    setTempDir,
    uploadFile,
} from './uploadFileManager'

const sha256 = (buf: Buffer): string => crypto.createHash('sha256').update(buf).digest('hex')

const withTempEnv = async (
    fn: (env: { dir: string; storeFile: string; mediaDir: string; uploadDir: string }) => Promise<void>,
) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduled-msg-test-'))
    const storeFile = path.join(dir, 'scheduled_messages.json')
    const mediaDir = path.join(dir, 'scheduled_media')
    const uploadDir = path.join(dir, 'uploads')
    resetUploadCacheForTest()
    setTempDir(uploadDir)
    try {
        await fn({ dir, storeFile, mediaDir, uploadDir })
    } finally {
        resetUploadCacheForTest()
        fs.rmSync(dir, { recursive: true, force: true })
    }
}

test('create, persist across restart, and dispatch text + mention + reply when due', async () => {
    await withTempEnv(async ({ storeFile, mediaDir }) => {
        let now = 1_700_000_000_000
        const broadcasts: ScheduledMessagesUpdateEvent[] = []
        const mgr1 = new ScheduledMessageManager({
            filePath: storeFile,
            mediaDir,
            nowFn: () => now,
        })
        mgr1.setHandlers({
            broadcast: (e) => broadcasts.push(e),
        })

        const created = await mgr1.create({
            roomId: -123456,
            scheduledAt: now + 60_000,
            content: '晚上好 @小明 记得开会',
            at: [{ id: 10001, text: '@小明' }],
            replyMessage: { _id: 'msg-1', content: '几点开会？', senderId: 10001, username: '小明' },
        })
        assert.equal(created.item.roomId, -123456)
        assert.equal(created.item.status, 'pending')
        assert.equal(created.item.at.length, 1)
        assert.equal(created.item.replyMessage?._id, 'msg-1')
        assert.equal(broadcasts.length, 1)
        assert.equal(broadcasts[0].action, 'upsert')
        mgr1.stop()

        // Simulate Bridge restart: load from same disk file
        const dispatched: SendMessageParams[] = []
        const broadcasts2: ScheduledMessagesUpdateEvent[] = []
        const mgr2 = new ScheduledMessageManager({
            filePath: storeFile,
            mediaDir,
            nowFn: () => now,
        })
        mgr2.setHandlers({
            dispatch: async (params) => {
                dispatched.push(params)
            },
            isReady: () => true,
            broadcast: (e) => broadcasts2.push(e),
        })

        const snapshot = await mgr2.list(-123456)
        assert.equal(snapshot.items.length, 1)
        assert.equal(snapshot.items[0].id, created.item.id)

        // Not due yet
        assert.equal(await mgr2.processDueMessages(), 0)
        assert.equal(dispatched.length, 0)

        // Advance time to due
        now += 60_000
        assert.equal(await mgr2.processDueMessages(), 1)
        assert.equal(dispatched.length, 1)
        assert.equal(dispatched[0].roomId, -123456)
        assert.equal(dispatched[0].content, '晚上好 @小明 记得开会')
        assert.deepEqual(dispatched[0].at, [{ id: 10001, text: '@小明' }])
        assert.equal(dispatched[0].replyMessage?._id, 'msg-1')

        const after = await mgr2.list()
        assert.equal(after.items.length, 0)
        assert.equal(broadcasts2.at(-1)?.action, 'remove')
        if (broadcasts2.at(-1)?.action === 'remove') {
            assert.equal((broadcasts2.at(-1) as { reason: string }).reason, 'sent')
        }
        mgr2.stop()
    })
})

test('waits while QQ adapter is offline and sends automatically once online', async () => {
    await withTempEnv(async ({ storeFile, mediaDir }) => {
        let now = 1_700_000_000_000
        let ready = false
        const dispatched: SendMessageParams[] = []
        const mgr = new ScheduledMessageManager({
            filePath: storeFile,
            mediaDir,
            nowFn: () => now,
        })
        mgr.setHandlers({
            dispatch: async (p) => {
                dispatched.push(p)
            },
            isReady: () => ready,
        })

        await mgr.create({
            roomId: 88888,
            scheduledAt: now + 10_000,
            content: '定时问候',
        })

        now += 15_000
        assert.equal(await mgr.processDueMessages(), 0)
        assert.equal(dispatched.length, 0)
        assert.equal((await mgr.list(88888)).items.length, 1)

        ready = true
        assert.equal(await mgr.processDueMessages(), 1)
        assert.equal(dispatched.length, 1)
        assert.equal(dispatched[0].content, '定时问候')
        assert.equal((await mgr.list(88888)).items.length, 0)
        mgr.stop()
    })
})

test('persists base64 media separately on disk, restores on send, and cleans up files', async () => {
    await withTempEnv(async ({ storeFile, mediaDir }) => {
        let now = 1_700_000_000_000
        const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
        const dataUri = `data:image/png;base64,${fakePng.toString('base64')}`

        const dispatched: SendMessageParams[] = []
        const mgr = new ScheduledMessageManager({
            filePath: storeFile,
            mediaDir,
            nowFn: () => now,
        })
        mgr.setHandlers({
            dispatch: async (p) => {
                dispatched.push(p)
            },
            isReady: () => true,
        })

        const created = await mgr.create({
            roomId: 42,
            scheduledAt: now + 30_000,
            content: '配图文字',
            media: [{ b64: dataUri, type: 'image/png', original: true }],
        })
        assert.equal(created.item.mediaSummary?.kind, 'image')
        assert.equal(created.item.mediaSummary?.count, 1)
        assert.equal(created.item.mediaSummary?.original, true)

        // Ensure raw base64 is NOT bloated into scheduled_messages.json
        const jsonOnDisk = fs.readFileSync(storeFile, 'utf-8')
        assert.equal(jsonOnDisk.includes(fakePng.toString('base64')), false)
        assert.equal(fs.readdirSync(mediaDir).length, 1)

        now += 35_000
        assert.equal(await mgr.processDueMessages(), 1)
        assert.equal(dispatched.length, 1)
        assert.equal(dispatched[0].media?.[0]?.b64, dataUri)
        assert.equal(dispatched[0].media?.[0]?.original, true)
        assert.equal(fs.readdirSync(mediaDir).length, 0)
        mgr.stop()
    })
})

test('persists chunked uploaded file across upload cache reset and re-imports on dispatch', async () => {
    await withTempEnv(async ({ storeFile, mediaDir, uploadDir }) => {
        let now = 1_700_000_000_000
        const fileBytes = Buffer.alloc(1024, 0x42)
        const fileHash = sha256(fileBytes)

        await new Promise<void>((resolve) => {
            requestUpload('clip.mp4', fileHash, fileBytes.length, () => {
                uploadFile(fileHash, 0, fileBytes, fileHash, () => resolve())
            })
        })

        const mgr = new ScheduledMessageManager({
            filePath: storeFile,
            mediaDir,
            nowFn: () => now,
        })
        const created = await mgr.create({
            roomId: -999,
            scheduledAt: now + 120_000,
            content: '',
            file: {
                path: fileHash,
                type: 'video/mp4',
                size: fileBytes.length,
                name: 'clip.mp4',
                asVideo: true,
                width: 1280,
                height: 720,
                duration: 5,
            },
        })
        assert.equal(created.item.mediaSummary?.kind, 'video')
        assert.equal(created.item.mediaSummary?.fileName, 'clip.mp4')

        // Simulate Bridge restart wiping temp upload cache!
        resetUploadCacheForTest()
        setTempDir(uploadDir)
        assert.equal(acquireUploadedFile(fileHash), undefined)

        let acquiredDuringSend = false
        mgr.setHandlers({
            dispatch: async (params) => {
                const acq = acquireUploadedFile(params.file!.path)
                assert.ok(acq, 're-imported upload file must be acquirable by adapter')
                assert.deepEqual(fs.readFileSync(acq.filePath), fileBytes)
                acquiredDuringSend = true
                releaseUploadedFile(params.file!.path)
            },
            isReady: () => true,
        })

        now += 120_000
        assert.equal(await mgr.processDueMessages(), 1)
        assert.equal(acquiredDuringSend, true)
        assert.equal(fs.readdirSync(mediaDir).length, 0)
        mgr.stop()
    })
})

test('update, cancel, failure recovery, and sendNow work end-to-end', async () => {
    await withTempEnv(async ({ storeFile, mediaDir }) => {
        let now = 1_700_000_000_000
        let shouldFail = true
        const sentContents: string[] = []
        const mgr = new ScheduledMessageManager({
            filePath: storeFile,
            mediaDir,
            nowFn: () => now,
        })
        mgr.setHandlers({
            dispatch: async (p) => {
                if (shouldFail) throw new Error('模拟网络错误')
                sentContents.push(p.content)
            },
            isReady: () => true,
        })

        // Validation checks
        await assert.rejects(() =>
            mgr.create({ roomId: 1, scheduledAt: now - 5_000, content: '过去的时间' }),
        )
        await assert.rejects(() =>
            mgr.create({ roomId: 1, scheduledAt: now + 10_000, content: '   ' }),
        )

        const a = await mgr.create({ roomId: 1, scheduledAt: now + 60_000, content: '第一条' })
        const b = await mgr.create({ roomId: 1, scheduledAt: now + 30_000, content: '第二条' })

        // Sorted ascending by scheduledAt
        const listed = await mgr.list(1)
        assert.deepEqual(
            listed.items.map((x) => x.id),
            [b.item.id, a.item.id],
        )

        // Update b content and reschedule
        const updated = await mgr.update({
            id: b.item.id,
            content: '第二条（已改）',
            scheduledAt: now + 90_000,
        })
        assert.equal(updated.item.content, '第二条（已改）')
        assert.equal(updated.item.scheduledAt, now + 90_000)

        // Cancel a
        await mgr.cancel(a.item.id)
        assert.equal((await mgr.list(1)).items.length, 1)

        // Trigger b -> fails first
        now += 90_000
        await mgr.processDueMessages()
        const afterFail = await mgr.list(1)
        assert.equal(afterFail.items.length, 1)
        assert.equal(afterFail.items[0].status, 'failed')
        assert.equal(afterFail.items[0].lastError, '模拟网络错误')

        // Retry via sendNow once network recovers
        shouldFail = false
        await mgr.sendNow(b.item.id)
        assert.deepEqual(sentContents, ['第二条（已改）'])
        assert.equal((await mgr.list(1)).items.length, 0)
        mgr.stop()
    })
})
