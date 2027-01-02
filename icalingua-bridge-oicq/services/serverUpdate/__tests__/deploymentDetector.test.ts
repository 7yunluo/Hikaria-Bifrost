import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { detectDeployment, normalizeGithubRepo } from '../deploymentDetector'

test('normalizeGithubRepo handles shorthand, HTTPS, SSH, and invalid URLs', () => {
    assert.equal(normalizeGithubRepo('7yunluo/Hikaria-Bifrost'), '7yunluo/Hikaria-Bifrost')
    assert.equal(normalizeGithubRepo('https://github.com/7yunluo/Hikaria-Bifrost.git'), '7yunluo/Hikaria-Bifrost')
    assert.equal(normalizeGithubRepo('git@github.com:alice/my-bifrost.git'), 'alice/my-bifrost')
    assert.equal(normalizeGithubRepo(''), '7yunluo/Hikaria-Bifrost')
    assert.equal(normalizeGithubRepo('not-a-valid-url'), '7yunluo/Hikaria-Bifrost')
})

test('detects llbot_plugin via explicit mode, managedLogin, and dbWorker.cjs env', () => {
    const byExplicit = detectDeployment({ explicitMode: 'llbot_plugin' })
    assert.equal(byExplicit.info.mode, 'llbot_plugin')
    assert.equal(byExplicit.info.supervisor, 'llbot')
    assert.equal(byExplicit.info.canSelfUpdate, false)
    assert.ok(byExplicit.info.cantUpdateReason.includes('LuckyLilliaBot'))
    assert.ok(byExplicit.info.manualUpdateHint.includes('hikaria-bifrost-llbot-plugin-nightly.tgz'))

    const byManaged = detectDeployment({ managedLogin: true })
    assert.equal(byManaged.info.mode, 'llbot_plugin')
    assert.equal(byManaged.info.canSelfUpdate, false)

    const byWorkerEnv = detectDeployment({
        env: { ICALINGUA_DB_WORKER_PATH: '/opt/llbot/plugins/bifrost/lib/dbWorker.cjs' },
    })
    assert.equal(byWorkerEnv.info.mode, 'llbot_plugin')
    assert.equal(byWorkerEnv.info.canSelfUpdate, false)
})

test('detects dev_ts_node mode and blocks self-update', () => {
    const res = detectDeployment({
        mainFilename: '/srv/bifrost/icalingua-bridge-oicq/index.ts',
        cwd: '/srv/bifrost/icalingua-bridge-oicq',
        existsSync: () => false,
    })
    assert.equal(res.info.mode, 'dev_ts_node')
    assert.equal(res.info.canSelfUpdate, false)
    assert.ok(res.info.cantUpdateReason.includes('ts-node'))
})

test('detects docker container without git source as non-self-updatable', () => {
    const res = detectDeployment({
        platform: 'linux',
        mainFilename: '/app/build/index.js',
        cwd: '/app',
        isTsNode: false,
        env: {},
        existsSync: (p) => p === '/.dockerenv',
        readFileSync: () => '',
    })
    assert.equal(res.info.mode, 'docker')
    assert.equal(res.info.supervisor, 'docker')
    assert.equal(res.info.canSelfUpdate, false)
    assert.ok(res.info.manualUpdateHint.includes('docker compose'))

    const viaCgroup = detectDeployment({
        platform: 'linux',
        mainFilename: '/app/build/index.js',
        cwd: '/app',
        isTsNode: false,
        env: {},
        existsSync: () => false,
        readFileSync: (p) => (p === '/proc/1/cgroup' ? '0::/docker/abcdef123456' : ''),
    })
    assert.equal(viaCgroup.info.mode, 'docker')
    assert.equal(viaCgroup.info.canSelfUpdate, false)
})

