/**
 * 任务 E 补充：HTML/表单导入统计与落库一致（skipped_invalid 分列）。
 * 文件曾缺失导致「未跑」——本回归永久挂在隔离 AUTH fixture。
 */
import { expect, test } from '@playwright/test'
import { AUTH_BASE, FIXTURE_ADMIN, startAuthServer, stopServer } from './fixtures'

test.beforeAll(async () => {
    await startAuthServer()
})

test.afterAll(() => stopServer())

async function token(): Promise<string> {
    const r = await fetch(`${AUTH_BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(FIXTURE_ADMIN),
    })
    expect(r.ok).toBeTruthy()
    return ((await r.json()) as { token: string }).token
}

test('HTML 导入：无效与重复分列 skipped_invalid / skipped_duplicate，映射目录保留', async ({ request }) => {
    const t = await token()
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
<DT><H3>导入目录甲</H3>
<DL><p>
<DT><A HREF="https://import-form.example/ok">有效书签</A>
<DT><A HREF="not-a-url">无效书签</A>
<DT><A HREF="https://import-form.example/ok">重复书签</A>
</DL><p>
</DL><p>`
    const res = await request.post(`${AUTH_BASE}/api/v1/bookmarks/ingest/html`, {
        headers: {
            Authorization: `Bearer ${t}`,
            'content-type': 'text/html',
            'Idempotency-Key': `import-form-${Date.now()}`,
        },
        data: html,
    })
    expect(res.ok()).toBeTruthy()
    const body = (await res.json()) as {
        imported: number
        skipped_duplicate: number
        skipped_invalid: number
        total: number
    }
    expect(body).toMatchObject({ imported: 1, skipped_duplicate: 1, skipped_invalid: 1, total: 3 })

    const folders = await request.get(`${AUTH_BASE}/api/v1/folders`, {
        headers: { Authorization: `Bearer ${t}` },
    })
    const list = (await folders.json()) as Array<{ name: string }>
    expect(list.some(f => f.name === '导入目录甲')).toBeTruthy()
})
