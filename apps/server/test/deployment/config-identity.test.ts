/** D214 部署配置解析、实例身份域固化与旧数据卷升级 */
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fixturePassword, makeEnv } from '../test-env'
import { hashPasswordSync } from '../../src/security/password'
import { parseDeploymentConfig, DeploymentConfigError } from '../../src/deployment/config'
import { ensureDeploymentIdentity } from '../../src/deployment/identity'

const cleanupDirs: string[] = []
afterEach(() => {
    for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tmpDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mf-d214-'))
    cleanupDirs.push(dir)
    return dir
}

describe('D214 启动配置解析（MF_DEPLOYMENT）', () => {
    it('缺省 selfhosted；未知值拒绝启动', () => {
        expect(parseDeploymentConfig({})).toEqual({ kind: 'selfhosted' })
        expect(parseDeploymentConfig({ MF_DEPLOYMENT: 'selfhosted' })).toEqual({ kind: 'selfhosted' })
        expect(() => parseDeploymentConfig({ MF_DEPLOYMENT: 'weird' })).toThrow(DeploymentConfigError)
        try {
            parseDeploymentConfig({ MF_DEPLOYMENT: 'weird' })
        } catch (err) {
            expect((err as DeploymentConfigError).code).toBe('unknown_deployment_kind')
        }
    })

    it('cloud 缺少实例身份/受信服务地址/凭据拒绝启动；生产语义拒绝明文 http', () => {
        const base = {
            MF_DEPLOYMENT: 'cloud',
            MF_INSTANCE_ID: 'cloud-instance-1',
            MF_OPS_BASE_URL: 'https://ops.internal.example',
            MF_OPS_SERVICE_TOKEN: 'service-token-123456',
            MF_ENV: 'production',
        }
        expect(parseDeploymentConfig(base)).toMatchObject({
            kind: 'cloud',
            instanceId: 'cloud-instance-1',
            ops: { baseUrl: 'https://ops.internal.example', serviceToken: 'service-token-123456' },
        })
        for (const key of ['MF_INSTANCE_ID', 'MF_OPS_BASE_URL', 'MF_OPS_SERVICE_TOKEN']) {
            const env = { ...base }
            delete (env as Record<string, string>)[key]
            expect(() => parseDeploymentConfig(env), key).toThrow(DeploymentConfigError)
        }
        expect(() =>
            parseDeploymentConfig({ ...base, MF_OPS_BASE_URL: 'http://ops.internal.example' }),
        ).toThrow(/insecure_ops_base_url/)
        // 开发语义允许回环 http，便于本地契约模拟
        expect(
            parseDeploymentConfig({ ...base, MF_ENV: 'test', MF_OPS_BASE_URL: 'http://127.0.0.1:4100' }),
        ).toMatchObject({ kind: 'cloud' })
        expect(() => parseDeploymentConfig({ ...base, MF_OPS_SERVICE_TOKEN: 'short' })).toThrow(
            /invalid_ops_service_token/,
        )
        expect(() => parseDeploymentConfig({ ...base, MF_INSTANCE_ID: 'bad id' })).toThrow(/invalid_instance_id/)
    })
})

describe('D214 数据卷身份域固化', () => {
    it('旧开放实例升级：按自建固化、旧开放注册失效并留痕、账号数据保留、不能原地切云', async () => {
        const dataDir = tmpDir()
        const first = makeEnv(null, false, { dataDir })
        first.registry.setSetting('registration_open', '1')
        const legacy = first.registry.createUser('legacy-user', hashPasswordSync(fixturePassword('a')), null, 'admin')
        first.registry.createToken(legacy.id, 'legacy-token')
        // 模拟 D214 之前的老数据卷：尚无 deployment_mode / instance_id 固化记录
        first.registry.db
            .prepare("DELETE FROM settings WHERE key IN ('deployment_mode','instance_id')")
            .run()
        first.close()

        const reopened = makeEnv(null, false, { dataDir, existingDataVolume: true })
        expect(reopened.deployment!.kind).toBe('selfhosted')
        expect(reopened.registry.getSetting('deployment_mode')).toBe('selfhosted')
        expect(reopened.registry.getSetting('registration_open')).toBe('0')
        expect(reopened.registry.findUserByUsername('legacy-user')).toMatchObject({ role: 'admin' })
        // 既有账号升级后可直接登录（密码/角色/数据不变）
        const login = await reopened.app.request('/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'legacy-user', password: fixturePassword('a') }),
        })
        expect(login.status).toBe(200)
        const legacyAudit = reopened.registry.listAudit(50).find(e => e.kind === 'deployment.registration_disabled')
        expect(legacyAudit).toMatchObject({ scope: 'restricted', actor_user_id: null, subject_user_id: null })
        // healthz 不再显示注册入口；直接调用公开注册被拒绝
        const health = (await (await reopened.app.request('/healthz')).json()) as {
            deployment: string
            capabilities: { register: boolean; setup: boolean }
        }
        expect(health.deployment).toBe('selfhosted')
        expect(health.capabilities).toEqual({ register: false, setup: false })
        const reg = await reopened.app.request('/auth/register', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'newcomer', password: 'valid-password-123' }),
        })
        expect(reg.status).toBe(403)
        reopened.close()

        // 同一数据卷以 cloud 启动 → 拒绝（不能靠改环境变量原地切换身份域）
        expect(() =>
            makeEnv(null, false, { dataDir, existingDataVolume: true, deploymentKind: 'cloud', instanceId: 'x' }),
        ).toThrow(/deployment_mode_mismatch|existing_volume_selfhosted/)
    })

    it('cloud 身份以实例 ID 固化；更换实例 ID 或改回自建拒绝启动', () => {
        const dataDir = tmpDir()
        const cloud = makeEnv(null, false, {
            dataDir,
            deploymentKind: 'cloud',
            instanceId: 'cloud-a',
            opsClient: { getEntitlement: async () => { throw new Error('unused') } } as never,
        })
        expect(cloud.registry.getSetting('deployment_mode')).toBe('cloud')
        expect(cloud.registry.getSetting('instance_id')).toBe('cloud-a')
        cloud.close()

        expect(() =>
            makeEnv(null, false, { dataDir, existingDataVolume: true, deploymentKind: 'cloud', instanceId: 'cloud-b' }),
        ).toThrow(/instance_identity_mismatch/)
        expect(() =>
            makeEnv(null, false, { dataDir, existingDataVolume: true, deploymentKind: 'selfhosted' }),
        ).toThrow(/deployment_mode_mismatch/)
        // 同实例身份重启可用
        const again = makeEnv(null, false, {
            dataDir,
            existingDataVolume: true,
            deploymentKind: 'cloud',
            instanceId: 'cloud-a',
        })
        expect(again.deployment!.kind).toBe('cloud')
        expect(again.deployment!.instanceId).toBe('cloud-a')
        again.close()
    })

    it('ensureDeploymentIdentity 单独校验新卷/存量卷', () => {
        const dir = tmpDir()
        const env = makeEnv(null, false, { dataDir: dir })
        try {
            expect(() =>
                ensureDeploymentIdentity(
                    env.registry,
                    { kind: 'cloud', instanceId: 'x', ops: { baseUrl: 'https://ops.example', serviceToken: 'token-123456789' } },
                    { existingDataVolume: false },
                ),
            ).toThrow(/deployment_mode_mismatch/)
        } finally {
            env.close()
        }
    })
})
