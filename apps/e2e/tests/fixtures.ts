/**
 * E2E 前置：启动本地 server（node dist，临时数据目录），注册全局 fixture。
 * 匿名实例在 3007 端口（扩展默认配置的服务端地址之外的测试口）。
 * D81 §5 批次一（D80 Tier1-B）：鉴权实例 3008 / 第二实例 3009——
 * acceptance-session/system-admin/folder-delete-sync/inbox-stuck-recovery/batch-toolbar
 * 五个 spec 原先直指 3000 真实 dev 库（测试残留污染真实数据），一律切到本 fixture。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { registerReimportGuard } from '../../server/src/db/reimport-guard'
export const PORT = 3007 // 3000 被 VSCode 扩展宿主占用（ZCode Helper）
export const BASE = `http://127.0.0.1:${PORT}`
/** D81：鉴权 fixture（ADMIN_PASSWORD 与旧真实实例同口径，spec 登录路径零改动） */
export const AUTH_PORT = 3008
export const AUTH_BASE = `http://127.0.0.1:${AUTH_PORT}`
export const SECONDARY_PORT = 3009
export const SECONDARY_BASE = `http://127.0.0.1:${SECONDARY_PORT}`
export const FIXTURE_ADMIN = { username: 'admin', password: '123456' }
const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const EXTENSION_PATH = path.resolve(__dirname, '../../extension/.output/chrome-mv3')

// ---------- D107 测试卫生：阻断测试浏览器上下文对宿主真实实例（:3000）的默认地址探测 ----------
// 缘起：扩展 SW 以默认配置启动时（storage 尚未指向 fixture）会向 DEFAULTS.serverUrl
// （127.0.0.1:3000，宿主真实 dev 实例）发一轮无令牌探测（privacy/rules、browser/ops、
// inbox/count 等 8 条路径），被真实实例鉴权挡成 401——不写数据但污染真实实例日志。
// Playwright 的 context.route 拦不住 Service Worker 发出的请求（microsoft/playwright#1090），
// 故给带扩展的持久上下文挂本转发代理：仅 :3000 拒绝，其余（fixture 端口 / SSE / 外网
// https CONNECT）原样透传——测试行为零改动，真实实例零接触。
export const BLOCK_PROXY_PORT = 3011
let blockProxy: http.Server | null = null

/** 启动（幂等）E2E 阻断代理：host:3000 一律 503，其余转发 */
export async function ensureBlockProxy(): Promise<void> {
    if (blockProxy?.listening) return
    if (blockProxy) await new Promise<void>(r => blockProxy!.close(() => r()))
    const deny = (res: http.ServerResponse): void => {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(
            JSON.stringify({
                error: 'e2e_blocked_real_instance',
                hint: '测试上下文不允许访问宿主真实实例 :3000（D107）',
            }),
        )
    }
    const isRealInstance = (host: string | undefined): boolean => /^(localhost|127\.0\.0\.1):3000$/.test(host ?? '')
    const forward = (req: http.IncomingMessage, res: http.ServerResponse): void => {
        const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
        const headers = { ...req.headers }
        delete headers.connection // 交给 Node 决定（SSE 长连不能显式 close）
        const upstream = http.request(
            {
                protocol: url.protocol,
                hostname: url.hostname,
                port: url.port,
                method: req.method,
                path: url.pathname + url.search,
                headers,
                agent: false,
            },
            up => {
                res.writeHead(up.statusCode ?? 502, up.headers)
                up.pipe(res)
            },
        )
        upstream.on('error', () => {
            if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'e2e_proxy_upstream_unreachable' }))
        })
        // 管理台关闭标签后同步断开上游 SSE，避免隔离实例退出时卡在 server.close。
        res.once('close', () => upstream.destroy())
        req.pipe(upstream)
    }
    blockProxy = http
        .createServer((req, res) => {
            if (isRealInstance(req.headers.host)) {
                req.resume()
                deny(res)
                return
            }
            forward(req, res)
        })
        .on('connect', (req, clientSocket: net.Socket, head: Buffer) => {
            // 外网 https（newtab 小组件等）走 CONNECT 隧道；:3000 理论上只出现 http，仍校验一次
            const [h, p] = (req.url ?? '').split(':')
            if (p === '3000' && /^(localhost|127\.0\.0\.1)$/.test(h ?? '')) {
                clientSocket.destroy()
                return
            }
            const upstream = net.connect(Number(p ?? 443), h)
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
            upstream.write(head)
            upstream.pipe(clientSocket)
            clientSocket.pipe(upstream)
            const fail = (): void => clientSocket.destroy()
            upstream.on('error', fail)
            clientSocket.on('error', fail)
        })
    blockProxy.requestTimeout = 0 // SSE /events/stream 长连不能被默认 300s 杀掉
    await new Promise<void>((resolve, reject) => {
        blockProxy!.once('error', reject)
        blockProxy!.listen(BLOCK_PROXY_PORT, '127.0.0.1', () => resolve())
    })
    console.log(`[fixture] stray-block proxy ready (port ${BLOCK_PROXY_PORT}, denies :3000)`)
}

