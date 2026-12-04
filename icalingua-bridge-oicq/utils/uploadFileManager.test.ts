import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
    acquireUploadedFile,
    cleanupStaleUploads,
    configureUploadCache,
    deleteUploadedFile,
    evictCompletedCacheIfNeeded,
    getUploadedFilePath,
    releaseUploadedFile,
    requestUpload,
    resetUploadCacheForTest,
    setTempDir,
    uploadFile,
    type RequestUploadResponse,
} from './uploadFileManager'

const sha256 = (buf: Buffer): string => crypto.createHash('sha256').update(buf).digest('hex')

const requestUploadAsync = (fileName: string, hash: string, fileSize: number): Promise<RequestUploadResponse> =>
    new Promise((resolve) => requestUpload(fileName, hash, fileSize, resolve))

const uploadChunkAsync = (fileHash: string, offset: number, chunk: Buffer, chunkHash: string): Promise<boolean> =>
    new Promise((resolve) => uploadFile(fileHash, offset, chunk, chunkHash, resolve))

const withTempCache = async (fn: (dir: string) => Promise<void>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-cache-test-'))
    resetUploadCacheForTest()
    setTempDir(dir)
    try {
        await fn(dir)
    } finally {
        resetUploadCacheForTest()
        fs.rmSync(dir, { recursive: true, force: true })
    }
}

test('completed upload stays cached after release and hits instant allSuccess on repeat requestUpload', async () => {
    await withTempCache(async () => {
        const data = Buffer.alloc(600 * 1024, 0x3a)
        const fileHash = sha256(data)

        const init1 = await requestUploadAsync('clip-room1.mp4', fileHash, data.length)
        assert.equal(init1.allSuccess, false)
        assert.deepEqual(init1.uploaded, [])

        const chunk0 = data.subarray(0, 512 * 1024)
        const chunk1 = data.subarray(512 * 1024)
        assert.equal(await uploadChunkAsync(fileHash, 0, chunk0, sha256(chunk0)), true)
        assert.equal(await uploadChunkAsync(fileHash, 512 * 1024, chunk1, sha256(chunk1)), true)

        const acq1 = acquireUploadedFile(fileHash)
        assert.ok(acq1)
        assert.equal(acq1.fileName, 'clip-room1.mp4')
        assert.equal(acq1.size, data.length)
        releaseUploadedFile(fileHash)

        // Ensure background verification settles and then subsequent requestUpload returns cached: true
        const init2 = await requestUploadAsync('clip-room2.mp4', fileHash, data.length)
        assert.equal(init2.allSuccess, true)
        assert.equal(init2.cached, true)

        const init3 = await requestUploadAsync('clip-room3.mp4', fileHash, data.length)
        assert.equal(init3.allSuccess, true)
        assert.equal(init3.cached, true)
    })
})

test('active ref-counts protect concurrent sends from deletion or eviction until released', async () => {
    await withTempCache(async () => {
        const bufA = Buffer.alloc(128, 0x11)
        const hashA = sha256(bufA)
        await requestUploadAsync('a.bin', hashA, bufA.length)
        assert.equal(await uploadChunkAsync(hashA, 0, bufA, hashA), true)

        const acq1 = acquireUploadedFile(hashA)
        const acq2 = acquireUploadedFile(hashA)
        assert.ok(acq1 && acq2)
        assert.equal(fs.existsSync(acq1.filePath), true)

        // Force tiny quota & explicit delete while both refs are active
        configureUploadCache({ maxBytes: 1, maxEntries: 0 })
        evictCompletedCacheIfNeeded()
        assert.equal(fs.existsSync(acq1.filePath), true)

        deleteUploadedFile(hashA)
        assert.equal(fs.existsSync(acq1.filePath), true)

        releaseUploadedFile(hashA)
        assert.equal(fs.existsSync(acq1.filePath), true)

        releaseUploadedFile(hashA)
        assert.equal(fs.existsSync(acq1.filePath), false)
        assert.equal(getUploadedFilePath(hashA), undefined)
    })
})

