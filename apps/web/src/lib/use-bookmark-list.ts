/**
 * D137③：书签列表取数 hook（library.tsx 拆分，零行为变更）。
 * 拥有 items/total/page/listError/privateVisible 与代数守卫 listGenRef；
 * 视图编排（epoch/abort/D82 背景刷新）仍在 Library——取数与编排分离，各自可测。
 */
import { useCallback, useRef, useState } from 'react'
import {
    fetchers,
    loadPrivateVisible,
    savePrivateVisible,
    type AdminConfig,
    type Bookmark,
} from '@/lib/api'
import { apiStatus, type LibraryStatusFilter } from '@/lib/library-view'

export const PAGE = 10

export function useBookmarkList(cfg: AdminConfig) {
    const [items, setItems] = useState<Bookmark[] | null>(null)
    // D135：主列表加载失败不再渲染成「空库」（D62③ 失败可观测）——错误态 + 重试
    const [listError, setListError] = useState<string | null>(null)
    // D136：显示私密开关（X-MF-Private 协议此前无 UI）；api client 每请求读 localStorage，
    // 这里持有 state 仅为触发 D82 viewKey 刷新与按钮态
    const [privateVisible, setPrivateVisible] = useState(() => loadPrivateVisible())
    const [page, setPage] = useState(1)
    const [total, setTotal] = useState(0)
    /** 追加加载代数：晚到旧响应丢弃（多目录并集/搜索共用） */
    const listGenRef = useRef(0)

    const loadPage = useCallback(
        async (view: string | 'all', pageNumber: number, status: LibraryStatusFilter) => {
            const gen = listGenRef.current
            // 晚到旧响应丢弃是安全的：代数递增意味着已有更新的数据落地（不会停在骨架态）
            const staleGen = () => gen !== listGenRef.current
            setItems(null)
            // 「重复」是组视图（DupSection 渲染），不走书签列表
            if (status === 'duplicate') {
                if (staleGen()) return
                listGenRef.current++
                setItems([])
                setTotal(0)
                setPage(1)
                return
            }
            // 「失效」= 确认打不开 + 疑似合并视图，由服务端 status=invalid 一条查询完成。
            const query = {
                folderId: view === 'all' ? undefined : view,
                status: apiStatus(status),
                limit: PAGE,
                offset: (pageNumber - 1) * PAGE,
            }
            const r = await fetchers.bookmarksPage(cfg, query).catch((err: unknown) => {
                if (!staleGen()) {
                    setListError(String(err instanceof Error ? err.message : err).slice(0, 120))
                }
                return null
            })
            if (staleGen()) return
            listGenRef.current++
            if (r === null) {
                // 失败：错误态 + 重试入口，不冒充「空库」
                setItems([])
                setTotal(0)
                setPage(pageNumber)
                return
            }
            setListError(null)
            setItems(r.items)
            setTotal(r.total)
            setPage(pageNumber)
        },
        [cfg],
    )

    const togglePrivate = useCallback(() => {
        const next = !privateVisible
        savePrivateVisible(next)
        setPrivateVisible(next)
    }, [privateVisible])

    return {
        items,
        setItems,
        total,
        setTotal,
        page,
        setPage,
        listError,
        privateVisible,
        togglePrivate,
        loadPage,
        listGenRef,
    }
}