export function stopBlockProxy(): void {
    blockProxy?.close()
    blockProxy = null
}

/**
 * 带扩展的持久上下文一律套本函数：所有 loopback 流量（含 SW 发出的）经阻断代理，
 * 只有宿主真实实例 :3000 被拒。用法：launchPersistentContext(dir, withStrayBlock({ ...原参数 }))。
 */
export function withStrayBlock<T extends object>(opts: T): T & { proxy: { server: string; bypass: string } } {
    void ensureBlockProxy()
    return { ...opts, proxy: { server: `http://127.0.0.1:${BLOCK_PROXY_PORT}`, bypass: '<-loopback>' } }
}

interface FixtureServer {
    proc: ChildProcess
    dataDir: string
}
const servers = new Map<number, FixtureServer>()

/** 启动本地 server（在各 spec 的 beforeAll 中显式调用） */
export async function startServer(): Promise<void> {
    await startFixtureOnPort(PORT, false)
}

/** D81：鉴权实例（系统管理/同步验收/收纳盒卡死等需要 401 语义的 spec） */
export async function startAuthServer(): Promise<void> {
    await startFixtureOnPort(AUTH_PORT, true)
}

/** D81：第二实例（acceptance-session 多实例同形态验收，完全同一部署形态仅地址/数据卷不同） */
export async function startSecondaryServer(): Promise<void> {
    await startFixtureOnPort(SECONDARY_PORT, true)
}

export async function startCloudServer(ops: { url: string; instanceId: string; serviceToken: string }) {
    await startFixtureOnPort(SECONDARY_PORT, false, ops)
}

export async function startSetupServer(setupToken: string): Promise<void> {
    await startFixtureOnPort(PORT, false, undefined, setupToken)
}

async function startFixtureOnPort(
    port: number, auth: boolean,
    ops?: { url: string; instanceId: string; serviceToken: string }, setupToken?: string,
): Promise<void> {
    if (servers.has(port)) return
    const base = `http://127.0.0.1:${port}`
    console.log(`[fixture] startServer begin (port ${port}, auth=${auth})`)
    // fail-fast：端口被残留进程占用时，测试页面会打到旧服务器（曾导致脏数据误判）
    // 端口占用检测用 TCP connect（不经 HTTP 层，避免代理/IPv6 干扰）
    const occupied = await new Promise<boolean>(resolve => {
        const sock = net.connect(port, '127.0.0.1')
        sock.on('connect', () => {
            sock.destroy()
            resolve(true)
        })
        sock.on('error', () => resolve(false))
        setTimeout(() => {
            sock.destroy()
            resolve(false)
        }, 1000)
    })
    if (occupied) throw new Error(`port ${port} already occupied by another server`)
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'mf-e2e-'))
    console.log('[fixture] spawning server')
    const proc = spawn('node', [path.resolve(__dirname, '../../server/dist/index.js')], {
        cwd: path.resolve(__dirname, '../..'),
        env: {
            ...process.env,
            MF_DEPLOYMENT: ops ? 'cloud' : 'selfhosted',
            MF_OPS_BASE_URL: ops?.url,
            MF_INSTANCE_ID: ops?.instanceId,
            MF_OPS_SERVICE_TOKEN: ops?.serviceToken,
            DATA_DIR: dataDir,
            PORT: String(port),
            NODE_ENV: 'production',
            // A4-1 安全默认值：E2E 服务端按 test 语义启动（不触发生产 setup 门槛）。
            // 如需验证生产语义，单独用 MF_ENV=production 启动并走 /admin/setup 流程。
            MF_ENV: setupToken ? 'production' : process.env.E2E_MF_ENV ?? 'test',
            MF_SETUP_TOKEN: setupToken,
            // D81：鉴权实例启用 ADMIN_PASSWORD（owner 自动 provisioning → admin/123456 统一登录）
            ADMIN_PASSWORD: auth ? FIXTURE_ADMIN.password : undefined,
            // 管理台静态产物（web-dist 已移出版本库，本地 E2E 指向 web 构建产物）
            WEB_DIST_DIR: path.resolve(__dirname, '../../web/dist'),
            MF_SKIP_SERVE: undefined,
            NO_PROXY: '*',
            no_proxy: '*',
            HTTP_PROXY: '',
            HTTPS_PROXY: '',
            http_proxy: '',
            https_proxy: '',
        },
        stdio: process.env.E2E_SERVER_LOG === '1' ? 'inherit' : 'ignore',
    })
    let startError: Error | undefined
    proc.on('error', e => {
        startError = e
        console.error('[e2e server] spawn error:', e)
    })
    proc.on('exit', code => {
        startError = new Error(`fixture server ${port} exited (${code ?? 'signal'})`)
        if (code !== null) console.error(`[e2e server:${port}] exited early, code`, code)
    })
    servers.set(port, { proc, dataDir })
    // 等待就绪
    for (let i = 0; i < 40; i++) {
        if (startError) throw startError
        try {
            const res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(800) })
            if (startError || proc.exitCode !== null || proc.signalCode !== null)
                throw startError ?? new Error(`fixture server ${port} stopped during startup`)
            if (res.ok) {
                console.log(`[fixture] server ready (port ${port})`)
                return
            }
        } catch {
            // retry
        }
        await new Promise(r => setTimeout(r, 500))
    }
    throw new Error(`server did not start (port ${port})`)
}

