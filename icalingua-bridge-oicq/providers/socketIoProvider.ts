import { createServer, Server as HttpServer } from 'http'
import { Server } from 'socket.io'
import { verify } from '@noble/ed25519'
import { randomBytes } from 'crypto'
import { config, userConfig } from './configManager'
import registerSocketHandlers from '../handlers/registerSocketHandlers'
import md5 from 'md5'
import { createExpressApp, ExpressAppOptions } from './expressProvider'
import { protocolVersion } from '../package.json'
import { getBridgeName, getBridgeVersion } from '../utils/getSysInfo'
import { sendMessageDedup } from '../utils/sendMessageDedup'
import registerFileMgrHandler from '../handlers/registerFileMgrHandler'
import gfsTokenManager from '../utils/gfsTokenManager'
import { getStickerSyncManager, resetStickerSyncManager } from '../utils/stickerSyncManager'
import { getDraftSyncManager, resetDraftSyncManager } from '../utils/draftSyncManager'
import { getScheduledMessageManager, resetScheduledMessageManager } from '../utils/scheduledMessageManager'
import { getAiAssistantSyncManager, resetAiAssistantSyncManager } from '../utils/aiAssistantSyncManager'
import { getAiConfigManager, resetAiConfigManager } from '../utils/aiConfigManager'
import { getAiAssistantRuntime, resetAiAssistantRuntime } from '../utils/aiAssistantRuntime'
import { getAiWorkspaceManager, resetAiWorkspaceManager } from '../utils/aiWorkspaceManager'
import { getAiWorkspaceTerminal } from '../utils/aiWorkspaceTerminal'
import { stopCleanupTimer } from '../utils/uploadFileManager'
import { initVoiceSidecarClient, stopVoiceSidecarClient } from '../clients/VoiceSidecarClient'
import { getCurrentUpdateInfo } from '../services/serverUpdate/buildInfo'
import { initServerUpdateManager, resetServerUpdateManager } from '../services/serverUpdate'
import fs from 'fs'
import type oicqAdapter from '../adapters/oicqAdapter'
import DatabaseUpgradeProgress from '@icalingua/types/DatabaseUpgradeProgress'
import Room from '@icalingua/types/Room'
import type { ServerUpdateDeploymentMode } from '@icalingua/types/ServerUpdate'

type ClientRoles = 'main' | 'fileMgr'

export interface BridgeServerOptions extends ExpressAppOptions {
    /** 托管登录模式（如 LLBot 插件）：不向客户端下发 requestSetup 登录/数据库配置弹窗 */
    managedLogin?: boolean
    /** 显式指定服务端部署模式（如 llbot_plugin） */
    deploymentMode?: ServerUpdateDeploymentMode
    /** 显式指定 build-info.json 所在目录 */
    buildInfoDir?: string
    /** 显式指定数据目录（供更新配置与状态存放） */
    dataDir?: string
}

export interface BridgeServerHandle {
    io: Server
    httpServer: HttpServer
    close: () => Promise<void>
}

const roomSettingsClients = 'room-settings'

let currentIo: Server | null = null
let currentHttpServer: HttpServer | null = null
let latestDatabaseUpgradeProgress: DatabaseUpgradeProgress = {
    active: false,
    step: 0,
    total: 0,
    message: '',
}

const listenServer = (httpServer: HttpServer, listenHost: string, listenPort: number, unix?: string): Promise<void> =>
    new Promise((resolve, reject) => {
        const onError = (err: Error) => {
            httpServer.off('listening', onListening)
            reject(err)
        }
        const onListening = () => {
            httpServer.off('error', onError)
            resolve()
        }
        httpServer.once('error', onError)
        httpServer.once('listening', onListening)
        if (unix) {
            if (fs.existsSync(unix)) fs.unlinkSync(unix)
            httpServer.listen(unix, () => console.log(`listening on Unix socket: ${unix}`))
        } else {
            httpServer.listen(listenPort, listenHost, () =>
                console.log(`listening on http://${listenHost}:${listenPort}`),
            )
        }
    })

