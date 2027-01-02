import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import type {
    ServerUpdateDeploymentInfo,
    ServerUpdateDeploymentMode,
    ServerUpdateSupervisor,
} from '@icalingua/types/ServerUpdate'

export const DEFAULT_GITHUB_REPO = '7yunluo/Hikaria-Bifrost'
export const SYSTEMD_UNIT_REGEX = /^[A-Za-z0-9@._:-]+\.service$/
export const PM2_APP_ID_REGEX = /^[A-Za-z0-9_.-]+$/
const WINDOWS_CMD_UNSAFE_REGEX = /[\r\n"&|<>^%!]/

export interface DetectedDeployment {
    info: ServerUpdateDeploymentInfo
    repoRoot: string | null
    bridgeDir: string | null
    buildDir: string | null
    canControlSupervisor: boolean
    systemdRestartPolicy: string
    systemdKillMode: string
    systemdRunAvailable: boolean
    pm2AppId: string
    gitBin: string
    pnpmBin: string
}

export interface DeploymentDetectDeps {
    explicitMode?: ServerUpdateDeploymentMode
    managedLogin?: boolean
    allowRemoteApply?: boolean
    repoOverride?: string
    dataDir?: string
    mainFilename?: string
    cwd?: string
    argv?: string[]
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    ppid?: number
    uid?: number
    nodeVersion?: string
    isTsNode?: boolean
    existsSync?: (targetPath: string) => boolean
    readFileSync?: (targetPath: string) => string | null
    accessWritable?: (targetPath: string) => boolean
    execSync?: (bin: string, args: string[], cwd?: string) => { ok: boolean; stdout: string }
}

const MODE_LABELS: Record<ServerUpdateDeploymentMode, string> = {
    git_source: 'Git 源码构建部署',
    docker: 'Docker 容器部署',
    llbot_plugin: 'LuckyLilliaBot 内嵌插件',
    prebuilt_bundle: '独立预构建包部署',
    dev_ts_node: '本地开发模式（ts-node）',
    unknown: '未知部署方式',
}

export const normalizeGithubRepo = (raw?: string | null): string => {
    const trimmed = (raw || '').trim()
    if (!trimmed) return DEFAULT_GITHUB_REPO
    const directMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/)
    if (directMatch) {
        return `${directMatch[1]}/${directMatch[2].replace(/\.git$/i, '')}`
    }
    const urlMatch = trimmed.match(/github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i)
    if (urlMatch) {
        return `${urlMatch[1]}/${urlMatch[2]}`
    }
    return DEFAULT_GITHUB_REPO
}

const defaultExecSync = (bin: string, args: string[], cwd?: string): { ok: boolean; stdout: string } => {
    try {
        const opts = {
            cwd,
            encoding: 'utf-8' as const,
            stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
            timeout: 3000,
            windowsHide: true,
        }
        // Windows Node 20+ 对 .cmd/.bat 直接 execFileSync 会抛出 EINVAL，需经由 ComSpec 并拒绝任何 shell 元字符
        if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
            if (WINDOWS_CMD_UNSAFE_REGEX.test(bin) || args.some((arg) => WINDOWS_CMD_UNSAFE_REGEX.test(arg))) {
                return { ok: false, stdout: '' }
            }
            const comspec = process.env.ComSpec || 'cmd.exe'
            const cmdLine = [bin, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')
            const stdout = execFileSync(comspec, ['/d', '/s', '/c', cmdLine], opts)
            return { ok: true, stdout: stdout.trim() }
        }
        const stdout = execFileSync(bin, args, opts)
        return { ok: true, stdout: stdout.trim() }
    } catch {
        return { ok: false, stdout: '' }
    }
}

const defaultReadFileSync = (targetPath: string): string | null => {
    try {
        return fs.readFileSync(targetPath, 'utf-8')
    } catch {
        return null
    }
}

const defaultAccessWritable = (targetPath: string): boolean => {
    try {
        fs.accessSync(targetPath, fs.constants.W_OK)
        return true
    } catch {
        return false
    }
}

