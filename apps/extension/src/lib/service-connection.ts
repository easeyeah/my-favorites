import { deploymentLabel, reportedDeployment, type DeploymentKind } from '@mf/shared'
import { getConfig, saveConfig, type ExtensionConfig } from './api'
import { isBrowserWritePaused } from './browser-write-pause'
import { clearExtensionAnalyticsQueue } from './analytics'
import { clearCapabilityCache } from './capabilities'

// 两个回环候选各保留一次短探测机会，整次操作不超过 8 秒。
const PROBE_MS = 4000
/** 本机自部署默认地址。依据：开发与生产 compose 默认映射 3000 端口，扩展 DEFAULTS 也指向这里。 */
export const DEFAULT_SELFHOSTED_ORIGIN = 'http://127.0.0.1:3000'
export function serviceOrigin(input: string) {
    const raw = input.trim()
    if (!/^https?:\/\/[^\s/?#@\\]+\/?$/i.test(raw) || !URL.canParse(raw))
        throw new Error('请输入完整的 http:// 或 https:// 服务地址，不含账号、路径或参数。')
    return new URL(raw).origin
}
// 正式发行可设置同一个官方云入口。自部署开发构建保留手填地址。
export function officialCloudOrigin(): string {
    const url = import.meta.env.VITE_MF_OFFICIAL_CLOUD_URL?.trim()
    if (!url || !url.startsWith('https://')) return ''
    try {
        return serviceOrigin(url)
    } catch {
        return ''
    }
}

export async function probeService(input: string, expectedDeployment?: DeploymentKind) {
    const origin = serviceOrigin(input)
    const url = new URL(origin)
    const candidates = [origin]
    if (url.hostname === 'localhost') {
        url.hostname = '127.0.0.1'
        candidates.push(url.origin)
    }
    for (const address of candidates) {
        let deployment: DeploymentKind | undefined
        try {
            const response = await fetch(address + '/healthz', {
                credentials: 'omit',
                redirect: 'error',
                cache: 'no-store',
                signal: AbortSignal.timeout(PROBE_MS),
            })
            if (!response.ok) continue
            const info = await response.json()
            if (info?.ok !== true) continue
            deployment = reportedDeployment(info)
        } catch {
            continue
        }
        if (expectedDeployment && (deployment ?? 'selfhosted') !== expectedDeployment) {
            throw new Error(`此地址识别为${deploymentLabel(deployment)}，请核对地址或切换连接方式。`)
        }
        return {
            url: address,
            label: new URL(address).host,
            mode: deployment === 'cloud' ? ('cloud' as const) : ('self' as const),
            deployment: deployment ?? 'selfhosted' as const,
        }
    }
    throw new Error('无法连接，请检查服务地址、网络和服务运行状态。')
}

/** 探测本机默认自部署。找到则返回实际源，找不到返回空，不改当前连接。 */
export async function discoverLocalSelfhosted(): Promise<string> {
    for (const candidate of [DEFAULT_SELFHOSTED_ORIGIN, 'http://localhost:3000']) {
        try {
            return (await probeService(candidate, 'selfhosted')).url
        } catch {
            // 本机未启动或不是自部署时继续试下一个回环地址。
        }
    }
    return ''
}
async function unchanged(expected: ExtensionConfig) {
    if (await isBrowserWritePaused()) throw new Error('重导期间不能更改连接，请先在数据管理中处理重导任务。')
    const current = await getConfig()
    if (expected.serverUrl !== current.serverUrl || expected.token !== current.token)
        throw new Error('账号已变化，请重新打开插件。')
    return current
}
export async function selectService(expected: ExtensionConfig, input: string, expectedDeployment?: DeploymentKind) {
    const service = await probeService(input, expectedDeployment)
    const cfg = await unchanged(expected)
    const previous = cfg.servers ?? []
    const servers = previous.some(s => s.url === service.url)
        ? previous.map(s => s.url === service.url ? { ...service, label: s.label } : s)
        : [...previous, service]
    const tokens = { ...cfg.serverTokens }
    if (cfg.token) tokens[cfg.serverUrl] = cfg.token
    if (cfg.serverUrl !== service.url) await clearExtensionAnalyticsQueue()
    clearCapabilityCache()
    await saveConfig({
        servers,
        activeServer: service.url,
        resumeAccount: '',
        serverUrl: service.url,
        serverMode: service.mode,
        deployment: service.deployment,
        serverTokens: tokens,
        ...(cfg.serverUrl === service.url
            ? {}
            : { token: tokens[service.url] ?? '', accountName: '', favoritesSync: false }),
    })
}
export async function disconnectService(expected: ExtensionConfig, remove?: string, resumeAccount = '') {
    const cfg = await unchanged(expected)
    const address = remove ?? cfg.serverUrl
    const tokens = { ...cfg.serverTokens }
    const current = address === cfg.serverUrl
    const token = current ? cfg.token : tokens[address]
    delete tokens[address]
    const servers = remove ? (cfg.servers?.filter(s => s.url !== address) ?? []) : (cfg.servers ?? [])
    await saveConfig({
        servers,
        serverTokens: tokens,
        ...(current ? { token: '', accountName: '', favoritesSync: false, resumeAccount } : {}),
        ...(current && remove ? { serverUrl: '', activeServer: '' } : {}),
    })
    await clearExtensionAnalyticsQueue()
    clearCapabilityCache()
    if (!token) return true
    try {
        const res = await fetch(serviceOrigin(address) + '/api/v1/auth/logout', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + token },
            signal: AbortSignal.timeout(PROBE_MS),
            credentials: 'omit',
            redirect: 'error',
        })
        return res.ok || res.status === 401
    } catch {
        return false
    }
}
