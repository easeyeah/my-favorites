/**
 * D137③：详情面板状态簇 hook（library.tsx 拆分，零行为变更）。
 * 拥有 detail/detailId/快照/编辑草稿/冲突态与 openDetail/closeDetail/startEdit/saveEdit/copyDraft。
 * D82 编排留在 Library：背景批次的详情跟随/存在性订阅经暴露的 setter 写入（setDetail/setDetailId/
 * setEditConflict/setExternalDetail/editBaseRef），阻塞判定读 editing——状态机守卫不被拆散。
 */
import { useEffect, useRef, useState } from 'react'
import { ApiError, apiCall, fetchers, type AdminConfig, type Bookmark, type BookmarkDetail } from '@/lib/api'
import { toast } from '@/components/shared'

export interface DetailEditBase {
    title: string
    url: string
    description: string
}

export function useDetailPanel(cfg: AdminConfig, opts: { onSaved: () => void }) {
    const [detail, setDetail] = useState<BookmarkDetail | null>(null)
    const [detailId, setDetailId] = useState<string | null>(null)
    // 原型 11 详情抽屉：快照版本列表（原型 08：失效≠丢失，「失效→有出路」闭环）
    const [detailSnaps, setDetailSnaps] = useState<Array<{ id: string; created_at: string; size: number }>>([])
    const [detailLoading, setDetailLoading] = useState(false)
    // ---- D52 编辑：详情面板内联编辑表单（D82 草稿保护——外部删除/修改不覆盖输入，冲突显式标记） ----
    const [editing, setEditing] = useState(false)
    const [editForm, setEditForm] = useState({ title: '', url: '', description: '' })
    const [savingEdit, setSavingEdit] = useState(false)
    const editBaseRef = useRef<DetailEditBase | null>(null)
    const [editConflict, setEditConflict] = useState<null | 'deleted' | 'modified'>(null)
    const [externalDetail, setExternalDetail] = useState<BookmarkDetail | null>(null)

    useEffect(() => {
        if (!detailId) {
            setDetailSnaps([])
            return
        }
        fetchers
            .snapshots(cfg, detailId)
            .then(r => setDetailSnaps(r.snapshots))
            .catch(() => setDetailSnaps([]))
    }, [detailId, cfg])

    /** 关闭详情（含编辑态清理——防 editing 残留导致刷新永久阻塞） */
    const closeDetail = () => {
        setDetailId(null)
        setDetail(null)
        setEditing(false)
        setEditConflict(null)
        setExternalDetail(null)
        editBaseRef.current = null
    }

    /** 行内展开详情：再点同一行收起，点其他行切换 */
    const openDetail = async (b: Bookmark) => {
        if (detailId === b.id) {
            closeDetail()
            return
        }
        setDetailId(b.id)
        setDetail(null)
        setEditing(false)
        setEditConflict(null)
        setExternalDetail(null)
        setDetailLoading(true)
        const d = await fetchers.bookmarkDetail(cfg, b.id).catch(() => null)
        setDetail(d)
        setDetailLoading(false)
    }

    const startEdit = (b: { title: string; url_raw: string; description: string | null }) => {
        editBaseRef.current = { title: b.title, url: b.url_raw, description: b.description ?? '' }
        setEditForm({ title: b.title, url: b.url_raw, description: b.description ?? '' })
        setEditConflict(null)
        setExternalDetail(null)
        setEditing(true)
    }

    const copyDraft = () => {
        const text = [editForm.title, editForm.url, editForm.description].filter(Boolean).join('\n')
        void navigator.clipboard?.writeText(text)
        toast.ok('草稿已复制')
    }

    const saveEdit = async () => {
        if (!detail || savingEdit || editConflict === 'deleted') return
        const body: Record<string, unknown> = {}
        const ttl = editForm.title.trim()
        const u = editForm.url.trim()
        if (ttl && ttl !== detail.title) body.title = ttl
        if (u && u !== detail.url_raw) body.url = u
        if (editForm.description !== (detail.description ?? '')) body.description = editForm.description
        if (Object.keys(body).length === 0) {
            setEditing(false)
            return
        }
        setSavingEdit(true)
        try {
            await apiCall(cfg, `/bookmarks/${detail.id}`, { method: 'PATCH', body: JSON.stringify(body) })
            toast.ok('已保存')
            closeDetail()
            opts.onSaved()
        } catch (e) {
            if (e instanceof ApiError && e.status === 404) {
                // 编辑期间被外部删除：保留草稿，标记冲突，阻止无效保存（不得自动重建）
                setEditConflict('deleted')
            } else if (e instanceof ApiError && e.message.includes('duplicate_url')) {
                toast.err('该 URL 与库内其他书签查重冲突（规范化后同一条），可直接打开那条')
            } else if (e instanceof ApiError && e.message.includes('invalid_url')) {
                toast.err('URL 格式不合法')
            } else {
                toast.err(`保存失败：${e instanceof ApiError ? e.message : String(e)}`)
            }
        } finally {
            setSavingEdit(false)
        }
    }

    return {
        detail,
        setDetail,
        detailId,
        setDetailId,
        detailSnaps,
        detailLoading,
        editing,
        setEditing,
        editForm,
        setEditForm,
        savingEdit,
        editBaseRef,
        editConflict,
        setEditConflict,
        externalDetail,
        setExternalDetail,
        closeDetail,
        openDetail,
        startEdit,
        copyDraft,
        saveEdit,
    }
}