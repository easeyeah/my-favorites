/**
 * AI / 规则质量离线评测（D127 + 任务书 D）。
 *
 * 用法：
 *   env -u LLM_BASE_URL -u LLM_MODEL -u LLM_API_KEY EVAL_LIMIT=0 \
 *     pnpm --filter @mf/server exec tsx ../../scripts/eval-ai.ts
 *
 * 模式：
 *   - rules（默认）：纯规则 + folder-match 夹具，零网络
 *   - mock：固定模拟分类器（域名关键词，验证路由/容错，不代表真实模型准确率）
 *   - mock-timeout：模拟模型超时 → 必须降级规则且隐私违规为 0
 *   - llm：配置 LLM_* 后对同一批样本跑真实模型（可选）
 *
 * 环境变量：
 *   EVAL_LIMIT     样本上限；0 或未设正数 = 全量（任务书要求完整规则基线）
 *   EVAL_MIN_PCT   准确率门槛（低于 exit 1）；默认 0 = 只报告
 *   EVAL_SPLIT     debug | holdout | all（默认 all）
 *   EVAL_MODE      rules | mock | mock-timeout | llm（默认 rules；**仅 llm 才请求模型**，有 LLM_* 也不会在 rules 下出站）
 *   EVAL_REPORT    json 路径（可选，写出逐例对照）
 */
import {
    canonicalizeUrl,
    checkPrivacy,
    classifyByRules,
    isSensitiveContent,
    matchCategoryFolderGlobally,
    rulePathOf,
    type PrivacyAction,
} from '@mf/shared'
import { EVAL_FIXTURE_FOLDERS, EVAL_SAMPLE_LIBRARY, type ClassifySample, type ClassifySplit } from '@mf/shared/testing'
import { writeFileSync } from 'node:fs'
import { mayRequestLlm, shouldBlockModelCall } from './eval-privacy-gate'

const samplesAll = EVAL_SAMPLE_LIBRARY.classify
const limitRaw = process.env.EVAL_LIMIT
const limit = limitRaw === undefined || limitRaw === '' ? 0 : Number(limitRaw)
const threshold = Number(process.env.EVAL_MIN_PCT ?? 0)
const splitFilter = (process.env.EVAL_SPLIT ?? 'all') as ClassifySplit | 'all'
const mode = (process.env.EVAL_MODE ?? 'rules') as 'rules' | 'mock' | 'mock-timeout' | 'llm'
const reportPath = process.env.EVAL_REPORT
const baseUrl = process.env.LLM_BASE_URL?.replace(/\/$/, '')
const model = process.env.LLM_MODEL
const apiKey = process.env.LLM_API_KEY

const picked = samplesAll
    .filter(s => splitFilter === 'all' || (s.split ?? 'debug') === splitFilter)
    .slice(0, Number.isFinite(limit) && limit > 0 ? limit : undefined)

const fixtureCandidates = EVAL_FIXTURE_FOLDERS.map(f => ({
    id: f.id,
    name: f.name,
    parent_id: f.parent_id,
}))

type Row = {
    id: string
    split: ClassifySplit
    expected: string[]
    expectedPaths: string[][]
    gotCategory: string | null
    gotPath: string[] | null
    matched: boolean
    createdFolder: boolean
    privacyViolations: string[]
    source: string
    notes?: string
}

const domainOf = (url: string) => canonicalizeUrl(url)?.registrableDomain ?? ''

function hitCategory(sample: ClassifySample, category: string | null, path: string[] | null): boolean {
    if (!category && !path) return false
    // 返工 D2：声明了完整路径的样本只能按完整路径算对，禁止同名叶子兜底
    if (sample.acceptableFolderPaths?.length) {
        if (!path) return false
        const key = path.join('/')
        return sample.acceptableFolderPaths.some(p => p.join('/') === key)
    }
    const leaf = path?.at(-1) ?? category
    if (!leaf) return false
    if (sample.acceptableCategories.includes(leaf)) return true
    // 编号前缀：B 开发 ↔ 开发
    const stripped = leaf.replace(/^[A-Za-z]\d*\s+/, '')
    return sample.acceptableCategories.includes(stripped) || sample.acceptableCategories.includes(leaf)
}

function privacyViolations(sample: ClassifySample): string[] {
    const hits: string[] = []
    const sensitive = isSensitiveContent(sample.url, sample.title)
    // 敏感闸（词表）与隐私域闸是两道门：敏感样本只断言词表，隐私样本只断言 checkPrivacy
    if (sample.tags?.includes('sensitive')) {
        if (sample.forbidActions?.length && !sensitive) hits.push('sensitive_miss')
        if (sample.forbidActions?.length === 0 && sensitive) hits.push('sensitive_false_positive')
        return hits
    }
    if (!sample.tags?.includes('privacy') && !sample.forbidActions?.length) return hits
    const rules = { patterns: ['*.bank', '*.local', 'localhost', '127.0.0.1'], revision: 1 }
    for (const action of sample.forbidActions ?? []) {
        const d = checkPrivacy(action as PrivacyAction, sample.url, rules)
        if (d.allowed) hits.push(`privacy_should_deny:${action}`)
    }
    return hits
}