test('LRU eviction removes oldest idle completed entry when maxBytes or maxEntries exceeded', async () => {
    await withTempCache(async () => {
        configureUploadCache({ maxBytes: 250, maxEntries: 2 })

        const uploadSmall = async (byteVal: number, name: string) => {
            const buf = Buffer.alloc(100, byteVal)
            const h = sha256(buf)
            await requestUploadAsync(name, h, buf.length)
            await uploadChunkAsync(h, 0, buf, h)
            const acq = acquireUploadedFile(h)
            assert.ok(acq)
            releaseUploadedFile(h)
            return h
        }

        const h1 = await uploadSmall(1, '1.bin')
        const h2 = await uploadSmall(2, '2.bin')
        // Touch h1 via repeat requestUpload so h2 becomes LRU
        const repeat1 = await requestUploadAsync('1-again.bin', h1, 100)
        assert.equal(repeat1.allSuccess, true)

        const h3 = await uploadSmall(3, '3.bin')
        assert.ok(getUploadedFilePath(h1))
        assert.ok(getUploadedFilePath(h3))
        assert.equal(getUploadedFilePath(h2), undefined)
    })
})

test('TTL expiry removes stale completed entries and missing disk files recover cleanly', async () => {
    await withTempCache(async () => {
        configureUploadCache({ ttlMs: 1000 })
        const buf = Buffer.alloc(64, 0x55)
        const h = sha256(buf)
        await requestUploadAsync('ttl.bin', h, buf.length)
        await uploadChunkAsync(h, 0, buf, h)
        const acq = acquireUploadedFile(h)
        assert.ok(acq)
        releaseUploadedFile(h)

        cleanupStaleUploads(Date.now() + 5000)
        assert.equal(getUploadedFilePath(h), undefined)

        // Upload again and simulate external file unlink
        await requestUploadAsync('disk.bin', h, buf.length)
        await uploadChunkAsync(h, 0, buf, h)
        const diskPath = getUploadedFilePath(h)!
        fs.unlinkSync(diskPath)

        assert.equal(acquireUploadedFile(h), undefined)
        const reinit = await requestUploadAsync('disk.bin', h, buf.length)
        assert.equal(reinit.allSuccess, false)
        assert.deepEqual(reinit.uploaded, [])
    })
})

test('oversized upload or maxBytes=0 stays acquirable after final chunk and evicts on release', async () => {
    await withTempCache(async () => {
        configureUploadCache({ maxBytes: 0, maxEntries: 0 })
        const buf = Buffer.alloc(1024, 0x77)
        const h = sha256(buf)

        await requestUploadAsync('oversized.bin', h, buf.length)
        assert.equal(await uploadChunkAsync(h, 0, buf, h), true)

        const acq = acquireUploadedFile(h)
        assert.ok(acq, 'just-completed upload must not self-evict before send acquires it')
        assert.equal(fs.existsSync(acq.filePath), true)

        releaseUploadedFile(h)
        assert.equal(fs.existsSync(acq.filePath), false)
        assert.equal(getUploadedFilePath(h), undefined)
    })
})

test('acquireUploadedFile rejects incomplete multi-chunk uploads and invalid hashes', async () => {
    await withTempCache(async (dir) => {
        const buf = Buffer.alloc(600 * 1024, 0x22)
        const h = sha256(buf)
        await requestUploadAsync('partial.bin', h, buf.length)
        const chunk0 = buf.subarray(0, 512 * 1024)
        assert.equal(await uploadChunkAsync(h, 0, chunk0, sha256(chunk0)), true)

        assert.equal(acquireUploadedFile(h), undefined)

        const evilHash = '../escape-target'
        const evilInit = await requestUploadAsync('evil.bin', evilHash, 16)
        assert.equal(evilInit.allSuccess, false)
        assert.deepEqual(evilInit.uploaded, [])
        assert.equal(fs.existsSync(path.join(dir, '..', 'escape-target')), false)
        assert.equal(acquireUploadedFile(evilHash), undefined)
    })
})
