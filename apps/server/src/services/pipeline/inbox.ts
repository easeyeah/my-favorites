/** D137④：Pipeline inbox 域方法组（partial-class，this: Pipeline；D130 store 模式） */
import {
    AUTO_MOVE_CONFIDENCE,
    canonicalizeUrl,
    checkPrivacy,
    classifyByRules,
    classifyMaterialKind,
    matchCategoryFolderGlobally,
    matchFolderByCodePrefix,
    matchFolderExact,
    normalizeFolderName,
    rulePathOf,
    splitCategoryPath,
} from '@mf/shared'
import { enqueueMirrorMoves } from '../organize/organize'
import { trackFeatureUsed, trackPlacements } from '../analytics'
import { recordRuleUsage, runWithAiCall, runWithAiTask } from '../ai-usage'
import { decidePurpose, ownBrandSoftwareDownload, PURPOSE_INSTRUCTIONS, PURPOSE_SCHEMA, readPurpose } from './purpose'
import { CLASSIFY_PRINCIPLE, userRulesNote } from './classify-prompt'
import { currentUserId, runAsUser } from '../../db/tenancy'
import { bookmarkGate } from '../sensitive/sensitive'
import type { Pipeline } from '../pipeline'
import { pipelineQueues } from './queues'
import type { FolderRow } from '../../db/store'