export function stopServer(): void {
    stopFaultProxy()
    stopBlockProxy()
    for (const [port, s] of servers) {
        s.proc.kill()
        try {
            rmSync(s.dataDir, { recursive: true, force: true })
        } catch {
            // windows lock 等
        }
        servers.delete(port)
    }
}

/** D81：鉴权 fixture 的数据目录（故障注入用——如外部裁剪 changes 模拟长离线过期游标） */
export function authServerDataDir(): string {
    const s = servers.get(AUTH_PORT)
    if (!s) throw new Error('auth fixture not started')
    return s.dataDir
}

/** 故障注入副连接也注册正式写入闸，不能因换连接漏掉 v30 的 UDF。 */
export function openAuthServerDb(): DatabaseSync {
    const dataDir = authServerDataDir()
    const db = new DatabaseSync(path.join(dataDir, 'my-favorites.db'))
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    registerReimportGuard(db, path.resolve(dataDir))
    return db
}

// ---------- D81 复核：故障注入代理（测试基建，不进生产代码） ----------
// 位于扩展与鉴权 fixture 之间（3010 → 3008），只干预 POST /api/v1/sync/apply：
//  - fail：整批 503、不转发（网络失败 / 服务端不可用）
//  - drop：转发并等上游处理完（**服务端已提交**）后对客户端回 503（响应丢失）
//  - failKind：指定 kind 的操作不转发、返回合成的 failed 回执（逐条失败不丢操作的验证）
// 用于验证出站队列：opId 复用、成功才出队、失败保留、响应丢失后重放不覆盖后续修改。
export const PROXY_PORT = 3010
export const PROXY_BASE = `http://127.0.0.1:${PROXY_PORT}`
export const fault = {
    apply: 'pass' as 'pass' | 'fail' | 'drop',
    failKind: null as string | null,
}
let proxy: http.Server | null = null

const corsHeadersFor = (req: http.IncomingMessage): Record<string, string> => ({
    'access-control-allow-origin': String(req.headers.origin ?? '*'),
    'access-control-allow-headers': 'Content-Type,Authorization,Idempotency-Key,X-MF-Private,X-MF-Device',
    'access-control-allow-methods': 'GET,HEAD,PUT,POST,DELETE,PATCH',
    'content-type': 'application/json',
})

