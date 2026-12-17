/**
 * D146：导入分批上行内核（单点实现，welcome 引导与 options「重新导入」共用——
 * 同一件事不做两份，D88 教训反向兑现）。100 条/批 + 批级幂等键 + deviceId 身份映射，
 * 服务端按 canonical URL 去重（重复条目还会回填身份映射），天然支持「只补缺、不重复」。
 */
import { api } from './api'
import { getDeviceId } from './device'
import type { BookmarkImportItem } from './import'
import type { BoundImportRequest } from './browser-reimport'

export const INGEST_BATCH = 100

/** options 绑定同一次账号快照；显式 deviceId 避免 getter 首次注册走动态配置请求。welcome 保持原行为。 */
export interface ImportDependencies {
    request?: BoundImportRequest
    deviceId?: string
    importContext?: {id:string;source:"tree"|"file"}
}

export interface ImportStat {
    total: number
    imported: number
    /** 服务端 URL 查重跳过 */
    skipped: number
    /** 服务端无法规范化（畸形 URL）跳过 */
    invalid: number
    batch: number
    batches: number
}

/**
 * 分批上行全部条目；onProgress 每批回执后回调（进度可视）。
 * 断点续传：resumeFrom 传入上次 stat 时从位次续跑（重试不重发已确认批；服务端幂等键双保险）。
 */
export async function importItems(
    items: BookmarkImportItem[],
    key: string,
    onProgress: (stat: ImportStat) => void,
    resumeFrom?: ImportStat | null,
    dependencies: ImportDependencies = {},
): Promise<ImportStat> {
    const stat: ImportStat = resumeFrom
        ? { ...resumeFrom, total: items.length, batches: Math.ceil(items.length / INGEST_BATCH) }
        : {
              total: items.length,
              imported: 0,
              skipped: 0,
              invalid: 0,
              batch: 0,
              batches: Math.ceil(items.length / INGEST_BATCH),
          }
    const startIndex = Math.min(stat.batch, stat.batches) * INGEST_BATCH
    // D44：带设备 ID，服务端为 browserId 建立身份映射（管理台删除才能镜像回浏览器）
    const deviceId = dependencies.deviceId ?? await getDeviceId().catch(() => undefined)
    const request = dependencies.request ?? api
    for (let i = startIndex; i < items.length; i += INGEST_BATCH) {
        const batchKey = `${key}-${i / INGEST_BATCH}`
        const r = await request<{ imported: number; skipped_duplicate: number; skipped_invalid?: number }>(
            '/bookmarks/ingest',
            {
                method: 'POST',
                idempotencyKey: batchKey,
                body: JSON.stringify({
                    idempotencyKey: batchKey,
                    ...(dependencies.importContext ? {importContext:{
                        ...dependencies.importContext, last: i + INGEST_BATCH >= items.length,
                        imported: stat.imported, skipped: stat.skipped, invalid: stat.invalid,
                    }} : {}),
                    ...(deviceId ? { deviceId } : {}),
                    items: items.slice(i, i + INGEST_BATCH),
                }),
            },
        )
        stat.imported += r.imported
        stat.skipped += r.skipped_duplicate
        stat.invalid += r.skipped_invalid ?? 0
        stat.batch = Math.floor(i / INGEST_BATCH) + 1
        onProgress({ ...stat })
    }
    return stat
}

/** 一次导入尝试的幂等键（同键重放不重复导入） */
export function newImportKey(prefix: string): string {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}
