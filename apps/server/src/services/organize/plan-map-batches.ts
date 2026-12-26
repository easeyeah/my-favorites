import { sha256Text } from '../../security/hash'
import { PLAN_MAP_TIMEOUT_MS, PlanError, type PlanContext } from './plan-contract'
import { libraryMapSystem, mapSystem } from './plan-prompts'
import { ORGANIZE_FOLDER_LIST_CAP } from './agent-vision'

type Folder = { id: string; path: string; samples: string[]; aiCreated?: boolean }
type Topic = { key: string; name: string; count: number; samples: string[] }
type Answer = {
    key: string
    reuseId?: string | null
    place?: string
    parentId?: string | null
    fallbackId?: string | null
}

// Serialized UTF-8 input budgets leave room for instructions, model output and JSON overhead.
export const MAP_FOLDER_BYTES = 16_000
export const MAP_TOPIC_BYTES = 6_000

function pages<T>(rows: T[], budget: number, identity?: (row: T) => string): T[][] {
    const ids = new Set<string>()
    const batches: T[][] = []
    let page: T[] = []
    let used = 2
    for (const row of rows) {
        const size = Buffer.byteLength(JSON.stringify(row)) + 1
        if (size + 2 > budget)
            throw new PlanError('map_input_too_large', '单项目录路径或主题超过规划预算，请缩短名称后重试。')
        if (page.length && (used + size > budget || (identity && ids.has(identity(row))))) {
            batches.push(page)
            page = []
            ids.clear()
            used = 2
        }
        if (identity) ids.add(identity(row))
        page.push(row)
        used += size
    }
    if (page.length || !batches.length) batches.push(page)
    return batches
}

function folderPages(folders: Folder[]): Folder[][] {
    const rows: Folder[] = []
    for (const f of folders) {
        const overhead = Buffer.byteLength(JSON.stringify({ ...f, samples: [] })) + 4
        for (let i = 0; i < Math.max(1, f.samples.length); i += ORGANIZE_FOLDER_LIST_CAP) {
            for (const samples of pages(
                f.samples.slice(i, i + ORGANIZE_FOLDER_LIST_CAP),
                MAP_FOLDER_BYTES - overhead,
            )) {
                rows.push({ ...f, samples })
            }
        }
    }
    return pages(rows, MAP_FOLDER_BYTES, row => row.id)
}

export async function mapInBatches(ctx: PlanContext, topics: Topic[], folders: Folder[]): Promise<Map<string, Answer>> {
    const { store, host, task } = ctx
    const checkpoint = JSON.parse(store.getOrganizeTask(task.id)?.checkpoint_json ?? '{}')
    const saved: Record<string, Answer[]> = checkpoint.mapping ?? {}
    const system = ctx.library ? libraryMapSystem() : mapSystem(ctx.root!.name, [])
    async function ask(nodes: Topic[], candidates: Folder[]): Promise<Answer[]> {
        await host.checkpoint()
        const content = JSON.stringify({ ...(ctx.root ? { source: ctx.root.name } : {}), nodes, folders: candidates })
        const digest = sha256Text(JSON.stringify([ctx.modelTag, ctx.treeFingerprint, system, content]))
        if (saved[digest]) return saved[digest]
        let raw: { nodes?: Answer[] }
        try {
            raw = await host.callJson(
                [
                    { role: 'system', content: system },
                    { role: 'user', content },
                ],
                PLAN_MAP_TIMEOUT_MS,
            )
        } catch (error) {
            await host.checkpoint()
            const detail = String(error).slice(0, 160)
            throw new PlanError('plan_mapping_failed', `目录方案规划失败（${detail}），尚未应用任何调整。可稍后重试。`)
        }
        await host.checkpoint()
        const keys = new Set(nodes.map(n => n.key))
        const ids = new Set(candidates.map(c => c.id))
        const answers: Answer[] = []
        for (const row of Array.isArray(raw?.nodes) ? raw.nodes : []) {
            if (!row || !keys.delete(row.key)) continue
            answers.push({
                key: row.key,
                ...(row.reuseId === undefined
                    ? {}
                    : { reuseId: row.reuseId && ids.has(row.reuseId) ? row.reuseId : null }),
                place: ['inside', 'under', 'top'].includes(row.place ?? '') ? row.place : undefined,
                parentId: row.parentId && ids.has(row.parentId) ? row.parentId : null,
                fallbackId: row.fallbackId && ids.has(row.fallbackId) ? row.fallbackId : null,
            })
        }
        saved[digest] = answers
        store.updateOrganizeTask(task.id, {
            checkpoint_json: JSON.stringify({ ...checkpoint, round: 'mapping', mapping: saved }),
        })
        return answers
    }
    const groups = folderPages(folders)
    const result = new Map<string, Answer>()
    for (const nodes of pages(topics, MAP_TOPIC_BYTES)) {
        const proposals = new Map<string, Answer[]>()
        for (const [i, group] of groups.entries()) {
            if (groups.length > 1) host.note(`正在对照目录证据 · ${i + 1} / ${groups.length}`)
            for (const row of await ask(nodes, group)) {
                const votes = proposals.get(row.key) ?? []
                votes.push(row)
                proposals.set(row.key, votes)
            }
        }
        for (const n of nodes) {
            const votes = proposals.get(n.key) ?? []
            if (!votes.length) continue
            const choices = votes.filter(v => v.reuseId)
            const alternatives = choices.length ? choices : votes
            const ids = new Set(alternatives.flatMap(v => [v.reuseId, v.parentId, v.fallbackId]).filter(Boolean))
            if (ids.size <= 1 || groups.length === 1) {
                result.set(n.key, alternatives.find(v => v.reuseId || v.parentId || v.fallbackId) ?? alternatives[0]!)
                continue
            }
            // Only finalists reach the tie-break. An exceptionally broad tie has no reliable target.
            const finalists = folders.filter(f => ids.has(f.id)).map(f => ({ ...f, samples: [] }))
            const answer = pages(finalists, MAP_FOLDER_BYTES).length === 1 ? (await ask([n], finalists))[0] : undefined
            if (answer) result.set(n.key, answer)
            else ctx.ambiguousKeys.add(n.key)
        }
    }
    return result
}
