import './utils/oicqProtocolPatches'
import { getPreferredSQLiteDriverName } from '@icalingua/storage-providers/SQLiteCompat'
import oicqAdapter from './adapters/oicqAdapter'
import argv from './providers/argv'
import { config, loadStandaloneConfig, userConfig } from './providers/configManager'
import { init as initSocketIo, stopBridgeServer } from './providers/socketIoProvider'
import onebotAdapter from './adapters/onebotAdapter'
import milkyAdapter from './adapters/milkyAdapter'
import { registerServerUpdateShutdownHandler } from './services/serverUpdate'
import { cleanupOnStartup, configureUploadCache, setTempDir } from './utils/uploadFileManager'
import { getScheduledMessageManager } from './utils/scheduledMessageManager'

loadStandaloneConfig()

if (argv['verify-only']) {
    try {
        if (typeof config.port !== 'number' || !Number.isFinite(config.port)) {
            throw new Error(`Invalid port in config: ${String(config.port)}`)
        }
        if (!userConfig.account.storageType || userConfig.account.storageType === 'sqlite') {
            getPreferredSQLiteDriverName()
        }
        console.log('[verify-only] OK')
        process.exit(0)
    } catch (error) {
        console.error('[verify-only] FAILED:', error instanceof Error ? error.message : String(error))
        process.exit(1)
    }
}

process.on('unhandledRejection', (error) => {
    console.error('UnhandledException: ', error)
})

// 配置临时文件目录与上传缓存策略
if (config.tempDir) {
    setTempDir(config.tempDir)
}
configureUploadCache({
    maxBytes: config.uploadCacheMaxBytes,
    ttlMs: config.uploadCacheTtlMs,
})

// 清理残留的临时上传文件
cleanupOnStartup()

let adapter: typeof oicqAdapter

if (config.milky) {
    adapter = milkyAdapter
} else if (config.onebot) {
    adapter = onebotAdapter
} else {
    adapter = oicqAdapter
}

// 优雅退出：关闭 HTTP/Socket.IO 监听（不发送 io server disconnect 以保留客户端自动重连）并刷新关闭数据库连接
let shuttingDown = false
const gracefulShutdown = async (exitCode = 0) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log('Shutting down bridge server and closing database connection...')
    const forceExitTimer = setTimeout(() => {
        console.error('Graceful shutdown timed out after 10s, forcing process exit')
        process.exit(exitCode)
    }, 10_000)
    forceExitTimer.unref?.()
    getScheduledMessageManager().stop()
    try {
        await stopBridgeServer()
    } catch (e) {
        console.error('Error stopping bridge server during shutdown:', e)
    }
    try {
        await adapter.logOut()
    } catch (e) {
        console.error('Error during shutdown:', e)
    }
    clearTimeout(forceExitTimer)
    process.exit(exitCode)
}

registerServerUpdateShutdownHandler(gracefulShutdown)

initSocketIo(adapter)

if (userConfig.account.autologin) adapter.createBot(userConfig.account)

process.on('SIGINT', () => void gracefulShutdown(0))
process.on('SIGTERM', () => void gracefulShutdown(0))