export const inboxMethods = {
    /**
     * D143 A2：服务端创建触发的收纳盒归位（web 粘贴 / bookmarklet / 分享 / MCP 收藏）。
     * 与扩展 flush 共用 processInbox（状态机 check 防重复分类）；触发即返回（D62①），
     * 全局单队列串行（D62②）；失败由 processInbox 内部 retry/ambiguous 状态机承接（D62③）。
     */
    enqueueInboxProcess(this: Pipeline, ids: string[]): void {
        const uid = currentUserId()
        pipelineQueues.inboxProcessQueue = pipelineQueues.inboxProcessQueue
            .then(() =>
                runAsUser(uid, async () => {
                    const inbox = this.store.inboxFolder()
                    if (!inbox) return
                    await this.processInbox(ids, inbox.id, {})
                }),
            )
            .catch(err => console.error('[inbox-trigger] failed:', String(err).slice(0, 160)))
    },

    async processInbox(this: Pipeline, 
        bookmarkIds: string[],
        inboxFolderId: string,
        opts: { deviceId?: string } = {},
    ): Promise<{
        moved: Array<{ id: string; to: string; source: string }>
        left: Array<{ id: string; reason: string }>
        versionId: string | null
        /** 异步识别已排队（尚非成功），不能计入 moved 或成功通知。 */
        queued: string[]
    }> {
        const moved: Array<{ id: string; to: string; source: string }> = []
        const left: Array<{ id: string; reason: string }> = []
        // D127：敏感词闸在整条收纳盒链路生效（规则/原型/LLM 三条出网路径共用同一次快照）。
        const gate = bookmarkGate(this.store)
        const pending: Array<{ id: string; title: string; url: string; hints?: string[]; warning?: string }> = []
        const queued: string[] = []
        const mediaJobs: Array<{ id: string }> = []
        const db = this.store.db

        // ---------- 阶段一：规则移动（单短事务，含镜像 + 版本） ----------
        const versionActionsA: unknown[] = []
        let firstVersionId: string | null = null
        db.exec('BEGIN')
        try {
            for (const id of bookmarkIds) {
                const bm = this.store.getBookmark(id)
                if (!bm || bm.materialized_at || bm.folder_id !== inboxFolderId) {
                    left.push({ id, reason: 'not_in_inbox' })
                    continue
                }
                const gateReason = gate(bm)
                if (gateReason) {
                    // 私密/隐私域/敏感内容一律不送模型；敏感内容保留在盒内等待用户显式处理。
                    left.push({
                        id,
                        reason:
                            gateReason === 'sensitive' || gateReason === 'semantic'
                                ? 'sensitive_content'
                                : 'privacy_domain',
                    })
                    this.store.upsertInboxState(
                        id,
                        'privacy_hold',
                        null,
                        gateReason === 'sensitive' || gateReason === 'semantic'
                            ? 'sensitive_content'
                            : 'privacy_domain',
                        0,
                    )
                    continue
                }
                const candidate = this.store.getMaterialCandidate(id)
                if (candidate && ['pending', 'retry', 'ready'].includes(candidate.state)) {
                    queued.push(id)
                    const kind = classifyMaterialKind(bm.url_canonical)?.kind
                    if (kind === 'video' || kind === 'image') {
                        mediaJobs.push({ id })
                        this.store.upsertInboxState(id, 'classifying', null, 'material_pending', 0)
                        continue // 媒体不先建普通目录，也不等待普通目录 LLM 分类。
                    }
                }
                const parsed = canonicalizeUrl(bm.url_canonical)
                const rule = parsed
                    ? classifyByRules(parsed.registrableDomain, bm.title)
                    : { category: '未分类', confidence: 0.3, source: 'none' as const }

                if (rule.confidence >= AUTO_MOVE_CONFIDENCE) {
                    // D155：规则带站点类型时按层级路径「准确新建」——已有「开发/技术社区」精确复用，
                    // 缺失的子级在正确父目录下补建（D144 逐级建目录），绝不建成带分隔符的单体目录、
                    // 也不退化成泛目录「开发」。域名规则置信 0.85 ≥ 自动归位门槛 0.8，符合 D71 新建门槛。
                    const target = this.ensureCategoryFolder(rulePathOf(rule).join('/'))
                    const before = this.store.moveBookmark(id, target.id)
                    if (before) this.store.rebaseMaterialCandidate(id, before.content_revision ?? 1)
                    // D99：偏好缓存记落点目录名（用户词汇），不记规则类目原词——回流建议/prompt 时不带偏
                    if (rule.source === 'domain_map') this.store.bumpDomain(parsed!.registrableDomain, target.name)
                    if (before) {
                        versionActionsA.push({
                            type: 'move',
                            bookmarkId: id,
                            fromFolderId: before.folder_id,
                            toFolderId: target.id,
                            revisionAfter: this.store.getBookmark(id)?.content_revision ?? 1,
                            meta: 'inbox_rule',
                        })
                        enqueueMirrorMoves(this.store, id, target.id, opts.deviceId)
                        moved.push({ id, to: target.name, source: 'rule' })
                    }
                    continue
                }
                pending.push({ id, title: bm.title, url: bm.url_canonical })
            }
            const versionIdA = versionActionsA.length > 0 ? this.store.saveVersion(null, versionActionsA) : null
            firstVersionId = versionIdA
            db.exec('COMMIT')
            trackPlacements(
                this.store,
                versionIdA,
                versionActionsA
                    .filter(a => (a as { type?: string }).type === 'move')
                    .map(a => {
                        const x = a as { bookmarkId: string; fromFolderId?: string; toFolderId: string; meta?: string }
                        return {
                            bookmarkId: x.bookmarkId,
                            fromFolderId: x.fromFolderId ?? null,
                            toFolderId: x.toFolderId,
                            versionId: versionIdA,
                            taskKind: 'inbox' as const,
                            source: x.meta === 'inbox_rule' ? 'rule' : 'unknown',
                        }
                    }),
            )
            // 收纳盒条目状态机（原型 06）：规则归位 → placed（带版本，撤销/改目录入口用）
            for (const m of moved.filter(x => x.source === 'rule')) {
                this.store.upsertInboxState(m.id, 'placed', null, m.to, 0)
                if (versionIdA) this.store.setInboxStateVersion(m.id, versionIdA)
            }
        } catch (err) {
            db.exec('ROLLBACK')
            throw err
        }

        this.enqueueInboxScan(mediaJobs)
        // ---------- 阶段一·五（D97）：原型 margin 直出 + top-3 候选注入（未配置嵌入则整层跳过） ----------
        const proto = this.opts.proto
        if (proto?.available()) {
            const directMoves: Array<{ id: string; toPath: string; folderId: string }> = []
            for (const p of pending) {
                const verdict = proto.classify(p.id)
                if (!verdict) continue
                if (verdict.direct && verdict.top[0]) {
                    directMoves.push({ id: p.id, toPath: verdict.top[0].path, folderId: verdict.top[0].folderId })
                } else if (verdict.top.length > 0) {
                    // 缩圈：把原型 top-3 路径交给 LLM 做小范围终审；负例降级附带警示
                    p.hints = verdict.top.map(t => t.path)
                    p.warning = verdict.warning
                }
            }
            if (directMoves.length > 0) {
                const versionActionsP: unknown[] = []
                db.exec('BEGIN')
                try {
                    let versionIdP: string | null = null
                    for (const mv of directMoves) {
                        const before = this.store.moveBookmark(mv.id, mv.folderId)
                        const after = this.store.getBookmark(mv.id)
                        if (!before || !after || after.folder_id !== mv.folderId) continue
                        versionActionsP.push({
                            type: 'move',
                            bookmarkId: mv.id,
                            fromFolderId: before.folder_id,
                            toFolderId: mv.folderId,
                            revisionAfter: after.content_revision ?? 1,
                            meta: 'inbox_proto',
                        })
                        enqueueMirrorMoves(this.store, mv.id, mv.folderId, opts.deviceId)
                        moved.push({ id: mv.id, to: mv.toPath, source: 'proto' })
                    }
                    if (versionActionsP.length > 0) {
                        versionIdP = this.store.saveVersion(null, versionActionsP)
                        for (const m of moved.filter(x => x.source === 'proto')) {
                            this.store.upsertInboxState(m.id, 'placed', null, m.to, 0)
                            if (versionIdP) this.store.setInboxStateVersion(m.id, versionIdP)
                        }
                    }
                    db.exec('COMMIT')
                    trackPlacements(
                        this.store,
                        versionIdP,
                        versionActionsP
                            .filter(a => (a as { type?: string }).type === 'move')
                            .map(a => {
                                const x = a as { bookmarkId: string; fromFolderId?: string; toFolderId: string; meta?: string }
                                return {
                                    bookmarkId: x.bookmarkId,
                                    fromFolderId: x.fromFolderId ?? null,
                                    toFolderId: x.toFolderId,
                                    versionId: versionIdP,
                                    taskKind: 'inbox' as const,
                                    source: x.meta === 'inbox_proto' ? 'prototype' : 'unknown',
                                }
                            }),
                    )
                } catch (err) {
                    db.exec('ROLLBACK')
                    throw err
                }
            }
            const movedIds = new Set(moved.filter(x => x.source === 'proto').map(x => x.id))
            for (let i = pending.length - 1; i >= 0; i--) {
                if (movedIds.has(pending[i]!.id)) pending.splice(i, 1)
            }
        }
        const llm = this.llmFor('organize')
        // 无 LLM：pending 项明确标注原因留在收件箱（永不丢书签）；重试计数 +1，超限转人工（ambiguous）
        if (!llm) {
            for (const p of pending) {
                left.push({ id: p.id, reason: 'no_llm' })
                this.bumpRetryState(p.id, 'no_llm')
            }
            this.enqueueInboxScan(queued.map(id => ({ id })))
            return { moved, left, versionId: firstVersionId, queued }
        }

        // ---------- 阶段二：LLM 批量精修（事务外计算；仅尚未被移走/改动的项） ----------
        let secondVersionId: string | null = null
        const createdThisBatch = new Set<string>() // D71：本批新建的目录（后续同类目视作已知，不重复过门槛）
        if (pending.length > 0) {
            const rulesRevBefore = this.store.privacyRevision()
            const baseRevisions = new Map(pending.map(p => [p.id, this.store.getBookmark(p.id)?.content_revision ?? 1]))
            // D76：目录上下文 = 完整路径 + 代表书签（按内容归纳语义，不凭名字字面猜）
            const { context: folderContext, names: folderNames } = this.folderContextForPrompt()
            const summaries = pending.map(p => this.store.getCache(p.id)?.l1_summary ?? '')
            try {
                const prefs = this.store.topCategories()
                const batchKey = `inbox:${pending.map(p => p.id).sort().join('|').slice(0, 110)}`
                const out = await runWithAiTask(
                    this.store,
                    { taskKey: batchKey, purpose: 'inbox', itemKeys: pending.map(p => p.id), firstOrganize: false },
                    () =>
                        runWithAiCall(() =>
                            llm.chatJson<{
                                results: Array<{ index: number; category: string; confidence: number; purpose?: unknown }>
                            }>([
                    {
                        role: 'system',
                        content:
                            '你是书签分类助手。现有目录（格式「路径：代表书签」——按代表书签归纳各目录的实际收录范围，不要仅凭目录名字面猜测）：\n' +
                            folderContext +
                            (prefs.length > 0 ? `\n用户常用目录（仅供同用途时参考）：${JSON.stringify(prefs)}` : '') +
                            '\n条目携带 protoCandidates（原型向量匹配的最可能目录，按可靠度降序）时优先在候选中判断；但原型只按标题相似度，仅供参考，明确不合适可越过。' +
                            'protoWarning 表示此前相似内容自动移入对应候选被用户撤销——避免再选该目录，改选其他候选或保留原位。' +
                            '\n' +
                            CLASSIFY_PRINCIPLE +
                            userRulesNote(this.store.getOrganizeRules()) +
                            PURPOSE_INSTRUCTIONS +
                            `只返回 JSON：{"results":[{"index":0,${PURPOSE_SCHEMA}}]}，每条独立判断，不得遗漏 index。`,
                    },
                    {
                        role: 'user',
                        content: JSON.stringify(
                            pending.map((p, i) => ({
                                index: i,
                                title: p.title,
                                url: p.url,
                                summary: summaries[i],
                                ...(p.hints && p.hints.length > 0 ? { protoCandidates: p.hints } : {}),
                                ...(p.warning ? { protoWarning: p.warning } : {}),
                            })),
                        ),
                    },
                ]),
                        ),
                )
                // 提交短事务：逐项重查（仍在 inbox / revision 未变 / 隐私规则未变 / 非私密）
                const versionActionsB: unknown[] = []
                const movedB: Array<{ id: string; to: string; source: string }> = []
                db.exec('BEGIN')
                try {
                    for (const [index, item] of pending.entries()) {
                        const row = out.results?.find(r => r?.index === index)
                        const extracted = readPurpose(row?.purpose, [item.title, summaries[index]])
                        const decision = extracted && ownBrandSoftwareDownload(extracted, item.url)
                            ? null
                            : decidePurpose(row?.purpose, [item.title, summaries[index]], folderNames)
                        const r = decision === undefined && row ? row : {
                            category: decision?.category ?? '', confidence: decision?.confidence ?? 0,
                        }
                        if (!((r.confidence ?? 0) >= 0.6 && r.category && r.category !== '未分类')) {
                            left.push({ id: item.id, reason: 'low_confidence' })
                            // D37：歧义阈值 80% 起步（AUTO_MOVE_CONFIDENCE）——低于 0.6 直接歧义滞留，0.6–0.8 之间
                            // 由 /inbox/process 调用方决定（本流水线保守：不足 0.8 不强移，标歧义）
                            this.store.upsertInboxState(item.id, 'ambiguous', r.confidence ?? null, 'low_confidence', 0)
                            continue
                        }
                        // D71 新目录创建门槛：现有目录 ≥0.6 即归位；要「新建目录」必须 ≥AUTO_MOVE_CONFIDENCE(0.8)——
                        // 不足则歧义滞留（popup 内联询问）。「宁可问一下，也不悄悄长出新目录」：
                        // AI 建的新目录经双向同步会出现在浏览器书签栏，静默增殖最伤信任（D55 同族教训）。
                        // D98：编号前缀归一化命中也算「现有目录」——模型答「开发」而库里有「B 开发」时复用，
                        // 不再因字面不同被误判成新目录。
                        const knownFolders = new Set([...folderNames, ...createdThisBatch])
                        if (
                            !knownFolders.has(r.category) &&
                            !this.resolveCategoryFolder(r.category) &&
                            (r.confidence ?? 0) < AUTO_MOVE_CONFIDENCE
                        ) {
                            left.push({ id: item.id, reason: 'new_folder_low_confidence' })
                            this.store.upsertInboxState(item.id, 'ambiguous', r.confidence ?? null, 'new_folder', 0)
                            continue
                        }
                        const bm = this.store.getBookmark(item.id)
                        if (!bm || bm.folder_id !== inboxFolderId) {
                            left.push({ id: item.id, reason: 'stale_moved_by_user' })
                            continue
                        }
                        if ((bm.content_revision ?? 1) !== (baseRevisions.get(item.id) ?? 1)) {
                            left.push({ id: item.id, reason: 'stale_modified_by_user' })
                            continue
                        }
                        if (
                            gate(bm) ||
                            this.store.privacyRevision() !== rulesRevBefore ||
                            this.privacyCheck(bm.url_raw)
                        ) {
                            left.push({ id: item.id, reason: 'stale_policy' })
                            continue
                        }
                        const target = this.ensureCategoryFolder(r.category)
                        createdThisBatch.add(r.category) // D71：登记本批新目录
                        const before = this.store.moveBookmark(item.id, target.id)
                        if (before) {
                            this.store.rebaseMaterialCandidate(item.id, before.content_revision ?? 1)
                            versionActionsB.push({
                                type: 'move',
                                bookmarkId: item.id,
                                fromFolderId: before.folder_id,
                                toFolderId: target.id,
                                revisionAfter: this.store.getBookmark(item.id)?.content_revision ?? 1,
                                meta: 'inbox_llm',
                            })
                            enqueueMirrorMoves(this.store, item.id, target.id, opts.deviceId)
                            movedB.push({ id: item.id, to: target.name, source: 'llm' })
                        }
                    }
                    secondVersionId = versionActionsB.length > 0 ? this.store.saveVersion(null, versionActionsB) : null
                    db.exec('COMMIT')
                    trackPlacements(
                        this.store,
                        secondVersionId,
                        versionActionsB
                            .filter(a => (a as { type?: string }).type === 'move')
                            .map(a => {
                                const x = a as { bookmarkId: string; fromFolderId?: string; toFolderId: string; meta?: string }
                                return {
                                    bookmarkId: x.bookmarkId,
                                    fromFolderId: x.fromFolderId ?? null,
                                    toFolderId: x.toFolderId,
                                    versionId: secondVersionId,
                                    taskKind: 'inbox' as const,
                                    source: x.meta === 'inbox_llm' ? 'model' : 'unknown',
                                }
                            }),
                    )
                    moved.push(...movedB) // 提交成功才对外报告移动（回滚不虚报）
                    for (const m of movedB) {
                        this.store.upsertInboxState(m.id, 'placed', null, m.to, 0)
                        if (secondVersionId) this.store.setInboxStateVersion(m.id, secondVersionId)
                    }
                } catch (err) {
                    db.exec('ROLLBACK')
                    throw err
                }
            } catch (err) {
                // LLM 不可用或提交异常：pending 项留在收件箱（原因码可解释；不丢书签）
                if (String(err).includes('llm_unavailable') || String(err).includes('LlmUnavailableError')) {
                    for (const p of pending) left.push({ id: p.id, reason: 'llm_unavailable' })
                } else {
                    for (const p of pending) left.push({ id: p.id, reason: 'commit_failed' })
                }
                for (const p of pending) this.bumpRetryState(p.id, 'llm_unavailable')
            }
        }

        // 新入口均识别实际正文（包括规则归位的文章），不以 title/URL 的 material 布尔作为移出证据。
        this.enqueueInboxScan(queued.map(id => ({ id })))
        if (moved.length > 0) {
            trackFeatureUsed(this.store, 'inbox_auto_sort', opts.deviceId ? 'auto' : 'manual')
            const ruleMoved = moved.filter(m => m.source === 'rule' || m.source === 'proto')
            if (ruleMoved.length > 0 && !llm) {
                recordRuleUsage(this.store, {
                    purpose: 'inbox',
                    taskKey: `inbox_rule_${Date.now()}`,
                    itemKeys: moved.map(m => m.id),
                    firstOrganize: false,
                })
            }
        }

        return { moved, left, versionId: firstVersionId ?? secondVersionId, queued }
    },

    /** 重试状态：attempts+1；达到 5 次（原型 06「第 n/5 次」）转人工 = ambiguous 滞留 */
    bumpRetryState(this: Pipeline, bookmarkId: string, reason: string): void {
        const prev = this.store.getInboxState(bookmarkId)
        const attempts = (prev?.attempts ?? 0) + 1
        if (attempts >= 5) {
            this.store.upsertInboxState(bookmarkId, 'ambiguous', null, `retry_exhausted:${reason}`, attempts)
        } else {
            this.store.upsertInboxState(bookmarkId, 'retry', null, reason, attempts)
        }
    },

    /**
     * D98/D99：类目 → 用户目录解析，收口到 shared 统一解析层
     * （精确名 → 顶级目录编号前缀唯一匹配；歧义不猜）。规则路径、LLM 路径、
     * popup suggest、域名偏好写入共用——本地已有目录优先，找不到才走各自的新建门槛。
     */
    resolveCategoryFolder(this: Pipeline, category: string): FolderRow | undefined {
        return matchCategoryFolderGlobally(this.store.listFolders(), category)
    },

    /**
     * D144：类目落点按分隔符逐级解析（「娱乐\视频」→ 娱乐/视频 两层）——首级走 D99/D131
     * 全局梯子（精确名/顶级编号前缀），其后每级先在父下找已有目录（精确名/编号前缀），
     * 缺哪级补哪级，子级 root 跟随父级。D131 旧行为「路径停在最深已有祖先」会让子级意图丢失
     * （模型说要 娱乐/视频，结果全堆进 娱乐）——D144 用户拍板改为在祖先之下续建子目录，改为在祖先之下续建子目录。
     *
     * D156 同义闸（只拦 AI 自动新建，两个收纳盒入口在此汇聚）：某一段在目标父下不存在、
     * 全局梯子也解析不到时，**先按名称归一判同义**（编号前缀/空白/大小写差异视为同名）——
     * 命中则复用既有目录，绝不悄悄新建重复目录。这是「分类池膨胀」的事前防线；
     * 语义相似不在此列（回测证伪，只进建议清单由人拍板）。
     */
    ensureCategoryFolder(this: Pipeline, name: string): { id: string; name: string } {
        const segments = splitCategoryPath(name)
        if (segments.length === 0) {
            const created = this.store.createFolder(name, null, 'ai_created')
            return { id: created.id, name: created.name }
        }
        const all = this.store.listFolders()
        let parent: FolderRow | undefined
        let hit: FolderRow | undefined
        for (const seg of segments) {
            const scope = parent === undefined ? undefined : all.filter(f => f.parent_id === parent!.id)
            hit =
                parent === undefined
                    ? matchCategoryFolderGlobally(all, seg)
                    : (matchFolderExact(scope!, seg) ?? matchFolderByCodePrefix(scope!, seg))
            if (!hit) {
                // D156：新建前同义闸——全库名称归一命中即复用（同级优先，跨级取全局梯子已做过的补充）
                const synonym =
                    this.findSynonymFolder(seg, parent?.id ?? null) ?? this.findSynonymFolder(seg, null)
                if (synonym) {
                    hit = synonym
                }
            }
            if (!hit) {
                hit = this.store.createFolder(seg, parent?.id ?? null, 'ai_created', false, parent?.root ?? 'bar')
            }
            parent = hit
        }
        return { id: hit!.id, name: hit!.name }
    },

    /**
     * D156 同义闸内核：目标父下（parentId=null 时全库根级）按名称归一找同名目录。
     * 只认确定性判据（编号前缀/空白/大小写差异），歧义（两个同名候选）不猜——宁可不复用也不误落。
     */
    findSynonymFolder(this: Pipeline, name: string, parentId: string | null): FolderRow | undefined {
        const normalized = normalizeFolderName(name)
        if (!normalized) return undefined
        const all = this.store.listFolders()
        const candidates = all.filter(
            f => f.is_system_inbox !== 1 && normalizeFolderName(f.name) === normalized,
        )
        if (candidates.length === 0) return undefined
        // 同父优先（结构与语义最近）；根级无父时取根级候选
        const sameParent = candidates.filter(f => (f.parent_id ?? null) === parentId)
        if (sameParent.length === 1) return sameParent[0]
        if (sameParent.length > 1) return undefined // 歧义不猜
        const rootLevel = candidates.filter(f => (f.parent_id ?? null) === null)
        return rootLevel.length === 1 ? rootLevel[0] : undefined
    },
}
