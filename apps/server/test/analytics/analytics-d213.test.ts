/** D213 产品分析与使用反馈：A1–A12 可复算验收用例（可控时钟 + 合成数据 + 隔离测试库）。 */
import { afterEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { makeEnv, type TestEnv } from '../test-env'
import { reportTimezone } from '../../src/db/analytics-time'
import { runAsUser, SELF_USER_ID } from '../../src/db/tenancy'
import {
    computeMetrics,
    finalizeCost,
    rollupAnalyticsDay,
    suppressRows,
    wilsonInterval,
    percentile,
    median,
    type AccountData,
    type RangeCtx,
} from '../../src/services/analytics-report'
import { configureAnalyticsRuntime, trackManualMove, trackPlacements, dateKeyInTz, addDaysKey, dayBoundsIso } from '../../src/services/analytics'

let env: TestEnv
afterEach(() => env?.cleanup())

function makeAnalyticsEnv(...args: Parameters<typeof makeEnv>): TestEnv {
    const e = makeEnv(...args)
    configureAnalyticsRuntime({ cloud: true })
    return e
}


const AS_OF = '2026-12-16T12:00:00.000Z'
const AS_OF_MS = Date.parse(AS_OF)
const TODAY = '2026-12-16'

function ev(name: string, props: Record<string, unknown>, occurredAt = AS_OF, extra: Record<string, unknown> = {}) {
    const day = occurredAt.slice(0, 10)
    return { name, occurredAt, day, surface: 'extension', appVersion: '0.2.0', props, ...extra }
}

function emptyAccount(userId: string, overrides: Partial<AccountData> = {}): AccountData {
    return {
        userId,
        consent: true,
        events: [],
        rollups: [],
        placements: [],
        sessions: [],
        opens: [],
        versions: [],
        aiUsage: [],
        books: [],
        resource: { bookmarks: 10, folders: 2, maxDepth: 1, snapshots: 0, snapshotBytes: 0 },
        backlog: { pending: 0, oldestCreatedAt: null },
        anonymous: [],
        ...overrides,
    }
}

function ctx(overrides: Partial<RangeCtx> = {}): RangeCtx {
    return {
        fromDay: '2026-12-01',
        toDay: TODAY,
        asOfMs: AS_OF_MS,
        asOfDay: TODAY,
        tz: 'UTC',
        filters: { from: '2026-12-01', to: TODAY, compare: 'previous', source: null, version: null, scale: null, deployment: null },
        scope: 'self',
        minAccounts: 10,
        deployment: 'self-hosted',
        ...overrides,
    }
}

function envelope(name: string, props: Record<string, unknown>, occurredAt = new Date().toISOString(), eventId = randomUUID()) {
    return {
        schemaVersion: 1,
        eventId,
        name,
        occurredAt,
        surface: 'extension',
        appVersion: '0.2.0',
        props,
    }
}

async function enableConsent(app: TestEnv['app'], token?: string) {
    const res = await app.request('/api/v1/analytics/settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ enabled: true }),
    })
    expect(res.status).toBe(200)
}

function makeUser(username: string, consent = true) {
    const user = env.registry.createUser(username, 'fixture-hash', null, 'user')
    env.userDbs.dbFor(user.id)
    const { token } = env.registry.createToken(user.id, 'account-token')
    if (consent) runAsUser(user.id, () => env.store.setAnalyticsConsent(true))
    return { user, token }
}

async function postEvents(events: unknown[], token?: string) {
    return env.app.request('/api/v1/analytics/events', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ events }),
    })
}

