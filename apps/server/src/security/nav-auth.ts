/**
 * DEV-01 导航站访问凭证：密码不再走查询参数（?p= 会进入日志/referrer/历史记录）。
 * POST 验证成功后签发短期 HMAC 凭证（HttpOnly Cookie），绑定 slug + revision + 过期时间：
 *  - 改密/重新发布/撤销发布 → revision bump → 旧凭证全部失效；
 *  - Cookie 限定 Path=/s/<slug>、HttpOnly、SameSite=Lax；https 部署加 Secure；
 *  - 密码验证与管理员登录分别限速（key 不同，见 routes/auth.ts 与 routes/nav-site.ts）。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Store } from '../db/store'
import type { Registry } from '../db/registry'

/** 凭证有效期：8 小时（短期，限定站点） */
const ACCESS_TTL_MS = 8 * 3600_000

export const NAV_ACCESS_COOKIE = (slug: string): string => `mf_nav_${slug}`

/**
 * HMAC 密钥（D67：部署级状态 → registry 主库承载）。
 * 云端形态下签发（/s/:slug/auth 无用户上下文）与验证（/s/:slug 带站点属主上下文）
 * 必须用同一把密钥，不能随用户库走。
 * D161：改名导出为部署级共享密钥——资料查看链接签名（security/material-view.ts）复用同一把，
 * 不另起第二把部署级密钥。
 */
export function deploymentHmacSecret(store: Store, registry: Registry): string {
    const key = registry.getSetting('nav_cookie_secret')
    if (key) return key
    // 首次生成并持久化（重启后已发凭证不失效；不写日志/不下发前端）
    const generated = randomBytes(32).toString('hex')
    registry.setSetting('nav_cookie_secret', generated)
    return generated
}

function hmacSecret(store: Store, registry: Registry): string {
    return deploymentHmacSecret(store, registry)
}

export function signNavAccess(store: Store, registry: Registry, slug: string, revision: number): string {
    const exp = Date.now() + ACCESS_TTL_MS
    const payload = `${slug}|${revision}|${exp}`
    const sig = createHmac('sha256', hmacSecret(store, registry)).update(payload).digest('hex')
    return `${exp}|${sig}`
}

export function verifyNavAccess(
    store: Store,
    registry: Registry,
    slug: string,
    revision: number,
    value: string | undefined,
): boolean {
    if (!value) return false
    const parts = value.split('|')
    if (parts.length !== 2) return false
    const exp = Number(parts[0])
    const sig = parts[1] ?? ''
    if (!Number.isFinite(exp) || exp < Date.now()) return false
    const payload = `${slug}|${revision}|${exp}`
    const expected = createHmac('sha256', hmacSecret(store, registry)).update(payload).digest('hex')
    try {
        return timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))
    } catch {
        return false
    }
}

/** Set-Cookie 值（手工拼装，避免依赖 cookie 库；https 判定由调用方传入 isSecure） */
export function navAccessCookieHeader(slug: string, value: string, isSecure: boolean): string {
    return [
        `${NAV_ACCESS_COOKIE(slug)}=${value}`,
        'Path=/s/' + slug,
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${Math.floor(ACCESS_TTL_MS / 1000)}`,
        ...(isSecure ? ['Secure'] : []),
    ].join('; ')
}
