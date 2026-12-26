import { canonicalServiceOrigin, sameServiceOrigin, tokenForServiceOrigin } from '@mf/shared'
import { extensionClientHeaders, getConfig, saveConfig, trackEvent, type ExtensionConfig } from './api'
import { getDeviceId } from './device'
import { rememberFavoritesSyncPref } from './favorites-sync-default'
import { shouldDeferDefaultSync } from './onboarding'
import { isBrowserWritePaused } from './browser-write-pause'
import { tokenDigest } from './token-digest'
import { trackExtensionEvent } from './analytics'
import { deriveDeployment } from './capabilities'

export const PAIR_HASH = '#settings/browser?pair=1'
export const RETRY = '连接请求已失效，请回到管理台重新打开插件。'
const FETCH_MS = 5000
export async function makeChallenge() {
    const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, '0')).join('')
    return { secret, challenge: await tokenDigest(secret) }
}

async function exchange(origin: string, secret: string, step: 'preview' | 'confirm', token?: string) {
    const response = await fetch(origin + '/auth/browser-pair', {
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(FETCH_MS),
        headers: {
            'content-type': 'application/json',
            ...(await extensionClientHeaders()),
            ...(token ? { authorization: 'Bearer ' + token } : {}),
        },
        body: JSON.stringify({ secret, step, clientId: await getDeviceId({ register: false }) }),
    })
    const result = (await response.json()) as { token?: string; username: string; userId: string; hint?: string; reused?: boolean }
    if (!response.ok || !result.username) throw new Error(result.hint || RETRY)
    return result
}

async function check(cfg: ExtensionConfig, origin: string) {
    const current = await getConfig()
    if (
        !sameServiceOrigin(current.serverUrl, cfg.serverUrl) ||
        current.resumeAccount !== cfg.resumeAccount ||
        current.token !== cfg.token ||
        tokenForServiceOrigin(current.serverTokens, origin) !== tokenForServiceOrigin(cfg.serverTokens, origin) ||
        (await isBrowserWritePaused())
    )
        throw new Error('插件连接已变化或正在重导，请稍后重新连接。')
    return current
}

export const accountDigest = (origin: string, userId: string) =>
    tokenDigest(JSON.stringify([canonicalServiceOrigin(origin), userId]))

export async function connectAccount(
    cfg: ExtensionConfig,
    origin: string,
    secret: string,
    tabId: number,
    resume?: string,
) {
    if (cfg.token && !sameServiceOrigin(cfg.serverUrl, origin)) throw new Error('插件已连接其他服务，请先断开原连接。')
    const token = cfg.token || tokenForServiceOrigin(cfg.serverTokens, origin)
    await check(cfg, origin)
    const { username, userId } = await exchange(origin, secret, 'preview', token)
    if (resume && (!userId || (await accountDigest(origin, userId)) !== resume)) throw new Error('identity_mismatch')
    await check(cfg, origin)
    const tab = await chrome.tabs.get(tabId)
    if (!tab.url || !tab.active) throw new Error(RETRY)
    const tabUrl = new URL(tab.url)
    if (tabUrl.pathname !== '/' || tabUrl.search || tabUrl.hash !== PAIR_HASH || !sameServiceOrigin(tabUrl.origin, origin))
        throw new Error(RETRY)
    const result = await exchange(origin, secret, 'confirm', token)
    const current = await check(cfg, origin)
    const next = result.reused ? token : result.token
    if (!next || username !== result.username) throw new Error(RETRY)
    if (!current.token) {
        const servers = current.servers ?? []
        const serviceUrl = canonicalServiceOrigin(origin)
        const known = servers.find(s => sameServiceOrigin(s.url, serviceUrl))
        let deployment = known?.deployment
        if (!deployment) {
            try {
                const res = await fetch(origin + '/healthz', {
                    credentials: 'omit',
                    redirect: 'error',
                    signal: AbortSignal.timeout(2000),
                })
                if (res.ok) deployment = deriveDeployment(await res.json())
            } catch {
                // 旧服务/网络受限：按自建兼容，不阻塞连接
            }
        }
        deployment = deployment ?? 'selfhosted'
        const mode = deployment === 'cloud' ? ('cloud' as const) : ('self' as const)
        if (!known) servers.push({ url: serviceUrl, label: new URL(serviceUrl).host, mode, deployment })
        else {
            known.mode = mode
            known.deployment = deployment
        }
        await saveConfig({
            serverUrl: serviceUrl,
            activeServer: serviceUrl,
            servers,
            serverMode: mode,
            deployment,
            accountName: username,
            resumeAccount: '',
            token: next,
            serverTokens: { ...current.serverTokens, [serviceUrl]: next },
        })
        const nextCfg = await getConfig()
        if (nextCfg.favoritesSyncPref !== false) {
            await rememberFavoritesSyncPref(true)
            if (!(await shouldDeferDefaultSync())) {
                const { setFavoritesSync } = await import('./sync')
                await setFavoritesSync(true, { wait: false }).catch(err =>
                    console.warn('连接后未能开启默认同步', String(err).slice(0, 200)),
                )
            }
        }
        void trackExtensionEvent(
            {
                serverUrl: origin,
                token: next,
                accountName: username,
                deployment,
                serverMode: mode,
            },
            'connection_result',
            { ok: true, method: 'auto' },
            'extension',
        )
        void trackEvent('operation_finished', { kind: 'connect', ok: true, durationMs: 0 }, 'extension')
    }
    return { username, created: !current.token }
}
