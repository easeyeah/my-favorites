/**
 * D125 真实书签验收脚本（离线，不动真实数据）
 *
 * 流程：解析 Markdown 书签导出 → 导入临时库（makeEnv 临时目录）→ 用真实模型跑
 * `planWithAi`（fresh 模式，顶层大类编排）→ 输出大类体系 → 换大模型做结构评审。
 *
 * 用法：
 *   TEST_LIMIT=120 pnpm --filter @mf/server exec tsx scripts/acceptance-taxonomy.ts
 *   pnpm --filter @mf/server exec tsx scripts/acceptance-taxonomy.ts        # 全量 2130 条
 *
 * 环境变量：
 *   TEST_BOOKMARKS=/Users/liujx/Documents/bookmarks_20261116.md
 *   TEST_LLM_BASE=http://127.0.0.1:11434/v1
 *   TEST_MODEL=qwen3.5:9b
 *   TEST_AUDIT_MODEL=qwen3-coder:30b
 *   TEST_CATEGORY_COUNT=8
 *   TEST_OUT=/tmp/taxonomy-acceptance.json
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { ChatMessage } from '@mf/ai/llm-client'
import { makeEnv } from '../test/test-env'
import { planWithAi, type PlanHost } from '../src/services/organize/organize-task-plan'
import { bookmarkGate } from '../src/services/sensitive/sensitive'
import { SensitiveSemanticIndex } from '../src/services/sensitive/sensitive-semantic'
import { keyForUse } from '../src/security/secret-box'
import type { BookmarkRow, FolderRow, OrganizeTaskItemRow, OrganizeTaskRow } from '../src/db/store'

const BOOKMARKS = process.env.TEST_BOOKMARKS ?? '/Users/liujx/Documents/bookmarks_20261116.md'
const OLLAMA = process.env.TEST_OLLAMA ?? 'http://127.0.0.1:11434'
const NUM_CTX = Number(process.env.TEST_NUM_CTX ?? 8192)
/** 指定实例 provider_config 的只读副本 → 直接用产品已配置的 BYOK 云端模型（密钥只在进程内，不打印） */
const KEY_DB = process.env.TEST_KEY_DB ?? ''

interface CloudProvider {
    baseUrl: string
    model: string
    auditModel: string
    apiKey: string
}

function loadProviderFromDb(file: string): CloudProvider | null {
    if (!file) return null
    const db = new DatabaseSync(file, { readOnly: true })
    try {
        const rows = db
            .prepare(
                'SELECT provider_id, base_url, api_key, purpose_models, enabled FROM provider_config WHERE enabled = 1',
            )
            .all() as Array<{
            provider_id: string
            base_url: string
            api_key: string | null
            purpose_models: string | null
            enabled: number
        }>
        const row =
            rows.find(r => {
                try {
                    return Boolean(JSON.parse(r.purpose_models ?? '{}').organize)
                } catch {
                    return false
                }
            }) ?? rows[0]
        if (!row) return null
        const apiKey = keyForUse(row.api_key)
        if (!apiKey) throw new Error('provider key unavailable')
        let pm: Record<string, string> = {}
        try {
            pm = JSON.parse(row.purpose_models ?? '{}')
        } catch {
            // 配置损坏时退回默认模型名
        }
        const model = pm.organize ?? 'deepseek-chat'
        return { baseUrl: row.base_url, model, auditModel: process.env.TEST_AUDIT_MODEL ?? model, apiKey }
    } finally {
        db.close()
    }
}

const PROVIDER = loadProviderFromDb(KEY_DB)
const MODEL = process.env.TEST_MODEL ?? PROVIDER?.model ?? 'qwen3.5:9b'
/** 逐条主题归纳模型（对照组：TEST_TOPIC_MODEL=qwen3-coder:30b 可全链路换大模型） */
const TOPIC_MODEL = process.env.TEST_TOPIC_MODEL ?? PROVIDER?.model ?? MODEL
const AUDIT_MODEL = process.env.TEST_AUDIT_MODEL ?? PROVIDER?.auditModel ?? 'qwen3-coder:30b'
const CATEGORY_COUNT = Number(process.env.TEST_CATEGORY_COUNT ?? 8)
const LIMIT = Number(process.env.TEST_LIMIT ?? 0)
const OUT = process.env.TEST_OUT ?? '/tmp/taxonomy-acceptance.json'
const CALL_TIMEOUT = Number(process.env.TEST_CALL_TIMEOUT_MS ?? 600_000)

