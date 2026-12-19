import type { Pipeline } from '../pipeline'
import { guardedFetch, fetchGuardConfigFromEnv } from '../../security/fetch-guard'
import { sniffImageMime } from '../favicon'
import type { readingImages } from './reading-images'

/** 只补充缺图注的候选；限制单次模型载荷与等待，并跨请求共享下载并发上限。 */
export const READING_VISION_BUDGET = { images: 2, bytes: 384 * 1024, timeoutMs: 4000, concurrency: 2 }
let downloads = 0

export async function readingVision(pipeline: Pipeline, candidates: ReturnType<typeof readingImages>['candidates'], stillAllowed: () => boolean) {
    const images: { label: string; dataUrl: string }[] = []
    const deadline = Date.now() + READING_VISION_BUDGET.timeoutMs
    const ambiguous = candidates.filter(c => !c.referenced && !c.noise && (!c.alt.trim() || c.alt === '插图'))
    for (const c of ambiguous.slice(0, READING_VISION_BUDGET.images)) {
        const remaining = deadline - Date.now()
        if (remaining <= 0 || downloads >= READING_VISION_BUDGET.concurrency) break
        if (!stillAllowed() || URL.parse(c.src)?.protocol !== 'https:' || !pipeline.serverDecide('upload_content', c.src).allowed ||
            !pipeline.serverDecide('server_fetch', c.src).allowed || !pipeline.serverDecide('call_model', c.src).allowed) continue
        downloads++
        try {
            const res = await guardedFetch(c.src, pipeline.opts.guardConfig ?? fetchGuardConfigFromEnv(), {}, {
                maxRedirects: 0, maxBytes: READING_VISION_BUDGET.bytes, timeoutMs: remaining, totalTimeoutMs: remaining,
            })
            if (!res.ok) { res.dispose(); continue }
            const bytes = await res.readBody(READING_VISION_BUDGET.bytes)
            const mime = sniffImageMime(bytes, undefined)
            if (mime && ['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
                images.push({ label: `〔配图${c.id}〕`, dataUrl: `data:${mime};base64,${bytes.toString('base64')}` })
            }
        } catch {
            console.warn('[reading-images] optional image unavailable; using paragraph context')
        } finally { downloads-- }
    }
    return images
}