const isContainerRuntime = (
    env: NodeJS.ProcessEnv,
    existsSync: (p: string) => boolean,
    readFileSync: (p: string) => string | null,
    platform: NodeJS.Platform,
): boolean => {
    if (platform !== 'linux') return false
    if (existsSync('/.dockerenv') || existsSync('/run/.containerenv')) return true
    if (env.container && /docker|podman|lxc|containerd|kubepods/i.test(env.container)) return true
    const cgroup1 = readFileSync('/proc/1/cgroup') || ''
    const cgroupSelf = readFileSync('/proc/self/cgroup') || ''
    return /docker|containerd|kubepods|podman|lxc/i.test(`${cgroup1}\n${cgroupSelf}`)
}

const findGitWorkspaceRoot = (
    startDirs: string[],
    existsSync: (p: string) => boolean,
): { repoRoot: string; bridgeDir: string; buildDir: string } | null => {
    const visited = new Set<string>()
    for (const rawStart of startDirs) {
        if (!rawStart) continue
        let current = path.resolve(rawStart)
        for (let depth = 0; depth < 6; depth++) {
            if (visited.has(current)) break
            visited.add(current)
            const hasGit = existsSync(path.join(current, '.git'))
            const hasWorkspace = existsSync(path.join(current, 'pnpm-workspace.yaml'))
            const bridgeDir = path.join(current, 'icalingua-bridge-oicq')
            const hasBridgeBuild = existsSync(path.join(bridgeDir, 'build.mjs'))
            if (hasGit && hasWorkspace && hasBridgeBuild) {
                return {
                    repoRoot: current,
                    bridgeDir,
                    buildDir: path.join(bridgeDir, 'build'),
                }
            }
            const parent = path.dirname(current)
            if (parent === current) break
            current = parent
        }
    }
    return null
}

const detectSystemdInfo = (
    env: NodeJS.ProcessEnv,
    platform: NodeJS.Platform,
    uid: number | undefined,
    readFileSync: (p: string) => string | null,
    execSync: (bin: string, args: string[], cwd?: string) => { ok: boolean; stdout: string },
): {
    supervisor: 'systemd_user' | 'systemd_system'
    unit: string
    canControl: boolean
    restartPolicy: string
    killMode: string
    systemdRunAvailable: boolean
} | null => {
    if (platform !== 'linux') return null
    const cgroup = readFileSync('/proc/self/cgroup') || ''
    const hasSystemdEnv = Boolean(env.INVOCATION_ID || env.NOTIFY_SOCKET)
    const serviceMatch = cgroup.match(/([^/\s]+\.service)(?:\s|$)/m)
    if (!hasSystemdEnv && !serviceMatch) return null

    // 优先根据 cgroup 判定 system.slice 与 user.slice，防止设置了 XDG_RUNTIME_DIR 的非 root 系统服务被误判为 systemd_user
    let supervisor: 'systemd_user' | 'systemd_system'
    if (/user@\d+\.service|user\.slice/i.test(cgroup)) {
        supervisor = 'systemd_user'
    } else if (/system\.slice/i.test(cgroup)) {
        supervisor = 'systemd_system'
    } else if (env.XDG_RUNTIME_DIR && uid !== 0) {
        supervisor = 'systemd_user'
    } else {
        supervisor = 'systemd_system'
    }

    const rawUnit = serviceMatch ? serviceMatch[1].trim() : ''
    let resolvedUnit = SYSTEMD_UNIT_REGEX.test(rawUnit) ? rawUnit : ''
    let restartPolicy = ''
    let killMode = 'control-group'
    let canControl = false

    if (resolvedUnit) {
        const ctlArgs =
            supervisor === 'systemd_user'
                ? ['--user', 'show', '--property=Id,Restart,CanStart,KillMode', '--', resolvedUnit]
                : ['show', '--property=Id,Restart,CanStart,KillMode', '--', resolvedUnit]
        const res = execSync('systemctl', ctlArgs)
        if (res.ok && res.stdout) {
            const props = new Map<string, string>()
            for (const line of res.stdout.split(/\r?\n/)) {
                const idx = line.indexOf('=')
                if (idx > 0) props.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim())
            }
            const idVal = props.get('Id')?.trim() || ''
            if (idVal && SYSTEMD_UNIT_REGEX.test(idVal)) resolvedUnit = idVal
            restartPolicy = props.get('Restart') || ''
            killMode = props.get('KillMode') || 'control-group'
            const canStart = props.get('CanStart') !== 'no'
            canControl = canStart && (supervisor === 'systemd_user' || uid === 0)
        }
    }

    const systemdRunAvailable = canControl ? execSync('systemd-run', ['--version']).ok : false

    return {
        supervisor,
        unit: resolvedUnit,
        canControl,
        restartPolicy,
        killMode,
        systemdRunAvailable,
    }
}

