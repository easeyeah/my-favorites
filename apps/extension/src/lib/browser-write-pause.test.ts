import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    api: vi.fn(), getConfig: vi.fn(), saveConfig: vi.fn(), fetch: vi.fn(),
    browser: {
        storage: { onChanged:{addListener:vi.fn()}, local: { get: vi.fn(), set: vi.fn(), remove: vi.fn() } },
        bookmarks: {
            getTree: vi.fn(), get: vi.fn(), getChildren: vi.fn(), search: vi.fn(),
            create: vi.fn(), update: vi.fn(), move: vi.fn(), remove: vi.fn(), removeTree: vi.fn(),
            onCreated: { addListener: vi.fn() }, onMoved: { addListener: vi.fn() },
            onRemoved: { addListener: vi.fn() }, onChanged: { addListener: vi.fn() },
        },
        alarms: { create: vi.fn(), clear: vi.fn(), get: vi.fn(), onAlarm: { addListener: vi.fn() } },
        runtime: { onMessageExternal:{addListener:vi.fn()}, onInstalled: { addListener: vi.fn() }, onStartup: { addListener: vi.fn() }, onMessage: { addListener: vi.fn() }, getURL: (path: string) => `chrome-extension://ext${path}` },
        contextMenus: { create: vi.fn(), onClicked: { addListener: vi.fn() } },
        commands: { onCommand: { addListener: vi.fn() } },
        action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn(), setTitle: vi.fn() },
        tabs: { query: vi.fn(), create: vi.fn(), update: vi.fn() },
    },
}))
vi.mock('wxt/browser', () => ({ browser: mocks.browser }))
vi.mock('./api', () => ({
    api: mocks.api, getConfig: mocks.getConfig, saveConfig: mocks.saveConfig,
    sendEvent: vi.fn(), trackEvent: vi.fn(), fetchWeeklyReport: async () => null, getServerNotifyStyle: async () => 'silent',
}))
vi.mock('./privacy', () => ({ syncPrivacyRules: async () => undefined }))

const account = { serverUrl: 'https://one.invalid', token: 'test-token-one' }
const other = { serverUrl: 'https://two.invalid', token: 'test-token-two' }
const leaseId = 'reimport-round-one'
const PAUSE_KEY = 'mfBrowserWritePause'
let stored: Record<string, unknown>
const deferred = <T = void>() => {
    let resolve!: (value: T | PromiseLike<T>) => void
    const promise = new Promise<T>(r => { resolve = r })
    return { promise, resolve }
}
const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200 })
const writeCalls = () => ['create', 'update', 'move', 'remove', 'removeTree'] as const

beforeEach(() => {
    vi.resetModules()
    vi.resetAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T10:00:00Z'))
    vi.stubGlobal('fetch', mocks.fetch)
    stored = { ...account, mfDeviceId: 'fixture-device', favoritesSync: false, inboxExtId: 'box' }
    mocks.getConfig.mockImplementation(async () => structuredClone(stored))
    mocks.saveConfig.mockImplementation(async (patch: Record<string, unknown>) => { Object.assign(stored, patch) })
    mocks.browser.storage.local.get.mockImplementation(async (keys: string | string[]) => {
        const names = typeof keys === 'string' ? [keys] : keys
        return Object.fromEntries(names.map(k => [k, structuredClone(stored[k])]))
    })
    mocks.browser.storage.local.set.mockImplementation(async (patch: Record<string, unknown>) => {
        Object.assign(stored, structuredClone(patch))
    })
    mocks.browser.storage.local.remove.mockImplementation(async (key: string) => { delete stored[key] })
    mocks.fetch.mockImplementation(async (url: string) => url.includes('/events/stream') ? new Response(null) : ok())
    mocks.browser.alarms.clear.mockResolvedValue(true)
    mocks.browser.alarms.create.mockResolvedValue(undefined)
    mocks.browser.alarms.get.mockResolvedValue({ name: 'mf-inbox-sweep' })
    mocks.browser.bookmarks.getTree.mockResolvedValue([
        { id: '0', title: '', children: [
            { id: '1', title: 'Bookmarks Bar', children: [] },
            { id: '2', title: 'Other bookmarks', children: [] },
        ] },
    ])
    mocks.browser.bookmarks.getChildren.mockResolvedValue([])
    mocks.browser.bookmarks.get.mockResolvedValue([])
    mocks.browser.bookmarks.search.mockResolvedValue([])
    mocks.browser.bookmarks.create.mockResolvedValue({ id: 'created' })
    mocks.browser.bookmarks.move.mockResolvedValue(undefined)
    mocks.browser.action.setBadgeText.mockResolvedValue(undefined)
    mocks.browser.action.setBadgeBackgroundColor.mockResolvedValue(undefined)
    mocks.browser.action.setTitle.mockResolvedValue(undefined)
    mocks.browser.tabs.query.mockResolvedValue([{ id: 1, url: 'https://page.invalid/', title: 'Page' }])
    mocks.browser.tabs.create.mockResolvedValue({ id: 2 })
    mocks.browser.tabs.update.mockResolvedValue({})
    mocks.api.mockImplementation(async (path: string) => {
        if (path === '/folders' || path.startsWith('/bookmarks?')) return []
        if (path === '/sync/snapshot') return { folders: [], bookmarks: [], watermark: 0, generation: 'g' }
        if (path.startsWith('/browser/folder-identities') || path.startsWith('/browser/identities'))
            return { identities: [] }
        if (path.startsWith('/browser/ops?')) return { ops: [] }
        if (path === '/inbox/setup') return { id: 'server-inbox' }
        if (path === '/inbox/count') return { count: 0 }
        if (path.endsWith('/result')) return { ok: true }
        throw new Error(`Unexpected API ${path}`)
    })
})

afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

describe('D151 持久暂停与轮次归属', () => {
    it('只存令牌摘要；SW 重启后执行器仍读持久闸，普通同步关闭不阻止其他写者', async () => {
        const pause = await import('./browser-write-pause')
        const { withBrowserExecutor } = await import('./executor')
        const action = vi.fn(async () => undefined)
        await withBrowserExecutor(action) // 普通 favoritesSync=false 不是临时暂停
        await pause.beginBrowserWritePause(account, leaseId)
        expect(stored[PAUSE_KEY]).toEqual({
            serverUrl: account.serverUrl, tokenSHA256: expect.stringMatching(/^[a-f0-9]{64}$/),
            leaseId, at: Date.now(),
        })
        expect(JSON.stringify(stored[PAUSE_KEY])).not.toContain(account.token)
        vi.resetModules() // 不重建 storage：模拟 service worker 丢失全部模块变量
        const restarted = await import('./executor')
        await expect(restarted.withBrowserExecutor(action)).rejects.toThrow('reimport_in_progress')
        expect(action).toHaveBeenCalledTimes(1)
        expect(mocks.fetch).not.toHaveBeenCalled()
    })

    it('同轮续租；未过期的其他轮拒绝，旧页面不能释放新一轮或其他身份', async () => {
        const p = await import('./browser-write-pause')
        await p.beginBrowserWritePause(account, leaseId)
        vi.setSystemTime(Date.now() + 1000)
        await p.beginBrowserWritePause(account, leaseId)
        expect((stored[PAUSE_KEY] as { at: number }).at).toBe(Date.now())
        await expect(p.beginBrowserWritePause(account, 'round-two')).rejects.toThrow('reimport_in_progress')
        await expect(p.releaseBrowserWritePause(account, 'round-two')).rejects.toThrow('reimport_pause_changed')
        await p.releaseBrowserWritePause(account, leaseId)
        expect(stored.favoritesSync).toBe(false)
        await p.beginBrowserWritePause(account, 'round-two')
        await expect(p.releaseBrowserWritePause(account, leaseId)).rejects.toThrow('reimport_pause_changed')
        Object.assign(stored, other)
        await expect(p.releaseBrowserWritePause(account, 'round-two')).rejects.toThrow('reimport_identity_changed')
        await expect(p.releaseBrowserWritePause(other, 'round-two')).rejects.toThrow('reimport_pause_changed')
        expect((stored[PAUSE_KEY] as { leaseId: string }).leaseId).toBe('round-two')
        expect(mocks.fetch).not.toHaveBeenCalled()
    })

    it('30min 过期只解临时闸，保持同步关闭；续租可覆盖长上传且不借旧账号联网', async () => {
        const p = await import('./browser-write-pause')
        await p.beginBrowserWritePause(account, leaseId)
        vi.setSystemTime(Date.now() + p.BROWSER_WRITE_PAUSE_TTL_MS - 1)
        await p.beginBrowserWritePause(account, leaseId)
        vi.setSystemTime(Date.now() + p.BROWSER_WRITE_PAUSE_TTL_MS - 1)
        expect(await p.isBrowserWritePaused()).toBe(true)
        Object.assign(stored, other)
        vi.setSystemTime(Date.now() + 1)
        expect(await p.isBrowserWritePaused()).toBe(false)
        expect((stored[PAUSE_KEY] as { leaseId: string }).leaseId).toBe(leaseId) // 失效归属供迟到 completed 释放
        expect(stored.favoritesSync).toBe(false)
        expect(mocks.fetch).not.toHaveBeenCalled()
    })

    it('存储失败不得假装封门成功；缺失身份/轮次明确失败', async () => {
        const p = await import('./browser-write-pause')
        mocks.browser.storage.local.set.mockRejectedValueOnce(new Error('storage_full'))
        await expect(p.beginBrowserWritePause(account, leaseId)).rejects.toThrow('storage_full')
        await expect(p.beginBrowserWritePause(account, '')).rejects.toThrow('reimport_identity_or_lease_required')
        expect(stored[PAUSE_KEY]).toBeUndefined()
    })
})

