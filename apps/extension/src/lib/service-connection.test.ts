import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SELFHOSTED_ORIGIN, discoverLocalSelfhosted, disconnectService, officialCloudOrigin, probeService, selectService, serviceOrigin } from './service-connection'
import type { ExtensionConfig } from './api'

const { read, save, paused } = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn(), paused: vi.fn() }))
vi.mock('./api', () => ({ getConfig: read, saveConfig: save, trackEvent: vi.fn() }))
vi.mock('./browser-write-pause', () => ({ isBrowserWritePaused: paused }))

const first = 'https://a.example'
const second = 'https://b.example'
const request = vi.fn<typeof fetch>()
let cfg: ExtensionConfig
beforeEach(() => {
    vi.clearAllMocks()
    cfg = {
        serverUrl: first,
        token: 'a',
        serverTokens: { [first]: 'a', [second]: 'b' },
        favoritesSync: true,
        servers: [{ url: first, label: 'A' }],
    }
    read.mockImplementation(async () => structuredClone(cfg))
    save.mockImplementation(async patch => {
        Object.assign(cfg, patch)
    })
    paused.mockResolvedValue(false)
    request.mockImplementation(async () => Response.json({ ok: true }))
    vi.stubGlobal('fetch', request)
})
afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
})
it('地址只允许 HTTP(S) 源，去掉末尾斜杠，保留非默认端口', () => {
    expect(serviceOrigin(' https://NAS.example:9443/ ')).toBe('https://nas.example:9443')
    for (const invalid of [
        'file:///a',
        'https://user@a',
        'http://a/x',
        'http://a?x',
        'https://a#x',
        'https://a\\b',
        'nas',
    ])
        expect(() => serviceOrigin(invalid)).toThrow('服务地址')
})
it('本机自部署默认地址固定为回环 3000 端口', () => {
    expect(DEFAULT_SELFHOSTED_ORIGIN).toBe('http://127.0.0.1:3000')
})
it('探测到本机自部署时返回实际地址，失败时保持空白', async () => {
    request.mockImplementation(async () => Response.json({ ok: true, deployment: 'selfhosted' }))
    expect(await discoverLocalSelfhosted()).toBe(DEFAULT_SELFHOSTED_ORIGIN)
    request.mockRejectedValue(new Error('offline'))
    expect(await discoverLocalSelfhosted()).toBe('')
})
it('官方云入口只预填显式配置的 HTTPS 源', () => {
    for (const invalid of ['', 'http://cloud.example', 'https://cloud.example/path']) {
        vi.stubEnv('VITE_MF_OFFICIAL_CLOUD_URL', invalid)
        expect(officialCloudOrigin()).toBe('')
    }
    vi.stubEnv('VITE_MF_OFFICIAL_CLOUD_URL', 'https://cloud.example/')
    expect(officialCloudOrigin()).toBe('https://cloud.example')
})

it('测试不改变当前身份，不带令牌，不跟随重定向，localhost 失败仅回退精确主机', async () => {
    request.mockRejectedValueOnce(new Error('offline'))
    expect((await probeService('http://localhost:3900')).url).toBe('http://127.0.0.1:3900')
    expect(request.mock.calls[0]?.[1]).toMatchObject({ credentials: 'omit', redirect: 'error' })
    expect(request.mock.calls[0]?.[1]?.headers).toBeUndefined()
    request.mockRejectedValueOnce(new Error('offline'))
    await expect(probeService('https://localhost.example')).rejects.toThrow('无法连接')
    expect(request).toHaveBeenCalledTimes(3)
    expect(save).not.toHaveBeenCalled()
})
it('localhost 探测成功后仍保存 127.0.0.1', async () => {
    request.mockImplementation(async () => Response.json({ ok: true, deployment: 'selfhosted' }))
    expect((await probeService('http://localhost:3900')).url).toBe('http://127.0.0.1:3900')
    expect(save).not.toHaveBeenCalled()
})
it('同服务保留同步，切换只使用目标地址的凭据，断开不清空其他服务', async () => {
    await selectService({ ...cfg }, first)
    expect(cfg.favoritesSync).toBe(true)
    await selectService({ ...cfg }, second)
    expect(cfg).toMatchObject({ token: 'b', favoritesSync: false, serverUrl: second })
    await disconnectService({ ...cfg })
    expect(cfg.token).toBe('')
    expect(cfg.serverTokens).toEqual({ [first]: 'a' })
    expect(request.mock.calls.at(-1)?.[1]?.headers).toEqual({ authorization: 'Bearer b' })
})
it('先核对所选部署类型，再更新保存的服务身份', async () => {
    request.mockImplementation(async () => Response.json({ ok: true, form: 'self-hosted', deployment: 'cloud' }))
    await expect(selectService({ ...cfg }, first, 'selfhosted')).rejects.toThrow('此地址识别为官方云')
    expect(save).not.toHaveBeenCalled()
    await selectService({ ...cfg }, first, 'cloud')
    expect(cfg.servers).toEqual([{ url: first, label: 'A', mode: 'cloud', deployment: 'cloud' }])
})

it('离线仍清除本机身份并报告未撤销，移除历史地址不会改变当前身份', async () => {
    await disconnectService({ ...cfg }, second)
    expect(cfg).toMatchObject({ token: 'a', favoritesSync: true })
    request.mockRejectedValueOnce(new Error('offline'))
    expect(await disconnectService({ ...cfg })).toBe(false)
    expect(cfg).toMatchObject({ token: '', favoritesSync: false })
})
it('拒绝重导中切服、移除和过期页面断开新账号', async () => {
    paused.mockResolvedValue(true)
    await expect(selectService({ ...cfg }, second)).rejects.toThrow('重导')
    await expect(disconnectService({ ...cfg }, first)).rejects.toThrow('重导')
    paused.mockResolvedValue(false)
    await expect(disconnectService({ ...cfg, token: 'old' })).rejects.toThrow('账号已变化')
    expect(save).not.toHaveBeenCalled()
})
