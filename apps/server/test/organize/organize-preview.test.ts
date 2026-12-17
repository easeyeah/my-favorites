/**
 * 整理预览（待评估）集成测试（《整理预览与准确率评估》v3 §9 验收项的服务端部分）：
 *  - 零变更锁：预览停放期间书签 / 目录 / organize_version / changes 全部不变，review 不占执行槽；
 *  - 进入 review 的条件：有拟移动 / 拟转资料才停；零动作方案照常提交收尾（零变更）；
 *  - 「预览树 = 应用结果」不变量：树上每个节点 after 与应用后真实书签数逐一相等（无评估 / 有 👎 /
 *    不建级联 / 改名并入 / 关转资料 / 成组复算六种情形）；
 *  - 评估动作：👍👎 同一条计数一致；👎 后保留原位（rejected_in_preview）；非待评估态 409；保持条目 400；
 *  - 目录级操作：不建父目录级联否决后代新建节点；改名为同级现有目录名时预览树即时并入；
 *  - 抽检：固定种子两次请求同序；评过的不再出现；pool 与明细计数一致；
 *  - 就绪度：停放期间的变化如实计数，应用时跳过不覆盖；来源目录被删拒绝应用；
 *  - 放弃 / 取代 / 过期都是零变更终态；review 超期被保留裁剪转 discarded；
 *  - 多用户隔离；route 契约（GET /organize/tasks 带 review 字段；非 review 态评估 409）。
 *
 * 全部使用临时库与脚本化模型替身；不访问网络与真实收藏。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { makeEnv, type TestEnv } from '../test-env'
import { MockOps } from '../deployment/mock-ops'
import type { ChatMessage } from '../../src/services/organize/organize-task-plan'

let env: TestEnv
afterEach(() => {
    vi.restoreAllMocks()
    env?.cleanup()
    env = undefined as unknown as TestEnv
})

// ---------- 脚本化模型替身（与 organize-task.test.ts 同一标题脚本约定） ----------

const TITLE_RE = /^\[(site|content|unsure):([^/\]]*)(?:\/([^\]]+))?\]\s*(.*)$/
const CAT_RE = /\{cat:([^}]+)\}/
const cleanTitle = (t: string): string => t.replace(TITLE_RE, '$4').replace(CAT_RE, '').trim()

interface MapAnswer {
    key: string
    reuseId: string | null
    place?: 'inside' | 'top' | 'under'
    parentId?: string | null
    fallbackId?: string | null
}
interface Script {
    /** 主题名 → 映射回答；未列出的主题按「无合适现有目录、place=inside」处理 */
    map?: (nodes: Array<{ key: string; name: string; count: number }>) => MapAnswer[]
    consolidate?: (topics: Array<{ name: string }>) => unknown
}
function scriptedLlm(script: Script = {}): LlmClient {
    return {
        chatJson: async (messages: ChatMessage[]): Promise<unknown> => {
            const system = messages.find(m => m.role === 'system')?.content ?? ''
            const user = messages.find(m => m.role === 'user')?.content ?? ''
            if (system.includes('书签整理助手')) {
                const items = JSON.parse(user) as Array<{ index: number; title: string }>
                return {
                    results: items.map(it => {
                        const m = TITLE_RE.exec(it.title)
                        if (!m || !m[2])
                            return { index: it.index, use: 'unsure', topic: '', subtopic: '', confidence: 0.3 }
                        return { index: it.index, use: m[1], topic: m[2]!, subtopic: m[3] ?? '', confidence: 0.9 }
                    }),
                }
            }
            if (system.includes('合并语义相同')) {
                const topics = JSON.parse(user) as Array<{ name: string; subtopics?: Array<{ name: string }> }>
                if (script.consolidate) return script.consolidate(topics)
                return {
                    topics: topics.map(t => ({
                        name: t.name,
                        canonical: t.name,
                        subtopics: (t.subtopics ?? []).map(s => ({ name: s.name, canonical: s.name })),
                    })),
                }
            }
            if (system.includes('书签目录规划助手')) {
                const { nodes } = JSON.parse(user) as { nodes: Array<{ key: string; name: string; count: number }> }
                const answers = script.map?.(nodes)
                return {
                    nodes: nodes.map(n => {
                        const hit = answers?.find(a => a.key === n.key)
                        if (hit) return hit
                        return n.key.startsWith('t:')
                            ? { key: n.key, reuseId: null, place: 'inside' }
                            : { key: n.key, reuseId: null }
                    }),
                }
            }
            // 资料判定：content 标题都判为资料
            const { items } = JSON.parse(user) as { items: Array<{ index: number; title: string }> }
            return {
                results: items.map(it => ({
                    index: it.index,
                    material: it.title.includes('[content'),
                    confidence: 0.9,
                    category: (CAT_RE.exec(it.title)?.[1] ?? '默认分类').split('/'),
                })),
            }
        },
    } as unknown as LlmClient
}

const articleHtml = `<html><body><article>${'这是一段足够长的正文内容，用于验证资料识别与分类。'.repeat(30)}</article></body></html>`

