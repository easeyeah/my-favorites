/**
 * D123 敏感内容体检分档（纯数据、可审计、零网络）
 *
 * 词表命不中的条目里，还有一类「大概率该拦」的：标题词（福利/写真/自拍…）与
 * 一次性域名高发 TLD（.xyz/.top/.icu…）。两者都是**通用信号**，不是站点特判——
 * 第 10001 个同类站点同样适用（D102①）。
 *
 * 分档动机：单信号必然误伤（正规摄影站的「写真」、正规工具的 .xyz），所以
 * 双信号 = 高置信、仅标题 = 中置信、仅 TLD = 低置信；低档默认不勾选，由人确认。
 * 本模块只做分档，命中词表的条目由 sensitive.ts 判定（不重复实现）。
 */
import { matchSensitiveHost, matchSensitiveTitle, type SensitiveWordOptions } from './sensitive'

/** 中文/英文标题词（成人内容站标题的高频词；同时会命中正规写真/摄影站，故只作中置信） */
export const AUDIT_TITLE_TOKENS = [
    '福利',
    '裸',
    '色情',
    '成人',
    '无码',
    '三级',
    '伦理',
    '里番',
    '番号',
    '黑料',
    '私房',
    '写真',
    '自拍',
    '偷拍',
    '女优',
    '人妻',
    '少妇',
    '巨乳',
    '约炮',
    '门事件',
    '无遮挡',
    '露点',
    '床上',
    '大尺度',
    '裸聊',
    '探花',
    '外围',
    'av',
    'porn',
    'hentai',
    'nsfw',
]

/**
 * 一次性域名高发 TLD：成人站/镜像站大量使用廉价后缀，而正规站也有少量使用——
 * 单命中只算低置信（真实库盘点：2130 条里此档 82 条，噪音最多）。
 * `.me/.co` 一类正常站点常用后缀不收录，否则候选表会被淹没。
 */
export const AUDIT_SUSPICIOUS_TLDS = [
    '.xyz',
    '.top',
    '.icu',
    '.buzz',
    '.club',
    '.live',
    '.cc',
    '.fun',
    '.vip',
    '.ink',
    '.monster',
    '.website',
    '.space',
    '.online',
    '.site',
    '.shop',
    '.store',
    '.link',
    '.click',
    '.cam',
    '.porn',
    '.sex',
    '.adult',
]

/** 拒收缓存指纹口径版本：改判定口径时 +1，旧缓存自然失效（D121 同型） */
export const REJECT_CACHE_VERSION = 1

export type SensitiveAuditTier = 'hit' | 'high' | 'medium' | 'low' | 'none'

export interface SensitiveAuditResult {
    tier: SensitiveAuditTier
    /** 0 = 无信号；1 = 仅可疑 TLD；2 = 仅标题词；3 = 标题词 + 可疑 TLD */
    score: number
    /** 人话信号（设置页直接展示，避免前端再拼文案） */
    signals: string[]
}

function hostOf(url: string): string | null {
    try {
        return new URL(url.trim()).hostname.toLowerCase()
    } catch {
        return null
    }
}

/**
 * 单条分档：
 *  - hit：词表命中（内置 + 用户词素，host 或标题）——由旁路功能直接处理，体检里作「已命中」计数
 *  - high：标题词 + 可疑 TLD；medium：仅标题词；low：仅可疑 TLD
 */
export function auditSensitiveCandidate(url: string, title: string, opts?: SensitiveWordOptions): SensitiveAuditResult {
    const hit = matchSensitiveHost(url, opts) ?? matchSensitiveTitle(title, opts)
    if (hit) return { tier: 'hit', score: 4, signals: [`词表：${hit.token}`] }

    const host = hostOf(url)
    const tld = host ? AUDIT_SUSPICIOUS_TLDS.find(t => host.endsWith(t)) : undefined
    const titleToken = (title ?? '').toLowerCase()
    const word = titleToken ? AUDIT_TITLE_TOKENS.find(t => titleToken.includes(t)) : undefined

    if (word && tld) {
        return { tier: 'high', score: 3, signals: [`标题：${word}`, `域名后缀：${tld}`] }
    }
    if (word) return { tier: 'medium', score: 2, signals: [`标题：${word}`] }
    if (tld) return { tier: 'low', score: 1, signals: [`域名后缀：${tld}`] }
    return { tier: 'none', score: 0, signals: [] }
}
