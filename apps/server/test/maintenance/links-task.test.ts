/** D105 失效检测后台任务：启动即返回 / 全量检（>20 回退锁）/ 目录范围 / 停止 / 重启续跑 */
import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import { makeEnv, waitForTaskDone, type TestEnv } from '../test-env'
import { LinkCheckTaskService, LINK_CHECK_BATCH_SIZE } from '../../src/services/maintenance/links-task'
import { runAsUser } from '../../src/db/tenancy'

let env: TestEnv
afterEach(() => env?.cleanup())

interface TaskView {
    id: string
    scope_folder_id: string | null
    scope_label: string
    status: string
    total: number
    checked: number
    dead: number
    suspect: number
    normal: number
    skipped: number
}

/** 本地"正常站"（真实监听 → HEAD 200 → normal） */
async function startAliveServer(port: number): Promise<http.Server> {
    const s = http.createServer((_q, r) => {
        r.writeHead(200).end('ok')
    })
    await new Promise<void>(r => s.listen(port, r))
    return s
}

async function ingest(env: TestEnv, key: string, items: Array<{ url: string; title: string; folderPath?: string[] }>) {
    await env.app.request('/api/v1/bookmarks/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: key, items }),
    })
}

async function startTask(
    env: TestEnv,
    folderId?: string,
): Promise<{ status: number; body: { created: boolean; existing: boolean; task: TaskView } }> {
    const res = await env.app.request('/api/v1/maintenance/links/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(folderId ? { folderId } : {}),
    })
    return { status: res.status, body: (await res.json()) as { created: boolean; existing: boolean; task: TaskView } }
}

async function foldersByName(env: TestEnv): Promise<Map<string, string>> {
    const rows = (await (await env.app.request('/api/v1/folders')).json()) as Array<{ id: string; name: string }>
    return new Map(rows.map(f => [f.name, f.id]))
}

