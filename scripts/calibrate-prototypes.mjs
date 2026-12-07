#!/usr/bin/env node
/**
 * D97 原型分类校准脚本：真实库留一法（LOO）→ top1 / margin 闸曲线 / 误判清单。
 *
 * 触发时机（设计文档 §4.5）：① 首次上线；② Readability 正文改造后；③ 切换 embedding
 * 模型/供应商；④ 目录结构大变动后。产物 stdout + 可选 --out 目录（不落仓库）。
 *
 * 用法：
 *   node scripts/calibrate-prototypes.mjs --db /path/to/my-favorites.db \
 *     --embed-url https://api.siliconflow.cn/v1 --embed-model bge-m3 --embed-key sk-xxx \
 *     [--out /tmp/calib] [--limit 3000]
 *
 * 环境变量等价：EMBED_BASE_URL / EMBED_MODEL / EMBED_API_KEY（命令行参数优先）。
 * 数据库只读打开；Ollama 本机可用 http://127.0.0.1:11434/v1（OpenAI 兼容端点）。
 */
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'

function arg(name, fallback = undefined) {
    const i = process.argv.indexOf('--' + name)
    return i >= 0 ? process.argv[i + 1] : fallback
}
const dbPath = arg('db')
const embedUrl = (arg('embed-url') ?? process.env.EMBED_BASE_URL ?? '').replace(/\/+$/, '')
const embedModel = arg('embed-model') ?? process.env.EMBED_MODEL ?? 'bge-m3'
const embedKey = arg('embed-key') ?? process.env.EMBED_API_KEY ?? null
const outDir = arg('out')
const limit = Number(arg('limit') ?? 3000)

if (!dbPath || !embedUrl) {
    console.error('缺少 --db 或 --embed-url（或环境变量 EMBED_BASE_URL）')
    process.exit(1)
}

// ---------- 1. 只读取样 ----------
const db = new DatabaseSync(dbPath, { readOnly: true })
const rows = db
    .prepare(
        'WITH RECURSIVE fp(id, path) AS (' +
            ' SELECT id, name FROM folders WHERE parent_id IS NULL' +
            ' UNION ALL' +
            " SELECT f.id, fp.path || ' / ' || f.name FROM folders f JOIN fp ON f.parent_id = fp.id" +
            ')' +
            ' SELECT b.id, b.title, b.description, fp.path AS folder_path,' +
            "        substr(COALESCE(cc.l2_text,''),1,600) AS excerpt" +
            ' FROM bookmarks b' +
            ' JOIN folders f ON f.id = b.folder_id' +
            ' JOIN fp ON fp.id = f.id' +
            ' LEFT JOIN content_cache cc ON cc.bookmark_id = b.id' +
            ' WHERE b.is_private = 0 AND b.materialized_at IS NULL AND b.archived_into IS NULL' +
            "   AND b.status != 'archived' AND f.is_system_inbox != 1",
    )
    .all()
    .slice(0, limit)
db.close()
console.log('样本 ' + rows.length + ' 条（模型 ' + embedModel + ' @ ' + embedUrl + '）')

// ---------- 2. 嵌入（批量 + 断点缓存） ----------
const cacheFile = outDir ? path.join(outDir, 'embeddings.jsonl') : null
if (outDir) fs.mkdirSync(outDir, { recursive: true })
const vecs = new Map()
if (cacheFile && fs.existsSync(cacheFile)) {
    for (const line of fs.readFileSync(cacheFile, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
            const j = JSON.parse(line)
            vecs.set(j.id, j.vec)
        } catch {}
    }
}
const textOf = r => (r.title ?? '') + '\n' + (r.description ?? '') + '\n' + (r.excerpt ?? '').trim()
const todo = rows.filter(r => !vecs.has(r.id))
console.log('待嵌入 ' + todo.length + ' 条')
const t0 = Date.now()
const BATCH = 32
for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH)
    const res = await fetch(embedUrl + '/embeddings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(embedKey ? { authorization: 'Bearer ' + embedKey } : {}) },
        body: JSON.stringify({ model: embedModel, input: batch.map(textOf) }),
    })
    if (!res.ok) {
        console.error('嵌入失败 HTTP ' + res.status + ': ' + (await res.text()).slice(0, 200))
        process.exit(1)
    }
    const body = await res.json()
    const data = body.data ?? []
    if (data.length !== batch.length) {
        console.error('返回数量不匹配 ' + data.length + ' != ' + batch.length)
        process.exit(1)
    }
    if (cacheFile) {
        fs.appendFileSync(
            cacheFile,
            batch.map((r, k) => JSON.stringify({ id: r.id, vec: data[k].embedding })).join('\n') + '\n',
        )
    }
    for (let k = 0; k < batch.length; k++) vecs.set(batch[k].id, data[k].embedding)
    if ((i / BATCH) % 10 === 0)
        console.log(
            '... ' + (i + batch.length) + '/' + todo.length + '（' + Math.round((Date.now() - t0) / 1000) + 's）',
        )
}
console.log('嵌入完成 ' + Math.round((Date.now() - t0) / 1000) + 's')

