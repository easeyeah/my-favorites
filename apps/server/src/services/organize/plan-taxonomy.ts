import { supportsPurpose } from '../pipeline/purpose-match'
import { type Store } from '../../db/store'
import { ORGANIZE_CATEGORY_COUNT_DEFAULT, ORGANIZE_CATEGORY_COUNT_MIN, ORGANIZE_CATEGORY_COUNT_MAX, TAXONOMY_MIN_CATEGORY_ITEMS, TAXONOMY_VERSION, TAXONOMY_FALLBACK_MIN_OVERLAP, MIN_NEW_FOLDER_ITEMS_FRESH, MAX_TOPIC_SAMPLE, type PlanHost, type SubAgg, type TopicAgg, type TaxonomyMeta } from './plan-contract'
import { TOPIC_CATEGORY_HINT } from './plan-data'
import { cleanTopic, nameTokens } from './plan-helpers'
import { taxonomySystem } from './plan-prompts'

export interface TaxonomyOutput {
    categories?: Array<{ name?: unknown; description?: unknown; topics?: unknown }>
    merges?: Array<{ name?: unknown; mergeFrom?: unknown }>
}

export interface TaxonomyApplied {
    /** 新树：key = 大类，subs = 保留为子目录的主题（不足 10 条的已折进大类） */
    tree: Map<string, TopicAgg>
    /** 归并后的主题 → 大类（供 verdicts 重写） */
    categoryOf: Map<string, string>
    /** 归并后仍保留为子目录的主题 */
    leafTopics: Set<string>
    /** 原始主题名 → 归并后的主题名（merges 链式解析） */
    resolve: (topic: string) => string
    categories: Array<{ name: string; description: string; count: number }>
    minItems: number
}

export function clampCategoryCount(raw: unknown): number {
    const n = Math.trunc(Number(raw))
    if (!Number.isFinite(n) || n <= 0) return ORGANIZE_CATEGORY_COUNT_DEFAULT
    return Math.min(ORGANIZE_CATEGORY_COUNT_MAX, Math.max(ORGANIZE_CATEGORY_COUNT_MIN, n))
}

/** 已应用的大类骨架（prefs JSON）；版本不符 / 形状不对一律视为没有 */
export function readFixedTaxonomy(store: Pick<Store, 'getPref'>): Array<{ name: string; description: string }> | null {
    const raw = store.getPref('organize_library_taxonomy') as {
        version?: unknown
        categories?: Array<{ name?: unknown; description?: unknown }>
    } | null
    if (!raw || typeof raw !== 'object' || Number(raw.version) !== TAXONOMY_VERSION) return null
    if (!Array.isArray(raw.categories)) return null
    const categories = raw.categories
        .map(c => ({ name: cleanTopic(c?.name), description: String(c?.description ?? '').slice(0, 80) }))
        .filter(c => c.name)
    return categories.length > 0 ? categories.slice(0, ORGANIZE_CATEGORY_COUNT_MAX) : null
}

/**
 * 大类编排的确定性后处理（模型输出不可信）：
 *  - 每个主题恰好归一个大类；漏答/无效 → 保留原主题名
 *  - 大类数超过目标 → 按承接条数保留前 N，其余并入最接近的大类
 *  - 大类承接 < TAXONOMY_MIN_CATEGORY_ITEMS → 并入名称最接近的大类（歧义则保留原主题）
 *  - 主题承接 < MIN_NEW_FOLDER_ITEMS_FRESH → 不建子目录，条目直接落大类
 * 返回 null = 输出不可用（调用方回退原始主题，不失败）。
 */
