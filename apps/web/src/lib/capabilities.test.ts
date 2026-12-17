import { describe, expect, it } from 'vitest'
import {
    cachedCapabilitiesIdentity,
    clearCapabilityCache,
    deriveAuthCapabilities,
    derivePreLoginCapabilities,
    rememberCapabilitiesIdentity,
} from './capabilities'
import type { AuthIdentity, HealthInfo } from './api/types'

const health: HealthInfo = {
    ok: true,
    form: 'self-hosted',
    version: '0.2.0',
    deployMode: 'unified',
    deployment: 'cloud',
    capabilities: { setup: false, register: true },
}

describe('D214 Web 能力解析与切换清缓存', () => {
    it('新服务按 deployment/capabilities 渲染；旧服务缺字段回退原登录字段并隐藏未知特权', () => {
        expect(derivePreLoginCapabilities(health)).toMatchObject({
            deployment: 'cloud',
            setup: false,
            register: true,
            legacy: false,
        })
        const legacyHealth: HealthInfo = {
            ok: true,
            form: 'self-hosted',
            version: '0.1.0',
            deployMode: 'unified',
            registrationOpen: true,
            setupRequired: false,
        }
        expect(derivePreLoginCapabilities(legacyHealth)).toMatchObject({
            deployment: 'selfhosted',
            register: true,
            legacy: true,
        })
        const legacyCloud: AuthIdentity = {
            userId: 'u1',
            username: 'u',
            displayName: null,
            role: 'admin',
            isAdmin: true,
            registrationOpen: true,
            deployMode: 'cloud',
        }
        const caps = deriveAuthCapabilities(legacyCloud)
        expect(caps.manageInstance).toBe(false)
        expect(caps.viewSubscription).toBe(false)
        expect(caps.officialAi).toBe(false)
    })

    it('能力缓存按服务地址 + 令牌隔离；切换实例或账号清空旧缓存', () => {
        const a = { serverUrl: 'https://cloud.example', token: 'tok-a' }
        const b = { serverUrl: 'https://cloud.example', token: 'tok-b' }
        const c = { serverUrl: 'https://nas.example', token: 'tok-a' }
        const me: AuthIdentity = {
            userId: 'u-a',
            username: 'alice',
            displayName: null,
            role: 'user',
            isAdmin: false,
            registrationOpen: true,
            deployMode: 'unified',
            deployment: 'cloud',
            capabilities: {
                manageInstance: false,
                viewSubscription: true,
                manageOwnAccount: true,
                exportOwnData: true,
                officialAi: true,
            },
        }
        rememberCapabilitiesIdentity(a, me)
        expect(cachedCapabilitiesIdentity(a)).toMatchObject({ userId: 'u-a' })
        // 换账号或换服务不命中旧缓存（不会串账号/串部署特权）
        expect(cachedCapabilitiesIdentity(b)).toBeNull()
        expect(cachedCapabilitiesIdentity(c)).toBeNull()
        clearCapabilityCache()
        expect(cachedCapabilitiesIdentity(a)).toBeNull()
    })
})
