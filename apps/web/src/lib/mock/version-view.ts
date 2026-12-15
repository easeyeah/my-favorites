/**
 * D173：演示态版本摘要/详情投影——与服务端 version-view 同契约（私密随 X-MF-Private）。
 * 返工：默认不泄露原始动作数；缺失书签保守隐藏；canRevert 与可见范围对齐。
 */
import type { VersionActionView, VersionDetail, VersionRow, VersionSample } from '../api'
import { db, type MockCtx, type MockVersion } from './db'
import { fname, privateVisibleIn } from './helpers'

const UNDO_HINT = '撤销会恢复这次整理前的位置，保留你之后的手动修改'

function folderPathLabel(folderId: string | null | undefined): string | null {
    if (!folderId) return null
    const parts: string[] = []
    let cur = db.folders.find(f => f.id === folderId)
    const seen = new Set<string>()
    while (cur && !seen.has(cur.id)) {
        seen.add(cur.id)
        parts.unshift(cur.name)
        cur = cur.parent_id ? db.folders.find(f => f.id === cur!.parent_id) : undefined
    }
    return parts.length ? parts.join(' / ') : fname(folderId)
}

function buildActions(v: MockVersion, includePrivate: boolean): {
    actions: VersionActionView[]
    hasHidden: boolean
} {
    const out: VersionActionView[] = []
    let hasHidden = false
    const push = (view: VersionActionView, sensitive: boolean) => {
        if (sensitive && !includePrivate) {
            hasHidden = true
            return
        }
        if (!sensitive && !includePrivate) {
            /* public ok */
        }
        out.push({ ...view, index: out.length })
    }

    for (const m of v.moves ?? []) {
        const b = db.bookmarks.find(x => x.id === m.id)
        const missing = !b
        const priv = v.privateTarget !== undefined || b?.is_private === 1
        if (missing || priv) hasHidden = true
        if ((missing || priv) && !includePrivate) continue
        push(
            {
                index: 0,
                type: v.privateTarget === undefined ? 'move' : 'markPrivate',
                op: v.privateTarget === undefined ? '移动' : v.privateTarget ? '标记私密' : '取消私密',
                title: missing ? null : (b?.title ?? null),
                fromLabel: missing ? null : folderPathLabel(m.from),
                toLabel: missing ? null : folderPathLabel(m.to ?? b?.folder_id),
                reason: missing || v.privateTarget !== undefined ? null : '演示：页面内容与目标目录主题匹配',
                reasonMissing: !missing && v.privateTarget !== undefined,
                pathSource: missing ? 'unavailable' : 'recorded',
                hidden: false,
                unavailable: missing,
                bookmarkId: m.id,
            },
            missing || priv,
        )
    }
    for (const id of v.convertIds ?? []) {
        const b = db.bookmarks.find(x => x.id === id)
        const missing = !b
        const priv = b?.is_private === 1
        if (missing || priv) hasHidden = true
        if ((missing || priv) && !includePrivate) continue
        push(
            {
                index: 0,
                type: 'convertToMaterial',
                op: '转入资料库',
                title: missing ? null : (b?.title ?? null),
                fromLabel: missing ? null : folderPathLabel(b?.folder_id),
                toLabel: missing ? null : '资料库',
                reason: missing ? null : '演示：正文适合沉淀为资料',
                reasonMissing: missing,
                pathSource: missing ? 'unavailable' : 'recorded',
                hidden: false,
                unavailable: missing,
                bookmarkId: id,
            },
            missing || priv,
        )
    }
    // 无明细的演示版本：用 actionCount 合成可见占位（不含私密泄露）
    if (out.length === 0 && v.actionCount > 0 && (v.moves?.length ?? 0) === 0 && (v.convertIds?.length ?? 0) === 0) {
        const seedTitle =
            v.id === 'ver-e5f6a7b8'
                ? 'React 官方文档'
                : v.id === 'ver-a1b2c3d4'
                  ? '示例站点'
                  : null
        for (let i = 0; i < v.actionCount; i++) {
            out.push({
                index: i,
                type: 'move',
                op: '移动',
                title: i === 0 && seedTitle ? seedTitle : `变更 ${i + 1}`,
                fromLabel: i === 0 ? '📥 收纳盒' : '未整理',
                toLabel: v.kind?.includes('开发') ? '开发工具 / 前端' : '开发工具',
                reason: i === 0 ? '页面内容与前端开发主题匹配' : null,
                reasonMissing: i !== 0,
                pathSource: 'recorded',
                hidden: false,
                unavailable: false,
                bookmarkId: null,
            })
        }
    }
    return { actions: out, hasHidden }
}

