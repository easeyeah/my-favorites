/** D214/D218 审计分权：个人隔离；用户面无实例审计；运营员工 internal 仍可读实例/受限 */
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { OPS_HEADERS } from '@mf/shared'
import { fixturePassword, makeEnv, type TestEnv } from '../test-env'
import { MockOps, TESTS_INSTANCE_ID, TESTS_SERVICE_TOKEN } from './mock-ops'
import { signOpsRequest } from '../../src/deployment/ops-client'
import { provisionUser } from '../helpers/provision-user'

let env: TestEnv | undefined
afterEach(() => {
    env?.cleanup()
    env = undefined
})

function bearer(token: string): Record<string, string> {
    return { 'content-type': 'application/json', authorization: `Bearer ${token}` }
}

function signedOpsHeaders(method: string, path: string, body = ''): Record<string, string> {
    const timestamp = String(Date.now())
    const nonce = randomBytes(12).toString('hex')
    const signature = signOpsRequest({
        serviceToken: TESTS_SERVICE_TOKEN,
        method,
        path,
        timestamp,
        nonce,
        body,
    })
    return {
        [OPS_HEADERS.instanceId]: TESTS_INSTANCE_ID,
        [OPS_HEADERS.timestamp]: timestamp,
        [OPS_HEADERS.nonce]: nonce,
        [OPS_HEADERS.signature]: signature,
    }
}

async function login(app: TestEnv['app'], username: string, password: string): Promise<string> {
    const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password, label: 'audit-test' }),
    })
    expect(res.status).toBe(200)
    return ((await res.json()) as { token: string }).token
}

describe('D218 自建：个人审计隔离（无实例管理面）', () => {
    it('多账号个人记录互不可见；实例审计与系统管理 API 410', async () => {
        env = makeEnv(null, false, { adminPassword: fixturePassword('main') })
        const e = env
        const adminToken = await login(e.app, 'admin', fixturePassword('main'))
        await provisionUser(e, 'alice', fixturePassword('a'))
        await provisionUser(e, 'bob', fixturePassword('b'))
        const aliceToken = await login(e.app, 'alice', fixturePassword('a'))
        const bobToken = await login(e.app, 'bob', fixturePassword('b'))
        const aliceId = e.registry.findUserByUsername('alice')!.id
        const bobId = e.registry.findUserByUsername('bob')!.id

        const exp = await e.app.request('/api/v1/export/user', { headers: bearer(aliceToken) })
        expect(exp.status).toBe(200)

        expect((await e.app.request('/api/v1/admin/users/whatever/export', { headers: bearer(aliceToken) })).status).toBe(
            410,
        )
        expect(
            (await e.app.request(`/api/v1/admin/users/${aliceId}/export`, { headers: bearer(adminToken) })).status,
        ).toBe(410)
        expect((await e.app.request('/api/v1/admin/system', { headers: bearer(adminToken) })).status).toBe(410)

        const aliceAudit = (await (
            await e.app.request('/api/v1/audit?limit=100', { headers: bearer(aliceToken) })
        ).json()) as {
            events: Array<{ kind: string; scope: string; subjectUserId: string | null; eventId: string }>
            total: number
        }
        expect(aliceAudit.events.length).toBeGreaterThan(0)
        expect(aliceAudit.events.every(ev => ev.scope === 'personal' && ev.subjectUserId === aliceId)).toBe(true)
        expect(aliceAudit.events.some(ev => ev.kind === 'data.exported')).toBe(true)

        const bobAudit = (await (
            await e.app.request('/api/v1/audit?limit=100', { headers: bearer(bobToken) })
        ).json()) as { events: Array<{ eventId: string; subjectUserId: string | null }> }
        expect(bobAudit.events.every(ev => ev.subjectUserId === bobId)).toBe(true)
        const bobEventId = bobAudit.events[0]!.eventId
        expect(
            (await e.app.request(`/api/v1/audit/${encodeURIComponent(bobEventId)}`, { headers: bearer(aliceToken) }))
                .status,
        ).toBe(404)
        expect(
            (await e.app.request(`/api/v1/audit/${encodeURIComponent(bobEventId)}`, { headers: bearer(bobToken) })).status,
        ).toBe(200)

        expect((await e.app.request('/api/v1/audit?scope=instance', { headers: bearer(aliceToken) })).status).toBe(410)
        expect((await e.app.request('/api/v1/audit?scope=instance', { headers: bearer(adminToken) })).status).toBe(410)
        expect((await e.app.request('/api/v1/audit?scope=restricted', { headers: bearer(adminToken) })).status).toBe(410)

        const aliceEventId = aliceAudit.events[0]!.eventId
        expect(
            (await e.app.request(`/api/v1/audit/${encodeURIComponent(aliceEventId)}`, { headers: bearer(aliceToken) }))
                .status,
        ).toBe(200)
        expect((await e.app.request('/internal/v1/audit')).status).toBe(404)
    })
})