describe('D151 成功释放与取消释放的派生状态边界', () => {
    const derived = () => ({
        syncCursor: 123,
        mfSyncSnapshot: { leaves: { old: { u: 'https://old.invalid/', t: 'Old', p: 'folder' } }, folders: {} },
        mfSyncBookmarkMap: { oldApp: 'node' }, mfSyncFolderMap: { folder: 'oldFolder' },
        mfSyncRevisions: { oldApp: 4 }, mfSyncGeneration: 'old-generation',
        mfSyncOutbox: [{ opId: 'old-unsent-intent' }], mfSyncRejected: { old: { error: 'old' } },
        mfSyncRetryQueue: [{ item: 'old' }], mfSyncPendingDeletes: { bookmarks: ['old'], folders: [] },
        mfSyncPendingBrowserDeletes: { leaves: ['old'], folders: [] }, mfSyncRecoverPending: ['old'],
        mfSyncLastInfo: { ok: true }, mfSyncLastError: 'old-error',
    })

    it('取消/失败释放完整保留旧基线和未发意图；只有完成释放清空旧 app ID 派生状态', async () => {
        const p = await import('./browser-write-pause')
        const old = derived()
        Object.assign(stored, structuredClone(old))
        await p.beginBrowserWritePause(account, leaseId)
        await p.releaseBrowserWritePause(account, leaseId)
        for (const [key, value] of Object.entries(old)) expect(stored[key]).toEqual(value)
        await p.beginBrowserWritePause(account, 'completed-round')
        await p.releaseBrowserWritePause(account, 'completed-round', true)
        expect(stored).toMatchObject({
            favoritesSync: false, syncCursor: 0, mfSyncSnapshot: null,
            mfSyncBookmarkMap: {}, mfSyncFolderMap: {}, mfSyncRevisions: {}, mfSyncGeneration: null,
            mfSyncOutbox: [], mfSyncRejected: {}, mfSyncRetryQueue: [],
            mfSyncPendingDeletes: null, mfSyncPendingBrowserDeletes: null, mfSyncRecoverPending: null,
            mfSyncLastInfo: null, mfSyncLastError: null,
        })
        for (const name of writeCalls()) expect(mocks.browser.bookmarks[name]).not.toHaveBeenCalled()
        expect(mocks.fetch).not.toHaveBeenCalled()
    })

    it('完成释放后下次主动开启走 fresh；过期后新的同步意图不再受旧 release 影响', async () => {
        const p = await import('./browser-write-pause')
        const sync = await import('./sync')
        Object.assign(stored, derived())
        await p.beginBrowserWritePause(account, leaseId)
        await p.releaseBrowserWritePause(account, leaseId, true)
        expect(stored.favoritesSync).toBe(false)
        expect(mocks.api).not.toHaveBeenCalled()
        expect((await sync.setFavoritesSync(true)).phase).toBe('align')
        expect(mocks.api).toHaveBeenCalledWith('/sync/snapshot', {})
        expect(mocks.api.mock.calls.some(([path]) => String(path).startsWith('/sync/pull'))).toBe(false)
        await sync.setFavoritesSync(false)
        await p.beginBrowserWritePause(account, 'expired-round')
        vi.setSystemTime(Date.now() + p.BROWSER_WRITE_PAUSE_TTL_MS)
        await p.setFavoritesSyncFlag(true, account) // 用户新的显式同步意图使旧租约作废
        stored.mfSyncOutbox = [{ opId: 'new-user-intent' }]
        await p.releaseBrowserWritePause(account, 'expired-round', true)
        expect(stored.favoritesSync).toBe(true)
        expect(stored.mfSyncOutbox).toEqual([{ opId: 'new-user-intent' }])
    })

    it('旧轮次/旧身份的 completed 释放不能清新派生状态；同身份重连可在租约过期后安全收尾', async () => {
        const p = await import('./browser-write-pause')
        await p.beginBrowserWritePause(account, leaseId)
        await p.releaseBrowserWritePause(account, leaseId)
        await p.beginBrowserWritePause(account, 'new-round')
        const old = derived()
        Object.assign(stored, structuredClone(old))
        await expect(p.releaseBrowserWritePause(account, leaseId, true)).rejects.toThrow('reimport_pause_changed')
        Object.assign(stored, other)
        await expect(p.releaseBrowserWritePause(account, 'new-round', true)).rejects.toThrow('reimport_identity_changed')
        for (const [key, value] of Object.entries(old)) expect(stored[key]).toEqual(value)
        Object.assign(stored, account)
        vi.setSystemTime(Date.now() + p.BROWSER_WRITE_PAUSE_TTL_MS)
        expect(await p.isBrowserWritePaused()).toBe(false)
        vi.resetModules()
        const reconnected = await import('./browser-write-pause')
        await reconnected.releaseBrowserWritePause(account, 'new-round', true)
        expect(stored.mfSyncSnapshot).toBeNull()
        expect(stored.mfSyncOutbox).toEqual([])
        expect(stored.favoritesSync).toBe(false)
    })
})