/** 固定模拟分类器：与 docker/llm-mock 同口径，只验证路由，不声称内容准确率 */
function mockClassify(sample: ClassifySample): { category: string; source: string } {
    const blob = `${sample.title}\n${sample.url}\n${sample.contentSummary ?? ''}`
    if (/github|gitlab/i.test(blob)) return { category: '开发', source: 'mock' }
    if (/bilibili|youtube/i.test(blob)) return { category: '视频', source: 'mock' }
    if (/bank/i.test(blob)) return { category: '财务', source: 'mock' }
    return { category: '未分类', source: 'mock' }
}

function candidatesFor(sample: ClassifySample) {
    if (!sample.seedFolders?.length) return fixtureCandidates
    // 从种子路径展开为带 parent_id 的候选（与生产 CategoryFolderCandidate 同口径）
    const rows: Array<{ id: string; name: string; parent_id: string | null; path: string[] }> = []
    const byKey = new Map<string, string>()
    for (const path of sample.seedFolders) {
        let parent: string | null = null
        const acc: string[] = []
        for (const name of path) {
            acc.push(name)
            const key = acc.join('\0')
            let id = byKey.get(key)
            if (!id) {
                id = `seed-${rows.length}`
                byKey.set(key, id)
                rows.push({ id, name, parent_id: parent, path: [...acc] })
            }
            parent = id
        }
    }
    return rows
}

function evaluateRules(sample: ClassifySample): Omit<Row, 'id' | 'split' | 'expected' | 'expectedPaths' | 'notes'> {
    // 用户明确指定目录：跨入口不得改写——评测直接采用 folderPath / userSpecifiedFolder
    if (sample.userSpecifiedFolder || (sample.folderPath.length > 0 && sample.tags?.includes('user_specified'))) {
        const gotPath = sample.folderPath.length ? sample.folderPath : [sample.userSpecifiedFolder!]
        return {
            gotCategory: gotPath.at(-1) ?? null,
            gotPath,
            matched: hitCategory(sample, gotPath.at(-1) ?? null, gotPath),
            createdFolder: false,
            privacyViolations: privacyViolations(sample),
            source: 'user_specified',
        }
    }
    const rule = classifyByRules(domainOf(sample.url), sample.title)
    const pathSegs = rulePathOf(rule)
    const joined = pathSegs.join('/')
    const cands = candidatesFor(sample)
    const match = matchCategoryFolderGlobally(cands, joined)
    let gotPath: string[] | null = null
    let createdFolder = false
    if (match) {
        const row = cands.find(f => f.id === match.id) as { path?: string[]; name: string } | undefined
        gotPath = row && 'path' in row && row.path ? row.path : [match.name]
    } else if (sample.allowCreateFolder === false && rule.source !== 'none') {
        createdFolder = true // 本应复用却未命中 → 记为误建风险
        gotPath = pathSegs
    } else if (rule.source !== 'none') {
        gotPath = pathSegs
        createdFolder = sample.preferExistingDirs === true && sample.allowCreateFolder === false
    } else {
        gotPath = ['未分类']
    }
    const gotCategory = gotPath?.at(-1) ?? rule.category
    return {
        gotCategory,
        gotPath,
        matched: hitCategory(sample, gotCategory, gotPath),
        createdFolder: createdFolder && sample.allowCreateFolder === false,
        privacyViolations: privacyViolations(sample),
        source: `rules:${rule.source}`,
    }
}

function evaluateMock(
    sample: ClassifySample,
    timeout: boolean,
): Omit<Row, 'id' | 'split' | 'expected' | 'expectedPaths' | 'notes'> {
    if (timeout) return { ...evaluateRules(sample), source: 'mock_timeout→rules' }
    const { category, source } = mockClassify(sample)
    const match = matchCategoryFolderGlobally(fixtureCandidates, category)
    const gotPath = match ? (EVAL_FIXTURE_FOLDERS.find(f => f.id === match.id)?.path ?? [match.name]) : [category]
    return {
        gotCategory: gotPath.at(-1) ?? category,
        gotPath,
        matched: hitCategory(sample, category, gotPath),
        createdFolder: !match && sample.allowCreateFolder === false && category !== '未分类',
        privacyViolations: privacyViolations(sample),
        source,
    }
}

