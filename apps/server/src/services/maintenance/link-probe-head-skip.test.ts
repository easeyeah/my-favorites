/**
 * D257：同一主机确认不接受 HEAD 后，后续条目直接 GET，判定口径不变。
 */
import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import { checkLink, resetLinkProbeCache } from './link-probe'

const allowLoopback = { mode: 'selfhosted_allowlist' as const, allowedCidrs: ['127.0.0.0/8', '::1/128'] }

afterEach(() => resetLinkProbeCache())

describe('D257：HEAD 不受理主机改为直接 GET', () => {
    it('HEAD 405 后同主机下一条不再发 HEAD，GET 200 仍判正常', async () => {
        let heads = 0
        let gets = 0
        const server = http.createServer((req, res) => {
            if (req.method === 'HEAD') {
                heads += 1
                res.writeHead(405).end()
                return
            }
            gets += 1
            res.writeHead(200).end('ok')
        })
        await new Promise<void>(resolve => server.listen(31841, resolve))
        try {
            const first = await checkLink('http://127.0.0.1:31841/a', allowLoopback)
            const second = await checkLink('http://127.0.0.1:31841/b', allowLoopback)
            expect(first.verdict).toBe('normal')
            expect(second.verdict).toBe('normal')
            expect(heads).toBe(1)
            expect(gets).toBe(2)
        } finally {
            server.close()
        }
    })
})
