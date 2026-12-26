import { sha256Text } from '../../security/hash'
import type { ItemPlan, PlanContext, RawVerdict, SubAgg, TaxonomyMeta } from './plan-contract'
import { consolidateTopics, discoverTopics, orchestrateTaxonomy } from './plan-topics'

interface TopicCheckpoint {
    key: string
    phase: number
    plans: [string, ItemPlan][]
    verdicts: [string, RawVerdict][]
    tree: [string, { count: number; samples: string[]; subs: [string, SubAgg][] }][]
    taxonomy: TaxonomyMeta | null
}

/** Reuse only the same task inputs, rules and model. Completed tasks discard intermediate results. */
export async function planTopics(ctx: PlanContext) {
    const { store, task, host } = ctx
    const inputs = ctx.usable.map(it => {
        const bm = store.getBookmark(it.bookmark_id)
        return [
            it.bookmark_id,
            bm?.content_revision,
            bm?.title,
            bm?.description,
            store.getCache(it.bookmark_id)?.l1_summary,
        ]
    })
    const key = sha256Text(
        JSON.stringify([
            ctx.treeFingerprint,
            ctx.modelTag,
            ctx.userRules,
            ctx.preferExistingDirs,
            ctx.categoryCount,
            ctx.fixedTaxonomy,
            store.privacyRevision(),
            inputs,
        ]),
    )
    const checkpoint = JSON.parse(store.getOrganizeTask(task.id)?.checkpoint_json ?? '{}')
    const prior: TopicCheckpoint | undefined = checkpoint.topics
    const completed = prior?.key === key ? prior.phase : 0
    if (completed && prior) {
        ctx.plans = new Map(prior.plans)
        ctx.verdicts = new Map(prior.verdicts)
        ctx.tree = new Map(prior.tree.map(([name, node]) => [name, { ...node, subs: new Map(node.subs) }]))
        ctx.taxonomyMeta = prior.taxonomy
        host.note('已恢复上次完成的主题规划回合')
    }
    const rounds = [discoverTopics, consolidateTopics, orchestrateTaxonomy]
    for (const [index, run] of rounds.entries()) {
        if (index < completed) continue
        await run(ctx)
        await host.checkpoint()
        const topics: TopicCheckpoint = {
            key,
            phase: index + 1,
            plans: [...ctx.plans],
            verdicts: [...ctx.verdicts],
            taxonomy: ctx.taxonomyMeta,
            tree: [...ctx.tree].map(([name, node]) => [name, { ...node, subs: [...node.subs] }]),
        }
        store.updateOrganizeTask(task.id, {
            checkpoint_json: JSON.stringify({ round: 'topics', treeFingerprint: ctx.treeFingerprint, topics }),
        })
    }
}
