import fs from 'fs'
import YAML from 'yaml'
import argv from './argv'
import LoginForm from '@icalingua/types/LoginForm'
import OnlineStatusType from '@icalingua/types/OnlineStatusType'
import type { VoiceSidecarConfig } from '@icalingua/types/VoiceCall'
import type { SelfUpdateYamlConfig } from '@icalingua/types/ServerUpdate'

export type Config = {
    pubKey: string
    custom: boolean
    port: number
    host: string
    unix?: string
    onebot?: string
    milky?: string | { url: string; accessToken?: string }
    fetchHistoryMinDate?: string
    tempDir?: string
    uploadCacheMaxBytes?: number
    uploadCacheTtlMs?: number
    /** 自定义表情包同步目录（默认 data/stickers） */
    stickerSyncDir?: string
    /** 自定义跨设备草稿同步文件路径（默认 data/drafts.json） */
    draftSyncFile?: string
    /** 自定义定时消息持久化文件路径（默认 data/scheduled_messages.json） */
    scheduledMessagesFile?: string
    /** 自定义定时消息附件持久化目录（默认 data/scheduled_media） */
    scheduledMediaDir?: string
    /** 自定义 AI 助手跨端同步持久化文件路径（默认 data/ai_assistant.json） */
    aiAssistantSyncFile?: string
    /** 自定义 AI 助手沙盒工作区目录（默认 data/ai_workspace） */
    aiWorkspaceDir?: string
    /** 自定义 Bifröst 服务端 BYOK AI 模型配置文件路径（默认 data/ai_config.json，权限 0600） */
    aiConfigFile?: string
    /** 是否在登录上线时自动全量覆盖同步已有会话的 QQ 通知设置（默认关闭；新会话出现时始终会自动获取初始 QQ 免打扰设置） */
    autoSyncNotificationSettings?: boolean
    /** 可选的语音通话 Sidecar 配置（默认关闭） */
    voiceSidecar?: VoiceSidecarConfig
    /** 可选的服务端自更新与 GitHub 检查配置 */
    selfUpdate?: SelfUpdateYamlConfig
}

export type UserConfig = {
    account: LoginForm
}

export const emptyLoginForm: LoginForm = {
    mdbConnStr: 'mongodb://localhost',
    rdsHost: '127.0.0.1',
    storageType: 'sqlite',
    sqlHost: '127.0.0.1',
    sqlUsername: '',
    sqlPassword: '',
    sqlDatabase: '',
    username: '',
    password: '',
    protocol: 64,
    autologin: false,
    onlineStatus: OnlineStatusType.Online,
    useNT: true,
    forceWt: false,
    apkInfo: '',
}

const defaultConfig: Config = {
    pubKey: '',
    custom: false,
    port: 6789,
    host: '0.0.0.0',
}

// 保持同一对象引用，使所有已 import { config, userConfig } 的模块在嵌入式重载后读取到最新配置
export const config: Config = { ...defaultConfig }
export const userConfig: UserConfig = { account: { ...emptyLoginForm } }

let standaloneConfigPath: string | null = null
let userConfigPath: string | null = null
let customSaveHandler: (() => void) | null = null

export const getResolvedConfigPath = (): string | null => standaloneConfigPath
export const getResolvedUserConfigPath = (): string | null => userConfigPath

const normalizeAccount = (account?: Partial<LoginForm>): LoginForm => {
    const next = { ...emptyLoginForm, ...(account || {}) }
    Object.keys(emptyLoginForm).forEach((key) => {
        if (next[key] === undefined) next[key] = emptyLoginForm[key]
    })
    return next
}

const replaceConfig = (nextConfig: Partial<Config>) => {
    for (const key of Object.keys(config)) {
        delete (config as Record<string, unknown>)[key]
    }
    Object.assign(config, defaultConfig, nextConfig)
}

/**
 * 嵌入式（如 LLBot 插件）运行时注入配置，避免在模块加载阶段读取 cwd/config.yaml
 */
export const configureBridge = (
    nextConfig: Partial<Config>,
    nextAccount?: Partial<LoginForm>,
    options?: { userConfigPath?: string | null; onSaveUserConfig?: (() => void) | null },
) => {
    replaceConfig(nextConfig)
    userConfig.account = normalizeAccount(nextAccount)
    standaloneConfigPath = null
    userConfigPath = options?.userConfigPath ?? null
    customSaveHandler = options?.onSaveUserConfig ?? null
}

/**
 * 独立进程入口显式读取 config.yaml 与 data/*.json
 */
export const loadStandaloneConfig = () => {
    const configPath = argv.config || 'config.yaml'
    standaloneConfigPath = configPath
    const parsed = YAML.parse(fs.readFileSync(configPath, 'utf8')) as Partial<Config>
    replaceConfig(parsed)

    if (!fs.existsSync('data')) fs.mkdirSync('data')

    const resolvedUserConfigPath = argv.data || `data/${config.port}.json`
    const loadedUserConfig = fs.existsSync(resolvedUserConfigPath)
        ? (JSON.parse(fs.readFileSync(resolvedUserConfigPath, 'utf8')) as Partial<UserConfig>)
        : { account: emptyLoginForm }

    userConfig.account = normalizeAccount(loadedUserConfig.account)
    userConfigPath = resolvedUserConfigPath
    customSaveHandler = null
}

export const resetBridgeConfig = () => {
    replaceConfig(defaultConfig)
    userConfig.account = { ...emptyLoginForm }
    standaloneConfigPath = null
    userConfigPath = null
    customSaveHandler = null
}

export const saveUserConfig = () => {
    if (customSaveHandler) {
        customSaveHandler()
        return
    }
    if (!userConfigPath) return
    fs.writeFileSync(userConfigPath, JSON.stringify(userConfig), 'utf-8')
}
