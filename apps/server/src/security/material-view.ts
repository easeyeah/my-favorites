/**
 * D167 资料查看访问凭证：HttpOnly Cookie（替代 D161 的短期签名查询链接）。
 *
 * 背景：D161 用 10 分钟签名查询参数（?v=签名&e=过期）做新页签鉴权——链接本身变成一次性的，
 * 页签保存/稍后再开就「查看链接无效」（用户实测炸点：「链接都是临时的吗」）。
 *
 * 现机制：已鉴权的 view-link 端点签发 **8 小时 HMAC Cookie**（绑定租户，Path=/materials，
 * HttpOnly + SameSite=Lax）——文档 URL 变成稳定地址 `/materials/:id/view`（无查询参数，
 * 可收藏可粘贴），同浏览器凭证有效期内长期有效；过期后提示页引导回资料库重新打开（自动续期）。
 * 凭证粒度 = 租户级：Cookie 覆盖该用户全部资料文档的查看与 .md 下载（id 为 UUID 不可猜测，
 * 路径限定 /materials）；私密资料的签发仍受「显示私密」闸（签发 404 即无凭证），已签发
 * Cookie 在有效期内按属主权限查看自己的资料。
 *
 * 密钥复用部署级 nav_cookie_secret（D161 起为唯一部署级 HMAC 密钥）。Cookie 形态与导航站
 * 访问凭证（DEV-01）同族：HttpOnly + Path 限定 + 短期 HMAC。
 */
import { materialBrandMark, materialFavicon } from '../views/material-brand'
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Store } from '../db/store'
import type { Registry } from '../db/registry'
import { deploymentHmacSecret } from './nav-auth'

/** 凭证有效期：8 小时（与导航站访问凭证同口径）；每次从资料库打开自动续期 */
export const MATERIAL_VIEW_TTL_MS = 8 * 3600_000
export const MATERIAL_VIEW_COOKIE = 'mf_view'

function payload(uid: string, exp: number): string {
    return `mv|${uid}|${exp}`
}

export interface MaterialViewCookie {
    /** Cookie 值（`<过期毫秒>|<签名>`），供 Set-Cookie 组装 */
    value: string
    /** Max-Age（秒） */
    maxAge: number
    /** 过期时间戳（ms），供响应体回显 */
    expiresAt: number
}

/** 签发租户级查看凭证（绑定 uid；不绑定单条资料——Cookie 覆盖该用户全部资料文档） */
export function signMaterialView(store: Store, registry: Registry, uid: string): MaterialViewCookie {
    const exp = Date.now() + MATERIAL_VIEW_TTL_MS
    const sig = createHmac('sha256', deploymentHmacSecret(store, registry))
        .update(payload(uid, exp))
        .digest('hex')
        .slice(0, 40)
    return { value: `${uid}|${exp}|${sig}`, maxAge: MATERIAL_VIEW_TTL_MS / 1000, expiresAt: exp }
}

/** 从 Cookie 头提取 mf_view 值 */
export function readViewCookie(cookieHeader: string | undefined): string | undefined {
    if (!cookieHeader) return undefined
    for (const part of cookieHeader.split(';')) {
        const trimmed = part.trim()
        if (trimmed.startsWith(`${MATERIAL_VIEW_COOKIE}=`)) return trimmed.slice(MATERIAL_VIEW_COOKIE.length + 1)
    }
    return undefined
}

/** 校验 Cookie：签名与过期通过 → 返回租户 uid；否则 null（调用方给人话提示页，不区分原因给攻击者） */
export function verifyMaterialView(store: Store, registry: Registry, value: string | undefined): string | null {
    if (!value) return null
    // Cookie 值形态：<uid>|<过期毫秒>|<签名>（uid 进签名也进值——校验按值重算）
    const parts = value.split('|')
    if (parts.length !== 3) return null
    const uid = parts[0] ?? ''
    const exp = Number(parts[1])
    const sig = parts[2] ?? ''
    if (!uid || !Number.isFinite(exp) || exp < Date.now() || !sig) return null
    const expected = createHmac('sha256', deploymentHmacSecret(store, registry))
        .update(payload(uid, exp))
        .digest('hex')
        .slice(0, 40)
    try {
        if (!timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) return null
    } catch {
        return null
    }
    return uid
}

/** 过期/无效时的人话提示页（含回资料库入口——面向已打开的页签，非 API 调用方） */
export function materialViewErrorHtml(reason: 'expired' | 'invalid'): string {
    const text = reason === 'expired' ? '查看访问凭证已过期——回到资料库重新打开即可续期。' : '查看访问凭证无效，请回到资料库重新打开。'
    return [
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>链接已过期</title>',
        materialFavicon,
        '<style>p img{vertical-align:middle;margin-right:8px}body{font:15px/1.7 -apple-system,"PingFang SC",sans-serif;color:#52525b;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f7f7f8}p{background:#fff;border-radius:14px;box-shadow:0 1px 2px rgba(16,24,40,.06);padding:22px 30px}a{color:#4f46e5}</style>',
        `</head><body><p>${materialBrandMark}${text} <a href="/#materials">打开资料库</a></p></body></html>`,
    ].join('\n')
}
