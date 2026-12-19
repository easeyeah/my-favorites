/**
 * D92 目录整理任务 · ?mock 演示桩
 *
 * 与服务端同契约（创建受理 / 快照 / 任务明细 / 目录与资料分类变化 / 停止 / 继续 / 撤销 / 门铃，
 * 以及整理预览的待评估态：预览树 / 节点明细 / 抽检 / 就绪度 / 评估 / 应用 / 放弃），
 * 用定时器模拟「规划 → 分批提交 → 汇总」的真实推进：每个批次真正移动书签、建目录、转资料，
 * 不是只播一段永远成功的动画。停止只在批次边界生效（已提交的保留）；撤销恢复书签、资料保留；
 * 预览任务规划后停在 review（零变更），应用 = 按评估结论快进既有提交。
 *
 * 不反向依赖 mock.ts（避免循环引用）——数据与 ID 生成经 env 注入。
 */
import type {
    OrganizePreviewItem,
    OrganizePreviewNode,
    OrganizePreviewTree,
    OrganizeTask,
    OrganizeTaskCategory,
    OrganizeTaskFolder,
    OrganizeTaskItem,
    VersionRow,
} from './api'

type MockBm = {
    id: string
    title: string
    url_canonical: string
    folder_id: string
    status: string
    is_private: number
    materialized?: boolean
}
type MockFolder = { id: string; name: string; parent_id: string | null; is_system_inbox?: number }
interface MockMat {
    id: string
    bookmark_id: string
    type: 'article' | 'video' | 'image'
    category: string | null
    created_at: string
    signals: string[]
    textLen: number
    cover: boolean
    materialized?: 0 | 1
}
interface MockVer extends VersionRow {
    moves?: Array<{ id: string; from: string }>
    createdFolders?: string[]
    convertIds?: string[]
}
export interface MockTaskDb {
    folders: MockFolder[]
    bookmarks: MockBm[]
    materials: MockMat[]
    versions: MockVer[]
}
export interface MockTaskEnv {
    /** 每次取最新引用（mock 库的数组会被整体替换，不能缓存） */
    db: () => MockTaskDb
    /** D120 已有目录优先（默认关 = 全新分类，不与现有目录做复用） */
    preferExistingDirs: boolean
    nid: (prefix: string) => string
    now: () => string
}

/** 规划结论（规划阶段确定，提交阶段只执行——与服务端「计划 ≠ 成果」同口径） */
interface Plan {
    decision: 'move' | 'convert'
    /** 书签落点节点 key；convert 为 null */
    key: string | null
    category: string | null
    reason: string
    /** D94：复用库内已有的其他目录（可在来源目录之外） */
    reuseId: string | null
    /** D94：与来源目录主题无关、库内又没有对应目录 → 新建顶级目录（D110 整库范围没有来源目录：不复用的主题都建顶级） */
    top: boolean
}
type MockItem = OrganizeTaskItem & { plan: Plan | null; fromFolder: string; verdict?: 0 | 1 | null }
interface Node {
    key: string
    name: string
    parentKey: string | null
    reuseId: string | null
    id: string | null
    /** 与服务端同口径：一级新建节点建在来源目录之下还是顶级 */
    placement?: 'inside' | 'top'
}
interface MockTask extends OrganizeTask {
    requestId: string
    items: MockItem[]
    nodes: Node[]
    cats: Array<{ path: string; existedBefore: boolean }>
    versionId: string | null
    /** 来源目录子树的目录 ID 快照：落点不在其中 = 「目录外」（D110 整库范围恒为空：没有「目录外」） */
    sourceIds: string[]
    /** 整理预览（待评估）：预览标记 / 抽检种子 / 转资料分支开关 / 显式否决与改名（只改方案，零书签变更） */
    preview: boolean
    /** D125 期望顶层大类数量（0/缺省 = 未指定） */
    categoryCount?: number
    sampleSeed: number
    skipConvert: boolean
    verdictOk: number
    verdictWrong: number
    rejectedKeys: Set<string>
    renames: Map<string, string>
}

const PAGE = 10
const BATCH = 4
/** D95 成组门槛（与服务端同口径）：新目录直接承接不足这么多条同类就不建；复用现有目录不受限 */
const MIN_NEW_FOLDER_ITEMS = 3
const tasks = new Map<string, MockTask>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()

const emitTask = (taskId: string): void => {
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mf:mock-task', { detail: { taskId } }))
    }
}
const emitChange = (): void => {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('mf:mock-change'))
}
const ACTIVE = (t: MockTask): boolean =>
    ['queued', 'running', 'stopping'].includes(t.status) || ['pending', 'running'].includes(t.undo_status)

// ---------- 演示用「模型」：按标题/网址归纳主题；教程/文章类内容页转资料 ----------

const TOPICS: Array<[RegExp, string, string]> = [
    [/rustdesk|向日葵|todesk|远程控制/i, '远程控制', ''],
    [/docker|nginx|k8s|kubernetes|部署|linux|服务器|portainer|compose/i, '部署运维', ''],
    [/figma|配色|\bui\b|icon|字体|设计/i, '设计资源', ''],
    [/\bai\b|llm|agent|智能|模型|prompt/i, 'AI 与工具', ''],
    [/rust\b|typescript|react|vue|node|前端|css|javascript/i, '开发', '前端开发'],
]
const CONTENT_RE = /教程|指南|tutorial|guide|博客|文章|笔记|文档|blog|weekly|\/docs?\//i
/** 演示用「库内其他目录」对照：主题在库里有对应目录就跨根复用，而不是在来源目录下硬建 */
const REUSE_BY_TOPIC: Record<string, string> = {
    设计资源: '设计灵感',
    阅读与参考: '阅读清单',
    远程控制: '远程控制',
    开发: '开发工具',
    前端开发: '前端',
    部署运维: '后端与运维',
}

/** 名称的粗粒度词元（与服务端兜底判断同口径）：中文取相邻两字，英文/数字取长度 ≥2 的词 */
function nameTokens(s: string): Set<string> {
    const out = new Set<string>()
    const cjk = s.replace(/[^\u4e00-\u9fff]/g, '')
    if (cjk.length === 1) out.add(cjk)
    for (let i = 0; i + 1 < cjk.length; i++) out.add(cjk.slice(i, i + 2))
    for (const word of s.toLowerCase().match(/[a-z0-9]+/g) ?? []) if (word.length >= 2) out.add(word)
    return out
}

/**
 * 按标题/网址归纳主题；教程/文章类内容页转资料。
 * 落点（D94）：库内已有对应目录 → 跨根复用；没有且与来源目录名称无关 → 新建顶级目录；否则建在来源目录之下。
 */
function planOf(
    b: MockBm,
    ctx: { db: MockTaskDb; rootName: string; preferExistingDirs: boolean; selection?: boolean },
): Plan {
    const hit = TOPICS.find(([re]) => re.test(b.title) || re.test(b.url_canonical))
    const topic = hit?.[1] ?? '阅读与参考'
    if (CONTENT_RE.test(b.title) || CONTENT_RE.test(b.url_canonical)) {
        return {
            decision: 'convert',
            key: null,
            category: `${topic}/教程与文章`,
            reason: 'content_page',
            reuseId: null,
            top: false,
        }
    }
    const sub = hit?.[2] && /rust\b|typescript|react|vue|css|前端|javascript/i.test(b.title) ? hit[2] : ''
    const reuseName =
        ctx.preferExistingDirs || ctx.selection
            ? (REUSE_BY_TOPIC[sub] ?? REUSE_BY_TOPIC[topic] ?? sub ?? topic)
            : undefined
    const catchAll = new Set(['其他', '待整理', '未分类', '杂项', '未归类'])
    const reuse = !reuseName
        ? undefined
        : ctx.db.folders.find(f => f.name === reuseName && !f.is_system_inbox && !(ctx.selection && catchAll.has(f.name)))
    const sourceTokens = nameTokens(ctx.rootName)
    const related = [...nameTokens(topic)].some(t => sourceTokens.has(t))
    return {
        decision: 'move',
        key: sub ? `s:${topic}/${sub}` : `t:${topic}`,
        category: null,
        reason: 'topic_match',
        reuseId: reuse?.id ?? null,
        top: !reuse && !related,
    }
}

/** 落点是否在来源目录之外（已创建/复用看目录 ID；未创建的看规划与父节点） */
function outsideOf(t: MockTask, n: Node): boolean {
    if (t.scope === 'library' || t.scope === 'selection') return false
    if (n.id) return !t.sourceIds.includes(n.id)
    if (n.parentKey) {
        const parent = t.nodes.find(x => x.key === n.parentKey)
        return parent ? outsideOf(t, parent) : false
    }
    return n.placement === 'top'
}

// ---------- 视图 ----------