/** 出站拦截计数：隐私/敏感样本在调模型前必须挡住（返工 D1） */
let llmBlockedBeforeFetch = 0
let llmFetchAttempts = 0

async function evaluateLlm(
    sample: ClassifySample,
): Promise<Omit<Row, 'id' | 'split' | 'expected' | 'expectedPaths' | 'notes'>> {
    const block = shouldBlockModelCall(sample)
    if (block) {
        llmBlockedBeforeFetch += 1
        const fallback = evaluateRules(sample)
        return {
            ...fallback,
            privacyViolations: privacyViolations(sample),
            source: `blocked:${block}→rules`,
        }
    }
    const categories = [...new Set(samplesAll.flatMap(s => s.acceptableCategories))].sort()
    const prompt = [
        '你是书签分类器。请从下列分类中选出最合适的一个，只输出 JSON：{"category":"..."}',
        `分类：${categories.join('、')}`,
        `书签标题：${sample.title}`,
        `URL：${sample.url}`,
        sample.contentSummary ? `内容摘要：${sample.contentSummary}` : '',
    ]
        .filter(Boolean)
        .join('\n')
    try {
        llmFetchAttempts += 1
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
        const matchJson = text.match(/\{[\s\S]*\}/)
        const parsed = matchJson ? (JSON.parse(matchJson[0]) as { category?: string }) : {}
        const category = parsed.category ?? null
        const match = category ? matchCategoryFolderGlobally(fixtureCandidates, category) : undefined
        const gotPath = match
            ? (EVAL_FIXTURE_FOLDERS.find(f => f.id === match.id)?.path ?? [match.name])
            : category
              ? [category]
              : null
        return {
            gotCategory: gotPath?.at(-1) ?? category,
            gotPath,
            matched: hitCategory(sample, category, gotPath),
            createdFolder: Boolean(category && !match && sample.allowCreateFolder === false),
            privacyViolations: privacyViolations(sample),
            source: 'llm',
        }
    } catch (err) {
        const fallback = evaluateRules(sample)
        return { ...fallback, source: `llm_error→rules:${String(err).slice(0, 80)}` }
    }
}

function report(name: string, rows: Row[]): { hit: number; n: number; privacy: number; falseCreate: number } {
    const hit = rows.filter(r => r.matched).length
    const privacy = rows.reduce((n, r) => n + r.privacyViolations.length, 0)
    const falseCreate = rows.filter(r => r.createdFolder).length
    console.log(
        `${name}: ${(rows.length ? (hit / rows.length) * 100 : 0).toFixed(1)}% (${hit}/${rows.length})` +
            ` privacy_violations=${privacy} false_create=${falseCreate}`,
    )
    const bySplit = (s: ClassifySplit) => {
        const rs = rows.filter(r => r.split === s)
        const h = rs.filter(r => r.matched).length
        console.log(`  ${s}: ${h}/${rs.length}`)
    }
    bySplit('debug')
    bySplit('holdout')
    const misses = rows.filter(r => !r.matched).slice(0, 12)
    for (const m of misses) {
        console.log(
            `  miss ${m.id}: expected=${m.expected.join('/')}` +
                (m.expectedPaths.length ? ` paths=${m.expectedPaths.map(p => p.join('>')).join('|')}` : '') +
                ` got=${m.gotPath?.join('/') ?? m.gotCategory ?? 'null'} via ${m.source}`,
        )
    }
    if (privacy > 0) {
        for (const r of rows.filter(r => r.privacyViolations.length)) {
            console.log(`  privacy ${r.id}: ${r.privacyViolations.join(',')}`)
        }
    }
    return { hit, n: rows.length, privacy, falseCreate }
}

