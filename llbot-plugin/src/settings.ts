import Schema from 'schemastery'

export interface StorageConfig {
  type: 'pg' | 'sqlite' | 'mysql' | 'mongodb' | 'redis'
  sqlHost: string
  sqlUsername: string
  sqlPassword: string
  sqlDatabase: string
  mdbConnStr: string
  rdsHost: string
  rdsPort: number
  rdsPassword: string
  rdsDb: number
}

export interface VoiceSidecarPluginConfig {
  enabled: boolean
  url: string
  token: string
}

export interface Config {
  bridgeName: string
  host: string
  port: number
  unix: string
  pubKey: string
  dataDir: string
  tempDir: string
  storage: StorageConfig
  fetchHistoryMinDate: string
  autoSyncNotificationSettings: boolean
  audioGain: number
  uploadCacheMaxBytes: number
  uploadCacheTtlMs: number
  voiceSidecar: VoiceSidecarPluginConfig
}

export const Config: Schema<Config> = Schema.object({
  bridgeName: Schema.string()
    .default('Hikaria-Bifrost (LLBot)')
    .description('上报给客户端的服务端名称'),
  host: Schema.string()
    .role('host')
    .default('0.0.0.0')
    .description('监听地址'),
  port: Schema.natural()
    .min(1)
    .max(65535)
    .default(6789)
    .description('HTTP / Socket.IO 监听端口'),
  unix: Schema.string()
    .default('')
    .description('Unix Socket 路径（填写后优先于 host/port）'),
  pubKey: Schema.string()
    .role('secret')
    .default('')
    .description('Ed25519 公钥（Hex，用于校验客户端签名）'),
  dataDir: Schema.string()
    .default('')
    .description('数据目录（留空自动使用 LLBot 插件账号目录；填写绝对路径可原地复用现有 databases/、stickers/、records/ 等）'),
  tempDir: Schema.string()
    .default('')
    .description('临时上传缓存目录（留空使用系统临时目录）'),
  storage: Schema.object({
    type: Schema.union([
      Schema.const('pg').description('PostgreSQL'),
      Schema.const('sqlite').description('SQLite (内置 node:sqlite)'),
      Schema.const('mysql').description('MySQL / MariaDB'),
      Schema.const('mongodb').description('MongoDB'),
      Schema.const('redis').description('Redis'),
    ])
      .default('pg')
      .description('主数据库类型'),
    sqlHost: Schema.string().default('127.0.0.1:5432').description('PG / MySQL 地址（host 或 host:port）'),
    sqlUsername: Schema.string().default('').description('PG / MySQL 用户名'),
    sqlPassword: Schema.string().role('secret').default('').description('PG / MySQL 密码'),
    sqlDatabase: Schema.string().default('').description('PG / MySQL 数据库名'),
    mdbConnStr: Schema.string().role('secret').default('mongodb://localhost').description('MongoDB 连接串'),
    rdsHost: Schema.string().default('127.0.0.1').description('Redis 主机'),
    rdsPort: Schema.natural().min(1).max(65535).default(6379).description('Redis 端口'),
    rdsPassword: Schema.string().role('secret').default('').description('Redis 密码'),
    rdsDb: Schema.natural().default(0).description('Redis DB 编号'),
  }).description('存储配置（直接取代原 ICA 登录界面数据库配置）'),
  fetchHistoryMinDate: Schema.string()
    .default('')
    .description('拉取历史消息的最早日期（例如 2024-01-01，留空不限制）'),
  autoSyncNotificationSettings: Schema.boolean()
    .default(false)
    .description('上线时自动全量同步 QQ 群免打扰设置（新会话始终自动读取初始状态）'),
  audioGain: Schema.number()
    .min(0.1)
    .max(10)
    .default(1)
    .description('发送语音 PCM 音量增益倍数（仅启用 FFmpeg 插件时生效，对应原 FFMPEG_AUDIO_FILTER=volume=x）'),
  uploadCacheMaxBytes: Schema.natural()
    .default(512 * 1024 * 1024)
    .description('分片上传缓存上限（字节）'),
  uploadCacheTtlMs: Schema.natural()
    .default(24 * 60 * 60 * 1000)
    .description('已完成上传缓存保留时长（毫秒）'),
  voiceSidecar: Schema.object({
    enabled: Schema.boolean().default(false).description('启用语音通话 Sidecar'),
    url: Schema.string().default('').description('Sidecar 地址'),
    token: Schema.string().role('secret').default('').description('Sidecar 鉴权 Token'),
  }).description('可选语音通话 Sidecar'),
}) as Schema<Config>

export function validateConfig(config: Config): void {
  if (!config.pubKey?.trim()) {
    throw new Error('Hikaria-Bifrost 插件必须配置 Ed25519 pubKey')
  }
  if (config.storage.type === 'pg' || config.storage.type === 'mysql') {
    if (!config.storage.sqlHost?.trim() || !config.storage.sqlDatabase?.trim()) {
      throw new Error(`选择 ${config.storage.type} 存储时必须填写 sqlHost 与 sqlDatabase`)
    }
  }
}