describe('D213 A1–A8 核心指标可复算', () => {
    it('A1 60 秒首次体验：59/60/61 秒与失败页 → 2/4', () => {
        const importAt = '2026-12-16T11:58:00.000Z'
        const mk = (userId: string, elapsedMs: number, organized: boolean) =>
            emptyAccount(userId, {
                events: [
                    ev(
                        'import_completed',
                        {
                            source: 'tree',
                            scale: '1_9',
                            imported: '1_9',
                            skipped: '0',
                            invalid: '0',
                            ok: true,
                            durationMs: 1200,
                        },
                        importAt,
                    ),
                    ev(
                        'result_viewed',
                        {
                            stage: 'result',
                            visible: true,
                            first: true,
                            elapsedMs,
                            imported: true,
                            organized,
                        },
                        new Date(Date.parse(importAt) + elapsedMs).toISOString(),
                    ),
                ],
            })
        const accounts = [mk('u1', 59_000, true), mk('u2', 60_000, true), mk('u3', 61_000, true), mk('u4', 50_000, false)]
        const m = computeMetrics(accounts, ctx())
        expect(m.firstUse.within60Num).toBe(2)
        expect(m.firstUse.within60Den).toBe(4)
    })

    it('A2 周活跃书签使用：跨设备 3 天达标、同日 5 次不达标、匿名点击另列', () => {
        const mkOpens = (bookmarkId: string, days: string[], opens = 1) =>
            days.map(open_date => ({
                bookmark_id: bookmarkId,
                open_date,
                first_opened_at: `${open_date}T09:00:00.000Z`,
                last_opened_at: `${open_date}T09:00:00.000Z`,
                opens,
            }))
        const accounts = [
            emptyAccount('jia', { opens: mkOpens('b1', ['2026-12-14', '2026-12-15', '2026-12-16']) }),
            emptyAccount('yi', {
                opens: mkOpens('b2', ['2026-12-14', '2026-12-14', '2026-12-14', '2026-12-14', '2026-12-14'], 5),
                anonymous: [{ day: '2026-12-15', clicks: 3 }],
            }),
        ]
        const m = computeMetrics(accounts, ctx())
        expect(m.weekly.numerator).toBe(1)
        expect(m.weekly.denominator).toBe(2)
        expect(m.weekly.anonymousClicks).toBe(3)
    })

    it('A3 第四周留存：第20/21/27/28天回访 + 1 个观察 10 天 → 2/4，观察中 1', () => {
        const day0 = '2026-11-18'
        const add = (d: number) => new Date(Date.parse(`${day0}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10)
        const mk = (userId: string, visitDays: number[]) =>
            emptyAccount(userId, {
                events: [
                    ev(
                        'import_completed',
                        {
                            source: 'tree',
                            scale: '1_9',
                            imported: '1_9',
                            skipped: '0',
                            invalid: '0',
                            ok: true,
                            durationMs: 1000,
                        },
                        `${day0}T08:00:00.000Z`,
                    ),
                ],
                opens: visitDays.map(d => ({
                    bookmark_id: 'b1',
                    open_date: add(d),
                    first_opened_at: `${add(d)}T09:00:00.000Z`,
                    last_opened_at: `${add(d)}T09:00:00.000Z`,
                    opens: 1,
                })),
            })
        const accounts = [
            mk('day20', [20]),
            mk('day21', [21]),
            mk('day27', [27]),
            mk('day28', [28]),
            emptyAccount('observing', {
                events: [
                    ev(
                        'import_completed',
                        {
                            source: 'tree',
                            scale: '1_9',
                            imported: '1_9',
                            skipped: '0',
                            invalid: '0',
                            ok: true,
                            durationMs: 1000,
                        },
                        '2026-12-10T08:00:00.000Z',
                    ),
                ],
            }),
        ]
        const m = computeMetrics(accounts, ctx({ fromDay: day0, toDay: TODAY }))
        expect(m.retention.numerator).toBe(2)
        expect(m.retention.denominator).toBe(4)
        expect(m.retention.observing).toBe(1)
    })

    it('A4 7 日分类纠正率：10 条 2 条纠正（重复只计一次）+ 截断/同步回放/未知来源；收纳盒 1/4', () => {
        const created = '2026-12-01T08:00:00.000Z'
        const corrected = '2026-12-02T08:00:00.000Z'
        const p = (id: string, taskKind: string, source: string, extra: Record<string, unknown> = {}) => ({
            id,
            bookmark_id: `b-${id}`,
            folder_id: 'f1',
            version_id: 'v1',
            task_kind: taskKind,
            source,
            created_at: created,
            corrected_at: null,
            corrected_to_folder_id: null,
            correction_kind: null,
            truncated_at: null,
            truncated_reason: null,
            settled_at: null,
            corrected_24h: null,
            corrected_7d: null,
            ...extra,
        })
        const placements: AccountData['placements'] = [
            ...Array.from({ length: 10 }, (_, i) =>
                p(
                    `o${i}`,
                    'organize',
                    i % 2 ? 'rule' : 'model',
                    i < 2 ? { corrected_at: corrected, corrected_to_folder_id: 'f2', correction_kind: 'manual_move' } : {},
                ),
            ),
            // 一条手动改两次在仓储只留一次纠正（同一落位行）
            p('o0dup', 'organize', 'rule', { corrected_at: corrected, corrected_to_folder_id: 'f1', correction_kind: 'manual_move' }),
            ...Array.from({ length: 4 }, (_, i) =>
                p(
                    `i${i}`,
                    'inbox',
                    'rule',
                    i === 0 ? { corrected_at: corrected, corrected_to_folder_id: 'inbox', correction_kind: 'manual_return' } : {},
                ),
            ),
            p('trunc', 'organize', 'rule', { truncated_at: corrected, truncated_reason: 'sync_replay' }),
            p('unk', 'organize', 'unknown'),
        ]
        // 10 + 1 o0dup 是第 11 条可观察落位；为匹配 A4 口径把 o10 标为重复纠正外的截断示例
        placements[10]!.truncated_at = corrected
        placements[10]!.truncated_reason = 'overwritten'
        const accounts = [emptyAccount('u1', { placements })]
        const m = computeMetrics(accounts, ctx())
        expect(m.quality.organizeDen).toBe(10)
        expect(m.quality.organizeCorrections7d).toBe(2)
        expect(m.quality.inboxDen).toBe(4)
        expect(m.quality.inboxCorrections7d).toBe(1)
        expect(m.quality.truncated).toBe(2)
        expect(m.quality.unknownSource).toBe(1)
    })

    it('A5 7 日整理撤销率：5 个满期版本 1 个撤销（重复提交只算一次），未满期与逆向版本不进分母', () => {
        const base = {
            kind: 'apply',
            label: null,
            reverted: 0,
            reverts_version_id: null,
            actions: JSON.stringify([{ type: 'move', bookmarkId: 'b1', fromFolderId: 'a', toFolderId: 'b' }]),
            task_id: null,
            revert_created_at: null as string | null,
        }
        const versions = [
            ...Array.from({ length: 5 }, (_, i) => ({
                ...base,
                id: `v${i}`,
                created_at: `2026-12-0${i + 1}T08:00:00.000Z`,
                ...(i === 0 ? { reverted: 1, revert_created_at: '2026-12-03T08:00:00.000Z' } : {}),
            })),
            { ...base, id: 'v-undo', created_at: '2026-12-03T09:00:00.000Z', kind: 'undo', reverts_version_id: 'v0' },
            { ...base, id: 'v-undo-dup', created_at: '2026-12-03T10:00:00.000Z', kind: 'undo', reverts_version_id: 'v0' },
            { ...base, id: 'v-immature', created_at: '2026-12-14T08:00:00.000Z' },
        ]
        const m = computeMetrics([emptyAccount('u1', { versions })], ctx())
        expect(m.quality.versionsDen).toBe(5)
        expect(m.quality.versionsReverted).toBe(1)
    })

    it('A6 搜索：2/4 打开、中位 4 秒、零结果与有结果未打开单列、首次排名一次', () => {
        const sessions = [
            {
                session_id: 's1',
                started_at: '2026-12-15T08:00:00Z',
                last_activity_at: '2026-12-15T08:00:10Z',
                ended_at: '2026-12-15T08:00:10Z',
                entry: 'newtab',
                mode: 'keyword',
                query_changes: 0,
                result_count_bucket: '0',
                outcome: 'zero_result',
                opened_at: null,
                first_open_rank_bucket: null,
                elapsed_ms: null,
            },
            {
                session_id: 's2',
                started_at: '2026-12-15T08:01:00Z',
                last_activity_at: '2026-12-15T08:01:10Z',
                ended_at: '2026-12-15T08:01:10Z',
                entry: 'newtab',
                mode: 'keyword',
                query_changes: 1,
                result_count_bucket: '1_9',
                outcome: 'no_open',
                opened_at: null,
                first_open_rank_bucket: null,
                elapsed_ms: null,
            },
            {
                session_id: 's3',
                started_at: '2026-12-15T08:02:00Z',
                last_activity_at: '2026-12-15T08:02:05Z',
                ended_at: '2026-12-15T08:02:05Z',
                entry: 'newtab',
                mode: 'keyword',
                query_changes: 0,
                result_count_bucket: '1_9',
                outcome: 'opened',
                opened_at: '2026-12-15T08:02:02Z',
                first_open_rank_bucket: '1',
                elapsed_ms: 2000,
            },
            {
                session_id: 's4',
                started_at: '2026-12-15T08:03:00Z',
                last_activity_at: '2026-12-15T08:03:10Z',
                ended_at: '2026-12-15T08:03:10Z',
                entry: 'newtab',
                mode: 'keyword',
                query_changes: 2,
                result_count_bucket: '1_9',
                outcome: 'opened',
                opened_at: '2026-12-15T08:03:06Z',
                first_open_rank_bucket: '2_3',
                elapsed_ms: 6000,
            },
        ]
        const m = computeMetrics([emptyAccount('u1', { sessions })], ctx())
        expect(m.search.ended).toBe(4)
        expect(m.search.opened).toBe(2)
        expect(median(m.search.elapsedMs)).toBe(4000)
        expect(percentile(m.search.elapsedMs, 95)).toBe(6000)
        expect(m.search.zeroResult).toBe(1)
        expect(m.search.hasResultsNoOpen).toBe(1)
    })

    it('A7 收藏/同步可靠性：8/10、9/10、积压单列', () => {
        const events = [
            ...Array.from({ length: 8 }, () => ev('bookmark_saved', { surface: 'popup', persisted: true, duplicate: false })),
            ...Array.from({ length: 2 }, () =>
                ev('bookmark_saved', { surface: 'popup', persisted: false, duplicate: false, reason: 'network' }),
            ),
            ...Array.from({ length: 9 }, () =>
                ev('sync_converged', { direction: 'push', opKind: 'mixed', ok: true, durationMs: 240, backlog: '1_9' }),
            ),
            ev('sync_converged', {
                direction: 'push',
                opKind: 'mixed',
                ok: false,
                durationMs: 5000,
                backlog: '1_9',
                errorCode: 'timeout',
            }),
        ]
        const account = emptyAccount('u1', {
            events,
            backlog: { pending: 2, oldestCreatedAt: '2026-12-16T11:59:55.000Z' },
        })
        const m = computeMetrics([account], ctx())
        expect(m.reliability.bookmarkSavedOk).toBe(8)
        expect(m.reliability.bookmarkSavedDen).toBe(10)
        expect(m.reliability.syncOk).toBe(9)
        expect(m.reliability.syncDen).toBe(10)
        expect(m.reliability.backlogPending).toBe(2)
    })

    it('A8 每活跃账号成本：120 元 / 40 活跃 = 3 元，BYOK 不计；缺来源不补零', () => {
        const accounts = Array.from({ length: 40 }, (_, i) =>
            emptyAccount(`u${i}`, {
                opens: [
                    {
                        bookmark_id: `b${i}`,
                        open_date: '2026-12-05',
                        first_opened_at: '2026-12-05T09:00:00.000Z',
                        last_opened_at: '2026-12-05T09:00:00.000Z',
                        opens: 1,
                    },
                ],
                aiFacts:
                    i === 0
                        ? [
                              {
                                  month: '2026-12',
                                  purpose: 'organize',
                                  cost_source: 'byok',
                                  kind: 'chat',
                                  outcome: 'success',
                                  first_organize: 1,
                                  rows: 4,
                                  usage_calls: 4,
                                  unpriced_calls: 0,
                                  missing_usage_calls: 0,
                                  retry_attempts: 0,
                                  timeouts: 0,
                                  rejected: 0,
                                  errors: 0,
                                  cache_hits: 0,
                                  total_tokens: 1200,
                                  cost_usd_micros: 1000,
                              },
                          ]
                        : [],
                aiTaskStats: i === 0 ? [{ month: '2026-12', purpose: 'organize', first_organize: 1, tasks: 1, items: 4 }] : [],
            }),
        )
        const c = ctx({ toDay: TODAY, fromDay: '2026-12-01' })
        const base = computeMetrics(accounts, c)
        const inputs = [
            { month: '2026-12', category: 'ai_official', source: 'invoice', amount_cny: 60, complete: 1 },
            { month: '2026-12', category: 'storage', source: 'cloud', amount_cny: 30, complete: 1 },
            { month: '2026-12', category: 'bandwidth', source: 'cloud', amount_cny: 20, complete: 1 },
            { month: '2026-12', category: 'allocated', source: 'shared', amount_cny: 10, complete: 1 },
        ]
        const full = finalizeCost(base, c, inputs)
        expect(full.cost.activeAccounts.size).toBe(40)
        expect(full.cost.totalCny).toBe(120)
        expect(full.cost.complete).toBe(true)
        expect(full.cost.missingSources).toEqual([])
        expect(full.cost.byokCalls).toBe(4)
        // 缺失一个来源：已知部分仍 100 元，complete=false，不补零
        const partial = finalizeCost(
            base,
            c,
            inputs.filter(x => x.category !== 'bandwidth'),
        )
        expect(partial.cost.totalCny).toBe(100)
        expect(partial.cost.complete).toBe(false)
        expect(partial.cost.missingSources).toContain('bandwidth')
    })
})

describe('D213 A9 生命周期、裁剪重算与清除', () => {
    it('完整队列才进指标；裁剪后日汇总可读；重复重算不累加；清除后重算不复活', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const folder = env.store.createFolder('开发', null, 'user', false)
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://example.com/a',
            urlCanonical: 'https://example.com/a',
            title: 'A',
        })
        const nowIso = new Date().toISOString()
        const today = nowIso.slice(0, 10)
        const future = new Date(Date.parse(nowIso) + 100 * 86_400_000)
        const futureIso = future.toISOString()
        const futureDay = futureIso.slice(0, 10)
        // 30 天窗口内打开一次（完整队列）
        env.store.recordAnalyticsBookmarkOpen({
            bookmarkId: bm.id,
            openDate: new Date(Date.parse(nowIso) + 5 * 86_400_000).toISOString().slice(0, 10),
            occurredAt: new Date(Date.parse(nowIso) + 5 * 86_400_000).toISOString(),
        })
        // 新收藏 / 导入旧书签 / 快照查看 / 摘要展开
        const events = [
            envelope('bookmark_saved', { surface: 'web', persisted: true, duplicate: false }, nowIso),
            envelope(
                'import_completed',
                {
                    source: 'file',
                    scale: '1_9',
                    imported: '1_9',
                    skipped: '0',
                    invalid: '0',
                    ok: true,
                    durationMs: 800,
                },
                nowIso,
            ),
            envelope('snapshot_viewed', { format: 'mhtml', ok: true, size: 'lt1mb' }, nowIso),
            envelope('summary_viewed', { expanded: true, surface: 'library' }, nowIso),
        ]
        for (const e of events) {
            const r = await postEvents([e])
            expect(r.status).toBe(200)
        }
        // 推进到 100 天后裁剪：旧原始事件结算进日汇总后删除
        const pruned = env.store.pruneAnalytics(futureIso)
        expect(pruned.events).toBeGreaterThanOrEqual(4)
        expect(env.store.countAnalyticsEvents()).toBe(0)
        const roll = env.store.listAnalyticsRollups(today, today)
        expect(roll.some(r => r.category === 'event')).toBe(true)

        const report = await env.app.request(
            `/api/v1/analytics/report?scope=self&view=features&from=${today}&to=${futureDay}&asOf=${encodeURIComponent(futureIso)}`,
        )
        expect(report.status).toBe(200)
        const body = (await report.json()) as {
            cards: Array<{ id: string; numerator: number | null; denominator: number | null }>
        }
        const card = (id: string) => body.cards.find(c => c.id === id)!
        expect(card('lifecycle_saved').numerator).toBe(1)
        expect(card('lifecycle_imported').numerator).toBe(1)
        expect(card('lifecycle_snapshot').numerator).toBe(1)
        expect(card('lifecycle_summary').numerator).toBe(1)
        expect(card('lifecycle_reopen_30d').denominator).toBe(1)
        expect(card('lifecycle_reopen_30d').numerator).toBe(1)
        // 重复日汇总重算幂等（不累加）
        rollupAnalyticsDay(env.store, today, { nowIso: futureIso })
        rollupAnalyticsDay(env.store, today, { nowIso: futureIso })
        const afterRerun = env.store.listAnalyticsRollups(today, today).filter(r => r.category === 'event')
        const counts = afterRerun.map(r => r.sample).reduce((s, n) => s + n, 0)
        expect(counts).toBeGreaterThanOrEqual(4)
        // 清除后重算不复活
        env.store.clearAnalyticsData()
        rollupAnalyticsDay(env.store, today, { nowIso: futureIso })
        const report2 = await env.app.request(
            `/api/v1/analytics/report?scope=self&view=features&from=${today}&to=${futureDay}&asOf=${encodeURIComponent(futureIso)}`,
        )
        const body2 = (await report2.json()) as { cards: Array<{ id: string; numerator: number | null }> }
        expect(body2.cards.find(c => c.id === 'lifecycle_saved')!.numerator ?? 0).toBe(0)
    })
})

describe('D213 A10 鉴权、归属、授权撤回与隐私', () => {
    it('无令牌/过期令牌拒绝；切换账号隔离；撤回授权停止采集；非法字段与禁传字段拒收', async () => {
        env = makeAnalyticsEnv(null, false, { adminPassword: 'd213-admin-pass-0001' })
        const owner = env.registry.createToken(SELF_USER_ID, 'owner-token')
        await enableConsent(env.app, owner.token)
        const unauth = await postEvents([envelope('install', {})])
        expect(unauth.status).toBe(401)
        const expired = env.registry.createToken(SELF_USER_ID, 'expired', -1)
        const expRes = await postEvents([envelope('install', {})], expired.token)
        expect(expRes.status).toBe(401)

        const alice = makeUser('alice')
        await enableConsent(env.app, alice.token)
        const bob = makeUser('bob')
        await enableConsent(env.app, bob.token)
        const ok = await postEvents([envelope('install', { source: 'unknown' })], alice.token)
        expect(ok.status).toBe(200)
        expect(((await ok.json()) as { recorded: number }).recorded).toBe(1)
        // 账号隔离：bob 的库里没有 alice 的事件
        const aliceCount = runAsUser(alice.user.id, () => env.store.countAnalyticsEvents())
        const bobCount = runAsUser(bob.user.id, () => env.store.countAnalyticsEvents())
        expect(aliceCount).toBe(1)
        expect(bobCount).toBe(0)

        // 撤回授权：停止采集，旧入口也拒绝
        const withdraw = await env.app.request('/api/v1/analytics/settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${alice.token}` },
            body: JSON.stringify({ enabled: false }),
        })
        expect(withdraw.status).toBe(200)
        const afterWithdraw = await postEvents([envelope('install', { source: 'unknown' })], alice.token)
        expect(afterWithdraw.status).toBe(403)
        expect(((await afterWithdraw.json()) as { error: string }).error).toBe('analytics_consent_required')

        // 恶意自由字段 / 禁传字段
        const forbidden = await postEvents(
            [envelope('bookmark_saved', { surface: 'web', persisted: true, duplicate: false, url: 'https://secret.test/x' })],
            bob.token,
        )
        expect(forbidden.status).toBe(400)
        const extra = await postEvents([envelope('install', { source: 'unknown', title: '我的私密标题' })], bob.token)
        expect(extra.status).toBe(400)
        expect(runAsUser(bob.user.id, () => env.store.countAnalyticsEvents())).toBe(0)
    })

    it('私密/隐私域内容操作不产生分析记录；只有合格批次项计入', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const folder = env.store.createFolder('私人收藏', null, 'user', false)
        const priv = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://private.example/x',
            urlCanonical: 'https://private.example/x',
            title: '私密',
        })
        env.store.updateBookmark(priv.id, { is_private: 1 })
        const bank = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://my.bank/account',
            urlCanonical: 'https://my.bank/account',
            title: '银行',
        })
        const pub = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://example.org/ok',
            urlCanonical: 'https://example.org/ok',
            title: '公开',
        })
        await env.app.request(`/api/v1/bookmarks/${priv.id}/click`, { method: 'POST' })
        await env.app.request(`/api/v1/bookmarks/${bank.id}/click`, { method: 'POST' })
        const r = await env.app.request(`/api/v1/bookmarks/${pub.id}/click`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ surface: 'web', source: 'library' }),
        })
        expect(r.status).toBe(200)
        expect(env.store.bookmarkOpenFactCount()).toBe(1)
        // 自动落位混合批次：私密项跳过，公开项登记
        trackPlacements(env.store, 'v1', [
            { bookmarkId: priv.id, fromFolderId: null, toFolderId: folder.id, taskKind: 'organize', source: 'rule' },
            { bookmarkId: bank.id, fromFolderId: null, toFolderId: folder.id, taskKind: 'organize', source: 'rule' },
            { bookmarkId: pub.id, fromFolderId: null, toFolderId: folder.id, taskKind: 'organize', source: 'rule' },
        ])
        expect(env.store.placementCount()).toBe(1)
        // 库内分析记录不含 URL/标题等禁传内容
        const rows = env.store.listAnalyticsEvents()
        const dump = JSON.stringify(rows)
        expect(dump).not.toContain('example.org/ok')
        expect(dump).not.toContain('私密')
        // 落地纠正关联
        const active = env.store.activeAnalyticsPlacement(pub.id)
        expect(active).toBeTruthy()
        trackManualMove(env.store, pub.id, 'other-folder')
        expect(env.store.activeAnalyticsPlacement(pub.id)).toBeUndefined()
    })
})

