import { build } from 'esbuild'
import { execFileSync } from 'child_process'
import { readFileSync, writeFileSync, cpSync } from 'fs'

const pkg = JSON.parse(readFileSync('./package.json', 'utf-8'))
const external = Object.keys(pkg.dependencies || {}).filter((dep) => !dep.startsWith('@saltify/'))

const readGitInfo = () => {
    const tryGit = (args) => {
        try {
            return execFileSync('git', args, {
                encoding: 'utf-8',
                stdio: ['ignore', 'pipe', 'ignore'],
                timeout: 3000,
            }).trim()
        } catch {
            return ''
        }
    }
    const commitSha = tryGit(['rev-parse', 'HEAD'])
    const rawBranch = tryGit(['rev-parse', '--abbrev-ref', 'HEAD'])
    const branch = rawBranch && rawBranch !== 'HEAD' ? rawBranch : ''
    return {
        commitSha,
        shortSha: commitSha ? commitSha.slice(0, 7) : '',
        branch,
    }
}

await build({
    entryPoints: {
        index: 'index.ts',
        dbWorker: '../packages/storageProviders/DBWorkerEntry.ts',
    },
    bundle: true,
    platform: 'node',
    target: 'node20',
    outdir: 'build',
    external,
    sourcemap: true,
})

// 复制 static 目录和密钥生成脚本
cpSync('./static', './build/static', { recursive: true })
cpSync('./keygen.mjs', './build/keygen.mjs')

// 写入构建元数据供运行时更新检查与健康校验使用（无 .git 时优雅降级）
const gitInfo = readGitInfo()
const buildInfo = {
    commitSha: gitInfo.commitSha,
    shortSha: gitInfo.shortSha,
    branch: gitInfo.branch,
    buildTime: new Date().toISOString(),
    packageVersion: pkg.version || '',
    protocolVersion: pkg.protocolVersion || pkg.version || '',
}
writeFileSync('./build/build-info.json', JSON.stringify(buildInfo, null, 2))

// 生成精简的 package.json 用于安装 dependencies
const buildPkg = {
    name: pkg.name,
    version: pkg.version,
    scripts: {
        keygen: 'node keygen.mjs',
    },
    dependencies: pkg.dependencies,
}
writeFileSync('./build/package.json', JSON.stringify(buildPkg, null, 2))

console.log('Build complete!')
