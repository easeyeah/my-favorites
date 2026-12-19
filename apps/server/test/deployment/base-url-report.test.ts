/** D245：云端上报基础网址；自建零上报；隐私与私密跳过；载荷不含用户与原始链接。 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import { MockOps } from './mock-ops'
import { resetBaseUrlReportForTests } from '../../src/services/base-url-report'
import { runAsUser } from '../../src/db/tenancy'

let env: TestEnv | undefined
afterEach(() => {
    resetBaseUrlReportForTests()
    env?.close()
    env?.cleanup()
    env = undefined
})

async function register(username: string) {
    const res = await env!.app.request('/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: 'cloud-pass-12345', label: 'device' }),
    })
    expect(res.status).toBe(201)
    return (await res.json()) as { token: string }
}

describe('D245 基础网址上报', () => {
    it('自建创建书签不上报', async () => {
        const ops = new MockOps()
        env = makeEnv(null, false, { opsClient: ops })
        const folder = env.store.inboxFolder() ?? env.store.createFolder('未整理', null)
        env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://example.com/a',
            urlCanonical: 'https://example.com/a',
            title: '示例',
        })
        await new Promise(r => setTimeout(r, 20))
        expect(ops.calls.filter(c => c.method === 'observeBaseUrl')).toHaveLength(0)
    })

    it('云端公开书签只上报 host 与基础网址', async () => {
        const ops = new MockOps()
        env = makeEnv(null, false, { deploymentKind: 'cloud', opsClient: ops })
        const { token } = await register('cloud-user')
        const created = await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: JSON.stringify({ url: 'https://example.com/docs/page?x=1', title: '文档页' }),
        })
        expect(created.status).toBe(201)
        await new Promise(r => setTimeout(r, 30))
        const reports = ops.calls.filter(c => c.method === 'observeBaseUrl')
        expect(reports).toHaveLength(1)
        expect(reports[0]!.arg).toEqual({
            protocolVersion: 1,
            host: 'example.com',
            baseUrl: 'https://example.com/',
        })
        expect(JSON.stringify(reports[0]!.arg)).not.toContain('docs/page')
        expect(JSON.stringify(reports[0]!.arg)).not.toContain('文档页')
    })

    it('隐私域名与私密书签不上报', async () => {
        const ops = new MockOps()
        env = makeEnv(null, false, { deploymentKind: 'cloud', opsClient: ops })
        const { token } = await register('cloud-priv')
        await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: JSON.stringify({ url: 'https://www.alipay.com/account', title: '支付' }),
        })
        const user = env.registry.findUserByUsername('cloud-priv')!
        runAsUser(user.id, () => {
            const folder = env!.store.inboxFolder() ?? env!.store.createFolder('未整理', null)
            env!.store.createBookmark({
                folderId: folder.id,
                urlRaw: 'https://private.example/secret',
                urlCanonical: 'https://private.example/secret',
                title: '私密',
                isPrivate: 1,
            })
        })
        await new Promise(r => setTimeout(r, 30))
        expect(ops.calls.filter(c => c.method === 'observeBaseUrl')).toHaveLength(0)
    })
})
