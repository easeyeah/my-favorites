/**
 * D245：云端把公开书签归并成基础网址后上报运营目录服务。
 * 自建、无运营客户端、隐私/私密一律跳过。失败不影响收藏。
 */
import {
    OPS_PROTOCOL_VERSION,
    baseUrlFromBookmark,
    type OpsBaseUrlObserveRequest,
} from '@mf/shared'
import type { Store } from '../db/store'
import type { Registry } from '../db/registry'
import { runAsUser } from '../db/tenancy'
import type { Pipeline } from './pipeline'
import type { OpsTransport } from '../deployment/entitlements'

export interface BaseUrlReportDeps {
    cloud: boolean
    store: Store
    pipeline: Pipeline
    ops?: OpsTransport
}

const seen = new Set<string>()

export function resetBaseUrlReportForTests(): void {
    seen.clear()
}

export function reportBookmarkBaseUrl(
    deps: BaseUrlReportDeps,
    bookmark: { url_raw: string; url_canonical: string; is_private: number },
): void {
    if (!deps.cloud || !deps.ops?.observeBaseUrl) return
    const url = bookmark.url_canonical || bookmark.url_raw
    const decision = deps.pipeline.serverDecide('server_fetch', url, {
        isPrivateBookmark: bookmark.is_private === 1,
    })
    if (!decision.allowed) return
    const extracted = baseUrlFromBookmark(url)
    if (!extracted) return
    if (seen.has(extracted.host)) return
    seen.add(extracted.host)
    const payload: OpsBaseUrlObserveRequest = {
        protocolVersion: OPS_PROTOCOL_VERSION,
        host: extracted.host,
        baseUrl: extracted.baseUrl,
    }
    void deps.ops.observeBaseUrl(payload).catch(err => {
        seen.delete(extracted.host)
        console.error('[base-url] report failed:', err instanceof Error ? err.message : String(err))
    })
}

export function wireBaseUrlReport(deps: BaseUrlReportDeps): void {
    if (!deps.cloud) {
        deps.store.onBookmarkWritten = undefined
        return
    }
    deps.store.onBookmarkWritten = bookmark => reportBookmarkBaseUrl(deps, bookmark)
}

export async function sweepBaseUrlReports(
    deps: BaseUrlReportDeps & { registry: Registry },
): Promise<number> {
    if (!deps.cloud || !deps.ops?.observeBaseUrl) return 0
    let reported = 0
    for (const uid of deps.registry.listUserIds()) {
        runAsUser(uid, () => {
            const rows = deps.store.db
                .prepare(
                    `SELECT url_raw, url_canonical, is_private FROM bookmarks
                     WHERE archived_into IS NULL AND IFNULL(materialized_at,'') = ''`,
                )
                .all() as Array<{ url_raw: string; url_canonical: string; is_private: number }>
            for (const row of rows) {
                const before = seen.size
                reportBookmarkBaseUrl(deps, row)
                if (seen.size > before) reported += 1
            }
        })
    }
    return reported
}
