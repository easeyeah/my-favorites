/**
 * D43 敏感宿主启发式判定（2026-11-20 立项 · D123 词表治理）
 *
 * 产品立场：不做道德判断，只做工程规避——**不外发、不误伤功能、不误发布**。
 * 用途（三道防线的前两道）：
 *  1. 整理建批前命中项不进 LLM 批次（供应商审核是整包拒收，一颗毒丸废掉整次整理）；
 *  2. 「敏感内容旁路」功能点据此全库标私密；
 *  3. 后漏项由 organize 的事后二分隔离兜底（错误码识别见 @mf/ai isLlmContentModeration）。
 *
 * 词表原则（纯数据、可审计）：
 *  - 通用词素优先：只收录在正规站点名里几乎不出现的 token；
 *  - **实证站点词素（D122 新增段）**：2026-12-01 真实库盘点发现，成人站大量使用一次性杂讯域名
 *    （hgsp99 / biluba / sstuku50 / 随机 xyz 子域…），通用词素覆盖率 1/81——纯词素原则在该数据形态下失效。
 *    实证段收录从真实漏判清单提炼的**域名特征片段**（非完整站点名，子域/路径变化仍可命中），
 *    每条可审计、可删除；误伤代价不变（误标私密可查可撤销）；
 *  - 宁可漏判（漏判由整理任务保护计数与「未归类」兜住，并由体检发现），不可滥判；
 *  - 解析失败的 URL 返回 false：不可解析场景已被隐私门按保守处理覆盖（isPrivacyDomain）。
 *
 * D123 用户词表：内置词表之外，用户可在设置页增删自己的词素（`sensitive_word` 表），
 * 按参数传入本模块——内置常量保持纯数据，用户输入走 `normalizeSensitiveWord` 归一化。
 */

/** 「私人收藏」目录名——旁路功能的投递目标（三端共用常量，避免文案漂移） */
export const PRIVATE_FOLDER_NAME = '私人收藏'

/**
 * host 任意位置包含即命中：这些词素在正规站点名里几乎不出现在词中，
 * 子串匹配误伤概率可忽略（xxx 三连字符正常域名不会出现）。
 */
export const HOST_CONTAINS_TOKENS = [
    'porn',
    'hentai',
    'xxx',
    'nsfw',
    'eroge',
    'nude',
    'naked',
    'sext',
    'fuck',
    'fetish',
    // D122 通用词素补充：
    'fap', // fikfapcams 等直播/短视频站通用词素
    'xhamster',
    'xvideos',
    // D122 实证站点词素段（来源 = preview-eval 真实库盘点，2026-12-01；按域名特征片段收录）：
    'biluba', // 必撸吧系列
    'hgsp', // hgsp99 等“花园”系列
    'hsex', // h+sex 复合词（"sex" 纯子串会误伤 essex.ac.uk，故收录复合词）
    'tiktoksex', // TikTok 成人版（复合词收录）
    'lsjbk', // 老司机宝库（netlify 杂讯宿主）
    'welfarehub', // 「夜色小视频」图库站
    'xiaoyakankan', // 小鸭看看（三级片站）
    'xiaobi', // 蝌蚪窝/小逼系列
    'sstuku', // 色色图库（sstuku50.xyz）
    'xhchannel', // xHamster 国内镜像
    'photos18', // 色情圖片網（photos18.com）
    'xvzz', // XVIDEOS 国内免翻墙镜像
    'asiamodel', // 亚洲模特成人写真
    'aamodel', // 同上换域
    'jpnst', // 「极品女神图」站
    'ririgan', // 国产香蕉97系列（ririgan11.buzz）
    'xnii', // 免費成人視頻短域
    'fikfap', // FikFap 成人直播
    '1024new', // 1024 视频社区（含 punycode 变体域名）
]

/**
 * 仅当 host 的某个点分标签**以词素开头**才命中：sex/jav 类短词做子串会误伤
 * （essex、javascript），限定前缀后假阳性大幅收窄。
 * jav 额外排除 java 前缀——javascript/javadev 类开发者域名不是敏感站。
 */
export const LABEL_PREFIX_TOKENS = ['sex', 'jav', 'nude', 'porn'] as const
const LABEL_PREFIX_EXCLUDE: Record<string, string> = { jav: 'java' }

/** 成人专用顶级域（注册即表明用途，直接按后缀命中） */
export const SENSITIVE_TLDS = ['.xxx', '.porn', '.adult', '.sex'] as const

