export type ServerUpdateDeploymentMode =
    'git_source' | 'docker' | 'llbot_plugin' | 'prebuilt_bundle' | 'dev_ts_node' | 'unknown'

export type ServerUpdateSupervisor =
    | 'systemd_user'
    | 'systemd_system'
    | 'pm2'
    | 'launchd'
    | 'screen'
    | 'tmux'
    | 'standalone'
    | 'docker'
    | 'llbot'
    | 'unknown'

export type ServerUpdateChannel = 'auto' | 'release' | 'branch'

export type ServerUpdateSourceType = 'nightly' | 'release' | 'branch' | 'none'

export type ServerUpdateJobPhase =
    | 'idle'
    | 'preflight'
    | 'fetching'
    | 'staging_build'
    | 'smoke_test'
    | 'backing_up'
    | 'restarting'
    | 'verifying'
    | 'succeeded'
    | 'failed'
    | 'rolled_back'

export interface ServerUpdateCommitEntry {
    sha: string
    shortSha: string
    message: string
    author: string
    date: string
    url: string
}

export interface ServerUpdateCurrentInfo {
    version: string
    protocolVersion: string
    commitSha: string
    shortSha: string
    branch: string
    buildTime: string
    bootId: string
}

export interface ServerUpdateDeploymentInfo {
    mode: ServerUpdateDeploymentMode
    modeLabel: string
    supervisor: ServerUpdateSupervisor
    supervisorUnit: string
    canSelfUpdate: boolean
    cantUpdateReason: string
    manualUpdateHint: string
    repo: string
    platform: string
    nodeVersion: string
}

export interface ServerUpdateConfigInfo {
    autoCheckEnabled: boolean
    checkIntervalMinutes: number
    checkIntervalHours: number
    channel: ServerUpdateChannel
    allowRemoteApply: boolean
}

export interface ServerUpdateCheckInfo {
    checking: boolean
    lastCheckedAt: number
    hasUpdate: boolean
    sourceType: ServerUpdateSourceType
    latestVersion: string
    latestCommitSha: string
    latestShortSha: string
    latestBranch: string
    publishedAt: string
    releaseUrl: string
    releaseNotes: string
    commits: ServerUpdateCommitEntry[]
    aheadBy: number
    migrationWarning: string
    error: string
    runNumber: number
    bundleUrl: string
    bundleSha256: string
}

export interface ServerUpdateJobInfo {
    updateId: string
    active: boolean
    phase: ServerUpdateJobPhase
    progress: number
    message: string
    targetVersion: string
    targetCommitSha: string
    previousVersion: string
    previousCommitSha: string
    startedAt: number
    finishedAt: number
    error: string
    rollbackSucceeded: boolean
    logAvailable: boolean
}

export interface ServerUpdateInfo {
    current: ServerUpdateCurrentInfo
    deployment: ServerUpdateDeploymentInfo
    config: ServerUpdateConfigInfo
    check: ServerUpdateCheckInfo
    job: ServerUpdateJobInfo
}

export interface SelfUpdateYamlConfig {
    enabled?: boolean
    allowRemoteApply?: boolean
    repo?: string
    branch?: string
    channel?: ServerUpdateChannel
    healthTimeoutMs?: number
    stateDir?: string
    githubToken?: string
}
