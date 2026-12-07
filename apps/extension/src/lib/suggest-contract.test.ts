/**
 * §10① 回归锁（D40 教训的第二次踩坑防护）：popup 即时归位建议的调用路径
 * 必须与服务端注册一致（routes/bookmarks.ts 的 POST /bookmarks/suggest）。
 * 曾因调 /pipeline/suggest 得到 404、又被 .catch(() => setSuggest(null)) 静默吞掉，
 * 真实环境下「✓ 收藏到「X」」缓存命中态长期不出现。UI 层断言依赖活动标签页
 * （headless 拿不到），此处以源码契约锁防路径再漂移；服务端行为由
 * apps/server/test/inbox/routes-pipeline.test.ts 覆盖。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('popup ↔ 服务端路径契约', () => {
    it('即时归位建议调 /bookmarks/suggest，不存在 /pipeline/suggest 误配', () => {
        const src = readFileSync(new URL('../../entrypoints/popup/main.tsx', import.meta.url), 'utf8')
        expect(src).toContain("'/bookmarks/suggest'")
        expect(src).not.toContain("'/pipeline/suggest'")
    })
})
