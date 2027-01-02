import path from 'path'
import type { ServerUpdateChannel, ServerUpdateDeploymentMode, ServerUpdateInfo } from '@icalingua/types/ServerUpdate'
import { config, getResolvedConfigPath, getResolvedUserConfigPath, userConfig } from '../../providers/configManager'
import { getCurrentUpdateInfo, setBuildInfoSearchDir } from './buildInfo'
import { detectDeployment, type DetectedDeployment } from './deploymentDetector'
import { GithubUpdateChecker, type GithubFetchFn } from './githubChecker'
import { isSameCommitSha, ServerUpdater, validateGitSha, type ApplyUpdateRequest, type BundleFetchFn } from './updater'

export interface ServerUpdateManagerOptions {
    explicitMode?: ServerUpdateDeploymentMode
    managedLogin?: boolean
    buildInfoDir?: string
    dataDir?: string
    stateDir?: string
    isDatabaseUpgradeActive?: () => boolean
    onBroadcastStatus?: (info: ServerUpdateInfo) => void
    onRequestShutdown?: (exitCode: number) => Promise<void> | void
    fetchFn?: GithubFetchFn
    bundleFetchFn?: BundleFetchFn
}

export class ServerUpdateManager {
    private readonly deployment: DetectedDeployment
    private readonly checker: GithubUpdateChecker
    private readonly updater: ServerUpdater
    private broadcastHandler: ((info: ServerUpdateInfo) => void) | null = null
    private shutdownHandler: ((exitCode: number) => Promise<void> | void) | null = null
    private started = false

    constructor(options: ServerUpdateManagerOptions = {}) {
        if (options.buildInfoDir) {
            setBuildInfoSearchDir(options.buildInfoDir)
        }
        const yamlCfg = config.selfUpdate || {}
        const allowRemoteApply = yamlCfg.enabled !== false && yamlCfg.allowRemoteApply !== false

        const dataDir = path.resolve(options.dataDir || 'data')
        const stateDir = path.resolve(options.stateDir || yamlCfg.stateDir || path.join(dataDir, 'update'))
        const configFilePath = path.join(dataDir, 'update_config.json')
        const resolvedConfigPath = path.resolve(getResolvedConfigPath() || 'config.yaml')
        const resolvedUserConfigPath = getResolvedUserConfigPath() ? path.resolve(getResolvedUserConfigPath()!) : null

        this.deployment = detectDeployment({
            explicitMode: options.explicitMode,
            managedLogin: options.managedLogin,
            allowRemoteApply,
            repoOverride: yamlCfg.repo,
            dataDir,
        })

        this.broadcastHandler = options.onBroadcastStatus ?? null
        this.shutdownHandler = options.onRequestShutdown ?? null

        this.checker = new GithubUpdateChecker({
            configFilePath,
            repo: this.deployment.info.repo,
            defaultBranch: yamlCfg.branch || getCurrentUpdateInfo().branch || 'develop',
            allowRemoteApply,
            yamlChannel: yamlCfg.channel,
            githubToken: yamlCfg.githubToken,
            getCurrentInfo: () => getCurrentUpdateInfo(),
            onStatusChange: () => this.emitStatus(),
            fetchFn: options.fetchFn,
        })

        this.updater = new ServerUpdater({
            stateDir,
            dataDir,
            configPath: resolvedConfigPath,
            userConfigPath: resolvedUserConfigPath,
            storageType: userConfig.account?.storageType || 'sqlite',
            host: config.host || '0.0.0.0',
            port: config.port || 6789,
            unix: config.unix,
            healthTimeoutMs: yamlCfg.healthTimeoutMs,
            getDeployment: () => this.deployment,
            getCurrentInfo: () => {
                const cur = getCurrentUpdateInfo()
                return {
                    version: cur.version,
                    commitSha: cur.commitSha,
                    branch: cur.branch,
                    bootId: cur.bootId,
                }
            },
            isDatabaseUpgradeActive: options.isDatabaseUpgradeActive || (() => false),
            onJobChange: () => this.emitStatus(),
            onRequestShutdown: (exitCode) => this.shutdownHandler?.(exitCode),
            bundleFetchFn: options.bundleFetchFn,
        })
    }

    setBroadcastHandler(handler: ((info: ServerUpdateInfo) => void) | null): void {
        this.broadcastHandler = handler
    }

    setShutdownHandler(handler: ((exitCode: number) => Promise<void> | void) | null): void {
        this.shutdownHandler = handler
    }

    start(): void {
        if (this.started) return
        this.started = true
        if (config.selfUpdate?.enabled === false) return
        this.checker.start()
    }

    stop(): void {
        this.started = false
        this.checker.stop()
        this.updater.stop()
    }

    private buildInfoSnapshot(): ServerUpdateInfo {
        return {
            current: getCurrentUpdateInfo(),
            deployment: { ...this.deployment.info },
            config: this.checker.getConfig(),
            check: this.checker.getCheckInfo(),
            job: this.updater.getJobInfo(),
        }
    }

    private emitStatus(): void {
        if (!this.broadcastHandler) return
        try {
            this.broadcastHandler(this.buildInfoSnapshot())
        } catch (err) {
            console.warn('[serverUpdate] broadcast failed:', err instanceof Error ? err.message : String(err))
        }
    }