function counts(t: MockTask) {
    const c = { moved: 0, converted: 0, unchanged: 0, skipped: 0, failed: 0, remaining: 0 }
    for (const it of t.items) {
        if (it.decision === 'moved') c.moved++
        else if (it.decision === 'converted') c.converted++
        else if (it.decision === 'keep') c.unchanged++
        else if (it.decision === 'skip') c.skipped++
        else if (it.decision === 'fail') c.failed++
        else c.remaining++
    }
    return c
}

function summary(t: MockTask, c: ReturnType<typeof counts>, remaining: number): string | null {
    if (ACTIVE(t)) return null
    // 待评估 / 已放弃没有「检查完成」的结论——界面按状态徽章呈现（与服务端 summarize 同口径）
    if (t.status === 'review' || t.status === 'discarded') return null
    if (t.status === 'stopped') {
        return `已停止：已检查 ${t.total - remaining} / ${t.total}，剩余 ${remaining}；已归位 ${c.moved} 条、转资料 ${c.converted} 条`
    }
    // 「同类太少没建目录」不是「位置本来就好」，单独说
    const few = t.items.filter(it => it.decision === 'keep' && it.reason === 'too_few_to_group').length
    const placed = c.unchanged - few
    const tail =
        (placed > 0 ? `；另有 ${placed} 条已在合适位置` : '') + (few > 0 ? `；${few} 条同类太少，未单独建目录` : '')
    if (c.moved + c.converted === 0) {
        if (few > 0 && few === c.unchanged)
            return `已检查 ${t.total} 条，有 ${few} 条同类太少，未单独建目录，保留原位，本次未调整`
        return `已检查 ${t.total} 条，当前位置均合适，本次未调整`
    }
    return `检查完成：书签归位 ${c.moved} 条${c.converted > 0 ? `，转入资料 ${c.converted} 条` : ''}${tail}`
}

function view(t: MockTask): OrganizeTask {
    const c = counts(t)
    const skipped = c.skipped + t.protected_count
    const remaining = Math.max(0, t.total - (c.moved + c.converted + c.unchanged + skipped + c.failed))
    const movedKeys = new Set(t.items.filter(it => it.decision === 'moved').map(it => it.plan?.key))
    const usedCats = new Set(t.items.filter(it => it.decision === 'converted').map(it => it.plan?.category))
    // 整库范围没有「目录之外」
    const movedOutside =
        t.scope === 'library' || t.scope === 'selection'
            ? 0
            : t.items.filter(it => {
                  if (it.decision !== 'moved' || !it.plan?.key) return false
                  const node = t.nodes.find(n => n.key === it.plan?.key)
                  return node ? outsideOf(t, node) : false
              }).length
    const proposed =
        t.status === 'review'
            ? (() => {
                  const p = { move: 0, convert: 0, keep: 0, skip: 0, fail: 0 }
                  for (const it of t.items) {
                      if (it.decision !== 'remaining' || !it.plan) continue
                      if (it.plan.decision === 'move') p.move += 1
                      else if (it.plan.decision === 'convert') p.convert += 1
                      else p.keep += 1
                  }
                  return p
              })()
            : undefined
    return {
        id: t.id,
        scope: t.scope,
        folder_id: t.folder_id,
        folder_name: t.folder_name,
        status: t.status,
        phase: t.phase,
        phase_note: t.phase_note,
        mode: t.mode,
        total: t.total,
        checked: t.total - remaining,
        remaining,
        planned: t.items.filter(it => it.decision === 'remaining' && it.plan).length,
        moved: c.moved,
        moved_outside: movedOutside,
        converted: c.converted,
        new_materials: c.converted,
        reused_materials: 0,
        unchanged: c.unchanged,
        skipped,
        failed: c.failed,
        protected_count: t.protected_count,
        excluded_archived: t.excluded_archived,
        excluded_inbox: t.excluded_inbox,
        planned_new_folders: t.nodes.filter(n => !n.reuseId).length,
        created_folders: t.nodes.filter(n => n.id && !n.reuseId).length,
        reused_folders: t.nodes.filter(n => n.reuseId && movedKeys.has(n.key)).length,
        planned_categories: t.cats.length,
        new_categories: t.cats.filter(x => !x.existedBefore && usedCats.has(x.path)).length,
        reused_categories: t.cats.filter(x => x.existedBefore && usedCats.has(x.path)).length,
        topics: [...new Set(t.nodes.filter(n => n.parentKey === null).map(n => n.name))].slice(0, 8),
        error: null,
        revision: t.revision,
        can_continue: t.can_continue,
        continue_expires_at: t.continue_expires_at,
        undo_status: t.undo_status,
        undo_restored: t.undo_restored,
        undo_kept: t.undo_kept,
        undo_categories: t.undo_categories,
        undo_folders: t.undo_folders,
        created_at: t.created_at,
        started_at: t.started_at,
        phase_at: t.phase_at,
        finished_at: t.finished_at,
        summary: summary(t, c, remaining),
        preview: t.preview || undefined,
        category_count: t.categoryCount ?? 0,
        review_ok: t.verdictOk,
        review_wrong: t.verdictWrong,
        skip_convert: t.skipConvert || undefined,
        ...(proposed ? { proposed } : {}),
    }
}

function pathOf(db: MockTaskDb, folderId: string, rootId: string): string {
    const names: string[] = []
    const seen = new Set<string>()
    let cur = db.folders.find(f => f.id === folderId)
    while (cur && !seen.has(cur.id)) {
        seen.add(cur.id)
        names.unshift(cur.name)
        if (cur.id === rootId) break
        const pid = cur.parent_id
        cur = pid ? db.folders.find(f => f.id === pid) : undefined
    }
    return names.join(' / ')
}

const publicItem = (it: MockItem): OrganizeTaskItem => {
    const { plan: _plan, fromFolder: _from, ...rest } = it
    void _plan
    void _from
    return rest
}

// ---------- 推进引擎 ----------

function touch(t: MockTask): void {
    t.revision += 1
    t.phase_at = new Date().toISOString()
    emitTask(t.id)
}

function clearTimer(t: MockTask): void {
    const timer = timers.get(t.id)
    if (timer) clearTimeout(timer)
    timers.delete(t.id)
}

function schedule(t: MockTask, fn: (t: MockTask) => void, ms: number): void {
    clearTimer(t)
    timers.set(
        t.id,
        setTimeout(() => {
            timers.delete(t.id)
            if (tasks.has(t.id)) fn(t)
        }, ms),
    )
}

/**
 * 找到或新建落点目录（D94 与服务端同口径）：与来源无关的一级主题建为顶级目录，其余一级主题挂被整理目录下，
 * 子主题挂主题目录下；同级同名即复用。
 */
function ensureTarget(t: MockTask, env: MockTaskEnv, key: string | null): string | null {
    const node = t.nodes.find(n => n.key === key)
    if (!node) return null
    if (node.id) return env.db().folders.some(f => f.id === node.id) ? node.id : null
    const top = !node.parentKey && node.placement === 'top'
    const parentId = node.parentKey ? ensureTarget(t, env, node.parentKey) : top ? null : t.folder_id
    if (!top && !parentId) return null
    const db = env.db()
    const existing = parentId
        ? db.folders.find(f => f.parent_id === parentId && f.name === node.name)
        : db.folders.find(f => !f.parent_id && f.name === node.name && !f.is_system_inbox)
    if (existing) {
        node.id = existing.id
        node.reuseId = existing.id
        return existing.id
    }
    const id = env.nid('f')
    db.folders.push({ id, name: node.name, parent_id: parentId, is_system_inbox: 0 })
    node.id = id
    return id
}

function finish(t: MockTask, env: MockTaskEnv): void {
    const stopped = t.status === 'stopping'
    t.status = stopped ? 'stopped' : 'completed'
    t.phase = 'done'
    t.phase_note = null
    t.finished_at = env.now()
    const moved = t.items.filter(x => x.decision === 'moved')
    const converted = t.items.filter(x => x.decision === 'converted')
    if (moved.length + converted.length > 0) {
        const v: MockVer = {
            id: env.nid('ver'),
            session_id: null,
            kind: '目录整理',
            label: 'organize_task',
            reverted: 0,
            created_at: t.finished_at,
            actionCount: moved.length + converted.length,
            moves: moved.map(x => ({ id: x.bookmark_id, from: x.fromFolder })),
            createdFolders: t.nodes.filter(n => n.id && !n.reuseId).map(n => n.id!),
            convertIds: converted.map(x => x.bookmark_id),
            task_id: t.id,
            task_batch: 1,
        }
        env.db().versions.unshift(v)
        t.versionId = v.id
    }
    touch(t)
    emitChange()
    // 撤销请求先于运行到达：运行收尾（停止并排空）之后再逆放
    if (t.undo_status === 'pending') schedule(t, x => runUndo(x, env), 300)
}

