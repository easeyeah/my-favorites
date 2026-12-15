import { isSensitiveHost, PRIVATE_FOLDER_NAME } from '@mf/shared'
import { type MockVersion, type DemoBookmark, g, db, nid, now, type MockCtx } from '../db'
import { fname, applyMoves, addVersion, dupSuggestions, subtreeIds, privateVisibleIn } from '../helpers'
import { projectMockVersionDetail, projectMockVersionSummary } from '../version-view'

export function handleOrganize(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    if (method === 'GET' && path === '/organize/versions') {
        const limit = Math.min(200, Math.max(1, Math.trunc(Number(ctx.query.get('limit')) || 50)))
        const offset = Math.max(0, Math.trunc(Number(ctx.query.get('offset')) || 0))
        const slice = db.versions.slice(offset, offset + limit)
        return {
            versions: slice.map(v => projectMockVersionSummary(v, ctx)),
            total: db.versions.length,
        }
    }

    // D173：版本详情分页（与真实 GET /organize/versions/:id 同契约）
    if (method === 'GET' && seg[0] === 'organize' && seg[1] === 'versions' && seg.length === 3) {
        const v = db.versions.find(x => x.id === seg[2])
        if (!v) return { error: 'version_not_found' }
        const limit = Math.min(50, Math.max(1, Math.trunc(Number(ctx.query.get('limit')) || 10)))
        const offset = Math.max(0, Math.trunc(Number(ctx.query.get('offset')) || 0))
        return projectMockVersionDetail(v, ctx, limit, offset)
    }

    // D89 目录级重新整理（演示态）：子树内前 3 条归入该目录下的「AI 精选」子目录
    if (method === 'POST' && path === '/organize/folder') {
        const body = (ctx.body ?? {}) as { folderId?: string; includeSubfolders?: boolean }
        const root = db.folders.find(f => f.id === body.folderId)
        if (!root) return { error: 'folder_not_found' }
        const ids = body.includeSubfolders === false ? new Set([root.id]) : subtreeIds(root.id)
        const marks = db.bookmarks.filter(b => ids.has(b.folder_id) && b.status !== 'dead' && b.is_private !== 1)
        const subName = 'AI 精选'
        const createdFolders: string[] = []
        let sub = db.folders.find(f => f.parent_id === root.id && f.name === subName)
        if (!sub) {
            sub = { id: nid('f'), name: subName, parent_id: root.id, is_system_inbox: 0 }
            db.folders.push(sub)
            createdFolders.push(sub.id)
        }
        const moved = marks.slice(0, 3)
        const version =
            moved.length > 0
                ? applyMoves(
                      moved.map(b => ({ id: b.id, to: sub!.id })),
                      `整理目录「${root.name}」`,
                      createdFolders,
                  )
                : null
        return {
            sessionId: nid('ses'),
            status: moved.length > 0 ? 'applied' : 'answered',
            answer:
                moved.length > 0
                    ? `目录「${root.name}」及其子目录共扫描 ${marks.length} 条，已直接归位 ${moved.length} 项变更（版本历史可撤销）。`
                    : `目录「${root.name}」共扫描 ${marks.length} 条，分类结果与现有目录一致，无需挪动。`,
            actions: moved.map(b => ({
                type: 'move',
                bookmarkTitle: b.title,
                fromFolder: fname(b.folder_id),
                toFolder: subName,
            })),
            versionId: version?.id,
            applied: moved.length,
        }
    }

    if (method === 'POST' && path === '/organize/sessions') {
        // D27 act + undo：一次调用 = 计划 + 直接生效；actions 只作事后只读明细
        const msg = String((ctx.body as { message?: string })?.message ?? '')
        const id = nid('ses')
        if (/合并|重复/.test(msg)) {
            const sugg = dupSuggestions()
            if (sugg.length === 0) {
                return {
                    sessionId: id,
                    status: 'answered',
                    answer: '扫了一遍全库，没有发现重复书签，这一步可以跳过 ✅',
                    actions: null,
                }
            }
            const dupes = sugg.flatMap(g => g.dupes)
            db.bookmarks = db.bookmarks.filter(b => !dupes.includes(b.id))
            addVersion('合并重复', dupes.length)
            return {
                sessionId: id,
                status: 'applied',
                answer: `发现 ${sugg.length} 组重复书签（同域名同标题 / 规范 URL 撞车）。已合并：每组保留最早收藏的一条，其余直接移除——7 天内可在版本历史一键恢复。`,
                actions: sugg.map(g => ({ type: 'merge', bookmarkTitle: g.title, mergeFrom: g.dupes })),
                versionId: db.versions[0]!.id,
                applied: dupes.length,
            }
        }
        if (/归档|arch/i.test(msg)) {
            // 红线③：归档/删除类永不自动执行——只出建议清单（answered，无版本）
            const candidates = [...db.bookmarks]
                .filter(b => b.status === 'normal')
                .sort((a, b) => a.added_at.localeCompare(b.added_at))
                .slice(0, 4)
            return {
                sessionId: id,
                status: 'answered',
                answer: `找出 ${candidates.length} 条归档候选（收藏较早且近期未访问）。清单仅供参考，是否归档由你决定——归档/删除类永不自动执行。`,
                actions: candidates.map(b => ({
                    type: 'archive',
                    bookmarkTitle: b.title,
                    fromFolder: db.folders.find(f => f.id === b.folder_id)?.name ?? '未整理',
                })),
            }
        }
        if (/撤销|回滚/.test(msg)) {
            return {
                sessionId: id,
                status: 'answered',
                answer: '撤销请直接用右侧「版本历史」里的回滚按钮——回滚 = 逆放 diff 生成新版本，历史永不删除。',
                actions: null,
            }
        }
        // 整理全部书签已改走整理任务（D110，mock-organize-task.ts）；本接口在演示态只剩「合并重复」与说明性回答
        return {
            sessionId: id,
            status: 'answered',
            answer: '演示态支持：合并重复、归档建议与撤销说明。整理请用目录右键「整理此目录」或目录树底部的「整理全部书签」。',
            actions: null,
        }
    }

    // D43 敏感内容旁路功能点：词表命中且未标私密 → 标私密 + 移入「私人收藏」（幂等，撤销走通用 rollback）
    if (method === 'POST' && path === '/tidy/sensitive') {
        const hits = db.bookmarks.filter(b => b.is_private !== 1 && isSensitiveHost(b.url_canonical))
        if (hits.length === 0) {
            return { scanned: db.bookmarks.length, marked: 0, versionId: null, folderName: PRIVATE_FOLDER_NAME }
        }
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
            kind: '敏感内容旁路',
            reverted: 0,
            created_at: now(),
            actionCount: moves.length + createdFolders.length,
            moves,
            createdFolders,
            privateTarget: 1,
        }
        db.versions.unshift(v)
        return { scanned: db.bookmarks.length, marked: hits.length, versionId: v.id, folderName: PRIVATE_FOLDER_NAME }
    }

    if (method === 'POST' && seg[0] === 'organize' && seg[1] === 'rollback' && seg.length === 3) {
        const v = db.versions.find(x => x.id === seg[2])
        if (!v) return undefined
        // D173：与服务端同口径——默认范围含隐藏动作时拒绝，零副作用
        if (!privateVisibleIn(ctx)) {
            const sensitive =
                v.privateTarget !== undefined ||
                (v.moves ?? []).some(m => {
                    const b = db.bookmarks.find(x => x.id === m.id)
                    return !b || b.is_private === 1
                }) ||
                (v.convertIds ?? []).some(id => {
                    const b = db.bookmarks.find(x => x.id === id)
                    return !b || b.is_private === 1
                })
            if (sensitive) {
                return {
                    error: 'private_scope_required',
                    hint: '此次变更含私密或已删除条目，请先开启「显示私密」核对完整范围后再撤销',
                }
            }
        }
        let n = 0
        if (v.privateTarget !== undefined) {
            if (v.reverted) return { error: 'version_not_found_or_reverted' }
            const target = v.privateTarget === 1 ? 0 : 1
            const moves = []
            for (const mv of v.moves ?? []) {
                const b = db.bookmarks.find(x => x.id === mv.id)
                if (!b || b.is_private !== v.privateTarget) continue
                const from = b.folder_id
                b.is_private = target
                if (db.folders.some(f => f.id === mv.from)) b.folder_id = mv.from
                moves.push({ id: b.id, from, to: b.folder_id })
            }
            v.reverted = 1
            for (const fid of v.createdFolders ?? []) {
                if (!db.bookmarks.some(b => b.folder_id === fid)) db.folders = db.folders.filter(f => f.id !== fid)
            }
            const undoVersionId = nid('ver')
            db.versions.unshift({
                id: undoVersionId, session_id: null, kind: 'undo', created_at: now(),
                reverted: 0, actionCount: moves.length, moves, privateTarget: target,
            })
            return { reversed: moves.length, undoVersionId }
        }
        // D91：转资料批次的撤销 = 恢复书签（资料保留）
        for (const id of v.convertIds ?? []) {
            const b = db.bookmarks.find(x => x.id === id) as DemoBookmark | undefined
            const m = db.materials.find(x => x.bookmark_id === id)
            if (b?.materialized) {
                b.materialized = false
                if (m) m.materialized = 0
                n++
            }
        }
        for (const mv of v.moves ?? []) {
            const b = db.bookmarks.find(x => x.id === mv.id)
            if (b) {
                b.folder_id = mv.from
                n++
            }
        }
        // createFolder 的逆操作（逆放序：书签已先移回，目录空则删；用户另投了书签进去则保留）
        for (const fid of v.createdFolders ?? []) {
            if (!db.bookmarks.some(b => b.folder_id === fid)) {
                db.folders = db.folders.filter(f => f.id !== fid)
                n++
            }
        }
        v.reverted = n || v.actionCount
        addVersion(`回滚 · ${v.kind}`, v.reverted)
        return { reversed: v.reverted }
    }
    return undefined
}
