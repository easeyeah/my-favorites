/** D137④：Pipeline suggest 域方法组（partial-class，this: Pipeline；D130 store 模式） */
import { AUTO_MOVE_CONFIDENCE, canonicalizeUrl, checkPrivacy, classifyByRules, isPrivacyDomain, matchCategoryFolderGlobally, type PrivacyRules } from '@mf/shared'
import { bookmarkGate } from '../sensitive/sensitive'
import type { FolderRow } from '../../db/store'
import type { SuggestResult, Pipeline } from '../pipeline'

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

        // ① domain_cache（D99：缓存读回也走统一解析，旧存的规则类目原词也能落到编号前缀目录）
        const cached = this.store.lookupDomain(parsed.registrableDomain)
        if (cached) {
            const folder = this.resolveCategoryFolder(cached)
            const resultConfidence = 0.9
            return {
                category: folder?.name ?? cached,
                confidence: resultConfidence,
                source: 'domain_cache',
                folderId: folder?.id ?? null,
                folderPath: folder ? [folder.name] : [],
                privacy,
                candidates: this.popupCandidates(folder?.name ?? cached, folder?.id ?? null, title, resultConfidence),
                newCategorySuggestions: [],
                llmCategorySuggestion: null,
            }
        }

        // ② 规则引擎（D99：落点与偏好都记用户目录词汇——本地已有目录优先，
        // 偏好缓存不再回流「开发」这类系统词汇进 prompt/建议）
        const rule = classifyByRules(parsed.registrableDomain, title)
        if (rule.source === 'domain_map') {
            const folder = this.resolveCategoryFolder(rule.category)
            this.store.bumpDomain(parsed.registrableDomain, folder?.name ?? rule.category)
            return {
                category: folder?.name ?? rule.category,
                confidence: rule.confidence,
                source: 'domain_map',
                folderId: folder?.id ?? null,
                folderPath: folder ? [folder.name] : [rule.category],
                privacy,
                candidates: this.popupCandidates(
                    folder?.name ?? rule.category,
                    folder?.id ?? null,
                    title,
                    rule.confidence,
                ),
                newCategorySuggestions: [],
                llmCategorySuggestion: null,
            }
        }
        const keywordConfidence = rule.confidence
        const ruleFolder = this.resolveCategoryFolder(rule.category)
        return {
            category: rule.category,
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

        const llm = this.llmFor('organize')
        if (!llm) return base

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
                            '2) freeSuggestion 必须忽略本地目录，只按 URL/HOST/TITLE 语义分类；' +
                            '3) 一级类目使用简洁中文（如：影音影视、开发技术、电商商业、设计创意、学习教育、生活娱乐、新闻资讯、社交社区、工具软件、金融理财、游戏动漫、其他）；' +
                            '4) subcategory 用短语（2-8 字），不要编造和页面无关领域；' +
                            '5) tags 最多 4 个短标签。',
                    },
                    {
                        role: 'user',
                        content:
                            `URL: ${url}\nHOST: ${host}\nTITLE: ${title || '(empty)'}\n` +
                            `可选目录（每行一个）:\n${folderLines}`,
                    },
                ],
                { temperature: 0.1 },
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
            const llmCategorySuggestion = freeName
                ? {
                      name: freeName,
                      confidence:
                          Number.isFinite(freeConfidenceRaw) && freeConfidenceRaw > 0
                              ? Math.min(0.98, Math.max(0.45, freeConfidenceRaw))
                              : 0.68,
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
            const dedup = new Set<string>()
            const mapped: SuggestResult['candidates'] = []
            const newCategorySuggestions: string[] = []
            for (const cand of raw.slice(0, 6)) {
                const category = String(cand?.category ?? '').trim()
                if (!category) continue
                const folder = matchCategoryFolderGlobally(folders, category)
                if (!folder) {
                    if (!newCategorySuggestions.includes(category) && newCategorySuggestions.length < 3) {
                        newCategorySuggestions.push(category)
                    }
                    continue
                }
                if (dedup.has(folder.id)) continue
                dedup.add(folder.id)
                const confidence = Number(cand?.confidence)
                mapped.push({
                    folderId: folder.id,
                    name: folder.name,
                    path: this.store.folderPath(folder.id),
                    confidence:
                        Number.isFinite(confidence) && confidence > 0
                            ? Math.min(0.98, Math.max(0.45, confidence))
                            : 0.6,
                    source: 'llm',
                    reason: `LLM 推荐：${category}`,
                })
            }
            if (mapped.length === 0) {
                if (newCategorySuggestions.length === 0) return base
                return { ...base, newCategorySuggestions, llmCategorySuggestion }
            }
            const top = mapped[0]!
            return {
                category: top.name,
                confidence: top.confidence,
                source: base.source === 'none' ? 'keyword' : base.source,
                folderId: top.folderId,
                folderPath: top.path,
                privacy: false,
                candidates: mapped.slice(0, 3),
                newCategorySuggestions,
                llmCategorySuggestion,
            }
        } catch (err) {
            console.warn('[suggest] llm fallback failed:', String(err).slice(0, 120))
            return base
        }
    },
}
