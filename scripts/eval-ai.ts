/**
 * AI 质量离线评测（D127）。
 *
 * 用法：
 *   pnpm --filter @mf/server exec tsx ../../scripts/eval-ai.ts
 *   LLM_BASE_URL=... LLM_MODEL=... LLM_API_KEY=... pnpm --filter @mf/server exec tsx ../../scripts/eval-ai.ts
 *
 * 默认只跑确定性规则引擎基线（零网络）；配置 LLM 后对同一批脱敏样本跑真实模型。
 * 通过 `EVAL_LIMIT` 控制样本数、`EVAL_MIN_PCT` 设准确率门槛（低于则 exit 1）。
 */
import { canonicalizeUrl, classifyByRules } from '@mf/shared'
import { EVAL_SAMPLE_LIBRARY } from '@mf/shared/testing'

const samples = EVAL_SAMPLE_LIBRARY.classify
const limit = Number(process.env.EVAL_LIMIT ?? 40)
const threshold = Number(process.env.EVAL_MIN_PCT ?? 0)
const baseUrl = process.env.LLM_BASE_URL?.replace(/\/$/, '')
const model = process.env.LLM_MODEL
const apiKey = process.env.LLM_API_KEY

const categories = [...new Set(samples.flatMap(s => s.acceptableCategories))].sort()
const picked = samples.slice(0, Number.isFinite(limit) && limit > 0 ? limit : samples.length)

const domainOf = (url: string) => canonicalizeUrl(url)?.registrableDomain ?? ''

type Row = { id: string; expected: string[]; got: string | null }

const rules: Row[] = picked.map(s => ({
    id: s.id,
    expected: s.acceptableCategories,
    got: classifyByRules(domainOf(s.url), s.title).category,
}))

function accuracy(rows: Row[]): number {
    if (rows.length === 0) return 0
    return rows.filter(r => r.got && r.expected.includes(r.got)).length / rows.length
}

function report(name: string, rows: Row[]): number {
    const acc = accuracy(rows)
    console.log(
        `${name}: ${(acc * 100).toFixed(1)}% (${rows.filter(r => r.got && r.expected.includes(r.got)).length}/${rows.length})`,
    )
    const misses = rows.filter(r => !r.got || !r.expected.includes(r.got)).slice(0, 10)
    for (const m of misses) console.log(`  miss ${m.id}: expected=${m.expected.join('/')} got=${m.got ?? 'null'}`)
    return acc
}

async function main(): Promise<void> {
    const baseline = report('rules', rules)

    if (baseUrl && model) {
        const llmRows: Row[] = []
        for (const s of picked) {
            const prompt = [
                '你是书签分类器。请从下列分类中选出最合适的一个，只输出 JSON：{"category":"..."}',
                `分类：${categories.join('、')}`,
                `书签标题：${s.title}`,
                `URL：${s.url}`,
                s.contentSummary ? `内容摘要：${s.contentSummary}` : '',
            ]
                .filter(Boolean)
                .join('\n')
            try {
                const res = await fetch(`${baseUrl}/chat/completions`, {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
                    },
                    body: JSON.stringify({
                        model,
                        temperature: 0,
                        messages: [{ role: 'user', content: prompt }],
                    }),
                })
                const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
                const text = data.choices?.[0]?.message?.content ?? ''
                const match = text.match(/\{[\s\S]*\}/)
                const parsed = match ? (JSON.parse(match[0]) as { category?: string }) : {}
                llmRows.push({ id: s.id, expected: s.acceptableCategories, got: parsed.category ?? null })
            } catch (err) {
                llmRows.push({ id: s.id, expected: s.acceptableCategories, got: null })
                console.error(`  llm error ${s.id}: ${String(err).slice(0, 160)}`)
            }
        }
        const llm = report('llm', llmRows)
        if (llm * 100 < threshold) process.exitCode = 1
    } else {
        console.log('llm: skipped (set LLM_BASE_URL + LLM_MODEL to enable)')
        if (baseline * 100 < threshold) process.exitCode = 1
    }
}

void main()