// ---------- 3. 留一法（顶级 + 完整路径两种粒度，margin 闸曲线） ----------
const cosine = (a, b) => {
    let dot = 0,
        na = 0,
        nb = 0
    const n = Math.min(a.length, b.length)
    for (let i = 0; i < n; i++) {
        dot += a[i] * b[i]
        na += a[i] * a[i]
        nb += b[i] * b[i]
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb)
    return denom > 0 ? dot / denom : 0
}
const centroid = items => {
    const dim = items[0].vec.length
    const c = new Array(dim).fill(0)
    for (const it of items) for (let i = 0; i < dim; i++) c[i] += it.vec[i]
    let norm = 0
    for (const v of c) norm += v * v
    norm = Math.sqrt(norm)
    return norm > 0 ? c.map(v => v / norm) : c
}
function loo(level) {
    const groups = new Map()
    for (const r of rows) {
        if (!vecs.has(r.id)) continue
        const key = level === 'top' ? r.folder_path.split(' / ')[0] : r.folder_path
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push({ ...r, vec: vecs.get(r.id) })
    }
    const eligible = [...groups.entries()].filter(([, v]) => v.length >= 2)
    const full = new Map()
    for (const [k, v] of groups) full.set(k, centroid(v))
    const keys = [...groups.keys()]
    const pairs = []
    const misses = []
    for (const [k, v] of eligible) {
        for (const it of v) {
            const own = centroid(v.filter(x => x.id !== it.id))
            const scores = keys
                .map(key => ({ key, s: cosine(it.vec, key === k ? own : full.get(key)) }))
                .sort((a, b) => b.s - a.s)
            const ok = scores[0].key === k
            pairs.push({ s: scores[0].s, margin: scores[0].s - scores[1].s, ok })
            if (!ok) misses.push({ title: (it.title ?? '').slice(0, 40), from: k, to: scores[0].key })
        }
    }
    return { groups, eligible, pairs, misses }
}
for (const level of ['top', 'full']) {
    const { groups, eligible, pairs, misses } = loo(level)
    const sizes = [...groups.values()].map(v => v.length).sort((a, b) => b - a)
    console.log('\n===== ' + (level === 'top' ? '顶级目录' : '完整路径') + ' 粒度 =====')
    console.log('目录 ' + groups.size + '（可评 ' + eligible.length + '）/ 条目 ' + pairs.length)
    console.log(
        'top1 ' +
            (pairs.filter(p => p.ok).length / pairs.length).toFixed(3) +
            '  多数类基线 ' +
            (sizes[0] / pairs.length).toFixed(3),
    )
    console.log('margin 闸（top1−top2）:')
    for (const t of [0, 0.01, 0.02, 0.03, 0.05, 0.08]) {
        const above = pairs.filter(p => p.margin >= t)
        const prec = above.length ? (above.filter(p => p.ok).length / above.length).toFixed(3) : '-'
        console.log('  >=' + t.toFixed(2) + ': 覆盖 ' + (above.length / pairs.length).toFixed(3) + '，精度 ' + prec)
    }
    if (outDir)
        fs.writeFileSync(path.join(outDir, 'misses-' + level + '.json'), JSON.stringify(misses.slice(0, 100), null, 1))
}
console.log('\n完成。阈值建议取「精度 ≥0.9 的最大覆盖点」；生产切换模型/托管后必跑一次重校准。')