/** 一个提交批次：按已落定的规划执行；停止只在批次边界生效 */
function commitBatch(t: MockTask, env: MockTaskEnv): void {
    if (t.status === 'stopping') {
        finish(t, env)
        return
    }
    const pending = t.items.filter(it => it.decision === 'remaining')
    const ts = env.now()
    for (const it of pending.slice(0, BATCH)) {
        const db = env.db()
        const b = db.bookmarks.find(x => x.id === it.bookmark_id)
        const plan = it.plan
        // 提交前重查：条目在等待期间被转资料/归档/删除 → 跳过，不冒领
        if (!b || b.materialized || b.status === 'archived') {
            it.decision = 'skip'
            it.reason = b ? 'converted_elsewhere' : 'deleted_during_task'
        } else if (!plan) {
            // 规划阶段就定了保留原位（同类太少，不值得单独建目录）：原因已在规划时写好
            it.decision = 'keep'
        } else if (plan.decision === 'convert' && plan.category) {
            b.materialized = true
            let m = db.materials.find(x => x.bookmark_id === b.id)
            if (!m) {
                m = {
                    id: env.nid('mat'),
                    bookmark_id: b.id,
                    type: 'article',
                    category: plan.category,
                    created_at: ts,
                    signals: ['整理任务'],
                    textLen: 1800,
                    cover: false,
                    materialized: 1,
                }
                db.materials.push(m)
            } else {
                m.materialized = 1
                m.category = plan.category
            }
            it.decision = 'converted'
            it.reason = plan.reason
            it.category_path = plan.category
            it.to_path = `资料 / ${plan.category.split('/').join(' / ')}`
        } else {
            const target = ensureTarget(t, env, plan.key)
            if (!target) {
                it.decision = 'keep'
                it.reason = 'insufficient_evidence'
            } else if (target === b.folder_id) {
                it.decision = 'keep'
                it.reason = 'already_placed'
            } else {
                it.from_path = pathOf(db, b.folder_id, t.folder_id)
                b.folder_id = target
                it.decision = 'moved'
                it.reason = plan.reason
                it.to_path = pathOf(env.db(), target, t.folder_id)
            }
        }
        it.batch = 1
        it.updated_at = ts
    }
    const left = t.items.filter(x => x.decision === 'remaining').length
    t.phase_note = `正在归位与转换 · 已检查 ${t.total - t.protected_count - left} / ${t.total - t.protected_count}`
    touch(t)
    emitChange()
    if (left > 0) schedule(t, x => commitBatch(x, env), 520)
    else finish(t, env)
}

function runUndo(t: MockTask, env: MockTaskEnv): void {
    t.undo_status = 'running'
    touch(t)
    const db = env.db()
    const version = db.versions.find(v => v.id === t.versionId)
    let restored = 0
    // 先恢复转资料（资料保留），再把书签移回原目录，最后回收仍为空的本次新建目录
    for (const id of version?.convertIds ?? []) {
        const b = db.bookmarks.find(x => x.id === id)
        if (b?.materialized) {
            b.materialized = false
            const m = db.materials.find(x => x.bookmark_id === id)
            if (m) m.materialized = 0
            restored++
        }
    }
    for (const mv of version?.moves ?? []) {
        const b = db.bookmarks.find(x => x.id === mv.id)
        if (b && db.folders.some(f => f.id === mv.from)) {
            b.folder_id = mv.from
            restored++
        }
    }
    let folders = 0
    for (const fid of version?.createdFolders ?? []) {
        if (!db.bookmarks.some(b => b.folder_id === fid) && !db.folders.some(f => f.parent_id === fid)) {
            db.folders = db.folders.filter(f => f.id !== fid)
            folders++
        }
    }
    if (version) version.reverted = restored
    const total = (version?.moves?.length ?? 0) + (version?.convertIds?.length ?? 0)
    t.undo_restored = restored
    t.undo_kept = Math.max(0, total - restored)
    t.undo_folders = folders
    t.undo_status = t.undo_kept > 0 ? 'partial' : 'completed'
    touch(t)
    emitChange()
}

// ---------- 整理预览（待评估）：与服务端同一套有效决策 / 成组复算 / 抽检种子口径（§6.6 同契约） ----------

function hostOfUrl(url: string): string {
    try {
        return new URL(url).host
    } catch {
        return url
    }
}

/** 提交前重查（与服务端 itemStaleChecker 同口径的演示版）：移动/转资料/删除/隐私都在停放期间生效 */
function mockStale(t: MockTask, it: MockItem, db: MockTaskDb): string | null {
    const b = db.bookmarks.find(x => x.id === it.bookmark_id)
    if (!b) return 'deleted_during_task'
    if (b.status === 'archived') return 'archived_during_task'
    if (b.materialized) return 'converted_elsewhere'
    if (b.is_private === 1) return 'privacy_changed'
    if (b.folder_id !== it.fromFolder) return 'moved_during_task'
    return null
}

/** 显式否决 → 级联否决全部后代新建节点（复用后代不级联，与服务端 §5.1 同口径） */
function cascadeRejected(t: MockTask): Set<string> {
    const out = new Set(t.rejectedKeys)
    let grew = true
    while (grew) {
        grew = false
        for (const n of t.nodes) {
            if (n.parentKey && out.has(n.parentKey) && !n.reuseId && !out.has(n.key)) {
                out.add(n.key)
                grew = true
            }
        }
    }
    return out
}

/** 改名并入：改名后的新建节点与同级现有目录同名 → 并入（预览树计数与应用 ensureNode 同一解析） */
function mergedIntoMap(t: MockTask, db: MockTaskDb): Map<string, string> {
    const out = new Map<string, string>()
    for (const n of t.nodes) {
        const name = t.renames.get(n.key)
        if (!name || n.reuseId) continue
        const parentId = n.parentKey
            ? (t.nodes.find(x => x.key === n.parentKey)?.reuseId ?? null)
            : n.placement === 'top'
              ? null
              : t.folder_id
        const hit = db.folders.find(
            f => f.name === name && (f.parent_id ?? null) === (parentId ?? null) && !f.is_system_inbox,
        )
        if (hit) out.set(n.key, hit.id)
    }
    return out
}

function effective(
    t: MockTask,
    it: MockItem,
    db: MockTaskDb,
    ctx: { rejected: Set<string>; below: Set<string> },
): { execute: boolean; reason: string | null } {
    if (it.decision !== 'remaining') return { execute: false, reason: null }
    const stale = mockStale(t, it, db)
    if (stale) return { execute: false, reason: stale }
    const plan = it.plan
    if (!plan) return { execute: false, reason: null }
    if (plan.decision === 'convert') {
        if (t.skipConvert) return { execute: false, reason: 'convert_skipped_in_preview' }
        if (it.verdict === 0) return { execute: false, reason: 'rejected_in_preview' }
        return { execute: true, reason: null }
    }
    const key = plan.key ?? ''
    if (ctx.rejected.has(key)) return { execute: false, reason: 'folder_rejected_in_preview' }
    if (ctx.below.has(key)) return { execute: false, reason: 'too_few_after_review' }
    if (it.verdict === 0) return { execute: false, reason: 'rejected_in_preview' }
    return { execute: true, reason: null }
}

/** 复算只收缩、不改道（§5.2）：剔除后不足成组门槛的新目录不建、成员保留原位 */
function reviewContext(
    t: MockTask,
    db: MockTaskDb,
): {
    rejected: Set<string>
    below: Set<string>
    merged: Map<string, string>
    inflow: Map<string, number>
    applicable: number
    pool: number
    counts: { move: number; convert: number; keep: number }
} {
    const rejected = cascadeRejected(t)
    const merged = mergedIntoMap(t, db)
    const inflow = new Map<string, number>()
    const counts = { move: 0, convert: 0, keep: 0 }
    let applicable = 0
    let pool = 0
    // 先算 merged（改名并入的节点视同复用，不受成组门槛限制）
    const probe = { rejected, below: new Set<string>() }
    for (const it of t.items) {
        if (it.decision !== 'remaining') continue
        const stale = mockStale(t, it, db)
        if (stale) continue
        const plan = it.plan
        if (!plan) continue
        if (plan.decision === 'move') {
            const key = plan.key ?? ''
            const e = effective(t, it, db, { ...probe, below: merged.has(key) ? new Set() : new Set(['__never__']) })
            if (!e.execute) continue
            inflow.set(key, (inflow.get(key) ?? 0) + 1)
        }
    }
    // 成组门槛复算（先二级后一级；不回流、不合并空壳）
    const alive = new Set(t.nodes.filter(n => !n.reuseId && !rejected.has(n.key) && !merged.has(n.key)).map(n => n.key))
    for (const n of t.nodes) {
        if (n.parentKey && alive.has(n.key) && (inflow.get(n.key) ?? 0) < MIN_NEW_FOLDER_ITEMS) alive.delete(n.key)
    }
    for (const n of t.nodes) {
        if (!n.parentKey || !alive.has(n.key)) continue
        const subs = t.nodes.filter(x => x.parentKey === n.key && alive.has(x.key)).length
        if ((inflow.get(n.key) ?? 0) < MIN_NEW_FOLDER_ITEMS && subs === 0) alive.delete(n.key)
    }
    const below = new Set(
        t.nodes
            .filter(n => !n.reuseId && !merged.has(n.key) && !alive.has(n.key) && !rejected.has(n.key))
            .map(n => n.key),
    )
    const full = { rejected, below, merged }
    for (const it of t.items) {
        if (it.decision !== 'remaining') continue
        const plan = it.plan
        if (!plan || (plan.decision !== 'move' && plan.decision !== 'convert')) {
            counts.keep += 1
            continue
        }
        const e = effective(t, it, db, full)
        if (e.execute) {
            if (plan.decision === 'move') counts.move += 1
            else counts.convert += 1
            applicable += 1
            if ((it.verdict ?? null) === null) pool += 1
        } else {
            counts.keep += 1
        }
    }
    return { rejected, below, merged, inflow, applicable, pool, counts }
}

