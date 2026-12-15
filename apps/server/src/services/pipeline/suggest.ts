/** D137④：Pipeline suggest 域方法组（partial-class，this: Pipeline；D130 store 模式） */
import { AUTO_MOVE_CONFIDENCE, canonicalizeUrl, checkPrivacy, classifyByRules, isPrivacyDomain, matchCategoryFolderGlobally, matchDomainLoose, matchFolderByCodePrefix, normalizeFolderName, rulePathOf, splitCategoryPath, stripFolderCodePrefix, type PrivacyRules } from '@mf/shared'
import { crawlBudget, guardedFetch, fetchGuardConfigFromEnv } from '../../security/fetch-guard'
import { bookmarkGate } from '../sensitive/sensitive'
import { extractPageSnippet } from './crawl'
import { CLASSIFY_PRINCIPLE, userRulesNote } from './classify-prompt'
import type { FolderRow } from '../../db/store'
import type { SuggestResult, Pipeline } from '../pipeline'

/** D142 A：兜底目录置信上限（常数即决策 D102④）——「其他/待整理/未分类/杂项/未归类」是兜底不是分类。
 *  实测 qwmkv.com 被 LLM 塞「其他 90%」：prompt 约束之外必须代码强制 cap（D98 教训：原则要代码强制）。 */
export const CATCH_ALL_CONFIDENCE_CAP = 0.5
const CATCH_ALL_FOLDER_NAMES = new Set(['其他', '待整理', '未分类', '杂项', '未归类'])
/** 兜底目录判定：剥编号前缀后精确匹配（「L 待整理」也是兜底；「其他资源」这类实义名不误伤） */
export function isCatchAllFolderName(name: string): boolean {
    return CATCH_ALL_FOLDER_NAMES.has(stripFolderCodePrefix(name).trim())
}

/** D142 C：suggest 内容增强的正文摘录长度（喂模型的前 N 字；crawlOne 取证仍 20k） */
export const SUGGEST_SNIPPET_CHARS = 1200
/** D142 C：suggest LLM 调用预算——popup 12s 超时内留余量（此前缺省 30s 会超窗） */
export const SUGGEST_LLM_TIMEOUT_MS = 8_000
/** D155：站点类型子目录缺失时，领域目录作为备选的置信（须 < SUGGEST_DEFAULT_CONFIDENCE 0.6，不自动选中） */
export const SITE_TYPE_FALLBACK_CONFIDENCE = 0.5

/**
 * D142 C：陌生域名有界内容抓取（suggest 增强非核心，D62）。
 * 隐私红线②前置：敏感闸（bookmarkGate，与整理出网同一实现）+ server_fetch 隐私判定；
 * 任一拒绝或抓取失败 → null，调用方降级元数据-only（LLM 结果仍返回）。
 */
async function fetchClassifySnippet(
    p: Pipeline,
    url: string,
    title: string,
): Promise<{ title: string | null; description: string | null; text: string } | null> {
    const canonical = canonicalizeUrl(url)?.canonical ?? url
    if (bookmarkGate(p.store)({ is_private: 0, url_canonical: canonical, url_raw: url, title })) return null
    if (!p.serverDecide('server_fetch', url).allowed) return null
    try {
        const guardConfig = p.opts.guardConfig ?? fetchGuardConfigFromEnv()
        const budget = crawlBudget('suggest')
        const res = p.opts.crawlFetcher
            ? await p.opts.crawlFetcher(url, guardConfig)
            : await guardedFetch(
                  url,
                  guardConfig,
                  { headers: { 'user-agent': 'my-favorites-bot/0.1 (+https://github.com/easeyeah/my-favorites)' } },
                  budget,
              )
        if (!res.ok) {
            res.dispose()
            return null
        }
        const html = (await res.readBody(budget.maxBytes)).toString('utf8')
        return extractPageSnippet(html, SUGGEST_SNIPPET_CHARS, url)
    } catch (err) {
        // D62③失败可观测：降级不报错，但原因进日志（suggest 是增强，失败不阻塞建议本身）
        console.warn('[suggest] snippet fetch failed (degraded to metadata):', String(err).slice(0, 120))
        return null
    }
}

