import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import { resetFaviconCaches } from '../../src/services/favicon'
import { sweepFavicons } from '../../src/services/favicon-fill'
import type { FetchGuardConfig } from '../../src/security/fetch-guard'

let env: TestEnv
afterEach(() => {
    env?.cleanup()
    resetFaviconCaches()
})

const LOOPBACK: FetchGuardConfig = { mode: 'selfhosted_allowlist', allowedCidrs: ['127.0.0.1/32'] }
const ICO = Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0]), Buffer.alloc(20)])
const HTML = Buffer.from('<!doctype html><html><body>not an image</body></html>')

async function listen(site: http.Server): Promise<number> {
    await new Promise<void>(r => site.listen(0, '127.0.0.1', r))
    return (site.address() as AddressInfo).port
}

describe('favicon 后台补扫', () => {
    it('缺图书签按站点抓取并回填，隐私域跳过', async () => {
        let icoServed = 0
        const site = http.createServer((req, res) => {
            const p = new URL(req.url ?? '/', 'http://x').pathname
            if (p === '/favicon.ico') {
                icoServed++
                res.writeHead(200, { 'content-type': 'image/x-icon' })
                res.end(ICO)
            } else {
                res.writeHead(404)
                res.end(HTML)
            }
        })
        const port = await listen(site)
        env = makeEnv()
        const folderId = env.store.ensurePath(['开发']).id
        const a = `http://127.0.0.1:${port}/a`
        const b = `http://127.0.0.1:${port}/b`
        env.store.createBookmark({ folderId, urlRaw: a, urlCanonical: a, title: 'A' })
        env.store.createBookmark({ folderId, urlRaw: b, urlCanonical: b, title: 'B' })
        env.store.createBookmark({
            folderId,
            urlRaw: 'https://www.icloud.com/mail',
            urlCanonical: 'https://www.icloud.com/mail',
            title: '隐私',
        })

        const filled = await sweepFavicons(
            { store: env.store, pipeline: env.pipeline, guardConfig: LOOPBACK },
            4,
        )
        expect(filled).toBe(1)
        expect(env.store.findByCanonical(a)?.favicon_url).toMatch(/^data:image\/x-icon;base64,/)
        expect(env.store.findByCanonical(b)?.favicon_url).toBe(env.store.findByCanonical(a)?.favicon_url)
        expect(env.store.findByCanonical('https://www.icloud.com/mail')?.favicon_url).toBeNull()
        expect(icoServed).toBe(1)
        site.close()
    })
})