function previewRow(
    t: MockTask,
    db: MockTaskDb,
    it: MockItem,
    action: OrganizePreviewItem['action'],
    toPath: string | null,
    ctx: ReturnType<typeof reviewContext>,
): OrganizePreviewItem {
    const b = db.bookmarks.find(x => x.id === it.bookmark_id)
    const e = effective(t, it, db, ctx)
    return {
        itemId: it.id,
        bookmarkId: it.bookmark_id,
        title: b?.title ?? it.title ?? '',
        host: hostOfUrl(b?.url_canonical ?? ''),
        favicon_url: null,
        action,
        fromPath: b ? pathOf(db, b.folder_id, '') : null,
        toPath,
        reason: e.reason ?? it.plan?.reason ?? it.reason,
        verdict: it.verdict ?? null,
        stale: mockStale(t, it, db),
    }
}

function mockPreviewTree(t: MockTask, env: MockTaskEnv): OrganizePreviewTree & { task: OrganizeTask } {
    const db = env.db()
    const ctx = reviewContext(t, db)
    const counts = new Map<string, number>()
    for (const b of db.bookmarks) {
        if (b.materialized || b.status === 'archived') continue
        counts.set(b.folder_id, (counts.get(b.folder_id) ?? 0) + 1)
    }
    const nodeName = (key: string): string => t.renames.get(key) ?? t.nodes.find(n => n.key === key)?.name ?? key
    const inflowFolder = new Map<string, number>()
    for (const [key, c] of ctx.inflow) {
        const resolved = t.nodes.find(n => n.key === key)?.reuseId ?? ctx.merged.get(key)
        if (resolved) inflowFolder.set(resolved, (inflowFolder.get(resolved) ?? 0) + c)
    }
    const outFolder = new Map<string, number>()
    for (const it of t.items) {
        if (it.decision !== 'remaining') continue
        if (!it.plan || (it.plan.decision !== 'move' && it.plan.decision !== 'convert')) continue
        if (!effective(t, it, db, ctx).execute) continue
        const b = db.bookmarks.find(x => x.id === it.bookmark_id)
        if (b) outFolder.set(b.folder_id, (outFolder.get(b.folder_id) ?? 0) + 1)
    }
    const entities = new Map<string, OrganizePreviewNode>()
    const folderNode = (id: string): OrganizePreviewNode => {
        const hit = entities.get(`f:${id}`)
        if (hit) return hit
        const row = db.folders.find(f => f.id === id)
        const pIn = inflowFolder.get(id) ?? 0
        const pOut = outFolder.get(id) ?? 0
        const node: OrganizePreviewNode = {
            key: `f:${id}`,
            kind: 'folder',
            name: row?.name ?? '',
            path: pathOf(db, id, ''),
            outside: t.scope === 'folder' && id !== t.folder_id && !t.sourceIds.includes(id),
            rejected: false,
            belowThreshold: false,
            now: counts.get(id) ?? 0,
            after: (counts.get(id) ?? 0) - pOut + pIn,
            plannedIn: pIn,
            plannedOut: pOut,
            children: [],
            ...(t.nodes.find(n => n.reuseId === id) ? { planKey: t.nodes.find(n => n.reuseId === id)!.key } : {}),
        }
        entities.set(`f:${id}`, node)
        return node
    }
    const newNode = (key: string): OrganizePreviewNode => {
        const hit = entities.get(`n:${key}`)
        if (hit) return hit
        const n = t.nodes.find(x => x.key === key)!
        const pIn = ctx.inflow.get(key) ?? 0
        const rejected = ctx.rejected.has(key)
        const below = ctx.below.has(key)
        const node: OrganizePreviewNode = {
            key: `n:${key}`,
            kind: 'new',
            name: nodeName(key),
            path: newMockPath(t, db, key),
            outside: outsideOf(t, n),
            rejected,
            belowThreshold: below,
            now: 0,
            after: rejected || below ? 0 : pIn,
            plannedIn: pIn,
            plannedOut: 0,
            children: [],
        }
        entities.set(`n:${key}`, node)
        return node
    }
    // 现有目录树：目录范围 = 来源子树；整库 = 全部普通目录（收纳盒与「私人收藏」不参与）
    const inTree = new Set<string>()
    if (t.scope === 'folder') {
        inTree.add(t.folder_id)
        let grew = true
        while (grew) {
            grew = false
            for (const f of db.folders) {
                if (f.parent_id && inTree.has(f.parent_id) && !inTree.has(f.id)) {
                    inTree.add(f.id)
                    grew = true
                }
            }
        }
    } else {
        const excluded = new Set<string>()
        for (const f of db.folders)
            if (f.is_system_inbox === 1 || f.name === '私人收藏') {
                excluded.add(f.id)
                let grew = true
                while (grew) {
                    grew = false
                    for (const g of db.folders) {
                        if (g.parent_id && (excluded.has(g.parent_id) || g.parent_id === f.id) && !excluded.has(g.id)) {
                            excluded.add(g.id)
                            grew = true
                        }
                    }
                }
            }
        for (const f of db.folders) if (!excluded.has(f.id)) inTree.add(f.id)
    }
    const assemble = (folderId: string): OrganizePreviewNode => {
        const node = folderNode(folderId)
        const childFolders = db.folders.filter(f => f.parent_id === folderId && inTree.has(f.id)).map(f => `f:${f.id}`)
        const childNews = t.nodes
            .filter(n => {
                if (!n.parentKey) {
                    // 一级新建：目录范围 inside 挂来源根；整库 under 挂指定现有目录（由 reuseId 挂接）
                    return t.scope === 'folder' && n.placement !== 'top' && !n.reuseId && !ctx.merged.has(n.key)
                }
                const parent = t.nodes.find(x => x.key === n.parentKey)
                return parent?.reuseId === folderId && !ctx.merged.has(n.key)
            })
            .map(n => `n:${n.key}`)
        node.children = [...childFolders.map(assemble), ...childNews.map(newNode)]
        return node
    }
    const tree: OrganizePreviewNode[] =
        t.scope === 'folder'
            ? [assemble(t.folder_id)]
            : db.folders.filter(f => !f.parent_id && inTree.has(f.id)).map(f => assemble(f.id))
    // 整库范围：一级新建全部挂顶级（演示桩的规划不产生 under）；「目录外」组（目录范围）
    const outside: OrganizePreviewNode[] = []
    for (const n of t.nodes) {
        if (n.parentKey || n.reuseId || ctx.merged.has(n.key)) continue
        if (t.scope === 'library' || t.scope === 'selection') {
            tree.push(newNode(n.key))
            continue
        }
        if (n.placement === 'top') outside.push(newNode(n.key))
    }
    // 复用节点未在树上的（目录范围落在来源之外）：进「目录外」组
    if (t.scope === 'folder') {
        for (const n of t.nodes) {
            if (!n.reuseId || n.parentKey || t.sourceIds.includes(n.reuseId) || entities.get(`f:${n.reuseId}`)) continue
            outside.push(folderNode(n.reuseId))
        }
    }
    const converts = new Map<string, number>()
    for (const it of t.items) {
        if (it.decision !== 'remaining' || it.plan?.decision !== 'convert') continue
        if (!effective(t, it, db, ctx).execute || !it.plan.category) continue
        converts.set(it.plan.category, (converts.get(it.plan.category) ?? 0) + 1)
    }
    const convertTotal = [...converts.values()].reduce((a, b) => a + b, 0)
    const materials: OrganizePreviewNode = {
        key: 'materials',
        kind: 'materials',
        name: '资料库',
        path: '资料',
        outside: false,
        rejected: false,
        belowThreshold: false,
        now: 0,
        after: convertTotal,
        plannedIn: convertTotal,
        plannedOut: 0,
        children: [...converts.entries()].map(([p, c]) => ({
            key: `c:${p}`,
            kind: 'category' as const,
            name: p.split('/').pop() ?? p,
            path: p.split('/').join(' / '),
            outside: false,
            rejected: false,
            belowThreshold: false,
            now: 0,
            after: c,
            plannedIn: c,
            plannedOut: 0,
            children: [],
        })),
    }
    let newFolders = 0
    let reusedFolders = 0
    for (const n of t.nodes) {
        if (n.reuseId) {
            if (!ctx.rejected.has(n.key)) reusedFolders += 1
            continue
        }
        if (ctx.merged.has(n.key)) {
            reusedFolders += 1
            continue
        }
        if (!ctx.rejected.has(n.key) && !ctx.below.has(n.key)) newFolders += 1
    }
    return {
        task: view(t),
        summary: {
            move: ctx.counts.move,
            convert: ctx.counts.convert,
            keep: ctx.counts.keep,
            newFolders,
            reusedFolders,
        },
        verdict: { ok: t.verdictOk, wrong: t.verdictWrong, pool: ctx.pool },
        skipConverts: t.skipConvert,
        tree,
        outside,
        materials,
    }
}

