/**
 * D137③：收纳盒「最近自动归位」记录 hook（library.tsx 拆分，零行为变更）。
 * D54 归位去向可见：独立分页/加载/错误态；视图切换重置页码，进盒视图才取数。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchers, type AdminConfig, type FolderTreeNode, type InboxPlaced } from '@/lib/api'

export const PLACED_PAGE_SIZE = 10

export function useInboxPlaced(opts: {
    cfg: AdminConfig
    selected: string
    searching: boolean
    inboxNode: FolderTreeNode | undefined
}) {
    const { cfg, selected, searching, inboxNode } = opts
    const [placedRows, setPlacedRows] = useState<InboxPlaced[] | null>(null)
    const [placedPage, setPlacedPage] = useState(1)
    const [placedTotal, setPlacedTotal] = useState(0)
    const [placedLoading, setPlacedLoading] = useState(false)
    const [placedError, setPlacedError] = useState('')
    const placedAbortRef = useRef<AbortController | null>(null)

    const loadPlaced = useCallback(() => {
        placedAbortRef.current?.abort()
        const controller = new AbortController()
        placedAbortRef.current = controller
        setPlacedLoading(true)
        void fetchers
            .inboxItems(cfg, controller.signal, {
                placedLimit: PLACED_PAGE_SIZE,
                placedOffset: (placedPage - 1) * PLACED_PAGE_SIZE,
            })
            .then(r => {
                if (controller.signal.aborted) return
                const total = r.placedTotal ?? r.placed.length
                setPlacedTotal(total)
                const lastPage = Math.max(1, Math.ceil(total / PLACED_PAGE_SIZE))
                if (placedPage > lastPage) {
                    setPlacedPage(lastPage)
                    return
                }
                setPlacedRows(r.placed)
                setPlacedError('')
            })
            .catch(e => {
                if (!controller.signal.aborted)
                    setPlacedError(`归位记录暂时未更新：${e instanceof Error ? e.message : String(e)}`)
            })
            .finally(() => {
                if (placedAbortRef.current === controller) setPlacedLoading(false)
            })
    }, [cfg, placedPage])

    useEffect(() => {
        setPlacedPage(1)
    }, [selected, searching])

    useEffect(() => {
        if (inboxNode && selected === inboxNode.id && !searching) loadPlaced()
        return () => placedAbortRef.current?.abort()
    }, [selected, inboxNode, searching, loadPlaced])

    return { placedRows, placedPage, setPlacedPage, placedTotal, placedLoading, placedError, loadPlaced }
}