export const suggestMethods = {
    privacyCheck(this: Pipeline, url: string): boolean {
        return isPrivacyDomain(url, { patterns: this.store.privacyPatterns() })
    },

    /** 服务端侧隐私规则快照（每次判定实时读取，不缓存旧值） */
    serverRules(this: Pipeline): PrivacyRules {
        const { patterns, revision } = this.store.privacyRules()
        return { patterns, revision }
    },

    serverDecide(this: Pipeline, 
        action: 'upload_content' | 'call_model' | 'server_fetch' | 'snapshot',
        url: string,
        opts: { isPrivateBookmark?: boolean } = {},
    ) {
        return checkPrivacy(action, url, this.serverRules(), opts)
    },

    /** F1.4 即时归位：仅缓存+规则（<50ms 路径，不调 LLM） */
    popupCandidates(this: Pipeline, category: string, primaryFolderId: string | null, title: string, confidence: number):
        SuggestResult['candidates'] {
        const folders = this.store.listFolders().filter(f =>
            f.is_system_inbox !== 1 &&
            f.name !== '私人收藏',
        )
        const out: SuggestResult['candidates'] = []
        const used = new Set<string>()
        const add = (
            folder: FolderRow | undefined,
            candidateConfidence: number,
            source: SuggestResult['candidates'][number]['source'],
            reason: string,
        ) => {
            if (!folder || used.has(folder.id)) return
            used.add(folder.id)
            out.push({
                folderId: folder.id,
                name: folder.name,
                path: this.store.folderPath(folder.id),
                confidence: candidateConfidence,
                source,
                reason,
            })
        }

        const primary = primaryFolderId ? this.store.getFolder(primaryFolderId) : undefined
        add(primary, confidence, 'folder_match', '自动分类主命中')
        if (category) add(this.resolveCategoryFolder(category), confidence * 0.95, 'folder_match', `类目匹配：${category}`)

        const haystack = `${category} ${title}`.toLowerCase()
        const ranked = folders
            .filter(f => !used.has(f.id))
            .map(f => {
                const name = f.name.toLowerCase()
                let score = 0
                if (haystack.includes(name) && name.length >= 2) score += 3
                if (name.includes(category.toLowerCase()) && category.length >= 2) score += 2
                const path = this.store.folderPath(f.id).join('/').toLowerCase()
                if (path.includes(category.toLowerCase()) && category.length >= 2) score += 1
                return { folder: f, score }
            })
            .filter(x => x.score > 0)
            .sort((a, b) => b.score - a.score)
        for (const item of ranked.slice(0, 3 - out.length)) {
            add(item.folder, Math.max(0.55, confidence * 0.7), 'folder_match', '标题/目录名语义接近')
        }
        return out.slice(0, 3)
    },

    suggest(this: Pipeline, url: string, title: string): SuggestResult {
        const privacy = this.privacyCheck(url)
        const parsed = canonicalizeUrl(url)
        if (!parsed) {
            return {
                category: '未分类',
                confidence: 0,
                source: 'none',
                folderId: null,
                folderPath: [],
                privacy,
                candidates: [],
                newCategorySuggestions: [],
                llmCategorySuggestion: null,
            }
        }
        if (privacy) {
            // 隐私域名：只存 URL，不做任何分类外推
            return {
                category: '隐私',
                confidence: 1,
                source: 'none',
                folderId: null,
                folderPath: [],
                privacy,
                candidates: [],
                newCategorySuggestions: [],
                llmCategorySuggestion: null,
            }
        }

        const rule = classifyByRules(parsed.registrableDomain, title)
        // D155：规则可带「站点类型」子级——层级类目统一由 rulePathOf 拼成路径段
        const ruleSegments = rulePathOf(rule)
        const ruleCategory = ruleSegments.join('/')

        // ① domain_cache（D99/D153：缓存只做加速，不压过域名规则表——规则表是类目语义的权威）
        const cached = this.store.lookupDomain(parsed.registrableDomain)
        if (cached) {
            const cachedFolder = this.resolveCategoryFolder(cached)
            const ruleFolder = rule.source === 'domain_map' ? this.resolveCategoryFolder(ruleCategory) : undefined
            // 缓存仍有效 = 能落到现有目录，且（有规则映射时）与规则指向同一目录。
            // 规则修订后旧缓存（如 juejin.cn=阅读）即使目录还在也必须让位；目录已删/改名则清行，
            // 避免 0.9 的幽灵偏好（D153：缓存是加速器，不是语义来源）。
            if (cachedFolder && (!ruleFolder || ruleFolder.id === cachedFolder.id)) {
                const resultConfidence = 0.9
                const cachedPath = this.store.folderPath(cachedFolder.id)
                // D155：缓存落点只到领域（如「开发」）而规则声明的站点类型子目录尚无 → 不算有效命中，
                // 交给规则分支给「新建」建议（否则 0.9 会把泛目录当默认落点，用户一键保存就落错层）
                const siteTypeMissing = Boolean(rule.siteType) && cachedPath.at(-1) !== rule.siteType
                if (!siteTypeMissing) {
                    return {
                        category: cachedPath.length > 0 ? cachedPath.join('/') : cachedFolder.name,
                        confidence: resultConfidence,
                        source: 'domain_cache',
                        folderId: cachedFolder.id,
                        folderPath: cachedPath,
                        privacy,
                        candidates: this.popupCandidates(cachedFolder.name, cachedFolder.id, title, resultConfidence),
                        newCategorySuggestions: [],
                        llmCategorySuggestion: null,
                    }
                }
            }
            // 缓存相对规则已失效（指向另一目录，或只到领域而规则要求更深的站点类型）：
            // 清掉这行，避免下次继续拿 0.9 的旧落点/泛目录压过规则（D153/D155）
            if (cachedFolder && rule.source === 'domain_map') this.store.forgetDomain(parsed.registrableDomain)
            if (!cachedFolder) this.store.forgetDomain(parsed.registrableDomain)
        }

        // ② 规则引擎（D99：落点与偏好都记用户目录词汇——本地已有目录优先，
        // 偏好缓存不再回流「开发」这类系统词汇进 prompt/建议）
        if (rule.source === 'domain_map') {
            // D155：层级解析——库内有「开发/技术社区」就精确落进去；没有则「新建该子级」为推荐
            const folder = this.resolveCategoryFolder(ruleCategory)
            const folderPath = folder ? this.store.folderPath(folder.id) : []
            const siteTypeMissing = Boolean(rule.siteType) && folderPath.at(-1) !== rule.siteType
            if (siteTypeMissing) {
                // 站点类型子目录缺失：不默认落泛目录（会落错层），推荐「新建 开发/技术社区」；
                // 已有领域目录作为低置信备选（< 0.6 默认阈值，不自动选中）。不写缓存（未真实落点）。
                const ancestor = folder
                return {
                    category: ruleCategory,
                    confidence: rule.confidence,
                    source: 'domain_map',
                    folderId: null,
                    folderPath: [],
                    privacy,
                    candidates: ancestor
                        ? this.popupCandidates(rule.category, ancestor.id, title, SITE_TYPE_FALLBACK_CONFIDENCE)
                        : [],
                    newCategorySuggestions: [ruleCategory],
                    llmCategorySuggestion: null,
                }
            }
            // D99/D153：只记真实落点（用户目录词汇）；未落到现有目录不写缓存
            if (folder) this.store.bumpDomain(parsed.registrableDomain, folder.name)
            return {
                // D155：category 回显完整层级类目（「开发/技术社区」），落点仍在 folderId/folderPath
                category: folderPath.length > 0 ? folderPath.join('/') : ruleCategory,
                confidence: rule.confidence,
                source: 'domain_map',
                folderId: folder?.id ?? null,
                // D153：没落到现有目录时不伪造路径——消费方（页内提示/添加弹窗）会把它当落点播报
                folderPath,
                privacy,
                candidates: this.popupCandidates(ruleCategory, folder?.id ?? null, title, rule.confidence),
                newCategorySuggestions: [],
                llmCategorySuggestion: null,
            }
        }
        const keywordConfidence = rule.confidence
        const ruleFolder = this.resolveCategoryFolder(ruleCategory)
        return {
            category: ruleCategory,
            confidence: keywordConfidence,
            source: rule.source,
            folderId: ruleFolder?.id ?? null,
            folderPath: ruleFolder ? [ruleFolder.name] : [],
            privacy,
            candidates: this.popupCandidates(
                ruleFolder?.name ?? rule.category,
                ruleFolder?.id ?? null,
                title,
                keywordConfidence,
            ),
            newCategorySuggestions: [],
            llmCategorySuggestion: null,
        }
    },

    /**
     * popup 自动建议：先走本地规则；规则不足时回退一次 LLM 识别。
     * 仅用于给出候选目录，不落库、不改偏好。
     */
    async suggestWithLlmFallback(this: Pipeline, url: string, title: string): Promise<SuggestResult> {
        const base = this.suggest(url, title)
        if (base.privacy) return base
        if (base.folderId && base.confidence >= 0.85) return base
        // D155：域名规则命中即权威快路径——即便站点类型子目录尚未存在（folderId=null，只给新建建议），
        // 也不回退 LLM（否则每次都要抓页面+调模型，慢且会给出与规则不一致的答案）
        if (base.source === 'domain_map' && base.confidence >= 0.85) return base

        const llm = this.llmFor('organize')
        if (!llm) return base

        // D142/D127：敏感内容不送模型（与整理出网闸同一实现）；隐私域已被 base.privacy 拦截
        const canonical = canonicalizeUrl(url)?.canonical ?? url
        if (bookmarkGate(this.store)({ is_private: 0, url_canonical: canonical, url_raw: url, title })) return base

        // D142 C：陌生域名/低置信 → 抓页面内容 snippet 喂模型（已知域名高置信快路径不抓）
        const snippet = await fetchClassifySnippet(this, url, title)

        const folders = this.store.listFolders().filter(f => f.is_system_inbox !== 1 && f.name !== '私人收藏')

        const folderLines = folders.length
            ? folders
                  .slice(0, 200)
                  .map(f => this.store.folderPath(f.id).join('/'))
                  .join('\n')
            : '(暂无现有目录，可给出建议新目录)'
        const host = (() => {
            try {
                return new URL(url).hostname
            } catch {
                return ''
            }
        })()
        // D157：给 freeSuggestion.primary 提供用户的顶级领域词汇参考——primary 语义一致时优先
        // 用同义词，模型输出才能锚定回本地层级（「开发技术」→「开发」）
        const domainNames = folders
            .filter(f => f.parent_id === null)
            .slice(0, 40)
            .map(f => f.name)
            .join('、')
        try {
            const out = await llm.chatJson<{
                candidates?: Array<{ category?: string; confidence?: number }>
                freeSuggestion?: {
                    primary?: string
                    subcategory?: string
                    tags?: string[]
                    confidence?: number
                }
            }>(
                [
                    {
                        role: 'system',
                        content:
                            '你是书签分类助手。只返回 JSON，格式：' +
                            '{"candidates":[{"category":"目录名","confidence":0.0-1.0}],' +
                            '"freeSuggestion":{"primary":"一级类目","subcategory":"二级类目","tags":["标签"],"confidence":0.0-1.0}}。' +
                            '要求：' +
                            '1) candidates 优先从给定目录中选择，若都不合适可给出建议新目录名，最多 3 个；' +
                            '2) freeSuggestion 只按 URL/HOST/TITLE 与页面内容语义分类，不受本地目录名影响；' +
                            '3) 一级类目使用简洁中文（如：影音影视、开发技术、电商商业、设计创意、学习教育、生活娱乐、新闻资讯、社交社区、工具软件、金融理财、游戏动漫、其他）；' +
                            '4) subcategory 用 2-8 字的「内容领域」短语（如：云通信、图床、短链接、组件库），不要带形式/载体词（API、SDK、平台、网站、官网、服务商等），不要与 primary 相同或仅为其别名，不要编造和页面无关领域；' +
                            '5) tags 最多 4 个短标签；' +
                            '6) 「其他/待整理/未分类/杂项」等兜底目录不是分类：置信不得超过 0.5；' +
                            '拿不准时压低置信或只给 freeSuggestion/新目录建议，不要把兜底目录当高置信首选；' +
                            '7) 提供了页面标题/描述/正文摘录时，以页面内容为主要分类依据，不要仅凭域名或站名猜测；' +
                            '8) ' +
                            CLASSIFY_PRINCIPLE +
                            userRulesNote(this.store.getOrganizeRules()),
                    },
                    {
                        role: 'user',
                        content:
                            `URL: ${url}\nHOST: ${host}\nTITLE: ${title || '(empty)'}\n` +
                            (snippet
                                ? [
                                      snippet.title ? `页面标题: ${snippet.title}` : '',
                                      snippet.description ? `页面描述: ${snippet.description}` : '',
                                      snippet.text ? `正文摘录: ${snippet.text}` : '',
                                  ]
                                      .filter(Boolean)
                                      .join('\n') + '\n'
                                : '') +
                            `可选目录（每行一个）:\n${folderLines}` +
                            (domainNames ? `\n用户顶级领域参考（freeSuggestion.primary 语义一致时优先选这些）: ${domainNames}` : ''),
                    },
                ],
                { temperature: 0.1, timeoutMs: SUGGEST_LLM_TIMEOUT_MS },
            )
            const raw = Array.isArray(out?.candidates) ? out.candidates : []
            const firstRaw = raw.find(c => String(c?.category ?? '').trim().length > 0)
            const freePrimary = String(out?.freeSuggestion?.primary ?? '')
                .trim()
                .slice(0, 20)
            const freeSub = String(out?.freeSuggestion?.subcategory ?? '')
                .trim()
                .slice(0, 30)
            const freeName = [freePrimary, freeSub].filter(Boolean).join('/')
            const freeTags = Array.isArray(out?.freeSuggestion?.tags)
                ? out!.freeSuggestion!.tags
                      .map(v => String(v ?? '').trim().slice(0, 20))
                      .filter(Boolean)
                      .slice(0, 4)
                : []
            const freeConfidenceRaw = Number(out?.freeSuggestion?.confidence)
            const freeConfidence =
                Number.isFinite(freeConfidenceRaw) && freeConfidenceRaw > 0
                    ? Math.min(0.98, Math.max(0.45, freeConfidenceRaw))
                    : 0.68
            // D157：语义建议锚定本地层级——LLM 的 primary 是通用词（「开发技术」），用宽松匹配
            // 解析到本地顶级领域（「开发」），subcategory 作为其子级，综合出「开发/云通信API」
            // 这类准确两层目录（本地词汇定父级 + 模型语义定子级）。锚定失败（primary 无法唯一
            // 对应本地领域）不综合，退回原始自由建议。兜底类目子级不综合（「新建其他」是噪音）。
            const synthEligible = Boolean(
                freePrimary &&
                    freeSub.length >= 2 &&
                    freeSub !== freePrimary &&
                    !isCatchAllFolderName(freeSub),
            )
            const anchorFolder = synthEligible ? matchDomainLoose(folders, freePrimary) : undefined
            let synthLeaf: FolderRow | undefined
            if (anchorFolder) {
                const children = folders.filter(f => f.parent_id === anchorFolder.id)
                const want = normalizeFolderName(freeSub)
                synthLeaf =
                    children.find(c => normalizeFolderName(c.name) === want) ??
                    matchFolderByCodePrefix(children, freeSub)
            }
            const dedup = new Set<string>()
            const mapped: SuggestResult['candidates'] = []
            const newCategorySuggestions: string[] = []
            for (const cand of raw.slice(0, 6)) {
                const category = String(cand?.category ?? '').trim()
                if (!category) continue
                const folder = matchCategoryFolderGlobally(folders, category)
                if (!folder) {
                    // D142 A：不建议新建兜底目录（「新建其他」不是分类，是噪音）
                    if (isCatchAllFolderName(category)) continue
                    if (!newCategorySuggestions.includes(category) && newCategorySuggestions.length < 3) {
                        newCategorySuggestions.push(category)
                    }
                    continue
                }
                if (dedup.has(folder.id)) continue
                dedup.add(folder.id)
                const rawConfidence = Number(cand?.confidence)
                let confidence =
                    Number.isFinite(rawConfidence) && rawConfidence > 0
                        ? Math.min(0.98, Math.max(0.45, rawConfidence))
                        : 0.6
                // D142 A：兜底目录代码闸——LLM 给再高也 cap（prompt 约束只是第一道）
                if (isCatchAllFolderName(folder.name)) confidence = Math.min(confidence, CATCH_ALL_CONFIDENCE_CAP)
                mapped.push({
                    folderId: folder.id,
                    name: folder.name,
                    path: this.store.folderPath(folder.id),
                    confidence,
                    source: 'llm',
                    reason: `LLM 推荐：${category}`,
                })
            }
            // 兜底 cap 后按置信重排：首选 = 最高置信候选（稳定排序，同分时 D156 使用频次高者优先——
            // usage 只做次级键，不碰任何置信阈值；零使用不惩罚，新目录照常按置信排上来）
            // D156 软提示：新建建议命中已有同义目录（名称归一相等）时，附上 similarExisting——
            // 只提示「已有相似的，可以直接用」，**不阻止新建**（用户意图神圣，§2.5）
            const similar = (() => {
                const first = newCategorySuggestions[0]
                if (!first) return undefined
                const want = normalizeFolderName(first)
                if (!want) return undefined
                const hits = folders.filter(f => normalizeFolderName(f.name) === want)
                // 歧义不猜：唯一命中才提示
                return hits.length === 1 ? { folderId: hits[0]!.id, name: hits[0]!.name } : undefined
            })()
            const usage = this.store.folderUsageScores()
            mapped.sort((a, b) => b.confidence - a.confidence || (usage.get(b.folderId) ?? 0) - (usage.get(a.folderId) ?? 0))
            // D157：综合判据——语义子级已存在 → 直接落它（两层目录准）；子级不存在时只有当
            // 模型首选的本地目录**不是**锚定领域本身（它选了某个具体子目录，而语义建议指向
            // 不同子领域）才综合新知识；模型首选就是领域目录（「电商」「影音」）→ 它已表态
            // 「领域级足够」，不综合（D133/D142 行为不变，不为通用子级悄悄增殖目录）
            const synthesisOverrides = Boolean(anchorFolder && (!mapped[0] || mapped[0].folderId !== anchorFolder.id))
            const synthMissing =
                synthesisOverrides && !synthLeaf ? `${anchorFolder!.name}/${freeSub}` : null
            const llmCategorySuggestion =
                synthLeaf || synthMissing
                    ? // D157：已综合出锚定本地的两层目标，原始自由建议不再重复展示
                      null
                    : freeName
                      ? {
                            name: freeName,
                            confidence: freeConfidence,
                            ...(freeTags.length > 0 ? { tags: freeTags } : {}),
                        }
                      : firstRaw
                        ? {
                              name: String(firstRaw.category).trim(),
                              confidence: (() => {
                                  const n = Number(firstRaw.confidence)
                                  return Number.isFinite(n) && n > 0 ? Math.min(0.98, Math.max(0.45, n)) : 0.6
                              })(),
                          }
                        : null
            // D142 A：freeSuggestion 落在兜底类目时同样 cap（它会成为 popup「新建分类」建议）
            if (llmCategorySuggestion && isCatchAllFolderName(llmCategorySuggestion.name.split('/')[0]!)) {
                llmCategorySuggestion.confidence = Math.min(
                    llmCategorySuggestion.confidence,
                    CATCH_ALL_CONFIDENCE_CAP,
                )
            }
            // D157：语义锚定命中已有子目录 → 作为首选候选（置信 = freeSuggestion 置信）
            if (synthLeaf) {
                mapped.unshift({
                    folderId: synthLeaf.id,
                    name: synthLeaf.name,
                    path: this.store.folderPath(synthLeaf.id),
                    confidence: freeConfidence,
                    source: 'llm',
                    reason: '语义建议：' + [freePrimary, freeSub].filter(Boolean).join('/'),
                })
                mapped.sort((a, b) => b.confidence - a.confidence || (usage.get(b.folderId) ?? 0) - (usage.get(a.folderId) ?? 0))
            }
            // D157：锚定后需要新建子级 → 直接作为推荐目标（popup 一键新建走 D144 逐级建目录，
            // 新建闸 D156 同义归一在 ensureCategoryFolder 兜底）；已有候选（如 API接口服务）降为备选
            if (synthMissing) {
                if (!newCategorySuggestions.includes(synthMissing)) newCategorySuggestions.unshift(synthMissing)
                return {
                    category: synthMissing,
                    confidence: freeConfidence,
                    source: 'llm',
                    folderId: null,
                    folderPath: [],
                    privacy: false,
                    candidates: mapped.slice(0, 3),
                    newCategorySuggestions: newCategorySuggestions.slice(0, 3),
                    llmCategorySuggestion,
                    ...(similar ? { similarExisting: similar } : {}),
                }
            }
            if (mapped.length === 0) {
                if (newCategorySuggestions.length === 0) return base
                return { ...base, newCategorySuggestions, llmCategorySuggestion, ...(similar ? { similarExisting: similar } : {}) }
            }
            const top = mapped[0]!
            return {
                category: top.name,
                confidence: top.confidence,
                // D157：LLM 回退产出的结果如实标 llm（此前误标 keyword，排障时分不清来源）
                source: 'llm',
                folderId: top.folderId,
                folderPath: top.path,
                privacy: false,
                candidates: mapped.slice(0, 3),
                newCategorySuggestions,
                llmCategorySuggestion,
                ...(similar ? { similarExisting: similar } : {}),
            }
        } catch (err) {
            console.warn('[suggest] llm fallback failed:', String(err).slice(0, 120))
            return base
        }
    },
}