/** 设置页可读的内置规则分组。数组直接复用判定引擎数据，避免展示清单和实际规则漂移。 */
export const SENSITIVE_BUILTIN_RULES = {
    hostContains: HOST_CONTAINS_TOKENS,
    labelPrefixes: LABEL_PREFIX_TOKENS,
    sensitiveTlds: SENSITIVE_TLDS,
} as const

export type SensitiveBuiltinRules = {
    hostContains: readonly string[]
    labelPrefixes: readonly string[]
    sensitiveTlds: readonly string[]
}

/** 内置词表条数（设置页只读展示用；不含用户词素） */
export const SENSITIVE_BUILTIN_COUNT =
    SENSITIVE_BUILTIN_RULES.hostContains.length +
    SENSITIVE_BUILTIN_RULES.labelPrefixes.length +
    SENSITIVE_BUILTIN_RULES.sensitiveTlds.length

export interface SensitiveWordOptions {
    /** 用户词表（`normalizeSensitiveWord` 归一化后的片段；host 或标题任意位置包含即命中） */
    words?: readonly string[]
}

export type SensitiveMatchKind = 'tld' | 'contains' | 'label_prefix' | 'user'

export interface SensitiveMatch {
    kind: SensitiveMatchKind
    token: string
}

function hostOf(url: string): string | null {
    try {
        return new URL(url.trim()).hostname.toLowerCase()
    } catch {
        return null // 解析失败交由隐私门保守处理，本函数不判
    }
}

/**
 * 命中详情（内置三段 + 用户词表）。纯本地字符串判定，零网络、零内容读取。
 * 用户词素同时作用于 host 与标题——中文标题词（探花/黑料…）对这批数据比域名更精确。
 */
export function matchSensitiveHost(url: string, opts?: SensitiveWordOptions): SensitiveMatch | null {
    const host = hostOf(url)
    const tld = host ? SENSITIVE_TLDS.find(t => host.endsWith(t)) : undefined
    if (tld) return { kind: 'tld', token: tld }
    const contains = host ? HOST_CONTAINS_TOKENS.find(t => host.includes(t)) : undefined
    if (contains) return { kind: 'contains', token: contains }
    if (host) {
        for (const label of host.split('.')) {
            for (const token of LABEL_PREFIX_TOKENS) {
                const excluded = LABEL_PREFIX_EXCLUDE[token]
                if (excluded && label.startsWith(excluded)) continue
                if (label.startsWith(token)) return { kind: 'label_prefix', token }
            }
        }
    }
    for (const w of opts?.words ?? []) {
        if (w && host?.includes(w)) return { kind: 'user', token: w }
    }
    return null
}

/** host 是否命中敏感宿主启发式（matchSensitiveHost 的布尔薄壳）。 */
export function isSensitiveHost(url: string, opts?: SensitiveWordOptions): boolean {
    return matchSensitiveHost(url, opts) !== null
}

/** 用户词素是否在标题中命中（中文标题词不适用于 host 匹配）。 */
export function matchSensitiveTitle(title: string, opts?: SensitiveWordOptions): SensitiveMatch | null {
    const t = (title ?? '').toLowerCase()
    if (!t) return null
    for (const w of opts?.words ?? []) {
        if (w && t.includes(w)) return { kind: 'user', token: w }
    }
    return null
}

/** URL 或标题命中（gate / 旁路 / 体检三处共用，避免各自拼装）。 */
export function isSensitiveContent(url: string, title: string, opts?: SensitiveWordOptions): boolean {
    return isSensitiveHost(url, opts) || matchSensitiveTitle(title, opts) !== null
}

/**
 * 用户词素归一化（`sensitive_word.pattern` 落库口径）：
 * 支持粘贴完整 URL（取 host）、去 www、去首尾点、转小写；允许中文（标题词）；
 * 长度 2–32；含空白 / 斜杠 / 查询串则拒绝（返回 null）。
 */
export function normalizeSensitiveWord(input: string): string | null {
    let s = String(input ?? '')
        .trim()
        .toLowerCase()
    if (!s) return null
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
        try {
            s = new URL(s).hostname
        } catch {
            return null
        }
    }
    if (/[\s/?#@]/.test(s)) return null
    s = s
        .replace(/^www\./, '')
        .replace(/^\.+/, '')
        .replace(/\.+$/, '')
    if (s.length < 2 || s.length > 32) return null
    if (!/^[\p{L}\p{N}.\-_]+$/u.test(s)) return null
    return s
}
