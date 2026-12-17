import { usePrivateVisible } from '@/lib/use-private-visible'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { fetchers, loadPrivateVisible, savePrivateVisible, type AdminConfig, type Bookmark } from '@/lib/api'
import { apiStatus, dedupeById, type LibraryStatusFilter } from '@/lib/library-view'
import { trackWebEvent } from '@/lib/analytics'

export const PAGE = 20

interface Scope {
    selected: string
    status: LibraryStatusFilter
    folders: Set<string>
    term: string
}

type Query = Scope & { cfg: AdminConfig; privateVisible: boolean }
type Result = { items: Bookmark[]; total: number; page: number }

// 目录直属书签互斥。按选中顺序拼接，只取落入当前页的窗口，跨目录的偏移按真实总数扣减。
// 已填满后仍查其余目录的 total，每次只需一行，串行避免多选占满连接。
async function readPage(query: Query, page: number, signal: AbortSignal): Promise<Result> {
    const { cfg, term, selected, status, folders } = query
    const offset = (page - 1) * PAGE
    if (term) {
        const { results } = await fetchers.search(cfg, term, undefined, signal)
        const actual = Math.min(page, Math.max(1, Math.ceil(results.length / PAGE)))
        return { items: results.slice((actual - 1) * PAGE, actual * PAGE), total: results.length, page: actual }
    }
    if (status === 'duplicate') return { items: [], total: 0, page: 1 }
    const ids = folders.size >= 2 ? [...folders] : [selected]
    let total = 0
    const items: Bookmark[] = []
    for (const id of ids) {
        signal.throwIfAborted()
        const remaining = PAGE - items.length
        const result = await fetchers.bookmarksPage(cfg, {
            folderId: id === 'all' ? undefined : id,
            status: apiStatus(status),
            offset: Math.max(0, offset - total),
            limit: remaining || 1,
        }, signal)
        if (remaining) items.push(...result.items)
        total += result.total
    }
    const last = Math.max(1, Math.ceil(total / PAGE))
    if (page > last) return readPage(query, last, signal)
    return { items: dedupeById(items), total, page }
}

export function useBookmarkList(cfg: AdminConfig, { selected, folders, status, term }: Scope) {
    const privateVisible = usePrivateVisible()
    const query = useMemo(() => ({ cfg, selected, folders, status, term, privateVisible }),
        [cfg, selected, folders, status, term, privateVisible])
    const [result, setResult] = useState<Result | null>(null)
    const [listError, setListError] = useState<string | null>(null)
    const request = useRef<AbortController | null>(null)
    const pending = useRef<Promise<Result> | null>(null)
    const current = useRef(query)
    const pageRef = useRef(1)

    // 用户动作完成时可能已切换视图。重试、翻页、操作后重查和后台校准都从同一份已提交查询读取。
    const loadPage = useCallback(async (page = pageRef.current, background?: {
        signal?: AbortSignal
        beforeApply: () => void
    }) => {
        if (background) {
            // 首查期间的门铃不能丢。等前台请求落地后再校准，用户已另行翻页则让新请求接管。
            const previous = pending.current
            if (previous) await previous.catch(() => undefined) // 前台请求自行展示失败
            if (background.signal?.aborted || request.current) return
            page = pageRef.current
        }
        request.current?.abort()
        const startedAt = performance.now()
        const controller = new AbortController()
        request.current = controller
        const abort = () => controller.abort()
        background?.signal?.addEventListener('abort', abort)
        if (!background) {
            pageRef.current = page
            setResult(null)
            setListError(null)
        }
        try {
            pending.current = readPage(current.current, page, controller.signal)
            const next = await pending.current
            if (controller.signal.aborted) return
            background?.beforeApply()
            pageRef.current = next.page
            setListError(null)
            setResult(next)
            if (!background) {
                trackWebEvent(
                    current.current.cfg,
                    'operation_finished',
                    {
                        kind: 'library_load',
                        ok: true,
                        durationMs: Math.min(600_000, Math.round(performance.now() - startedAt)),
                    },
                    'web',
                )
            }
        } catch (error) {
            if (controller.signal.aborted) return
            if (background) throw error // D82 保留已有结果，由调度器退避重试
            setListError(String(error instanceof Error ? error.message : error).slice(0, 120))
            trackWebEvent(
                current.current.cfg,
                'operation_finished',
                {
                    kind: 'library_load',
                    ok: false,
                    durationMs: Math.min(600_000, Math.round(performance.now() - startedAt)),
                    errorCode: 'network',
                },
                'web',
            )
        } finally {
            background?.signal?.removeEventListener('abort', abort)
            if (request.current === controller) {
                pending.current = null
                request.current = null
            }
        }
    }, [])

    useLayoutEffect(() => {
        current.current = query
        void loadPage(1)
        return () => request.current?.abort()
    }, [query, loadPage])

    // 按选中时的页复核，避免其他设备移动、转私密或删除后仍沿用过期的 ID。
    const verifySelection = async (pages: Map<string, number>, signal: AbortSignal) => {
        for (const page of new Set(pages.values())) {
            if (signal.aborted || current.current !== query || loadPrivateVisible() !== privateVisible) return false
            const result = await readPage(query, page, signal)
            const visible = new Set(result.items.filter(row => privateVisible || !row.is_private).map(row => row.id))
            for (const [id, source] of pages) {
                if (source === page && !visible.has(id)) return false
            }
        }
        return !signal.aborted && current.current === query
    }

    const togglePrivate = () => {
        savePrivateVisible(!privateVisible)
    }
    return {
        items: result?.items ?? (listError ? [] : null),
        total: result?.total ?? 0,
        page: result?.page ?? pageRef.current,
        listError, privateVisible, togglePrivate, loadPage, query, verifySelection,
    }
}
