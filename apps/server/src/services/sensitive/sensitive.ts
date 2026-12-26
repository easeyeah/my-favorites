import { SensitiveSemanticIndex } from './sensitive-semantic'
/**
 * 敏感内容治理内核（D123）：出网唯一闸 + 体检扫描。
 *
 * 为什么收在这里：词表命中判定原本在整理会话 / 整理任务建任务 / 提交前重查三处各写一遍，
 * 用户词表要生效就得改三处（D102② 教训：原则必须装在汇聚点）。本模块是唯一入口——
 * 后续新增的出网入口（新的整理链路、新的抓取流程）只要调 `bookmarkGate` 就自动继承。
 *
 * 红线：本模块零网络、零内容读取；只读库里已有的 title / url / 私密位。
 */
import {
    auditSensitiveCandidate,
    isPrivacyDomain,
    isSensitiveContent,
    type SensitiveAuditTier,
    type SemanticVerdict,
} from '@mf/shared'
import type { BookmarkRow, Store } from '../../db/store'
import { rejectFingerprintOf } from '../organize/llm-isolation'
import type { SensitiveSemanticJudge, SensitiveSemanticLayerInfo } from './sensitive-semantic'

export type SensitiveGateReason = 'private' | 'sensitive' | 'privacy' | 'semantic'

/** 出网闸接受的条目视图（id 供语义闸查已有向量；缺 id 时语义层自动跳过该条） */
export type GateBookmark = Pick<BookmarkRow, 'is_private' | 'url_canonical' | 'url_raw' | 'title'> & { id?: string }

export interface SensitiveGate {
    (bm: GateBookmark): SensitiveGateReason | null
    /** 本轮生效的用户词素（调用方只读，便于调试/审计） */
    words: readonly string[]
}

export interface GateOptions {
    /**
     * D124 语义第二道闸：只读该条**已有**的向量（零新增模型调用）。
     * 传 null / 省略 = 纯词表判定（提交前重查等场景刻意不带语义，避免「任务中途向量补齐」被误判为内容变化）。
     */
    semantic?: { judge(bookmarkId: string): SemanticVerdict | null } | null
}

/**
 * 出网闸工厂：每轮整理取一次快照（用户词表 + 隐私规则），循环内零查库。
 * 判定顺序即语义顺序：私密（用户已表态）→ 敏感词表（内容风险）→ 隐私域（用户配置不外发）
 * → 语义原型（D124，词表未命中但向量上明显更接近已知敏感内容）。
 */
export function bookmarkGate(store: Store, opts: GateOptions = {}): SensitiveGate {
    const words = store.userSensitivePatterns()
    const patterns = store.privacyPatterns()
    const semantic = opts.semantic ?? null
    // 单轮内每条只判一次（提交前重查会反复问同一批条目）
    const semanticMemo = new Map<string, boolean>()
    const gate = (bm: GateBookmark): SensitiveGateReason | null => {
        if (bm.is_private === 1) return 'private'
        if (isSensitiveContent(bm.url_canonical, bm.title ?? '', { words })) return 'sensitive'
        if (isPrivacyDomain(bm.url_raw ?? bm.url_canonical, { patterns })) return 'privacy'
        if (semantic && bm.id) {
            let direct = semanticMemo.get(bm.id)
            if (direct === undefined) {
                direct = semantic.judge(bm.id)?.direct === true
                semanticMemo.set(bm.id, direct)
            }
            if (direct) return 'semantic'
        }
        return null
    }
    return Object.assign(gate, { words })
}

/**
 * D170：导航站范围预览的敏感词计数——与出网闸的词表分支同一快照口径（内置 + 用户词表），只读 title / url。
 * 「全部目录」模式下是产品替用户做了「全公开」的选择：自家词表能认出的风险必须显式摆出来
 * （只提示，不拦发布，由用户决定）。不算语义层——那需要逐条取向量，不进这条同步预览。
 */
export function countSensitiveWords(
    store: Store,
    items: ReadonlyArray<{ url_canonical: string; title: string }>,
): number {
    const words = store.userSensitivePatterns()
    let count = 0
    for (const it of items) {
        if (isSensitiveContent(it.url_canonical, it.title ?? '', { words })) count++
    }
    return count
}

export interface SensitiveAuditCandidate {
    bookmarkId: string
    title: string
    url: string
    folderId: string
    folderName: string
    tier: SensitiveAuditTier
    score: number
    signals: string[]
    /** 模型曾拒收过它（拒收负缓存命中）——比启发式更硬的证据 */
    inRejectCache: boolean
}

export interface SensitiveAuditResult {
    scanned: number
    counts: { hit: number; high: number; medium: number; low: number }
    candidates: SensitiveAuditCandidate[]
    /** D124 语义层状态：仅在请求启用 semantic 时出现（未启用/不可用都如实说明原因） */
    semantic?: SensitiveAuditSemantic
}

