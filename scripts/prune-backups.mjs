#!/usr/bin/env node
/**
 * 清理迁移前备份（D127）：默认只保留最近 2 个 pre-migrate 文件 + 全部 daily 目录。
 * 用法：node scripts/prune-backups.mjs <DATA_DIR/backups> [--keep 2] [--dry-run]
 */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir || !existsSync(dir)) {
  console.error("用法: node scripts/prune-backups.mjs <backups 目录> [--keep 2] [--dry-run]");
  process.exit(2);
}
const keep = Number(process.argv[process.argv.indexOf("--keep") + 1]) || 2;
const dry = process.argv.includes("--dry-run");
const files = readdirSync(dir)
  .filter((f) => f.startsWith("pre-migrate-v") && f.endsWith(".db"))
  .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
  .sort((a, b) => b.t - a.t);
for (const { f } of files.slice(keep)) {
  console.log(`${dry ? "would remove" : "remove"} ${f}`);
  if (!dry) rmSync(join(dir, f));
}
console.log(`kept ${Math.min(files.length, keep)} / ${files.length} pre-migrate backups`);
