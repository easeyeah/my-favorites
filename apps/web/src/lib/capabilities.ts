/**
 * D214 部署能力与缓存：按连接的服务渲染；切换实例或账号必须清空旧能力缓存。
 * 旧服务缺少 deployment/capabilities 字段时保留原登录与书签能力，隐藏未知特权。
 */
import type { AuthCapabilities, DeploymentKind, PreLoginCapabilities } from '@mf/shared'
import type { AdminConfig, AuthIdentity, HealthInfo } from './api/types'

export interface PreLoginView {
    deployment: DeploymentKind
    setup: boolean
    register: boolean
    /** 旧服务未声明 deployment（保留旧登录页形态） */
    legacy: boolean
}

export function derivePreLoginCapabilities(info: HealthInfo | null): PreLoginView {
    if (!info) return { deployment: 'selfhosted', setup: false, register: false, legacy: true }
    const legacy = info.deployment === undefined && info.capabilities === undefined
    const deployment: DeploymentKind =
        info.deployment ?? (info.deployMode === 'cloud' ? 'cloud' : 'selfhosted')
    const fallback: PreLoginCapabilities = {
        setup: info.setupRequired === true,
        register: info.registrationOpen !== false,
    }
    const caps = info.capabilities ?? fallback
    return { deployment, setup: caps.setup, register: caps.register, legacy }
}

export function deriveAuthCapabilities(me: AuthIdentity | null): AuthCapabilities {
    if (!me) {
        return {
            manageInstance: false,
            viewSubscription: false,
            manageOwnAccount: false,
            exportOwnData: false,
            officialAi: false,
        }
    }
    const deployment: DeploymentKind = me.deployment ?? (me.deployMode === 'cloud' ? 'cloud' : 'selfhosted')
    const fallback: AuthCapabilities = {
        // D218：实例管理面已拆除；旧服务缺字段也不再按 isAdmin 放开
        manageInstance: false,
        viewSubscription: deployment === 'cloud' && me.capabilities !== undefined,
        manageOwnAccount: true,
        exportOwnData: true,
        officialAi: deployment === 'cloud' && me.capabilities !== undefined,
    }
    return me.capabilities ? { ...fallback, ...me.capabilities } : fallback
}

export function deploymentOf(me: AuthIdentity | null, info: HealthInfo | null): DeploymentKind {
    if (me?.deployment) return me.deployment
    if (info?.deployment) return info.deployment
    if (me?.deployMode === 'cloud' || info?.deployMode === 'cloud') return 'cloud'
    return 'selfhosted'
}

// ---------- 内存能力缓存（按服务地址 + 账号令牌隔离） ----------
const healthCache = new Map<string, HealthInfo>()
const identityCache = new Map<string, AuthIdentity>()

function identityKey(cfg: Pick<AdminConfig, 'serverUrl' | 'token'>): string {
    return `${cfg.serverUrl.replace(/\/$/, '')}|${cfg.token}`
}

export function rememberCapabilitiesHealth(serverUrl: string, info: HealthInfo): void {
    healthCache.set(serverUrl.replace(/\/$/, ''), info)
}

export function cachedCapabilitiesHealth(serverUrl: string): HealthInfo | null {
    return healthCache.get(serverUrl.replace(/\/$/, '')) ?? null
}

export function rememberCapabilitiesIdentity(cfg: AdminConfig, me: AuthIdentity): void {
    identityCache.set(identityKey(cfg), me)
}

export function cachedCapabilitiesIdentity(cfg: AdminConfig): AuthIdentity | null {
    return identityCache.get(identityKey(cfg)) ?? null
}

export function clearCapabilityCache(): void {
    healthCache.clear()
    identityCache.clear()
}