    getDeploymentMode(): ServerUpdateDeploymentMode {
        return this.deployment.info.mode
    }

    getInfo(triggerRefresh = true): ServerUpdateInfo {
        if (triggerRefresh && config.selfUpdate?.enabled !== false) {
            this.checker.triggerRefreshIfStale()
        }
        return this.buildInfoSnapshot()
    }

    async checkNow(force = false): Promise<ServerUpdateInfo> {
        await this.checker.check(force)
        return this.buildInfoSnapshot()
    }

    updateConfig(patch: {
        autoCheckEnabled?: boolean
        checkIntervalMinutes?: number
        checkIntervalHours?: number
        channel?: ServerUpdateChannel
    }): ServerUpdateInfo {
        this.checker.updateConfig(patch)
        const info = this.buildInfoSnapshot()
        this.emitStatus()
        return info
    }

    async applyUpdate(req: ApplyUpdateRequest = {}): Promise<{
        ok: boolean
        updateId?: string
        info: ServerUpdateInfo
        error?: string
    }> {
        let validatedRequestedSha = ''
        if (req.targetCommitSha) {
            try {
                validatedRequestedSha = validateGitSha(req.targetCommitSha)
            } catch (err) {
                return {
                    ok: false,
                    info: this.buildInfoSnapshot(),
                    error: err instanceof Error ? err.message : String(err),
                }
            }
        }

        let check = this.checker.getCheckInfo()
        const isPrebuiltBundle = this.deployment.info.mode === 'prebuilt_bundle'
        if (isPrebuiltBundle) {
            // 滚动 Nightly 资产会随新提交原地覆盖，应用前始终强制刷新一次零限流 build-meta-bifrost.json，
            // 确保清单未报错、未过期且与用户确认的 targetCommitSha 严格一致。
            await this.checker.check(true)
            check = this.checker.getCheckInfo()
            if (check.error) {
                return {
                    ok: false,
                    info: this.buildInfoSnapshot(),
                    error: `刷新 Nightly 更新清单失败，无法安全执行预构建包更新：${check.error}`,
                }
            }
            if (validatedRequestedSha && !isSameCommitSha(validatedRequestedSha, check.latestCommitSha)) {
                const latestLabel = check.latestShortSha || check.latestCommitSha.slice(0, 7) || '未知版本'
                return {
                    ok: false,
                    info: this.buildInfoSnapshot(),
                    error: `目标提交与最新 Nightly 清单不一致（确认目标为 ${validatedRequestedSha.slice(0, 7)}，当前最新为 ${latestLabel}），为避免静默安装未核对版本已中止，请重新核对更新内容后再确认`,
                }
            }
            if (!check.bundleUrl || !check.bundleSha256) {
                return {
                    ok: false,
                    info: this.buildInfoSnapshot(),
                    error: '未获取到已校验的 Nightly 预构建包地址或 SHA-256，请确认更新通道为「自动」并重新检查更新',
                }
            }
        }
        const resolvedReq: ApplyUpdateRequest = {
            targetCommitSha: validatedRequestedSha || check.latestCommitSha || undefined,
            targetVersion: req.targetVersion || check.latestVersion || undefined,
            targetBranch: req.targetBranch || check.latestBranch || undefined,
            // 始终只使用服务端经 build-meta-bifrost.json 校验后的 bundleUrl / bundleSha256，绝不采信客户端传入地址
            bundleUrl: check.bundleUrl || undefined,
            bundleSha256: check.bundleSha256 || undefined,
        }
        const res = await this.updater.startUpdate(resolvedReq)
        return {
            ok: res.ok,
            ...(res.updateId ? { updateId: res.updateId } : {}),
            info: this.buildInfoSnapshot(),
            ...(res.error ? { error: res.error } : {}),
        }
    }

    getLog(updateId?: string, maxLines?: number): { ok: boolean; updateId: string; log: string; error?: string } {
        return this.updater.getLog(updateId, maxLines)
    }
}

let singleton: ServerUpdateManager | null = null
let pendingShutdownHandler: ((exitCode: number) => Promise<void> | void) | null = null

export const registerServerUpdateShutdownHandler = (
    handler: ((exitCode: number) => Promise<void> | void) | null,
): void => {
    pendingShutdownHandler = handler
    singleton?.setShutdownHandler(handler)
}

export const initServerUpdateManager = (options: ServerUpdateManagerOptions = {}): ServerUpdateManager => {
    if (singleton) {
        singleton.stop()
    }
    singleton = new ServerUpdateManager({
        ...options,
        onRequestShutdown: options.onRequestShutdown ?? pendingShutdownHandler ?? undefined,
    })
    return singleton
}

export const getServerUpdateManager = (): ServerUpdateManager => {
    if (!singleton) {
        singleton = new ServerUpdateManager({
            onRequestShutdown: pendingShutdownHandler ?? undefined,
        })
    }
    return singleton
}

export const resetServerUpdateManager = (): void => {
    if (singleton) {
        singleton.setBroadcastHandler(null)
        singleton.stop()
        singleton = null
    }
    setBuildInfoSearchDir(null)
}
