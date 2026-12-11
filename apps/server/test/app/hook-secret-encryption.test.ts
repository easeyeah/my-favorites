/**
 * D134 回归：hook.secret 与 Provider Key 同一加密层。
 * 此前 saveHook 明文落库（DB/备份泄露即签名凭据泄露）；投递/测试端点直接用原值。
 * 修复 = protectKeyForStorage 写入 + keyForUse 使用（存量明文兼容读取）。
 */
import http from 'node:http'
import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv | undefined
const savedKey = process.env.MF_SECRET_KEY
const savedEnv = process.env.MF_ENV

afterEach(() => {
    env?.cleanup()
    env = undefined
    if (savedKey === undefined) delete process.env.MF_SECRET_KEY
    else process.env.MF_SECRET_KEY = savedKey
    if (savedEnv === undefined) delete process.env.MF_ENV
    else process.env.MF_ENV = savedEnv
    delete process.env.MF_ALLOW_INTRANET_FETCH
    delete process.env.MF_ALLOW_INTRANET_CIDRS
})

const post = (path: string, body: unknown) =>
    env!.app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })

describe('D134：hook.secret 加密落库', () => {
    it('配置 MF_SECRET_KEY：密文落库（v1: 前缀，不含明文），has_secret 正常', async () => {
        process.env.MF_SECRET_KEY = 'test-secret-key-16bytes!'
        env = makeEnv()
        const res = await post('/api/v1/settings/webhooks', {
            label: '加密钩子',
            url: 'https://hook.example/in',
            events: ['bookmark.added'],
            secret: 'super-secret-signing-key',
        })
        expect(res.status).toBe(201)
        const { id } = (await res.json()) as { id: string }
        const row = env.store.db.prepare('SELECT secret FROM hook WHERE id = ?').get(id) as { secret: string }
        expect(row.secret.startsWith('v1:')).toBe(true)
        expect(row.secret).not.toContain('super-secret-signing-key')
        const hook = env.store.getHook(id)!
        expect(hook.secret).not.toContain('super-secret-signing-key') // 回显也是密文
    })

    it('生产无 MF_SECRET_KEY：带 secret 保存 → 400 明确指引（不静默明文）', async () => {
        process.env.MF_ENV = 'production'
        delete process.env.MF_SECRET_KEY
        env = makeEnv()
        // store 层拒绝（路由层映射同一错误码；生产 /api/v1 有 setup 门槛，这里直测仓储）
        expect(() =>
            env!.store.saveHook({
                label: 'x',
                url: 'https://hook.example/in',
                events: ['bookmark.added'],
                secret: 's3cret',
            }),
        ).toThrow(/MF_SECRET_KEY_required/)
    })

    it('投递签名用解密后的原文；存量明文 secret 兼容（keyForUse 直通）', async () => {
        process.env.MF_SECRET_KEY = 'test-secret-key-16bytes!'
        // deliverHook 走 env 守卫配置：测试放行回环（等价部署显式 MF_ALLOW_INTRANET_FETCH）
        process.env.MF_ALLOW_INTRANET_FETCH = '1'
        process.env.MF_ALLOW_INTRANET_CIDRS = '127.0.0.0/8'
        env = makeEnv()
        // 本地捕获服务器：记录签名头与 body
        let gotSig = ''
        let gotBody = ''
        const server = http.createServer((req, res) => {
            let body = ''
            req.on('data', d => (body += d))
            req.on('end', () => {
                gotSig = String(req.headers['x-mf-signature'] ?? '')
                gotBody = body
                res.writeHead(200).end('{}')
            })
        })
        await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
        const port = (server.address() as { port: number }).port
        try {
            const res = await post('/api/v1/settings/webhooks', {
                label: '签名钩子',
                url: `http://127.0.0.1:${port}/in`,
                events: ['bookmark.added'],
                secret: 'signing-key-abc',
            })
            const { id } = (await res.json()) as { id: string }
            const test = await post(`/api/v1/settings/webhooks/${id}/test`, {})
            expect(((await test.json()) as { ok: boolean }).ok).toBe(true)
            const expected = `sha256=${createHmac('sha256', 'signing-key-abc').update(gotBody).digest('hex')}`
            expect(gotSig).toBe(expected)

            // 存量明文：直写一行 plaintext secret，测试投递仍按原值签名
            env.store.db
                .prepare(
                    `INSERT INTO hook (id, label, url, events, secret, granularity, enabled, created_at)
                     VALUES ('legacy-hook', '存量', ?, '["bookmark.added"]', 'legacy-plain', 'meta', 1, ?)`,
                )
                .run(`http://127.0.0.1:${port}/in`, new Date().toISOString())
            const legacy = await post('/api/v1/settings/webhooks/legacy-hook/test', {})
            expect(((await legacy.json()) as { ok: boolean }).ok).toBe(true)
            const expectedLegacy = `sha256=${createHmac('sha256', 'legacy-plain').update(gotBody).digest('hex')}`
            expect(gotSig).toBe(expectedLegacy)
        } finally {
            server.close()
        }
    })
})
