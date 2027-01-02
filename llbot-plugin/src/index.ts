import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Context, Service } from 'cordis'
import { Config, validateConfig } from './settings.js'
import { configureBridge, emptyLoginForm, resetBridgeConfig } from '../../icalingua-bridge-oicq/providers/configManager'
import { startBridgeServer, BridgeServerHandle } from '../../icalingua-bridge-oicq/providers/socketIoProvider'
import { setBridgeIdentity, resetBridgeIdentity } from '../../icalingua-bridge-oicq/utils/getSysInfo'
import { cleanupOnStartup, configureUploadCache, setTempDir } from '../../icalingua-bridge-oicq/utils/uploadFileManager'
import {
  createLlbotNtAdapter,
  LlbotFFmpegApi,
  LlbotLoginForm,
  LlbotNtAdapterInstance,
} from '../../icalingua-bridge-oicq/adapters/llbotNtAdapter'
import type LoginForm from '../../packages/types/LoginForm'

export { Config }
export const name = '@clansty/lucky-lillia-plugin-hikaria-bifrost'
export const inject = [
  'qqProtocol',
  'app',
  'store',
  'ntUserApi',
  'ntFriendApi',
  'ntGroupApi',
  'ntMsgApi',
  'ntFileApi',
  'ntSystemApi',
  'ntWebApi',
]

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const resolveDataDir = async (ctx: Context, config: Config): Promise<string> => {
  if (config.dataDir?.trim()) {
    const resolved = path.resolve(config.dataDir.trim())
    await fs.promises.mkdir(resolved, { recursive: true })
    return resolved
  }
  const storage = (ctx as any).storage
  if (storage?.dir) {
    const uin = String((ctx as any).qqProtocol?.selfInfo?.uin || 'default')
    return await storage.dir('bot', `ntqq:${uin}`)
  }
  const fallback = path.resolve(process.cwd(), 'data', 'hikaria-bifrost')
  await fs.promises.mkdir(fallback, { recursive: true })
  return fallback
}

const buildLoginForm = (config: Config): LlbotLoginForm => ({
  ...emptyLoginForm,
  storageType: config.storage.type,
  sqlHost: config.storage.sqlHost,
  sqlUsername: config.storage.sqlUsername,
  sqlPassword: config.storage.sqlPassword,
  sqlDatabase: config.storage.sqlDatabase,
  mdbConnStr: config.storage.mdbConnStr,
  rdsHost: config.storage.rdsHost,
  rdsPort: config.storage.rdsPort,
  rdsPassword: config.storage.rdsPassword,
  rdsDb: config.storage.rdsDb,
  autologin: true,
})

class HikariaBifrostService extends Service {
  static inject = inject
  private adapter: LlbotNtAdapterInstance | null = null
  private server: BridgeServerHandle | null = null
  private ffmpegApi: LlbotFFmpegApi | undefined = undefined

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'hikaria-bifrost')
  }

  async [Service.init]() {
    validateConfig(this.config)

    // 可选监听 FFmpeg 媒体服务插件，不强制要求安装
    this.ctx.inject(['ffmpeg'], (scope) => {
      this.ffmpegApi = (scope as any).ffmpeg
      scope.effect(() => () => {
        if (this.ffmpegApi === (scope as any).ffmpeg) {
          this.ffmpegApi = undefined
        }
      })
    })

    const dataDir = await resolveDataDir(this.ctx, this.config)
    const workerPath = path.join(__dirname, 'dbWorker.cjs')
    if (fs.existsSync(workerPath)) {
      process.env.ICALINGUA_DB_WORKER_PATH = workerPath
    }

    setBridgeIdentity(this.config.bridgeName || 'Hikaria-Bifrost (LLBot)')

    const loginForm = buildLoginForm(this.config)
    configureBridge(
      {
        pubKey: this.config.pubKey.trim(),
        custom: false,
        host: this.config.host || '0.0.0.0',
        port: this.config.port || 6789,
        unix: this.config.unix?.trim() || undefined,
        fetchHistoryMinDate: this.config.fetchHistoryMinDate?.trim() || undefined,
        tempDir: this.config.tempDir?.trim() || undefined,
        uploadCacheMaxBytes: this.config.uploadCacheMaxBytes,
        uploadCacheTtlMs: this.config.uploadCacheTtlMs,
        stickerSyncDir: path.join(dataDir, 'stickers'),
        draftSyncFile: path.join(dataDir, 'drafts.json'),
        scheduledMessagesFile: path.join(dataDir, 'scheduled_messages.json'),
        scheduledMediaDir: path.join(dataDir, 'scheduled_media'),
        autoSyncNotificationSettings: Boolean(this.config.autoSyncNotificationSettings),
        voiceSidecar: this.config.voiceSidecar?.enabled
          ? ({
              enabled: true,
              baseUrl: this.config.voiceSidecar.url,
              token: this.config.voiceSidecar.token,
            } as any)
          : undefined,
      },
      loginForm as LoginForm,
    )

    if (this.config.tempDir?.trim()) {
      setTempDir(this.config.tempDir.trim())
    }
    configureUploadCache({
      maxBytes: this.config.uploadCacheMaxBytes,
      ttlMs: this.config.uploadCacheTtlMs,
    })
    cleanupOnStartup()

    const logger = this.ctx.logger?.('hikaria-bifrost') ?? console
    const adapter = createLlbotNtAdapter({
      ctx: this.ctx as any,
      loginForm,
      dataDir,
      audioGain: this.config.audioGain,
      getFFmpeg: () =>
        this.ffmpegApi ??
        ((this.ctx as any).get?.('ffmpeg') as LlbotFFmpegApi | undefined) ??
        ((this.ctx as any).ffmpeg as LlbotFFmpegApi | undefined),
      logger,
    })
    this.adapter = adapter

    const staticDir = path.join(__dirname, 'static', 'file-manager')
    const recordsDir = path.join(dataDir, 'records')

    // 先完成存储连接与上线就绪，再对外监听，避免客户端热重载重连时撞上未登录态
    try {
      await adapter.start()
      const server = await startBridgeServer(adapter as any, {
        managedLogin: true,
        deploymentMode: 'llbot_plugin',
        buildInfoDir: __dirname,
        dataDir,
        staticDir: fs.existsSync(staticDir) ? staticDir : undefined,
        recordsDir,
      })
      this.server = server
      logger.info?.(
        `Hikaria-Bifrost plugin started on ${this.config.unix || `${this.config.host}:${this.config.port}`} (dataDir=${dataDir}, storage=${this.config.storage.type})`,
      )
    } catch (err) {
      await this.shutdown()
      throw err
    }

    return () => this.shutdown()
  }

  private async shutdown() {
    const adapter = this.adapter
    const server = this.server
    this.adapter = null
    this.server = null
    this.ffmpegApi = undefined
    if (adapter) {
      await adapter.stop().catch(() => {})
    }
    if (server) {
      await server.close().catch(() => {})
    }
    resetBridgeIdentity()
    resetBridgeConfig()
  }
}

export async function apply(ctx: Context, config: Config) {
  await ctx.plugin(HikariaBifrostService, config)
}