export const startBridgeServer = async (
    adapter: typeof oicqAdapter,
    options?: BridgeServerOptions,
): Promise<BridgeServerHandle> => {
    if (currentIo || currentHttpServer) {
        await stopBridgeServer()
    }

    const managedLogin = options?.managedLogin === true
    const port = config.port || 6789
    const host = config.host || '0.0.0.0'
    const unix = config.unix

    console.log('initExpress')
    const isDatabaseUpgradeActive = () => latestDatabaseUpgradeProgress.active === true
    const expressApp = createExpressApp(adapter, {
        staticDir: options?.staticDir,
        recordsDir: options?.recordsDir,
        isDatabaseUpgradeActive,
    })
    const httpServer = createServer(expressApp)
    // Node.js 默认 keepAliveTimeout 为 5s，短于 OkHttp 4.x 对空闲 <10s 复用连接的免检窗口，
    // 在 5~10s 窗口内复用连接会触发 "unexpected end of stream"；调高至 65s 并保证 headersTimeout 更大。
    httpServer.keepAliveTimeout = 65_000
    httpServer.headersTimeout = 66_000
    const io = new Server(httpServer, {
        // 512 KiB 的上传分片以 JSON 字节数组发送时最多约 2 MiB，预留参数及封包余量。
        maxHttpBufferSize: 4 * 1024 * 1024,
        cors: {
            allowedHeaders: ['GET', 'POST'],
            origin: '*',
        },
    })
    currentHttpServer = httpServer
    currentIo = io

    getStickerSyncManager(config.stickerSyncDir).setBroadcastHandler((revision, sourceSocketId) => {
        const target = sourceSocketId ? io.to('authed').except(sourceSocketId) : io.to('authed')
        target.emit('stickerSyncUpdated', { revision })
    })
    getDraftSyncManager(config.draftSyncFile).setBroadcastHandler((event, sourceSocketId) => {
        const target = sourceSocketId ? io.to('authed').except(sourceSocketId) : io.to('authed')
        target.emit('draftSyncUpdated', event)
    })
    const aiSyncManager = getAiAssistantSyncManager(config.aiAssistantSyncFile)
    aiSyncManager.setBroadcastHandler((event, sourceSocketId) => {
        const target = sourceSocketId ? io.to('authed').except(sourceSocketId) : io.to('authed')
        target.emit('aiAssistantUpdated', event)
    })
    const aiConfigManager = getAiConfigManager(config.aiConfigFile)
    aiConfigManager.setBroadcastHandler((nextConfig, sourceSocketId) => {
        const target = sourceSocketId ? io.to('authed').except(sourceSocketId) : io.to('authed')
        target.emit('aiConfigUpdated', nextConfig)
    })
    const aiWorkspace = getAiWorkspaceManager(config.aiWorkspaceDir)
    aiWorkspace.setBroadcastHandler((event) => {
        io.to('authed').emit('aiWorkspaceUpdated', event)
    })
    const aiWorkspaceTerminal = getAiWorkspaceTerminal(aiWorkspace)
    aiWorkspaceTerminal.setBroadcastHandler((event) => {
        io.to('authed').emit('aiWorkspaceTerminalUpdated', event)
    })
    const aiRuntime = getAiAssistantRuntime(aiSyncManager, aiConfigManager, aiWorkspace)
    aiRuntime.setHandlers({
        getStorage: () => {
            const maybe = adapter as unknown as {
                getStorage?: () => import('@icalingua/types/StorageProvider').default | null
            }
            return maybe.getStorage?.() || null
        },
        getForwardMsg: (resId: string, fileName?: string) =>
            new Promise((resolve) => {
                if (typeof adapter.getForwardMsg !== 'function') {
                    resolve([])
                    return
                }
                let settled = false
                const finish = (msgs: unknown) => {
                    if (settled) return
                    settled = true
                    clearTimeout(timer)
                    resolve(Array.isArray(msgs) ? (msgs as import('@icalingua/types/Message').default[]) : [])
                }
                const timer = setTimeout(() => finish([]), 20_000)
                try {
                    const maybePromise = (
                        adapter.getForwardMsg as (
                            resId: string,
                            fileName: string,
                            cb: (msgs: unknown[]) => void,
                        ) => unknown
                    )(resId, fileName || 'MultiMsg', finish)
                    if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === 'function') {
                        ;(maybePromise as Promise<unknown>).catch(() => finish([]))
                    }
                } catch {
                    finish([])
                }
            }),
        emitToAll: (event, payload) => {
            io.to('authed').emit(event, payload)
        },
        emitToSocket: (socketId, event, payload) => {
            io.to(socketId).emit(event, payload)
        },
    })
    aiRuntime.start()
    const scheduledMessages = getScheduledMessageManager(config.scheduledMessagesFile, config.scheduledMediaDir)
    scheduledMessages.setHandlers({
        dispatch: async (params) => {
            await adapter.sendMessage(params)
        },
        isReady: () => adapter.loggedIn === true,
        broadcast: (event) => {
            io.to('authed').emit('scheduledMessagesUpdated', event)
        },
    })
    void scheduledMessages.start().catch((err) => {
        console.error('ScheduledMessageManager start failed:', err)
    })
    const serverUpdateManager = initServerUpdateManager({
        explicitMode: options?.deploymentMode,
        managedLogin,
        buildInfoDir: options?.buildInfoDir,
        dataDir: options?.dataDir,
        isDatabaseUpgradeActive,
        onBroadcastStatus: (info) => {
            io.to('authed').emit('serverUpdate:status', info)
        },
    })
    serverUpdateManager.start()

    initVoiceSidecarClient(config.voiceSidecar, {
        emitToAll: (event, payload) => {
            io.to('authed').emit(event, payload)
        },
        emitToSocket: (socketId, event, payload) => {
            io.to(socketId).emit(event, payload)
        },
        onSystemMessage: (roomId, message) => {
            const maybeAdapter = adapter as unknown as {
                appendSystemMessage?: (roomId: number, msg: unknown) => Promise<void> | void
            }
            void Promise.resolve(maybeAdapter.appendSystemMessage?.(roomId, message)).catch((err) => {
                console.warn(
                    '[voice] failed to persist system message:',
                    err instanceof Error ? err.message : String(err),
                )
            })
        },
    })

    const emitNotLoggedInState = (socket: any) => {
        if (managedLogin) {
            socket.emit('notify', {
                title: getBridgeName(),
                message: '等待宿主账号登录完成后自动上线',
                type: 'info',
            })
            return
        }
        socket.emit('requestSetup', userConfig.account)
        adapter.replayPendingLoginState?.(socket)
    }

    io.on('connection', (socket) => {
        console.log('new client connected')
        // 客户端对每个连接的随机 challenge 用私钥签名
        const salt = md5(new Date().getTime().toString() + randomBytes(16).toString('hex'))
        const currentUpdate = getCurrentUpdateInfo()
        socket.emit('requireAuth', salt, {
            name: getBridgeName(),
            version: getBridgeVersion(),
            protocolVersion,
            commitSha: currentUpdate.commitSha,
            shortSha: currentUpdate.shortSha,
            branch: currentUpdate.branch,
            deploymentMode: serverUpdateManager.getDeploymentMode(),
        })
        const authTimeout = setTimeout(() => {
            console.log('客户端验证超时')
            socket.emit('authFailed')
            socket.disconnect()
        }, 30 * 1000)
        socket.once('disconnect', () => clearTimeout(authTimeout))
        socket.once('auth', async (sign: string, role: ClientRoles = 'main', supportsRoomSettings = false) => {
            try {
                clearTimeout(authTimeout)
                switch (role) {
                    case 'main': {
                        const pubKey = typeof config.pubKey === 'string' ? config.pubKey.trim() : ''
                        if (!pubKey) {
                            console.warn('config.yaml 中的 pubKey 为空或无效，已拒绝客户端鉴权')
                            socket.emit('authFailed')
                            socket.disconnect()
                            break
                        }
                        if (await verify(sign, salt, pubKey)) {
                            console.log('客户端验证成功')
                            socket.join(supportsRoomSettings === true ? ['authed', roomSettingsClients] : 'authed')
                            registerSocketHandlers(io, socket, adapter)
                            socket.emit('authSucceed', {
                                searchCursor: true,
                                multiKeywordSearch: true,
                                historyCursor: true,
                                stickerSync: true,
                                draftSync: true,
                                scheduledMessages: true,
                                aiAssistantSync: true,
                                aiRuntime: true,
                                aiWorkspace: true,
                                aiWorkspaceTerminal: true,
                                notifyMode: true,
                                historySyncProgress: true,
                                syncNotificationSettings: adapter.supportsNotificationSync === true,
                                nativeVideoSend: true,
                                uploadCache: true,
                                accountConfig: true,
                                messageCalendar: true,
                                messageReactionUsers: typeof adapter.getMessageReactionUsers === 'function',
                                sendMessageDedup: true,
                                hikariaPrivateProtocol: adapter.supportsMiraiPrivateProtocol === true,
                                qrRefresh: !managedLogin,
                                voiceCall: config.voiceSidecar?.enabled === true,
                                serverUpdate: true,
                                disabledFeatures: Array.isArray(adapter.disabledFeatures)
                                    ? adapter.disabledFeatures
                                    : [],
                            })
                            socket.emit('dbUpgradeProgress', latestDatabaseUpgradeProgress)
                            if (adapter.loggedIn) {
                                void adapter.sendOnlineData(socket).catch((error) => {
                                    console.error('sendOnlineData:', error)
                                    if (!adapter.loggedIn && socket.connected) {
                                        emitNotLoggedInState(socket)
                                    }
                                })
                            } else {
                                emitNotLoggedInState(socket)
                            }
                        } else {
                            console.log('客户端验证失败')
                            socket.emit('authFailed')
                            socket.disconnect()
                        }
                        break
                    }
                    case 'fileMgr': {
                        const gin = gfsTokenManager.verify(sign)
                        if (gin) {
                            registerFileMgrHandler(io, socket, gin, adapter)
                            console.log('客户端验证成功')
                            adapter.getGroup(gin, (group) => socket.emit('authSucceed', gin, group))
                        } else {
                            console.log('客户端验证失败')
                            socket.emit('authFailed')
                            socket.disconnect()
                        }
                        break
                    }
                    default:
                        console.log('客户端验证失败')
                        socket.emit('authFailed')
                        socket.disconnect()
                        break
                }
            } catch (e) {
                console.log(e)
                socket.emit('authFailed')
                socket.disconnect()
            }
        })
    })

    await listenServer(httpServer, host, port, unix)

    const close = async () => {
        if (currentIo !== io && currentHttpServer !== httpServer) return
        currentIo = null
        currentHttpServer = null

        stopVoiceSidecarClient()
        resetServerUpdateManager()
        stopCleanupTimer()
        sendMessageDedup.clear()
        resetScheduledMessageManager()
        resetDraftSyncManager()
        resetStickerSyncManager()
        resetAiAssistantRuntime()
        resetAiWorkspaceManager()
        resetAiConfigManager()
        resetAiAssistantSyncManager()

        await closeServerGracefully(io, httpServer)
        if (unix && fs.existsSync(unix)) {
            try {
                fs.unlinkSync(unix)
            } catch {
                // 忽略已删除的 socket 文件
            }
        }
        latestDatabaseUpgradeProgress = {
            active: false,
            step: 0,
            total: 0,
            message: '',
        }
    }

    return { io, httpServer, close }
}