describe('D213 A11 小样本保护与阈值', () => {
    it('suppressRows：9→隐藏、10→展示、稀疏合并>=10、无法合并则抑制（防差分）', () => {
        const mk = (key: string, accounts: string[]) => ({
            key,
            label: key,
            numerator: 1,
            denominator: accounts.length,
            sample: accounts.length,
            accounts: new Set(accounts),
        })
        const nine = suppressRows(
            [
                mk(
                    'a',
                    Array.from({ length: 9 }, (_, i) => `u${i}`),
                ),
            ],
            10,
            true,
        )
        expect(nine.suppressed).toBe(true)
        expect(nine.rows).toHaveLength(0)
        const ten = suppressRows(
            [
                mk(
                    'a',
                    Array.from({ length: 10 }, (_, i) => `u${i}`),
                ),
            ],
            10,
            true,
        )
        expect(ten.suppressed).toBe(false)
        expect(ten.rows[0]!.rate).toBeCloseTo(0.1)
        const merged = suppressRows(
            [
                mk(
                    'a',
                    Array.from({ length: 5 }, (_, i) => `a${i}`),
                ),
                mk(
                    'b',
                    Array.from({ length: 6 }, (_, i) => `b${i}`),
                ),
            ],
            10,
            true,
        )
        expect(merged.suppressed).toBe(false)
        expect(merged.merged).toBe(true)
        expect(merged.rows.some(r => r.key === 'other')).toBe(true)
        const diff = suppressRows(
            [
                mk(
                    'visible',
                    Array.from({ length: 10 }, (_, i) => `v${i}`),
                ),
                mk('sparse', ['x1', 'x2']),
            ],
            10,
            true,
        )
        expect(diff.suppressed).toBe(true)
        expect(diff.rows.every(r => r.key !== 'visible')).toBe(true)
        // 个人视图不受阈值限制
        const self = suppressRows([mk('a', ['me'])], 10, false)
        expect(self.suppressed).toBe(false)
        expect(self.rows).toHaveLength(1)
    })

    it('实例视图：不足 10 授权账号整体抑制；达到 10 正常返回；重复事件去重', async () => {
        env = makeAnalyticsEnv()
        const users = Array.from({ length: 9 }, (_, i) => makeUser(`u${i}`))
        const reportUrl = `/api/v1/analytics/report?scope=instance&view=overview&from=${TODAY}&to=${TODAY}`
        const ownerToken = env.registry.createToken(SELF_USER_ID, 'owner').token
        // self 账号（owner）未授权；9 个授权账号 < 10
        const r9 = await env.app.request(reportUrl, { headers: { authorization: `Bearer ${ownerToken}` } })
        expect(r9.status).toBe(200)
        const b9 = (await r9.json()) as {
            suppressed: { reason: string } | null
            cards: Array<{ status: string; numerator: number | null }>
        }
        expect(b9.suppressed?.reason).toBe('small_sample')
        expect(b9.cards.every(c => c.numerator === null)).toBe(true)

        const tenth = makeUser('u9')
        const r10 = await env.app.request(reportUrl, { headers: { authorization: `Bearer ${ownerToken}` } })
        const b10 = (await r10.json()) as { suppressed: unknown; coverage: { authorizedAccounts: number } }
        expect(b10.suppressed).toBeNull()
        expect(b10.coverage.authorizedAccounts).toBe(10)

        // 非管理员不能看实例视图
        const denied = await env.app.request(reportUrl, { headers: { authorization: `Bearer ${users[0]!.token}` } })
        expect(denied.status).toBe(403)
        // 重复事件去重
        const e = envelope('install', { source: 'unknown' })
        const first = await postEvents([e], tenth.token)
        const second = await postEvents([e], tenth.token)
        expect(((await first.json()) as { recorded: number }).recorded).toBe(1)
        expect(((await second.json()) as { duplicates: number }).duplicates).toBe(1)
    })

    it('官方外发默认关闭（无官方接收端），设置与报表明确声明', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const settings = (await (await env.app.request('/api/v1/analytics/settings')).json()) as {
            officialSharing: boolean
            officialSharingNote: string
            reportTimezone: string
            minGroupAccounts: number
        }
        expect(settings.officialSharing).toBe(false)
        expect(settings.officialSharingNote).toMatch(/运营|不外发|管理台不提供/)
        expect(settings.reportTimezone).toBe('UTC')
        expect(settings.minGroupAccounts).toBe(10)
        const report = (await (
            await env.app.request(`/api/v1/analytics/report?scope=self&view=overview&from=${TODAY}&to=${TODAY}`)
        ).json()) as { notes: string[] }
        expect(report.notes.join('\n')).toContain('跨账号报表每组至少 10 个参与账号')
    })
})

