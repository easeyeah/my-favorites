import { type OrganizeTaskItemRow, type Store } from '../../db/store'
import { TOPIC_NAME_MAX, CATEGORY_LEVEL_MAX, type ItemPlan } from './plan-contract'
import { VAGUE_TOPICS, VAGUE_CATEGORY, TOPIC_ALIASES } from './plan-data'

export function chunk<T>(list: T[], size: number): T[][] {
    const out: T[][] = []
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
    return out
}

/** 主题/目录名卫生：去路径分隔符与多余空白，限长；空串或含糊名称返回 "" */
export function cleanTopic(raw: unknown): string {
    const s = String(raw ?? '')
        .replace(/[/\\]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, TOPIC_NAME_MAX)
    if (!s || VAGUE_TOPICS.has(s.toLowerCase())) return ''
    return s
}

/** D128：主题/子主题同义归一；只做确定性别名映射，不改写未知名称 */
export function canonicalTopicName(raw: unknown): string {
    const s = cleanTopic(raw)
    if (!s) return ''
    const key = s.toLowerCase().replace(/\s+/g, '')
    return TOPIC_ALIASES[key] ?? s
}

/** 资料分类路径：1–2 级，每级 trim 后 ≤20 字且不含 "/"；含糊名称整条拒绝（不静默截断后误并语义） */
export function cleanCategory(raw: unknown): string | null {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 2) return null
    const levels: string[] = []
    for (const level of raw) {
        const s = String(level ?? '')
            .replace(/[/\\]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
        if (!s || s.length > CATEGORY_LEVEL_MAX || VAGUE_CATEGORY.has(s.toLowerCase())) return null
        levels.push(s)
    }
    return levels.join('/')
}

export function textOf(cache: Record<string, unknown> | undefined): string {
    return typeof cache?.l2_text === 'string' ? cache.l2_text : ''
}

/** 模型输入用网址：只保留主机与路径（不外发查询参数/片段） */
export function safeUrl(url: string): string {
    try {
        const u = new URL(url)
        return `${u.host}${u.pathname}`.slice(0, 160)
    } catch {
        return url.slice(0, 160)
    }
}

export function fail(it: OrganizeTaskItemRow, reason: string, retryable: number): ItemPlan {
    return {
        itemId: it.id,
        bookmarkId: it.bookmark_id,
        decision: 'fail',
        targetKey: null,
        category: null,
        materialType: null,
        reason,
        retryable,
        kind: null,
        evidenceRef: null,
    }
}

export function keep(it: OrganizeTaskItemRow, reason: string): ItemPlan {
    return {
        itemId: it.id,
        bookmarkId: it.bookmark_id,
        decision: 'keep',
        targetKey: null,
        category: null,
        materialType: null,
        reason,
        retryable: 0,
        kind: 'bookmark',
        evidenceRef: null,
    }
}

export function skip(it: OrganizeTaskItemRow, reason: string): ItemPlan {
    return {
        itemId: it.id,
        bookmarkId: it.bookmark_id,
        decision: 'skip',
        targetKey: null,
        category: null,
        materialType: null,
        reason,
        retryable: 0,
        kind: null,
        evidenceRef: null,
    }
}

/** 名称的粗粒度词元：中文取相邻两字，英文/数字取长度 ≥2 的词——只用于模型漏答 place 时的兜底判断 */
export function nameTokens(s: string): Set<string> {
    const out = new Set<string>()
    const cjk = s.replace(/[^\u4e00-\u9fff]/g, '')
    if (cjk.length === 1) out.add(cjk)
    for (let i = 0; i + 1 < cjk.length; i++) out.add(cjk.slice(i, i + 2))
    for (const word of s.toLowerCase().match(/[a-z0-9]+/g) ?? []) if (word.length >= 2) out.add(word)
    return out
}

/** 目录相对被整理目录的路径（显示用：一级 / 二级） */
export function relPathOf(store: Store, folderId: string, rootId: string): string {
    const byId = new Map(store.listFolders().map(f => [f.id, f] as const))
    const names: string[] = []
    const seen = new Set<string>()
    let cur = byId.get(folderId)
    while (cur && !seen.has(cur.id)) {
        seen.add(cur.id)
        names.unshift(cur.name)
        if (cur.id === rootId) break
        cur = cur.parent_id ? byId.get(cur.parent_id) : undefined
    }
    return names.join(' / ')
}

/** 目录显示名（③ 节点装配与 ⑤ 退归复用共用的单点访问器） */
export function folderNameOf(store: Store, id: string): string {
    return store.getFolder(id)?.name ?? ''
}