const detectPnpmCommand = (
    platform: NodeJS.Platform,
    execSync: (bin: string, args: string[], cwd?: string) => { ok: boolean; stdout: string },
): { ok: boolean; bin: string } => {
    const candidates = platform === 'win32' ? ['pnpm.cmd', 'pnpm.exe', 'pnpm'] : ['pnpm']
    for (const candidate of candidates) {
        if (execSync(candidate, ['--version']).ok) {
            return { ok: true, bin: candidate }
        }
    }
    return { ok: false, bin: platform === 'win32' ? 'pnpm.cmd' : 'pnpm' }
}

const detectGitCommand = (
    platform: NodeJS.Platform,
    execSync: (bin: string, args: string[], cwd?: string) => { ok: boolean; stdout: string },
): { ok: boolean; bin: string } => {
    const candidates = platform === 'win32' ? ['git.exe', 'git'] : ['git']
    for (const candidate of candidates) {
        if (execSync(candidate, ['--version']).ok) {
            return { ok: true, bin: candidate }
        }
    }
    return { ok: false, bin: 'git' }
}

interface DetectedSupervisorInfo {
    supervisor: ServerUpdateSupervisor
    supervisorUnit: string
    canControlSupervisor: boolean
    systemdRestartPolicy: string
    systemdKillMode: string
    systemdRunAvailable: boolean
    pm2AppId: string
}

const detectSupervisorInfo = (
    env: NodeJS.ProcessEnv,
    platform: NodeJS.Platform,
    ppid: number,
    uid: number | undefined,
    inContainer: boolean,
    readFileSync: (p: string) => string | null,
    execSync: (bin: string, args: string[], cwd?: string) => { ok: boolean; stdout: string },
): DetectedSupervisorInfo => {
    let supervisor: ServerUpdateSupervisor = 'standalone'
    let supervisorUnit = ''
    let canControlSupervisor = false
    let systemdRestartPolicy = ''
    let systemdKillMode = ''
    let systemdRunAvailable = false
    let pm2AppId = ''

    if (env.pm_id !== undefined || env.PM2_HOME) {
        supervisor = 'pm2'
        const rawPm2Id = String(env.pm_id ?? env.name ?? '').trim()
        pm2AppId = PM2_APP_ID_REGEX.test(rawPm2Id) ? rawPm2Id : ''
        supervisorUnit = String(env.name || (env.pm_id !== undefined ? `pm2#${env.pm_id}` : 'pm2'))
        canControlSupervisor = Boolean(pm2AppId) && execSync(platform === 'win32' ? 'pm2.cmd' : 'pm2', ['--version']).ok
    } else if (inContainer) {
        supervisor = 'docker'
    } else {
        const systemd = detectSystemdInfo(env, platform, uid, readFileSync, execSync)
        if (systemd) {
            supervisor = systemd.supervisor
            supervisorUnit = systemd.unit
            canControlSupervisor = systemd.canControl
            systemdRestartPolicy = systemd.restartPolicy
            systemdKillMode = systemd.killMode
            systemdRunAvailable = systemd.systemdRunAvailable
        } else if (platform === 'darwin' && (ppid === 1 || (env.XPC_SERVICE_NAME && env.XPC_SERVICE_NAME !== '0'))) {
            supervisor = 'launchd'
            supervisorUnit = env.XPC_SERVICE_NAME && env.XPC_SERVICE_NAME !== '0' ? env.XPC_SERVICE_NAME : 'launchd'
        } else if (env.STY) {
            supervisor = 'screen'
            supervisorUnit = env.STY
        } else if (env.TMUX) {
            supervisor = 'tmux'
            supervisorUnit = env.TMUX
        }
    }

    return {
        supervisor,
        supervisorUnit,
        canControlSupervisor,
        systemdRestartPolicy,
        systemdKillMode,
        systemdRunAvailable,
        pm2AppId,
    }
}