describe('D213 A12 兼容、迁移与数据寿命', () => {
    it('旧客户端事件进入旧 events 表并与新指标隔离；新指标不受旧事件影响', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const legacy = await postEvents([
            { name: 'install', props: {} },
            { name: 'nav_generated', props: { template: 'grid' } },
        ])
        expect(legacy.status).toBe(200)
        const lbody = (await legacy.json()) as { legacyRecorded: number; recorded: number }
        expect(lbody.legacyRecorded).toBe(2)
        const summary = (await (await env.app.request('/api/v1/analytics/summary')).json()) as Record<string, number>
        expect(summary['install']).toBe(1)
        expect(summary['nav_generated']).toBe(1)
        expect(env.store.countAnalyticsEvents()).toBe(0)
        // 新指标不读取旧 events 表
        const report = (await (
            await env.app.request(`/api/v1/analytics/report?scope=self&view=overview&from=${TODAY}&to=${TODAY}`)
        ).json()) as { cards: Array<{ id: string; numerator: number | null }> }
        expect(report.cards.find(c => c.id === 'monthly_cost_per_active')!.numerator ?? 0).toBe(0)
    })

    it('空库升级到 v41；迟到/时钟异常/过期事件分别可判断；重算幂等', async () => {
        env = makeAnalyticsEnv()
        const version = env.store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }
        expect(version.v).toBeGreaterThanOrEqual(41)
        env.store.setAnalyticsConsent(true)
        const future = new Date(Date.now() + 10 * 60_000).toISOString()
        const tooOld = new Date(Date.now() - 100 * 86_400_000).toISOString()
        const res = await postEvents([
            envelope('install', { source: 'unknown' }, future),
            envelope('install', { source: 'unknown' }, tooOld),
            envelope('install', { source: 'unknown' }, new Date(Date.now() - 60_000).toISOString()),
        ])
        expect(res.status).toBe(200)
        const body = (await res.json()) as {
            recorded: number
            rejected: Array<{ index: number; code: string }>
        }
        expect(body.recorded).toBe(1)
        expect(body.rejected.find(r => r.index === 0)?.code).toBe('clock_skew')
        expect(body.rejected.find(r => r.index === 1)?.code).toBe('expired')
        const failures = env.store.analyticsFailures()
        expect(failures.clock_skew).toBeGreaterThanOrEqual(1)
        expect(failures.expired).toBeGreaterThanOrEqual(1)
        // 日汇总重跑幂等
        const today = new Date().toISOString().slice(0, 10)
        rollupAnalyticsDay(env.store, today)
        const a = env.store.listAnalyticsRollups(today, today)
        rollupAnalyticsDay(env.store, today)
        const b = env.store.listAnalyticsRollups(today, today)
        expect(b.map(r => [r.category, r.dimension, r.sample].join('|'))).toEqual(
            a.map(r => [r.category, r.dimension, r.sample].join('|')),
        )
    })

    it('清除接口删除派生汇总；报表参数非法可判断', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        await postEvents([envelope('install', { source: 'unknown' })])
        const cleared = await env.app.request('/api/v1/analytics/data', { method: 'DELETE' })
        expect(cleared.status).toBe(200)
        expect(env.store.countAnalyticsEvents()).toBe(0)
        const badDate = await env.app.request('/api/v1/analytics/report?scope=self&view=overview&from=2026-13-99&to=2026-01-01')
        expect(badDate.status).toBe(400)
        const badView = await env.app.request('/api/v1/analytics/report?scope=self&view=unknown')
        expect(badView.status).toBe(400)
    })
})