export async function startFaultProxy(): Promise<void> {
    if (proxy) return
    proxy = http.createServer((req, res) => {
        const isApply = (req.url ?? '').startsWith('/api/v1/sync/apply') && req.method === 'POST'
        if (isApply && fault.apply === 'fail') {
            req.resume()
            res.writeHead(503, corsHeadersFor(req))
            res.end(JSON.stringify({ error: 'injected_failure' }))
            return
        }
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
            let body = Buffer.concat(chunks)
            let synthetic: Array<{ index: number; result: unknown }> = []
            if (isApply && fault.failKind) {
                try {
                    const parsed = JSON.parse(body.toString('utf8')) as { mutations?: unknown[] }
                    const keep: unknown[] = []
                    ;(parsed.mutations ?? []).forEach((m, i) => {
                        if ((m as { kind?: string })?.kind === fault.failKind) {
                            synthetic.push({
                                index: i,
                                result: { kind: fault.failKind, status: 'failed', error: 'injected_failed' },
                            })
                        } else keep.push(m)
                    })
                    if (synthetic.length > 0) body = Buffer.from(JSON.stringify({ ...parsed, mutations: keep }))
                } catch {
                    /* 非 JSON 请求体：原样转发 */
                }
            }
            const forward = () => {
                // 请求头：修正 content-length（failKind 改写体后必须同步，否则上游死等剩余字节）；
                // connection: close + agent:false —— 不复用 keep-alive 连接，避免 SSE 长连与短请求混用连接池死锁
                const fwdHeaders: Record<string, string | string[] | undefined> = {
                    ...req.headers,
                    host: `127.0.0.1:${AUTH_PORT}`,
                    connection: 'close',
                }
                if (!['GET', 'HEAD'].includes(req.method ?? 'GET')) fwdHeaders['content-length'] = String(body.length)
                else delete fwdHeaders['content-length']
                const upstream = http.request(
                    {
                        host: '127.0.0.1',
                        port: AUTH_PORT,
                        method: req.method,
                        path: req.url,
                        headers: fwdHeaders,
                        agent: false,
                    },
                    up => {
                        if (isApply && fault.apply === 'drop') {
                            // 上游已处理完（已提交）→ 丢弃响应：对客户端回 503
                            up.resume()
                            up.on('end', () => {
                                res.writeHead(503, corsHeadersFor(req))
                                res.end(JSON.stringify({ error: 'injected_response_dropped' }))
                            })
                            return
                        }
                        // 响应头：去掉逐跳头，交由 Node 按实际写出重算（合成体 / 管道都安全）
                        const outHeaders = { ...up.headers }
                        delete outHeaders['content-length']
                        delete outHeaders['transfer-encoding']
                        delete outHeaders['connection']
                        delete outHeaders['keep-alive']
                        if (synthetic.length === 0) {
                            res.writeHead(up.statusCode ?? 502, outHeaders)
                            up.pipe(res)
                            return
                        }
                        const parts: Buffer[] = []
                        up.on('data', (c: Buffer) => parts.push(c))
                        up.on('end', () => {
                            let out: Buffer
                            try {
                                const json = JSON.parse(Buffer.concat(parts).toString('utf8')) as { results: unknown[] }
                                for (const s of synthetic.sort((a, b) => b.index - a.index))
                                    json.results.splice(s.index, 0, s.result)
                                out = Buffer.from(JSON.stringify(json))
                            } catch {
                                out = Buffer.concat(parts)
                            }
                            res.writeHead(up.statusCode ?? 502, {
                                ...outHeaders,
                                'content-type': 'application/json',
                                'content-length': String(out.length),
                            })
                            res.end(out)
                        })
                    },
                )
                upstream.setTimeout(30_000, () => {
                    upstream.destroy(new Error('proxy upstream timeout'))
                })
                upstream.on('error', () => {
                    if (!res.headersSent) res.writeHead(502, corsHeadersFor(req))
                    res.end(JSON.stringify({ error: 'proxy_upstream_unreachable' }))
                })
                if (['GET', 'HEAD'].includes(req.method ?? 'GET')) upstream.end()
                else upstream.end(body)
            }
            if (isApply && synthetic.length > 0) {
                // 全部被合成的批次不必转发
                try {
                    const parsed = JSON.parse(body.toString('utf8')) as { mutations?: unknown[] }
                    if ((parsed.mutations ?? []).length === 0) {
                        const results: unknown[] = []
                        for (const s of synthetic.sort((a, b) => a.index - b.index)) results.push(s.result)
                        res.writeHead(200, corsHeadersFor(req))
                        res.end(JSON.stringify({ results, cursor: 0 }))
                        return
                    }
                } catch {
                    /* 走转发 */
                }
            }
            forward()
        })
    })
    await new Promise<void>((resolve, reject) => {
        proxy!.once('error', reject)
        proxy!.listen(PROXY_PORT, '127.0.0.1', () => resolve())
    })
}

