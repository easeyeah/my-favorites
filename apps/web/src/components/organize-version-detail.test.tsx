/**
 * D173：版本详情弹窗竞态与私密显隐——旧请求晚到不得覆盖新版本；关私密后敏感内容消失。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { OrganizeVersionDetailDialog } from './organize-version-detail'
import { ShellContext } from '@/components/layout'
import { loadModules } from '@/lib/modules'
import type { AdminConfig, VersionDetail, VersionRow } from '@/lib/api'

if (!window.matchMedia) {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
    }))
}
if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    } as unknown as typeof ResizeObserver
}

const cfg: AdminConfig = { serverUrl: 'http://localhost:3000', token: 't' }

const baseVersion = (id: string, title: string): VersionRow => ({
    id,
    session_id: null,
    kind: 'apply',
    reverted: 0,
    created_at: new Date().toISOString(),
    actionCount: 1,
    visibleActionCount: 1,
    headline: `${title} · 1 项变更`,
    sample: {
        title,
        fromLabel: '收纳盒',
        toLabel: '开发工具',
        reason: '匹配',
        reasonMissing: false,
        op: '移动',
    },
    canRevert: true,
})

function detailFor(id: string, title: string, privateTitle?: string): VersionDetail {
    const actions = [
        {
            index: 0,
            type: 'move',
            op: '移动',
            title,
            fromLabel: '收纳盒',
            toLabel: '开发工具',
            reason: '匹配',
            reasonMissing: false,
            pathSource: 'recorded' as const,
            hidden: false,
            unavailable: false,
            bookmarkId: 'b1',
        },
    ]
    if (privateTitle) {
        actions.push({
            index: 1,
            type: 'move',
            op: '移动',
            title: privateTitle,
            fromLabel: '收纳盒',
            toLabel: '私人收藏',
            reason: '敏感',
            reasonMissing: false,
            pathSource: 'recorded',
            hidden: false,
            unavailable: false,
            bookmarkId: 'b-secret',
        })
    }
    return {
        id,
        kind: 'apply',
        label: null,
        task_id: null,
        task_batch: null,
        reverted: 0,
        created_at: new Date().toISOString(),
        canRevert: true,
        visibleTotal: actions.length,
        headline: `「开发工具」重分类，${actions.length} 项变更`,
        undoHint: '撤销会恢复这次整理前的位置，保留你之后的手动修改',
        actions,
        limit: 10,
        offset: 0,
    }
}

const versionDetail = vi.fn()
vi.mock('@/lib/api', async () => {
    const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
    return {
        ...actual,
        fetchers: {
            ...actual.fetchers,
            versionDetail: (...args: unknown[]) => versionDetail(...args),
        },
        loadPrivateVisible: () => (globalThis as { __mfPrivate?: boolean }).__mfPrivate === true,
        apiCall: vi.fn(),
    }
})

function renderDialog(version: VersionRow | null, open = true) {
    return render(
        <ShellContext.Provider
            value={{
                cfg,
                setCfg: () => {},
                serverInfo: { ok: true, form: 'demo', version: '0.3.2-mock', deployMode: 'unified', registrationOpen: true },
                currentUser: null,
                connected: true,
                badges: { inbox: 0 },
                refreshBadges: () => {},
                modules: loadModules(),
                setModules: () => {},
            }}
        >
            <OrganizeVersionDetailDialog version={version} open={open} onOpenChange={() => {}} />
        </ShellContext.Provider>,
    )
}

describe('OrganizeVersionDetailDialog（D173）', () => {
    beforeEach(() => {
        versionDetail.mockReset()
        ;(globalThis as { __mfPrivate?: boolean }).__mfPrivate = false
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it('连续打开不同版本：旧请求晚到不覆盖新版本', async () => {
        let resolveA: (v: VersionDetail) => void = () => {}
        const pendingA = new Promise<VersionDetail>(r => {
            resolveA = r
        })
        versionDetail.mockImplementation((_cfg: AdminConfig, id: string) => {
            if (id === 'ver-a') return pendingA
            return Promise.resolve(detailFor('ver-b', '版本 B 书签'))
        })

        const { rerender } = renderDialog(baseVersion('ver-a', '版本 A 书签'))
        await waitFor(() => expect(versionDetail).toHaveBeenCalled())

        rerender(
            <ShellContext.Provider
                value={{
                    cfg,
                    setCfg: () => {},
                    serverInfo: {
                        ok: true,
                        form: 'demo',
                        version: '0.3.2-mock',
                        deployMode: 'unified',
                        registrationOpen: true,
                    },
                    currentUser: null,
                    connected: true,
                    badges: { inbox: 0 },
                    refreshBadges: () => {},
                    modules: loadModules(),
                    setModules: () => {},
                }}
            >
                <OrganizeVersionDetailDialog
                    version={baseVersion('ver-b', '版本 B 书签')}
                    open
                    onOpenChange={() => {}}
                />
            </ShellContext.Provider>,
        )

        await waitFor(() => expect(screen.getByText('版本 B 书签')).toBeTruthy())

        await act(async () => {
            resolveA(detailFor('ver-a', '版本 A 书签'))
        })
        // 晚到的 A 不得盖住 B
        expect(screen.queryByText('版本 A 书签')).toBeNull()
        expect(screen.getByText('版本 B 书签')).toBeTruthy()
    })

    it('关闭私密显示后立刻清空敏感标题，不等待慢请求', async () => {
        let resolvePublic: (v: VersionDetail) => void = () => {}
        const pendingPublic = new Promise<VersionDetail>(r => {
            resolvePublic = r
        })
        versionDetail.mockImplementation(() => {
            const includePrivate = (globalThis as { __mfPrivate?: boolean }).__mfPrivate === true
            if (includePrivate) return Promise.resolve(detailFor('ver-p', '公开书签', '私密日记'))
            return pendingPublic
        })

        ;(globalThis as { __mfPrivate?: boolean }).__mfPrivate = true
        renderDialog(baseVersion('ver-p', '公开书签'))
        await waitFor(() => expect(screen.getByText('私密日记')).toBeTruthy())

        await act(async () => {
            ;(globalThis as { __mfPrivate?: boolean }).__mfPrivate = false
            window.dispatchEvent(new CustomEvent('mf:private-visible-changed', { detail: { visible: false } }))
        })
        // 关私密当帧即消失——不得等慢请求
        expect(screen.queryByText('私密日记')).toBeNull()

        await act(async () => {
            resolvePublic(detailFor('ver-p', '公开书签'))
        })
        await waitFor(() => expect(screen.getByText('公开书签')).toBeTruthy())
        expect(screen.queryByText('私密日记')).toBeNull()
    })

    it('canRevert=false 时不展示撤销按钮', async () => {
        versionDetail.mockResolvedValue({
            ...detailFor('ver-block', '公开书签'),
            canRevert: false,
            revertBlockedReason: 'private_scope_required',
            visibleTotal: 1,
        })
        renderDialog({
            ...baseVersion('ver-block', '公开书签'),
            canRevert: false,
            revertBlockedReason: 'private_scope_required',
        })
        await waitFor(() => expect(screen.getByText('公开书签')).toBeTruthy())
        expect(screen.queryByText('撤销这次处理')).toBeNull()
        expect(screen.getByText(/开启「显示私密」/)).toBeTruthy()
    })
})
