import {
    auditSensitiveCandidate,
    normalizeSensitiveWord,
    PRIVATE_FOLDER_NAME,
    SEMANTIC_MARGIN_THRESHOLD,
    SEMANTIC_MIN_SIM,
    SENSITIVE_BUILTIN_COUNT,
    SENSITIVE_BUILTIN_RULES,
} from '@mf/shared'
import { type MockVersion, type DemoBookmark, db, nid, now, type MockCtx } from '../db'

export function handleSensitive(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    // ---------- D123 敏感内容治理（词表 / 体检 / 一键标私密 / 忽略） ----------
    if (method === 'GET' && path === '/sensitive/words') {
        return {
            words: db.sensitiveWords.map((pattern, i) => ({ id: `sw-${i}`, pattern, created_at: now() })),
            builtinCount: SENSITIVE_BUILTIN_COUNT,
            builtinRules: SENSITIVE_BUILTIN_RULES,
        }
    }

    if (method === 'POST' && path === '/sensitive/words') {
        const pattern = normalizeSensitiveWord(String((ctx.body as { pattern?: string } | undefined)?.pattern ?? ''))
        if (!pattern) return { error: 'invalid_pattern' }
        const created = !db.sensitiveWords.includes(pattern)
        if (created) db.sensitiveWords.push(pattern)
        return { id: `sw-${db.sensitiveWords.indexOf(pattern)}`, pattern, created }
    }

    if (method === 'DELETE' && seg[0] === 'sensitive' && seg[1] === 'words' && seg.length === 3) {
        const idx = Number((seg[2] ?? '').replace(/^sw-/, ''))
        if (Number.isInteger(idx) && db.sensitiveWords[idx]) db.sensitiveWords.splice(idx, 1)
        return { ok: true }
    }

    if (method === 'GET' && path === '/sensitive/audit') {
        const words = db.sensitiveWords
        const inboxIds = new Set(db.folders.filter(f => f.is_system_inbox === 1).map(f => f.id))
        const folderName = (id: string) => db.folders.find(f => f.id === id)?.name ?? ''
        const counts = { hit: 0, high: 0, medium: 0, low: 0 }
        const live = db.bookmarks.filter(
            b =>
                b.is_private !== 1 &&
                b.status !== 'archived' &&
                !(b as DemoBookmark).materialized &&
                !inboxIds.has(b.folder_id) &&
                !db.sensitiveIgnores.includes(b.id),
        )
        const candidates = live
            .map(b => {
                const audit = auditSensitiveCandidate(b.url_canonical, b.title, { words })
                return { b, audit }
            })
            .filter(({ audit }) => audit.tier !== 'none')
            .map(({ b, audit }) => {
                counts[audit.tier as 'hit' | 'high' | 'medium' | 'low'] += 1
                return {
                    bookmarkId: b.id,
                    title: b.title,
                    url: b.url_canonical,
                    folderId: b.folder_id,
                    folderName: folderName(b.folder_id),
                    tier: audit.tier,
                    score: audit.score,
                    signals: audit.signals,
                    inRejectCache: false,
                }
            })
            .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'zh'))
        return {
            scanned: db.bookmarks.length,
            counts,
            candidates,
            // D124 语义闸：演示库没有向量，如实返回不可用（真实形态由服务端读 bookmark_embedding）
            ...(rawPath.includes('semantic=1')
                ? {
                      semantic: {
                          layer: {
                              available: false,
                              reason: 'no_vectors' as const,
                              threshold: SEMANTIC_MARGIN_THRESHOLD,
                              minSim: SEMANTIC_MIN_SIM,
                              sensitiveCount: 0,
                              normalCount: 0,
                              embedded: 0,
                              eligible: live.length,
                          },
                          judged: 0,
                          flagged: 0,
                      },
                  }
                : {}),
        }
    }

    if (method === 'POST' && path === '/sensitive/audit/mark') {
        const ids = new Set((ctx.body as { bookmarkIds?: string[] } | undefined)?.bookmarkIds ?? [])
        const hits = db.bookmarks.filter(b => ids.has(b.id) && b.is_private !== 1)
        if (hits.length === 0) return { marked: 0, versionId: null, folderName: PRIVATE_FOLDER_NAME }
        let pf = db.folders.find(f => f.name === PRIVATE_FOLDER_NAME)
        const createdFolders: string[] = []
        if (!pf) {
            pf = { id: nid('f'), name: PRIVATE_FOLDER_NAME, parent_id: null, is_system_inbox: 0 }
            db.folders.push(pf)
            createdFolders.push(pf.id)
        }
        const pfId = pf.id
        const moves = hits.map(b => {
            const from = b.folder_id
            b.is_private = 1
            b.folder_id = pfId
            return { id: b.id, from, to: pfId }
        })
        const v: MockVersion = {
            id: nid('ver'),
            session_id: null,
            kind: '隐私体检标私密',
            reverted: 0,
            created_at: now(),
            actionCount: moves.length + createdFolders.length,
            moves,
            createdFolders,
            privateTarget: 1,
        }
        db.versions.unshift(v)
        return { marked: hits.length, versionId: v.id, folderName: PRIVATE_FOLDER_NAME }
    }

    if (method === 'POST' && path === '/sensitive/audit/ignore') {
        const ids = (ctx.body as { bookmarkIds?: string[] } | undefined)?.bookmarkIds ?? []
        for (const id of ids) if (!db.sensitiveIgnores.includes(id)) db.sensitiveIgnores.push(id)
        return { ignored: ids.length }
    }
    return undefined
}
