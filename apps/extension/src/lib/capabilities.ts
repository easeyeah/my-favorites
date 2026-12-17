/**
 * D214 扩展侧部署能力：按连接的服务解析/缓存；切换实例或账号清空旧能力缓存。
 * 旧服务缺 deployment/capabilities 时保留原连接/书签能力，隐藏未知特权。
 */
import type { AuthCapabilities, DeploymentKind, PreLoginCapabilities } from '@mf/shared'

export interface ServerHealthLike {
    deployment?: DeploymentKind
    deployMode?: string
    capabilities?: PreLoginCapabilities
    registrationOpen?: boolean
    setupRequired?: boolean
}

export interface AuthMeLike {
    deployment?: DeploymentKind
    deployMode?: string
    isAdmin?: boolean
    capabilities?: AuthCapabilities
}

export function deriveDeployment(info: ServerHealthLike | null | undefined): DeploymentKind {
    if (info?.deployment === 'cloud' || info?.deployment === 'selfhosted') return info.deployment
    if (info?.deployMode === 'cloud') return 'cloud'
    return 'selfhosted'
}

export function derivePreLoginCapabilities(info: ServerHealthLike | null | undefined): PreLoginCapabilities {
    if (!info) return { setup: false, register: false }
    if (info.capabilities) return { setup: info.capabilities.setup === true, register: info.capabilities.register === true }
    return { setup: info.setupRequired === true, register: info.registrationOpen !== false }
}

export function deriveAuthCapabilities(me: AuthMeLike | null | undefined): AuthCapabilities {
    const legacyCloud = me?.deployment === undefined && me?.deployMode === 'cloud'
    const deployment: DeploymentKind = me?.deployment ?? (legacyCloud ? 'cloud' : 'selfhosted')
    const fallback: AuthCapabilities = {
        manageInstance: false,
        viewSubscription: deployment === 'cloud' && me?.capabilities !== undefined,
        manageOwnAccount: true,
        exportOwnData: true,
        officialAi: deployment === 'cloud' && me?.capabilities !== undefined,
    }
    return me?.capabilities ? { ...fallback, ...me.capabilities } : fallback
}

export interface CachedServerCapabilities {
    serverUrl: string
    token: string
    deployment: DeploymentKind
    capabilities: AuthCapabilities
    legacy: boolean
}

const cache = new Map<string, CachedServerCapabilities>()

function keyOf(serverUrl: string, token: string): string {
    return `${serverUrl.replace(/\/+$/, '')}|${token}`
}

export function rememberServerCapabilities(
    serverUrl: string,
    token: string,
    deployment: DeploymentKind,
    me: AuthMeLike | null,
): CachedServerCapabilities {
    const entry: CachedServerCapabilities = {
        serverUrl: serverUrl.replace(/\/+$/, ''),
        token,
        deployment,
        capabilities: deriveAuthCapabilities(me),
        legacy: me?.deployment === undefined && me?.capabilities === undefined,
    }
    cache.set(keyOf(serverUrl, token), entry)
    return entry
}

export function cachedServerCapabilities(
    serverUrl: string,
    token: string,
): CachedServerCapabilities | null {
    return cache.get(keyOf(serverUrl, token)) ?? null
}

export function clearCapabilityCache(): void {
    cache.clear()
}
