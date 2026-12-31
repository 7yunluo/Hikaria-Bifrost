import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { configureBridge } from '../providers/configManager'
import { startBridgeServer } from '../providers/socketIoProvider'
import sendImgTokenManager from '../utils/sendImgTokenManager'

const allocateFreePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
        const probe = net.createServer()
        probe.once('error', reject)
        probe.listen(0, '127.0.0.1', () => {
            const addr = probe.address()
            const port = typeof addr === 'object' && addr ? addr.port : 0
            probe.close((err) => {
                if (err) reject(err)
                else resolve(port)
            })
        })
    })

test('startBridgeServer configures keepAliveTimeout above OkHttp 10s probe threshold and headersTimeout higher', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-bifrost-keepalive-'))
    const port = await allocateFreePort()
    configureBridge({
        host: '127.0.0.1',
        port,
        pubKey: '',
        stickerSyncDir: path.join(tmpDir, 'stickers'),
        draftSyncFile: path.join(tmpDir, 'drafts.json'),
        scheduledMessagesFile: path.join(tmpDir, 'scheduled.json'),
        scheduledMediaDir: path.join(tmpDir, 'scheduled_media'),
        aiAssistantSyncFile: path.join(tmpDir, 'ai_assistant.json'),
        aiConfigFile: path.join(tmpDir, 'ai_config.json'),
    })

    let receivedClientMsgId: string | undefined
    const fakeAdapter = {
        loggedIn: false,
        sendMessage: async (params: any, ack?: (res: any) => void) => {
            receivedClientMsgId = params?.clientMsgId
            ack?.({ ok: true, status: 'accepted', clientMsgId: params?.clientMsgId })
        },
    } as any

    const handle = await startBridgeServer(fakeAdapter, { managedLogin: true })
    try {
        assert.ok(
            handle.httpServer.keepAliveTimeout >= 65_000,
            `expected keepAliveTimeout >= 65000ms, got ${handle.httpServer.keepAliveTimeout}`,
        )
        assert.ok(
            handle.httpServer.headersTimeout > handle.httpServer.keepAliveTimeout,
            `expected headersTimeout (${handle.httpServer.headersTimeout}) > keepAliveTimeout (${handle.httpServer.keepAliveTimeout})`,
        )

        const token = sendImgTokenManager.create()
        const payload = JSON.stringify({ roomId: -100, clientMsgId: 'pending-keepalive-1' })
        const res = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
            const req = http.request(
                {
                    hostname: '127.0.0.1',
                    port,
                    path: `/api/${token}/sendMessage`,
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json; charset=utf-8',
                        'Content-Length': Buffer.byteLength(payload),
                        Connection: 'close',
                    },
                },
                (response) => {
                    let data = ''
                    response.setEncoding('utf8')
                    response.on('data', (chunk) => {
                        data += chunk
                    })
                    response.on('end', () => {
                        resolve({ statusCode: response.statusCode || 0, body: data })
                    })
                },
            )
            req.on('error', reject)
            req.end(payload)
        })

        assert.equal(res.statusCode, 202)
        assert.equal(receivedClientMsgId, 'pending-keepalive-1')
        assert.equal(JSON.parse(res.body).status, 'accepted')
    } finally {
        await handle.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})