function sampleOf(a: VersionActionView): VersionSample {
    return {
        title: a.unavailable ? null : a.title,
        fromLabel: a.fromLabel,
        toLabel: a.toLabel,
        reason: a.reason,
        reasonMissing: a.reasonMissing,
        op: a.op,
    }
}

function headline(v: MockVersion, visibleCount: number, sample: VersionActionView | null): string {
    if (sample?.type === 'markPrivate') return `${sample.op}，${visibleCount} 项`
    if (v.headline) return v.headline.replace(/\d+/, String(visibleCount))
    if (v.label === 'material_convert') {
        return v.kind === 'undo' ? `重新收入资料库，${visibleCount} 项` : `自动收入资料库，${visibleCount} 项`
    }
    if (typeof v.kind === 'string' && v.kind.includes('重分类')) {
        return `「开发工具」重分类，${visibleCount} 项变更`
    }
    if (v.kind === 'undo') return `撤销操作，${visibleCount} 项变更`
    if (sample?.toLabel?.includes('开发工具')) return `「开发工具」重分类，${visibleCount} 项变更`
    return `${v.kind || '自动整理'}，${visibleCount} 项变更`
}

function sanitizeLabel(label: string | null | undefined, visibleCount: number): string | null {
    if (!label) return null
    if (label.startsWith('批量移动')) return `批量移动 ${visibleCount} 条`
    return label
}

export function projectMockVersionSummary(v: MockVersion, ctx: MockCtx): VersionRow {
    const includePrivate = privateVisibleIn(ctx)
    const { actions, hasHidden } = buildActions(v, includePrivate)
    const first = actions[0] ?? null
    const canRevert = v.reverted === 0 && (includePrivate || !hasHidden)
    return {
        id: v.id,
        session_id: v.session_id,
        kind: v.kind,
        reverted: v.reverted,
        created_at: v.created_at,
        actionCount: actions.length,
        label: sanitizeLabel(v.label, actions.length),
        task_id: v.task_id ?? null,
        task_batch: v.task_batch ?? null,
        visibleActionCount: actions.length,
        headline: headline(v, actions.length, first),
        sample: first ? sampleOf(first) : null,
        canRevert,
        revertBlockedReason: !canRevert && v.reverted === 0 ? 'private_scope_required' : null,
    }
}

export function projectMockVersionDetail(
    v: MockVersion,
    ctx: MockCtx,
    limit: number,
    offset: number,
): VersionDetail {
    const includePrivate = privateVisibleIn(ctx)
    const { actions: all, hasHidden } = buildActions(v, includePrivate)
    const first = all[0] ?? null
    const slice = all.slice(offset, offset + limit)
    const canRevert = v.reverted === 0 && (includePrivate || !hasHidden)
    return {
        id: v.id,
        kind: v.kind,
        label: sanitizeLabel(v.label, all.length),
        task_id: v.task_id ?? null,
        task_batch: v.task_batch ?? null,
        reverted: v.reverted,
        created_at: v.created_at,
        canRevert,
        revertBlockedReason: !canRevert && v.reverted === 0 ? 'private_scope_required' : null,
        actionCount: all.length,
        visibleTotal: all.length,
        headline: headline(v, all.length, first),
        undoHint: UNDO_HINT,
        actions: slice,
        limit,
        offset,
    }
}
