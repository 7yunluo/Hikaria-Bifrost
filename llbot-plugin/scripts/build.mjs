import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { cp, mkdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')
const repoRoot = path.resolve(pluginRoot, '..')
const bridgeRoot = path.join(repoRoot, 'icalingua-bridge-oicq')
const storageRoot = path.join(repoRoot, 'packages', 'storageProviders')
const outDir = path.join(pluginRoot, 'lib')

const require = createRequire(import.meta.url)
const { build } = require(path.join(repoRoot, 'node_modules', 'esbuild'))

const hostExternals = [
  'cordis',
  'cosmokit',
  'schemastery',
  '@luckylillia-dev/plugin-sdk',
  '@luckylillia-dev/plugin-sdk/*',
  '@luckylillia-dev/plugin-nt-protocol/*',
  'node:sqlite',
]

const throwStubModules = new Set([
  'better-sqlite3',
  'sqlite3',
  'oracledb',
  'tedious',
  'mysql2',
  'pg-native',
  'pg-query-stream',
  'ibm_db',
  'snowflake-sdk',
  'cockroachdb',
  'bufferutil',
  'utf-8-validate',
  'kerberos',
  '@mongodb-js/zstd',
  'snappy',
  'snappy/package.json',
  'aws4',
  'mongodb-client-encryption',
  'bson-ext',
])

const createStubAndAliasPlugin = () => ({
  name: 'llbot-plugin-stubs',
  setup(b) {
    // 兼容 @icalingua/types / @icalingua/storage-providers 源码路径解析
    b.onResolve({ filter: /^@icalingua\/storage-providers\// }, (args) => {
      const sub = args.path.slice('@icalingua/storage-providers/'.length)
      return { path: path.join(storageRoot, `${sub}.ts`) }
    })
    b.onResolve({ filter: /^@icalingua\/types\// }, (args) => {
      const sub = args.path.slice('@icalingua/types/'.length)
      const tsPath = path.join(repoRoot, 'packages', 'types', `${sub}.ts`)
      return { path: existsSync(tsPath) ? tsPath : path.join(repoRoot, 'packages', 'types', `${sub}.d.ts`) }
    })
    b.onResolve({ filter: /.*/ }, (args) => {
      if (throwStubModules.has(args.path)) {
        return { path: args.path, namespace: 'stub-throw' }
      }
      if (args.path === 'oicq-icalingua-plus-plus' || args.path.startsWith('oicq-icalingua-plus-plus/')) {
        return { path: args.path, namespace: 'stub-empty' }
      }
      return null
    })
    // 可选原生加速模块（如 ws 的 bufferutil/utf-8-validate）必须抛错才能触发库自身的 try/catch 纯 JS 回退
    b.onLoad({ filter: /.*/, namespace: 'stub-throw' }, (args) => ({
      contents: `const e = new Error("Module not bundled: ${args.path}"); e.code = 'MODULE_NOT_FOUND'; throw e;`,
      loader: 'js',
    }))
    b.onLoad({ filter: /.*/, namespace: 'stub-empty' }, () => ({
      contents: 'module.exports = {};',
      loader: 'js',
    }))
  },
})

const assertMetafileClean = (label, metafile) => {
  const inputs = Object.keys(metafile.inputs)
  const forbidden = inputs.filter((file) =>
    /(?:@luckylillia-dev[/\\]plugin-nt-protocol|lucky-lillia-plugin-ntqq-protocol)(?:[/\\]|$)/.test(file)
    || /node_modules[/\\]better-sqlite3[/\\]/.test(file)
    || /node_modules[/\\]oicq-icalingua-plus-plus[/\\]/.test(file),
  )
  if (forbidden.length > 0) {
    throw new Error(`[${label}] 检测到禁止打入插件包的依赖:\n${forbidden.join('\n')}`)
  }
}

await rm(outDir, { recursive: true, force: true })
await mkdir(outDir, { recursive: true })

const backendResult = await build({
  entryPoints: [path.join(pluginRoot, 'src', 'index.ts')],
  outfile: path.join(outDir, 'index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  metafile: true,
  external: hostExternals,
  nodePaths: [path.join(repoRoot, 'node_modules')],
  plugins: [createStubAndAliasPlugin()],
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
})
assertMetafileClean('backend', backendResult.metafile)

const workerResult = await build({
  entryPoints: [path.join(storageRoot, 'DBWorkerEntry.ts')],
  outfile: path.join(outDir, 'dbWorker.cjs'),
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  metafile: true,
  external: ['node:sqlite'],
  nodePaths: [path.join(repoRoot, 'node_modules')],
  plugins: [createStubAndAliasPlugin()],
})
assertMetafileClean('dbWorker', workerResult.metafile)

await build({
  entryPoints: [path.join(pluginRoot, 'src', 'client', 'index.tsx')],
  outfile: path.join(outDir, 'client', 'index.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  external: ['react', 'react/*', '@luckylillia-dev/plugin-sdk/webui'],
})

await cp(path.join(bridgeRoot, 'static'), path.join(outDir, 'static'), { recursive: true })

const readGitInfo = () => {
  const tryGit = (args) => {
    try {
      return execFileSync('git', args, {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      }).trim()
    } catch {
      return ''
    }
  }
  const commitSha = tryGit(['rev-parse', 'HEAD'])
  const rawBranch = tryGit(['rev-parse', '--abbrev-ref', 'HEAD'])
  return {
    commitSha,
    shortSha: commitSha ? commitSha.slice(0, 7) : '',
    branch: rawBranch && rawBranch !== 'HEAD' ? rawBranch : '',
  }
}

const bridgePkg = JSON.parse(readFileSync(path.join(bridgeRoot, 'package.json'), 'utf8'))
const pluginPkg = JSON.parse(readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'))
const gitInfo = readGitInfo()
writeFileSync(
  path.join(outDir, 'build-info.json'),
  JSON.stringify(
    {
      commitSha: gitInfo.commitSha,
      shortSha: gitInfo.shortSha,
      branch: gitInfo.branch,
      buildTime: new Date().toISOString(),
      packageVersion: pluginPkg.version || bridgePkg.version || '',
      protocolVersion: bridgePkg.protocolVersion || bridgePkg.version || '',
    },
    null,
    2,
  ),
)

for (const rel of ['index.js', 'dbWorker.cjs', 'client/index.js', 'build-info.json', 'static/file-manager']) {
  const s = await stat(path.join(outDir, rel))
  console.log(`✓ ${rel} (${s.isDirectory() ? 'dir' : `${Math.round(s.size / 1024)} KiB`})`)
}
console.log('llbot-plugin build complete!')