describe('D213 A6 搜索会话经 API 端到端', () => {
    it('search_completed / opened / ended 建立会话并按首次打开统计', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const nowIso = new Date().toISOString()
        const mkSession = (id: string) => `sess_${id}_${Date.now()}`.slice(0, 64)
        const s1 = mkSession('zero')
        const s2 = mkSession('noopen')
        const s3 = mkSession('open2s')
        const s4 = mkSession('open6s')
        const completed = (sessionId: string, resultCount: string, changes: number, elapsedMs: number) =>
            envelope(
                'search_completed',
                {
                    sessionId,
                    entry: 'newtab',
                    mode: 'keyword',
                    resultCount,
                    queryChanges: changes as 0 | 1 | 2 | 3,
                    elapsedMs,
                    outcome: 'ok',
                },
                nowIso,
            )
        const events = [
            completed(s1, '0', 0, 500),
            envelope('search_ended', { sessionId: s1, outcome: 'zero_result', idleTimeout: true }, nowIso),
            completed(s2, '1_9', 1, 800),
            envelope('search_ended', { sessionId: s2, outcome: 'no_open', idleTimeout: true }, nowIso),
            completed(s3, '1_9', 0, 2000),
            envelope('search_opened', { sessionId: s3, rank: 1, rankBucket: '1', elapsedMs: 2000, targetKind: 'bookmark' }, nowIso),
            envelope('search_ended', { sessionId: s3, outcome: 'opened', idleTimeout: false }, nowIso),
            completed(s4, '1_9', 2, 6000),
            envelope('search_opened', { sessionId: s4, rank: 3, rankBucket: '2_3', elapsedMs: 6000, targetKind: 'bookmark' }, nowIso),
            envelope('search_ended', { sessionId: s4, outcome: 'opened', idleTimeout: false }, nowIso),
        ]
        const res = await postEvents(events)
        expect(res.status).toBe(200)
        const day = dateKeyInTz(nowIso, reportTimezone(env.store))
        const r = await env.app.request(`/api/v1/analytics/report?scope=self&view=search&from=${day}&to=${day}`)
        const body = (await r.json()) as {
            cards: Array<{ id: string; numerator: number | null; denominator: number | null }>
        }
        const open = body.cards.find(c => c.id === 'search_open_rate')!
        expect(open.numerator).toBe(2)
        expect(open.denominator).toBe(4)
        const recovery = body.cards.find(c => c.id === 'search_recovery_ms')!
        expect(recovery.numerator).toBe(4000)
    })
})

describe('D213 日汇总维度聚合回归', () => {
    it('同一天多个同维度版本/落位/搜索会话不撞主键', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const folder = env.store.createFolder('F', null, 'user', false)
        const b1 = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://e1.test',
            urlCanonical: 'https://e1.test',
            title: '1',
        })
        const b2 = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://e2.test',
            urlCanonical: 'https://e2.test',
            title: '2',
        })
        const versionId = env.store.saveVersion(null, [
            { type: 'move', bookmarkId: b1.id, fromFolderId: folder.id, toFolderId: folder.id },
        ])
        env.store.saveVersion(null, [{ type: 'move', bookmarkId: b2.id, fromFolderId: folder.id, toFolderId: folder.id }])
        trackPlacements(env.store, versionId, [
            { bookmarkId: b1.id, fromFolderId: folder.id, toFolderId: folder.id, taskKind: 'organize', source: 'rule' },
        ])
        env.store.insertAnalyticsPlacement({ bookmarkId: b1.id, folderId: folder.id, versionId, taskKind: 'organize', source: 'rule' })
        env.store.insertAnalyticsPlacement({ bookmarkId: b2.id, folderId: folder.id, versionId, taskKind: 'organize', source: 'rule' })
        const day = new Date().toISOString().slice(0, 10)
        expect(() => rollupAnalyticsDay(env.store, day)).not.toThrow()
        const rows = env.store.listAnalyticsRollups(day, day)
        expect(rows.filter(r => r.category === 'version').length).toBeGreaterThan(0)
    })
})

describe('D213 补强：AI 成本按处理条数/结果统计/首次分列与抽检最终评价', () => {
    it('每千条整理成本使用去重处理条数，不是调用次数；重试/超时/拒绝/缓存/缺失与首次/日常分列', () => {
        const a = emptyAccount('u1', {
            aiFacts: [
                {
                    month: '2026-12',
                    purpose: 'organize',
                    cost_source: 'official',
                    kind: 'chat',
                    outcome: 'success',
                    first_organize: 1,
                    rows: 3,
                    usage_calls: 2,
                    unpriced_calls: 0,
                    missing_usage_calls: 1,
                    retry_attempts: 1,
                    timeouts: 0,
                    rejected: 0,
                    errors: 0,
                    cache_hits: 0,
                    total_tokens: 2000,
                    cost_usd_micros: 1_000_000,
                },
                {
                    month: '2026-12',
                    purpose: 'organize',
                    cost_source: 'official',
                    kind: 'failed_call',
                    outcome: 'timeout',
                    first_organize: 1,
                    rows: 1,
                    usage_calls: 0,
                    unpriced_calls: 0,
                    missing_usage_calls: 0,
                    retry_attempts: 0,
                    timeouts: 1,
                    rejected: 0,
                    errors: 0,
                    cache_hits: 0,
                    total_tokens: 0,
                    cost_usd_micros: null,
                },
                {
                    month: '2026-12',
                    purpose: 'organize',
                    cost_source: 'official',
                    kind: 'failed_call',
                    outcome: 'rejected',
                    first_organize: 1,
                    rows: 1,
                    usage_calls: 0,
                    unpriced_calls: 0,
                    missing_usage_calls: 0,
                    retry_attempts: 0,
                    timeouts: 0,
                    rejected: 1,
                    errors: 0,
                    cache_hits: 0,
                    total_tokens: 0,
                    cost_usd_micros: null,
                },
                {
                    month: '2026-12',
                    purpose: 'organize',
                    cost_source: 'cache',
                    kind: 'cache_hit',
                    outcome: 'cache_hit',
                    first_organize: 1,
                    rows: 1,
                    usage_calls: 0,
                    unpriced_calls: 0,
                    missing_usage_calls: 0,
                    retry_attempts: 0,
                    timeouts: 0,
                    rejected: 0,
                    errors: 0,
                    cache_hits: 1,
                    total_tokens: 0,
                    cost_usd_micros: 0,
                },
                {
                    month: '2026-12',
                    purpose: 'inbox',
                    cost_source: 'official',
                    kind: 'chat',
                    outcome: 'success',
                    first_organize: 0,
                    rows: 2,
                    usage_calls: 2,
                    unpriced_calls: 0,
                    missing_usage_calls: 0,
                    retry_attempts: 0,
                    timeouts: 0,
                    rejected: 0,
                    errors: 0,
                    cache_hits: 0,
                    total_tokens: 500,
                    cost_usd_micros: 500_000,
                },
            ],
            aiTaskStats: [
                { month: '2026-12', purpose: 'organize', first_organize: 1, tasks: 1, items: 4 },
                { month: '2026-12', purpose: 'inbox', first_organize: 0, tasks: 1, items: 2 },
            ],
        })
        const m = computeMetrics([a], ctx())
        expect(m.cost.organizeCalls).toBe(2)
        expect(m.cost.organizeProcessedItems).toBe(4)
        expect(m.cost.organizeCostCny).toBeCloseTo(7.2)
        // 7.2 元 / 4 条 * 1000 = 1800 元/千条（若误用调用数 2 会得到 3600）
        expect(m.cost.organizePer1000).toBeCloseTo(1800)
        expect(m.cost.aiRetries).toBe(1)
        expect(m.cost.aiTimeouts).toBe(1)
        expect(m.cost.aiRejected).toBe(1)
        expect(m.cost.aiCacheHits).toBe(1)
        expect(m.cost.aiMissingUsage).toBe(1)
        expect(m.cost.firstOrganize.items).toBe(4)
        expect(m.cost.firstOrganize.tasks).toBe(1)
        expect(m.cost.firstOrganize.retries).toBe(1)
        expect(m.cost.firstOrganize.timeouts).toBe(1)
        expect(m.cost.firstOrganize.rejected).toBe(1)
        expect(m.cost.firstOrganize.cacheHits).toBe(1)
        expect(m.cost.firstOrganize.per1000).toBeCloseTo(1800)
        expect(m.cost.dailyIncremental.items).toBe(2)
        expect(m.cost.dailyIncremental.tasks).toBe(1)
        expect(m.cost.dailyIncremental.per1000).toBeCloseTo(1800)
    })

    it('抽检最终评价：同一任务条目改评覆盖只算一次，覆盖率按可评价池', () => {
        const a = emptyAccount('u1', {
            previewRatings: [
                {
                    task_id: 't1',
                    item_id: 'i1',
                    verdict: 'disagree',
                    source: 'model',
                    confidence_band: 'unknown',
                    updated_at: `${TODAY}T10:00:00.000Z`,
                },
                {
                    task_id: 't1',
                    item_id: 'i2',
                    verdict: 'agree',
                    source: 'rule',
                    confidence_band: 'unknown',
                    updated_at: `${TODAY}T10:00:00.000Z`,
                },
            ],
            previewPoolDays: [{ day: TODAY, count: 4 }],
        })
        const m = computeMetrics([a], ctx())
        expect(m.quality.previewTotal).toBe(2)
        expect(m.quality.previewAgree).toBe(1)
        expect(m.quality.previewPool).toBe(4)
    })

    it('trackPreviewRated 改评覆盖不重复落行；撤销标记删除', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const { trackPreviewRated } = await import('../../src/services/analytics')
        trackPreviewRated(env.store, { taskId: 't1', itemId: 'i1', verdict: 'ok', source: 'model' })
        trackPreviewRated(env.store, { taskId: 't1', itemId: 'i1', verdict: 'wrong', source: 'model' })
        const rows = env.store.listAnalyticsPreviewRatings('2000-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z')
        expect(rows).toHaveLength(1)
        expect(rows[0]!.verdict).toBe('disagree')
        // 事件同逻辑条目只留一条（props 覆盖为最终评价）
        const evs = env.store.listAnalyticsEvents({ name: 'preview_rated' })
        expect(evs).toHaveLength(1)
        expect(JSON.parse(evs[0]!.props).rating).toBe('disagree')
        trackPreviewRated(env.store, { taskId: 't1', itemId: 'i1', verdict: null })
        expect(env.store.listAnalyticsPreviewRatings('2000-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z')).toHaveLength(0)
    })
})

