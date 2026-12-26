/**
 * D123 敏感内容治理：用户词表 / 隐私体检 / 一键标私密。
 *
 * - 词表只增删用户词素（内置段是代码常量，不可在此删除）；归一化在 shared。
 * - 体检纯本地判定（零网络、零 LLM），每次现算不落库——疑似清单不该变成新的持久资产。
 * - 标私密走 OrganizeService.markPrivateSubset（单事务 + organize_version），撤销走通用 rollback。
 * - 审计只记条数与词素（用户主动输入），绝不落标题 / URL。
 */
import type { Hono } from 'hono'
import { SENSITIVE_BUILTIN_COUNT, SENSITIVE_BUILTIN_RULES, normalizeSensitiveWord, type SensitiveAuditTier } from '@mf/shared'
import { clientKeyOf, type RouteContext } from './context'
import { scanSensitiveAudit } from '../services/sensitive/sensitive'
import { SensitiveSemanticIndex } from '../services/sensitive/sensitive-semantic'
import { dispatchWebhooks } from '../services/hooks'

/** 用户词表上限（常数即决策：正常用户几十条，200 条已远超人工维护量，超出必是误用） */
const SENSITIVE_WORD_MAX = 200
/** 单次体检操作（标私密 / 忽略）的条目上限——超过请用功能点扫全库 */
const BULK_MAX = 2000

const TIERS: SensitiveAuditTier[] = ['hit', 'high', 'medium', 'low', 'none']

function idsOf(body: { bookmarkIds?: unknown }): string[] {
    if (!Array.isArray(body.bookmarkIds)) return []
    return [...new Set(body.bookmarkIds.filter((x): x is string => typeof x === 'string' && x.length > 0))].slice(
        0,
        BULK_MAX,
    )
}

export function mountSensitive(api: Hono, ctx: RouteContext): void {
    const { store, organize } = ctx

    // ---------- 用户词表 ----------

    api.get('/sensitive/words', c =>
        c.json({ words: store.listSensitiveWords(), builtinCount: SENSITIVE_BUILTIN_COUNT, builtinRules: SENSITIVE_BUILTIN_RULES }),
    )

    api.post('/sensitive/words', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { pattern?: unknown }
        const pattern = normalizeSensitiveWord(String(body.pattern ?? ''))
        if (!pattern) return c.json({ error: 'invalid_pattern' }, 400)
        const existing = store.listSensitiveWords().find(w => w.pattern === pattern)
        // 已存在 = 幂等成功（即便表已满也照常返回）；只有新增才受上限约束
        if (!existing && store.listSensitiveWords().length >= SENSITIVE_WORD_MAX) {
            return c.json({ error: 'word_table_full', hint: `用户词表最多 ${SENSITIVE_WORD_MAX} 条` }, 400)
        }
        const added = store.addSensitiveWord(pattern)
        if (added.created) store.audit('sensitive.word_added', `加入敏感词：${pattern}`, clientKeyOf(c))
        return c.json({ id: added.id, pattern: added.pattern, created: added.created })
    })

    api.delete('/sensitive/words/:id', c => {
        const row = store.listSensitiveWords().find(w => w.id === c.req.param('id'))
        const ok = store.deleteSensitiveWord(c.req.param('id'))
        if (ok && row) store.audit('sensitive.word_removed', `移除敏感词：${row.pattern}`, clientKeyOf(c))
        return ok ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404)
    })

    // ---------- 隐私体检 ----------

    api.get('/sensitive/audit', c => {
        const tierParam = c.req.query('tier') ?? 'all'
        const tier = (TIERS as string[]).includes(tierParam) ? (tierParam as SensitiveAuditTier) : 'all'
        const limit = c.req.query('limit') ? Number(c.req.query('limit')) : undefined
        // D124 语义第二道闸：显式启用才叠加（只读已有向量，零模型调用）
        const semantic = c.req.query('semantic') === '1' ? new SensitiveSemanticIndex(store) : null
        return c.json(scanSensitiveAudit(store, { tier, limit, semantic }))
    })

    // 一键标私密：与 /tidy/sensitive 共用同一内核（版本可撤销）
    api.post('/sensitive/audit/mark', async c => {
        const ids = idsOf((await c.req.json().catch(() => ({}))) as { bookmarkIds?: unknown })
        if (ids.length === 0) return c.json({ error: 'bookmarkIds_required' }, 400)
        const result = organize.markPrivateSubset(ids)
        if (result.marked > 0) {
            store.audit('sensitive.marked', `体检标私密：${result.marked} 条`, clientKeyOf(c))
            // D33 出站 Hook：与整理完成同口径（聚合计数，不含单条内容）
            dispatchWebhooks(store, 'bookmark.organized', { versionId: result.versionId, applied: result.marked })
        }
        return c.json(result)
    })

    // 忽略：用户确认「不是敏感内容」，体检不再列出（本期只落数据层，无撤销 UI）
    api.post('/sensitive/audit/ignore', async c => {
        const ids = idsOf((await c.req.json().catch(() => ({}))) as { bookmarkIds?: unknown })
        if (ids.length === 0) return c.json({ error: 'bookmarkIds_required' }, 400)
        for (const id of ids) store.addSensitiveIgnore(id)
        return c.json({ ignored: ids.length })
    })
}
