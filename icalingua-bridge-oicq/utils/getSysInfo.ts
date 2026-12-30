import { version as pkgVersion } from '../package.json'
import os from 'os'
import { getClientsCount } from '../providers/socketIoProvider'

// package.json 的 name 需保持为 icalingua-bridge-oicq 以兼容 workspace 与 lockfile，
// 因此上报给客户端的服务端身份单独维护，并允许宿主环境覆写。
const DEFAULT_BRIDGE_NAME = 'Hikaria-Bifrost'

let bridgeName = DEFAULT_BRIDGE_NAME
let bridgeVersion = pkgVersion

export const getBridgeName = (): string => bridgeName
export const getBridgeVersion = (): string => bridgeVersion

export const setBridgeIdentity = (name: string, version?: string): void => {
    const trimmedName = name.trim()
    if (trimmedName) bridgeName = trimmedName
    if (version !== undefined) {
        const trimmedVersion = version.trim()
        if (trimmedVersion) bridgeVersion = trimmedVersion
    }
}

export const resetBridgeIdentity = (): void => {
    bridgeName = DEFAULT_BRIDGE_NAME
    bridgeVersion = pkgVersion
}
export default () => {
    const used = process.memoryUsage()
    const load = os.loadavg()
    return `${bridgeName} ${bridgeVersion}
Running on ${os.type()} ${os.hostname()} ${os.release()}
Resident Set Size ${Math.round((used.rss / 1024 / 1024) * 100) / 100}MB
Heap used ${Math.round((used.heapUsed / 1024 / 1024) * 100) / 100}MB
Load ${load.join(' ')}
Server Node ${process.versions.node}
${getClientsCount()} clients connected`
}