describe('D214 官方云：普通用户 vs 运营员工审计隔离与服务身份', () => {
    it('用户仅本人记录；无实例管理；运营员工凭签名只见实例/受限审计', async () => {
        env = makeEnv(null, false, { deploymentKind: 'cloud', opsClient: new MockOps() })
        const e = env
        const register = async (username: string, password: string) => {
            const res = await e.app.request('/auth/register', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ username, password, label: `dev-${username}` }),
            })
            expect(res.status).toBe(201)
            return ((await res.json()) as { token: string }).token
        }
        const aliceToken = await register('alice', 'cloud-pass-alice')
        const bobToken = await register('bob', 'cloud-pass-bob')
        const aliceId = e.registry.findUserByUsername('alice')!.id
        const bobId = e.registry.findUserByUsername('bob')!.id

        await e.app.request('/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'ghost', password: 'nope-nope-nope', label: 'x' }),
        })
        const legacyRes = e.registry.db
            .prepare("INSERT INTO audit_log (kind, detail, source, created_at) VALUES ('legacy.cloud','旧云记录',null,?)")
            .run(new Date().toISOString())
        const legacyId = Number(legacyRes.lastInsertRowid)

        const forgedMe = await e.app.request('/api/v1/auth/me', {
            headers: {
                ...bearer(aliceToken),
                'x-mf-capabilities': 'manageInstance=true',
            },
        })
        const me = (await forgedMe.json()) as { capabilities: Record<string, boolean> }
        expect(me.capabilities.manageInstance).toBe(false)
        expect(
            (await e.app.request('/api/v1/admin/system', { headers: bearer(aliceToken) })).status,
        ).toBe(403)

        const aliceAudit = (await (
            await e.app.request('/api/v1/audit?limit=100', { headers: bearer(aliceToken) })
        ).json()) as { events: Array<{ eventId: string; scope: string; subjectUserId: string | null }>; total: number }
        expect(aliceAudit.events.every(ev => ev.scope === 'personal' && ev.subjectUserId === aliceId)).toBe(true)
        expect((await e.app.request('/api/v1/audit?scope=instance', { headers: bearer(aliceToken) })).status).toBe(410)

        const bobAudit = (await (
            await e.app.request('/api/v1/audit?limit=100', { headers: bearer(bobToken) })
        ).json()) as { events: Array<{ eventId: string }> }
        expect(
            (await e.app.request(`/api/v1/audit/${encodeURIComponent(bobAudit.events[0]!.eventId)}`, {
                headers: bearer(aliceToken),
            })).status,
        ).toBe(404)

        const auditPath = '/internal/v1/audit?scope=all&limit=100'
        expect((await e.app.request('/internal/v1/audit?scope=all')).status).toBe(401)
        const opsListRes = await e.app.request(auditPath, { headers: signedOpsHeaders('GET', auditPath) })
        expect(opsListRes.status).toBe(200)
        const opsList = (await opsListRes.json()) as {
            events: Array<{ kind: string; scope: string }>
        }
        expect(opsList.events.every(ev => ev.scope === 'instance' || ev.scope === 'restricted')).toBe(true)
        expect(opsList.events.some(ev => ev.kind === 'legacy.cloud')).toBe(true)

        const legacyPath = `/internal/v1/audit/registry:${legacyId}`
        expect((await e.app.request(legacyPath, { headers: signedOpsHeaders('GET', legacyPath) })).status).toBe(200)

        const exportPath = `/api/v1/admin/users/${bobId}/export`
        expect((await e.app.request(exportPath, { headers: signedOpsHeaders('GET', exportPath) })).status).toBe(401)
        expect((await e.app.request('/internal/v1/audit?scope=all', { headers: bearer(aliceToken) })).status).toBe(401)
    })
})

it('个人审计超过单库 2000 行仍可翻到底，跨库同时间记录不重不漏', async () => {
    env = makeEnv(null, false, { adminPassword: fixturePassword('main') })
    const e = env
    await login(e.app, 'admin', fixturePassword('main'))
    await provisionUser(e, 'alice', fixturePassword('a'))
    const token = await login(e.app, 'alice', fixturePassword('a'))
    const uid = e.registry.findUserByUsername('alice')!.id
    const { runAsUser } = await import('../../src/db/tenancy')
    runAsUser(uid, () => {
        for (const [db, count] of [
            [e.store.db, 2013],
            [e.registry.db, 39],
        ] as const) {
            db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
                INSERT INTO audit_log(kind, created_at, scope, subject_user_id)
                SELECT 'deep', '2020-01-01T00:00:00.000Z', 'personal', ? FROM n`).run(count, uid)
        }
    })
    const ids: string[] = []
    let total = 0
    for (let page = 1; page <= 5; page++) {
        const res = await e.app.request('/api/v1/audit?limit=500&page=' + page, { headers: bearer(token) })
        const body = (await res.json()) as { total: number; events: { eventId: string }[] }
        total = body.total
        ids.push(...body.events.map(ev => ev.eventId))
    }
    expect(total).toBeGreaterThanOrEqual(2052)
    expect(ids.length).toBe(total)
    expect(new Set(ids).size).toBe(total)
})
