/**
 * D156 分类池膨胀治理：事前同义闸 + 涓流体检建议 + 显式合并可撤销。
 *
 * 回测背景（design §2.0）：语义阈值不能做自动闸（真实库 0.90 以上 26 对全不同义）；
 * 自动类判据只认名称归一相等，语义分只进建议清单由人拍板。本测试锁四条不变量：
 *  1. AI 拟新建同义目录 → 落已有目录，不新建（inbox 汇聚点）；
 *  2. 用户直建目录（不拦）→ patrol 事后检出为建议；
 *  3. 合并写 organize_version 且 rollback 完整逆放（目录树回归 + 书签回原目录）；
 *  4. dismissed 建议不复活。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => env?.cleanup())

async function req(path: string, init?: RequestInit): Promise<{ status: number; body: any }> {
    const res = await env.app.request(`/api/v1${path}`, {
        headers: { 'content-type': 'application/json' },
        ...init,
    })
    return { status: res.status, body: await res.json().catch(() => ({})) }
}

async function addBookmark(folderId: string, host: string): Promise<string> {
    const bm = env.store.createBookmark({
        folderId,
        urlRaw: `https://${host}`,
        urlCanonical: `https://${host}/`,
        title: host,
    })
    return bm.id
}

describe('D156 事前同义闸（只拦 AI 自动新建）', () => {
    it('收纳盒落点：拟建「开发」命中已有「B 开发」，零新建', async () => {
        env = await makeEnv()
        const { store, pipeline } = env
        const dev = store.createFolder('B 开发', null, 'user')
        const before = store.listFolders().length
        const target = pipeline.ensureCategoryFolder('开发')
        expect(target.id).toBe(dev.id)
        expect(store.listFolders().length).toBe(before)
    })

    it('同级精确复用优先于全库同义（不跨父误落）', async () => {
        env = await makeEnv()
        const { store, pipeline } = env
        const root = store.createFolder('设计', null, 'user')
        const tools = store.createFolder('工具', root.id, 'user')
        const otherTools = store.createFolder('工具', null, 'user')
        const target = pipeline.ensureCategoryFolder('设计/工具')
        expect(target.id).toBe(tools.id)
        expect(target.id).not.toBe(otherTools.id)
    })

    it('真实同义形态：空白/大小写差异视为同名（AI工具 vs AI 工具）', async () => {
        env = await makeEnv()
        const { store, pipeline } = env
        const ai = store.createFolder('AI工具', null, 'user')
        const before = store.listFolders().length
        expect(pipeline.ensureCategoryFolder('AI 工具').id).toBe(ai.id)
        expect(store.listFolders().length).toBe(before)
    })

    it('语义相近但不同名不因闸而合（前端 vs 药端——回测证伪的反例）', async () => {
        env = await makeEnv()
        const { store, pipeline } = env
        store.createFolder('前端', null, 'user')
        const t = pipeline.ensureCategoryFolder('后端')
        const created = store.getFolder(t.id)!
        expect(created.name).toBe('后端')
        expect(created.parent_id).toBeNull()
    })
})

describe('D156 涓流体检：用户建的目录事后检出（不拦用户）', () => {
    it('两个同义目录（用户直建）→ 建议出现 → 合并后书签聚拢、目录减少', async () => {
        env = await makeEnv()
        const { store } = env
        const a = store.createFolder('开发', null, 'user')
        const b = store.createFolder('B 开发', null, 'user') // 归一后同名
        // D156 涓流门槛：每目录 ≥3 条书签才有语义依据（PATROL_MIN_BOOKMARKS），首条另存作断言锚点
        const bmA = await addBookmark(a.id, 'a1.example.com')
        await addBookmark(a.id, 'a2.example.com')
        await addBookmark(a.id, 'a3.example.com')
        const bmB = await addBookmark(b.id, 'b1.example.com')
        await addBookmark(b.id, 'b2.example.com')
        await addBookmark(b.id, 'b3.example.com')

        const scan = await req('/folders/synonym-suggestions/scan', { method: 'POST' })
        expect(scan.status).toBe(200)
        const list = await req('/folders/synonym-suggestions')
        const suggestions = list.body.suggestions as Array<{ id: string; from_folder_id: string; to_folder_id: string }>
        const pair = suggestions.find(
            s =>
                [s.from_folder_id, s.to_folder_id].every(id => id === a.id || id === b.id) &&
                s.from_folder_id !== s.to_folder_id,
        )
        expect(pair).toBeTruthy()

        const merged = await req('/folders/merge', {
            method: 'POST',
            body: JSON.stringify({ fromFolderId: pair!.from_folder_id, toFolderId: pair!.to_folder_id }),
        })
        expect(merged.status).toBe(200)
        expect(store.getFolder(pair!.from_folder_id)).toBeUndefined()
        expect(store.getBookmark(bmA)?.folder_id).toBe(pair!.to_folder_id)
        expect(store.getBookmark(bmB)?.folder_id).toBe(pair!.to_folder_id)
    })

    it('dismissed 不复活', async () => {
        env = await makeEnv()
        const { store } = env
        const a = store.createFolder('笔记', null, 'user')
        const b = store.createFolder(' 笔记 ', null, 'user') // 归一后同名
        for (const h of ['n1', 'n2', 'n3']) await addBookmark(a.id, `${h}.example.com`)
        for (const h of ['m1', 'm2', 'm3']) await addBookmark(b.id, `${h}.example.com`)
        await req('/folders/synonym-suggestions/scan', { method: 'POST' })
        const first = (await req('/folders/synonym-suggestions')).body.suggestions as Array<{ id: string }>
        expect(first.length).toBeGreaterThan(0)
        await req(`/folders/synonym-suggestions/${first[0]!.id}/dismiss`, { method: 'POST' })
        await req('/folders/synonym-suggestions/scan', { method: 'POST' })
        const after = (await req('/folders/synonym-suggestions')).body.suggestions as Array<{ id: string }>
        expect(after.some(s => s.id === first[0]!.id)).toBe(false)
    })
})

describe('D156 合并撤销（红线③：写版本、可逆放）', () => {
    it('合并 → 版本撤销 → 目录树与书签完整回归', async () => {
        env = await makeEnv()
        const { store, organize } = env
        const from = store.createFolder('临时分类', null, 'user')
        const sub = store.createFolder('子目录', from.id, 'user')
        const to = store.createFolder('正式分类', null, 'user')
        const bm1 = await addBookmark(from.id, 'x.example.com')
        const bm2 = await addBookmark(sub.id, 'y.example.com')

        const r = await req('/folders/merge', {
            method: 'POST',
            body: JSON.stringify({ fromFolderId: from.id, toFolderId: to.id }),
        })
        expect(r.status).toBe(200)
        expect(r.body.versionId).toBeTruthy()
        expect(store.getFolder(from.id)).toBeUndefined()
        // 相对结构保留：Y 在「正式分类/子目录」下
        const mergedSub = store.listFolders().find(f => f.name === '子目录' && f.parent_id === to.id)
        expect(mergedSub).toBeTruthy()
        expect(store.getBookmark(bm2)?.folder_id).toBe(mergedSub!.id)

        // 撤销：复用既有 rollback 内核（逆序 → 先复活目录树，再移回书签）
        const undo = organize.rollback(r.body.versionId)
        expect(undo.reversed).toBeGreaterThan(0)
        expect(store.getFolder(from.id)).toBeTruthy()
        expect(store.getBookmark(bm1)?.folder_id).toBe(from.id)
        expect(store.getBookmark(bm2)?.folder_id).toBe(sub.id)
    })

    it('合并到自身 / 系统目录 → 结构化 error 不 500', async () => {
        env = await makeEnv()
        const { store } = env
        const a = store.createFolder('甲', null, 'user')
        const inbox = store.createFolder('📥 收纳盒', null, 'user', true)
        const same = await req('/folders/merge', {
            method: 'POST',
            body: JSON.stringify({ fromFolderId: a.id, toFolderId: a.id }),
        })
        expect(same.status).toBe(400)
        expect(same.body.error).toBe('same_folder')
        const sys = await req('/folders/merge', {
            method: 'POST',
            body: JSON.stringify({ fromFolderId: a.id, toFolderId: inbox.id }),
        })
        expect(sys.status).toBe(400)
        expect(sys.body.error).toBe('system_folder')
    })
})