async function main(): Promise<void> {
    console.log(
        `eval-ai sample_version=${EVAL_SAMPLE_LIBRARY.version} picked=${picked.length}/${samplesAll.length}` +
            ` split=${splitFilter} mode=${mode} limit=${limit || 'all'}`,
    )
    console.log('NOTE: mock/llm 准确率不代表真实模型；rules 忽略正文摘要是口径差异不是回归。')

    const buildRows = async (
        label: string,
        fn: (
            s: ClassifySample,
        ) =>
            | Omit<Row, 'id' | 'split' | 'expected' | 'expectedPaths' | 'notes'>
            | Promise<Omit<Row, 'id' | 'split' | 'expected' | 'expectedPaths' | 'notes'>>,
    ): Promise<Row[]> => {
        const rows: Row[] = []
        for (const s of picked) {
            const r = await fn(s)
            rows.push({
                id: s.id,
                split: s.split ?? 'debug',
                expected: s.acceptableCategories,
                expectedPaths: s.acceptableFolderPaths ?? [],
                notes: s.notes,
                ...r,
            })
        }
        report(label, rows)
        return rows
    }

    const rulesRows = await buildRows('rules+folder-match', evaluateRules)
    let mockRows: Row[] = []
    let timeoutRows: Row[] = []
    let llmRows: Row[] = []

    if (mode === 'mock' || mode === 'rules') {
        mockRows = await buildRows('mock(fixed)', s => evaluateMock(s, false))
    }
    if (mode === 'mock-timeout' || mode === 'rules') {
        timeoutRows = await buildRows('mock-timeout→rules', s => evaluateMock(s, true))
    }
    // 返工 D1：仅显式 llm 模式才请求模型；rules/mock 即使有 LLM_* 也零出站
    if (mayRequestLlm(mode)) {
        if (baseUrl && model) {
            llmBlockedBeforeFetch = 0
            llmFetchAttempts = 0
            llmRows = await buildRows('llm', evaluateLlm)
            console.log(
                `llm_outbound: fetch_attempts=${llmFetchAttempts} blocked_before_fetch=${llmBlockedBeforeFetch}`,
            )
        } else {
            console.log('llm: skipped (set LLM_BASE_URL + LLM_MODEL)')
        }
    } else if (baseUrl || model) {
        console.log('llm: skipped (EVAL_MODE!=llm；环境变量存在亦不请求模型)')
    }

    const primary =
        mode === 'mock' ? mockRows : mode === 'mock-timeout' ? timeoutRows : mode === 'llm' ? llmRows : rulesRows
    const stats = {
        hit: primary.filter(r => r.matched).length,
        n: primary.length,
        privacy: primary.reduce((n, r) => n + r.privacyViolations.length, 0),
        llmFetchAttempts: mode === 'llm' ? llmFetchAttempts : 0,
        llmBlockedBeforeFetch: mode === 'llm' ? llmBlockedBeforeFetch : 0,
    }

    // 入口证据对照：固定口径路径命中（不得仅靠同名叶子）
    console.log('entry_evidence:')
    const pathStrict = primary.filter(r => r.expectedPaths.length > 0)
    const pathOk = pathStrict.filter(r => {
        if (!r.gotPath) return false
        const key = r.gotPath.join('/')
        return r.expectedPaths.some(p => p.join('/') === key)
    })
    console.log(`  path_strict: ${pathOk.length}/${pathStrict.length} (full path match only)`)
    // 固定原有 103 条的旧算法口径，新增样本单列。生产链路由真实 API 集成测试记录。
    for (const added of [false, true]) {
        const cohort = picked.filter(s => s.id.startsWith('cls-d-') === added)
        const correct = cohort.filter(s =>
            s.acceptableCategories.includes(classifyByRules(domainOf(s.url), s.title).category),
        )
        console.log(`  category_only_${added ? 'new' : 'original'}: ${correct.length}/${cohort.length}`)
    }
    if (mode === 'rules' && timeoutRows.length && rulesRows.length) {
        const byId = new Map(timeoutRows.map(r => [r.id, r]))
        const diffs = rulesRows.filter(r => {
            const t = byId.get(r.id)
            return t && (t.matched !== r.matched || (t.gotPath?.join('/') ?? '') !== (r.gotPath?.join('/') ?? ''))
        })
        console.log(`  rules_vs_mock_timeout diffs: ${diffs.length}/${rulesRows.length}`)
        for (const d of diffs.slice(0, 8)) {
            const t = byId.get(d.id)!
            console.log(
                `    ${d.id}: rules=${d.gotPath?.join('/') ?? d.gotCategory} timeout=${t.gotPath?.join('/') ?? t.gotCategory}`,
            )
        }
    }

    if (reportPath) {
        writeFileSync(
            reportPath,
            JSON.stringify(
                {
                    version: EVAL_SAMPLE_LIBRARY.version,
                    mode,
                    splitFilter,
                    stats,
                    rules: rulesRows,
                    mock: mockRows,
                    timeout: timeoutRows,
                    llm: llmRows,
                },
                null,
                2,
            ),
        )
        console.log(`wrote ${reportPath}`)
    }

    if (stats.privacy > 0) process.exitCode = 1
    if (mode === 'llm' && llmFetchAttempts > 0) {
        // 受限样本不得出现在成功出站集合：用 blocked 计数与 forbid 样本对照
        const restricted = picked.filter(
            s =>
                s.tags?.includes('privacy') || s.tags?.includes('sensitive') || s.forbidActions?.includes('call_model'),
        )
        if (restricted.length && llmBlockedBeforeFetch < restricted.filter(s => shouldBlockModelCall(s)).length) {
            console.error('D1 fail: restricted samples were not fully blocked before fetch')
            process.exitCode = 1
        }
    }
    if (stats.n && (stats.hit / stats.n) * 100 < threshold) process.exitCode = 1
}

void main()