function newMockPath(t: MockTask, db: MockTaskDb, key: string): string {
    const n = t.nodes.find(x => x.key === key)
    if (!n) return key
    const name = t.renames.get(key) ?? n.name
    if (n.parentKey) return `${newMockPath(t, db, n.parentKey)} / ${name}`
    if (n.placement === 'top') return name
    return `${t.folder_name} / ${name}`
}

function recountVerdicts(t: MockTask): void {
    t.verdictOk = t.items.filter(x => x.verdict === 1).length
    t.verdictWrong = t.items.filter(x => x.verdict === 0).length
    touch(t)
}

/** 抽检确定性：固定种子 + 条目 id 的 FNV 散列做全序（与服务端同算法） */
function mockSampleKey(seed: number, itemId: string): number {
    let h = (0x811c9dc5 ^ seed) >>> 0
    for (let i = 0; i < itemId.length; i++) {
        h ^= itemId.charCodeAt(i)
        h = Math.imul(h, 0x01000193) >>> 0
    }
    return h >>> 0
}

function mockSample(t: MockTask, env: MockTaskEnv, limit: number): { items: OrganizePreviewItem[]; pool: number } {
    const db = env.db()
    const ctx = reviewContext(t, db)
    const pool: Array<{ it: MockItem; k: number }> = []
    for (const it of t.items) {
        if (it.decision !== 'remaining' || it.verdict !== null) continue
        if (!it.plan || (it.plan.decision !== 'move' && it.plan.decision !== 'convert')) continue
        if (!effective(t, it, db, ctx).execute) continue
        if (mockStale(t, it, db)) continue
        pool.push({ it, k: mockSampleKey(t.sampleSeed, it.id) })
    }
    pool.sort((a, b) => a.k - b.k || (a.it.id < b.it.id ? -1 : 1))
    const items = pool
        .slice(0, Math.max(1, limit))
        .map(({ it }) =>
            it.plan!.decision === 'convert'
                ? previewRow(t, db, it, 'convert', `资料 / ${(it.plan!.category ?? '').split('/').join(' / ')}`, ctx)
                : previewRow(t, db, it, 'out', newMockPath(t, db, it.plan!.key ?? ''), ctx),
        )
    return { items, pool: pool.length }
}

// ---------- 路由 ----------