describe('D151 停稳 ACK 与身份绑定上报', () => {
    it('等已开始的执行器写者排空后才上报/ACK；暂停后新写者不执行也不记成功', async () => {
        const { withBrowserExecutor } = await import('./executor')
        const { pauseForReimport } = await import('./sync')
        const entered = deferred()
        const finish = deferred()
        const writer = withBrowserExecutor(async () => {
            entered.resolve()
            await finish.promise
            await mocks.browser.bookmarks.move('old-node', { parentId: 'folder' })
        })
        await entered.promise
        let ack = false
        const pausing = pauseForReimport(account, leaseId).then(() => { ack = true })
        await vi.waitFor(() => expect(stored[PAUSE_KEY]).toBeTruthy())
        const next = vi.fn(async () => undefined)
        await expect(withBrowserExecutor(next)).rejects.toThrow('reimport_in_progress')
        expect(mocks.fetch).not.toHaveBeenCalled()
        expect(ack).toBe(false)
        finish.resolve()
        await writer
        await pausing
        expect(ack).toBe(true)
        expect(next).not.toHaveBeenCalled()
        expect(mocks.browser.bookmarks.move).toHaveBeenCalledTimes(1)
        expect(stored.favoritesSync).toBe(false)
        const [url, init] = mocks.fetch.mock.calls[0] as [string, RequestInit]
        expect(url).toBe(`${account.serverUrl}/api/v1/devices/sync-state`)
        expect(init.headers).toMatchObject({ Authorization: `Bearer ${account.token}` })
        expect(JSON.parse(init.body as string)).toEqual({ deviceId: 'fixture-device', enabled: false })
        expect(mocks.browser.alarms.clear).toHaveBeenCalledWith('mf-sync-kick')
    })

    it('执行器外等网络的写活动也必须停稳，否则不能提前 ACK', async () => {
        const { withBrowserWriteActivity } = await import('./browser-write-pause')
        const { withBrowserExecutor } = await import('./executor')
        const { pauseForReimport } = await import('./sync')
        const entered = deferred()
        const network = deferred()
        const write = vi.fn(async () => undefined)
        const old = withBrowserWriteActivity(async () => {
            entered.resolve()
            await network.promise
            await withBrowserExecutor(write)
        })
        const oldResult = expect(old).rejects.toThrow('reimport_in_progress')
        await entered.promise
        const pausing = pauseForReimport(account, leaseId)
        await vi.waitFor(() => expect(stored[PAUSE_KEY]).toBeTruthy())
        expect(mocks.fetch).not.toHaveBeenCalled()
        network.resolve()
        await oldResult
        await pausing
        expect(write).not.toHaveBeenCalled()
    })

    it('进行中的 rebuild 在 off 后不能重新开启；off 真正等待引擎并撤销 timer/alarm', async () => {
        const sync = await import('./sync')
        const snapshot = deferred<{ folders: never[]; bookmarks: never[]; watermark: number; generation: string }>()
        const original = mocks.api.getMockImplementation()!
        mocks.api.mockImplementation(async (path: string) =>
            path === '/sync/snapshot' ? snapshot.promise : original(path))
        const enabling = sync.setFavoritesSync(true)
        await vi.waitFor(() => expect(mocks.api).toHaveBeenCalledWith('/sync/snapshot', {}))
        let offDone = false
        const disabling = sync.setFavoritesSync(false).then(() => { offDone = true })
        await vi.waitFor(() => expect(stored.favoritesSync).toBe(false))
        expect(offDone).toBe(false)
        snapshot.resolve({ folders: [], bookmarks: [], watermark: 1, generation: 'g' })
        await enabling
        await disabling
        expect(stored.favoritesSync).toBe(false)
        expect(offDone).toBe(true)
        const writes = mocks.browser.storage.local.set.mock.calls.map(([patch]) => patch as Record<string, unknown>)
        expect(writes.filter(patch => patch.favoritesSync === true)).toHaveLength(1) // true 仅显式 on，不在 rebuild 收尾
        expect(mocks.browser.alarms.clear).toHaveBeenCalledWith('mf-sync-tick')
        expect(mocks.browser.alarms.clear).toHaveBeenCalledWith('mf-sync-kick')
        sync.scheduleSyncTick(0)
        await vi.advanceTimersByTimeAsync(10)
        expect(mocks.browser.alarms.create.mock.calls.filter(([name]) => name === 'mf-sync-kick')).toHaveLength(0)
    })

    it('排队引擎被暂停闸拒绝也算已停稳，不能让 pause 误报失败或执行旧轮次', async () => {
        const { withBrowserExecutor } = await import('./executor')
        const sync = await import('./sync')
        const entered = deferred()
        const finish = deferred()
        const writer = withBrowserExecutor(async () => { entered.resolve(); await finish.promise })
        await entered.promise
        stored.favoritesSync = true
        const tick = sync.runSyncTick()
        await vi.waitFor(() => expect(mocks.getConfig).toHaveBeenCalled())
        const pausing = sync.pauseForReimport(account, leaseId)
        await vi.waitFor(() => expect(stored[PAUSE_KEY]).toBeTruthy())
        finish.resolve()
        await writer
        expect((await tick).ok).toBe(false)
        await pausing
        expect(stored.favoritesSync).toBe(false)
        expect(mocks.api).not.toHaveBeenCalled() // 没有真正开始 tick/rebuild
    })

    it('在途 sync-on 上报必须先落定，pause 的 false 最后上报且不能被迟到 on 覆盖', async () => {
        const sync = await import('./sync')
        const onResponse = deferred<Response>()
        mocks.fetch.mockImplementationOnce(async () => onResponse.promise)
        const enabling = sync.setFavoritesSync(true)
        const rejected = expect(enabling).rejects.toThrow('sync_state_changed')
        await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1))
        const pausing = sync.pauseForReimport(account, leaseId)
        await vi.waitFor(() => expect(stored[PAUSE_KEY]).toBeTruthy())
        expect(mocks.fetch).toHaveBeenCalledTimes(1)
        onResponse.resolve(ok())
        await rejected
        await pausing
        const reports = mocks.fetch.mock.calls.map(([, init]) => JSON.parse(init.body as string).enabled)
        expect(reports).toEqual([true, false])
        expect(stored.favoritesSync).toBe(false)
        expect(mocks.api).not.toHaveBeenCalled()
    })

    it('上报中原轮次被释放并开启新轮次，旧 pause 不能 ACK 或触碰新标记', async () => {
        const sync = await import('./sync')
        const p = await import('./browser-write-pause')
        const response = deferred<Response>()
        mocks.fetch.mockImplementationOnce(async () => response.promise)
        const pausing = sync.pauseForReimport(account, leaseId)
        const rejected = expect(pausing).rejects.toThrow('reimport_pause_changed')
        await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1))
        await p.releaseBrowserWritePause(account, leaseId)
        await p.beginBrowserWritePause(account, 'new-round')
        response.resolve(ok())
        await rejected
        expect((stored[PAUSE_KEY] as { leaseId: string }).leaseId).toBe('new-round')
    })

    it('服务器上报失败不 ACK、不吞错；释放只解除临时暂停，绝不重开同步', async () => {
        const sync = await import('./sync')
        const p = await import('./browser-write-pause')
        mocks.fetch.mockResolvedValueOnce(new Response('{}', { status: 503 }))
        await expect(sync.pauseForReimport(account, leaseId)).rejects.toThrow('device_sync_state_http_503')
        expect(await p.isBrowserWritePaused()).toBe(true)
        expect(stored.favoritesSync).toBe(false)
        await expect(sync.setFavoritesSync(true)).rejects.toThrow('reimport_in_progress')
        await p.releaseBrowserWritePause(account, leaseId)
        expect(stored[PAUSE_KEY]).toBeNull()
        expect(stored.favoritesSync).toBe(false)
        expect(mocks.fetch).toHaveBeenCalledTimes(1)
        expect(mocks.browser.alarms.create).not.toHaveBeenCalled()
    })

    it('停稳超时明确失败并保留持久标记；旧写者迟到完成也不能补发 ACK/联网', async () => {
        const { withBrowserExecutor } = await import('./executor')
        const sync = await import('./sync')
        const p = await import('./browser-write-pause')
        const entered = deferred()
        const finish = deferred()
        const writer = withBrowserExecutor(async () => { entered.resolve(); await finish.promise })
        await entered.promise
        const pausing = sync.pauseForReimport(account, leaseId)
        const failed = expect(pausing).rejects.toThrow('reimport_pause_timeout')
        await vi.waitFor(() => expect(stored[PAUSE_KEY]).toBeTruthy())
        await vi.advanceTimersByTimeAsync(p.BROWSER_WRITE_PAUSE_TIMEOUT_MS)
        await failed
        finish.resolve()
        await writer
        expect(await p.isBrowserWritePaused()).toBe(true)
        expect(stored.favoritesSync).toBe(false)
        expect(mocks.fetch).not.toHaveBeenCalled()
    })

    it('上报超时/伪成功响应都不能 ACK；迟到响应不会解除标记', async () => {
        const sync = await import('./sync')
        const p = await import('./browser-write-pause')
        mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false }), { status: 200 }))
        await expect(sync.pauseForReimport(account, leaseId)).rejects.toThrow('device_sync_state_invalid_response')
        const response = deferred<Response>()
        mocks.fetch.mockImplementationOnce(async () => response.promise)
        const pausing = sync.pauseForReimport(account, leaseId)
        const failed = expect(pausing).rejects.toThrow('reimport_pause_timeout')
        await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2))
        await vi.advanceTimersByTimeAsync(p.BROWSER_WRITE_PAUSE_TIMEOUT_MS)
        await failed
        response.resolve(ok())
        expect(await p.isBrowserWritePaused()).toBe(true)
        expect(stored.favoritesSync).toBe(false)
    })

    it('切服前/请求中切服均不能假成功，URL 和 token 始终来自 expected 同一快照', async () => {
        const sync = await import('./sync')
        Object.assign(stored, other)
        await expect(sync.pauseForReimport(account, leaseId)).rejects.toThrow('reimport_identity_changed')
        expect(stored[PAUSE_KEY]).toBeUndefined()
        expect(mocks.fetch).not.toHaveBeenCalled()
        Object.assign(stored, account)
        mocks.fetch.mockImplementationOnce(async () => { Object.assign(stored, other); return ok() })
        await expect(sync.pauseForReimport(account, leaseId)).rejects.toThrow('reimport_identity_changed')
        expect(mocks.fetch.mock.calls[0]![0]).toBe(`${account.serverUrl}/api/v1/devices/sync-state`)
        expect(mocks.fetch.mock.calls[0]![1].headers.Authorization).toBe(`Bearer ${account.token}`)
        expect((stored[PAUSE_KEY] as { serverUrl: string }).serverUrl).toBe(account.serverUrl)
    })

    it('身份在设备 ID 读取期间切换就不发请求；首次生成 ID 也不隐式注册到新账号', async () => {
        const { reportDeviceSyncState } = await import('./device')
        delete stored.mfDeviceId
        const original = mocks.browser.storage.local.get.getMockImplementation()!
        mocks.browser.storage.local.get.mockImplementation(async (keys: string | string[]) => {
            const value = await original(keys)
            if (keys === 'mfDeviceId') Object.assign(stored, other)
            return value
        })
        await expect(reportDeviceSyncState(false, account)).rejects.toThrow('reimport_identity_changed')
        expect(mocks.fetch).not.toHaveBeenCalled()
        expect(mocks.api).not.toHaveBeenCalled()
    })

    it('资料撤下的在途身份读取必须停稳，旧响应不能在 ACK 或 release 后迟到删除节点', async () => {
        const { reconcileInboxMaterials } = await import('./inbox-material')
        const sync = await import('./sync')
        const p = await import('./browser-write-pause')
        const identity = deferred<{ identities: unknown[] }>()
        const node = { id: 'node', parentId: 'box', title: 'Article', url: 'https://article.invalid/' }
        mocks.browser.bookmarks.getChildren.mockResolvedValue([node])
        mocks.browser.bookmarks.get.mockResolvedValue([node])
        mocks.api.mockImplementation(async (path: string) => {
            if (path.startsWith('/browser/identities')) return identity.promise
            throw new Error(`Unexpected API ${path}`)
        })
        const cleanup = reconcileInboxMaterials()
        await vi.waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(1))
        const pausing = sync.pauseForReimport(account, leaseId)
        await vi.waitFor(() => expect(stored[PAUSE_KEY]).toBeTruthy())
        expect(mocks.fetch).not.toHaveBeenCalled()
        identity.resolve({ identities: [{
            browser_bookmark_id: node.id, app_bookmark_id: 'old-app', materialized: 1, url_raw: node.url,
        }] })
        expect(await cleanup).toBe(0)
        await pausing
        await p.releaseBrowserWritePause(account, leaseId, true)
        expect(mocks.browser.bookmarks.remove).not.toHaveBeenCalled()
        expect(stored.mfInboxMaterialError).toBeUndefined()
    })

    it('镜像暂停期间不拉取、不移动、不回执 done；普通 off 后 legacy mirror 仍可执行', async () => {
        const p = await import('./browser-write-pause')
        const { runMirrorOps } = await import('./device')
        await p.beginBrowserWritePause(account, leaseId)
        await expect(runMirrorOps()).rejects.toThrow('reimport_in_progress')
        expect(mocks.api).not.toHaveBeenCalled()
        for (const name of writeCalls()) expect(mocks.browser.bookmarks[name]).not.toHaveBeenCalled()
        await p.releaseBrowserWritePause(account, leaseId)
        mocks.api.mockImplementation(async (path: string) => {
            if (path.startsWith('/browser/ops?')) {
                return { ops: [{
                    id: 1, op: 'move', browser_bookmark_id: 'node', target_browser_parent_id: 'mf-folder:Tools',
                    payload: { folderName: 'Tools' },
                }] }
            }
            if (path === '/folders') return [{ id: 'tools', name: 'Tools', parent_id: null, root: 'bar' }]
            if (path.startsWith('/browser/folder-identities')) return { identities: [] }
            return { ok: true }
        })
        mocks.browser.bookmarks.getChildren.mockImplementation(async (id: string) =>
            id === '1' ? [{ id: 'target', title: 'Tools' }] : [])
        mocks.browser.bookmarks.get.mockResolvedValue([{ id: 'node', url: 'https://page.invalid/' }])
        expect((await runMirrorOps()).executed).toBe(1)
        expect(mocks.browser.bookmarks.move).toHaveBeenCalledWith('node', { parentId: 'target' })
        expect(mocks.api).toHaveBeenCalledWith('/browser/ops/1/result', expect.objectContaining({
            body: JSON.stringify({ status: 'done' }),
        }))
    })
})

