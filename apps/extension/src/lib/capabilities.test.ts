import { describe, expect, it } from 'vitest'
import {
    cachedServerCapabilities,
    clearCapabilityCache,
    deriveAuthCapabilities,
    deriveDeployment,
    derivePreLoginCapabilities,
    rememberServerCapabilities,
} from './capabilities'

describe('D214 扩展能力解析与切换清缓存', () => {
    it('新旧服务 healthz 都能判定部署形态与登录前能力', () => {
        expect(deriveDeployment({ deployment: 'cloud' })).toBe('cloud')
        expect(deriveDeployment({ deployMode: 'cloud' })).toBe('cloud')
        expect(deriveDeployment({ deployMode: 'unified' })).toBe('selfhosted')
        expect(derivePreLoginCapabilities({ deployment: 'selfhosted', capabilities: { setup: true, register: false } }))
            .toEqual({ setup: true, register: false })
        expect(derivePreLoginCapabilities({ registrationOpen: true, setupRequired: false })).toEqual({
            setup: false,
            register: true,
        })
    })

    it('旧服务缺 capabilities 隐藏未知特权；缓存按服务地址+令牌隔离并在切换时清空', () => {
        const legacy = deriveAuthCapabilities({ deployMode: 'cloud', isAdmin: true })
        expect(legacy.manageInstance).toBe(false)
        expect(legacy.viewSubscription).toBe(false)
        expect(legacy.officialAi).toBe(false)

        rememberServerCapabilities('https://a.example', 'tok-a', 'cloud', {
            deployment: 'cloud',
            isAdmin: false,
            capabilities: {
                manageInstance: false,
                viewSubscription: true,
                manageOwnAccount: true,
                exportOwnData: true,
                officialAi: true,
            },
        })
        expect(cachedServerCapabilities('https://a.example', 'tok-a')?.capabilities.viewSubscription).toBe(true)
        // 跨实例/账户不串能力
        expect(cachedServerCapabilities('https://b.example', 'tok-a')).toBeNull()
        expect(cachedServerCapabilities('https://a.example', 'tok-b')).toBeNull()
        clearCapabilityCache()
        expect(cachedServerCapabilities('https://a.example', 'tok-a')).toBeNull()
    })
})
