/**
 * D214/D218 部署策略：把「这次部署能做哪些事」收口到单点。
 *  - selfhosted：仅引导初始化唯一账号；无注册、无实例管理面；不调用运营系统
 *  - cloud：自助注册多用户；无实例管理/首启提权面；身份能力含订阅视图
 */
import { defaultAuthCapabilities, type AuthCapabilities, type DeploymentKind } from '@mf/shared'
import type { Registry } from '../db/registry'

export interface DeploymentPolicy {
    readonly kind: DeploymentKind
    readonly instanceId: string
    readonly isCloud: boolean
    readonly isSelfhosted: boolean
    /** 公开自助注册是否可用：自建恒关；云端遵循注册开关 */
    registrationOpen(registry: Registry): boolean
    /** 实例管理面（D218：自建/云端恒 false） */
    canManageInstance(registry: Registry, userId: string): boolean
    /** 无用户名旧密码登录仅自建兼容 */
    legacyPasswordLoginAllowed(): boolean
    authCapabilities(registry: Registry, userId: string): AuthCapabilities
}

export function createDeploymentPolicy(kind: DeploymentKind, instanceId: string): DeploymentPolicy {
    const isCloud = kind === 'cloud'
    return {
        kind,
        instanceId,
        isCloud,
        isSelfhosted: !isCloud,
        registrationOpen(registry) {
            if (!isCloud) return false
            return registry.registrationOpen()
        },
        canManageInstance(_registry, _userId) {
            return false
        },
        legacyPasswordLoginAllowed() {
            return !isCloud
        },
        authCapabilities(_registry, _userId) {
            return defaultAuthCapabilities({
                manageInstance: false,
                viewSubscription: isCloud,
                officialAi: isCloud,
            })
        },
    }
}