async function startBackground() {
    vi.stubGlobal('defineBackground', (fn: () => void) => fn)
    const background = await import('../../entrypoints/background')
    ;(background.default as unknown as () => void)()
    const listener = mocks.browser.runtime.onMessage.addListener.mock.calls[0]![0] as (
        msg: Record<string, unknown>, sender: unknown, respond: (value: unknown) => void,
    ) => boolean
    return (msg: Record<string, unknown>) => new Promise<Record<string, unknown>>(resolve => {
        expect(listener(msg, {}, value => resolve(value as Record<string, unknown>))).toBe(true)
    })
}

describe('D151 background 消息与全部自动写者', () => {
    it('SW 重启保留暂停；setup/收藏/清扫/资料撤下/同步开启均不修改本机', async () => {
        const p = await import('./browser-write-pause')
        await p.beginBrowserWritePause(account, leaseId)
        vi.resetModules()
        const send = await startBackground()
        for (const type of ['setup-inbox', 'save-to-inbox', 'sweep-inbox']) {
            expect((await send({ type })).error).toContain('reimport_in_progress')
        }
        expect((await send({ type: 'sync-set', on: true })).error).toContain('reimport_in_progress')
        const alarm = mocks.browser.alarms.onAlarm.addListener.mock.calls[0]![0] as (a: { name: string }) => void
        alarm({ name: 'mf-inbox-sweep' })
        const { reconcileInboxMaterials } = await import('./inbox-material')
        expect(await reconcileInboxMaterials()).toBe(0)
        for (const name of writeCalls()) expect(mocks.browser.bookmarks[name]).not.toHaveBeenCalled()
        expect(mocks.api).not.toHaveBeenCalled()
        expect(await send({ type: 'reimport-pause', expected: account, leaseId })).toEqual({ ok: true })
        expect((await send({ type: 'reimport-release', expected: account, leaseId: 'stale' })).error)
            .toContain('reimport_pause_changed')
        expect(await send({ type: 'reimport-release', expected: account, leaseId })).toEqual({ ok: true })
        expect(stored.favoritesSync).toBe(false)
        expect(stored[PAUSE_KEY]).toBeNull()
    })

    it('在途 setup 网络请求也在停稳范围内；返回后不能越过暂停去补建/改名/搬收纳盒', async () => {
        // 暂停启动恢复，随后释放，单独启动一条 setup 来隔离测试中的自动任务。
        const p = await import('./browser-write-pause')
        await p.beginBrowserWritePause(account, leaseId)
        const send = await startBackground()
        await p.releaseBrowserWritePause(account, leaseId)
        const setup = deferred<{ id: string }>()
        mocks.api.mockImplementation(async (path: string) => {
            if (path === '/inbox/setup') return setup.promise
            throw new Error(`Unexpected API ${path}`)
        })
        const creating = send({ type: 'setup-inbox' })
        await vi.waitFor(() => expect(mocks.api).toHaveBeenCalledWith('/inbox/setup', { method: 'POST' }))
        let ack = false
        const pausing = send({ type: 'reimport-pause', expected: account, leaseId }).then(r => { ack = true; return r })
        await vi.waitFor(() => expect(stored[PAUSE_KEY]).toBeTruthy())
        expect(ack).toBe(false)
        expect(mocks.fetch).not.toHaveBeenCalled()
        setup.resolve({ id: 'server-inbox' })
        expect((await creating).error).toContain('reimport_in_progress')
        expect(await pausing).toEqual({ ok: true })
        for (const name of writeCalls()) expect(mocks.browser.bookmarks[name]).not.toHaveBeenCalled()
    })
})