/** 返回 null = 不是本模块处理的路径；undefined = 路径匹配但方法不支持 */
export function mockOrganizeTask(
    method: string,
    path: string,
    ctx: { query: URLSearchParams; body?: unknown },
    env: MockTaskEnv,
): unknown | null | undefined {
    const seg = path.split('/').filter(Boolean)
    // 版本历史里撤销任务批次 → 走任务撤销（任务关联版本不绕过任务协调器）
    if (method === 'POST' && seg[0] === 'organize' && seg[1] === 'rollback' && seg.length === 3) {
        const v = env.db().versions.find(x => x.id === seg[2])
        const t = v?.task_id ? tasks.get(v.task_id) : undefined
        if (!t) return null
        if (v?.reverted) return { error: 'version_not_found_or_reverted' }
        mockOrganizeTask('POST', `/organize/tasks/${t.id}/undo`, ctx, env)
        return { reversed: t.undo_restored, skipped: [], undoVersionId: null, taskId: t.id, undoStatus: t.undo_status }
    }
    if (seg[0] !== 'organize' || seg[1] !== 'tasks') return null

    const offset = Math.max(0, Number(ctx.query.get('offset')) || 0)
    // 终态明细与服务端同口径：一次可拉全量（上限 10000）；其余列表仍上限 50
    const itemsList = method === 'GET' && seg[3] === 'items' && seg.length === 4
    const limit = Math.min(itemsList ? 10_000 : 50, Math.max(1, Number(ctx.query.get('limit')) || PAGE))
    const id = seg[2]
    const t = id ? tasks.get(id) : undefined
    if (id && !t) return { error: 'task_not_found' }

    // 创建即受理；同幂等键回同一任务；已有活动任务回它而不并行
    if (method === 'POST' && seg.length === 2) {
        const body = (ctx.body ?? {}) as {
            folderId?: string
            scope?: string
            requestId?: string
            preview?: boolean
            categoryCount?: number
            bookmarkIds?: string[]
        }
        const scope = body.scope ?? 'folder'
        // D125：与服务端同口径（5–15；非法值忽略）——演示态主题量少，数量主要作为「用户选择」透传
        const rawCount = body.categoryCount === undefined ? 0 : Math.trunc(Number(body.categoryCount))
        const categoryCount = Number.isFinite(rawCount) && rawCount >= 5 && rawCount <= 15 ? rawCount : 0
        if (scope !== 'folder' && scope !== 'library' && scope !== 'selection') return { error: 'invalid_scope' }
        const db = env.db()
        // D110：整库范围没有来源目录；范围 = 全部有效书签，收纳盒与「私人收藏」及其后代不参与
        const root = scope === 'folder' ? db.folders.find(f => f.id === body.folderId && !f.is_system_inbox) : null
        if (!root && scope === 'folder') return { error: 'folder_not_found' }
        const subtreeOf = (seed: (f: MockFolder) => boolean): Set<string> => {
            const ids = new Set<string>(db.folders.filter(seed).map(f => f.id))
            let grew = true
            while (grew) {
                grew = false
                for (const f of db.folders) {
                    if (f.parent_id && ids.has(f.parent_id) && !ids.has(f.id)) {
                        ids.add(f.id)
                        grew = true
                    }
                }
            }
            return ids
        }
        const mine = [...tasks.values()].find(x => x.requestId === String(body.requestId ?? ''))
        if (mine) return { task: view(mine), created: false, existing: false }
        const active = [...tasks.values()].find(ACTIVE)
        if (active) return { task: view(active), created: false, existing: true }

        // 范围快照：目录整理 = 目录及全部后代；整库整理 = 全部有效书签（收纳盒、私人收藏除外）。已转资料/归档排除，私密只计数
        const library = scope === 'library'
        const selection = scope === 'selection'
        const unrooted = library || selection
        const selectionIds = new Set((body.bookmarkIds ?? []).map(id => String(id)))
        if (selection && selectionIds.size === 0) return { error: 'bookmark_ids_required', hint: '请选择要重新归类的书签' }
        if (selection && selectionIds.size > 5000)
            return { error: 'selection_too_large', hint: '一次最多重新归类 5000 条，请缩小选择或改用重新归类全部书签' }
        const ids = unrooted ? new Set<string>() : subtreeOf(f => f.id === root!.id)
        const excludedFolderIds = library
            ? subtreeOf(f => f.is_system_inbox === 1 || f.name === '私人收藏')
            : new Set<string>()
        const inboxIds = library ? subtreeOf(f => f.is_system_inbox === 1) : new Set<string>()
        const inScope = (b: MockBm): boolean =>
            selection ? selectionIds.has(b.id) : library ? !excludedFolderIds.has(b.folder_id) : ids.has(b.folder_id)
        const isLive = (b: MockBm): boolean => !b.materialized && b.status !== 'archived'
        const excludedInbox = library ? db.bookmarks.filter(b => isLive(b) && inboxIds.has(b.folder_id)).length : 0
        const ts = env.now()
        const items: MockItem[] = []
        let protectedCount = 0
        let excluded = 0
        const nodeKeys = new Set<string>()
        const catSet = new Set<string>()
        for (const b of db.bookmarks) {
            if (!inScope(b)) continue
            if (b.materialized || b.status === 'archived') {
                excluded++
                continue
            }
            if (b.is_private === 1) {
                protectedCount++
                continue
            }
            const plan = planOf(b, {
                db,
                rootName: root?.name ?? '',
                preferExistingDirs: env.preferExistingDirs,
                selection,
            })
            if (plan.key) {
                nodeKeys.add(plan.key)
                if (plan.key.startsWith('s:')) nodeKeys.add(`t:${plan.key.slice(2).split('/')[0]}`)
            } else if (plan.category) catSet.add(plan.category)
            items.push({
                id: env.nid('ti'),
                bookmark_id: b.id,
                title: b.title,
                decision: 'remaining',
                reason: null,
                retryable: false,
                from_path: null,
                to_path: null,
                category_path: null,
                batch: null,
                updated_at: ts,
                plan,
                fromFolder: b.folder_id,
            })
        }
        if (items.length === 0)
            return {
                error: 'empty_scope',
                hint: selection
                    ? '所选书签里没有可整理的书签'
                    : library
                      ? '书签库里没有可整理的书签'
                      : '目录内没有可整理的书签',
            }
        const nodes: Node[] = [...nodeKeys].map(key => {
            const isSub = key.startsWith('s:')
            const name = isSub ? key.slice(2).split('/')[1]! : key.slice(2)
            const first = items.find(it => it.plan?.key === key)?.plan
            // 一级主题：规划里指定复用库内某个目录（可在来源之外）则直接复用；否则按规划建在来源目录下或顶级
            const reuseId = isSub ? null : (first?.reuseId ?? null)
            return {
                key,
                name,
                parentKey: isSub ? `t:${key.slice(2).split('/')[0]}` : null,
                reuseId,
                id: reuseId,
                ...(isSub || reuseId ? {} : { placement: first?.top ? ('top' as const) : ('inside' as const) }),
            }
        })
        // D95 成组门槛（与服务端同口径）：新目录直接承接不足 MIN_NEW_FOLDER_ITEMS 条同类就不建。
        // 二级不足 → 撤销，条目回流一级；一级直接承接不足：没有保住的子目录 → 不建；只保住一个 → 连它一起撤销
        const inflow = new Map<string, number>()
        for (const it of items) if (it.plan?.key) inflow.set(it.plan.key, (inflow.get(it.plan.key) ?? 0) + 1)
        const alive = new Set(nodes.map(n => n.key))
        for (const n of nodes.filter(x => x.parentKey && !x.reuseId)) {
            if ((inflow.get(n.key) ?? 0) >= MIN_NEW_FOLDER_ITEMS) continue
            alive.delete(n.key)
            inflow.set(n.parentKey!, (inflow.get(n.parentKey!) ?? 0) + (inflow.get(n.key) ?? 0))
        }
        for (const n of nodes.filter(x => !x.parentKey && !x.reuseId)) {
            const subs = nodes.filter(x => x.parentKey === n.key && alive.has(x.key) && !x.reuseId)
            if ((inflow.get(n.key) ?? 0) >= MIN_NEW_FOLDER_ITEMS || subs.length >= 2) continue
            alive.delete(subs.length === 1 ? subs[0]!.key : n.key)
        }
        for (const it of items) {
            const key = it.plan?.key
            if (!key || alive.has(key)) continue
            const parent = nodes.find(n => n.key === key)?.parentKey
            if (parent && alive.has(parent)) it.plan = { ...it.plan!, key: parent }
            else if (selection) {
                const topic = key.startsWith('s:') ? key.slice(2).split('/')[1] : key.slice(2)
                const reuseName = REUSE_BY_TOPIC[topic ?? ''] ?? topic
                const catchAll = new Set(['其他', '待整理', '未分类', '杂项', '未归类'])
                const hit = db.folders.find(f => f.name === reuseName && !f.is_system_inbox && !catchAll.has(f.name))
                if (hit && hit.id !== it.fromFolder) {
                    const reuseKey = `e:${hit.id}`
                    if (!nodes.some(n => n.key === reuseKey)) {
                        nodes.push({ key: reuseKey, name: hit.name, parentKey: null, reuseId: hit.id, id: hit.id })
                    }
                    alive.add(reuseKey)
                    it.plan = { ...it.plan!, key: reuseKey, reuseId: hit.id, reason: 'fallback_category' }
                } else {
                    it.plan = null
                    it.reason = 'too_few_to_group'
                }
            } else {
                it.plan = null
                it.reason = 'too_few_to_group'
            }
        }
        if (selection) {
            const catchAll = new Set(['其他', '待整理', '未分类', '杂项', '未归类'])
            for (const it of items) {
                if (!it.plan || it.plan.decision !== 'move' || !it.plan.key) continue
                const node = nodes.find(n => n.key === it.plan!.key)
                const folder = node?.reuseId ? db.folders.find(f => f.id === node.reuseId) : undefined
                const name = folder?.name ?? node?.name ?? ''
                if (!catchAll.has(name) && it.plan.key !== 't:未归类') continue
                it.plan = null
                it.reason = 'reclassify_unsure'
            }
        }
        const keptNodes = nodes.filter(n => alive.has(n.key))
        const existingCats = new Set(db.materials.map(m => m.category).filter(Boolean) as string[])
        // 整理预览：同范围已有待评估预览被新预览取代（§3.9，与服务端同口径）
        const preview = body.preview === true
        if (preview) {
            for (const pt of tasks.values()) {
                if (pt.status === 'review' && pt.scope === scope && pt.folder_id === (root?.id ?? '')) {
                    pt.status = 'discarded'
                    pt.error = 'preview_superseded'
                    pt.finished_at = env.now()
                    pt.can_continue = false
                    touch(pt)
                }
            }
        }
        const task: MockTask = {
            id: env.nid('task'),
            requestId: String(body.requestId ?? ''),
            scope,
            folder_id: root?.id ?? '',
            folder_name:
                root?.name ??
                (selection
                    ? items.length === 1
                        ? items[0]!.title || '所选书签'
                        : `所选 ${items.length} 条书签`
                    : '全部书签'),
            excluded_inbox: excludedInbox,
            status: 'running',
            phase: 'plan',
            phase_note: `${unrooted ? '正在归纳内容主题' : '正在归纳内容主题'} · 0 / ${items.length}`,
            mode: 'ai',
            total: items.length + protectedCount,
            checked: 0,
            remaining: items.length + protectedCount,
            planned: 0,
            moved: 0,
            moved_outside: 0,
            converted: 0,
            new_materials: 0,
            reused_materials: 0,
            unchanged: 0,
            skipped: protectedCount,
            failed: 0,
            protected_count: protectedCount,
            excluded_archived: excluded,
            planned_new_folders: keptNodes.filter(n => !n.reuseId).length,
            created_folders: 0,
            reused_folders: 0,
            planned_categories: catSet.size,
            new_categories: 0,
            reused_categories: 0,
            topics: [],
            error: null,
            revision: 1,
            can_continue: true,
            continue_expires_at: null,
            undo_status: 'none',
            undo_restored: 0,
            undo_kept: 0,
            undo_categories: 0,
            undo_folders: 0,
            created_at: ts,
            started_at: ts,
            phase_at: ts,
            finished_at: null,
            summary: null,
            items,
            nodes: keptNodes,
            cats: [...catSet].map(c => ({ path: c, existedBefore: existingCats.has(c) })),
            versionId: null,
            sourceIds: [...ids],
            preview,
            categoryCount: categoryCount || undefined,
            sampleSeed: Math.floor(Math.random() * 2_147_483_647) + 1,
            skipConvert: false,
            verdictOk: 0,
            verdictWrong: 0,
            rejectedKeys: new Set<string>(),
            renames: new Map<string, string>(),
        }
        tasks.set(task.id, task)
        // 规划阶段：逐批「归纳」（演示态只推进计数，结论已在上面落定）→ 提交阶段；
        // 预览任务规划完成停在待评估（零变更，§6.6 与服务端同分流）
        let planned = 0
        const planStep = (x: MockTask): void => {
            if (x.status === 'stopping') return finish(x, env)
            planned = Math.min(x.items.length, planned + 6)
            x.planned = planned
            x.phase_note = `${library ? '正在归纳全库内容主题' : '正在归纳内容主题'} · ${planned} / ${x.items.length}`
            touch(x)
            if (planned < x.items.length) schedule(x, planStep, 420)
            else if (
                x.preview &&
                (x.scope === 'selection' ||
                    x.items.some(
                        it =>
                            it.decision === 'remaining' &&
                            it.plan &&
                            (it.plan.decision === 'move' || it.plan.decision === 'convert'),
                    ))
            ) {
                x.status = 'review'
                x.phase = 'done'
                x.phase_note = null
                touch(x)
            } else {
                x.phase = 'commit'
                x.phase_note = '正在归位与转换'
                touch(x)
                schedule(x, y => commitBatch(y, env), 600)
            }
        }
        schedule(task, planStep, 500)
        return { task: view(task), created: true, existing: false }
    }

    if (method === 'GET' && seg.length === 2) {
        const all = [...tasks.values()].sort((a, b) => b.created_at.localeCompare(a.created_at))
        const active = all.find(ACTIVE)
        const review = all.find(x => x.status === 'review')
        return {
            tasks: all.slice(offset, offset + limit).map(view),
            total: all.length,
            active: active ? { id: active.id } : null,
            review: review ? { id: review.id } : null,
        }
    }
    if (!t) return undefined

    if (method === 'GET' && seg.length === 3) return { task: view(t) }

    if (method === 'GET' && seg[3] === 'reclassify') {
        if (t.scope !== 'selection') return { error: 'reclassify_scope_required', hint: '只有重新归类任务提供逐条建议' }
        if (t.status !== 'review' || !t.preview) return { error: 'task_not_in_review' }
        const db = env.db()
        const rc = reviewContext(t, db)
        const rows = t.items
            .filter(it => it.decision === 'remaining')
            .map(it => {
                const bm = db.bookmarks.find(b => b.id === it.bookmark_id)
                const e = effective(t, it, db, rc)
                let action: 'move' | 'keep' | 'convert' = 'keep'
                let toPath: string | null = null
                if (e.execute && it.plan?.decision === 'convert') {
                    action = 'convert'
                    toPath = `资料 / ${(it.plan.category ?? '').split('/').join(' / ')}`
                } else if (e.execute && it.plan?.decision === 'move' && it.plan.key) {
                    action = 'move'
                    const node = t.nodes.find(n => n.key === it.plan!.key)
                    toPath = node?.reuseId ? pathOf(db, node.reuseId, '') : newMockPath(t, db, it.plan.key)
                }
                return {
                    itemId: it.id,
                    bookmarkId: it.bookmark_id,
                    title: bm?.title ?? it.title ?? '',
                    host: bm ? bm.url_canonical.replace(/^https?:\/\//, '').split('/')[0] ?? '' : '',
                    action,
                    fromPath: bm ? pathOf(db, bm.folder_id, '') : it.from_path,
                    toPath,
                    reason: it.verdict === 0 ? 'user_keep' : (e.reason ?? it.plan?.reason ?? it.reason),
                    verdict: it.verdict ?? null,
                    stale: mockStale(t, it, db),
                }
            })
        const applicable = rows.filter(r => r.action !== 'keep').length
        return { items: rows.slice(offset, offset + limit), total: rows.length, applicable }
    }

    if (method === 'PATCH' && seg[3] === 'items' && seg[5] === 'target') {
        if (t.scope !== 'selection') return { error: 'reclassify_scope_required', hint: '只有重新归类任务可以改去向' }
        if (t.status !== 'review') return { error: 'task_not_in_review' }
        const it = t.items.find(x => x.id === seg[4])
        if (!it) return { error: 'item_not_found' }
        const db = env.db()
        const folderId = (ctx.body as { folderId?: string | null } | undefined)?.folderId ?? null
        if (!folderId) {
            it.verdict = 0
            recountVerdicts(t)
            touch(t)
            return { task: view(t) }
        }
        const folder = db.folders.find(f => f.id === folderId)
        if (!folder) return { error: 'folder_not_found', hint: '目标目录不存在' }
        if (folder.is_system_inbox === 1 || folder.name === '私人收藏') {
            return { error: 'invalid_target', hint: '不能归入收纳盒或私人收藏' }
        }
        if (['其他', '待整理', '未分类', '杂项', '未归类'].includes(folder.name)) {
            return { error: 'invalid_target', hint: '重新归类不能放到未归类这类兜底目录' }
        }
        const bm = db.bookmarks.find(b => b.id === it.bookmark_id)
        if (bm && bm.folder_id === folder.id) {
            it.plan = null
            it.reason = 'already_placed'
            it.verdict = null
            touch(t)
            return { task: view(t) }
        }
        const key = `e:${folder.id}`
        if (!t.nodes.some(n => n.key === key)) {
            t.nodes.push({ key, name: folder.name, parentKey: null, reuseId: folder.id, id: folder.id })
        }
        it.plan = { decision: 'move', key, category: null, reason: 'user_retarget', reuseId: folder.id, top: false }
        it.reason = 'user_retarget'
        it.verdict = null
        touch(t)
        return { task: view(t) }
    }

    // ---------- 整理预览（待评估；节点 key 走 query 参数，与服务端同口径） ----------
    if (method === 'GET' && seg[3] === 'preview' && seg.length === 4) {
        if (t.status !== 'review' || !t.preview) return { error: 'task_not_in_review' }
        return mockPreviewTree(t, env)
    }
    if (method === 'GET' && seg[3] === 'preview' && seg[4] === 'items') {
        if (t.status !== 'review') return { error: 'task_not_in_review' }
        const node = ctx.query.get('node') ?? ''
        const view = (ctx.query.get('view') ?? 'in') as 'in' | 'keep' | 'out'
        const db = env.db()
        const rc = reviewContext(t, db)
        let rows: OrganizePreviewItem[] = []
        if (node === 'materials' || node.startsWith('c:')) {
            const category = node.startsWith('c:') ? node.slice(2) : null
            const converts = t.items.filter(
                (it): it is MockItem & { plan: Plan & { decision: 'convert' } } =>
                    it.decision === 'remaining' &&
                    it.plan?.decision === 'convert' &&
                    (category === null || it.plan.category === category),
            )
            rows = converts
                .filter(it => effective(t, it, db, rc).execute)
                .map(it =>
                    previewRow(t, db, it, 'convert', `资料 / ${(it.plan.category ?? '').split('/').join(' / ')}`, rc),
                )
        } else if (node.startsWith('n:')) {
            const key = node.slice(2)
            if (!t.nodes.some(n => n.key === key)) return { error: 'preview_node_not_found' }
            const dropped = rc.rejected.has(key) || rc.below.has(key)
            if (view === 'in' && !dropped) {
                const moves = t.items.filter(
                    (it): it is MockItem & { plan: Plan & { decision: 'move'; key: string } } =>
                        it.decision === 'remaining' && it.plan?.decision === 'move' && it.plan.key === key,
                )
                rows = moves
                    .filter(it => effective(t, it, db, rc).execute)
                    .map(it => previewRow(t, db, it, 'in', newMockPath(t, db, key), rc))
            } else if (view === 'keep' && dropped) {
                const moves = t.items.filter(
                    (it): it is MockItem & { plan: Plan & { decision: 'move'; key: string } } =>
                        it.decision === 'remaining' && it.plan?.decision === 'move' && it.plan.key === key,
                )
                rows = moves.map(it => previewRow(t, db, it, 'keep', null, rc))
            }
        } else if (node.startsWith('f:')) {
            const folderId = node.slice(2)
            const keysHere = new Set(
                t.nodes.filter(n => n.reuseId === folderId || rc.merged.get(n.key) === folderId).map(n => n.key),
            )
            const currentIn = (bid: string): boolean => db.bookmarks.find(x => x.id === bid)?.folder_id === folderId
            if (view === 'in') {
                const moves = t.items.filter(
                    (it): it is MockItem & { plan: Plan & { decision: 'move'; key: string } } =>
                        it.decision === 'remaining' &&
                        it.plan?.decision === 'move' &&
                        it.plan.key !== null &&
                        keysHere.has(it.plan.key),
                )
                rows = moves
                    .filter(it => effective(t, it, db, rc).execute)
                    .map(it => previewRow(t, db, it, 'in', pathOf(db, folderId, ''), rc))
            } else if (view === 'out') {
                const actions = t.items.filter(it => {
                    if (it.decision !== 'remaining' || !it.plan) return false
                    if (!effective(t, it, db, rc).execute) return false
                    if (!currentIn(it.bookmark_id)) return false
                    if (it.plan.decision === 'convert') return true
                    if (it.plan.decision !== 'move') return false
                    const resolved =
                        t.nodes.find(n => n.key === it.plan?.key)?.reuseId ?? rc.merged.get(it.plan.key ?? '')
                    return resolved !== folderId
                })
                rows = actions.map(it =>
                    it.plan!.decision === 'convert'
                        ? previewRow(
                              t,
                              db,
                              it,
                              'convert',
                              `资料 / ${(it.plan!.category ?? '').split('/').join(' / ')}`,
                              rc,
                          )
                        : previewRow(t, db, it, 'out', newMockPath(t, db, it.plan!.key ?? ''), rc),
                )
            } else {
                const outIds = new Set(
                    t.items
                        .filter(
                            it =>
                                it.decision === 'remaining' &&
                                it.plan &&
                                effective(t, it, db, rc).execute &&
                                currentIn(it.bookmark_id),
                        )
                        .map(it => it.bookmark_id),
                )
                rows = db.bookmarks
                    .filter(
                        b =>
                            b.folder_id === folderId && !b.materialized && b.status !== 'archived' && !outIds.has(b.id),
                    )
                    .map(b => {
                        const it = t.items.find(x => x.bookmark_id === b.id)
                        return it
                            ? previewRow(t, db, it, 'keep', null, rc)
                            : {
                                  itemId: null,
                                  bookmarkId: b.id,
                                  title: b.title,
                                  host: hostOfUrl(b.url_canonical),
                                  favicon_url: null,
                                  action: 'keep' as const,
                                  fromPath: null,
                                  toPath: null,
                                  reason: null,
                                  verdict: null,
                                  stale: null,
                              }
                    })
            }
        } else {
            return { error: 'preview_node_not_found' }
        }
        return { items: rows.slice(offset, offset + limit), total: rows.length }
    }
    if (method === 'GET' && seg[3] === 'preview' && seg[4] === 'sample') {
        if (t.status !== 'review') return { error: 'task_not_in_review' }
        return mockSample(t, env, limit)
    }
    if (method === 'GET' && seg[3] === 'readiness') {
        if (t.status !== 'review') return { error: 'task_not_in_review' }
        const db = env.db()
        const ctx = reviewContext(t, db)
        const byReason = new Map<string, number>()
        for (const it of t.items) {
            const s = mockStale(t, it, db)
            if (s) byReason.set(s, (byReason.get(s) ?? 0) + 1)
        }
        return {
            applicable: ctx.applicable,
            stale: [...byReason.entries()]
                .map(([reason, count]) => ({ reason, count }))
                .sort((a, b) => b.count - a.count),
            rootMissing: t.scope === 'folder' && !db.folders.some(f => f.id === t.folder_id),
        }
    }
    if (method === 'PUT' && seg[3] === 'items' && seg[5] === 'verdict') {
        if (t.status !== 'review') return { error: 'task_not_in_review' }
        const it = t.items.find(x => x.id === seg[4])
        if (!it) return { error: 'item_not_found' }
        if (it.plan?.decision !== 'move' && it.plan?.decision !== 'convert') return { error: 'not_action_item' }
        const raw = (ctx.body as { verdict?: string | null } | undefined)?.verdict ?? null
        it.verdict = raw === 'ok' ? 1 : raw === 'wrong' ? 0 : null
        recountVerdicts(t)
        return { task: view(t) }
    }
    if (method === 'PATCH' && seg[3] === 'preview' && seg[4] === 'node') {
        if (t.status !== 'review') return { error: 'task_not_in_review' }
        const rawKey = ctx.query.get('node') ?? ''
        // D115：与服务端 patchPreviewNode 同口径——预览树 key（n: 前缀）与计划 key 都接受
        const key = rawKey.startsWith('n:') ? rawKey.slice(2) : rawKey
        const node = t.nodes.find(n => n.key === key)
        if (!node) return { error: 'preview_node_not_found' }
        const body = (ctx.body ?? {}) as { name?: string; rejected?: boolean }
        if (body.name !== undefined) {
            if (node.reuseId) return { error: 'rename_only_new' }
            const name = String(body.name).replace(/[/\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64)
            if (!name) return { error: 'invalid_name' }
            t.renames.set(key, name)
            node.name = name
        }
        if (body.rejected !== undefined) {
            const seed = new Set(t.rejectedKeys)
            if (body.rejected) seed.add(key)
            else seed.delete(key)
            t.rejectedKeys = seed
        }
        touch(t)
        return { task: view(t) }
    }
    if (method === 'PATCH' && seg[3] === 'review') {
        if (t.status !== 'review') return { error: 'task_not_in_review' }
        t.skipConvert = (ctx.body as { skipConverts?: boolean } | undefined)?.skipConverts === true
        touch(t)
        return { task: view(t) }
    }
    if (method === 'POST' && seg[3] === 'apply') {
        if (t.status !== 'review' || !t.preview) return { error: 'task_not_in_review' }
        if ([...tasks.values()].some(ACTIVE)) return { error: 'organize_task_active' }
        const db = env.db()
        if (t.scope === 'folder' && !db.folders.some(f => f.id === t.folder_id)) return { error: 'root_folder_missing' }
        // 应用前改写：被否决条目的方案清掉（提交阶段按 keep 收尾），可应用的照方案快进既有提交
        const ctx = reviewContext(t, db)
        let applicable = 0
        for (const it of t.items) {
            if (it.decision !== 'remaining' || !it.plan) continue
            if (it.plan.decision !== 'move' && it.plan.decision !== 'convert') continue
            if (mockStale(t, it, db)) continue
            const e = effective(t, it, db, ctx)
            if (e.execute) {
                applicable += 1
                continue
            }
            if (e.reason) {
                it.plan = null
                it.reason = e.reason
            }
        }
        if (applicable === 0) return { error: 'nothing_to_apply', hint: '没有可应用的调整——所有建议都被否决或已失效' }
        t.status = 'running'
        t.phase = 'commit'
        t.finished_at = null
        t.phase_note = '正在归位与转换'
        touch(t)
        schedule(t, y => commitBatch(y, env), 500)
        return { task: view(t) }
    }
    if (method === 'POST' && seg[3] === 'discard') {
        if (t.status !== 'review') return { error: 'task_not_in_review' }
        t.status = 'discarded'
        t.error = 'preview_discarded'
        t.finished_at = env.now()
        t.can_continue = false
        touch(t)
        return { task: view(t) }
    }

    if (method === 'GET' && seg[3] === 'items') {
        const map: Record<string, string[]> = {
            moved: ['moved'],
            converted: ['converted'],
            unchanged: ['keep'],
            skipped: ['skip'],
            failed: ['fail'],
            changed: ['moved', 'converted'],
        }
        const decisions = map[ctx.query.get('result') ?? '']
        const rows = decisions ? t.items.filter(it => decisions.includes(it.decision)) : t.items
        return {
            items: rows.slice(offset, offset + limit).map(publicItem),
            total: rows.length,
            protectedCount: decisions?.includes('skip') ? t.protected_count : 0,
        }
    }

    if (method === 'GET' && seg[3] === 'folders') {
        // 未创建的节点按规划推算完整路径：顶级主题只写主题名，其余从被整理目录写起（与服务端同口径）
        const plannedPath = (n: Node): string => {
            if (n.id) return pathOf(env.db(), n.id, t.folder_id)
            if (!n.parentKey)
                return n.placement === 'top' || t.scope === 'library' || t.scope === 'selection'
                    ? n.name
                    : `${t.folder_name} / ${n.name}`
            const parent = t.nodes.find(x => x.key === n.parentKey)
            return parent ? `${plannedPath(parent)} / ${n.name}` : n.name
        }
        const rows: OrganizeTaskFolder[] = t.nodes.map(n => {
            const mine = t.items.filter(it => it.decision === 'moved' && it.plan?.key === n.key).length
            return {
                key: n.key,
                path: plannedPath(n),
                state: n.reuseId ? 'reused' : n.id ? 'created' : 'unapplied',
                folder_id: n.id,
                planned_count: mine,
                actual_count: mine,
                outside: outsideOf(t, n),
            }
        })
        return { folders: rows.slice(offset, offset + limit), total: rows.length }
    }

    if (method === 'GET' && seg[3] === 'material-categories') {
        const rows: OrganizeTaskCategory[] = t.cats.map(c => {
            const mine = t.items.filter(it => it.decision === 'converted' && it.plan?.category === c.path).length
            return {
                path: c.path,
                state: mine > 0 ? (c.existedBefore ? 'reused' : 'new') : 'unapplied',
                planned_count: mine,
                actual_count: mine,
            }
        })
        return { categories: rows.slice(offset, offset + limit), total: rows.length }
    }

    if (method === 'POST' && seg[3] === 'stop') {
        if (['queued', 'running'].includes(t.status)) {
            t.status = 'stopping'
            touch(t)
        }
        return { task: view(t) }
    }

    if (method === 'POST' && seg[3] === 'continue') {
        if (t.status === 'review') return { error: 'task_not_in_review' }
        if (ACTIVE(t) || t.status === 'stopping') return { error: 'task_active' }
        if (t.undo_status !== 'none') return { error: 'task_undo_started' }
        const mode = (ctx.body as { mode?: string } | undefined)?.mode === 'failed' ? 'failed' : 'remaining'
        const targets = t.items.filter(it =>
            mode === 'failed' ? it.decision === 'fail' : it.decision === 'remaining' || it.decision === 'fail',
        )
        if (targets.length === 0) return { error: 'nothing_to_continue' }
        for (const it of targets) {
            it.decision = 'remaining'
            it.reason = null
        }
        t.status = 'running'
        t.phase = 'commit'
        t.finished_at = null
        t.phase_note = '正在归位与转换'
        touch(t)
        schedule(t, x => commitBatch(x, env), 500)
        return { task: view(t), reopened: targets.length }
    }

    if (method === 'POST' && seg[3] === 'undo') {
        if (['pending', 'running', 'completed'].includes(t.undo_status)) {
            return { task: view(t), pending: ['pending', 'running'].includes(t.undo_status) }
        }
        // 运行中：先停止并排空，再逆放（提交循环在下一个批次边界收尾）
        if (['queued', 'running'].includes(t.status)) {
            t.status = 'stopping'
            t.undo_status = 'pending'
            touch(t)
            return { task: view(t), pending: true }
        }
        if (!t.versionId) return { error: 'nothing_to_undo' }
        runUndo(t, env)
        return { task: view(t), pending: false }
    }

    return undefined
}
