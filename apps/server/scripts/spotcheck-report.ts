/**
 * D126 抽检工具：把验收报告里的逐条归属生成一个本地可交互 HTML。
 *
 * 用法：
 *   pnpm --filter @mf/server exec tsx scripts/spotcheck-report.ts <report.json> <out.html>
 *   SPOTCHECK_PER_CATEGORY=5 SPOTCHECK_SEED=20261206 ...
 *
 * 特性：按大类分层随机抽样（默认每类 5 条）、敏感/成人分类默认剔除、
 * 👍/👎、认可率（Wilson 95%）、分类筛选、只看未评、localStorage 持久化、导出 JSON。
 * 所有数据只写本地 HTML，不上传、不依赖网络。
 */
import { readFileSync, writeFileSync } from "node:fs";

interface ReportItem {
  id: string;
  title: string;
  url: string;
  category: string;
  subcategory: string;
  path: string;
  decision: string;
  reason: string | null;
}
interface Report {
  source?: string;
  model?: string;
  auditModel?: string;
  categoryCount?: number;
  planned?: number;
  topLevelCount?: number;
  generatedAt?: string;
  items?: ReportItem[];
}

const input = process.argv[2] ?? process.env.SPOTCHECK_IN ?? "/tmp/taxonomy-deepseek-full-12-items.json";
const output = process.argv[3] ?? process.env.SPOTCHECK_OUT ?? "/tmp/taxonomy-spotcheck.html";
const perCategory = Math.max(1, Math.trunc(Number(process.env.SPOTCHECK_PER_CATEGORY ?? 5)));
const seed = Math.trunc(Number(process.env.SPOTCHECK_SEED ?? 20261206));

const report = JSON.parse(readFileSync(input, "utf8")) as Report;
if (!Array.isArray(report.items) || report.items.length === 0) {
  throw new Error("报告缺少 items——请用新版 acceptance-taxonomy.ts 重跑并导出逐条归属");
}

/**
 * 敏感/成人内容默认不进抽检清单。产品闸用词表 + 语义；这里给抽检工具再加一层更宽的英文词素，
 * 宁可多排除几条，也不要把成人内容放进人工评估清单（误伤一条普通书签的代价远小于展示成人内容）。
 */
const SENSITIVE_RE =
  /成人|色情|写真|福利|裸|约炮|一夜情|小姐|porn|xxx|tits|nsfw|hentai|\bjav\b|escort|adult|sex|nude|naked|onlyfans|fap|milf|hardcore|18\+/i;
const isSensitive = (it: ReportItem): boolean =>
  [it.category, it.path, it.title, it.url].some((s) => SENSITIVE_RE.test(s ?? ""));

const items = report.items.filter(
  (it) =>
    it &&
    typeof it.id === "string" &&
    typeof it.title === "string" &&
    it.category &&
    /^https?:\/\//i.test(it.url ?? "") &&
    !isSensitive(it),
);
const excludedSensitive = report.items.length - items.length;

