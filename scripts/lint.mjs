#!/usr/bin/env node
/**
 * 轻量红线 lint：不引入 ESLint 全家桶，只守 AGENTS.md 的硬约束。
 * 规则：源码禁 `as any` / `@ts-ignore` / `debugger` / 空 catch（e2e 的探测性 catch 放行）。
 * 用法：node scripts/lint.mjs [dir]（缺省仓库根）
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const roots = process.argv[2]
    ? [join(process.cwd(), process.argv[2])]
    : [
          'apps/extension/src',
          'apps/server/src',
          'apps/web/src',
          'apps/e2e/tests',
          'packages/shared/src',
          'packages/ai/src',
      ].map(p => join(process.cwd(), p))
const skip = new Set(['node_modules', 'dist', '.output', '.wxt', '.git', 'web-dist', 'coverage'])
const files = []
function walk(dir) {
    for (const name of readdirSync(dir)) {
        if (skip.has(name)) continue
        const p = join(dir, name)
        const s = statSync(p)
        if (s.isDirectory()) walk(p)
        else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) files.push(p)
    }
}
for (const root of roots) {
    try {
        walk(root)
    } catch {
        /* 包可能不存在（裁剪后的检出），跳过 */
    }
}
const rules = [
    { name: 'as-any', re: /\bas\s+any\b/, msg: '禁止 as any（D106 类型边界）' },
    { name: 'ts-ignore', re: /@ts-ignore\b/, msg: '禁止 @ts-ignore，改用 @ts-expect-error 并写原因' },
    { name: 'debugger', re: /\bdebugger\s*;/, msg: '禁止 debugger' },
    { name: 'empty-catch', re: /catch\s*(?:\([^)]*\))?\s*\{\s*\}/, msg: '禁止静默空 catch（D40/D57）' },
]
let bad = 0
for (const f of files) {
    const text = readFileSync(f, 'utf8')
    const rel = relative(process.cwd(), f)
    if (rel.startsWith('apps/e2e/')) continue // E2E 探测代码允许吞异常
    for (const r of rules) {
        const m = r.re.exec(text)
        if (m) {
            const line = text.slice(0, m.index).split('\n').length
            console.error(`${rel}:${line}  ${r.msg}`)
            bad += 1
        }
    }
}
if (bad) {
    console.error(`\nlint failed: ${bad} violation(s) in ${files.length} files`)
    process.exit(1)
}
console.log(`lint ok: ${files.length} files`)
