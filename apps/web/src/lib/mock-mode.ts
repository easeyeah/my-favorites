import type { HealthInfo } from './api/types'

/**
 * D139：演示模式判定与常量——生产 bundle 唯一允许静态包含的 mock 相关模块。
 * 此前 isMock 从 mock/db 出口，import 判定函数就把整个内存库种子拉进主 bundle；
 * 判定逻辑本身零依赖（location/localStorage/VITE_MOCK），独立成模块后
 * 重后端（db/router/simulator/root/tasks）全部经动态 import 懒加载（mock/backend.ts）。
 */
export const MOCK_KEY = 'mf-mock-demo'
const MOCK_VIEW_KEY = 'mf-mock-deployment'

export function isMock(): boolean {
    if (typeof location === 'undefined') return false
    const qs = new URLSearchParams(location.search)
    if (qs.has('mock')) {
        localStorage.setItem(MOCK_KEY, '1')
        localStorage.setItem(MOCK_VIEW_KEY, qs.get('mock') ?? '')
        return true
    }
    if (qs.has('nomock')) {
        localStorage.removeItem(MOCK_KEY)
        localStorage.removeItem(MOCK_VIEW_KEY)
        return false
    }
    return (
        localStorage.getItem(MOCK_KEY) === '1' ||
        (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_MOCK === '1'
    )
}

export function mockDeploymentView(): 'selfhosted' | 'cloud' | 'cloud-expired' {
    if (typeof location === 'undefined') return 'selfhosted'
    const mode = new URLSearchParams(location.search).get('mock') ?? localStorage.getItem(MOCK_VIEW_KEY)
    return mode === 'cloud' || mode === 'cloud-expired' ? mode : 'selfhosted'
}

export function mockServerInfo(): HealthInfo {
    const cloud = mockDeploymentView() !== 'selfhosted'
    return {
        ok: true,
        form: 'demo',
        version: '0.3.2-mock',
        deployMode: 'unified',
        deployment: cloud ? 'cloud' : 'selfhosted',
        registrationOpen: cloud,
        setupRequired: false,
        capabilities: { setup: false, register: cloud },
    }
}
