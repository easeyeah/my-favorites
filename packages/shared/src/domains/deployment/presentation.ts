import type { DeploymentKind } from './index'

export const DEPLOYMENT_PRESENTATION = {
    selfhosted: {
        label: '自部署',
        hosting: '书签和快照保存在你管理的服务器。',
        models: '使用自备模型或部署方配置的模型。未配置模型时使用规则整理。',
    },
    cloud: {
        label: '官方云',
        hosting: '书签和快照由官方云托管。',
        models: 'Pro 且托管有效期内可使用官方模型。也可配置自备模型。',
    },
} as const satisfies Record<DeploymentKind, { label: string; hosting: string; models: string }>

export function reportedDeployment(info?: { deployment?: unknown; deployMode?: unknown } | null): DeploymentKind | undefined {
    if (info?.deployment === 'cloud' || info?.deployment === 'selfhosted') return info.deployment
    if (info?.deployMode === 'cloud') return 'cloud'
    if (info?.deployMode === 'self') return 'selfhosted'
    return undefined
}

export function deploymentLabel(kind?: DeploymentKind): string {
    return kind ? DEPLOYMENT_PRESENTATION[kind].label : '书签服务'
}