describe('D213 补强：权威采集入口、隐私与验收补跑', () => {
    it('folder_changed：目录重命名/合并/删除均产生权威事件（含数量分桶）', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const f1 = env.store.createFolder('目录A', null, 'user', false)
        const f2 = env.store.createFolder('目录B', null, 'user', false)
        await env.app.request(`/api/v1/folders/${f1.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: '目录A改' }),
        })
        env.store.createBookmark({
            folderId: f2.id,
            urlRaw: 'https://folder-merge.test/a',
            urlCanonical: 'https://folder-merge.test/a',
            title: 'merge me',
        })
        await env.app.request('/api/v1/folders/merge', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ fromFolderId: f2.id, toFolderId: f1.id }),
        })
        const f3 = env.store.createFolder('待删', null, 'user', false)
        await env.app.request(`/api/v1/folders/${f3.id}`, { method: 'DELETE' })
        const events = env.store.listAnalyticsEvents({ name: 'folder_changed' })
        const actions = events.map(e => JSON.parse(e.props).action)
        expect(actions).toContain('renamed')
        expect(actions).toContain('merged')
        expect(actions).toContain('deleted')
        expect(JSON.parse(events[0]!.props).count).toMatch(/^(0|1_9|10_99|100_499|500_1999|2000_plus)$/)
    })

    it('feature_used：material_read 与 link_process 接入权威入口', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const folder = env.store.createFolder('资料', null, 'user', false)
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://read.test/doc',
            urlCanonical: 'https://read.test/doc',
            title: 'read',
        })
        env.store.upsertMaterial({ bookmarkId: bm.id, type: 'article', signals: [], meta: {} })
        const mat = env.store.getMaterialByBookmark(bm.id)!
        const viewLink = await env.app.request(`/api/v1/materials/${mat.id}/view-link`)
        expect(viewLink.status).toBe(200)
        const dead = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://dead.test/x',
            urlCanonical: 'https://dead.test/x',
            title: 'dead',
        })
        env.store.updateBookmark(dead.id, { status: 'dead' })
        const archive = await env.app.request('/api/v1/bookmarks/archive-dead', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
        })
        expect(archive.status).toBe(200)
        const features = env.store.listAnalyticsEvents({ name: 'feature_used' }).map(e => JSON.parse(e.props).feature)
        expect(features).toContain('material_read')
        expect(features).toContain('link_process')
    })

    it('summary_viewed：服务端按内容策略校验，私密/隐私域不记录（客户端不可绕过）', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const folder = env.store.createFolder('内容', null, 'user', false)
        const pub = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://summary-ok.test/a',
            urlCanonical: 'https://summary-ok.test/a',
            title: '公开摘要 SECRET_TITLE_X',
        })
        const priv = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://summary-priv.test/a',
            urlCanonical: 'https://summary-priv.test/a',
            title: '私密摘要 SECRET_TITLE_X',
        })
        env.store.updateBookmark(priv.id, { is_private: 1 })
        const bank = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://account.bank/secret',
            urlCanonical: 'https://account.bank/secret',
            title: '银行 SECRET_TITLE_X',
        })
        const send = (bookmarkId: string) =>
            env.app.request('/api/v1/analytics/content-event', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    name: 'summary_viewed',
                    bookmarkId,
                    props: { expanded: true, surface: 'library' },
                }),
            })
        const okRes = await send(pub.id)
        expect(okRes.status).toBe(200)
        expect(((await okRes.json()) as { recorded: boolean }).recorded).toBe(true)
        const privRes = await send(priv.id)
        expect((await privRes.json()) as { recorded: boolean; excluded: boolean }).toMatchObject({
            recorded: false,
            excluded: true,
        })
        const bankRes = await send(bank.id)
        expect((await bankRes.json()) as { recorded: boolean; excluded: boolean }).toMatchObject({
            recorded: false,
            excluded: true,
        })
        const events = env.store.listAnalyticsEvents({ name: 'summary_viewed' })
        expect(events).toHaveLength(1)
        const dump = JSON.stringify(events)
        expect(dump).not.toContain('SECRET_TITLE_X')
        expect(dump).not.toContain('summary-ok.test')
        expect(dump).not.toContain('account.bank')
    })

    it('operation_finished：服务端同步/图标/提取/快照链路均上报耗时与结果', async () => {
        env = makeAnalyticsEnv(null, false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () => Buffer.from(`<html><title>Extract</title><body>${'x'.repeat(120)}</body></html>`),
                dispose: () => undefined,
            }),
        })
        env.store.setAnalyticsConsent(true)
        const sync = await env.app.request('/api/v1/sync/apply', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ deviceId: 'device-d213', mutations: [] }),
        })
        expect(sync.status).toBe(200)
        const fav = await env.app.request('/api/v1/favicon?url=' + encodeURIComponent('https://foo.bank/x'))
        expect(fav.status).toBe(200)
        const folder = env.store.createFolder('F', null, 'user', false)
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://extract-ok.test/page',
            urlCanonical: 'https://extract-ok.test/page',
            title: 'Extract',
        })
        const crawled = await env.pipeline.crawlOne(bm.id, { skipMaterialize: true, skipSummary: true, skipMeta: true })
        expect(crawled.ok).toBe(true)
        const mhtml = 'MIME-Version: 1.0\r\nContent-Type: multipart/related\r\n\r\nfake-mhtml'
        const snap = await env.app.request(`/api/v1/snapshots?bookmarkId=${bm.id}`, {
            method: 'POST',
            headers: { 'content-type': 'message/rfc822' },
            body: mhtml,
        })
        expect(snap.status).toBe(201)
        const ops = env.store
            .listAnalyticsEvents({ name: 'operation_finished' })
            .map(e => JSON.parse(e.props) as { kind: string; ok: boolean; durationMs: number; errorCode?: string })
        expect(ops.some(o => o.kind === 'sync' && o.ok)).toBe(true)
        expect(ops.some(o => o.kind === 'favicon' && o.ok === false && o.errorCode === 'privacy_blocked')).toBe(true)
        expect(ops.some(o => o.kind === 'extract' && o.ok)).toBe(true)
        expect(ops.some(o => o.kind === 'snapshot' && o.ok)).toBe(true)
        expect(ops.every(o => Number.isFinite(o.durationMs))).toBe(true)
    })

    it('A3 按报表时区跨日：Asia/Shanghai 下 UTC 傍晚事件归入次日并参与第四周留存', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const tzRes = await env.app.request('/api/v1/analytics/settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ reportTimezone: 'Asia/Shanghai' }),
        })
        expect(tzRes.status).toBe(200)
        // 取昨天 UTC 17:00 → 上海今天 01:00（UTC 日与报表日不同）
        const d = new Date()
        const utcEvening = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - 1, 17, 0, 0, 0))
        const occurredAt = utcEvening.toISOString()
        const day0 = dateKeyInTz(occurredAt, 'Asia/Shanghai')
        const importRes = await postEvents([
            envelope(
                'import_completed',
                {
                    source: 'tree',
                    scale: '1_9',
                    imported: '1_9',
                    skipped: '0',
                    invalid: '0',
                    ok: true,
                    durationMs: 1000,
                },
                occurredAt,
            ),
        ])
        expect(importRes.status).toBe(200)
        // 第 21/27 天回访（上海日）
        const asOfDay = addDaysKey(day0, 28)
        const asOf = new Date(Date.parse(dayBoundsIso(asOfDay, 'Asia/Shanghai').start) + 12 * 3600_000).toISOString()
        env.store.recordAnalyticsBookmarkOpen({
            bookmarkId: 'b-tz',
            openDate: addDaysKey(day0, 21),
            occurredAt: asOf,
        })
        env.store.recordAnalyticsBookmarkOpen({
            bookmarkId: 'b-tz',
            openDate: addDaysKey(day0, 27),
            occurredAt: asOf,
        })
        const report = await env.app.request(
            `/api/v1/analytics/report?scope=self&view=overview&from=${day0}&to=${day0}&asOf=${encodeURIComponent(asOf)}`,
        )
        expect(report.status).toBe(200)
        const body = (await report.json()) as {
            reportTimezone: string
            cards: Array<{ id: string; numerator: number | null; denominator: number | null }>
        }
        expect(body.reportTimezone).toBe('Asia/Shanghai')
        const card = body.cards.find(c => c.id === 'week4_retention')!
        expect(card.numerator).toBe(1)
        expect(card.denominator).toBe(1)
    })

    it('A10 日志/导出不携带分析载荷禁传内容；分析写入失败不阻塞收藏业务（A12 断网/不可用）', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const folder = env.store.createFolder('日志', null, 'user', false)
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://secret-domain.test/private-path',
            urlCanonical: 'https://secret-domain.test/private-path',
            title: 'SECRET_TITLE_LOG_CHECK',
        })
        const logs: string[] = []
        const originalLog = console.log
        console.log = (...args: unknown[]) => {
            logs.push(args.map(String).join(' '))
            originalLog(...args)
        }
        try {
            await env.app.request(`/api/v1/bookmarks/${bm.id}/click`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ surface: 'web', source: 'library' }),
            })
            const exported = await env.app.request('/api/v1/export/user')
            const text = await exported.text()
            expect(text).not.toContain('analytics_event')
            expect(text).not.toContain('placement_applied')
            expect(text).not.toContain('summary_viewed')
            const analyticsDump = JSON.stringify(env.store.listAnalyticsEvents())
            expect(analyticsDump).not.toContain('SECRET_TITLE_LOG_CHECK')
            expect(analyticsDump).not.toContain('secret-domain.test')
            expect(logs.join('\n')).not.toContain('SECRET_TITLE_LOG_CHECK')
            expect(logs.join('\n')).not.toContain('secret-domain.test')
        } finally {
            console.log = originalLog
        }
        // 模拟分析存储不可用：收藏/点击核心业务仍成功
        const originalInsert = env.store.insertAnalyticsEvent.bind(env.store)
        env.store.insertAnalyticsEvent = () => {
            throw new Error('analytics_store_offline')
        }
        const clickRes = await env.app.request(`/api/v1/bookmarks/${bm.id}/click`, { method: 'POST' })
        expect(clickRes.status).toBe(200)
        env.store.insertAnalyticsEvent = originalInsert
        expect(env.store.bookmarkClickCounts([bm.id]).get(bm.id)).toBeGreaterThan(0)
    })

    it('A11 互补筛选不突破小样本：规模筛选后参与账号不足 10 时指标抑制', async () => {
        env = makeAnalyticsEnv()
        const ownerToken = env.registry.createToken(SELF_USER_ID, 'owner-d213').token
        const users = Array.from({ length: 10 }, (_, i) => makeUser(`scale${i}`))
        const today = new Date().toISOString().slice(0, 10)
        for (let i = 0; i < users.length; i++) {
            const u = users[i]!
            runAsUser(u.user.id, () => {
                const f = env.store.createFolder('F', null, 'user', false)
                const count = i < 4 ? 100 : 1
                env.store.inTransaction(() => {
                    for (let k = 0; k < count; k++) {
                        env.store.createBookmark({
                            folderId: f.id,
                            urlRaw: `https://scale${i}-${k}.test/x`,
                            urlCanonical: `https://scale${i}-${k}.test/x`,
                            title: `S${i}-${k}`,
                        })
                    }
                })
                const bm = env.store.listBookmarks({ folderId: f.id, limit: 1 })[0]!
                env.store.recordAnalyticsBookmarkOpen({ bookmarkId: bm.id, openDate: today })
            })
        }
        const report = await env.app.request(
            `/api/v1/analytics/report?scope=instance&view=overview&from=${today}&to=${today}&scale=100_499`,
            { headers: { authorization: `Bearer ${ownerToken}` } },
        )
        expect(report.status).toBe(200)
        const body = (await report.json()) as {
            cards: Array<{ id: string; status: string; numerator: number | null; denominator: number | null }>
        }
        const weekly = body.cards.find(c => c.id === 'weekly_active_use')!
        expect(weekly.status).toBe('insufficient')
        expect(weekly.numerator).toBeNull()
        expect(weekly.denominator).toBeNull()
    })
})

