/**
 * 死链探测内核（F5 维护的判定层）：单跳探测 → 确认判定 → 单条书签落库。
 *
 * 判定策略（D248）：只给出确认结果。
 * normal = 未能确认打不开（含 2xx–3xx，以及 403 / 超时 / 登录墙等不确定结果）；
 * dead = 404/410、确定性 DNS 失败、连接拒绝、HTTP 521 源站不可用。
 * 不再写入 suspect：服务端一次探测回答不了「用户浏览器能否打开」。
 * DEV-04（2026-11-18）：探测走统一 guardedFetch（IP 校验 + 连接固定 + 每跳重新校验 +
 * 超时预算），不再用原生 fetch 自动跟随重定向绕过网络守卫。
 * D134：确定性 NXDOMAIN（ENOTFOUND）→ dead；暂态（EAI_AGAIN 等）不判死。
 * 隐私域书签不自动探测（探测行为本身会向第三方暴露该域名在册）。
 *
 * 消费方：MaintenanceService（调度涓流）与 LinkCheckTaskService（管理台后台任务）
 * 共用同一份 probeBookmark——两条路径的判定与落库必须一致（D105 收口）。
 */
import type { Store, BookmarkRow } from '../../db/store'
import {
    fetchGuardConfigFromEnv,
    guardedFetch,
    ipCoveredByAllowlist,
    GuardError,
    type FetchGuardConfig,
} from '../../security/fetch-guard'
import { checkPrivacy } from '@mf/shared'

export interface LinkCheckResult {
    id: string
    url: string
    /** 书签标题（报告快照：书签删除后仍可见当时标题） */
    title?: string
    verdict: 'normal' | 'dead'
    detail: string
    /** 原型 14 报告明细：📸 有快照 → 直接回看入口（失效≠丢失） */
    hasSnapshot?: boolean
    folderName?: string | null
    added_at?: string
}

/** 单跳探测结果：HTTP 状态码或失败类别（可解释原因，用于报告明细） */
type ProbeOutcome =
    | { kind: 'http'; status: number }
    | { kind: 'timeout' | 'unreachable' | 'blocked' | 'dns_transient' }

async function probe(
    url: string,
    method: 'HEAD' | 'GET',
    guardConfig: FetchGuardConfig,
    timeoutMs = 8000,
): Promise<ProbeOutcome> {
    try {
        const res = await guardedFetch(
            url,
            guardConfig,
            {
                method,
                headers: { 'user-agent': 'my-favorites-bot/0.2 (+https://github.com/easeyeah/my-favorites)' },
            },
            { timeoutMs, maxRedirects: 5, totalTimeoutMs: timeoutMs * 2 },
        )
        const status = res.status
        res.dispose() // 只取状态码，立即释放连接（HEAD/GET 不需要内容时尽快回收）
        return { kind: 'http', status }
    } catch (err) {
        const name = (err as Error).name
        const msg = String(err)
        if (name === 'GuardError' || msg.includes('fetch blocked')) {
            // D134：DNS 解析失败 ≠ 网络策略拦截——确定性 NXDOMAIN 可判死，暂态故障保守 suspect。
            // 此前一律折叠 blocked → suspect「网络策略拦截」，域名过期这类最常见死因永不判 dead 且文案误导。
            if (err instanceof GuardError && err.guardResult.reason === 'dns_unresolved') {
                return err.guardResult.detail === 'ENOTFOUND' ? { kind: 'unreachable' } : { kind: 'dns_transient' }
            }
            return { kind: 'blocked' }
        }
        if (msg.includes('ENOTFOUND') || msg.includes('EAI_AGAIN') || msg.includes('ECONNREFUSED')) {
            return { kind: 'unreachable' }
        }
        return { kind: 'timeout' }
    }
}

/** Cloudflare 源站不可用。与 404 一样能确认页面当前打不开（D248）。 */
export const LINK_CHECK_ORIGIN_DOWN_STATUS = 521
/** 站点明确不接受 HEAD 后，同一主机在此时长内直接 GET，避免每条都先打一次无效 HEAD。 */
export const LINK_CHECK_HEAD_SKIP_TTL_MS = 6 * 60 * 60 * 1000
const HEAD_UNSUPPORTED_STATUS = new Set([403, 405, 501])
const headSkipUntil = new Map<string, number>()

function hostKey(url: string): string {
    try {
        return new URL(url).host.toLowerCase()
    } catch {
        return url
    }
}

function shouldSkipHead(url: string): boolean {
    const until = headSkipUntil.get(hostKey(url))
    return until !== undefined && until > Date.now()
}

function rememberHeadUnsupported(url: string): void {
    headSkipUntil.set(hostKey(url), Date.now() + LINK_CHECK_HEAD_SKIP_TTL_MS)
}

/** 测试用：清空 HEAD 跳过缓存，避免用例互相污染。 */
export function resetLinkProbeCache(): void {
    headSkipUntil.clear()
}