/** 确定性 PRNG（mulberry32）：同 seed 同抽样，便于复现 */
function mulberry32(a: number): () => number {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(seed);
const shuffle = <T,>(list: T[]): T[] => {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};

const byCategory = new Map<string, ReportItem[]>();
for (const it of items) {
  const arr = byCategory.get(it.category) ?? [];
  arr.push(it);
  byCategory.set(it.category, arr);
}
const categories = [...byCategory.entries()]
  .map(([name, list]) => ({ name, total: list.length, sampled: Math.min(perCategory, list.length) }))
  .sort((a, b) => b.total - a.total);

const sample: ReportItem[] = [];
for (const [name, list] of byCategory) {
  const take = Math.min(perCategory, list.length);
  for (const it of shuffle(list).slice(0, take)) sample.push({ ...it, category: name });
}
// 按大类顺序排列，便于逐类看
const order = new Map(categories.map((c, i) => [c.name, i] as const));
sample.sort((a, b) => (order.get(a.category) ?? 0) - (order.get(b.category) ?? 0));

const runId = `spotcheck-${(report.generatedAt ?? new Date().toISOString()).slice(0, 19)}-${seed}`;
const payload = {
  meta: {
    source: report.source ?? "",
    model: report.model ?? "",
    auditModel: report.auditModel ?? "",
    categoryCount: report.categoryCount ?? 0,
    planned: report.planned ?? 0,
    topLevelCount: report.topLevelCount ?? 0,
    generatedAt: report.generatedAt ?? "",
    perCategory,
    seed,
    runId,
    excludedSensitive,
    totalItems: report.items.length,
    sampled: sample.length,
  },
  categories,
  items: sample,
};
const json = JSON.stringify(payload).replace(/</g, "\\u003c");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>整理抽检 · 本地</title>
<style>
  :root { --bg:#f7f7f8; --card:#fff; --fg:#18181b; --muted:#71717a; --line:#e4e4e7; --primary:#4f46e5; --ok:#16a34a; --no:#dc2626; --soft:#f4f4f5; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif; }
  .wrap { max-width: 920px; margin: 0 auto; padding: 28px 18px 80px; }
  header { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; flex-wrap:wrap; }
  h1 { font-size:20px; margin:0 0 4px; letter-spacing:-.01em; }
  .meta { color:var(--muted); font-size:12px; }
  .stats { display:flex; gap:18px; flex-wrap:wrap; margin:18px 0 8px; padding:14px 16px; background:var(--card); border-radius:12px; box-shadow:0 1px 2px rgba(0,0,0,.04); }
  .stat b { display:block; font-size:20px; font-variant-numeric:tabular-nums; }
  .stat span { color:var(--muted); font-size:12px; }
  .bar { height:8px; background:var(--soft); border-radius:999px; overflow:hidden; margin:10px 0 18px; }
  .bar > i { display:block; height:100%; width:0; background:var(--primary); border-radius:999px; transition:width .2s; }
  .chips { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px; }
  .chip { border:1px solid var(--line); background:var(--card); color:var(--fg); border-radius:999px; padding:5px 12px; font-size:12px; cursor:pointer; }
  .chip[aria-pressed="true"] { background:var(--primary); border-color:var(--primary); color:#fff; }
  .toolbar { display:flex; align-items:center; gap:14px; flex-wrap:wrap; margin:0 0 14px; color:var(--muted); font-size:12px; }
  .toolbar label { display:flex; align-items:center; gap:6px; cursor:pointer; }
  .toolbar button, .card button { font:inherit; }
  .btn { border:1px solid var(--line); background:var(--card); border-radius:8px; padding:6px 12px; cursor:pointer; color:var(--fg); }
  .btn:hover { background:var(--soft); }
  .btn.primary { background:var(--primary); border-color:var(--primary); color:#fff; }
  .list { display:grid; gap:10px; }
  .card { background:var(--card); border-radius:12px; padding:14px 16px; box-shadow:0 1px 2px rgba(0,0,0,.04); border:1px solid transparent; }
  .card.voted-ok { border-color:#bbf7d0; }
  .card.voted-no { border-color:#fecaca; }
  .card h3 { margin:0 0 2px; font-size:14px; font-weight:600; overflow-wrap:anywhere; }
  .card a { color:var(--muted); font-size:12px; text-decoration:none; overflow-wrap:anywhere; }
  .card a:hover { text-decoration:underline; }
  .assign { display:flex; gap:6px; flex-wrap:wrap; align-items:center; margin-top:8px; }
  .badge { background:var(--soft); border-radius:6px; padding:2px 8px; font-size:12px; }
  .badge.cat { background:#eef2ff; color:#3730a3; }
  .badge.sub { background:#f5f3ff; color:#5b21b6; }
  .reason { color:var(--muted); font-size:12px; margin-top:6px; }
  .actions { display:flex; gap:8px; margin-top:10px; }
  .actions button { border:1px solid var(--line); background:var(--card); border-radius:8px; padding:6px 14px; cursor:pointer; font-size:13px; }
  .actions button.ok:hover, .actions button.ok[aria-pressed="true"] { background:#f0fdf4; border-color:var(--ok); color:var(--ok); }
  .actions button.no:hover, .actions button.no[aria-pressed="true"] { background:#fef2f2; border-color:var(--no); color:var(--no); }
  .empty { color:var(--muted); text-align:center; padding:40px 0; }
  .note { color:var(--muted); font-size:12px; margin-top:20px; }
  .done { text-align:center; padding:16px; color:var(--muted); }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>整理抽检</h1>
      <div class="meta" id="meta"></div>
    </div>
    <div style="display:flex;gap:8px">
      <button class="btn" id="export">导出结果</button>
      <button class="btn" id="reset">重置</button>
    </div>
  </header>

  <div class="stats" id="stats"></div>
  <div class="bar"><i id="progress"></i></div>

  <div class="chips" id="chips"></div>
  <div class="toolbar">
    <label><input type="checkbox" id="onlyUnvoted" /> 只看未评</label>
    <span>快捷键：数字 1 = 合理，2 = 不合理（作用于当前筛选下第一条未评）</span>
  </div>

  <div class="list" id="list"></div>
  <div class="note">
    这是本地抽检工具：数据只嵌入本文件、投票只存浏览器 localStorage，不会上传。
    敏感/成人分类已剔除（本次剔除 <b id="excluded"></b> 条）。
  </div>
</div>
<script>
const DATA = ${json};
const KEY = "mf-spotcheck-v1:" + DATA.meta.runId;
let votes = {};
try { votes = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch (e) { votes = {}; }
let filter = "all";
let onlyUnvoted = false;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
const hostOf = (u) => { try { return new URL(u).hostname; } catch (e) { return ""; } };

function wilson(ok, no) {
  const n = ok + no;
  if (n === 0) return null;
  const p = ok / n, z = 1.96;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return { pct: Math.round(center * 1000) / 10, half: Math.round(half * 1000) / 10 };
}

function save() { try { localStorage.setItem(KEY, JSON.stringify(votes)); } catch (e) {} }

function visibleItems() {
  return DATA.items.filter((it) => (filter === "all" || it.category === filter) && (!onlyUnvoted || votes[it.id] === undefined));
}

function renderMeta() {
  $("meta").textContent = [DATA.meta.source ? "来源：" + DATA.meta.source.split("/").pop() : "", DATA.meta.model ? "模型：" + DATA.meta.model : "", DATA.meta.topLevelCount ? "顶级大类 " + DATA.meta.topLevelCount + " 个" : "", "抽样 " + DATA.meta.sampled + " 条 / 每类 " + DATA.meta.perCategory].filter(Boolean).join(" · ");
  $("excluded").textContent = String(DATA.meta.excludedSensitive);
}

function renderStats() {
  let ok = 0, no = 0;
  for (const it of DATA.items) { if (votes[it.id] === 1) ok++; else if (votes[it.id] === 0) no++; }
  const reviewed = ok + no;
  const w = wilson(ok, no);
  $("stats").innerHTML =
    '<div class="stat"><b>' + reviewed + " / " + DATA.meta.sampled + '</b><span>已评</span></div>' +
    '<div class="stat"><b style="color:var(--ok)">' + ok + '</b><span>合理</span></div>' +
    '<div class="stat"><b style="color:var(--no)">' + no + '</b><span>不合理</span></div>' +
    '<div class="stat"><b>' + (w ? w.pct + "%" : "—") + '</b><span>' + (w ? "认可率 ±" + w.half + "%" : "评满后显示") + '</span></div>';
  $("progress").style.width = DATA.meta.sampled ? (reviewed / DATA.meta.sampled * 100) + "%" : "0";
}

function renderChips() {
  const chips = [{ name: "all", label: "全部", n: DATA.meta.sampled }].concat(
    DATA.categories.map((c) => ({ name: c.name, label: c.name, n: c.sampled }))
  );
  $("chips").innerHTML = chips.map((c) =>
    '<button class="chip" data-cat="' + esc(c.name) + '" aria-pressed="' + (filter === c.name) + '">' + esc(c.label) + " · " + c.n + "</button>"
  ).join("");
  for (const el of $("chips").querySelectorAll(".chip")) {
    el.onclick = () => { filter = el.getAttribute("data-cat"); renderChips(); renderList(); };
  }
}

function renderList() {
  const list = visibleItems();
  if (list.length === 0) { $("list").innerHTML = '<div class="empty">这一类没有待评条目 🎉</div>'; return; }
  $("list").innerHTML = list.map((it) => {
    const v = votes[it.id];
    const cls = v === 1 ? " voted-ok" : v === 0 ? " voted-no" : "";
    return '<div class="card' + cls + '" data-id="' + esc(it.id) + '">' +
      "<h3>" + esc(it.title || "(无标题)") + "</h3>" +
      '<a href="' + esc(it.url) + '" target="_blank" rel="noreferrer">' + esc(hostOf(it.url)) + "</a>" +
      '<div class="assign"><span class="badge cat">' + esc(it.category || "未归类") + "</span>" +
      (it.subcategory ? '<span class="badge sub">' + esc(it.subcategory) + "</span>" : "") +
      "</div>" +
      (it.reason ? '<div class="reason">参考理由：' + esc(it.reason) + "</div>" : "") +
      '<div class="actions">' +
      '<button class="ok" data-vote="1" aria-pressed="' + (v === 1) + '">👍 合理</button>' +
      '<button class="no" data-vote="0" aria-pressed="' + (v === 0) + '">👎 不合理</button>' +
      "</div></div>";
  }).join("");
  for (const card of $("list").querySelectorAll(".card")) {
    const id = card.getAttribute("data-id");
    for (const btn of card.querySelectorAll("button[data-vote]")) {
      btn.onclick = () => {
        votes[id] = Number(btn.getAttribute("data-vote"));
        save(); renderStats();
        if (onlyUnvoted) renderList();
        else {
          const v = votes[id];
          card.className = "card" + (v === 1 ? " voted-ok" : v === 0 ? " voted-no" : "");
          for (const b of card.querySelectorAll("button[data-vote]")) b.setAttribute("aria-pressed", String(Number(b.getAttribute("data-vote")) === v));
        }
      };
    }
  }
}

$("onlyUnvoted").onchange = (e) => { onlyUnvoted = e.target.checked; renderList(); };
$("reset").onclick = () => {
  if (!confirm("清空本页所有投票？")) return;
  votes = {}; save(); renderStats(); renderList();
};
$("export").onclick = () => {
  const rows = DATA.items.map((it) => ({ ...it, vote: votes[it.id] === undefined ? null : votes[it.id] }));
  const ok = rows.filter((r) => r.vote === 1).length, no = rows.filter((r) => r.vote === 0).length;
  const w = wilson(ok, no);
  const out = { meta: DATA.meta, summary: { reviewed: ok + no, ok, no, approval: w }, items: rows };
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "spotcheck-result-" + DATA.meta.runId + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
document.addEventListener("keydown", (e) => {
  if (e.key !== "1" && e.key !== "2") return;
  if (["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) return;
  const first = visibleItems().find((it) => votes[it.id] === undefined);
  if (!first) return;
  votes[first.id] = e.key === "1" ? 1 : 0; save(); renderStats(); renderList();
});

renderMeta(); renderStats(); renderChips(); renderList();
</script>
</body>
</html>`;

writeFileSync(output, html);
console.log(
  `[spotcheck] 写入 ${output} · 抽样 ${sample.length}/${items.length} 条（剔除敏感 ${excludedSensitive} 条） · ` +
    `${categories.length} 个大类 · 每类 ${perCategory} 条 · seed=${seed}`,
);