/** 统一入口：带抓取替身（内容页转资料需要正文证据），不用逐例重复 */
function makeEnvLlm(script: Script = {}, opts: Parameters<typeof makeEnv>[2] = {}): TestEnv {
    return makeEnv(scriptedLlm(script), false, {
        crawlFetcher: async () => ({
            ok: true,
            status: 200,
            readBody: async () => Buffer.from(articleHtml),
            dispose: () => undefined,
        }),
        ...opts,
    })
}

// ---------- 测试辅助 ----------

type Bm = { id: string; title: string; folder_id: string }
type FolderRow = { id: string; name: string; parent_id: string | null }

async function ingest(items: Array<{ url: string; title: string; folderPath: string[] }>): Promise<void> {
    const res = await env.app.request('/api/v1/bookmarks/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: `preview-${Math.random()}`, items }),
    })
    expect(res.status).toBe(200)
}
const folders = async (): Promise<FolderRow[]> =>
    (await (await env.app.request('/api/v1/folders')).json()) as FolderRow[]
const allBookmarks = async (): Promise<Bm[]> => (await (await env.app.request('/api/v1/bookmarks')).json()) as Bm[]

async function post(path: string, body?: unknown): Promise<Response> {
    return env.app.request(`/api/v1${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
    })
}
async function patch(path: string, body?: unknown): Promise<Response> {
    return env.app.request(`/api/v1${path}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
    })
}
async function put(path: string, body?: unknown): Promise<Response> {
    return env.app.request(`/api/v1${path}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
    })
}
async function getJson<T>(path: string): Promise<T> {
    return (await (await env.app.request(`/api/v1${path}`)).json()) as T
}

const waitIdle = (): Promise<void> => env.organizeTasks.idle()
const view = (id: string): Promise<TaskView> => getJson<{ task: TaskView }>(`/organize/tasks/${id}`).then(r => r.task)

interface TaskView {
    id: string
    status: string
    scope: string
    folder_id: string
    folder_name: string
    total: number
    moved: number
    converted: number
    unchanged: number
    skipped: number
    failed: number
    error: string | null
    summary: string | null
    undo_status: string
    preview?: boolean
    review_ok?: number
    review_wrong?: number
    skip_convert?: boolean
    proposed?: { move: number; convert: number; keep: number; skip: number; fail: number }
}

/** 创建预览任务并等到待评估（规划在后台跑完，review 不占执行槽所以 idle 即停稳） */
async function previewTask(folderId: string | null, scope: 'folder' | 'library' = 'folder'): Promise<TaskView> {
    const res = await post('/organize/tasks', {
        ...(scope === 'library' ? { scope } : { folderId }),
        requestId: `pv-${Math.random()}`,
        preview: true,
    })
    expect(res.status).toBe(202)
    const { task } = (await res.json()) as { task: TaskView }
    await waitIdle()
    const t = await view(task.id)
    expect(t.status).toBe('review')
    return t
}

interface PreviewNodeView {
    key: string
    kind: string
    name: string
    path: string
    outside: boolean
    rejected: boolean
    belowThreshold: boolean
    now: number
    after: number
    plannedIn: number
    plannedOut: number
    children: PreviewNodeView[]
}
interface PreviewTreeResponse {
    task: TaskView
    summary: { move: number; convert: number; keep: number; newFolders: number; reusedFolders: number }
    verdict: { ok: number; wrong: number; pool: number }
    skipConverts: boolean
    tree: PreviewNodeView[]
    outside: PreviewNodeView[]
    materials: PreviewNodeView
}
const treeOf = (id: string): Promise<PreviewTreeResponse> => getJson(`/organize/tasks/${id}/preview`)

function findNode(nodes: PreviewNodeView[], key: string): PreviewNodeView | undefined {
    for (const n of nodes) {
        if (n.key === key) return n
        const hit = findNode(n.children, key)
        if (hit) return hit
    }
    return undefined
}
const itemsIn = (folderId: string): number =>
    (
        env.store.db
            .prepare(
                'SELECT COUNT(*) AS c FROM bookmarks WHERE archived_into IS NULL AND materialized_at IS NULL AND folder_id = ?',
            )
            .get(folderId) as { c: number }
    ).c
const folderByName = (rows: FolderRow[], name: string, parent?: string): FolderRow => {
    const hit = rows.find(f => f.name === name && (parent === undefined || f.parent_id === parent))
    if (!hit) throw new Error(`folder not found: ${name}`)
    return hit
}
const byTitle = (rows: Bm[], title: string): Bm => {
    const hit = rows.find(b => cleanTitle(b.title) === title)
    if (!hit) throw new Error(`bookmark not found: ${title}`)
    return hit
}
const versionCount = (): number =>
    (env.store.db.prepare('SELECT COUNT(*) AS c FROM organize_version').get() as { c: number }).c
const changeCount = (): number => (env.store.db.prepare('SELECT COUNT(*) AS c FROM changes').get() as { c: number }).c

/** 应用并等待提交收尾 */
async function apply(taskId: string): Promise<TaskView> {
    const res = await post(`/organize/tasks/${taskId}/apply`)
    expect(res.status).toBe(202)
    await waitIdle()
    return view(taskId)
}

// ---------- 用例 ----------

describe('整理预览 · 零变更与状态机', () => {
    it('预览停在待评估且零变更：书签 / 版本 / changes 不动，不占执行槽；review 不被继续/撤销语义误伤', async () => {
        env = makeEnvLlm()
        await ingest([
            { url: 'https://a.com/1', title: '[site:前端] 甲', folderPath: ['整理预览'] },
            { url: 'https://a.com/2', title: '[site:前端] 乙', folderPath: ['整理预览'] },
            { url: 'https://a.com/3', title: '[site:前端] 丙', folderPath: ['整理预览'] },
        ])
        const root = folderByName(await folders(), '整理预览')
        const beforeFolders = (await folders())
            .map(f => f.id)
            .sort()
            .join()
        const beforeBookmarks = (await allBookmarks())
            .map(b => `${b.id}:${b.folder_id}`)
            .sort()
            .join()
        const beforeVersions = versionCount()
        const beforeChanges = changeCount()

        const t = await previewTask(root.id)
        expect(t.preview).toBe(true)
        expect(t.proposed?.move).toBe(3)
        expect(env.store.activeOrganizeTask()).toBeUndefined() // review 不占执行槽：另起整理不被阻塞

        // 停放期间一切未动
        expect(
            (await folders())
                .map(f => f.id)
                .sort()
                .join(),
        ).toBe(beforeFolders)
        expect(
            (await allBookmarks())
                .map(b => `${b.id}:${b.folder_id}`)
                .sort()
                .join(),
        ).toBe(beforeBookmarks)
        expect(versionCount()).toBe(beforeVersions)
        expect(changeCount()).toBe(beforeChanges)

        // 放弃：零变更终态，不可再应用
        const discardRes = await post(`/organize/tasks/${t.id}/discard`)
        expect(discardRes.status).toBe(200)
        const discarded = await view(t.id)
        expect(discarded.status).toBe('discarded')
        expect(versionCount()).toBe(beforeVersions)
        const applyAgain = await post(`/organize/tasks/${t.id}/apply`)
        expect(applyAgain.status).toBe(409)
        expect(((await applyAgain.json()) as { error: string }).error).toBe('task_not_in_review')
    })

    it('零动作方案不进待评估：直接按现状收尾（completed，零变更）', async () => {
        env = makeEnvLlm()
        await ingest([
            { url: 'https://x.com/1', title: '[unsure:] 说不准一', folderPath: ['零动作'] },
            { url: 'https://x.com/2', title: '[unsure:] 说不准二', folderPath: ['零动作'] },
        ])
        const root = folderByName(await folders(), '零动作')
        const res = await post('/organize/tasks', {
            folderId: root.id,
            requestId: `pv-z-${Math.random()}`,
            preview: true,
        })
        expect(res.status).toBe(202)
        await waitIdle()
        const t = await view(((await res.json()) as { task: TaskView }).task.id)
        expect(t.status).toBe('completed_with_issues') // rule 判定路径之外，unsure 全部保留 → 有说明的完成
        expect(t.moved + t.converted).toBe(0)
        expect(versionCount()).toBe(0)
    })
})

describe('整理预览 · 预览树 = 应用结果', () => {
    it('无评估直接应用：树上每个节点 after 与真实书签数逐一相等（新建 + 复用 + 转资料）', async () => {
        env = makeEnvLlm()
        await ingest([
            { url: 'https://rustdesk.com/', title: '[site:远控] RustDesk', folderPath: ['C 硬件'] },
            { url: 'https://sill.example/', title: '[site:远控] Sill', folderPath: ['C 硬件'] },
            { url: 'https://tomaco.example/', title: '[site:远控] Tomaco', folderPath: ['C 硬件'] },
            {
                url: 'https://docs.example/long',
                title: '[content:部署]{cat:技术开发/容器部署} 部署手册',
                folderPath: ['C 硬件'],
            },
            { url: 'https://keep.example/1', title: '[unsure:] 保留甲', folderPath: ['C 硬件'] },
        ])
        const root = folderByName(await folders(), 'C 硬件')
        const t = await previewTask(root.id)

        const tree = await treeOf(t.id)
        expect(tree.summary.move).toBe(3)
        expect(tree.summary.convert).toBe(1)
        expect(tree.verdict.pool).toBe(4)
        const newNode = findNode(tree.tree, 'n:t:远控')
        expect(newNode).toBeDefined()
        expect(newNode!.after).toBe(3)
        expect(tree.materials.plannedIn).toBe(1)

        // 应用后逐一相等
        const done = await apply(t.id)
        expect(done.moved).toBe(3)
        expect(done.converted).toBe(1)
        const foldersNow = await folders()
        const created = foldersNow.find(f => f.name === '远控')
        expect(created).toBeDefined()
        expect(itemsIn(created!.id)).toBe(newNode!.after)
        expect(itemsIn(root.id)).toBe(findNode(tree.tree, `f:${root.id}`)!.after)
        expect(findNode(tree.tree, `f:${root.id}`)!.after).toBe(1) // 5 − 3 移动 − 1 转资料
    })

    it('👎 一条：树上数字立即变化，应用后该条保留原位（rejected_in_preview），其余照方案', async () => {
        env = makeEnvLlm()
        await ingest([
            { url: 'https://rustdesk.com/', title: '[site:远控] RustDesk', folderPath: ['来源目录'] },
            { url: 'https://sill.example/', title: '[site:远控] Sill', folderPath: ['来源目录'] },
            { url: 'https://tomaco.example/', title: '[site:远控] Tomaco', folderPath: ['来源目录'] },
            { url: 'https://ding.example/', title: '[site:远控] 叮叮', folderPath: ['来源目录'] },
        ])
        const root = folderByName(await folders(), '来源目录')
        const t = await previewTask(root.id)

        const tree = await treeOf(t.id)
        const newNode = findNode(tree.tree, 'n:t:远控')!
        expect(newNode.after).toBe(4)

        // 在目标节点的「移入」明细里标 👎 一条（4 条否 1 条剩 3 条，仍够成组门槛——整支不被复算连坐）
        const itemsRes = await getJson<{ items: Array<{ itemId: string; title: string }> }>(
            `/organize/tasks/${t.id}/preview/items?node=${encodeURIComponent('n:t:远控')}&view=in`,
        )
        expect(itemsRes.items.length).toBe(4)
        const reject = itemsRes.items.find(i => cleanTitle(i.title) === 'RustDesk')!
        const putRes = await put(`/organize/tasks/${t.id}/items/${reject.itemId}/verdict`, { verdict: 'wrong' })
        expect(putRes.status).toBe(200)
        const afterVerdict = await view(t.id)
        expect(afterVerdict.review_wrong).toBe(1)

        // 树立即反映：新目录 after 3、来源根 after 从 0 回到 1
        const tree2 = await treeOf(t.id)
        expect(findNode(tree2.tree, 'n:t:远控')!.after).toBe(3)
        expect(findNode(tree2.tree, `f:${root.id}`)!.after).toBe(1)
        expect(tree2.summary.keep).toBe(1)
        expect(tree2.verdict.pool).toBe(3)

        const done = await apply(t.id)
        expect(done.moved).toBe(3)
        const rustdesk = byTitle(await allBookmarks(), 'RustDesk')
        expect(rustdesk.folder_id).toBe(root.id) // 保留原位
        const keepItem = await getJson<{ items: Array<{ decision: string; reason: string | null; title: string }> }>(
            `/organize/tasks/${t.id}/items?result=unchanged`,
        )
        const rejectedRow = keepItem.items.find(i => cleanTitle(i.title ?? '') === 'RustDesk')
        expect(rejectedRow?.reason).toBe('rejected_in_preview')
    })

    it('不建父目录级联否决后代新建节点；应用后不建的成员保留原位，另一主题照常应用', async () => {
        // 主题「远控」（3 直属 + 子主题「协议」3 条）与主题「办公」（3 条）：否决远控整支后，办公照常应用
        const answers = (nodes: Array<{ key: string; name: string; count: number }>): MapAnswer[] =>
            nodes.map(n =>
                n.key === 't:远控'
                    ? { key: n.key, reuseId: null, place: 'inside' }
                    : { key: n.key, reuseId: null, place: 'inside' },
            )
        env = makeEnvLlm({ map: answers })
        await ingest([
            { url: 'https://a.rustdesk.com/', title: '[site:远控/协议] RustDesk', folderPath: ['级联目录'] },
            { url: 'https://b.sill.example/', title: '[site:远控/协议] Sill', folderPath: ['级联目录'] },
            { url: 'https://c.tomaco.example/', title: '[site:远控/协议] Tomaco', folderPath: ['级联目录'] },
            { url: 'https://d.example/', title: '[site:远控] 通用甲', folderPath: ['级联目录'] },
            { url: 'https://e.example/', title: '[site:远控] 通用乙', folderPath: ['级联目录'] },
            { url: 'https://f.example/', title: '[site:远控] 通用丙', folderPath: ['级联目录'] },
            { url: 'https://g.example/1', title: '[site:办公] 表格一', folderPath: ['级联目录'] },
            { url: 'https://g.example/2', title: '[site:办公] 表格二', folderPath: ['级联目录'] },
            { url: 'https://g.example/3', title: '[site:办公] 表格三', folderPath: ['级联目录'] },
        ])
        const root = folderByName(await folders(), '级联目录')
        const t = await previewTask(root.id)
        const tree = await treeOf(t.id)
        const top = findNode(tree.tree, 'n:t:远控')
        expect(top).toBeDefined()
        expect(top!.children.length).toBe(1) // 拟新建子目录「协议」

        // 「不建」远控 → 协议一并级联否决
        const patchRes = await patch(`/organize/tasks/${t.id}/preview/node?node=${encodeURIComponent('t:远控')}`, {
            rejected: true,
        })
        expect(patchRes.status).toBe(200)
        const tree2 = await treeOf(t.id)
        const top2 = findNode(tree2.tree, 'n:t:远控')!
        expect(top2.rejected).toBe(true)
        expect(top2.after).toBe(0)
        expect(top2.children[0]!.rejected).toBe(true) // 级联否决
        expect(top2.children[0]!.after).toBe(0)

        // 「不建」节点自己的明细：保留页签列出它的拟承接成员（将保留原位，带原因）
        const droppedItems = await getJson<{ items: Array<{ action: string; reason: string | null }> }>(
            `/organize/tasks/${t.id}/preview/items?node=${encodeURIComponent('n:t:远控')}&view=keep`,
        )
        expect(droppedItems.items.length).toBe(3)
        expect(droppedItems.items.every(i => i.reason === 'folder_rejected_in_preview')).toBe(true)

        const done = await apply(t.id)
        expect(done.moved).toBe(3) // 只有「办公」照方案
        const foldersNow = await folders()
        expect(foldersNow.find(f => f.name === '远控')).toBeUndefined()
        expect(foldersNow.find(f => f.name === '协议')).toBeUndefined()
        expect(foldersNow.find(f => f.name === '办公')).toBeDefined()
        const all = await allBookmarks()
        expect(byTitle(all, 'RustDesk').folder_id).toBe(root.id) // 被否决整支保留原位
    })

    it('成组复算：剔除后不足 3 条的拟新建目录在树上立即标记、应用时不建、成员保留原位（too_few_after_review）', async () => {
        env = makeEnvLlm()
        await ingest([
            { url: 'https://a.example/1', title: '[site:平面] 图一', folderPath: ['复算目录'] },
            { url: 'https://a.example/2', title: '[site:平面] 图二', folderPath: ['复算目录'] },
            { url: 'https://a.example/3', title: '[site:平面] 图三', folderPath: ['复算目录'] },
            { url: 'https://a.example/4', title: '[site:平面] 图四', folderPath: ['复算目录'] },
            { url: 'https://b.example/1', title: '[site:办公] 表一', folderPath: ['复算目录'] },
            { url: 'https://b.example/2', title: '[site:办公] 表二', folderPath: ['复算目录'] },
            { url: 'https://b.example/3', title: '[site:办公] 表三', folderPath: ['复算目录'] },
        ])
        const root = folderByName(await folders(), '复算目录')
        const t = await previewTask(root.id)
        const inRows = await getJson<{ items: Array<{ itemId: string; title: string }> }>(
            `/organize/tasks/${t.id}/preview/items?node=${encodeURIComponent('n:t:平面')}&view=in`,
        )
        expect(inRows.items.length).toBe(4)
        for (const row of inRows.items.slice(0, 2)) {
            await put(`/organize/tasks/${t.id}/items/${row.itemId}/verdict`, { verdict: 'wrong' })
        }
        const tree = await treeOf(t.id)
        const node = findNode(tree.tree, 'n:t:平面')!
        expect(node.belowThreshold).toBe(true)
        expect(node.after).toBe(0)
        expect(findNode(tree.tree, `f:${root.id}`)!.after).toBe(7 - 3) // 4 条计回原目录，办公 3 条仍移走

        const done = await apply(t.id)
        expect(done.moved).toBe(3) // 只有「办公」照方案
        expect((await folders()).find(f => f.name === '平面')).toBeUndefined()
        const keepRows = await getJson<{ items: Array<{ reason: string | null; title: string }> }>(
            `/organize/tasks/${t.id}/items?result=unchanged`,
        )
        expect(keepRows.items.filter(i => i.reason === 'too_few_after_review').length).toBe(2)
        expect(keepRows.items.filter(i => i.reason === 'rejected_in_preview').length).toBe(2)
    })

    it('改名为同级现有目录名 → 预览树即时并入计数；应用后无重复目录、书签进入现有目录', async () => {
        env = makeEnvLlm()
        await ingest([
            { url: 'https://a.example/', title: '[site:设计] 甲', folderPath: ['改名目录'] },
            { url: 'https://b.example/', title: '[site:设计] 乙', folderPath: ['改名目录'] },
            { url: 'https://c.example/', title: '[site:设计] 丙', folderPath: ['改名目录'] },
            { url: 'https://d.example/', title: '[unsure:] 路标', folderPath: ['改名目录', '美术资源'] },
        ])
        const root = folderByName(await folders(), '改名目录')
        const existing = folderByName(await folders(), '美术资源', root.id)
        const t = await previewTask(root.id)

        const patchRes = await patch(`/organize/tasks/${t.id}/preview/node?node=${encodeURIComponent('t:设计')}`, {
            name: '美术资源',
        })
        expect(patchRes.status).toBe(200)
        const tree = await treeOf(t.id)
        expect(findNode(tree.tree, 'n:t:设计')).toBeUndefined() // 并入后不再渲染独立节点
        expect(findNode(tree.tree, `f:${existing.id}`)!.plannedIn).toBe(3)
        expect(findNode(tree.tree, `f:${existing.id}`)!.after).toBe(4)

        const done = await apply(t.id)
        expect(done.moved).toBe(3)
        const foldersNow = await folders()
        expect(foldersNow.filter(f => f.name === '美术资源' && f.parent_id === root.id).length).toBe(1)
        expect(itemsIn(existing.id)).toBe(4)
    })

    it('关转资料：资料库归零、成员计回原目录；应用后零转资料、资料表无新增', async () => {
        env = makeEnvLlm()
        await ingest([
            { url: 'https://rustdesk.com/', title: '[site:远控] RustDesk', folderPath: ['转资目录'] },
            { url: 'https://sill.example/', title: '[site:远控] Sill', folderPath: ['转资目录'] },
            { url: 'https://tomaco.example/', title: '[site:远控] Tomaco', folderPath: ['转资目录'] },
            {
                url: 'https://docs.example/1',
                title: '[content:部署]{cat:技术开发/容器部署} 手册一',
                folderPath: ['转资目录'],
            },
            {
                url: 'https://docs.example/2',
                title: '[content:部署]{cat:技术开发/容器部署} 手册二',
                folderPath: ['转资目录'],
            },
        ])
        const root = folderByName(await folders(), '转资目录')
        const t = await previewTask(root.id)
        expect((await treeOf(t.id)).materials.plannedIn).toBe(2)

        const patchRes = await patch(`/organize/tasks/${t.id}/review`, { skipConverts: true })
        expect(patchRes.status).toBe(200)
        const tree = await treeOf(t.id)
        expect(tree.skipConverts).toBe(true)
        expect(tree.materials.plannedIn).toBe(0)
        expect(tree.summary.convert).toBe(0)
        // 资料库归零、成员计回：3 条仍按方案移走，转资料的 2 条计回原目录 → after = 5 − 3 + 0 = 2
        expect(findNode(tree.tree, `f:${root.id}`)!.after).toBe(2)

        const done = await apply(t.id)
        expect(done.converted).toBe(0)
        expect(done.moved).toBe(3)
        const materials = (env.store.db.prepare('SELECT COUNT(*) AS c FROM material').get() as { c: number }).c
        expect(materials).toBe(0)
        const skipRow = await getJson<{ items: Array<{ reason: string | null }> }>(
            `/organize/tasks/${t.id}/items?result=unchanged`,
        )
        expect(skipRow.items.some(i => i.reason === 'convert_skipped_in_preview')).toBe(true)
    })
})

describe('整理预览 · 节点改写 key 口径与整库顶级新建（D115 修复回归）', () => {
    it('目录范围：节点改写接受预览树 key（n: 前缀，web 实际发送形态）——改名/不建/撤销不建与计划 key 同效', async () => {
        env = makeEnvLlm()
        await ingest([
            { url: 'https://a.example/1', title: '[site:远控] 甲', folderPath: ['key口径目录'] },
            { url: 'https://a.example/2', title: '[site:远控] 乙', folderPath: ['key口径目录'] },
            { url: 'https://a.example/3', title: '[site:远控] 丙', folderPath: ['key口径目录'] },
        ])
        const root = folderByName(await folders(), 'key口径目录')
        const t = await previewTask(root.id)
        const treeKey = encodeURIComponent('n:t:远控')

        // 改名走树 key（web TreeRow.onRenameCommit 的实际形态）
        const renameRes = await patch(`/organize/tasks/${t.id}/preview/node?node=${treeKey}`, { name: '远控改名' })
        expect(renameRes.status).toBe(200)
        expect(findNode((await treeOf(t.id)).tree, 'n:t:远控')!.name).toBe('远控改名')

        // 不建 + 撤销不建都走树 key
        const rejectRes = await patch(`/organize/tasks/${t.id}/preview/node?node=${treeKey}`, { rejected: true })
        expect(rejectRes.status).toBe(200)
        expect(findNode((await treeOf(t.id)).tree, 'n:t:远控')!.rejected).toBe(true)
        const unrejectRes = await patch(`/organize/tasks/${t.id}/preview/node?node=${treeKey}`, { rejected: false })
        expect(unrejectRes.status).toBe(200)
        expect(findNode((await treeOf(t.id)).tree, 'n:t:远控')!.rejected).toBe(false)

        // 计划 key 形态（服务端测试旧口径、「不放进来」的 planKey 形态）保持可用
        const planKeyRes = await patch(`/organize/tasks/${t.id}/preview/node?node=${encodeURIComponent('t:远控')}`, {
            rejected: true,
        })
        expect(planKeyRes.status).toBe(200)
        expect(findNode((await treeOf(t.id)).tree, 'n:t:远控')!.rejected).toBe(true)
    })

    it('整库范围：拟新建顶级目录渲染进预览树（此前挂 __root__ 从未装配），树上数字 = 应用结果', async () => {
        const answers = (nodes: Array<{ key: string; name: string; count: number }>): MapAnswer[] =>
            nodes.map(n => ({ key: n.key, reuseId: null, place: 'top' }))
        env = makeEnvLlm({ map: answers })
        await ingest([
            { url: 'https://a.example/1', title: '[site:远控] 甲', folderPath: ['整库来源'] },
            { url: 'https://a.example/2', title: '[site:远控] 乙', folderPath: ['整库来源'] },
            { url: 'https://a.example/3', title: '[site:远控] 丙', folderPath: ['整库来源'] },
        ])
        const t = await previewTask(null, 'library')

        const tree = await treeOf(t.id)
        const top = tree.tree.find(n => n.key === 'n:t:远控')
        expect(top).toBeDefined() // 顶级新建在树根可见（不是「目录外」）
        expect(top!.outside).toBe(false)
        expect(top!.now).toBe(0)
        expect(top!.after).toBe(3)

        // 树 key 改名可用；应用后按改名建顶级目录，「预览树 = 应用结果」不变量成立
        const renameRes = await patch(`/organize/tasks/${t.id}/preview/node?node=${encodeURIComponent('n:t:远控')}`, {
            name: '远控整库',
        })
        expect(renameRes.status).toBe(200)
        expect(findNode((await treeOf(t.id)).tree, 'n:t:远控')!.name).toBe('远控整库')

        const done = await apply(t.id)
        expect(done.moved).toBe(3)
        const created = (await folders()).find(f => f.name === '远控整库' && f.parent_id === null)
        expect(created).toBeDefined()
        expect(itemsIn(created!.id)).toBe(3)
    })
})

describe('整理预览 · 抽检 / 就绪度 / 契约', () => {
    it('抽检：固定种子两次同序；评过的不再出现；pool 与明细一致；保持条目评估 400', async () => {
        env = makeEnvLlm()
        await ingest([
            { url: 'https://a.example/1', title: '[site:远控] 甲', folderPath: ['抽检目录'] },
            { url: 'https://a.example/2', title: '[site:远控] 乙', folderPath: ['抽检目录'] },
            { url: 'https://a.example/3', title: '[site:远控] 丙', folderPath: ['抽检目录'] },
            { url: 'https://a.example/4', title: '[site:远控] 丁', folderPath: ['抽检目录'] },
            { url: 'https://keep.example/9', title: '[unsure:] 路标', folderPath: ['抽检目录'] },
        ])
        const root = folderByName(await folders(), '抽检目录')
        const t = await previewTask(root.id)
        const s1 = await getJson<{ items: Array<{ itemId: string }>; pool: number }>(
            `/organize/tasks/${t.id}/preview/sample`,
        )
        const s2 = await getJson<{ items: Array<{ itemId: string }>; pool: number }>(
            `/organize/tasks/${t.id}/preview/sample`,
        )
        expect(s1.items.map(i => i.itemId)).toEqual(s2.items.map(i => i.itemId))
        expect(s1.pool).toBe(4)

        await put(`/organize/tasks/${t.id}/items/${s1.items[0]!.itemId}/verdict`, { verdict: 'ok' })
        const s3 = await getJson<{ items: Array<{ itemId: string }>; pool: number }>(
            `/organize/tasks/${t.id}/preview/sample`,
        )
        expect(s3.items.some(i => i.itemId === s1.items[0]!.itemId)).toBe(false)
        expect(s3.pool).toBe(3)
        const v = await view(t.id)
        expect(v.review_ok).toBe(1)
        expect(v.review_wrong).toBe(0)

        // 保持条目不能评估（400）；非待评估态评估 409
        const keepItem = await getJson<{ items: Array<{ itemId: string | null }> }>(
            `/organize/tasks/${t.id}/preview/items?node=${encodeURIComponent(`f:${root.id}`)}&view=keep`,
        )
        const plain = keepItem.items.find(i => i.itemId !== null)!
        const bad = await put(`/organize/tasks/${t.id}/items/${plain.itemId}/verdict`, { verdict: 'ok' })
        expect(bad.status).toBe(400)
        await post(`/organize/tasks/${t.id}/discard`)
        const afterDiscard = await put(`/organize/tasks/${t.id}/items/${s1.items[1]!.itemId}/verdict`, {
            verdict: 'ok',
        })
        expect(afterDiscard.status).toBe(409)
    })

    it('就绪度：停放期间的变化如实计数，应用时跳过不覆盖；来源目录被删拒绝应用（root_folder_missing）', async () => {
        env = makeEnvLlm()
        await ingest([
            { url: 'https://a.example/1', title: '[site:远控] 甲', folderPath: ['就绪目录'] },
            { url: 'https://a.example/2', title: '[site:远控] 乙', folderPath: ['就绪目录'] },
            { url: 'https://a.example/3', title: '[site:远控] 丙', folderPath: ['就绪目录'] },
            { url: 'https://a.example/4', title: '[site:远控] 丁', folderPath: ['就绪目录'] },
        ])
        const root = folderByName(await folders(), '就绪目录')
        const t = await previewTask(root.id)
        env.store.createFolder('人工去处', null, 'user', false, 'bar')
        const target = folderByName(await folders(), '人工去处')

        // 用户在停放期间移动了一条 → 与 D92 引擎同一重查顺序：修订递增先于归属 → modified_during_task
        const moved = byTitle(await allBookmarks(), '甲')
        env.store.moveBookmark(moved.id, target.id)
        const r = await getJson<{
            applicable: number
            stale: Array<{ reason: string; count: number }>
            rootMissing: boolean
        }>(`/organize/tasks/${t.id}/readiness`)
        expect(r.applicable).toBe(3)
        expect(r.stale.length).toBe(1)
        expect(r.stale[0]!.reason).toBe('modified_during_task')

        const done = await apply(t.id)
        expect(done.moved).toBe(3)
        expect(byTitle(await allBookmarks(), '甲').folder_id).toBe(target.id) // 不覆盖用户移动

        // 来源目录被删 → 应用被拒
        const t2 = await previewTask(root.id)
        env.store.deleteFolderTree(root.id)
        const applyRes = await post(`/organize/tasks/${t2.id}/apply`)
        expect(applyRes.status).toBe(409)
        expect(((await applyRes.json()) as { error: string }).error).toBe('root_folder_missing')
    })
})

describe('整理预览 · 终态与隔离', () => {
    it('同范围新预览取代旧预览（preview_superseded）；不同范围并存', async () => {
        env = makeEnvLlm()
        await ingest([
            { url: 'https://a.example/1', title: '[site:远控] 甲', folderPath: ['取代目录'] },
            { url: 'https://a.example/2', title: '[site:远控] 乙', folderPath: ['取代目录'] },
            { url: 'https://a.example/3', title: '[site:远控] 丙', folderPath: ['取代目录'] },
            { url: 'https://b.example/1', title: '[site:前端] 另一目录甲', folderPath: ['另一个目录'] },
            { url: 'https://b.example/2', title: '[site:前端] 另一目录乙', folderPath: ['另一个目录'] },
            { url: 'https://b.example/3', title: '[site:前端] 另一目录丙', folderPath: ['另一个目录'] },
        ])
        const root = folderByName(await folders(), '取代目录')
        const other = folderByName(await folders(), '另一个目录')
        const first = await previewTask(root.id)

        // 不同范围并存
        const second = await previewTask(other.id)
        expect((await view(first.id)).status).toBe('review')
        // 同范围取代
        const third = await previewTask(root.id)
        expect((await view(first.id)).status).toBe('discarded')
        expect((await view(first.id)).error).toBe('preview_superseded')
        expect((await view(second.id)).status).toBe('review')
        expect((await view(third.id)).status).toBe('review')

        // GET /organize/tasks 带 review 字段（最近一份）
        const list = await getJson<{ review: { id: string } | null; tasks: Array<{ id: string; status: string }> }>(
            '/organize/tasks',
        )
        expect(list.review).toBeDefined()
        expect(list.tasks.some(x => x.status === 'review')).toBe(true)
    })

    it('review 超期被保留裁剪转 discarded（preview_expired）；明细裁剪后认可计数仍在任务行', async () => {
        env = makeEnvLlm()
        await ingest([
            { url: 'https://a.example/1', title: '[site:远控] 甲', folderPath: ['过期目录'] },
            { url: 'https://a.example/2', title: '[site:远控] 乙', folderPath: ['过期目录'] },
            { url: 'https://a.example/3', title: '[site:远控] 丙', folderPath: ['过期目录'] },
        ])
        const root = folderByName(await folders(), '过期目录')
        const t = await previewTask(root.id)
        await put(
            `/organize/tasks/${t.id}/items/${(await getJson<{ items: Array<{ itemId: string }> }>(`/organize/tasks/${t.id}/preview/sample`)).items[0]!.itemId}/verdict`,
            { verdict: 'ok' },
        )
        expect((await view(t.id)).review_ok).toBe(1)

        // 回拨 created_at 让它超期，跑一次裁剪
        env.store.db
            .prepare('UPDATE organize_task SET created_at = ? WHERE id = ?')
            .run(new Date(Date.now() - 31 * 86400_000).toISOString(), t.id)
        env.store.pruneOrganizeTasks()
        const expired = await view(t.id)
        expect(expired.status).toBe('discarded')
        expect(expired.error).toBe('preview_expired')
        expect(expired.review_ok).toBe(1) // 计数在任务行上，不随明细裁剪消失
    })

    it('多用户隔离：预览与评估按用户隔离，他人查询按不存在处理', async () => {
        const cred = 'pv-fixture-pass-1'
        const register = async (username: string): Promise<string> => {
            const res = await env.app.request('/auth/register', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ username, password: cred, label: `device-${username}` }),
            })
            return ((await res.json()) as { token: string }).token
        }
        env = makeEnvLlm(undefined, { deploymentKind: 'cloud', opsClient: new MockOps() })
        const alice = await register('alice-pv')
        const bob = await register('bob-pv')
        const asAlice = { authorization: `Bearer ${alice}` }
        const asBob = { authorization: `Bearer ${bob}` }
        const ingestAs = async (
            items: Array<{ url: string; title: string; folderPath: string[] }>,
            headers: Record<string, string>,
        ): Promise<void> => {
            const res = await env.app.request('/api/v1/bookmarks/ingest', {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...headers },
                body: JSON.stringify({ idempotencyKey: `pv-${Math.random()}`, items }),
            })
            expect(res.status).toBe(200)
        }
        await ingestAs(
            [
                { url: 'https://a.example/1', title: '[site:远控] 甲', folderPath: ['隔离目录'] },
                { url: 'https://a.example/2', title: '[site:远控] 乙', folderPath: ['隔离目录'] },
                { url: 'https://a.example/3', title: '[site:远控] 丙', folderPath: ['隔离目录'] },
            ],
            asAlice,
        )
        const aliceFolders = (await (
            await env.app.request('/api/v1/folders', { headers: asAlice })
        ).json()) as FolderRow[]
        const root = aliceFolders.find(f => f.name === '隔离目录')!
        const res = await env.app.request('/api/v1/organize/tasks', {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...asAlice },
            body: JSON.stringify({ folderId: root.id, requestId: `pv-${Math.random()}`, preview: true }),
        })
        expect(res.status).toBe(202)
        const { task } = (await res.json()) as { task: TaskView }
        await waitIdle()
        const aliceView = (await (
            await env.app.request(`/api/v1/organize/tasks/${task.id}`, { headers: asAlice })
        ).json()) as { task: TaskView }
        expect(aliceView.task.status).toBe('review')

        expect((await env.app.request(`/api/v1/organize/tasks/${task.id}/preview`, { headers: asBob })).status).toBe(
            404,
        )
        const bobList = (await (await env.app.request('/api/v1/organize/tasks', { headers: asBob })).json()) as {
            review: { id: string } | null
        }
        expect(bobList.review).toBeNull()
        const aliceList = (await (await env.app.request('/api/v1/organize/tasks', { headers: asAlice })).json()) as {
            review: { id: string } | null
        }
        expect(aliceList.review?.id).toBe(task.id)
    })
})
