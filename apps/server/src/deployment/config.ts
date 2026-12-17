/**
 * D214 部署配置：启动时解析 MF_DEPLOYMENT（缺省 selfhosted，未知值拒绝启动）。
 * 官方云部署清单必须显式指定 cloud，并校验实例身份、受信运营服务地址与服务凭据；
 * 配置缺失/非法一律拒绝启动，不进入「半 cloud」状态。
 */
import type { DeploymentKind } from '@mf/shared'

export class DeploymentConfigError extends Error {
    constructor(
        public readonly code: string,
        message: string,
    ) {
        super(`${code}: ${message}`)
        this.name = 'DeploymentConfigError'
    }
}

export interface CloudOpsConfig {
    baseUrl: string
    serviceToken: string
}

export interface DeploymentConfig {
    kind: DeploymentKind
    /** 仅 cloud 必填；selfhosted 缺省由数据卷身份固化生成 */
    instanceId?: string
    ops?: CloudOpsConfig
}

function strictProduction(env: NodeJS.ProcessEnv): boolean {
    const v = (env.MF_ENV ?? '').trim().toLowerCase()
    return !['dev', 'test', 'development'].includes(v)
}

function nonEmpty(env: NodeJS.ProcessEnv, key: string): string {
    const value = (env[key] ?? '').trim()
    if (!value) {
        throw new DeploymentConfigError(`missing_${key.toLowerCase()}`, `cloud 部署必须配置 ${key}`)
    }
    return value
}

export function parseDeploymentConfig(env: NodeJS.ProcessEnv = process.env): DeploymentConfig {
    const rawKind = (env.MF_DEPLOYMENT ?? '').trim().toLowerCase()
    const kind: DeploymentKind = rawKind === '' ? 'selfhosted' : (rawKind as DeploymentKind)
    if (kind !== 'selfhosted' && kind !== 'cloud') {
        throw new DeploymentConfigError(
            'unknown_deployment_kind',
            `未知 MF_DEPLOYMENT=${rawKind}（仅支持 selfhosted / cloud）`,
        )
    }
    if (kind === 'selfhosted') {
        return { kind }
    }

    const instanceId = nonEmpty(env, 'MF_INSTANCE_ID')
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/.test(instanceId)) {
        throw new DeploymentConfigError(
            'invalid_instance_id',
            'MF_INSTANCE_ID 需为 3-128 位字母/数字/._:-，以字母或数字开头',
        )
    }
    const rawBase = nonEmpty(env, 'MF_OPS_BASE_URL')
    let parsed: URL
    try {
        parsed = new URL(rawBase)
    } catch {
        throw new DeploymentConfigError('invalid_ops_base_url', 'MF_OPS_BASE_URL 不是合法 URL')
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new DeploymentConfigError(
            'invalid_ops_base_url',
            'MF_OPS_BASE_URL 不能包含账号、查询参数或片段',
        )
    }
    if (strictProduction(env) && parsed.protocol !== 'https:') {
        throw new DeploymentConfigError('insecure_ops_base_url', '生产语义下 MF_OPS_BASE_URL 必须使用 https')
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new DeploymentConfigError('invalid_ops_base_url', 'MF_OPS_BASE_URL 仅支持 http/https')
    }
    const serviceToken = nonEmpty(env, 'MF_OPS_SERVICE_TOKEN')
    if (serviceToken.length < 16 || /\s/.test(serviceToken)) {
        throw new DeploymentConfigError(
            'invalid_ops_service_token',
            'MF_OPS_SERVICE_TOKEN 至少 16 字符且不能包含空白',
        )
    }
    return {
        kind: 'cloud',
        instanceId,
        ops: {
            baseUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`,
            serviceToken,
        },
    }
}