export interface SensitiveAuditSemantic {
    layer: SensitiveSemanticLayerInfo
    /** 本轮真正拿到向量并做过语义判定的条目数 */
    judged: number
    /** 语义判为命中（margin 过阈）的条目数 */
    flagged: number
}

/** 体检单次返回上限（扫描本身全库；这个上限只约束响应体，不约束判定） */
export const AUDIT_LIMIT_DEFAULT = 200

/**
 * 体检扫描：未标记私密、未忽略、未归档、未转资料的条目里，按信号强弱分档。
 * 排序 = 分数降序 + 标题（同名稳定）；不做后台任务、不落库（每次现算，避免把疑似清单变成持久资产）。
 *
 * D124：传 semantic 时叠加语义判定——只读已有向量（零模型调用），词表未命中但 margin 过阈
 * 的条目抬到 high 档并带「语义相似」信号；语义层不可用时结果与纯词表完全一致。
 */
export function scanSensitiveAudit(
    store: Store,
    opts: { limit?: number; tier?: SensitiveAuditTier | 'all'; semantic?: SensitiveSemanticJudge | null } = {},
): SensitiveAuditResult {
    const rows = store.listBookmarks({ limit: 'all' })
    const words = store.userSensitivePatterns()
    const ignores = store.listSensitiveIgnores()
    const folders = new Map(store.listFolders().map(f => [f.id, f]))
    const live = rows.filter(
        b =>
            b.is_private !== 1 &&
            b.status !== 'archived' &&
            !b.archived_into &&
            !b.materialized_at &&
            !ignores.has(b.id) &&
            folders.get(b.folder_id)?.is_system_inbox !== 1,
    )
    // 拒收负缓存：一次批量查（指纹口径与 llm-isolation 同一实现）
    const rejectFps = new Map<string, string>(live.map(b => [b.id, rejectFingerprintOf(b.title, b.url_canonical)]))
    const rejected = store.getRejectCache([...rejectFps.values()])

    const semantic = opts.semantic ?? null
    let judged = 0
    let flagged = 0
    const counts = { hit: 0, high: 0, medium: 0, low: 0 }
    const out: SensitiveAuditCandidate[] = []
    for (const b of live) {
        const audit = auditSensitiveCandidate(b.url_canonical, b.title, { words })
        const inRejectCache = rejected.has(rejectFps.get(b.id)!)
        // 词表已命中就不再花向量判定（结论已定，且语义只做「词表漏掉的那部分」）
        const sv = semantic && audit.tier !== 'hit' ? semantic.judge(b.id) : null
        if (semantic && sv) judged += 1
        const semanticHit = sv?.direct === true
        if (semanticHit) flagged += 1
        // 拒收负缓存 / 语义命中都是发现面：启发式无信号也要出现在体检里
        if (audit.tier === 'none' && !inRejectCache && !semanticHit) continue
        // 模型拒收与语义命中至少提到 high（hit 档语义优先保留）
        let tier: SensitiveAuditTier = audit.tier
        if ((inRejectCache || semanticHit) && tier !== 'hit') tier = 'high'
        if (tier === 'hit') counts.hit += 1
        else if (tier === 'high') counts.high += 1
        else if (tier === 'medium') counts.medium += 1
        else counts.low += 1
        if (opts.tier && opts.tier !== 'all' && tier !== opts.tier) continue
        const signals = [...audit.signals]
        if (inRejectCache) signals.push('模型拒收')
        if (semanticHit && sv) {
            signals.push(`语义相似 ${sv.simSensitive.toFixed(2)}（余量 ${sv.margin.toFixed(2)}）`)
        }
        out.push({
            bookmarkId: b.id,
            title: b.title,
            url: b.url_canonical,
            folderId: b.folder_id,
            folderName: folders.get(b.folder_id)?.name ?? '',
            tier,
            score: Math.max(audit.score, inRejectCache ? 3 : 0, semanticHit ? 3 : 0),
            signals,
            inRejectCache,
        })
    }
    out.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'zh'))
    const limit = Math.min(Math.max(opts.limit ?? AUDIT_LIMIT_DEFAULT, 1), 500)
    const result: SensitiveAuditResult = { scanned: rows.length, counts, candidates: out.slice(0, limit) }
    if (semantic) {
        result.semantic = {
            layer: semantic.info?.() ?? {
                available: false,
                reason: 'no_vectors',
                threshold: 0,
                minSim: 0,
                sensitiveCount: 0,
                normalCount: 0,
                embedded: 0,
                eligible: live.length,
            },
            judged,
            flagged,
        }
    }
    return result
}


/** Shared model-facing samples use the same decision as direct bookmark classification. */
export function modelFolderSamples(store: Store, perFolder: number) {
    const gate = bookmarkGate(store, { semantic: new SensitiveSemanticIndex(store) })
    const samples = store.folderSampleTitles(perFolder, (url, title, id) =>
        !gate({ id, url_raw: url, url_canonical: url, title, is_private: 0 }))
    for (const id of store.protectedFolderIds()) samples.delete(id)
    return samples
}
