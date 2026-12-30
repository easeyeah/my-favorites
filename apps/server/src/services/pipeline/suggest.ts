/** D137④：Pipeline suggest 域方法组（partial-class，this: Pipeline；D130 store 模式） */
import { supportsPurpose } from './purpose-match'
import { AUTO_MOVE_CONFIDENCE, canonicalizeUrl, checkPrivacy, classifyByRules, isPrivacyDomain, matchCategoryFolderGlobally, matchDomainLoose, matchFolderByCodePrefix, normalizeFolderName, rulePathOf, splitCategoryPath, type PrivacyRules } from '@mf/shared'
import { crawlBudget, guardedFetch, fetchGuardConfigFromEnv } from '../../security/fetch-guard'
import { bookmarkGate } from '../sensitive/sensitive'
import { extractClassifySnippet } from './classify-snippet'
import { PURPOSE_REUSE_MIN, readPurpose, localPurposeFallback, isCatchAllFolderName, ownBrandSoftwareDownload, BLIND_PURPOSE_INSTRUCTIONS, BLIND_PURPOSE_SCHEMA } from './purpose'
import { matchPurposeFolders, suggestionFolders, SUGGEST_TOTAL_MS } from './suggest-folders'
export { isCatchAllFolderName } from './purpose'
import { CLASSIFY_PRINCIPLE, userRulesNote } from './classify-prompt'
import type { FolderRow } from '../../db/store'
import type { SuggestResult, Pipeline } from '../pipeline'
import { runWithAiCall, runWithAiTask } from '../ai-usage'

/** D142 A：兜底目录置信上限（常数即决策 D102④）——「其他/待整理/未分类/杂项/未归类」是兜底不是分类。
 *  实测 qwmkv.com 被 LLM 塞「其他 90%」：prompt 约束之外必须代码强制 cap（D98 教训：原则要代码强制）。 */
export const CATCH_ALL_CONFIDENCE_CAP = 0.5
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
        const deadline = performance.now() + budget.totalTimeoutMs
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
        // 只需摘要。截断时去掉未闭合脚本、样式和标签，避免把代码作为正文。
        const timer = setTimeout(() => res.dispose(), Math.max(0, deadline - performance.now()))
        const body = await res.readBody(budget.maxBytes, 'prefix').finally(() => clearTimeout(timer))
        const html = body.toString('utf8')
            .replace(/<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
            .replace(/<[^>]*$/, '')
            .replace(/<\/?(?:a|img)\b[^>]*>/gi, ' ')
        return extractClassifySnippet(html, SUGGEST_SNIPPET_CHARS, url)
    } catch (err) {
        // D62③失败可观测：降级不报错，但原因进日志（suggest 是增强，失败不阻塞建议本身）
        console.warn('[suggest] snippet fetch failed (degraded to metadata):', String(err).slice(0, 120))
        return null
    }
}