describe('POST /maintenance/links/run（D105 后台任务）', () => {
    it('启动即返回 202；范围超出旧上限（>20 条）全量检完——旧 limit=20/50 上限的回退锁', async () => {
        env = makeEnv()
        const alive = await startAliveServer(31811)
        // 26 条（alive 与 loopback 快速拒连混布）——旧 SSE 契约 web 端硬编码 20、服务端上限 50
        const items = Array.from({ length: 26 }, (_, i) =>
            i % 2 === 0
                ? { url: `http://127.0.0.1:31811/alive-${i}`, title: `可达 ${i}` }
                : { url: `http://127.0.0.1:59998/dead-${i}`, title: `死链 ${i}` },
        )
        await ingest(env, 'links-task-bulk', items)
        const { status, body } = await startTask(env)
        expect(status).toBe(202)
        expect(body.created).toBe(true)
        expect(body.task.total).toBe(26)

        const st = await waitForTaskDone(env)
        expect(st.task?.status).toBe('done')
        expect(st.task?.checked).toBe(26) // 旧实现只检 20 条——此断言在旧代码上确实红
        expect(st.task?.normal).toBe(13)
        expect(st.task?.dead).toBe(13)
        // 明细回放非空（进度 UI 数据源）
        expect(st.recent.length).toBeGreaterThan(0)
        // 任务终态后书签状态已落库
        expect(env.store.countBookmarks().dead).toBe(13)
        alive.close()
    })

    it('目录级范围：folderId = 目录子树；范围外书签不被探测', async () => {
        env = makeEnv()
        const alive = await startAliveServer(31812)
        await ingest(env, 'links-task-scope', [
            { url: 'http://127.0.0.1:31812/in-a-1', title: 'A 内 1', folderPath: ['范围A'] },
            { url: 'http://127.0.0.1:31812/in-a-2', title: 'A 内 2', folderPath: ['范围A'] },
            { url: 'http://127.0.0.1:31812/in-a-3', title: 'A 内 3', folderPath: ['范围A', '子'] },
            { url: 'http://127.0.0.1:59999/out-b', title: 'B 内', folderPath: ['范围B'] },
        ])
        const folders = await foldersByName(env)
        const aId = folders.get('范围A')
        expect(aId).toBeTruthy()

        const { body } = await startTask(env, aId)
        expect(body.created).toBe(true)
        expect(body.task.scope_label).toBe('范围A')
        expect(body.task.total).toBe(3) // 子树含「范围A/子」；范围B 不进

        const st = await waitForTaskDone(env)
        expect(st.task?.status).toBe('done')
        expect(st.task?.checked).toBe(3)
        expect(st.task?.normal).toBe(3)
        // 范围外书签未被触碰（last_checked_at 仍空）
        const all = env.store.listBookmarks({ limit: 100 })
        const outB = all.find(b => b.title === 'B 内')
        expect(outB?.last_checked_at ?? null).toBeNull()
        alive.close()
    })

    it('活动任务幂等：再次 start 返回同一任务不并行；终态后可再开新任务', async () => {
        env = makeEnv()
        const alive = await startAliveServer(31813)
        await ingest(env, 'links-task-idem', [
            { url: 'http://127.0.0.1:31813/a', title: 'A' },
            { url: 'http://127.0.0.1:59998/b', title: 'B' },
        ])
        const first = await startTask(env)
        expect(first.body.created).toBe(true)
        const second = await startTask(env, undefined)
        expect(second.status).toBe(200)
        expect(second.body.created).toBe(false)
        expect(second.body.existing).toBe(true)
        expect(second.body.task.id).toBe(first.body.task.id)

        await waitForTaskDone(env)
        const third = await startTask(env)
        expect(third.body.created).toBe(true) // 终态后开新任务
        await waitForTaskDone(env)
        alive.close()
    })

    it('软停止：已检条目与计数保留；停止后可开新任务', async () => {
        env = makeEnv()
        // 慢站（1.2s 才应答）制造可捕捉的在途窗口
        const slow = http.createServer((_q, r) => {
            setTimeout(() => {
                r.writeHead(200).end('ok')
            }, 1200)
        })
        await new Promise<void>(r => slow.listen(31814, r))
        await ingest(
            env,
            'links-task-stop',
            Array.from({ length: 12 }, (_, i) => ({ url: `http://127.0.0.1:31814/slow-${i}`, title: `慢站 ${i}` })),
        )
        const { body } = await startTask(env)
        expect(body.created).toBe(true)
        // 等首批在途后请求停止
        await new Promise(r => setTimeout(r, 600))
        const stopRes = await env.app.request('/api/v1/maintenance/links/stop', { method: 'POST' })
        const stopped = (await stopRes.json()) as { task: TaskView | null }
        expect(stopped.task?.status).toBe('stopping')

        const st = await waitForTaskDone(env)
        expect(st.task?.status).toBe('stopped')
        expect(st.task?.checked).toBeLessThan(12)
        expect(st.task?.checked).toBeGreaterThan(0)
        // 部分进度已落库可查（页面切换/重启语义一致）
        expect(env.store.latestLinkTask()?.status).toBe('stopped')

        // 停止后可再开新任务：新任务 = 用户语义的「重新检测」，范围内全量重检
        // （待检判据 last_checked_at < started_at 只为同一任务行的重启续跑服务）
        const again = await startTask(env)
        expect(again.body.created).toBe(true)
        const st2 = await waitForTaskDone(env)
        expect(st2.task?.status).toBe('done')
        expect(st2.task?.checked).toBe(12)
        slow.close()
    }, 30_000)

    it('重启续跑：running 遗留任务按 last_checked_at < started_at 判据接着检（新实例接管）', async () => {
        env = makeEnv()
        const alive = await startAliveServer(31815)
        await ingest(
            env,
            'links-task-resume',
            Array.from({ length: LINK_CHECK_BATCH_SIZE + 5 }, (_, i) => ({
                url: `http://127.0.0.1:31815/r-${i}`,
                title: `续跑 ${i}`,
            })),
        )
        // 直接制造「进程重启时刻」的任务快照：任务进行中 + 一部分已检（last_checked_at > started_at）
        const startedAt = new Date(Date.now() - 60_000).toISOString()
        runAsUser('self', () => {
            env.store.createLinkTask({
                id: 'task-resume-1',
                scope_folder_id: null,
                scope_label: '全部书签',
                status: 'running',
                total: 30,
                checked: 7,
                dead: 0,
                suspect: 0,
                normal: 7,
                skipped: 0,
                error: null,
                report_id: null,
                started_at: startedAt,
                finished_at: null,
            })
            const all = env.store.listBookmarks({ limit: 100 })
            for (const bm of all.slice(0, 7)) {
                env.store.updateBookmark(bm.id, { last_checked_at: new Date().toISOString() })
            }
        })
        // 新实例（空运行器注册表 = 重启后的进程）接管续跑——守卫与 makeEnv 同口径（回环放行）
        const revived = new LinkCheckTaskService(env.store, {
            guardConfig: { mode: 'selfhosted_allowlist', allowedCidrs: ['127.0.0.0/8', '::1/128'] },
        })
        revived.startResumer()

        const st = await waitForTaskDone(env)
        expect(st.task?.id).toBe('task-resume-1')
        expect(st.task?.status).toBe('done')
        // 已检的 7 条不被重检：7 + 23 = 30 全量收敛
        expect(st.task?.checked).toBe(30)
        alive.close()
    }, 30_000)

    it('不存在目录的 folderId → 404', async () => {
        env = makeEnv()
        const { status, body } = await startTask(env, 'no-such-folder')
        expect(status).toBe(404)
        expect((body as unknown as { error: string }).error).toBe('folder_not_found')
    })

    it('D231：摘要与新写入的检测报告都不含归档建议清单', async () => {
        env = makeEnv()
        const alive = await startAliveServer(31813)
        await ingest(env, 'links-task-d231', [{ url: 'http://127.0.0.1:31813/ok', title: '可达' }])

        const before = await env.app.request('/api/v1/maintenance/links/summary')
        expect(before.status).toBe(200)
        const beforeBody = (await before.json()) as Record<string, unknown>
        expect(beforeBody).toEqual({ dead: 0, suspect: 0, lastCheck: null, scopeChecked: false })
        expect(beforeBody).not.toHaveProperty('archiveCandidates')

        const { status } = await startTask(env)
        expect(status).toBe(202)
        const st = await waitForTaskDone(env)
        expect(st.task?.status).toBe('done')

        const after = await env.app.request('/api/v1/maintenance/links/summary')
        const afterBody = (await after.json()) as {
            dead: number
            suspect: number
            lastCheck: { at: string; checked: number } | null
        }
        expect(afterBody.dead).toBe(0)
        expect(afterBody.suspect).toBe(0)
        expect(afterBody.lastCheck?.checked).toBe(1)
        expect(afterBody).toHaveProperty('scopeChecked', true)
        expect(afterBody).not.toHaveProperty('archiveCandidates')

        const reportRes = await env.app.request('/api/v1/maintenance/report/latest?type=link_check')
        expect(reportRes.status).toBe(200)
        const report = (await reportRes.json()) as { findings: Record<string, unknown> }
        expect(report.findings).not.toHaveProperty('archiveCandidates')
        alive.close()
    })

    it('D246：选中目录时失效摘要、列表和一键归档与检测同为子树', async () => {
        env = makeEnv()
        await ingest(env, 'links-task-d246', [
            { url: 'http://127.0.0.1:59997/parent-ok', title: '父目录正常', folderPath: ['教育'] },
            { url: 'http://127.0.0.1:59997/child-dead', title: '子目录失效', folderPath: ['教育', 'K12'] },
            { url: 'http://127.0.0.1:59997/other-dead', title: '其他目录失效', folderPath: ['开发'] },
        ])
        const folders = await foldersByName(env)
        const eduId = folders.get('教育')
        const k12Id = folders.get('K12')
        const devId = folders.get('开发')
        expect(eduId && k12Id && devId).toBeTruthy()

        const child = env.store.listBookmarks({ folderId: k12Id, limit: 10 }).find(b => b.title === '子目录失效')
        const other = env.store.listBookmarks({ folderId: devId, limit: 10 }).find(b => b.title === '其他目录失效')
        expect(child && other).toBeTruthy()
        env.store.updateBookmark(child!.id, { status: 'dead' })
        env.store.updateBookmark(other!.id, { status: 'dead' })

        const summary = (await (
            await env.app.request(`/api/v1/maintenance/links/summary?folderId=${eduId}`)
        ).json()) as { dead: number; suspect: number; scopeChecked: boolean }
        expect(summary.dead).toBe(1)
        expect(summary.suspect).toBe(0)

        const page = (await (
            await env.app.request(`/api/v1/bookmarks/page?status=invalid&folderId=${eduId}&limit=20`)
        ).json()) as { total: number; items: Array<{ title: string }> }
        expect(page.total).toBe(1)
        expect(page.items.map(b => b.title)).toEqual(['子目录失效'])

        const archived = (await (
            await env.app.request('/api/v1/bookmarks/archive-dead', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ folderId: eduId }),
            })
        ).json()) as { archived: number }
        expect(archived.archived).toBe(1)
        expect(env.store.getBookmark(child!.id)?.status).toBe('archived')
        expect(env.store.getBookmark(other!.id)?.status).toBe('dead')
    })

    it('D248：403 不标失效、不进失效列表；521 标确认失效', async () => {
        env = makeEnv()
        const blocked = http.createServer((_q, r) => {
            r.writeHead(403).end('no')
        })
        const originDown = http.createServer((_q, r) => {
            r.writeHead(521).end('down')
        })
        await new Promise<void>(r => blocked.listen(31814, r))
        await new Promise<void>(r => originDown.listen(31815, r))
        await ingest(env, 'links-task-d248', [
            { url: 'http://127.0.0.1:31814/forbidden', title: '反爬页' },
            { url: 'http://127.0.0.1:31815/down', title: '源站挂了' },
        ])
        const { status } = await startTask(env)
        expect(status).toBe(202)
        const st = await waitForTaskDone(env)
        expect(st.task?.status).toBe('done')
        expect(st.task?.dead).toBe(1)
        expect(st.task?.suspect).toBe(0)

        const forbidden = env.store.listBookmarks({ limit: 10 }).find(b => b.title === '反爬页')
        const down = env.store.listBookmarks({ limit: 10 }).find(b => b.title === '源站挂了')
        expect(forbidden?.status).toBe('normal')
        expect(down?.status).toBe('dead')
        expect(down?.last_fail_reason).toContain('源站不可用')

        const page = (await (await env.app.request('/api/v1/bookmarks/page?status=invalid&limit=20')).json()) as {
            total: number
            items: Array<{ title: string }>
        }
        expect(page.total).toBe(1)
        expect(page.items.map(b => b.title)).toEqual(['源站挂了'])
        blocked.close()
        originDown.close()
    })
})