test('detects git_source across standalone, pm2, systemd_user, systemd_system, launchd, screen, tmux with safety guards', () => {
    const root = path.resolve('/srv/bifrost')
    const bridgeDir = path.join(root, 'icalingua-bridge-oicq')
    const buildDir = path.join(bridgeDir, 'build')
    const repoFiles = new Set([
        path.join(root, '.git'),
        path.join(root, 'pnpm-workspace.yaml'),
        path.join(bridgeDir, 'build.mjs'),
        buildDir,
    ])
    const baseDeps = {
        platform: 'linux' as NodeJS.Platform,
        mainFilename: path.join(buildDir, 'index.js'),
        cwd: bridgeDir,
        isTsNode: false,
        existsSync: (p: string) => repoFiles.has(path.resolve(p)),
        readFileSync: () => '',
        accessWritable: () => true,
        execSync: (bin: string, args: string[]) => {
            if (bin === 'git' && args[0] === '--version') return { ok: true, stdout: 'git version 2.45.0' }
            if (bin === 'git' && args[0] === 'remote') {
                return { ok: true, stdout: 'https://github.com/7yunluo/Hikaria-Bifrost.git' }
            }
            if (bin === 'pnpm' && args[0] === '--version') return { ok: true, stdout: '10.34.4' }
            if (bin === 'pm2' && args[0] === '--version') return { ok: true, stdout: '5.4.0' }
            if (bin === 'systemd-run' && args[0] === '--version') return { ok: true, stdout: 'systemd 255' }
            return { ok: false, stdout: '' }
        },
    }

    // standalone
    const standalone = detectDeployment({ ...baseDeps, env: {} })
    assert.equal(standalone.info.mode, 'git_source')
    assert.equal(standalone.info.supervisor, 'standalone')
    assert.equal(standalone.info.canSelfUpdate, true)
    assert.equal(standalone.info.repo, '7yunluo/Hikaria-Bifrost')

    // pm2 controllable -> allowed
    const pm2 = detectDeployment({ ...baseDeps, env: { pm_id: '0', name: 'bifrost', PM2_HOME: '/root/.pm2' } })
    assert.equal(pm2.info.supervisor, 'pm2')
    assert.equal(pm2.info.supervisorUnit, 'bifrost')
    assert.equal(pm2.canControlSupervisor, true)
    assert.equal(pm2.info.canSelfUpdate, true)

    // pm2 without controllable pm2 binary -> blocked to prevent restart collision
    const pm2Uncontrolled = detectDeployment({
        ...baseDeps,
        env: { pm_id: '0', name: 'bifrost', PM2_HOME: '/root/.pm2' },
        execSync: (bin, args) => (bin === 'pm2' ? { ok: false, stdout: '' } : baseDeps.execSync(bin, args)),
    })
    assert.equal(pm2Uncontrolled.info.supervisor, 'pm2')
    assert.equal(pm2Uncontrolled.info.canSelfUpdate, false)
    assert.ok(pm2Uncontrolled.info.cantUpdateReason.includes('PM2'))

    // systemd_user (controllable + KillMode=control-group + systemd-run available) -> allowed
    const systemdUser = detectDeployment({
        ...baseDeps,
        uid: 1000,
        env: { INVOCATION_ID: 'abc', XDG_RUNTIME_DIR: '/run/user/1000' },
        readFileSync: (p) =>
            p === '/proc/self/cgroup'
                ? '0::/user.slice/user-1000.slice/user@1000.service/app.slice/bifrost.service'
                : '',
        execSync: (bin, args) => {
            if (bin === 'systemctl') {
                return { ok: true, stdout: 'Id=bifrost.service\nRestart=always\nCanStart=yes\nKillMode=control-group' }
            }
            return baseDeps.execSync(bin, args)
        },
    })
    assert.equal(systemdUser.info.supervisor, 'systemd_user')
    assert.equal(systemdUser.info.supervisorUnit, 'bifrost.service')
    assert.equal(systemdUser.canControlSupervisor, true)
    assert.equal(systemdUser.systemdKillMode, 'control-group')
    assert.equal(systemdUser.systemdRunAvailable, true)
    assert.equal(systemdUser.info.canSelfUpdate, true)

    // systemd_user with KillMode=control-group but missing systemd-run -> blocked safely!
    const systemdUserNoRun = detectDeployment({
        ...baseDeps,
        uid: 1000,
        env: { INVOCATION_ID: 'abc', XDG_RUNTIME_DIR: '/run/user/1000' },
        readFileSync: (p) =>
            p === '/proc/self/cgroup'
                ? '0::/user.slice/user-1000.slice/user@1000.service/app.slice/bifrost.service'
                : '',
        execSync: (bin, args) => {
            if (bin === 'systemctl') {
                return { ok: true, stdout: 'Id=bifrost.service\nRestart=always\nCanStart=yes\nKillMode=control-group' }
            }
            if (bin === 'systemd-run') return { ok: false, stdout: '' }
            return baseDeps.execSync(bin, args)
        },
    })
    assert.equal(systemdUserNoRun.info.canSelfUpdate, false)
    assert.ok(systemdUserNoRun.info.cantUpdateReason.includes('systemd-run'))

    // systemd_system non-root WITH XDG_RUNTIME_DIR set -> must stay systemd_system (NOT systemd_user) and be blocked!
    const systemdNonRootWithXdg = detectDeployment({
        ...baseDeps,
        uid: 1000,
        env: { INVOCATION_ID: 'abc', XDG_RUNTIME_DIR: '/run/user/1000' },
        readFileSync: (p) => (p === '/proc/self/cgroup' ? '0::/system.slice/bifrost.service' : ''),
        execSync: (bin, args) => {
            if (bin === 'systemctl') {
                return { ok: true, stdout: 'Id=bifrost.service\nRestart=always\nCanStart=yes\nKillMode=control-group' }
            }
            return baseDeps.execSync(bin, args)
        },
    })
    assert.equal(systemdNonRootWithXdg.info.supervisor, 'systemd_system')
    assert.equal(systemdNonRootWithXdg.canControlSupervisor, false)
    assert.equal(systemdNonRootWithXdg.info.canSelfUpdate, false)
    assert.ok(systemdNonRootWithXdg.info.manualUpdateHint.includes('sudo systemctl restart bifrost.service'))

    // systemd_system as root (uid=0) with systemd-run -> allowed
    const systemdRoot = detectDeployment({
        ...baseDeps,
        uid: 0,
        env: { INVOCATION_ID: 'abc' },
        readFileSync: (p) => (p === '/proc/self/cgroup' ? '0::/system.slice/bifrost.service' : ''),
        execSync: (bin, args) => {
            if (bin === 'systemctl') {
                return { ok: true, stdout: 'Id=bifrost.service\nRestart=always\nCanStart=yes\nKillMode=control-group' }
            }
            return baseDeps.execSync(bin, args)
        },
    })
    assert.equal(systemdRoot.info.supervisor, 'systemd_system')
    assert.equal(systemdRoot.canControlSupervisor, true)
    assert.equal(systemdRoot.info.canSelfUpdate, true)

    // screen & tmux
    const screen = detectDeployment({ ...baseDeps, env: { STY: '1234.bifrost' } })
    assert.equal(screen.info.supervisor, 'screen')
    assert.equal(screen.info.canSelfUpdate, true)

    const tmux = detectDeployment({ ...baseDeps, env: { TMUX: '/tmp/tmux-1000/default,123,0' } })
    assert.equal(tmux.info.supervisor, 'tmux')
    assert.equal(tmux.info.canSelfUpdate, true)

    // launchd on macOS -> blocked safely (uncontrolled supervisor)
    const launchd = detectDeployment({
        ...baseDeps,
        platform: 'darwin',
        ppid: 1,
        env: { XPC_SERVICE_NAME: 'im.yunluo7.bifrost' },
    })
    assert.equal(launchd.info.supervisor, 'launchd')
    assert.equal(launchd.info.canSelfUpdate, false)

    // macOS normal terminal with XPC_SERVICE_NAME=0 and ppid!=1 -> standalone (NOT launchd)
    const macTerminal = detectDeployment({
        ...baseDeps,
        platform: 'darwin',
        ppid: 4321,
        env: { XPC_SERVICE_NAME: '0' },
    })
    assert.equal(macTerminal.info.supervisor, 'standalone')
    assert.equal(macTerminal.info.canSelfUpdate, true)

    // allowRemoteApply: false blocks apply
    const disabled = detectDeployment({ ...baseDeps, env: {}, allowRemoteApply: false })
    assert.equal(disabled.info.canSelfUpdate, false)
    assert.ok(disabled.info.cantUpdateReason.includes('allowRemoteApply'))

    // missing pnpm blocks apply
    const noPnpm = detectDeployment({
        ...baseDeps,
        env: {},
        execSync: (bin, args) => (bin === 'pnpm' ? { ok: false, stdout: '' } : baseDeps.execSync(bin, args)),
    })
    assert.equal(noPnpm.info.canSelfUpdate, false)
    assert.ok(noPnpm.info.cantUpdateReason.includes('pnpm'))
})

