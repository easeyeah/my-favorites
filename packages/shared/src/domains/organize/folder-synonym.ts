/**
 * D156 分类池膨胀治理：目录同义判定与打分（纯函数、零 IO、零网络、零模型调用）
 *
 * 为什么需要：分类池（目录体系）单调膨胀会回到「AI 推荐不准、分类杂乱」。膨胀主引擎是
 * AI 在跨次归位/规划里反复新建同义目录——D119 的同义归并只在单次规划内生效，跨次无记忆。
 * 本模块提供两种能力，边界截然不同：
 *
 *  1. judgeFolderSynonym —— **自动闸的唯一判据**：名称归一（剥编号前缀 + 空白/大小写归一）
 *     后完全相等。确定性、零误判，可安全用于「AI 拟新建 → 改落已有目录」。
 *
 *  2. scoreFolderSynonym —— **只供建议清单排序与证据展示，绝不驱动自动行为**。
 *     2026-12-13 真实库副本回测（1875 条书签 / 97 目录 / bge-m3）证伪了「语义阈值做自动闸」：
 *       · 原型质心余弦 ≥0.90 的 26 对全是不同类目（前端↔工具 0.946、设计灵感↔平面 0.929）；
 *       · 成员互换率对「真目录切两半」的合成重复中位数 0.000（bge-m3 各向异性）；
 *       · 域名重叠最高的是 Java↔WCF（都收 CSDN 博客）——内容源重叠 ≠ 同义；
 *       · 名称嵌入 0.843 = 硬件↔智能硬件（真近义），但 前端↔后端 也 0.802（用户刻意区分）。
 *     结论：语义信号只有「给人看、由人拍板」的价值，任何自动改向都会误伤用户刻意保留的结构。
 *     打分因此用**确定性字符 bigram 相似度**而非向量：零出站、零成本，且对中文短名判别力更好
 *     （硬件↔智能硬件 0.50，前端↔后端 0.00——向量反而 0.80）。
 *
 * 私密目录不参与比对（调用方过滤；本模块对入参不假设）。
 */
import { stripFolderCodePrefix } from './classify-rules'

/**
 * D156 名称归一：唯一口径。剥「单字母+可选数字」编号前缀（D98 词汇接缝归一），
 * 去掉全部空白、大小写折叠（英文目录名）——「AI 工具」「AI工具」「ai  tools」视为同名。
 * 只收敛这些**排版性**差异；语义不同的名字绝不因相似而相等——相等只来自归一后同一字符串。
 */
export function normalizeFolderName(name: string): string {
    return stripFolderCodePrefix(name).replace(/\s+/g, '').toLocaleLowerCase()
}

export type FolderSynonymMethod = 'name' | 'none'

export interface FolderSynonymVerdict {
    direct: boolean
    method: FolderSynonymMethod
    /** 归一后的名称（命中时两边相同） */
    normalized: string
}

/** 自动闸唯一判据：名称归一后完全相等。确定性、零误判。 */
export function judgeFolderSynonym(a: { name: string }, b: { name: string }): FolderSynonymVerdict {
    const na = normalizeFolderName(a.name)
    const nb = normalizeFolderName(b.name)
    if (na.length > 0 && na === nb) return { direct: true, method: 'name', normalized: na }
    return { direct: false, method: 'none', normalized: na }
}

/** 字符串 → 去空白后的字符 bigram 集合（单字符名退化为单元素集合） */
function bigrams(s: string): Set<string> {
    const t = s.replace(/\s+/g, '')
    const out = new Set<string>()
    if (t.length <= 1) {
        if (t) out.add(t)
        return out
    }
    for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2))
    return out
}

/**
 * 确定性名称相似度（Dice 系数）：2×交集 / (|A|+|B|)，0–1。
 * 判别力实测优于向量（见文件头）：硬件↔智能硬件 0.50；前端↔后端 0。
 * 仅用于建议清单排序——**不得**用于任何自动行为。
 */
export function nameSimilarity(a: string, b: string): number {
    const A = bigrams(normalizeFolderName(a))
    const B = bigrams(normalizeFolderName(b))
    if (A.size === 0 || B.size === 0) return 0
    let inter = 0
    for (const x of A) if (B.has(x)) inter++
    return (2 * inter) / (A.size + B.size)
}

/**
 * 权重即决策（D102④）：名称相似是最强的人际可读信号；域名重叠有参考价值但会误报
 * （CSDN/博客园类聚合站让「Java」与「WCF」看起来像同一目录）；成员互换回测判别力弱，权重最低。
 */
export const SYNONYM_SCORE_WEIGHT_NAME = 0.5
export const SYNONYM_SCORE_WEIGHT_HOST = 0.3
export const SYNONYM_SCORE_WEIGHT_MEMBERS = 0.2

/**
 * 进建议清单的最低分：留足召回、把最终判断交给用户（人拍板兜底，阈值不必保守到漏光）。
 */
export const SYNONYM_SUGGEST_MIN_SCORE = 0.35

export interface FolderSynonymSignal {
    name: string
    /** 与并列目录共享的主机名数 */
    sharedHosts?: number
    /** 参与比较的主机并集大小 */
    hostUnion?: number
    /** 双侧成员互换率 min(aToB, bToA)，0–1 */
    memberInterchange?: number
}

export interface FolderSynonymScore {
    score: number
    /** 各分量明细，供 UI 展示证据（缺失为 null） */
    nameSim: number
    hostOverlap: number | null
    memberInterchange: number | null
}

/**
 * 打分：确定性名称相似 + 域名重叠 + 成员互换加权。缺失分量的权重按可用分量重新归一
 * （不让缺失项拉低总分——没有向量的部署照样能给出有意义的名似建议）。
 */
export function scoreFolderSynonym(a: FolderSynonymSignal, b: FolderSynonymSignal): FolderSynonymScore {
    const nameSim = nameSimilarity(a.name, b.name)
    const hostOverlap =
        a.sharedHosts !== undefined && a.hostUnion !== undefined && a.hostUnion > 0
            ? a.sharedHosts / a.hostUnion
            : null
    const memberInterchange = a.memberInterchange ?? null

    const parts: Array<{ w: number; v: number }> = [{ w: SYNONYM_SCORE_WEIGHT_NAME, v: nameSim }]
    if (hostOverlap !== null) parts.push({ w: SYNONYM_SCORE_WEIGHT_HOST, v: hostOverlap })
    if (memberInterchange !== null) parts.push({ w: SYNONYM_SCORE_WEIGHT_MEMBERS, v: memberInterchange })
    const wsum = parts.reduce((s, p) => s + p.w, 0)
    const score = wsum > 0 ? parts.reduce((s, p) => s + p.w * p.v, 0) / wsum : 0
    return { score, nameSim, hostOverlap, memberInterchange }
}
