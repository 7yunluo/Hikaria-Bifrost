import crypto from 'crypto'
import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import type { ServerUpdateCurrentInfo } from '@icalingua/types/ServerUpdate'
import { protocolVersion, version as pkgVersion } from '../../package.json'
import { getBridgeVersion } from '../../utils/getSysInfo'

export interface BuildMetadata {
    commitSha: string
    shortSha: string
    branch: string
    buildTime: string
    packageVersion: string
    protocolVersion: string
}

const BOOT_ID = crypto.randomUUID()
const PROCESS_STARTED_AT = Date.now()

let customBuildInfoDir: string | null = null
let cachedBuildInfo: BuildMetadata | null = null

export const getBootId = (): string => BOOT_ID
export const getProcessUptimeMs = (): number => Math.max(0, Date.now() - PROCESS_STARTED_AT)

export const setBuildInfoSearchDir = (dir: string | null): void => {
    customBuildInfoDir = dir?.trim() ? path.resolve(dir.trim()) : null
    cachedBuildInfo = null
}

export const resetBuildInfoCacheForTest = (): void => {
    cachedBuildInfo = null
}

const tryExecGit = (args: string[], cwd: string): string => {
    try {
        return execFileSync('git', args, {
            cwd,
            encoding: 'utf-8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 2000,
        }).trim()
    } catch {
        return ''
    }
}

export const readGitMetadataFromDir = (startDir: string): { commitSha: string; shortSha: string; branch: string } => {
    let dir = path.resolve(startDir)
    for (let depth = 0; depth < 6; depth++) {
        if (fs.existsSync(path.join(dir, '.git'))) {
            const commitSha = tryExecGit(['rev-parse', 'HEAD'], dir)
            const rawBranch = tryExecGit(['rev-parse', '--abbrev-ref', 'HEAD'], dir)
            const branch = rawBranch && rawBranch !== 'HEAD' ? rawBranch : ''
            return {
                commitSha,
                shortSha: commitSha ? commitSha.slice(0, 7) : '',
                branch,
            }
        }
        const parent = path.dirname(dir)
        if (parent === dir) break
        dir = parent
    }
    return { commitSha: '', shortSha: '', branch: '' }
}

const readBuildInfoFile = (): Partial<BuildMetadata> | null => {
    const baseDir = typeof __dirname === 'string' ? __dirname : ''
    const mainDir = typeof require !== 'undefined' && require.main?.path ? require.main.path : ''
    const candidates = [
        customBuildInfoDir ? path.join(customBuildInfoDir, 'build-info.json') : '',
        mainDir ? path.join(mainDir, 'build-info.json') : '',
        baseDir ? path.join(baseDir, 'build-info.json') : '',
        baseDir ? path.resolve(baseDir, '..', '..', 'build', 'build-info.json') : '',
        path.join(process.cwd(), 'build', 'build-info.json'),
        path.join(process.cwd(), 'build-info.json'),
    ].filter(Boolean)

    for (const filePath of candidates) {
        try {
            if (!fs.existsSync(filePath)) continue
            const raw = fs.readFileSync(filePath, 'utf-8')
            const parsed = JSON.parse(raw) as Partial<BuildMetadata>
            if (parsed && typeof parsed === 'object') {
                return parsed
            }
        } catch {
            // 忽略损坏的 build-info.json，尝试其他路径或回退 git
        }
    }
    return null
}

export const getBuildInfo = (): BuildMetadata => {
    if (cachedBuildInfo) return { ...cachedBuildInfo }

    const fileMeta = readBuildInfoFile()
    let commitSha = typeof fileMeta?.commitSha === 'string' ? fileMeta.commitSha.trim() : ''
    let branch = typeof fileMeta?.branch === 'string' ? fileMeta.branch.trim() : ''
    const buildTime = typeof fileMeta?.buildTime === 'string' ? fileMeta.buildTime.trim() : ''
    const packageVersion =
        (typeof fileMeta?.packageVersion === 'string' && fileMeta.packageVersion.trim()) ||
        getBridgeVersion() ||
        pkgVersion ||
        ''
    const resolvedProtocol =
        (typeof fileMeta?.protocolVersion === 'string' && fileMeta.protocolVersion.trim()) ||
        protocolVersion ||
        packageVersion

    if (!commitSha || !branch) {
        const searchStart =
            (typeof require !== 'undefined' && require.main?.path) ||
            (typeof __dirname === 'string' ? __dirname : '') ||
            process.cwd()
        const gitMeta = readGitMetadataFromDir(searchStart)
        if (!commitSha && gitMeta.commitSha) commitSha = gitMeta.commitSha
        if (!branch && gitMeta.branch) branch = gitMeta.branch
    }

    const shortSha =
        (typeof fileMeta?.shortSha === 'string' && fileMeta.shortSha.trim()) || (commitSha ? commitSha.slice(0, 7) : '')

    cachedBuildInfo = {
        commitSha,
        shortSha,
        branch,
        buildTime,
        packageVersion,
        protocolVersion: resolvedProtocol,
    }
    return { ...cachedBuildInfo }
}

export const getCurrentUpdateInfo = (): ServerUpdateCurrentInfo => {
    const meta = getBuildInfo()
    return {
        version: getBridgeVersion() || meta.packageVersion || pkgVersion || '',
        protocolVersion: meta.protocolVersion || protocolVersion || '',
        commitSha: meta.commitSha,
        shortSha: meta.shortSha,
        branch: meta.branch,
        buildTime: meta.buildTime,
        bootId: BOOT_ID,
    }
}
