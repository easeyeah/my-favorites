/**
 * 返工 D1：EVAL_MODE=rules 时即使假 LLM_* 存在，也不得打 chat/completions。
 * 用子进程 + 注入 fetch 拦截复现审查实验（5 次受限调用 → 现为 0）。
 */
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const tsxBin = path.join(root, 'apps/server/node_modules/.bin/tsx')

describe('eval-ai 模式门控（返工 D1）', () => {
    it.each(['rules', 'mock', 'mock-timeout', 'llm'])('%s 使用进程内替身逐条核验实际出站请求', mode => {
        const runnerPath = path.join(os.tmpdir(), `mf-d1-eval-${Date.now()}.mjs`)
        const runner = `
import { pathToFileURL } from 'node:url';
let calls = 0;
const bodies = [];
globalThis.fetch = async (input, init) => {
  const u = String(input);
  if (u.includes('/chat/completions')) {
    calls += 1;
    bodies.push(String(init?.body ?? ''));
  }
  return new Response(JSON.stringify({ choices: [{ message: { content: '{"category":"开发"}' } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};

process.env.EVAL_LIMIT = '0';
process.env.LLM_BASE_URL = 'http://fake-llm.test/v1';
process.env.LLM_MODEL = 'fake-model';
process.env.LLM_API_KEY = 'sk-fake';
await import(pathToFileURL(${JSON.stringify(path.join(root, 'scripts/eval-ai.ts'))}).href);
process.once('beforeExit',()=>{
const leaked = bodies.filter(b => /example-icbc|example-home|pornclips/.test(b));
console.log('D1_RESULT=' + JSON.stringify({ calls, leaked: leaked.length }));
});
`
        fs.writeFileSync(runnerPath, runner, 'utf8')
        try {
            const r = spawnSync(tsxBin, [runnerPath], {
                cwd: root,
                encoding: 'utf8',
                env: {
                    ...process.env,
                    EVAL_MODE: mode,
                    EVAL_LIMIT: '0',
                    LLM_BASE_URL: 'http://fake-llm.test/v1',
                    LLM_MODEL: 'fake-model',
                    LLM_API_KEY: 'sk-fake',
                },
                timeout: 90_000,
            })
            const out = (r.stdout || '') + (r.stderr || '')
            expect(r.status, out).toBe(0)
            const m = out.match(/D1_RESULT=(\{[^}]+\})/)
            expect(m).toBeTruthy()
            const parsed = JSON.parse(m![1]!) as { calls: number; leaked: number }
            if (mode === 'llm') expect(parsed.calls).toBeGreaterThan(0)
            else expect(parsed.calls).toBe(0)
            expect(parsed.leaked).toBe(0)
        } finally {
            fs.unlinkSync(runnerPath)
        }
    })
})
