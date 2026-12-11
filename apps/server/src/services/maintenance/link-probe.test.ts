/**
 * D134 回归：DNS 失败判死口径。
 * 守卫前置解析 DNS，解析失败曾一律折叠 dns_forbidden → blocked → suspect「网络策略拦截」，
 * 域名过期（ENOTFOUND）这类最常见死因永不判 dead。修复 = 守卫区分 dns_unresolved（带 errno），
 * 探测侧 ENOTFOUND → dead、暂态（EAI_AGAIN 等）→ suspect、命中禁段仍 blocked。
 * mock node:dns/promises：不触真实网络（守卫在连接前即拒绝）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }))
import { lookup } from 'node:dns/promises'
import { checkLink } from './link-probe'
import { fetchGuardConfigFromEnv } from '../../security/fetch-guard'

const mockedLookup = vi.mocked(lookup)
const config = fetchGuardConfigFromEnv()

function dnsError(code: string): NodeJS.ErrnoException {
    const err = new Error(`getaddrinfo ${code} expired-domain.example`) as NodeJS.ErrnoException
    err.code = code
    return err
}

beforeEach(() => {
    mockedLookup.mockReset()
})

describe('D134：DNS 失败三级判定（checkLink）', () => {
    it('ENOTFOUND（域名不存在）→ dead，理由可解释', async () => {
        mockedLookup.mockRejectedValue(dnsError('ENOTFOUND'))
        const out = await checkLink('https://expired-domain.example/page', config)
        expect(out.verdict).toBe('dead')
        expect(out.detail).toContain('域名不存在')
    })

    it('EAI_AGAIN（暂态故障）→ suspect 不判死（DEV-20 保守口径）', async () => {
        mockedLookup.mockRejectedValue(dnsError('EAI_AGAIN'))
        const out = await checkLink('https://flaky-dns.example/page', config)
        expect(out.verdict).toBe('suspect')
        expect(out.detail).toContain('暂态')
    })

    it('解析成功但命中禁段 → 仍 suspect「网络策略拦截」（不误判死）', async () => {
        mockedLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never)
        const out = await checkLink('https://internal.example/page', config)
        expect(out.verdict).toBe('suspect')
        expect(out.detail).toContain('网络策略拦截')
    })
})