const evaluateSupervisorSafetyError = (sup: DetectedSupervisorInfo): string => {
    if (sup.supervisor === 'pm2' && !sup.canControlSupervisor) {
        return '当前进程由 PM2 托管，但无法调用 pm2 命令或无法识别有效的 PM2 应用标识，为防止进程冲突已禁用一键更新'
    }
    if (sup.supervisor === 'launchd') {
        return '当前进程由 macOS launchd 托管，无法从进程内部安全控制 launchctl 重启与独立看门狗，请手动更新后重启服务'
    }
    if (sup.supervisor === 'systemd_system' || sup.supervisor === 'systemd_user') {
        if (!sup.canControlSupervisor || !sup.supervisorUnit || !SYSTEMD_UNIT_REGEX.test(sup.supervisorUnit)) {
            return '当前进程由 systemd 托管，但当前用户无权执行 systemctl 停止/启动该服务单元（或无法识别合法 unit 名称），为避免 KillMode=control-group 或 StartLimitBurst 导致服务失联，已禁用一键更新'
        }
        if (sup.systemdKillMode !== 'process' && sup.systemdKillMode !== 'none' && !sup.systemdRunAvailable) {
            return '当前 systemd 服务使用 KillMode=control-group 且未检测到 systemd-run，无法在服务 cgroup 外部安全运行独立回滚看门狗，请安装 systemd-run 或将服务设为 KillMode=process 后重试'
        }
    }
    return ''
}

