/**
 * D252 整理 Agent · 体检与结构收尾。
 * 「已有目录优先」只提出复用与空目录；「按内容规划」还可合并、提级、改名。
 * 合并走 mergeFoldersAtomic，空壳当场撤掉并写入任务版本。
 */
import { normalizeFolderName } from '@mf/shared'
import { canonicalTopicName, cleanTopic } from './plan-helpers'
import { isCatchAllFolderName } from '../pipeline/purpose'
import type { Store } from '../../db/store'
import { assembleOrganizeVision, structureScope, type OrganizeVision } from './agent-vision'

export interface StructurePlan {
    allowRestructure: boolean
    fingerprints: Record<string, string>
    reuse: Array<{ folderId: string; path: string[] }>
    merge: Array<{ fromId: string; toId: string; reason: string }>
    lift: Array<{ folderId: string; toParentId: string | null; reason: string }>
    rename: Array<{ folderId: string; name: string; reason: string }>
    empty: Array<{ folderId: string; path: string[] }>
}

export interface StructureResult {
    reused: number
    merged: number
    lifted: number
    renamed: number
    emptyPending: Array<{ folderId: string; path: string[] }>
}

// Require nearly half of the smaller title vocabulary to agree for a nested-name merge.
export const STRUCTURE_TITLE_OVERLAP = 0.45
const pathParts = (path: string): string[] => path.split(' / ').filter(Boolean)

function titleTokens(titles: Array<{ title: string }>): Set<string> {
    const out = new Set<string>()
    for (const t of titles) {
        for (const tok of t.title.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
            if (tok.length >= 2) out.add(tok)
        }
    }
    return out
}

function overlap(a: Set<string>, b: Set<string>): number {
    if (a.size === 0 || b.size === 0) return 0
    let hit = 0
    for (const x of a) if (b.has(x)) hit += 1
    return hit / Math.min(a.size, b.size)
}

export function auditStructure(
    vision: OrganizeVision,
    preferExistingDirs: boolean,
    opts: { lift?: boolean; scope?: Set<string>; rootId?: string } = {},
): StructurePlan {
    const plan: StructurePlan = {
        allowRestructure: !preferExistingDirs,
        fingerprints: {},
        reuse: [],
        merge: [],
        lift: [],
        rename: [],
        empty: [],
    }
    const byParent = new Map<string, typeof vision.folders>()
    for (const f of vision.folders) {
        plan.reuse.push({ folderId: f.id, path: pathParts(f.path) })
        if (!f.mutable || (opts.scope && !opts.scope.has(f.id)) || opts.rootId === f.id) continue
        plan.fingerprints[f.id] = f.fingerprint
        if (f.empty) plan.empty.push({ folderId: f.id, path: pathParts(f.path) })
        const key = JSON.stringify([f.root, f.parentId])
        const arr = byParent.get(key) ?? []
        arr.push(f)
        byParent.set(key, arr)
    }
    if (preferExistingDirs) return plan

    const overlapThreshold = STRUCTURE_TITLE_OVERLAP
    for (const siblings of byParent.values()) {
        for (let i = 0; i < siblings.length; i++) {
            for (let j = i + 1; j < siblings.length; j++) {
                const a = siblings[i]!
                const b = siblings[j]!
                if (isCatchAllFolderName(a.name) || isCatchAllFolderName(b.name)) continue
                const na = normalizeFolderName(a.name)
                const nb = normalizeFolderName(b.name)
                const sameName = !!na && na === nb
                const nestedName = !!na && !!nb && (na.includes(nb) || nb.includes(na)) && na !== nb
                const similar = overlap(titleTokens(a.titles), titleTokens(b.titles)) >= overlapThreshold
                if (!sameName && !(nestedName && similar)) continue
                const keep = a.subtreeCount >= b.subtreeCount ? a : b
                const drop = keep.id === a.id ? b : a
                plan.merge.push({
                    fromId: drop.id,
                    toId: keep.id,
                    reason: sameName ? '同层同名' : '同层近义且内容同类',
                })
            }
        }
    }

    if (opts.lift === false) return plan
    for (const f of vision.folders) {
        const canonical = canonicalTopicName(f.name)
        if (!f.aiCreated || !plan.fingerprints[f.id] || !canonical || canonical === cleanTopic(f.name)) continue
        if (plan.merge.some(m => m.fromId === f.id || m.toId === f.id)) continue
        if (vision.folders.some(s => s.root === f.root && s.parentId === f.parentId && s.name === canonical)) continue
        plan.rename.push({ folderId: f.id, name: canonical, reason: '统一已有的同义主题名称' })
    }

    for (const child of vision.folders) {
        if (!child.parentId || !plan.fingerprints[child.id]) continue
        const wrapper = vision.folders.find(p => p.id === child.parentId)
        if (!wrapper?.parentId || !plan.fingerprints[wrapper.id]) continue
        if (opts.scope && !opts.scope.has(wrapper.parentId)) continue
        // A user-created intermediate directory can encode intent even when it holds only children.
        if (!wrapper.aiCreated && normalizeFolderName(wrapper.name) !== normalizeFolderName(child.name)) continue
        if (wrapper.directCount > 0) continue
        if (isCatchAllFolderName(wrapper.name) || isCatchAllFolderName(child.name)) continue
        plan.lift.push({
            folderId: child.id,
            toParentId: wrapper.parentId,
            reason: '中间层只起分组作用',
        })
    }
    return plan
}

