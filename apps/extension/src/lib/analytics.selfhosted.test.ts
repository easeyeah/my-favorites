/** D217：扩展端自建本地硬停，不依赖服务端 settings 往返。 */
import { describe, expect, it, vi, beforeEach } from 'vitest'

const storage = new Map<string, unknown>()
vi.mock('wxt/browser', () => ({
    browser: {
        storage: {
            local: {
                get: async (keys: string | string[]) => {
                    const list = Array.isArray(keys) ? keys : [keys]
                    const out: Record<string, unknown> = {}
                    for (const k of list) if (storage.has(k)) out[k] = storage.get(k)
                    return out
                },
                set: async (obj: Record<string, unknown>) => {
                    for (const [k, v] of Object.entries(obj)) storage.set(k, v)
                },
            },
        },
    },
}))

import { clearExtensionAnalyticsQueue, flushExtensionQueue, trackExtensionEvent } from './analytics'

describe('D217 extension selfhosted hard stop', () => {
    beforeEach(async () => {
        storage.clear()
        await clearExtensionAnalyticsQueue()
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => {
                throw new Error('fetch must not be called on selfhosted')
            }),
        )
    })

    it('deployment=selfhosted 不入队、不发 fetch', async () => {
        await trackExtensionEvent(
            {
                serverUrl: 'http://127.0.0.1:3000',
                token: 'tok',
                deployment: 'selfhosted',
            },
            'install',
            { source: 'unknown' },
        )
        expect(fetch).not.toHaveBeenCalled()
        await flushExtensionQueue({
            serverUrl: 'http://127.0.0.1:3000',
            token: 'tok',
            deployment: 'selfhosted',
        })
        expect(fetch).not.toHaveBeenCalled()
    })

    it('缺省（无 cloud 标记）按自建停发', async () => {
        await trackExtensionEvent(
            { serverUrl: 'http://127.0.0.1:3000', token: 'tok' },
            'install',
            { source: 'unknown' },
        )
        expect(fetch).not.toHaveBeenCalled()
    })
})