interface IngestItem {
    url: string
    title: string
    folderPath: string[]
}

/** Markdown 导出解析：`##` 是浏览器根（收藏夹栏/其他收藏夹，视为虚拟根不进入路径），`###`+ 是真实目录。 */
function parseMarkdown(file: string): IngestItem[] {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    const stack: Array<string | undefined> = []
    const out: IngestItem[] = []
    for (const line of lines) {
        const h = /^(#{2,6})\s+(.*)$/.exec(line)
        if (h) {
            const level = h[1]!.length - 2 // ## -> 0（虚拟根），### -> 1（一级目录）
            stack.length = level
            stack[level] = h[2]!.trim()
            continue
        }
        const m = /^-\s+\[(.+?)\]\((.+?)\)\s*$/.exec(line)
        if (!m) continue
        const path = stack.slice(1).filter((x): x is string => typeof x === 'string' && x.length > 0)
        out.push({ url: m[2]!, title: m[1]!, folderPath: path })
    }
    return out
}

/**
 * Ollama 原生 /api/chat：think:false（qwen3.5 默认思考会烧掉 10 倍 token）、format:json、固定 num_ctx。
 * 不用 OpenAI 兼容端点——那边会按模型最大上下文（262k）分配 KV cache，单批要 5 分钟。
 */
async function ollamaJson<T>(messages: ChatMessage[], model: string, timeoutMs = CALL_TIMEOUT): Promise<T> {
    const res = await fetch(`${OLLAMA}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            model,
            messages,
            stream: false,
            format: 'json',
            think: false,
            options: { num_ctx: NUM_CTX, temperature: 0, num_predict: 4096 },
        }),
        signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`ollama HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
    const body = (await res.json()) as { message?: { content?: string } }
    const content = body.message?.content ?? ''
    if (!content) throw new Error('ollama empty content')
    if (process.env.TEST_DEBUG) console.log(`[llm:${model}] ${content.slice(0, 700)}`)
    return JSON.parse(content) as T
}

/** OpenAI 兼容云端（DeepSeek 等）：temperature=0 + json_object，密钥只在请求头里 */
async function openaiJson<T>(
    messages: ChatMessage[],
    model: string,
    baseUrl: string,
    apiKey: string,
    timeoutMs = CALL_TIMEOUT,
): Promise<T> {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, messages, temperature: 0, response_format: { type: 'json_object' } }),
        signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`provider HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
    const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const content = body.choices?.[0]?.message?.content ?? ''
    if (!content) throw new Error('provider empty completion')
    if (process.env.TEST_DEBUG) console.log(`[llm:${model}] ${content.slice(0, 700)}`)
    return JSON.parse(content) as T
}

const chunks = <T>(list: T[], size: number): T[][] => {
    const out: T[][] = []
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
    return out
}

/** 名称粗粒度词元（中文相邻两字 + 英文/数字词），只用于确定性重叠提示。 */
function nameTokens(s: string): Set<string> {
    const out = new Set<string>()
    const cjk = s.replace(/[^\u4e00-\u9fff]/g, '')
    if (cjk.length === 1) out.add(cjk)
    for (let i = 0; i + 1 < cjk.length; i++) out.add(cjk.slice(i, i + 2))
    for (const w of s.toLowerCase().match(/[a-z0-9]+/g) ?? []) if (w.length >= 2) out.add(w)
    return out
}

async function main(): Promise<void> {
    const all = parseMarkdown(BOOKMARKS)
    const SAMPLE = Number(process.env.TEST_SAMPLE ?? 0)
    // 分层抽样：跨整个文件等距取，保留各目录主题（前 N 条会全落在文件开头的「技术」区，不代表全库）
    const items =
        SAMPLE > 0 && SAMPLE < all.length
            ? Array.from({ length: SAMPLE }, (_, i) => all[Math.floor((i * all.length) / SAMPLE)]!).filter(Boolean)
            : LIMIT > 0
              ? all.slice(0, LIMIT)
              : all
    console.log(
        `[acceptance] 解析 ${all.length} 条，本次使用 ${items.length} 条（sample=${SAMPLE || '-'}） · model=${MODEL} audit=${AUDIT_MODEL}`,
    )

    // 导入阶段不挂 LLM：避免入库时的摘要/归类后台任务消耗模型与时间。
    const env = makeEnv(null)
    const t0 = Date.now()
    try {
        let done = 0
        for (const [i, batch] of chunks(items, 200).entries()) {
            const res = await env.app.request('/api/v1/bookmarks/ingest', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ idempotencyKey: `accept-${i}`, items: batch }),
            })
            if (res.status !== 200) throw new Error(`ingest HTTP ${res.status}: ${await res.text()}`)
            const body = (await res.json()) as { imported?: number }
            done += body.imported ?? batch.length
            console.log(`[acceptance] 导入 ${done}/${items.length}`)
        }
        console.log(`[acceptance] 导入完成 ${done} 条，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`)

        // 范围 = 全库有效书签（收纳盒 / 私人收藏子树除外，与服务端 library scope 同口径）
        const excluded = new Set<string>()
        for (const f of env.store.listFolders()) {
            if (f.is_system_inbox === 1 || f.name === '私人收藏') {
                for (const id of env.store.folderSubtreeIds(f.id)) excluded.add(id)
            }
        }
        // 与服务端 organize-task 的 library scope 同一实现（archived_into / materialized 已排除）
        const candidates = env.store.libraryBookmarks([...excluded])
        // 真实建任务的出网闸：私密 → 用户/内置敏感词表 → 隐私域 → 语义（本次无 embedding 向量，语义层退化）
        const gate = bookmarkGate(env.store, { semantic: new SensitiveSemanticIndex(env.store) })
        let protectedCount = 0
        const bms = candidates.filter(bm => {
            if (gate(bm)) {
                protectedCount += 1
                return false
            }
            return true
        })
        console.log(`[acceptance] 参与规划 ${bms.length} 条（受保护/敏感排除 ${protectedCount} 条）`)

        const taskId = 'acceptance-task'
        const task = {
            id: taskId,
            scope: 'library',
            folder_id: '',
            category_count: CATEGORY_COUNT,
        } as unknown as OrganizeTaskRow
        const taskItems = bms.map(
            (bm, i) =>
                ({
                    id: `accept-item-${i}`,
                    task_id: taskId,
                    bookmark_id: bm.id,
                    seq: i,
                    title: bm.title.slice(0, 200),
                }) as unknown as OrganizeTaskItemRow,
        )

        const host: PlanHost = {
            store: env.store,
            // 有实例 BYOK 配置 → 全链路走云端；否则 9B 归纳 + 30B 合并/大类（本地对照）
            callJson: <T>(messages: ChatMessage[]): Promise<T> => {
                const sys = messages.find(m => m.role === 'system')?.content ?? ''
                const big = /分类体系设计助手|合并语义相同/.test(sys)
                if (PROVIDER) {
                    return openaiJson<T>(
                        messages,
                        big ? PROVIDER.auditModel : PROVIDER.model,
                        PROVIDER.baseUrl,
                        PROVIDER.apiKey,
                    )
                }
                return ollamaJson<T>(messages, big ? AUDIT_MODEL : TOPIC_MODEL)
            },
            checkpoint: async () => undefined,
            note: text => console.log(`[plan] ${text}`),
            privacyAllowed: (bm, action) =>
                env.pipeline.serverDecide(action, bm.url_raw, { isPrivateBookmark: bm.is_private === 1 }).allowed,
            // 不抓网络：内容页拿不到正文 → 按书签参与目录归位（本验收只评估目录结构）
            crawl: async () => ({ ok: true, text: '' }),
            modelName: () => MODEL,
        }

        const started = Date.now()
        const outcome = await planWithAi(host, task, taskItems, false)
        const plan = outcome.plan
        console.log(
            `[acceptance] 规划完成：${((Date.now() - started) / 1000).toFixed(1)}s · nodes=${plan.folderNodes.length} · ` +
                `taxonomy=${plan.taxonomy ? `${plan.taxonomy.count} 大类（${plan.taxonomy.source}）` : '未生效（回退）'}`,
        )

        // ---------- 结构汇总 ----------
        const counts = new Map<string, number>()
        const samples = new Map<string, string[]>()
        const decisions = new Map<string, number>()
        const reasons = new Map<string, number>()
        for (const p of outcome.items) {
            decisions.set(p.decision, (decisions.get(p.decision) ?? 0) + 1)
            reasons.set(p.reason, (reasons.get(p.reason) ?? 0) + 1)
            if (p.decision !== 'move' || !p.targetKey) continue
            counts.set(p.targetKey, (counts.get(p.targetKey) ?? 0) + 1)
            const arr = samples.get(p.targetKey) ?? []
            if (arr.length < 3) {
                const title = env.store.getBookmark(p.bookmarkId)?.title
                if (title) arr.push(title.slice(0, 40))
            }
            samples.set(p.targetKey, arr)
        }
        const nodes = plan.folderNodes
        const topNodes = nodes.filter(n => !n.parentKey)
        const top = topNodes.map(n => {
            const children = nodes.filter(c => c.parentKey === n.key)
            return {
                name: n.name,
                reuse: Boolean(n.reuseId),
                count: (counts.get(n.key) ?? 0) + children.reduce((s, c) => s + (counts.get(c.key) ?? 0), 0),
                own: counts.get(n.key) ?? 0,
                children: children.map(c => ({
                    name: c.name,
                    count: counts.get(c.key) ?? 0,
                    samples: samples.get(c.key) ?? [],
                })),
            }
        })
        // 确定性重叠提示：两个顶层大类共享词元
        const overlaps: Array<{ a: string; b: string; shared: string[] }> = []
        for (let i = 0; i < top.length; i++) {
            for (let j = i + 1; j < top.length; j++) {
                const ta = nameTokens(top[i]!.name)
                const tb = nameTokens(top[j]!.name)
                const shared = [...ta].filter(t => tb.has(t))
                if (shared.length > 0) overlaps.push({ a: top[i]!.name, b: top[j]!.name, shared })
            }
        }

        // 逐条归属（抽检工具用）：只导出会移动/转资料的条目；标题/URL 仅落在本地报告
        const nodeByKey = new Map(plan.folderNodes.map(n => [n.key, n] as const))
        const locOf = (key: string | null): { category: string; subcategory: string; path: string } => {
            if (!key) return { category: '', subcategory: '', path: '' }
            const n = nodeByKey.get(key)
            if (!n) return { category: '', subcategory: '', path: '' }
            if (n.parentKey) {
                const parent = nodeByKey.get(n.parentKey)
                return { category: parent?.name ?? '', subcategory: n.name, path: `${parent?.name ?? ''} / ${n.name}` }
            }
            return { category: n.name, subcategory: '', path: n.name }
        }
        const itemRows = outcome.items
            .filter(p => p.decision === 'move' || p.decision === 'convert')
            .map(p => {
                const bm = env.store.getBookmark(p.bookmarkId)
                const loc =
                    p.decision === 'convert'
                        ? {
                              category: '资料',
                              subcategory: p.category ?? '',
                              path: `资料 / ${(p.category ?? '').split('/').join(' / ')}`,
                          }
                        : locOf(p.targetKey)
                return {
                    id: p.bookmarkId,
                    title: bm?.title ?? '',
                    url: bm?.url_raw ?? bm?.url_canonical ?? '',
                    category: loc.category,
                    subcategory: loc.subcategory,
                    path: loc.path,
                    decision: p.decision,
                    reason: p.reason,
                }
            })

        const summary = {
            source: BOOKMARKS,
            model: MODEL,
            auditModel: AUDIT_MODEL,
            categoryCount: CATEGORY_COUNT,
            ingested: done,
            planned: bms.length,
            taxonomy: plan.taxonomy ?? null,
            topLevelCount: top.length,
            topLevel: top,
            overlaps,
            decisions: Object.fromEntries([...decisions.entries()].sort()),
            reasons: Object.fromEntries([...reasons.entries()].sort()),
            generatedAt: new Date().toISOString(),
        }
        console.log('\n===== 大类结构 =====')
        for (const t of top) {
            console.log(`- ${t.name}${t.reuse ? '（复用现有）' : ''}  ${t.count} 条  [直属 ${t.own}]`)
            for (const c of t.children) console.log(`    · ${c.name}  ${c.count} 条`)
        }
        console.log(
            `\n顶级大类 ${top.length} 个；确定性重叠 ${overlaps.length} 组；决策 ${JSON.stringify(summary.decisions)}`,
        )

        // ---------- 大模型评审 ----------
        console.log(`\n[audit] 用 ${AUDIT_MODEL} 评审结构…`)
        const auditInput =
            process.env.TEST_SKIP_AUDIT === '1'
                ? null
                : {
                      totalBookmarks: bms.length,
                      topLevel: top.map(t => ({
                          name: t.name,
                          count: t.count,
                          children: t.children.map(c => ({ name: c.name, count: c.count, samples: c.samples })),
                      })),
                  }
        let audit: unknown = null
        try {
            if (!auditInput) throw new Error('skipped')
            const auditMessages: ChatMessage[] = [
                {
                    role: 'system',
                    content:
                        '你是书签分类体系的验收评审，只评价目录结构质量（不逐条判断书签该不该在这里）。' +
                        '评价标准：①大类是否少而清楚（理想 6–10 个）；②有没有语义重叠或同义的大类；③有没有过细的子目录（少于 10 条）；' +
                        '④和『20+ 个平铺中层目录、大类没有体系』相比是否明显更好；⑤是否存在明显该合并的大类。\n' +
                        '只返回 JSON：{"score":0-100,"verdict":"good|needs_work","overlaps":[{"a":"","b":"","reason":""}],"tooFine":[""],"missing":[""],"summary":"不超过120字"}',
                },
                { role: 'user', content: JSON.stringify(auditInput) },
            ]
            audit = PROVIDER
                ? await openaiJson<unknown>(auditMessages, PROVIDER.auditModel, PROVIDER.baseUrl, PROVIDER.apiKey)
                : await ollamaJson<unknown>(auditMessages, AUDIT_MODEL)
        } catch (err) {
            console.error('[audit] 评审调用失败：', String(err).slice(0, 300))
        }
        // 抽检工具需要一份「现有目录路径」清单，才能把「期望落点」标成复用现有目录还是新建。
        const folders = env.store.listFolders()
        const folderById = new Map(folders.map(f => [f.id, f] as const))
        const pathOf = (id: string, seen = new Set<string>()): string => {
            if (seen.has(id)) return ''
            seen.add(id)
            const f = folderById.get(id)
            if (!f) return ''
            const parent = f.parent_id ? pathOf(f.parent_id, seen) : ''
            return parent ? `${parent} / ${f.name}` : f.name
        }
        const folderPaths = folders
            .filter((f: FolderRow) => f.is_system_inbox !== 1)
            .map((f: FolderRow) => pathOf(f.id))
            .filter(Boolean)
            .sort((a: string, b: string) => a.localeCompare(b, 'zh-CN'))
        const report = { ...summary, folders: folderPaths, items: itemRows, audit, auditRaw: audit ?? null }
        writeFileSync(OUT, JSON.stringify(report, null, 2))
        console.log(`\n[acceptance] 报告写入 ${OUT}`)
        if (audit) console.log('[audit] 结果：', JSON.stringify(audit))
    } finally {
        env.cleanup()
    }
}

void main().catch(err => {
    console.error('[acceptance] 失败：', err)
    process.exitCode = 1
})