export function applyStructurePlan(
    store: Store,
    plan: StructurePlan,
    taskId: string,
    taskBatch: number,
    live: OrganizeVision,
    emit: (message: string) => void,
): StructureResult {
    const task = store.getOrganizeTask(taskId)!
    const result: StructureResult = { reused: task.reused_folders, merged: 0, lifted: 0, renamed: 0, emptyPending: [] }
    const scope = structureScope(store, task)
    const allowed = new Set(
        live.folders
            .filter(f => scope.has(f.id) && f.mutable && plan.fingerprints?.[f.id] === f.fingerprint)
            .map(f => f.id),
    )
    const touched = new Set<string>()
    const clean = (id: string) => allowed.has(id) && !touched.has(id)
    const mark = (id: string) => {
        for (const child of store.folderSubtreeIds(id)) touched.add(child)
        let parentId = store.getFolder(id)?.parent_id
        while (parentId && !touched.has(parentId)) {
            touched.add(parentId)
            parentId = store.getFolder(parentId)?.parent_id
        }
    }
    for (const m of plan.merge) {
        if (!clean(m.fromId) || !clean(m.toId)) {
            emit('目录结构或书签已变化，跳过这项合并')
            continue
        }
        mark(m.fromId)
        mark(m.toId)
        store.mergeFoldersAtomic(m.fromId, m.toId, 'organize_task', { taskId, taskBatch: taskBatch++ })
        result.merged++
        emit('已合并目录')
    }
    const actions: unknown[] = []
    for (const lift of plan.lift) {
        const f = store.getFolder(lift.folderId)
        if (
            !f?.parent_id ||
            !clean(f.id) ||
            !allowed.has(f.parent_id) ||
            !lift.toParentId ||
            !scope.has(lift.toParentId)
        )
            continue
        const wrapper = store.getFolder(f.parent_id)
        if (wrapper?.parent_id !== lift.toParentId || store.findFolderUnder(f.name, lift.toParentId, f.root)) continue
        const moved = store.moveFolder(f.id, lift.toParentId)
        if (!moved) continue
        touched.add(f.id)
        actions.push({
            type: 'moveFolder',
            folderId: f.id,
            fromParentId: f.parent_id,
            fromRoot: f.root,
            toParentId: moved.parent_id,
            toRoot: moved.root,
            revAfter: moved.rev,
        })
        result.lifted++
        emit(`已提升目录「${f.name}」`)
    }
    for (const r of plan.rename) {
        const f = store.getFolder(r.folderId)
        if (!f || !clean(f.id) || isCatchAllFolderName(r.name) || store.findFolderUnder(r.name, f.parent_id, f.root))
            continue
        const renamed = store.renameFolder(f.id, r.name)
        if (!renamed) continue
        actions.push({ type: 'rename', folderId: f.id, fromName: f.name, toName: r.name, revAfter: renamed.rev })
        result.renamed++
        emit(`已将目录改名为「${r.name}」`)
    }
    if (actions.length) store.saveVersion(null, actions, { label: 'organize_task', taskId, taskBatch })
    return result
}

export function emptyCandidates(vision: OrganizeVision, scope: Set<string>, rootId: string) {
    return vision.folders
        .filter(f => f.empty && f.id !== rootId && scope.has(f.id))
        .map(f => ({ folderId: f.id, path: pathParts(f.path), fingerprint: f.fingerprint }))
}

export function confirmEmptyFolders(store: Store, taskId: string, ids: string[]) {
    return store.inTransaction(() => {
        const task = store.getOrganizeTask(taskId)!
        if (task.undo_status !== 'none') return null
        const structure = JSON.parse(task.structure_json ?? '{}')
        const pending: ReturnType<typeof emptyCandidates> = structure.emptyPending ?? []
        const live = emptyCandidates(assembleOrganizeVision(store), structureScope(store, task), task.folder_id)
        const requested = new Set(ids)
        const deletable = live.filter(
            row =>
                requested.has(row.folderId) &&
                pending.some(p => p.folderId === row.folderId && p.fingerprint === row.fingerprint),
        )
        if (deletable.length !== requested.size) return null
        const removed = new Map<string, NonNullable<ReturnType<Store['getFolder']>>>()
        for (const row of deletable) {
            for (const id of store.folderSubtreeIds(row.folderId)) removed.set(id, store.getFolder(id)!)
        }
        // Inverse replay must recreate parents before children, including former lift/merge parents.
        const depths = new Map([...removed.keys()].map(id => [id, store.folderDepth(id)]))
        const actions = [...removed.values()]
            .sort((a, b) => depths.get(b.id)! - depths.get(a.id)!)
            .map(f => ({
                type: 'pruneFolder',
                folder: {
                    id: f.id,
                    parent_id: f.parent_id,
                    name: f.name,
                    root: f.root,
                    sort: f.sort,
                    source: f.source,
                },
            }))
        let deleted = 0
        for (const row of deletable) {
            if (store.getFolder(row.folderId)) deleted += store.deleteFolderTree(row.folderId).folders
        }
        if (actions.length)
            store.saveVersion(null, actions, {
                label: 'organize_task',
                taskId,
                taskBatch: store.taskVersions(taskId).length + 1,
            })
        structure.emptyPending = pending.filter(row => store.getFolder(row.folderId))
        store.updateOrganizeTask(taskId, { structure_json: JSON.stringify(structure) })
        return deleted
    })
}