/**
 * 确认判定：HEAD 先行，异常才 GET 复验（省 80% 请求成本，技术方案 §6 F5.1）。
 * 只返回 normal / dead。403、超时、内网拦截等不确定结果记为 normal，不进入失效列表。
 * 同一主机若已确认不接受 HEAD，后续条目直接 GET。
 */
export async function checkLink(
    url: string,
    guardConfig: FetchGuardConfig = fetchGuardConfigFromEnv(),
): Promise<{ verdict: LinkCheckResult['verdict']; detail: string }> {
    if (!shouldSkipHead(url)) {
        const head = await probe(url, 'HEAD', guardConfig)
        if (head.kind === 'http' && head.status >= 200 && head.status < 400) {
            return { verdict: 'normal', detail: `HTTP ${head.status}` }
        }
        if (head.kind === 'http' && HEAD_UNSUPPORTED_STATUS.has(head.status)) {
            rememberHeadUnsupported(url)
        }
    }

    const get = await probe(url, 'GET', guardConfig)
    if (get.kind === 'http') {
        if (get.status >= 200 && get.status < 400) return { verdict: 'normal', detail: `HTTP ${get.status}` }
        if (get.status === 404 || get.status === 410)
            return { verdict: 'dead', detail: `HTTP ${get.status} 页面不存在` }
        if (get.status === LINK_CHECK_ORIGIN_DOWN_STATUS)
            return { verdict: 'dead', detail: `HTTP ${LINK_CHECK_ORIGIN_DOWN_STATUS} 源站不可用` }
        return { verdict: 'normal', detail: `HTTP ${get.status}` }
    }
    if (get.kind === 'unreachable') return { verdict: 'dead', detail: 'DNS 解析失败（域名不存在）或连接被拒' }
    return { verdict: 'normal', detail: get.kind === 'blocked' ? '网络策略拦截，未能确认' : '未能确认页面是否可打开' }
}

export interface LinkCheckProgressItem {
    /** 序号（1 起） */
    i: number
    id: string
    title: string
    /** 域名级展示（不外泄完整 URL 到前端日志面） */
    host: string
    verdict: LinkCheckResult['verdict']
    /** 为什么打不开：HTTP 状态 / DNS / 连接 / 超时 */
    detail: string
}

/**
 * 单条书签探测内核（D105 收口：调度涓流与后台任务共用同一判定与落库逻辑，
 * 修复前三问②——两条路径行为必须一致，不能各写一份）。
 * 隐私拦截条目：不探测（红线②），但落 last_checked_at + last_fail_reason——
 * 既是「为什么没检」的可解释记录，也让后台任务的待检判据（last_checked_at < started_at）
 * 天然排除它们（否则批查询永远取回同一批 → 空转）。
 */
export async function probeBookmark(
    store: Store,
    bm: BookmarkRow,
    guardConfig: FetchGuardConfig,
): Promise<LinkCheckResult & { skipped: boolean }> {
    const rules = store.privacyRules()
    // 隐私红线：隐私域书签不自动探测（探测即向第三方发送"该域名在册"信号）。
    // 例外：部署显式 allowlist 且目标为字面内网 IP（如自建 NAS 服务）时放行——
            // 网络层守卫仍逐跳校验；域名主机不预放行（守卫拒绝时不判死）。
    const privacy = checkPrivacy('server_fetch', bm.url_raw, rules, {
        isPrivateBookmark: bm.is_private === 1,
    })
    let explicitlyAllowed = false
    if (!privacy.allowed) {
        try {
            explicitlyAllowed = ipCoveredByAllowlist(new URL(bm.url_raw).hostname.toLowerCase(), guardConfig)
        } catch {
            explicitlyAllowed = false
        }
    }
    if (!privacy.allowed && !explicitlyAllowed) {
        const detail = `隐私策略拦截（${privacy.reason}）：不自动探测，保留人工检查`
        store.updateBookmark(bm.id, { last_checked_at: new Date().toISOString(), last_fail_reason: detail })
        return {
            id: bm.id,
            url: bm.url_raw,
            title: bm.title,
            verdict: 'normal',
            detail,
            hasSnapshot: store.hasSnapshot(bm.id),
            folderName: store.getFolder(bm.folder_id)?.name ?? null,
            added_at: bm.added_at,
            skipped: true,
        }
    }
    const { verdict, detail } = await checkLink(bm.url_raw, guardConfig)
    let finalDetail = detail
    if (verdict === 'normal' && bm.status === 'dead') {
        finalDetail = `${detail} · 复活检测：原页已恢复`
    }
    store.updateBookmark(bm.id, {
        status: verdict,
        last_checked_at: new Date().toISOString(),
        suspect_streak: 0,
        last_fail_reason: verdict === 'dead' ? detail : null,
    })
    return {
        id: bm.id,
        url: bm.url_raw,
        title: bm.title,
        verdict,
        detail: finalDetail,
        hasSnapshot: store.hasSnapshot(bm.id),
        folderName: store.getFolder(bm.folder_id)?.name ?? null,
        added_at: bm.added_at,
        skipped: false,
    }
}