const closeServerGracefully = async (io: Server | null, httpServer: HttpServer | null): Promise<void> => {
    // 不调用 io.disconnectSockets(true)，避免向客户端发送 "41" (io server disconnect) 导致 socket.io-client 永久关闭自动重连
    httpServer?.closeIdleConnections?.()
    const forceCloseTimer = httpServer?.closeAllConnections
        ? setTimeout(() => {
              try {
                  httpServer.closeAllConnections()
              } catch {
                  // 忽略已关闭的服务连接
              }
          }, 100)
        : null
    forceCloseTimer?.unref?.()

    try {
        if (io) {
            await new Promise<void>((resolve) => {
                io.close(() => resolve())
            })
        } else if (httpServer?.listening) {
            await new Promise<void>((resolve) => {
                httpServer.close(() => resolve())
            })
        }
    } finally {
        if (forceCloseTimer) clearTimeout(forceCloseTimer)
    }
}

export const stopBridgeServer = async () => {
    const io = currentIo
    const httpServer = currentHttpServer
    currentIo = null
    currentHttpServer = null

    stopVoiceSidecarClient()
    resetServerUpdateManager()
    stopCleanupTimer()
    sendMessageDedup.clear()
    resetScheduledMessageManager()
    resetDraftSyncManager()
    resetStickerSyncManager()
    resetAiAssistantRuntime()
    resetAiWorkspaceManager()
    resetAiConfigManager()
    resetAiAssistantSyncManager()

    await closeServerGracefully(io, httpServer)
}

