/** D217：云端分析聚合上报运营端——可推送、幂等、视图口径与 buildAnalyticsReport 一致。 */
import { afterEach, describe, expect, it } from 'vitest'
import { ANALYTICS_VIEWS, OPS_PROTOCOL_VERSION } from '@mf/shared'
import { makeEnv, type TestEnv } from '../test-env'
import { MockOps, TESTS_INSTANCE_ID, TESTS_SERVICE_TOKEN } from '../deployment/mock-ops'
import { configureAnalyticsRuntime } from '../../src/services/analytics'
import { buildOpsAnalyticsRollupPayload, pushAnalyticsRollupToOps } from '../../src/services/analytics-ops-push'
import { buildAnalyticsReport } from '../../src/services/analytics-report'
import { OpsClient } from '../../src/deployment/ops-client'
import { startMockOpsServer } from '../deployment/mock-ops-http'
import { runAsUser } from '../../src/db/tenancy'

let env: TestEnv
afterEach(() => env?.cleanup())

describe('D217 analytics → ops rollup', () => {
    it('无授权账号时跳过推送；有授权时 MockOps 收到与报表一致的视图', async () => {
        const ops = new MockOps()
        env = makeEnv(null, false, {
            deploymentKind: 'cloud',
            opsClient: ops,
            adminPassword: 'd217-ops-push-pass-01',
        })
        configureAnalyticsRuntime({ cloud: true })
        const instanceId = env.deployment!.instanceId

        const skipped = await pushAnalyticsRollupToOps({
            store: env.store,
            registry: env.registry,
            dataDir: env.dataDir,
            instanceId,
            ops,
            toDay: '2026-12-16',
            windowDays: 7,
            nowIso: '2026-12-16T12:00:00.000Z',
        })
        expect(skipped.skipped).toBe(true)
        expect(skipped.reason).toBe('no_authorized_accounts')

        for (let i = 0; i < 10; i++) {
            const user = env.registry.createUser(`d217u${i}`, 'hash', null, 'user')
            env.userDbs.dbFor(user.id)
            runAsUser(user.id, () => {
                env.store.setAnalyticsConsent(true)
                env.store.insertAnalyticsEvent({
                    eventId: `imp_${i}_d217`,
                    schemaVersion: 1,
                    name: 'import_completed',
                    occurredAt: '2026-12-16T10:00:00.000Z',
                    surface: 'extension',
                    appVersion: '0.2.0',
                    source: 'client',
                    props: { ok: true, imported: '10_99', importId: `imp${i}`, durationMs: 1200 },
                })
                env.store.insertAnalyticsEvent({
                    eventId: `res_${i}_d217`,
                    schemaVersion: 1,
                    name: 'result_viewed',
                    occurredAt: '2026-12-16T10:00:30.000Z',
                    surface: 'extension',
                    appVersion: '0.2.0',
                    source: 'client',
                    props: {
                        importId: `imp${i}`,
                        organized: true,
                        visible: true,
                        elapsedMs: 500,
                        stage: 'result',
                        first: true,
                        imported: true,
                    },
                })
            })
        }

        const pushed = await pushAnalyticsRollupToOps({
            store: env.store,
            registry: env.registry,
            dataDir: env.dataDir,
            instanceId,
            ops,
            toDay: '2026-12-16',
            windowDays: 7,
            nowIso: '2026-12-16T12:00:00.000Z',
        })
        expect(pushed.skipped).toBe(false)
        expect(pushed.ack?.ok).toBe(true)
        expect(pushed.ack?.rollupId).toBe(pushed.payload!.rollupId)
        expect(ops.rollups.size).toBe(1)
        expect(pushed.payload!.protocolVersion).toBe(OPS_PROTOCOL_VERSION)
        expect(pushed.payload!.authorizedAccounts).toBe(10)
        expect(pushed.payload!.categoriesIncluded).toContain('product_usage')
        expect(pushed.payload!.views.cost).toBeUndefined()

        for (const view of ANALYTICS_VIEWS.filter(v => v !== 'cost')) {
            expect(pushed.payload!.views[view]).toBeDefined()
            const report = await buildAnalyticsReport(
                { store: env.store, registry: env.registry, dataDir: env.dataDir },
                {
                    view,
                    scope: 'instance',
                    from: pushed.payload!.from,
                    to: pushed.payload!.to,
                    compare: 'previous',
                    nowIso: '2026-12-16T12:00:00.000Z',
                },
            )
            expect(pushed.payload!.views[view]!.cards).toEqual(report.cards)
            expect(pushed.payload!.views[view]!.suppressed).toEqual(report.suppressed)
        }

        const firstUse = pushed.payload!.views.first_use!
        const achieve = firstUse.cards.find(c => c.id === 'onboarding_60s')
        expect(achieve, `cards=${JSON.stringify(firstUse.cards.map(c => c.id))}`).toBeTruthy()
        expect(achieve!.denominator).toBe(10)
        expect(achieve!.numerator).toBe(10)
        expect(achieve!.rate).toBe(1)

        const again = await pushAnalyticsRollupToOps({
            store: env.store,
            registry: env.registry,
            dataDir: env.dataDir,
            instanceId,
            ops,
            toDay: '2026-12-16',
            windowDays: 7,
            nowIso: '2026-12-16T12:00:00.000Z',
        })
        expect(again.ack?.duplicate).toBe(true)
        expect(ops.rollups.size).toBe(1)
    })

    it('OpsClient HTTP 签名路径可上报到 mock 服务', async () => {
        const mock = await startMockOpsServer()
        env = makeEnv(null, false, {
            deploymentKind: 'cloud',
            opsClient: mock.ops,
            adminPassword: 'd217-ops-http-pass-01',
        })
        configureAnalyticsRuntime({ cloud: true })
        env.store.setAnalyticsConsent(true)

        const client = new OpsClient({
            baseUrl: mock.url,
            instanceId: TESTS_INSTANCE_ID,
            serviceToken: TESTS_SERVICE_TOKEN,
        })
        const payload = await buildOpsAnalyticsRollupPayload({
            store: env.store,
            registry: env.registry,
            dataDir: env.dataDir,
            instanceId: TESTS_INSTANCE_ID,
            ops: client,
            toDay: '2026-12-16',
            windowDays: 7,
            nowIso: '2026-12-16T12:00:00.000Z',
        })
        expect(payload).not.toBeNull()
        const ack = await client.pushAnalyticsRollup(payload!)
        expect(ack.ok).toBe(true)
        expect(mock.ops.rollups.get(payload!.rollupId)?.authorizedAccounts).toBe(payload!.authorizedAccounts)
        await mock.close()
    })
})
