/**
 * D214 实例身份域固化：数据卷一旦确定部署形态，不能靠改变量原地切换身份域。
 *  - 存量数据卷（无 deployment_mode 记录）按 selfhosted 处理；若以 cloud 启动则拒绝
 *  - 存量自建开放注册配置失效：registration_open 强制写 0，并在受限/实例审计留痕提示升级
 *  - cloud 身份以 MF_INSTANCE_ID 固化；更换实例身份拒绝启动
 */
import type { DeploymentKind } from '@mf/shared'
import type { Registry } from '../db/registry'
import { newId } from '../db/connection'
import { DeploymentConfigError, type DeploymentConfig } from './config'

export interface ResolvedIdentity {
    kind: DeploymentKind
    instanceId: string
    legacyVolume: boolean
}

const DEPLOYMENT_MODE_KEY = 'deployment_mode'
const INSTANCE_ID_KEY = 'instance_id'

function closeSelfhostedRegistration(registry: Registry, instanceId: string, legacy: boolean): void {
    const previous = registry.getSetting('registration_open')
    if (previous === '0') return
    registry.setSetting('registration_open', '0')
    if (legacy && previous === '1') {
        registry.audit(
            'deployment.registration_disabled',
            '升级到 D214：自建实例取消公开注册，旧开放注册配置已失效；现有账号与数据保留，由管理员在系统管理中添加账号',
            null,
            { scope: 'restricted', actorUserId: null, subjectUserId: null, instanceId },
        )
    }
}

export function ensureDeploymentIdentity(
    registry: Registry,
    config: DeploymentConfig,
    opts: { existingDataVolume: boolean },
): ResolvedIdentity {
    const storedMode = registry.getSetting(DEPLOYMENT_MODE_KEY)
    const storedInstance = registry.getSetting(INSTANCE_ID_KEY)

    if (!storedMode) {
        if (opts.existingDataVolume) {
            // 存量数据卷一律视为自建；cloud 启动配置属于原地切换身份域，必须拒绝
            if (config.kind !== 'selfhosted') {
                throw new DeploymentConfigError(
                    'existing_volume_selfhosted',
                    '现有数据卷属于自建部署，不能通过修改 MF_DEPLOYMENT 原地切换到官方云',
                )
            }
            const instanceId = storedInstance ?? `selfhosted-${newId()}`
            registry.setSetting(DEPLOYMENT_MODE_KEY, 'selfhosted')
            registry.setSetting(INSTANCE_ID_KEY, instanceId)
            closeSelfhostedRegistration(registry, instanceId, true)
            return { kind: 'selfhosted', instanceId, legacyVolume: true }
        }
        if (config.kind === 'cloud') {
            if (!config.instanceId) {
                throw new DeploymentConfigError('missing_mf_instance_id', 'cloud 部署必须显式指定实例身份')
            }
            const instanceId = config.instanceId
            registry.setSetting(DEPLOYMENT_MODE_KEY, 'cloud')
            registry.setSetting(INSTANCE_ID_KEY, instanceId)
            return { kind: 'cloud', instanceId, legacyVolume: false }
        }
        const instanceId = config.instanceId ?? `selfhosted-${newId()}`
        registry.setSetting(DEPLOYMENT_MODE_KEY, 'selfhosted')
        registry.setSetting(INSTANCE_ID_KEY, instanceId)
        closeSelfhostedRegistration(registry, instanceId, false)
        return { kind: 'selfhosted', instanceId, legacyVolume: false }
    }

    if (storedMode !== 'selfhosted' && storedMode !== 'cloud') {
        throw new DeploymentConfigError(
            'corrupt_deployment_identity',
            `数据卷内 deployment_mode=${storedMode} 非法，拒绝启动`,
        )
    }
    if (storedMode !== config.kind) {
        throw new DeploymentConfigError(
            'deployment_mode_mismatch',
            `数据卷已固化为 ${storedMode}，不能通过修改 MF_DEPLOYMENT 原地切换到 ${config.kind}`,
        )
    }
    if (storedMode === 'cloud') {
        if (!storedInstance || config.instanceId !== storedInstance) {
            throw new DeploymentConfigError(
                'instance_identity_mismatch',
                'MF_INSTANCE_ID 与数据卷固化的实例身份不一致，拒绝启动',
            )
        }
        return { kind: 'cloud', instanceId: storedInstance, legacyVolume: false }
    }
    const instanceId = storedInstance ?? `selfhosted-${newId()}`
    if (!storedInstance) registry.setSetting(INSTANCE_ID_KEY, instanceId)
    closeSelfhostedRegistration(registry, instanceId, false)
    return { kind: 'selfhosted', instanceId, legacyVolume: false }
}