export function applyTaxonomy(
    tree: Map<string, TopicAgg>,
    out: TaxonomyOutput,
    targetCount: number,
): TaxonomyApplied | null {
    const rawCats = Array.isArray(out.categories) ? out.categories : []
    if (rawCats.length === 0) return null

    // merges：from → name（链式解析，防环）
    const mergeTo = new Map<string, string>()
    for (const m of out.merges ?? []) {
        const to = cleanTopic(m?.name)
        if (!to || !tree.has(to)) continue
        for (const f of Array.isArray(m?.mergeFrom) ? m.mergeFrom : []) {
            const from = cleanTopic(f)
            if (from && tree.has(from) && from !== to && !mergeTo.has(from)) mergeTo.set(from, to)
        }
    }
    const resolve = (topic: string): string => {
        let cur = topic
        const seen = new Set<string>()
        while (mergeTo.has(cur) && !seen.has(cur)) {
            seen.add(cur)
            const next = mergeTo.get(cur)!
            if (!supportsPurpose({ label: topic }, next)) break
            cur = next
        }
        return cur
    }

    // 归并后的主题聚合（条数与样本合并）
    const agg = new Map<string, SubAgg>()
    for (const [name, a] of tree) {
        const to = resolve(name)
        const cur = agg.get(to) ?? { count: 0, samples: [] }
        cur.count += a.count
        if (cur.samples.length < MAX_TOPIC_SAMPLE) {
            cur.samples.push(...a.samples.slice(0, MAX_TOPIC_SAMPLE - cur.samples.length))
        }
        agg.set(to, cur)
    }

    // 主题 → 大类（第一个有效归属为准）
    const assigned = new Map<string, string>()
    const catTopics = new Map<string, string[]>()
    const catDesc = new Map<string, string>()
    const assign = (cat: string, topic: string): void => {
        if (assigned.has(topic) || !supportsPurpose({ label: topic }, cat)) return
        assigned.set(topic, cat)
        catTopics.set(cat, [...(catTopics.get(cat) ?? []), topic])
    }
    for (const c of rawCats) {
        const name = cleanTopic(c?.name)
        if (!name || name === '未归类') continue
        if (!catDesc.has(name)) catDesc.set(name, String(c?.description ?? '').slice(0, 60))
        for (const t of Array.isArray(c?.topics) ? c.topics : []) {
            const topic = cleanTopic(t)
            if (topic && agg.has(topic)) assign(name, topic)
        }
    }

    // D128：高信号主题纠偏——只在大类已存在时改归属，避免模型把「数据资源/编程学习」塞进教育、
    // 把「图床/卫星」塞进通用服务；类别不存在时保留模型判断，不凭空造大类。
    for (const [topic, hint] of Object.entries(TOPIC_CATEGORY_HINT)) {
        if (!agg.has(topic) || !catDesc.has(hint)) continue
        const old = assigned.get(topic)
        if (!old || old === hint) continue
        catTopics.set(
            old,
            (catTopics.get(old) ?? []).filter(t => t !== topic),
        )
        assigned.delete(topic)
        assign(hint, topic)
    }

    const catCount = (cat: string): number =>
        (catTopics.get(cat) ?? []).reduce((sum, t) => sum + (agg.get(t)?.count ?? 0), 0)
    let cats = [...catTopics.keys()]

    const closestCat = (from: string, pool: string[]): string | null => {
        const tokens = nameTokens(from)
        let best: string | null = null
        let bestScore = 0
        let tie = false
        for (const other of pool) {
            if (other === from || other === '未归类') continue
            const score = [...tokens].filter(t => nameTokens(other).has(t)).length
            if (score > bestScore) {
                best = other
                bestScore = score
                tie = false
            } else if (score === bestScore && score > 0) tie = true
        }
        return best && !tie ? best : null
    }

    // 超过目标数量：按承接条数保留前 N，其余并入最接近的大类；无处可并则保留原主题，不进未归类
    if (cats.length > targetCount) {
        cats.sort((a, b) => catCount(b) - catCount(a))
        const keep = cats.slice(0, targetCount)
        for (const cat of cats.slice(targetCount)) {
            const dest = closestCat(cat, keep)
            for (const t of catTopics.get(cat) ?? []) {
                assigned.delete(t)
                assign(dest ?? t, t)
            }
            catTopics.delete(cat)
        }
        cats = keep
    }

    // 承接过少的大类 → 并入名称最接近的大类（歧义不猜）
    for (const cat of [...cats]) {
        if (cat === '未归类') continue
        if (catCount(cat) >= TAXONOMY_MIN_CATEGORY_ITEMS) continue
        const tokens = nameTokens(cat)
        let best: string | null = null
        let bestScore = 0
        let tie = false
        for (const other of cats) {
            if (other === cat || other === '未归类') continue
            const score = [...tokens].filter(t => nameTokens(other).has(t)).length
            if (score > bestScore) {
                best = other
                bestScore = score
                tie = false
            } else if (score === bestScore && score > 0) tie = true
        }
        const dest = best && !tie ? best : null
        for (const t of catTopics.get(cat) ?? []) {
            assigned.delete(t)
            assign(dest ?? t, t)
        }
        catTopics.delete(cat)
        cats = cats.filter(c => c !== cat)
    }

    // D126：模型漏答的主题先做确定性补全——用「主题名 + 代表样本」与大类「名称 + 描述」的词元
    // 重叠度归入最接近的大类（至少命中 2 个词元、唯一最高才认，歧义不猜）；仍无归属才进「未归类」。
    // 根因：12 大类等档位下模型可能漏列主题，旧逻辑整批丢进未归类——「学术期刊」「资源导航」这类
    // 子目录随档位消失，而它们本来只该换个大类。主题覆盖必须与档位解耦。
    const tokensOfTopic = (topic: string): Set<string> => {
        const tokens = new Set<string>(nameTokens(topic))
        for (const sample of agg.get(topic)?.samples ?? []) {
            for (const t of nameTokens(sample)) tokens.add(t)
        }
        return tokens
    }
    const tokensOfCategory = (cat: string): Set<string> => {
        const tokens = new Set<string>(nameTokens(cat))
        for (const t of nameTokens(catDesc.get(cat) ?? '')) tokens.add(t)
        return tokens
    }
    for (const topic of agg.keys()) {
        if (assigned.has(topic)) continue
        const tokens = tokensOfTopic(topic)
        let best: string | null = null
        let bestScore = 0
        let tie = false
        for (const cat of cats) {
            if (cat === '未归类') continue
            const catTokens = tokensOfCategory(cat)
            const score = [...tokens].filter(t => catTokens.has(t)).length
            if (score < TAXONOMY_FALLBACK_MIN_OVERLAP) continue
            if (score > bestScore) {
                best = cat
                bestScore = score
                tie = false
            } else if (score === bestScore) tie = true
        }
        if (best && !tie) assign(best, topic)
    }
    // D252：无法归属的主题保留原名，不新建「未归类」
    for (const t of agg.keys()) if (!assigned.has(t)) assign(t, t)
    cats = [...catTopics.keys()]

    // 组装新树：大类 → 子目录（主题）。不足门槛的主题折进大类；未归类不设子目录。
    const newTree = new Map<string, TopicAgg>()
    const leafTopics = new Set<string>()
    for (const cat of cats) {
        const topics = catTopics.get(cat) ?? []
        const created = new Map<string, SubAgg>()
        let total = 0
        const samples: string[] = []
        for (const t of topics) {
            const a = agg.get(t)
            if (!a) continue
            total += a.count
            if (samples.length < MAX_TOPIC_SAMPLE) {
                samples.push(...a.samples.slice(0, MAX_TOPIC_SAMPLE - samples.length))
            }
            if (cat !== '未归类' && t !== cat && a.count >= MIN_NEW_FOLDER_ITEMS_FRESH) {
                created.set(t, { count: a.count, samples: a.samples })
                leafTopics.add(t)
            }
        }
        newTree.set(cat, { count: total, samples, subs: created })
    }

    return {
        tree: newTree,
        categoryOf: assigned,
        leafTopics,
        resolve,
        categories: cats.map(name => ({ name, description: catDesc.get(name) ?? '', count: catCount(name) })),
        minItems: MIN_NEW_FOLDER_ITEMS_FRESH,
    }
}

export async function runTaxonomy(
    host: PlanHost,
    tree: Map<string, TopicAgg>,
    scopeName: string,
    count: number,
    fixed: Array<{ name: string; description: string }> | null,
): Promise<{ applied: TaxonomyApplied; meta: TaxonomyMeta } | null> {
    const input = [...tree].map(([name, agg]) => ({
        name,
        count: agg.count,
        samples: agg.samples,
        subtopics: [...agg.subs].map(([sname, s]) => ({ name: sname, count: s.count })),
    }))
    try {
        const out = await host.callJson<TaxonomyOutput>([
            { role: 'system', content: taxonomySystem(scopeName, count, fixed) },
            { role: 'user', content: JSON.stringify({ topics: input, targetCount: count }) },
        ])
        const applied = applyTaxonomy(tree, out ?? {}, count)
        if (!applied) return null
        return {
            applied,
            meta: {
                version: TAXONOMY_VERSION,
                count: applied.categories.length,
                minItems: applied.minItems,
                source: fixed ? 'reused' : 'generated',
                categories: applied.categories.map(({ name, description }) => ({ name, description })),
            },
        }
    } catch {
        // 失败不致命：回退原始主题，任务继续（与「合并同义主题」同口径）
        return null
    }
}