export const detectDeployment = (deps: DeploymentDetectDeps = {}): DetectedDeployment => {
    const env = deps.env ?? process.env
    const platform = deps.platform ?? process.platform
    const ppid = deps.ppid ?? process.ppid
    const uid = deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined)
    const nodeVersion = deps.nodeVersion ?? process.versions.node
    const cwd = deps.cwd ?? process.cwd()
    const argv = deps.argv ?? process.argv
    const mainFilename =
        deps.mainFilename ?? (typeof require !== 'undefined' && require.main?.filename ? require.main.filename : '')
    const existsSync = deps.existsSync ?? fs.existsSync
    const readFileSync = deps.readFileSync ?? defaultReadFileSync
    const accessWritable = deps.accessWritable ?? defaultAccessWritable
    const execSync = deps.execSync ?? defaultExecSync
    const allowRemoteApply = deps.allowRemoteApply !== false

    const baseResult = (
        mode: ServerUpdateDeploymentMode,
        supervisor: ServerUpdateSupervisor,
        overrides: Partial<DetectedDeployment> & {
            supervisorUnit?: string
            canSelfUpdate?: boolean
            cantUpdateReason?: string
            manualUpdateHint?: string
            repo?: string
        } = {},
    ): DetectedDeployment => ({
        info: {
            mode,
            modeLabel: MODE_LABELS[mode],
            supervisor,
            supervisorUnit: overrides.supervisorUnit ?? '',
            canSelfUpdate: overrides.canSelfUpdate ?? false,
            cantUpdateReason: overrides.cantUpdateReason ?? '',
            manualUpdateHint: overrides.manualUpdateHint ?? '',
            repo: normalizeGithubRepo(overrides.repo ?? deps.repoOverride),
            platform: `${platform}/${process.arch}`,
            nodeVersion,
        },
        repoRoot: overrides.repoRoot ?? null,
        bridgeDir: overrides.bridgeDir ?? null,
        buildDir: overrides.buildDir ?? null,
        canControlSupervisor: overrides.canControlSupervisor ?? false,
        systemdRestartPolicy: overrides.systemdRestartPolicy ?? '',
        systemdKillMode: overrides.systemdKillMode ?? '',
        systemdRunAvailable: overrides.systemdRunAvailable ?? false,
        pm2AppId: overrides.pm2AppId ?? '',
        gitBin: overrides.gitBin ?? 'git',
        pnpmBin: overrides.pnpmBin ?? (platform === 'win32' ? 'pnpm.cmd' : 'pnpm'),
    })

    // 1. LuckyLilliaBot 内嵌插件
    const workerOverride = env.ICALINGUA_DB_WORKER_PATH || ''
    if (deps.explicitMode === 'llbot_plugin' || deps.managedLogin === true || /dbWorker\.cjs$/i.test(workerOverride)) {
        const pluginRepo = normalizeGithubRepo(deps.repoOverride)
        return baseResult('llbot_plugin', 'llbot', {
            canSelfUpdate: false,
            cantUpdateReason: '当前以 LuckyLilliaBot 内嵌插件模式运行，为避免中断宿主进程，不支持直接热更新或自重启',
            manualUpdateHint: `请下载最新 Nightly 插件包（https://github.com/${pluginRepo}/releases/download/nightly/hikaria-bifrost-llbot-plugin-nightly.tgz），并在 LuckyLilliaBot 插件管理中升级重载`,
        })
    }

    // 2. ts-node 开发模式
    const isTsNode =
        deps.isTsNode ??
        (mainFilename.endsWith('.ts') ||
            Boolean((process as unknown as Record<symbol, unknown>)[Symbol.for('ts-node.register.instance')]) ||
            argv.some((arg) => /(?:^|[/\\])ts-node(?:\.cmd|\.js)?$/i.test(arg)))
    if (deps.explicitMode === 'dev_ts_node' || (!deps.explicitMode && isTsNode)) {
        const ws = findGitWorkspaceRoot([mainFilename ? path.dirname(mainFilename) : '', cwd], existsSync)
        return baseResult('dev_ts_node', 'standalone', {
            repoRoot: ws?.repoRoot ?? null,
            bridgeDir: ws?.bridgeDir ?? null,
            buildDir: ws?.buildDir ?? null,
            canSelfUpdate: false,
            cantUpdateReason: '当前运行在 ts-node 开发模式，为保护本地开发工作区，已禁止远程一键更新',
            manualUpdateHint: '请在开发终端手动执行 git pull && pnpm install && pnpm dev',
        })
    }

    // 3. Git 源码构建部署（自动识别进程守护方式）
    const searchStarts = [
        mainFilename ? path.dirname(mainFilename) : '',
        cwd,
        typeof __dirname === 'string' ? __dirname : '',
    ].filter(Boolean)
    const gitWorkspace =
        deps.explicitMode === 'docker' || deps.explicitMode === 'prebuilt_bundle'
            ? null
            : findGitWorkspaceRoot(searchStarts, existsSync)
    const inContainer = isContainerRuntime(env, existsSync, readFileSync, platform)

    if (gitWorkspace) {
        const gitCmd = detectGitCommand(platform, execSync)
        const pnpmCmd = detectPnpmCommand(platform, execSync)

        // 读取 origin 远程地址
        let detectedRepo = deps.repoOverride || DEFAULT_GITHUB_REPO
        if (!deps.repoOverride && gitCmd.ok) {
            const remote = execSync(gitCmd.bin, ['remote', 'get-url', 'origin'], gitWorkspace.repoRoot)
            if (remote.ok && remote.stdout) {
                detectedRepo = normalizeGithubRepo(remote.stdout)
            }
        }

        // 识别进程管理器
        const sup = detectSupervisorInfo(env, platform, ppid, uid, inContainer, readFileSync, execSync)
        const {
            supervisor,
            supervisorUnit,
            canControlSupervisor,
            systemdRestartPolicy,
            systemdKillMode,
            systemdRunAvailable,
            pm2AppId,
        } = sup

        let manualHint =
            'cd <Bifröst仓库目录> && git pull --ff-only && pnpm install --frozen-lockfile && cd icalingua-bridge-oicq && pnpm build && 重启服务'
        if (supervisor === 'systemd_system' && supervisorUnit) {
            manualHint = `cd ${gitWorkspace.repoRoot} && git pull --ff-only && pnpm install --frozen-lockfile && cd icalingua-bridge-oicq && pnpm build && sudo systemctl restart ${supervisorUnit}`
        } else if (supervisor === 'systemd_user' && supervisorUnit) {
            manualHint = `cd ${gitWorkspace.repoRoot} && git pull --ff-only && pnpm install --frozen-lockfile && cd icalingua-bridge-oicq && pnpm build && systemctl --user restart ${supervisorUnit}`
        } else if (supervisor === 'pm2' && supervisorUnit) {
            manualHint = `cd ${gitWorkspace.repoRoot} && git pull --ff-only && pnpm install --frozen-lockfile && cd icalingua-bridge-oicq && pnpm build && pm2 restart ${supervisorUnit}`
        }

        let canSelfUpdate = true
        let cantUpdateReason = ''
        const supervisorSafetyError = evaluateSupervisorSafetyError(sup)

        if (!allowRemoteApply) {
            canSelfUpdate = false
            cantUpdateReason = '服务端 config.yaml 已禁用远程一键更新（selfUpdate.allowRemoteApply: false）'
        } else if (inContainer) {
            canSelfUpdate = false
            cantUpdateReason = '检测到容器内运行环境，建议在宿主机通过重建镜像或重建容器方式更新'
        } else if (!gitCmd.ok) {
            canSelfUpdate = false
            cantUpdateReason = '服务端 PATH 中未找到 git 命令，无法执行一键拉取与回滚'
        } else if (!pnpmCmd.ok) {
            canSelfUpdate = false
            cantUpdateReason = '服务端 PATH 中未找到 pnpm 命令，无法执行隔离构建'
        } else if (!accessWritable(gitWorkspace.repoRoot)) {
            canSelfUpdate = false
            cantUpdateReason = `当前进程对仓库目录没有写入权限（${gitWorkspace.repoRoot}）`
        } else if (existsSync(gitWorkspace.buildDir) && !accessWritable(gitWorkspace.buildDir)) {
            canSelfUpdate = false
            cantUpdateReason = `当前进程对构建目录没有写入权限（${gitWorkspace.buildDir}）`
        } else if (supervisorSafetyError) {
            canSelfUpdate = false
            cantUpdateReason = supervisorSafetyError
        }

        return baseResult('git_source', supervisor, {
            repoRoot: gitWorkspace.repoRoot,
            bridgeDir: gitWorkspace.bridgeDir,
            buildDir: gitWorkspace.buildDir,
            supervisorUnit,
            canSelfUpdate,
            cantUpdateReason,
            manualUpdateHint: manualHint,
            repo: detectedRepo,
            canControlSupervisor,
            systemdRestartPolicy,
            systemdKillMode,
            systemdRunAvailable,
            pm2AppId,
            gitBin: gitCmd.bin,
            pnpmBin: pnpmCmd.bin,
        })
    }

    // 4. Docker 容器部署（无 git 源码树）
    if (deps.explicitMode === 'docker' || inContainer) {
        return baseResult('docker', 'docker', {
            canSelfUpdate: false,
            cantUpdateReason:
                '当前为 Docker 容器镜像部署（容器内不含完整源码与构建工具链），为防止镜像层损坏或重启丢失，不支持容器内自更新',
            manualUpdateHint:
                '请在宿主机执行：docker compose pull && docker compose up -d（使用 GHCR :develop / :latest 镜像；若本地自建镜像请执行 git pull && docker build -t hikaria-bifrost:local . && docker compose up -d）',
        })
    }

    // 5. 独立预构建包（仅有 build/ 目录，无 .git，支持经由 CI Nightly 预构建包安全一键自更新）
    const mainDir = mainFilename ? path.dirname(mainFilename) : ''
    const mainDirHasPrebuilt = Boolean(
        mainDir && existsSync(path.join(mainDir, 'index.js')) && existsSync(path.join(mainDir, 'package.json')),
    )
    const cwdBuildDir = path.join(cwd, 'build')
    const cwdHasPrebuilt = Boolean(
        existsSync(path.join(cwdBuildDir, 'index.js')) && existsSync(path.join(cwdBuildDir, 'package.json')),
    )

    if (deps.explicitMode === 'prebuilt_bundle' || mainDirHasPrebuilt || cwdHasPrebuilt) {
        const resolvedBuildDir = mainDirHasPrebuilt ? mainDir : cwdHasPrebuilt ? cwdBuildDir : mainDir || cwdBuildDir
        const resolvedBridgeDir =
            path.basename(resolvedBuildDir).toLowerCase() === 'build'
                ? path.dirname(resolvedBuildDir)
                : resolvedBuildDir
        const resolvedDataDir = deps.dataDir ? path.resolve(deps.dataDir) : path.resolve(cwd, 'data')
        const sup = detectSupervisorInfo(env, platform, ppid, uid, false, readFileSync, execSync)
        const {
            supervisor,
            supervisorUnit,
            canControlSupervisor,
            systemdRestartPolicy,
            systemdKillMode,
            systemdRunAvailable,
            pm2AppId,
        } = sup

        const buildWritable = existsSync(resolvedBuildDir)
            ? accessWritable(resolvedBuildDir)
            : accessWritable(path.dirname(resolvedBuildDir))
        const dataWritable = existsSync(resolvedDataDir)
            ? accessWritable(resolvedDataDir)
            : accessWritable(path.dirname(resolvedDataDir))

        let canSelfUpdate = true
        let cantUpdateReason = ''
        const supervisorSafetyError = evaluateSupervisorSafetyError(sup)

        if (!allowRemoteApply) {
            canSelfUpdate = false
            cantUpdateReason = '服务端 config.yaml 已禁用远程一键更新（selfUpdate.allowRemoteApply: false）'
        } else if (!buildWritable) {
            canSelfUpdate = false
            cantUpdateReason = `当前进程对构建目录没有写入权限（${resolvedBuildDir}）`
        } else if (!dataWritable) {
            canSelfUpdate = false
            cantUpdateReason = `当前进程对数据目录没有写入权限（${resolvedDataDir}）`
        } else if (supervisorSafetyError) {
            canSelfUpdate = false
            cantUpdateReason = supervisorSafetyError
        }

        const bundleRepo = normalizeGithubRepo(deps.repoOverride)
        const bundleDownloadHint = `https://github.com/${bundleRepo}/releases/download/nightly/hikaria-bifrost-nightly-build.tar.gz`
        let manualHint = `请下载最新 Nightly 预构建包（${bundleDownloadHint}），解压覆盖 ${resolvedBuildDir}（保留 data/ 与 node_modules/）后重启服务`
        if (supervisor === 'systemd_system' && supervisorUnit) {
            manualHint = `请下载 ${bundleDownloadHint} 解压覆盖 ${resolvedBuildDir}（保留 data/）后执行 sudo systemctl restart ${supervisorUnit}`
        } else if (supervisor === 'systemd_user' && supervisorUnit) {
            manualHint = `请下载 ${bundleDownloadHint} 解压覆盖 ${resolvedBuildDir}（保留 data/）后执行 systemctl --user restart ${supervisorUnit}`
        } else if (supervisor === 'pm2' && supervisorUnit) {
            manualHint = `请下载 ${bundleDownloadHint} 解压覆盖 ${resolvedBuildDir}（保留 data/）后执行 pm2 restart ${supervisorUnit}`
        }

        return baseResult('prebuilt_bundle', supervisor, {
            bridgeDir: resolvedBridgeDir,
            buildDir: resolvedBuildDir,
            supervisorUnit,
            canSelfUpdate,
            cantUpdateReason,
            manualUpdateHint: manualHint,
            repo: bundleRepo,
            canControlSupervisor,
            systemdRestartPolicy,
            systemdKillMode,
            systemdRunAvailable,
            pm2AppId,
        })
    }

    return baseResult('unknown', 'unknown', {
        canSelfUpdate: false,
        cantUpdateReason: '无法可靠识别当前 Bifröst 的部署方式，为确保服务安全已禁用一键更新',
        manualUpdateHint: '请按您的部署文档手动更新 Bifröst 后重启服务',
    })
}
