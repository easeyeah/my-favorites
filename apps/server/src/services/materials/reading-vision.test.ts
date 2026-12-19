import { describe, expect, it, vi } from 'vitest'
import { readingVision, READING_VISION_BUDGET } from './reading-vision'
import type { Pipeline } from '../pipeline'
import { guardedFetch } from '../../security/fetch-guard'

vi.mock('../../security/fetch-guard', () => ({ guardedFetch: vi.fn(), fetchGuardConfigFromEnv: () => ({}) }))
const candidates = Array.from({ length: 3 }, (_, id) => ({ id, src: `https://example.org/${id}.png`, alt: '', referenced: false, noise: false }))
describe('阅读版视觉输入', () => {
    it('授权后才取图；数量、字节与超时有界；使用内联数据', async () => {
        const fetch = vi.mocked(guardedFetch)
        const pipeline = { opts: {}, serverDecide: () => ({ allowed: true }) } as unknown as Pipeline
        expect(await readingVision(pipeline, candidates, () => false)).toEqual([])
        expect(fetch).not.toHaveBeenCalled()
        const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
        fetch.mockResolvedValue({ ok: true, readBody: async () => bytes } as unknown as Awaited<ReturnType<typeof guardedFetch>>)
        const images = await readingVision(pipeline, candidates, () => true)
        expect(images).toHaveLength(2)
        expect(images[0]?.dataUrl).toMatch(/^data:image\/png;base64,/)
        for (const call of fetch.mock.calls) {
            expect(call[3]?.maxBytes).toBe(READING_VISION_BUDGET.bytes)
            expect(call[3]?.maxRedirects).toBe(0)
            expect(call[3]?.totalTimeoutMs).toBeLessThanOrEqual(READING_VISION_BUDGET.timeoutMs)
        }
    })
})