test('detects prebuilt_bundle with full writability and supervisor safety rules, and unknown cleanly', () => {
    const prebuiltRoot = path.resolve('/opt/bifrost')
    const prebuiltDir = path.join(prebuiltRoot, 'build')
    const dataDir = path.join(prebuiltRoot, 'data')
    const prebuiltFiles = new Set([
        prebuiltDir,
        dataDir,
        path.join(prebuiltDir, 'index.js'),
        path.join(prebuiltDir, 'package.json'),
    ])
    const basePrebuiltDeps = {
        platform: 'linux' as NodeJS.Platform,
        mainFilename: path.join(prebuiltDir, 'index.js'),
        cwd: prebuiltRoot,
        dataDir,
        isTsNode: false,
        existsSync: (p: string) => prebuiltFiles.has(path.resolve(p)),
        readFileSync: () => '',
        accessWritable: () => true,
        execSync: (bin: string, args: string[]) => {
            if (bin === 'pm2' && args[0] === '--version') return { ok: true, stdout: '5.4.0' }
            if (bin === 'systemd-run' && args[0] === '--version') return { ok: true, stdout: 'systemd 255' }
            return { ok: false, stdout: '' }
        },
    }

    // standalone + writable build/ and data/ -> allowed!
    const standalone = detectDeployment({ ...basePrebuiltDeps, env: {} })
    assert.equal(standalone.info.mode, 'prebuilt_bundle')
    assert.equal(standalone.info.supervisor, 'standalone')
    assert.equal(standalone.info.canSelfUpdate, true)
    assert.equal(standalone.buildDir, prebuiltDir)
    assert.ok(standalone.info.manualUpdateHint.includes('hikaria-bifrost-nightly-build.tar.gz'))

    // controllable systemd_user + systemd-run -> allowed!
    const systemdUser = detectDeployment({
        ...basePrebuiltDeps,
        uid: 1000,
        env: { INVOCATION_ID: 'abc', XDG_RUNTIME_DIR: '/run/user/1000' },
        readFileSync: (p) =>
            p === '/proc/self/cgroup'
                ? '0::/user.slice/user-1000.slice/user@1000.service/app.slice/bifrost.service'
                : '',
        execSync: (bin, args) => {
            if (bin === 'systemctl') {
                return { ok: true, stdout: 'Id=bifrost.service\nRestart=always\nCanStart=yes\nKillMode=control-group' }
            }
            return basePrebuiltDeps.execSync(bin, args)
        },
    })
    assert.equal(systemdUser.info.mode, 'prebuilt_bundle')
    assert.equal(systemdUser.info.supervisor, 'systemd_user')
    assert.equal(systemdUser.canControlSupervisor, true)
    assert.equal(systemdUser.info.canSelfUpdate, true)

    // systemd_user KillMode=control-group without systemd-run -> blocked!
    const systemdNoRun = detectDeployment({
        ...basePrebuiltDeps,
        uid: 1000,
        env: { INVOCATION_ID: 'abc', XDG_RUNTIME_DIR: '/run/user/1000' },
        readFileSync: (p) =>
            p === '/proc/self/cgroup'
                ? '0::/user.slice/user-1000.slice/user@1000.service/app.slice/bifrost.service'
                : '',
        execSync: (bin, args) => {
            if (bin === 'systemctl') {
                return { ok: true, stdout: 'Id=bifrost.service\nRestart=always\nCanStart=yes\nKillMode=control-group' }
            }
            if (bin === 'systemd-run') return { ok: false, stdout: '' }
            return basePrebuiltDeps.execSync(bin, args)
        },
    })
    assert.equal(systemdNoRun.info.canSelfUpdate, false)
    assert.ok(systemdNoRun.info.cantUpdateReason.includes('systemd-run'))

    // systemd_system as root (uid=0) with systemd-run -> allowed; non-root -> blocked
    const systemdRoot = detectDeployment({
        ...basePrebuiltDeps,
        uid: 0,
        env: { INVOCATION_ID: 'abc' },
        readFileSync: (p) => (p === '/proc/self/cgroup' ? '0::/system.slice/bifrost.service' : ''),
        execSync: (bin, args) => {
            if (bin === 'systemctl') {
                return { ok: true, stdout: 'Id=bifrost.service\nRestart=always\nCanStart=yes\nKillMode=control-group' }
            }
            return basePrebuiltDeps.execSync(bin, args)
        },
    })
    assert.equal(systemdRoot.info.supervisor, 'systemd_system')
    assert.equal(systemdRoot.info.canSelfUpdate, true)

    const systemdNonRoot = detectDeployment({
        ...basePrebuiltDeps,
        uid: 1000,
        env: { INVOCATION_ID: 'abc' },
        readFileSync: (p) => (p === '/proc/self/cgroup' ? '0::/system.slice/bifrost.service' : ''),
        execSync: (bin, args) => {
            if (bin === 'systemctl') {
                return { ok: true, stdout: 'Id=bifrost.service\nRestart=always\nCanStart=yes\nKillMode=control-group' }
            }
            return basePrebuiltDeps.execSync(bin, args)
        },
    })
    assert.equal(systemdNonRoot.info.canSelfUpdate, false)

    // controllable pm2 -> allowed; missing pm2 -> blocked
    const pm2 = detectDeployment({ ...basePrebuiltDeps, env: { pm_id: '0', name: 'bifrost', PM2_HOME: '/root/.pm2' } })
    assert.equal(pm2.info.supervisor, 'pm2')
    assert.equal(pm2.info.canSelfUpdate, true)

    const pm2Uncontrolled = detectDeployment({
        ...basePrebuiltDeps,
        env: { pm_id: '0', name: 'bifrost', PM2_HOME: '/root/.pm2' },
        execSync: () => ({ ok: false, stdout: '' }),
    })
    assert.equal(pm2Uncontrolled.info.canSelfUpdate, false)

    // build/ not writable -> blocked
    const readOnlyBuild = detectDeployment({
        ...basePrebuiltDeps,
        env: {},
        accessWritable: (p) => path.resolve(p) !== prebuiltDir,
    })
    assert.equal(readOnlyBuild.info.canSelfUpdate, false)
    assert.ok(readOnlyBuild.info.cantUpdateReason.includes('构建目录'))

    // data/ not writable -> blocked
    const readOnlyData = detectDeployment({
        ...basePrebuiltDeps,
        env: {},
        accessWritable: (p) => path.resolve(p) !== dataDir,
    })
    assert.equal(readOnlyData.info.canSelfUpdate, false)
    assert.ok(readOnlyData.info.cantUpdateReason.includes('数据目录'))

    // allowRemoteApply: false -> blocked
    const disabled = detectDeployment({ ...basePrebuiltDeps, env: {}, allowRemoteApply: false })
    assert.equal(disabled.info.canSelfUpdate, false)
    assert.ok(disabled.info.cantUpdateReason.includes('allowRemoteApply'))

    // unknown remains non-updatable
    const unknown = detectDeployment({
        platform: 'linux',
        mainFilename: '/tmp/something.js',
        cwd: '/tmp',
        isTsNode: false,
        env: {},
        existsSync: () => false,
        readFileSync: () => '',
    })
    assert.equal(unknown.info.mode, 'unknown')
    assert.equal(unknown.info.canSelfUpdate, false)
})