export function stopFaultProxy(): void {
    proxy?.close()
    proxy = null
    fault.apply = 'pass'
    fault.failKind = null
}

/** 隔离用例预置服务地址后刷新弹窗。 */
export async function pointExtensionTo(page: import('@playwright/test').Page, base: string): Promise<void> {
    await page.waitForTimeout(400)
    await page.evaluate(url => {
        const host = new URL(url).host
        return browser.storage.local.set({
            serverUrl: url,
            activeServer: url,
            servers: [{ url, label: host, mode: 'self' }],
        })
    }, base)
    await page.reload()
    await page.waitForLoadState()
    await page.waitForTimeout(400)
}

/** 通过 API 预置数据 */
export async function seedViaApi(): Promise<{ slug: string }> {
    const ingest = await fetch(`${BASE}/api/v1/bookmarks/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            idempotencyKey: 'e2e-seed-0001',
            items: [
                { url: 'https://github.com/easeyeah', title: 'GitHub 主页', folderPath: ['开发'] },
                { url: 'https://developer.mozilla.org/zh-CN/', title: 'MDN 文档', folderPath: ['开发'] },
                { url: 'https://bilibili.com', title: '哔哩哔哩', folderPath: ['娱乐'] },
            ],
        }),
    })
    if (!ingest.ok) throw new Error('seed ingest failed')

    // D23 显式发布集合：发布必须带范围（全部非系统目录）
    const folders = (await (await fetch(`${BASE}/api/v1/folders`)).json()) as Array<{
        id: string
        is_system_inbox: number
    }>
    const folderIds = folders.filter(f => f.is_system_inbox !== 1).map(f => f.id)

    const pub = await fetch(`${BASE}/api/v1/nav/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '我的导航站', folderIds }),
    })
    if (!pub.ok) throw new Error(`seed publish failed: HTTP ${pub.status}`)
    const { slug } = (await pub.json()) as { slug: string }
    return { slug }
}

/** 引擎用例预置隔离身份。真实网页登录与工具栏确认由 options-ui 覆盖。 */
export async function attachFixtureAccount(page: import('@playwright/test').Page) {
    const {serverUrl,token}=await page.evaluate(()=>chrome.storage.local.get(['serverUrl','token']))
    if (token) return
    if (![AUTH_BASE,SECONDARY_BASE,PROXY_BASE].includes(serverUrl)) throw new Error('需要隔离测试服务')
    const res=await fetch(serverUrl+'/auth/login',{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...FIXTURE_ADMIN,label:'extension'}),
    })
    if(!res.ok) throw new Error('测试账号不可用')
    const data=await res.json()
    await page.evaluate(async({url,token})=>{
        await chrome.storage.local.set({token,accountName:'admin',serverTokens:{[url]:token},favoritesSync:false,favoritesSyncPref:false})
        const result=await chrome.runtime.sendMessage({type:'setup-inbox'})
        if(result?.error) throw new Error(result.error)
    },{url:serverUrl,token:data.token})
    await page.reload()
}

/** D218：产品面无系统管理；E2E 仅在 MF_ENV=test 夹具下 POST /admin/users 建号 */
export async function createAuthUser(
    username: string,
    password: string,
): Promise<{ token: string; userId: string }> {
    const adminLogin = await fetch(`${AUTH_BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...FIXTURE_ADMIN, label: 'e2e-admin' }),
        signal: AbortSignal.timeout(5000),
    })
    if (!adminLogin.ok) throw new Error(`admin login failed (${adminLogin.status})`)
    const { token: adminToken } = (await adminLogin.json()) as { token: string }
    const created = await fetch(`${AUTH_BASE}/api/v1/admin/users`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ username, password }),
        signal: AbortSignal.timeout(5000),
    })
    if (!created.ok) throw new Error(`create user failed (${created.status})`)
    const login = await fetch(`${AUTH_BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password, label: 'e2e-user' }),
        signal: AbortSignal.timeout(5000),
    })
    if (!login.ok) throw new Error(`user login failed (${login.status})`)
    const { token } = (await login.json()) as { token: string }
    const me = await fetch(`${AUTH_BASE}/api/v1/auth/me`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
    })
    const { userId } = (await me.json()) as { userId: string }
    return { token, userId }
}
