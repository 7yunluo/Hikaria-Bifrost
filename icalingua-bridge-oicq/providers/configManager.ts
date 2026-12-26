import fs from 'fs'
import YAML from 'yaml'
import argv from './argv'
import LoginForm from '@icalingua/types/LoginForm'
import OnlineStatusType from '@icalingua/types/OnlineStatusType'
import type { VoiceSidecarConfig } from '@icalingua/types/VoiceCall'

type Config = {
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
    /** 是否在登录上线时自动全量覆盖同步已有会话的 QQ 通知设置（默认关闭；新会话出现时始终会自动获取初始 QQ 免打扰设置） */
    autoSyncNotificationSettings?: boolean
    /** 可选的语音通话 Sidecar 配置（默认关闭） */
    voiceSidecar?: VoiceSidecarConfig
}

type UserConfig = {
    account: LoginForm
}

const emptyLoginForm: LoginForm = {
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

const CONFIG_PATH = argv.config || 'config.yaml'
export const config: Config = YAML.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))

if (!fs.existsSync('data')) fs.mkdirSync('data')

const USER_CONFIG_PATH = argv.data || `data/${config.port}.json`
export const userConfig: UserConfig = fs.existsSync(USER_CONFIG_PATH)
    ? JSON.parse(fs.readFileSync(USER_CONFIG_PATH, 'utf8'))
    : { account: emptyLoginForm }
if (!userConfig.account) userConfig.account = Object.assign({}, emptyLoginForm)
Object.keys(emptyLoginForm).forEach((key) => {
    if (userConfig.account[key] === undefined) userConfig.account[key] = emptyLoginForm[key]
})
export const saveUserConfig = () => {
    fs.writeFileSync(USER_CONFIG_PATH, JSON.stringify(userConfig), 'utf-8')
}