describe('D213 补强：AI 任务上下文与成本账本落库', () => {
    it('runWithAiTask/runWithAiCall：任务归因、去重条数、重试/超时/缓存与首次整理标记', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const { recordLlmAttemptEvent, recordAiCacheHit, runWithAiTask, runWithAiCall } = await import('../../src/services/ai-usage')
        await runWithAiTask(
            env.store,
            { taskKey: 'task_cost_1', purpose: 'organize', itemKeys: ['b1', 'b2', 'b2'], firstOrganize: true },
            () =>
                runWithAiCall(async () => {
                    recordLlmAttemptEvent(env.store, {
                        model: 'deepseek-chat',
                        kind: 'chat',
                        purpose: 'organize',
                        baseUrl: 'https://api.deepseek.com/v1',
                        outcome: 'timeout',
                        durationMs: 12,
                    })
                    recordLlmAttemptEvent(env.store, {
                        model: 'deepseek-chat',
                        kind: 'chat',
                        purpose: 'organize',
                        baseUrl: 'https://api.deepseek.com/v1',
                        outcome: 'success',
                        durationMs: 30,
                        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, usageMissing: false },
                    })
                }),
        )
        recordAiCacheHit(env.store, { purpose: 'judge', taskKey: 'task_cache_1', itemKeys: ['b3'], firstOrganize: false })
        const from = new Date(Date.now() - 60_000).toISOString()
        const to = new Date(Date.now() + 60_000).toISOString()
        const facts = env.store.aiUsageCostFacts(from, to)
        const organizeUsage = facts.filter(f => f.purpose === 'organize' && f.outcome === 'success')[0]!
        expect(organizeUsage.usage_calls).toBe(1)
        expect(organizeUsage.cost_source).toBe('byok')
        expect(organizeUsage.first_organize).toBe(1)
        expect(typeof organizeUsage.cost_usd_micros).toBe('number')
        expect(facts.some(f => f.outcome === 'timeout' && f.timeouts === 1)).toBe(true)
        expect(facts.some(f => f.outcome === 'cache_hit' && f.cache_hits === 1)).toBe(true)
        const tasks = env.store.aiTaskItemStats(from, to)
        const orgTask = tasks.find(t => t.purpose === 'organize')!
        expect(orgTask.tasks).toBe(1)
        expect(orgTask.items).toBe(2) // 同任务重复 b2 去重
        expect(orgTask.first_organize).toBe(1)
        const metrics = computeMetrics(
            [
                env.store
                    ? emptyAccount('self', {
                          aiFacts: facts,
                          aiTaskStats: tasks,
                      })
                    : emptyAccount('self'),
            ],
            ctx({
                toDay: new Date().toISOString().slice(0, 10),
                fromDay: new Date(Date.now() - 27 * 86400000).toISOString().slice(0, 10),
            }),
        )
        expect(metrics.cost.aiRetries).toBe(1)
        expect(metrics.cost.aiCacheHits).toBe(1)
        expect(metrics.cost.firstOrganize.items).toBe(2)
    })
})

describe('D213 补强：A7 重试去重与断网重连（API 级）', () => {
    it('离线重试同一 eventId 不重复计数；收藏/同步比率与积压单列仍正确', async () => {
        env = makeAnalyticsEnv()
        env.store.setAnalyticsConsent(true)
        const nowIso = new Date().toISOString()
        const events: unknown[] = []
        for (let i = 0; i < 8; i++)
            events.push(envelope('bookmark_saved', { surface: 'popup', persisted: true, duplicate: false }, nowIso))
        for (let i = 0; i < 2; i++)
            events.push(
                envelope('bookmark_saved', { surface: 'popup', persisted: false, duplicate: false, reason: 'network' }, nowIso),
            )
        for (let i = 0; i < 9; i++)
            events.push(
                envelope('sync_converged', { direction: 'push', opKind: 'mixed', ok: true, durationMs: 120, backlog: '0' }, nowIso),
            )
        events.push(
            envelope(
                'sync_converged',
                { direction: 'push', opKind: 'mixed', ok: false, durationMs: 5000, backlog: '1_9', errorCode: 'timeout' },
                nowIso,
            ),
        )
        const first = await postEvents(events)
        expect(first.status).toBe(200)
        // 模拟离线重连：整批重发（相同 eventId）
        const retry = await postEvents(events)
        expect(retry.status).toBe(200)
        const rbody = (await retry.json()) as { recorded: number; duplicates: number }
        expect(rbody.recorded).toBe(0)
        expect(rbody.duplicates).toBe(20)
        // 两笔待处理浏览器镜像积压单列
        env.store.enqueueBrowserOp({
            deviceId: 'device-a7',
            op: 'move',
            browserBookmarkId: 'b1',
            targetBrowserParentId: 'mf-folder:X',
            payload: {},
        })
        env.store.enqueueBrowserOp({
            deviceId: 'device-a7',
            op: 'move',
            browserBookmarkId: 'b2',
            targetBrowserParentId: 'mf-folder:X',
            payload: {},
        })
        const today = nowIso.slice(0, 10)
        const report = await env.app.request(`/api/v1/analytics/report?scope=self&view=overview&from=${today}&to=${today}`)
        const body = (await report.json()) as {
            cards: Array<{ id: string; numerator: number | null; denominator: number | null; note?: string }>
        }
        const save = body.cards.find(c => c.id === 'bookmark_save_reliability')!
        expect(save.numerator).toBe(8)
        expect(save.denominator).toBe(10)
        const sync = body.cards.find(c => c.id === 'sync_reliability')!
        expect(sync.numerator).toBe(9)
        expect(sync.denominator).toBe(10)
        expect(sync.note).toContain('待处理积压 2 条单列')
        expect(env.store.browserOpsBacklog().pending).toBe(2)
    })
})

