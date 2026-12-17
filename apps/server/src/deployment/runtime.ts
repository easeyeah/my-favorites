/**
 * D214 运行时部署装配：配置 + 固化身份 → 部署策略 + 权益服务 + 运营客户端。
 * 自建实现不持有运营客户端；云端实现要求完整运营配置，缺失即装配失败。
 */
import type { DeploymentKind } from '@mf/shared'
import type { Registry } from '../db/registry'
import { newId } from '../db/connection'
import type { DeploymentConfig } from './config'
import { ensureDeploymentIdentity, type ResolvedIdentity } from './identity'
import { createDeploymentPolicy, type DeploymentPolicy } from './policy'
import { CloudEntitlements, SelfhostedEntitlements, type CloudEntitlementsOptions, type EntitlementService, type OpsTransport } from './entitlements'
import { OpsClient } from './ops-client'

export interface RuntimeDeployment {
    kind: DeploymentKind
    instanceId: string
    config: DeploymentConfig
    policy: DeploymentPolicy
    entitlements: EntitlementService
    /** 仅云端：服务端作为调用方访问运营服务的传输（生产为 OpsClient） */
    ops?: OpsTransport
    /** 仅云端：校验运营服务入站内部调用的服务凭据 */
    serviceToken?: string
}

export interface RuntimeDeploymentOptions {
    opsClient?: OpsTransport
    cloudEntitlements?: Omit<CloudEntitlementsOptions, 'client'>
}

export function createRuntimeDeployment(
    config: DeploymentConfig,
    identity: ResolvedIdentity,
    registry: Registry,
    opts: RuntimeDeploymentOptions = {},
): RuntimeDeployment {
    const policy = createDeploymentPolicy(identity.kind, identity.instanceId)
    if (identity.kind === 'selfhosted') {
        return {
            kind: 'selfhosted',
            instanceId: identity.instanceId,
            config: { kind: 'selfhosted' },
            policy,
            entitlements: new SelfhostedEntitlements(),
        }
    }
    if (!config.ops) {
        throw new Error('cloud deployment requires MF_OPS_BASE_URL and MF_OPS_SERVICE_TOKEN')
    }
    const opsClient = opts.opsClient ?? new OpsClient({
        baseUrl: config.ops.baseUrl,
        instanceId: identity.instanceId,
        serviceToken: config.ops.serviceToken,
    })
    const entitlements = new CloudEntitlements(registry, identity.instanceId, {
        ...opts.cloudEntitlements,
        client: opsClient,
        ops: config.ops,
    })
    return {
        kind: 'cloud',
        instanceId: identity.instanceId,
        config: { kind: 'cloud', instanceId: identity.instanceId, ops: config.ops },
        policy,
        entitlements,
        ops: opsClient,
        serviceToken: config.ops.serviceToken,
    }
}

/** buildApp 缺省路径（既有测试/单进程自建）：按数据卷身份装配，未固化则固化 selfhosted */
export function resolveRuntimeDeployment(
    registry: Registry,
    existing: RuntimeDeployment | undefined,
    opts: { config?: DeploymentConfig; existingDataVolume?: boolean; runtime?: RuntimeDeploymentOptions } = {},
): RuntimeDeployment {
    if (existing) return existing
    const storedMode = registry.getSetting('deployment_mode')
    if (!storedMode) {
        const config: DeploymentConfig = opts.config ?? { kind: 'selfhosted' }
        const identity = ensureDeploymentIdentity(registry, config, {
            existingDataVolume: opts.existingDataVolume ?? false,
        })
        return createRuntimeDeployment(config, identity, registry, opts.runtime)
    }
    if (storedMode === 'cloud') {
        const config = opts.config
        if (!config || config.kind !== 'cloud' || !config.ops) {
            throw new Error(
                'deployment_identity_cloud_without_runtime: 数据卷已固化 cloud，但未提供运营配置/运行时装配',
            )
        }
        const identity = ensureDeploymentIdentity(registry, config, { existingDataVolume: true })
        return createRuntimeDeployment(config, identity, registry, opts.runtime)
    }
    const config: DeploymentConfig = { kind: 'selfhosted' }
    const identity = ensureDeploymentIdentity(registry, config, { existingDataVolume: true })
    return createRuntimeDeployment(config, identity, registry, opts.runtime)
}

export function selfhostedInstanceId(registry: Registry): string {
    return registry.getSetting('instance_id') ?? `selfhosted-${newId()}`
}
