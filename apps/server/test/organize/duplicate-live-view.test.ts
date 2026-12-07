/**
 * D109 回归锁：「重复」页签实时视图与「合并全部」同源——页签列什么、合并就合什么，
 * 且不依赖任何「扫描」动作。此前页签读落库的 duplicate_scan 报告快照，而全仓没有入口重新生成它：
 * 真实实例的快照停在 12 天前——合并后页签纹丝不动，新进的重复永远不出现。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => env?.cleanup())

interface LiveDup {
    groups: number
    suggestions: Array<{
        keep: string
        title: string
        dupes: string[]
        items: Array<{ id: string; title: string; url: string; added_at: string; isKeep: boolean }>
    }>
}

async function live(): Promise<LiveDup> {
    const res = await env.app.request('/api/v1/maintenance/duplicates')
    expect(res.status).toBe(200)
    return (await res.json()) as LiveDup
}

async function ingest(key: string, items: Array<{ url: string; title: string }>): Promise<void> {
    const res = await env.app.request('/api/v1/bookmarks/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            idempotencyKey: key,
            items: items.map(i => ({ ...i, folderPath: ['杂项'] })),
        }),
    })
    expect(res.status).toBe(200)
}

/** 合并全部（管理台按钮发出的同一请求） */
async function mergeAll(): Promise<{ status: string; applied?: number; versionId?: string }> {
    const res = await env.app.request('/api/v1/organize/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '合并重复' }),
    })
    expect(res.status).toBe(201)
    return (await res.json()) as { status: string; applied?: number; versionId?: string }
}

describe('D109 重复页签实时视图：不跑任何「扫描」也反映当下', () => {
    it('新进重复立刻出现 → 合并后立刻消失 → 撤销后如实回来', async () => {
        env = makeEnv(null)
        // 全新库：没有任何 duplicate_scan 报告，页签也必须给出确定结果（曾因无人生成报告而永远转圈）
        expect((await live()).groups).toBe(0)

        await ingest('d109-live-a', [
            { url: 'https://dup-d109.example.com/x/one', title: '重复页' },
            { url: 'https://dup-d109.example.com/x/two', title: '重复页' },
            // 同域不同题 / 同题不同域 都不是重复
            { url: 'https://dup-d109.example.com/x/three', title: '另一个页' },
            { url: 'https://other-d109.example.org/y/one', title: '重复页' },
        ])
        const before = await live()
        expect(before.groups).toBe(1)
        const group = before.suggestions[0]!
        expect(group.title).toBe('重复页')
        expect(group.dupes).toHaveLength(1)
        // 行明细齐全且与 keep/dupes 自洽（页签的站点图标与「重复副本」行靠它渲染）
        expect(group.items.map(i => i.id)).toEqual([group.keep, ...group.dupes])
        expect(group.items.filter(i => i.isKeep).map(i => i.id)).toEqual([group.keep])

        // 合并全部 → 不重新「扫描」，实时视图立刻归零
        const merged = await mergeAll()
        expect(merged).toMatchObject({ status: 'applied', applied: 1 })
        expect((await live()).groups).toBe(0)

        // 合并后又收进一组新的重复 → 实时视图立刻报出（快照式报告永远看不到）
        await ingest('d109-live-b', [
            { url: 'https://dup2-d109.example.com/a', title: '新重复页' },
            { url: 'https://dup2-d109.example.com/b', title: '新重复页' },
        ])
        const after = await live()
        expect(after.groups).toBe(1)
        expect(after.suggestions[0]!.title).toBe('新重复页')

        // 撤销合并 → 被软归档的副本回到库内，页签如实重新列出那一组
        const undo = await env.app.request(`/api/v1/organize/rollback/${merged.versionId}`, { method: 'POST' })
        expect(undo.status).toBe(200)
        const restored = await live()
        expect(restored.groups).toBe(2)
        expect(restored.suggestions.map(g => g.title).sort()).toEqual(['新重复页', '重复页'])
    })

    it('页签标为「保留」的那条 = 合并后实际留下的那条（同毫秒收藏也一致）', async () => {
        env = makeEnv(null)
        await ingest('d109-tie', [
            { url: 'https://tie-d109.example.com/a', title: '同刻重复页' },
            { url: 'https://tie-d109.example.com/b', title: '同刻重复页' },
        ])
        // 两条拨到完全相同的 added_at（同批导入的真实形态）——展示与执行此前各排一遍、平局规则不同
        env.store.db
            .prepare('UPDATE bookmarks SET added_at = ? WHERE title = ?')
            .run('2026-01-01T00:00:00.000Z', '同刻重复页')

        const shown = (await live()).suggestions[0]!
        await mergeAll()

        const rows = env.store.db
            .prepare('SELECT id, archived_into FROM bookmarks WHERE title = ?')
            .all('同刻重复页') as Array<{ id: string; archived_into: string | null }>
        expect(rows).toHaveLength(2)
        const kept = rows.find(r => r.archived_into === null)!
        const archived = rows.find(r => r.archived_into !== null)!
        expect(kept.id).toBe(shown.keep)
        expect(archived.archived_into).toBe(shown.keep)
        expect((await live()).groups).toBe(0)
    })

    it('快照通道已退役：不再产出/不可再把旧快照当现状读取', async () => {
        env = makeEnv(null)
        const run = await env.app.request('/api/v1/maintenance/duplicates/run', { method: 'POST' })
        expect(run.status).toBe(404)
        const stale = await env.app.request('/api/v1/maintenance/report/latest?type=duplicate_scan')
        // 存量库里还躺着历史快照行——必须明确拒绝并指向实时端点，不能悄悄返回过去的清单
        expect(stale.status).toBe(410)
        const body = (await stale.json()) as { error: string; hint: string }
        expect(body.error).toBe('report_type_retired')
        expect(body.hint).toContain('/maintenance/duplicates')
    })
})
