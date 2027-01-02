import express, { Express } from 'express'
import sendImgTokenManager from '../utils/sendImgTokenManager'
import { getStickerSyncManager } from '../utils/stickerSyncManager'
import { getScheduledMessageManager } from '../utils/scheduledMessageManager'
import { getAiWorkspaceManager } from '../utils/aiWorkspaceManager'
import { config } from './configManager'
import { getCurrentUpdateInfo, getProcessUptimeMs } from '../services/serverUpdate/buildInfo'
import type oicqAdapter from '../adapters/oicqAdapter'
import type { SendMessageAck } from '@icalingua/types/SendMessageParams'
import { json } from 'body-parser'
import fs from 'fs'
import path from 'path'

export interface ExpressAppOptions {
    staticDir?: string
    recordsDir?: string
    isDatabaseUpgradeActive?: () => boolean
}

const resolveDefaultStaticDir = (): string => {
    const baseDir = typeof __dirname === 'string' ? __dirname : process.cwd()
    const runtimeRoots = [path.resolve(baseDir, '..'), path.resolve(baseDir), require.main?.path, process.cwd()].filter(
        Boolean,
    ) as string[]
    const runtimeRoot =
        runtimeRoots.find((root) => fs.existsSync(path.join(root, 'static', 'file-manager'))) ||
        runtimeRoots[0] ||
        process.cwd()
    return path.join(runtimeRoot, 'static', 'file-manager')
}

const resolveDefaultRecordsDir = (): string =>
    path.join(require.main ? require.main.path : process.cwd(), 'data', 'records')

const parser = json({
    limit: '100mb',
})
const stickerRawParser = express.raw({
    type: '*/*',
    limit: '16mb',
})
const aiWorkspaceRawParser = express.raw({
    type: '*/*',
    limit: '26mb',
})

const requireSendToken = (req, res, next) => {
    if (!sendImgTokenManager.verify(req.params.token)) {
        return res.sendStatus(403)
    }
    next()
}

const requireStickerSyncToken = (req, res, next) => {
    const token = req.get('X-Sticker-Token')
    const session = getStickerSyncManager(config.stickerSyncDir).verifyToken(token)
    if (!session) {
        return res.status(403).json({ ok: false, error: '表情同步凭证无效或已失效' })
    }
    req.stickerSocketId = session.socketId
    next()
}

const mountBaseRoutes = (targetApp: Express, options?: ExpressAppOptions) => {
    const staticDir = options?.staticDir || resolveDefaultStaticDir()
    const recordsDir = options?.recordsDir || resolveDefaultRecordsDir()
    targetApp.use('/file-manager', express.static(staticDir))
    targetApp.use('/records', express.static(recordsDir))
    targetApp.get('/ping', (_req, res) => {
        const current = getCurrentUpdateInfo()
        res.json({
            code: '200',
            status: 'success',
            data: 'pong',
            bootId: current.bootId,
            pid: process.pid,
            version: current.version,
            protocolVersion: current.protocolVersion,
            commitSha: current.commitSha,
            shortSha: current.shortSha,
            branch: current.branch,
            uptimeMs: getProcessUptimeMs(),
            dbUpgradeActive: options?.isDatabaseUpgradeActive?.() === true,
        })
    })
}

