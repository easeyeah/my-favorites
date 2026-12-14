/**
 * D170：「将公开 N 项」预览 hook——防抖 / 同键不重取 / 过期响应丢弃 / 失败如实。
 * 网络用桩（手动兑现的 Promise）、定时器冻结：次序完全确定，不依赖演示后端的拟真延迟。
 * 回归锁：详情回填带来的「同键新对象」落在防抖窗口内时，请求必须照样发出（曾永远停在「统计中」）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { defaultNavScope, type NavScopeForm } from './nav-config'
import { SCOPE_PREVIEW_DEBOUNCE_MS, useNavScopePreview } from './nav-scope-preview'

const apiCall = vi.fn()
vi.mock('./api', async importOriginal => ({
    ...(await importOriginal<typeof import('./api')>()),
    apiCall: (...args: unknown[]) => apiCall(...args),
}))

const cfg = { serverUrl: 'http://localhost:3000', token: 't' }
const all = (ids: string[] = []): NavScopeForm => ({ mode: 'all', folderIds: new Set(), excludeFolderIds: new Set(ids) })
const stats = (itemCount: number) => ({ itemCount, groupCount: 1, sensitiveCount: 0 })

/** 每次调用留下一个可手动兑现的 Promise */
function deferredApi() {
    const pending: Array<{ body: { scopeMode: string; excludeFolderIds?: string[]; folderIds?: string[] }; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = []
    apiCall.mockImplementation((_cfg: unknown, path: string, init: { body: string }) => {
        expect(path).toBe('/nav/scope/preview')
        return new Promise((resolve, reject) => {
            pending.push({ body: JSON.parse(init.body), resolve, reject })
        })
    })
    return pending
}

const advance = async (ms: number) => {
    await act(async () => {
        vi.advanceTimersByTime(ms)
    })
}

beforeEach(() => {
    vi.useFakeTimers()
    apiCall.mockReset()
})
afterEach(() => {
    vi.useRealTimers()
})

describe('useNavScopePreview：范围预览（D170）', () => {
    it('挂载后先统计中，防抖到点才发一次请求，回来后是结果', async () => {
        const pending = deferredApi()
        const { result } = renderHook(() => useNavScopePreview(all(), cfg))
        expect(result.current).toBe('loading')
        expect(apiCall).not.toHaveBeenCalled()

        await advance(SCOPE_PREVIEW_DEBOUNCE_MS - 1)
        expect(apiCall).not.toHaveBeenCalled()
        await advance(1)
        expect(pending).toHaveLength(1)
        expect(pending[0]!.body).toEqual({ scopeMode: 'all', excludeFolderIds: [] })
        expect(result.current).toBe('loading')

        await act(async () => {
            pending[0]!.resolve(stats(12))
        })
        expect(result.current).toEqual(stats(12))
    })

    it('回归：同一个范围换了对象（详情回填）且落在防抖窗口内 → 定时器被清掉后必须重排，请求照样发出', async () => {
        const pending = deferredApi()
        const { result, rerender } = renderHook(({ scope }: { scope: NavScopeForm }) => useNavScopePreview(scope, cfg), {
            initialProps: { scope: all() },
        })
        await advance(100)
        // 站点详情在防抖到点前返回：applySnapshot 给出一个同键的新对象
        rerender({ scope: all() })
        await advance(SCOPE_PREVIEW_DEBOUNCE_MS + 1)
        // 旧实现在这里一次请求都没有：定时器被清、「范围没变」直接返回 → 永远停在统计中
        expect(pending).toHaveLength(1)
        await act(async () => {
            pending[0]!.resolve(stats(7))
        })
        expect(result.current).toEqual(stats(7))
    })

    it('请求已发出后，同键的新对象（保存后的快照对齐）不重取，结果原地保留', async () => {
        const pending = deferredApi()
        const { result, rerender } = renderHook(({ scope }: { scope: NavScopeForm }) => useNavScopePreview(scope, cfg), {
            initialProps: { scope: all(['a']) },
        })
        await advance(SCOPE_PREVIEW_DEBOUNCE_MS)
        await act(async () => {
            pending[0]!.resolve(stats(5))
        })
        expect(result.current).toEqual(stats(5))

        rerender({ scope: all(['a']) })
        await advance(SCOPE_PREVIEW_DEBOUNCE_MS * 2)
        expect(apiCall).toHaveBeenCalledTimes(1)
        expect(result.current).toEqual(stats(5))
    })

    it('防抖窗口内连续变化只发最后一次，请求体是最终范围；过期响应丢弃', async () => {
        const pending = deferredApi()
        const { result, rerender } = renderHook(({ scope }: { scope: NavScopeForm }) => useNavScopePreview(scope, cfg), {
            initialProps: { scope: all() },
        })
        await advance(100)
        rerender({ scope: all(['a']) })
        await advance(100)
        rerender({ scope: all(['a', 'b']) })
        await advance(SCOPE_PREVIEW_DEBOUNCE_MS + 1)
        expect(pending).toHaveLength(1)
        expect(pending[0]!.body).toEqual({ scopeMode: 'all', excludeFolderIds: ['a', 'b'] })

        // 范围又变、新请求在途时，旧请求的迟到响应不得覆盖
        rerender({ scope: all(['c']) })
        await advance(SCOPE_PREVIEW_DEBOUNCE_MS + 1)
        expect(pending).toHaveLength(2)
        await act(async () => {
            pending[0]!.resolve(stats(99))
        })
        expect(result.current).toBe('loading')
        await act(async () => {
            pending[1]!.resolve(stats(3))
        })
        expect(result.current).toEqual(stats(3))
    })

    it('旧范围在途的迟到响应不漏进新范围：新范围还在防抖窗口内时保持统计中，等自己的结果', async () => {
        const pending = deferredApi()
        const { result, rerender } = renderHook(({ scope }: { scope: NavScopeForm }) => useNavScopePreview(scope, cfg), {
            initialProps: { scope: all() },
        })
        await advance(SCOPE_PREVIEW_DEBOUNCE_MS)
        expect(pending).toHaveLength(1)

        // 切到新范围：请求还没发出（防抖中），旧范围的响应这时才到
        rerender({ scope: all(['a']) })
        await act(async () => {
            pending[0]!.resolve(stats(99))
        })
        expect(result.current).toBe('loading')

        await advance(SCOPE_PREVIEW_DEBOUNCE_MS)
        expect(pending).toHaveLength(2)
        await act(async () => {
            pending[1]!.resolve(stats(4))
        })
        expect(result.current).toEqual(stats(4))
    })

    it('切走再切回（防抖窗口内）：已出过结果的范围重新取数，不停在统计中', async () => {
        const pending = deferredApi()
        const { result, rerender } = renderHook(({ scope }: { scope: NavScopeForm }) => useNavScopePreview(scope, cfg), {
            initialProps: { scope: all() },
        })
        await advance(SCOPE_PREVIEW_DEBOUNCE_MS)
        await act(async () => {
            pending[0]!.resolve(stats(5))
        })
        expect(result.current).toEqual(stats(5))

        rerender({ scope: all(['a']) })
        expect(result.current).toBe('loading')
        rerender({ scope: all() })
        await advance(SCOPE_PREVIEW_DEBOUNCE_MS)
        expect(pending).toHaveLength(2)
        await act(async () => {
            pending[1]!.resolve(stats(5))
        })
        expect(result.current).toEqual(stats(5))
    })

    it('指定目录模式请求体带 folderIds；请求失败如实返回 error（不冒充 0），下次范围变化会重试', async () => {
        const pending = deferredApi()
        const custom = (ids: string[]): NavScopeForm => ({ mode: 'custom', folderIds: new Set(ids), excludeFolderIds: new Set() })
        const { result, rerender } = renderHook(({ scope }: { scope: NavScopeForm }) => useNavScopePreview(scope, cfg), {
            initialProps: { scope: custom(['x']) },
        })
        await advance(SCOPE_PREVIEW_DEBOUNCE_MS)
        expect(pending[0]!.body).toEqual({ scopeMode: 'custom', folderIds: ['x'] })
        await act(async () => {
            pending[0]!.reject(new Error('boom'))
        })
        expect(result.current).toBe('error')

        rerender({ scope: custom(['x', 'y']) })
        expect(result.current).toBe('loading')
        await advance(SCOPE_PREVIEW_DEBOUNCE_MS)
        expect(pending).toHaveLength(2)
    })

    it('缺省范围（没有站点）= 全部目录、无排除', async () => {
        const pending = deferredApi()
        renderHook(() => useNavScopePreview(defaultNavScope(), cfg))
        await advance(SCOPE_PREVIEW_DEBOUNCE_MS)
        expect(pending[0]!.body).toEqual({ scopeMode: 'all', excludeFolderIds: [] })
    })
})