export const init = (adapter: typeof oicqAdapter) => {
    void startBridgeServer(adapter).catch((error) => {
        console.error('Failed to start bridge server:', error)
        process.exit(1)
    })
}

export const broadcast = (channel: string, ...args: unknown[]) => {
    if (!currentIo) return
    currentIo.to('authed').emit(channel, ...args)
    if (channel === 'setOnline') {
        getScheduledMessageManager().triggerCheck()
    }
}
export const sendMessageConfirmed = (clientMsgId: string, roomId: number, messageId: string) => {
    if (!clientMsgId || !Number.isFinite(roomId) || roomId === 0 || !messageId) return
    currentIo?.to('authed').emit('sendMessageConfirmed', { clientMsgId, roomId, messageId })
}
export const broadcastRoomSettings = (room: Room) => currentIo?.to(roomSettingsClients).emit('updateRoom', room, false)
export const getLegacyRoomSettingsTarget = () => {
    if (!currentIo) return undefined
    const rooms = currentIo.sockets.adapter.rooms
    if ((rooms.get('authed')?.size || 0) > (rooms.get(roomSettingsClients)?.size || 0)) {
        return currentIo.to('authed').except(roomSettingsClients)
    }
}
export const broadcastDatabaseUpgradeProgress = (progress: DatabaseUpgradeProgress) => {
    latestDatabaseUpgradeProgress = { ...progress }
    currentIo?.to('authed').emit('dbUpgradeProgress', latestDatabaseUpgradeProgress)
}
export const getClientsCount = () => currentIo?.sockets.sockets.size || 0