// 每段容纳一两句说明，避免整页作为一个可随意引用的证据。
export const SUGGEST_PASSAGE_CHARS = 180
export function suggestionEvidence(title: string, snippet: Awaited<ReturnType<typeof fetchClassifySnippet>>) {
    const passages: string[] = []
    const lines: string[] = []
    function add(field: string, value?: string | null) {
        const text = value?.replace(/\s+/g, ' ').trim() ?? ''
        for (let offset = 0; offset < text.length; offset += SUGGEST_PASSAGE_CHARS) {
            const part = text.slice(offset, offset + SUGGEST_PASSAGE_CHARS).trim()
            if (part.length < 2) continue
            passages.push(part)
            lines.push(`[${passages.length}] ${field}: ${part}`)
        }
    }
    add('TITLE', title)
    add('页面标题', snippet?.title)
    add('页面描述', snippet?.description?.slice(0, SUGGEST_SNIPPET_CHARS))
    add('正文摘录', snippet?.text)
    return { passages, lines }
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

        // 明示用途只对本页有效，不读写域名偏好，也不拿被收录资源的主题补齐候选。
        if (rule.source === 'keyword' && rule.confidence >= AUTO_MOVE_CONFIDENCE) {
            const folder = this.resolveCategoryFolder(ruleCategory)
            const folderPath = folder ? this.store.folderPath(folder.id) : []
            return {
                category: folder ? folderPath.join('/') : ruleCategory,
                confidence: rule.confidence,
                source: rule.source,
                folderId: folder?.id ?? null,
                folderPath,
                privacy,
                candidates: folder ? this.popupCandidates(ruleCategory, folder.id, '', rule.confidence) : [],
                newCategorySuggestions: folder ? [] : [ruleCategory],
                llmCategorySuggestion: null,
            }
        }

        // ① domain_cache（D99/D153：缓存只做加速，不压过域名规则表——规则表是类目语义的权威）
        const cached = this.store.lookupDomain(parsed.registrableDomain)
        if (cached && rule.source === 'domain_map') {
            const cachedFolder = this.resolveCategoryFolder(cached)
            const ruleFolder = this.resolveCategoryFolder(ruleCategory)
            // 缓存仍有效 = 能落到现有目录，且（有规则映射时）与规则指向同一目录。
            // 规则修订后旧缓存（如 juejin.cn=阅读）即使目录还在也必须让位；目录已删/改名则清行，
            // 避免 0.9 的幽灵偏好（D153：缓存是加速器，不是语义来源）。
            if (cachedFolder && ruleFolder?.id === cachedFolder.id) {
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
            this.store.forgetDomain(parsed.registrableDomain)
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
     * popup 自动建议：先走本地规则；规则不足时先识别用途，再按需调用同一模型匹配已有目录。
     * 仅用于给出候选目录，不落库、不改偏好。
     */
    async suggestWithLlmFallback(this: Pipeline, url: string, title: string): Promise<SuggestResult> {
        const base = this.suggest(url, title)
        function explain(result: SuggestResult, reason: NonNullable<SuggestResult['emptyReason']>) {
            if (result.folderId || result.candidates.length || result.newCategorySuggestions.length || result.llmCategorySuggestion) return result
            console.info('[suggest] empty', reason)
            return { ...result, emptyReason: reason }
        }
        if (base.privacy) return base
        if (base.folderId && base.confidence >= 0.85) return base
        // D155：域名规则命中即权威快路径——即便站点类型子目录尚未存在（folderId=null，只给新建建议），
        // 也不回退 LLM（否则每次都要抓页面+调模型，慢且会给出与规则不一致的答案）
        if ((base.source === 'domain_map' || base.source === 'keyword') && base.confidence >= AUTO_MOVE_CONFIDENCE) return base

        const llm = this.llmFor('organize')
        if (!llm) return explain(base, 'unconfigured')

        // D142/D127：敏感内容不送模型（与整理出网闸同一实现）；隐私域已被 base.privacy 拦截
        const canonical = canonicalizeUrl(url)?.canonical ?? url
        if (bookmarkGate(this.store)({ is_private: 0, url_canonical: canonical, url_raw: url, title })) return explain(base, 'restricted')

        // D142 C：陌生域名/低置信 → 抓页面内容 snippet 喂模型（已知域名高置信快路径不抓）
        const deadline = performance.now() + SUGGEST_TOTAL_MS
        const snippet = await fetchClassifySnippet(this, url, title)
        if (!this.serverDecide('call_model', url).allowed) return explain(base, 'restricted')

        const timeoutMs = Math.min(SUGGEST_LLM_TIMEOUT_MS, Math.floor(deadline - performance.now()))
        if (timeoutMs <= 0) return explain(base, 'model_failed')
        const { passages, lines } = suggestionEvidence(title, snippet)
        const host = (() => {
            try {
                return new URL(url).hostname
            } catch {
                return ''
            }
        })()
        try {
            const out = await runWithAiTask(
                this.store,
                { taskKey: `suggest_${Date.now()}`, purpose: 'suggest', itemKeys: [], firstOrganize: false },
                () =>
                    runWithAiCall(() =>
            llm.chatJson<{
                purpose?: unknown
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
                            '你是书签分类助手。' +
                            CLASSIFY_PRINCIPLE + BLIND_PURPOSE_INSTRUCTIONS +
                            `只返回 JSON：{${BLIND_PURPOSE_SCHEMA}}。` +
                            userRulesNote(this.store.getOrganizeRules()),
                    },
                    {
                        role: 'user',
                        content:
                            `URL: ${url}\nHOST: ${host}\n` + lines.join('\n'),
                    },
                ],
                { temperature: 0.1, timeoutMs },
            ),
                    ),
            )
            const readAnswer = (raw: unknown, sourcePassages = passages) => {
                const numbered = !!raw && typeof raw === 'object' && 'evidenceId' in raw
                const id = numbered ? (raw as { evidenceId?: unknown }).evidenceId : undefined
                const passage = typeof id === 'number' && Number.isSafeInteger(id) ? sourcePassages[id - 1] : undefined
                return numbered
                    ? readPurpose({ ...(raw as object), evidence: passage }, sourcePassages)
                    : readPurpose(raw, [title, snippet?.title, snippet?.description, snippet?.text])
            }
            let answer = out?.purpose
            let purpose = readAnswer(answer)
            if (purpose && ownBrandSoftwareDownload(purpose, url)) {
                const retryMs = Math.min(SUGGEST_LLM_TIMEOUT_MS, Math.floor(deadline - performance.now()))
                purpose = null
                if (retryMs > 0) {
                    try {
                        // 下载页标题和描述本身就是安装入口，重试只保留正文，避免再次锁成软件下载。
                        const bodyEvidence = suggestionEvidence('', snippet ? { title: null, description: null, text: snippet.text } : null)
                        const retry = await runWithAiTask(
                            this.store,
                            { taskKey: `suggest_retry_${Date.now()}`, purpose: 'suggest', itemKeys: [], firstOrganize: false },
                            () =>
                                runWithAiCall(() =>
                                    llm.chatJson<{ purpose?: unknown }>(
                                        [
                                            {
                                                role: 'system',
                                                content:
                                                    '你是书签分类助手。' +
                                                    CLASSIFY_PRINCIPLE + BLIND_PURPOSE_INSTRUCTIONS +
                                                    '上一轮把下载该软件本身当成了用途。当前页面是这个软件自己的下载或安装页，必须改看它实际提供的能力，不要返回软件下载。' +
                                                    `只返回 JSON：{${BLIND_PURPOSE_SCHEMA}}。` +
                                                    userRulesNote(this.store.getOrganizeRules()),
                                            },
                                            {
                                                role: 'user',
                                                content: `URL: ${url}\nHOST: ${host}\n` + bodyEvidence.lines.join('\n'),
                                            },
                                        ],
                                        { temperature: 0.1, timeoutMs: retryMs },
                                    ),
                                ),
                        )
                        answer = retry?.purpose
                        const retried = readAnswer(answer, bodyEvidence.passages)
                        if (retried && !ownBrandSoftwareDownload(retried, url)) purpose = retried
                    } catch (err) {
                        console.warn('[suggest] own-brand download retry failed:', String(err).slice(0, 120))
                    }
                }
            }
            if (purpose !== undefined) {
                const empty: SuggestResult = {
                    ...base, source: 'none', category: '未分类', confidence: 0, folderId: null,
                    folderPath: [], candidates: [], newCategorySuggestions: [], llmCategorySuggestion: null,
                }
                if (!purpose) {
                    const unsure = answer && typeof answer === 'object' && 'confidence' in answer &&
                        typeof answer.confidence === 'number' && answer.confidence < PURPOSE_REUSE_MIN
                    return explain(empty, unsure ? 'uncertain' : 'invalid_evidence')
                }
                const folders = suggestionFolders(this)
                const local = localPurposeFallback(purpose, folders.map(f => f.name))
                const folder = local?.existing ? folders.find(f => f.name === local.category) : undefined
                const proposedParent = normalizeFolderName(purpose.parent) !== normalizeFolderName(purpose.label)
                    ? matchDomainLoose(folders, purpose.parent) : undefined
                const parent = proposedParent && supportsPurpose(purpose, proposedParent.name) ? proposedParent : undefined
                const category = !folder && parent ? `${parent.name}/${purpose.label}` : purpose.label
                const path = folder ? this.store.folderPath(folder.id) : []
                const fallback: SuggestResult = !local ? empty : {
                    ...empty, category: folder ? path.join('/') : category,
                    confidence: purpose.confidence, source: 'llm', folderId: folder?.id ?? null, folderPath: path,
                    candidates: folder ? [{
                        folderId: folder.id, name: folder.name, path, confidence: purpose.confidence,
                        source: 'llm', reason: `页面用途「${purpose.label}」 · ${purpose.evidence}`,
                    }] : [],
                    newCategorySuggestions: folder ? [] : [category],
                }
                // 只有唯一同名可免语义映射。歧义、低于新建门槛、别名等仍让模型看到实际目录。
                if (folder && normalizeFolderName(folder.name) === normalizeFolderName(purpose.label)) return fallback
                const mapped = await matchPurposeFolders(this, llm, folders, purpose, { url, title }, deadline, fallback)
                return explain(mapped, mapped.emptyReason ?? 'no_match')
            }
            const folders = this.store.listFolders().filter(f => f.is_system_inbox !== 1 && f.name !== '私人收藏')
            // 旧模型协议（candidates / freeSuggestion）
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
                if (newCategorySuggestions.length === 0) return explain(base, 'no_match')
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
            return explain(base, 'model_failed')
        }
    },
}