const mountAdapterRoutes = (targetApp: Express, adapter: typeof oicqAdapter) => {
    const stickerSync = getStickerSyncManager(config.stickerSyncDir)
    const scheduledMessages = getScheduledMessageManager(config.scheduledMessagesFile, config.scheduledMediaDir)
    const aiWorkspace = getAiWorkspaceManager(config.aiWorkspaceDir)

    targetApp.post('/api/:token/sendMessage', requireSendToken, parser, (req, res) => {
        let responded = false
        const replyAck = (ack: SendMessageAck) => {
            if (responded || res.headersSent) return
            responded = true
            res.status(202).json(ack)
        }
        void Promise.resolve(adapter.sendMessage(req.body, replyAck)).catch((err) => {
            console.error('HTTP sendMessage unhandled error:', err)
            if (!responded && !res.headersSent) {
                responded = true
                res.status(500).json({
                    ok: false,
                    status: 'failed',
                    ...(req.body?.clientMsgId ? { clientMsgId: req.body.clientMsgId } : {}),
                    error: err instanceof Error ? err.message : String(err),
                })
            }
        })
        if (!responded && !res.headersSent) {
            responded = true
            res.status(202).json({ ok: true, status: 'accepted' })
        }
    })

    targetApp.post('/api/:token/scheduledMessages', requireSendToken, parser, async (req, res) => {
        try {
            if (!req.body || typeof req.body !== 'object') {
                return res.status(400).json({ ok: false, error: '定时消息参数无效' })
            }
            const result = await scheduledMessages.create(req.body)
            res.status(200).json({ ok: true, ...result })
        } catch (error) {
            res.status(400).json({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    })

    targetApp.get('/api/sticker-sync/file', requireStickerSyncToken, async (req, res) => {
        const relPath = typeof req.query.path === 'string' ? req.query.path : ''
        try {
            const { bytes, meta } = await stickerSync.readFile(relPath)
            res.setHeader('Content-Type', 'application/octet-stream')
            res.setHeader('Cache-Control', 'no-store')
            res.setHeader('X-Sticker-Sha256', meta.sha256)
            res.setHeader('X-Sticker-Mtime', String(meta.mtime))
            res.status(200).send(bytes)
        } catch (error: any) {
            const status = error?.code === 'ENOENT' ? 404 : 400
            res.status(status).json({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })

    targetApp.put('/api/sticker-sync/file', requireStickerSyncToken, stickerRawParser, async (req: any, res) => {
        const relPath = typeof req.query.path === 'string' ? req.query.path : ''
        const rawMtime = typeof req.query.mtime === 'string' ? Number(req.query.mtime) : undefined
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        try {
            const meta = await stickerSync.writeFile(relPath, body, rawMtime, req.stickerSocketId)
            res.status(200).json({ ok: true, file: meta })
        } catch (error) {
            res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })

    targetApp.post('/api/:token/aiWorkspace/upload', requireSendToken, aiWorkspaceRawParser, (req, res) => {
        const assistantId = typeof req.query.assistantId === 'string' ? req.query.assistantId : undefined
        const fileName = typeof req.query.fileName === 'string' ? req.query.fileName : 'upload.bin'
        const targetDir = typeof req.query.dir === 'string' ? req.query.dir : 'inbox'
        const mimeType =
            typeof req.query.mimeType === 'string'
                ? req.query.mimeType
                : typeof req.headers['content-type'] === 'string'
                  ? req.headers['content-type']
                  : undefined
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        try {
            const file = aiWorkspace.saveUploadedFile(assistantId, fileName, body, { targetDir, mimeType })
            res.status(200).json({ ok: true, file })
        } catch (error) {
            res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })

    targetApp.get('/api/ai-workspace/download/:token/:fileName', (req, res) => {
        try {
            const resolved = aiWorkspace.resolveDownloadToken(req.params.token)
            if (!resolved) {
                return res.status(404).json({ ok: false, error: '下载链接无效或已过期' })
            }
            const asciiFallback = resolved.meta.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file'
            const encodedUtf8 = encodeURIComponent(resolved.meta.name)
            res.setHeader('Content-Type', resolved.meta.mimeType || 'application/octet-stream')
            res.setHeader('Content-Length', String(resolved.bytes.length))
            res.setHeader('Content-Disposition', `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`)
            res.setHeader('Cache-Control', 'private, max-age=300')
            res.status(200).send(resolved.bytes)
        } catch (error: any) {
            const status = error?.code === 'ENOENT' ? 404 : 400
            res.status(status).json({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
    })
}

/**
 * 为单次 Bridge 运行实例创建独立的 Express 应用，避免热重载时重复注册路由
 */
export const createExpressApp = (adapter: typeof oicqAdapter, options?: ExpressAppOptions): Express => {
    const targetApp = express()
    mountAdapterRoutes(targetApp, adapter)
    mountBaseRoutes(targetApp, options)
    return targetApp
}

// 保留独立模式的默认导出兼容
export const app = express()
mountBaseRoutes(app)

export const initExpress = (adapter: typeof oicqAdapter, options?: ExpressAppOptions) => {
    mountAdapterRoutes(app, adapter)
    if (options) {
        mountBaseRoutes(app, options)
    }
}