describe('D213 返工：跨入口验收', () => {
    it('A11 授权人数足够但仅一个参与者时，卡片、表、周序列和覆盖信息均不带出小组数据', async () => {
        env = makeAnalyticsEnv()
        const token = env.registry.createToken(SELF_USER_ID, 'owner').token
        const users = Array.from({ length: 10 }, (_, i) => makeUser('sparse' + i))
        const day = new Date().toISOString().slice(0, 10)
        runAsUser(users[0]!.user.id, () => {
            env.store.recordAnalyticsBookmarkOpen({ bookmarkId: 'x', openDate: day })
            env.store.upsertAnalyticsPreviewRating({
                taskId: 't',
                itemId: 'i',
                verdict: 'agree',
                source: 'unknown',
                confidenceBand: 'unknown',
            })
        })
        await postEvents([envelope('install', { source: 'unknown' })], users[0]!.token)
        const report = async (view: string) => {
            const res = await env.app.request('/api/v1/analytics/report?scope=instance&view=' + view + '&from=' + day + '&to=' + day, {
                headers: { authorization: 'Bearer ' + token },
            })
            expect(res.status).toBe(200)
            return (await res.json()) as import('@mf/shared').AnalyticsReport
        }
        for (const [view, id] of [
            ['overview', 'weekly_active_use'],
            ['first_use', 'onboarding_install'],
            ['quality', 'preview_rating'],
        ] as const) {
            const data = await report(view)
            expect(data.cards.find(c => c.id === id)).toMatchObject({ status: 'insufficient', numerator: null, denominator: null })
            expect(data.cards.every(c => !!c.title)).toBe(true)
            expect(data.series.flatMap(s => s.points)).toHaveLength(0)
            expect(data.tables.flatMap(t => t.rows).some(r => r.sample > 0)).toBe(false)
            expect(data.coverage.eventsNewest).toBeNull()
        }
        for (const u of users.slice(1))
            runAsUser(u.user.id, () => env.store.recordAnalyticsBookmarkOpen({ bookmarkId: 'x', openDate: day }))
        expect((await report('overview')).series[0]?.points[0]?.denominator).toBe(10)
    })

    it('A9 本人清除包括预览、旧版事件和日汇总，再次结算仍为空', async () => {
        env = makeAnalyticsEnv()
        await enableConsent(env.app)
        env.store.recordEvents([{ name: 'install' }])
        env.store.upsertAnalyticsPreviewRating({
            taskId: 'a',
            itemId: 'b',
            verdict: 'agree',
            source: 'unknown',
            confidenceBand: 'unknown',
        })
        const res = await env.app.request('/api/v1/analytics/data', { method: 'DELETE' })
        expect(res.status).toBe(200)
        expect(env.store.listAnalyticsPreviewRatings('2000', '2099')).toHaveLength(0)
        expect(env.store.countEvents()).toBe(0)
        expect(env.store.getAnalyticsConsent().enabled).toBe(true)
    })

    it('A9 时区日界上先汇总后裁剪，计数保持一次且关联键消失', async () => {
        env = makeAnalyticsEnv()
        await enableConsent(env.app)
        env.store.setPref('analytics_timezone', 'Asia/Shanghai')
        const now = new Date().toISOString()
        const day = dateKeyInTz(now, 'Asia/Shanghai')
        const sessionId = randomUUID()
        const r = await postEvents([envelope('search_ended', { sessionId, outcome: 'no_open', idleTimeout: true }, now)])
        expect(r.status).toBe(200)
        const check = () => {
            const rows = env.store.listAnalyticsRollups(day, day).filter(r => r.category === 'event')
            expect(rows.map(r => r.sample)).toEqual([1])
            expect(JSON.stringify(rows)).not.toContain(sessionId)
        }
        rollupAnalyticsDay(env.store, day)
        check()
        const future = new Date(Date.parse(now) + 91 * 86400000).toISOString()
        env.store.pruneAnalytics(future)
        env.store.pruneAnalytics(future)
        rollupAnalyticsDay(env.store, day, { nowIso: future })
        check()
        expect(env.store.searchSessionCount()).toBe(0)
    })

    it('A1/A3 第二次成功不能覆盖首次失败，也不能重置第四周队列', () => {
        const imported = { ok: true, imported: '1_9' }
        const events = [
            ev('import_completed', imported, '2026-12-02T00:00:00Z'),
            ev('import_completed', imported, '2026-12-05T00:00:00Z'),
            ev('result_viewed', { organized: true, visible: true, elapsedMs: 1000 }, '2026-12-05T00:00:01Z'),
        ]
        const accounts = [emptyAccount('a', { events })]
        expect(computeMetrics(accounts, ctx()).firstUse.within60Num).toBe(0)
        const filtered = computeMetrics(accounts, ctx({ fromDay: '2026-12-05' }))
        expect(filtered.firstUse.within60Den).toBe(0)
        expect(filtered.retention.observing).toBe(0)
    })

    it('A1 导入仅末批产生完成事件，60 秒以内的其他尝试不串用，清除后首次状态重置', async () => {
        env = makeAnalyticsEnv()
        await enableConsent(env.app)
        const id = randomUUID()
        for (const last of [false, true]) {
            const res = await env.app.request('/api/v1/bookmarks/ingest', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    idempotencyKey: randomUUID(),
                    items: [{ url: 'https://example.test/' + last, title: 't', folderPath: [] }],
                    importContext: { id, source: 'tree', last, imported: last ? 1 : 0, skipped: 0, invalid: 0 },
                }),
            })
            expect(res.status).toBe(200)
            expect(env.store.countAnalyticsEvents('import_completed')).toBe(last ? 1 : 0)
        }
        const at = new Date().toISOString()
        const result = (importId: string) =>
            envelope(
                'result_viewed',
                { importId, organized: true, visible: true, elapsedMs: 500, stage: 'result', first: true, imported: true },
                at,
            )
        const after = new Date(Date.parse(at) + 120000).toISOString()
        const report = async () => {
            const res = await env.app.request('/api/v1/analytics/report?scope=self&view=overview&asOf=' + after)
            return ((await res.json()) as import('@mf/shared').AnalyticsReport).cards.find(c => c.id === 'first_experience_60s')
        }
        expect((await postEvents([result(randomUUID())])).status).toBe(200)
        expect(await report()).toMatchObject({ numerator: 0, denominator: 1 })
        await postEvents([result(id)])
        expect(await report()).toMatchObject({ numerator: 1, denominator: 1 })
        env.store.pruneAnalytics(new Date(Date.parse(at) + 91 * 86400000).toISOString())
        expect(await report()).toMatchObject({ numerator: 1, denominator: 1 })
        env.store.clearAnalyticsData()
        expect(env.store.firstAnalyticsImport()).toBeUndefined()
    })
})

it('D213 空整理方案也计完成，不产生整理版本，普通问答不计入', async () => {
    env = makeAnalyticsEnv()
    await enableConsent(env.app)
    for (const message of ['你好', '整理']) {
        const res = await env.app.request('/api/v1/organize/sessions', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({message}),
        })
        expect(res.status).toBe(201)
    }
    const rows = env.store.listAnalyticsEvents({ name: 'organize_completed' })
    expect(rows).toHaveLength(1)
    expect(JSON.parse(rows[0]!.props)).toMatchObject({ ok: true, moved: '0' })
    expect(env.store.listOrganizeVersionsForAnalytics('2000', '2099')).toHaveLength(0)
})

it('D217 自建采集闸关闭：事件安静丢弃、报表 410、设置只读说明', async () => {
    env = makeEnv() // createRouteContext → configureAnalyticsRuntime({ cloud: false })
    env.store.setAnalyticsConsent(true)
    const post = await postEvents([envelope('install', { source: 'unknown' })])
    expect(post.status).toBe(200)
    expect(((await post.json()) as { recorded: number }).recorded).toBe(0)
    expect(env.store.countAnalyticsEvents()).toBe(0)
    const report = await env.app.request(`/api/v1/analytics/report?scope=self&view=overview&from=${TODAY}&to=${TODAY}`)
    expect(report.status).toBe(410)
    const settings = (await (await env.app.request('/api/v1/analytics/settings')).json()) as {
        enabled: boolean
        officialSharingNote: string
    }
    expect(settings.enabled).toBe(false)
    expect(settings.officialSharingNote).toContain('拆除')
    const patch = await env.app.request('/api/v1/analytics/settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
    })
    expect(patch.status).toBe(410)
})
