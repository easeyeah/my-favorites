/**
 * 域名分类规则引擎（技术方案 §5.2 阶段1 / F1.4 即时归位 / F1.5 收件箱初判）
 *
 * 设计：纯确定性、零 LLM 成本、<50ms。域名→类目映射冷启动仅需几十条常见站点，
 * 规则版准确率目标 60–70%，内容级精修由阶段2（LLM）兜底。
 */

export interface RuleResult {
    category: string
    /**
     * D155：可选的「站点类型」子级（站点形式维度，如「技术社区」「代码托管」「文档」）。
     * `category` 是主题领域（用户会怎么找），`siteType` 是站点类型（这是什么形态的站点）。
     * 两者不同层——开发者社区的主体领域是「开发」，形态才是「技术社区」。消费方按需
     * 拼成层级路径（「开发/技术社区」）或仅作展示说明，绝不把站点类型当成独立领域。
     */
    siteType?: string
    confidence: number
    /** 规则来源：domain_map=域名映射，keyword=标题关键词，none=未命中 */
    source: 'domain_map' | 'keyword' | 'none'
}

/**
 * 域名 → 分类（registrableDomain 级别；维护原则：只收录高置信度的知名站点）。
 * 值可以是单层领域名，也可以是 `{ domain, siteType }`——后者表达「领域 + 站点类型」两层语义。
 */
type DomainRule = string | { domain: string; siteType: string }

const DOMAIN_MAP: Record<string, DomainRule> = {
    // 开发
    'github.com': '开发',
    'gitlab.com': '开发',
    'stackoverflow.com': '开发',
    'developer.mozilla.org': '开发',
    'npmjs.com': '开发',
    'vercel.com': '开发',
    'cloudflare.com': '开发',
    'rust-lang.org': '开发',
    'golang.org': '开发',
    'python.org': '开发',
    'nodejs.org': '开发',
    // D153/D155：开发者社区——领域「开发」，站点类型「技术社区」（互联网公认分类）。
    // 只按内容形式（文章流）归「阅读」是错的：注册的是站点类型，不是主题领域。
    'juejin.cn': { domain: '开发', siteType: '技术社区' },
    'v2ex.com': { domain: '开发', siteType: '技术社区' },
    'segmentfault.com': { domain: '开发', siteType: '技术社区' },
    'csdn.net': { domain: '开发', siteType: '技术社区' },
    'cnblogs.com': { domain: '开发', siteType: '技术社区' },
    'infoq.cn': { domain: '开发', siteType: '技术社区' },
    // 设计
    'figma.com': '设计',
    'dribbble.com': '设计',
    'behance.net': '设计',
    'awwwards.com': '设计',
    // 视频/娱乐
    'youtube.com': '视频',
    'bilibili.com': '视频',
    'iqiyi.com': '视频',
    'douyin.com': '视频',
    'netflix.com': '视频',
    // 阅读/学习（通用知识/问答/写作平台；技术社区不在此，见「开发」组 D153）
    'wikipedia.org': '阅读',
    'zhihu.com': '阅读',
    'medium.com': '阅读',
    'fewiki.com': '阅读',
    'notion.so': '工具',
    // 社交
    'twitter.com': '社交',
    'x.com': '社交',
    'weibo.com': '社交',
    'reddit.com': '社交',
    // 购物
    'taobao.com': '购物',
    'jd.com': '购物',
    'amazon.com': '购物',
    'smzdm.com': '购物',
    // 工具
    'canva.com': '工具',
    'excalidraw.com': '工具',
}

/** 明示的站点用途与域名映射同档，可独立过自动归位门槛。普通主题词仍只作弱提示。 */
export const EXPLICIT_PURPOSE_CONFIDENCE = 0.85

/** 只读标题主段的自我定位，避免文章尾部的站名、导航栏、地图导航触发自动归位。 */
function titlePurpose(title: string): RuleResult | undefined {
    const [subject = '', tagline = ''] = title.trim().split(/\s*[|｜—–_·-]+\s*/, 2)
    const directory = /(?:网址|网站|工具|资源|站点|链接)导航(?:站|网)?$/
    if (/如何|怎么|搭建|制作|教程|评测|推荐|源码/.test(subject)) return
    if (directory.test(subject) || (/导航(?:站|网)?$/.test(subject) && directory.test(tagline))) {
        return { category: '网址导航', confidence: EXPLICIT_PURPOSE_CONFIDENCE, source: 'keyword' }
    }
}

/** 标题关键词 → 类目（次级信号，置信度低于域名映射） */
const KEYWORD_RULES: Array<{ pattern: RegExp; category: string }> = [
    { pattern: /教程|指南| handbook|guide|tutorial/i, category: '学习' },
    { pattern: /文档|docs|documentation|api reference/i, category: '文档' },
    { pattern: /博客|blog|article/i, category: '阅读' },
    { pattern: /工具|tool|converter|generator/i, category: '工具' },
]

export function classifyByRules(registrableDomain: string, title: string): RuleResult {
    const byDomain = DOMAIN_MAP[registrableDomain]
    if (byDomain) {
        return typeof byDomain === 'string'
            ? { category: byDomain, confidence: 0.85, source: 'domain_map' }
            : { category: byDomain.domain, siteType: byDomain.siteType, confidence: 0.85, source: 'domain_map' }
    }

    const purpose = titlePurpose(title)
    if (purpose) return purpose

    for (const rule of KEYWORD_RULES) {
        if (rule.pattern.test(title)) {
            return { category: rule.category, confidence: 0.6, source: 'keyword' }
        }
    }
    return { category: '未分类', confidence: 0.3, source: 'none' }
}

/**
 * 收件箱流水线阈值（技术方案 §6.1）：
 * ≥ CONFident AUTO = 自动归位；否则留在收件箱（永不丢书签）
 */
export const AUTO_MOVE_CONFIDENCE = 0.8

/**
 * D155：规则结果 → 类目路径段（领域在前、站点类型在后）。
 * 只有单层领域时返回 [领域]；带站点类型时返回 [领域, 站点类型]。分隔符口径与
 * shared `splitCategoryPath` 一致（`/`），消费方（落点解析、新建目录、展示）统一走这里。
 */
export function rulePathOf(rule: Pick<RuleResult, 'category' | 'siteType'>): string[] {
    return rule.siteType ? [rule.category, rule.siteType] : [rule.category]
}

/**
 * 目录名编号前缀剥离：用户目录常带编号前缀（「B 开发」「C04 开发板」，导入命名习惯），
 * 规则引擎/LLM 给出的类目是通用词（「开发」）——精确名匹配失败时剥前缀再对比。
 * 只剥「单个字母 + 可选 1–3 位数字 + 分隔符」这类编号前缀；「AI 工具」「Vo 服务」这类
 * 字母组合有语义，不剥（保守：宁可不匹配，不误配）。
 */
export function stripFolderCodePrefix(name: string): string {
    const trimmed = name.trim()
    const m = /^[A-Za-z]\d{0,3}[\s.·\-]+(.+)$/.exec(trimmed)
    return m ? m[1]! : trimmed
}
