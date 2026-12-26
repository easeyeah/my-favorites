import { modelFolderSamples } from '../sensitive/sensitive'
/**
 * 整理服务（F3，D27 act + undo）：一次调用 = 计划 + 直接生效，事后可撤销
 *
 * M1 支持两类指令 + 自由对话：
 *  - 重新分类（"整理"/"重新分类"，可带范围文件夹名）→ 逐条分类产出 move/createFolder
 *  - 合并重复（"合并重复"/"去重"）→ 同域同名的合并动作（与「重复」页签实时视图同源）
 *  - 其他消息 → 指引性回答（不产出动作）
 * D27：砍掉「diff 预览 → 确认 → 应用」确认流——指令即执行（乐观校验通过直接落库），
 * 完成后由客户端按通知偏好（D28）呈现摘要；安全网 = organize_version 全量版本 + 一键回滚。
 * 红线：删除类操作永不自动执行（动作类型仅 move/merge/createFolder；归档/删除只出建议清单）。
 *
 * A3-2/3/4/5（2026-11-17）：
 *  - 动作保存稳定实体 ID + 原始状态（base_state）+ 修订版本（base_revisions）；
 *  - 提交在单事务中完成（校验/变更/版本/变更日志），失败整体回滚；
 *  - 冲突检测：计划生成后被用户手动改过的项目跳过并报告（不静默覆盖）；
 *  - 合并改软归档（archived_into 指向保留方），正文缓存/快照/隐私属性保留，回滚可恢复。
 *
 * DEV-08（2026-11-18）统一提交内核：
 *  - 目标目录按稳定 ID（plannedFolderId）解析，同名目录可区分（不再按名称 find-by-name）；
 *  - 提交短事务内重查：隐私策略/私密状态/当前父目录/revision/目标存在性/收纳盒归属；
 *  - 提交幂等：崩溃后重试返回原版本（不产生第二份版本）；
 *  - 撤销 = 新增 undo 版本（reverts_version_id 指向原版本），原历史永不删除；
 *    撤销同时入队反向镜像操作（撤销与镜像同事务，崩溃无空窗）；
 *  - 隐私重查：LLM 等待期间用户新增隐私规则或设私密 → 结果丢弃（原因码 stale_policy）。
 */
import {
    canonicalizeUrl,
    AUTO_MOVE_CONFIDENCE,
    classifyByRules,
    isPrivacyDomain,
    isSensitiveContent,
    matchCategoryFolderGlobally,
    matchFolderByCodePrefix,
    PRIVATE_FOLDER_NAME,
    rulePathOf,
} from '@mf/shared'
import type { LlmClient } from '@mf/ai/llm-client'
import type { Store, BookmarkRow } from '../../db/store'
import { now, newId } from '../../db/connection'
import { assertLibraryWriteAllowed } from '../../db/reimport-guard'
import { bookmarkGate } from '../sensitive/sensitive'
import { SensitiveSemanticIndex } from '../sensitive/sensitive-semantic'
import { CLASSIFY_PRINCIPLE } from '../pipeline/classify-prompt'
import { decidePurpose, PURPOSE_INSTRUCTIONS, PURPOSE_SCHEMA } from '../pipeline/purpose'
import { rejectFingerprintOf, runWithIsolation } from './llm-isolation'
import { isFirstOrganizePending, recordRuleUsage, runWithAiCall, runWithAiTask } from '../ai-usage'

/** D104：LLM 分类批次大小（常数即决策：单条 title+url+摘要 ≈ 200–300 字符，40 条 ≈ 10KB prompt，
 *  稳在供应商上下文与单调用时延内；全库整理按此串行分批——此前因「一把梭单调用」的顾虑
 *  把范围静默截前 500 条，用户拍板两者都不要：分批保住全库，批次保住单调用）。 */
const LLM_CLASSIFY_BATCH = 40

interface PendingItem {
    id: string
    title: string
    url: string
    folderId: string
}

/** D89 计划作用域：全库整理不传 allowed/createParent；目录级整理限定子树并在该目录下建子目录 */
interface PlanScopeOptions {
    scopeLabel: string
    /** 可选目标目录 ID 集合（null/undefined = 全库任意目录） */
    allowedFolderIds?: Set<string>
    /** 新建目录挂载父级（null = 根级） */
    createParentId?: string | null
    /** 目录语义上下文（D76 口径：路径 + 代表书签） */
    folderContext?: { context: string; names: string[] }
}

export interface OrganizeActionView {
    type: 'move' | 'rename' | 'merge' | 'createFolder' | 'markPrivate'
    bookmarkId?: string
    bookmarkTitle?: string
    fromFolder?: string
    toFolder?: string
    newTitle?: string
    oldTitle?: string
    mergeFrom?: string[]
    folderName?: string
    /** createFolder 动作：计划创建的 folderId；move 动作引用它作为稳定目标（同名可区分） */
    plannedFolderId?: string
    /** D89 目录级整理：新建子目录挂载的父目录（缺省=根级，与全库整理一致） */
    parentFolderId?: string
}

/**
 * 一次整理调用的结果（D27 act + undo：无确认流，直接生效）。
 * actions = 只读明细（客户端按目录分组折叠展示；不再承担确认职责）。
 */
export interface OrganizeRunResult {
    sessionId: string
    status: 'applied' | 'answered'
    answer: string
    actions: OrganizeActionView[] | null
    versionId?: string
    applied?: number
    conflicts?: Array<{ bookmarkId: string; reason: string }>
    /** 实际生效动作（服务端偏好记忆用） */
    appliedActions?: Array<{
        type: string
        toFolderName?: string
        bookmarkId?: string
        fromFolderId?: string
        toFolderId?: string
    }>
}

/** 提交时每项动作的上下文重查结果 */
interface CommitCheck {
    ok: boolean
    reason?: 'modified_after_proposal' | 'bookmark_deleted' | 'privacy_changed' | 'target_missing' | 'not_in_inbox'
}

/**
 * DEV-08 提交内核：单条动作在事务内的前置重查。
 * 统一供功能点整理与收纳盒流水线使用（D42 起聊天整理下线）；任何一项不过 → 该项跳过并给原因码。
 */
function commitCheck(
    store: Store,
    bookmarkId: string,
    opts: { baseRevision?: number; requireInFolderId?: string; targetFolderId?: string } = {},
): CommitCheck {
    const bm = store.getBookmark(bookmarkId)
    if (!bm) return { ok: false, reason: 'bookmark_deleted' }
    if (opts.baseRevision !== undefined && (bm.content_revision ?? 1) !== opts.baseRevision) {
        return { ok: false, reason: 'modified_after_proposal' }
    }
    if (opts.requireInFolderId && bm.folder_id !== opts.requireInFolderId) {
        return { ok: false, reason: 'not_in_inbox' }
    }
    // 隐私重查（当前规则/当前私密状态——LLM 等待期间可能已变化）
    if (bm.is_private === 1 || isPrivacyDomain(bm.url_raw, { patterns: store.privacyPatterns() })) {
        return { ok: false, reason: 'privacy_changed' }
    }
    if (opts.targetFolderId && !store.getFolder(opts.targetFolderId)) {
        return { ok: false, reason: 'target_missing' }
    }
    return { ok: true }
}

/**
 * DEV-08 镜像补偿入队（必须在提交事务内调用）：
 * 为书签的全部身份（限定 deviceId 时过滤）排浏览器节点移动操作。
 * 使用 store 幂等入队——同一事务内落库，崩溃无「已提交但无镜像」空窗。
 */
export function enqueueMirrorMoves(
    store: Store,
    appBookmarkId: string,
    targetFolderId: string,
    deviceId?: string,
): void {
    const target = store.getFolder(targetFolderId)
    if (!target) return
    for (const ident of store.identitiesForApp(appBookmarkId)) {
        if (deviceId && ident.device_id !== deviceId) continue
        store.enqueueBrowserOpIdempotent({
            deviceId: ident.device_id,
            op: 'move',
            browserBookmarkId: ident.browser_bookmark_id,
            targetBrowserParentId: `app-folder:${target.id}`,
            payload: {
                folderName: target.name,
                appFolderId: target.id,
                folderPath: store.folderPath(target.id),
                folderRoot: target.root === 'other' ? 'other' : 'bar',
            },
        })
    }
}

/**
 * D45 浏览器书签重排排队：为每个含身份映射书签的目录，按管理台列表口径
 * （pinned DESC, added_at DESC, id）生成浏览器节点顺序快照，入队 reorder 操作。
 * 重排以最新快照为准：同设备+目录的旧 pending reorder 先终结再入队（防过期顺序）。
 * 返回各设备入队的目录操作数；无映射设备自然零操作。
 */
export function enqueueBrowserReorder(store: Store, deviceId?: string): { queued: number; folders: number } {
    let queued = 0
    let folders = 0
    for (const folder of store.listFolders()) {
        const bms = store.listBookmarks({ folderId: folder.id, limit: 5000 })
        if (bms.length === 0) continue
        // 浏览器节点 id 按管理台顺序排列（仅收录该目录下有身份映射的书签）
        const byDevice = new Map<string, string[]>()
        for (const bm of bms) {
            for (const ident of store.identitiesForApp(bm.id)) {
                if (deviceId && ident.device_id !== deviceId) continue
                const arr = byDevice.get(ident.device_id) ?? []
                arr.push(ident.browser_bookmark_id)
                byDevice.set(ident.device_id, arr)
            }
        }
        if (byDevice.size === 0) continue
        folders++
        const target = `app-folder:${folder.id}`
        for (const [dev, order] of byDevice) {
            store.cancelPendingReorderOps(dev, target)
            store.cancelPendingReorderOps(dev, `mf-folder:${folder.name}`)
            store.enqueueBrowserOp({
                deviceId: dev,
                op: 'reorder',
                targetBrowserParentId: target,
                payload: { folderName: folder.name, order },
            })
            queued++
        }
    }
    return { queued, folders }
}

export class OrganizeService {
    constructor(
        private store: Store,
        private llmFor: (purpose: 'organize' | 'summarize' | 'embedding') => LlmClient | null,
    ) {}

    /**
     * 整理入口（D27 act + undo）：计划 + 直接生效一次完成。
     * 产出动作 → 落库 session（proposed）→ 同步提交（apply 内核，事务 + 幂等）→
     * 返回 applied 结果与只读明细。无动作 → answered（仅指引/说明）。
     */
    async handleMessage(message: string): Promise<OrganizeRunResult> {
        assertLibraryWriteAllowed(this.store.db)
        let answer = ''
        let proposal: OrganizeActionView[] | null = null

        if (/重新分类|整理/.test(message)) {
            const scopeFolder = this.extractScopeFolder(message)
            const result = await this.planReclassify(scopeFolder)
            proposal = result.proposal
            answer = result.summary
            return this.finish(message, answer, proposal, result.baseRevisions)
        } else if (/合并重复|去重|重复/.test(message)) {
            const result = this.planMergeDuplicates()
            proposal = result.proposal
            answer = result.summary
        } else {
            answer =
                '当前支持：①「整理」/「重新分类」——按内容重排书签（可指定范围，如“整理 开发 文件夹”）；②「合并重复」——清理规范化后重复的 URL。请告诉我你想做什么。'
        }

        return this.finish(message, answer, proposal)
    }

    /**
     * D89 目录级重新整理：范围 = 该目录（默认含子目录），目标目录限定在子树内，
     * 允许 AI 在该目录下新建子目录；永不跨出子树、永不删除/归档（红线③）。
     * 与全库重整理共用计划/提交内核，版本可整批撤销（D27）。
     */
    async reclassifyFolder(folderId: string, opts: { includeSubfolders?: boolean } = {}): Promise<OrganizeRunResult> {
        assertLibraryWriteAllowed(this.store.db)
        const folder = this.store.getFolder(folderId)
        if (!folder || folder.is_system_inbox === 1) throw new Error('folder_not_found')
        const includeSubfolders = opts.includeSubfolders !== false
        const subtreeIds = includeSubfolders ? this.store.folderSubtreeIds(folderId) : [folderId]
        // 已归档条目不在当前管理视图内，目录级整理不打扰（状态保持归档）
        const scope = this.store
            .listBookmarks({ folderIds: subtreeIds, limit: 'all' })
            .filter(b => b.status !== 'archived')
        const subtreeIdSet = new Set(subtreeIds)
        const allowed = this.store.listFolders().filter(f => subtreeIdSet.has(f.id) && f.is_system_inbox !== 1)
        const allowedIds = new Set(allowed.map(f => f.id))
        const folderContext = this.buildSubtreeContext(folder, allowed)
        const { proposal, summary, baseRevisions } = await this.planReclassifyRows(scope, {
            scopeLabel: folder.name,
            allowedFolderIds: allowedIds,
            createParentId: folderId,
            folderContext,
        })
        return this.finish(`整理目录「${folder.name}」`, summary, proposal, baseRevisions)
    }

    /**
     * 目录语义上下文（D76 同口径，路径相对被整理目录）：让模型按代表书签判断子目录收录范围，
     * 而不是只凭目录名猜测。根 = 被整理目录自身。
     */
    private buildSubtreeContext(
        root: { id: string; name: string },
        folders: Array<{ id: string; parent_id: string | null; name: string }>,
    ): { context: string; names: string[] } {
        const byId = new Map(folders.map(f => [f.id, f] as const))
        const samples = modelFolderSamples(this.store, 3)
        const pathCache = new Map<string, string>()
        const pathOf = (id: string, visiting = new Set<string>()): string => {
            const hit = pathCache.get(id)
            if (hit !== undefined) return hit
            if (id === root.id) return root.name
            const f = byId.get(id)
            if (!f) return ''
            // 环守卫：parent_id 数据异常时不无限递归（folderSubtreeIds 已防环，此处防御）
            if (visiting.has(id)) return f.name
            visiting.add(id)
            const p = f.parent_id && byId.has(f.parent_id) ? `${pathOf(f.parent_id, visiting)}/${f.name}` : f.name
            pathCache.set(id, p)
            return p
        }
        const context = folders
            .map(
                f =>
                    `${pathOf(f.id)}：${(samples.get(f.id) ?? []).map(t => t.slice(0, 40)).join('、') || '（空目录）'}`,
            )
            .join('\n')
        return { context, names: folders.map(f => f.name) }
    }

    /** 计划会话落库 + 直接提交（D27）：全库与目录级整理共用。
     *  baseRevisions 由计划内核在任何 await 之前采集（D92：模型等待期间的用户修改必须能被识别为冲突）。 */
    private finish(
        message: string,
        answer: string,
        proposal: OrganizeActionView[] | null,
        plannedRevisions?: Record<string, number>,
    ): OrganizeRunResult {
        const sessionId = newId()
        // A3-2：动作保存稳定实体 ID + 原始状态（folder 快照）+ 修订版本
        // 冲突定义：提交时书签的 content_revision ≠ 计划时 → 用户手动改过 → 跳过
        const touchedIds = (proposal ?? [])
            .flatMap(a => [a.bookmarkId, ...(a.mergeFrom ?? [])])
            .filter((x): x is string => Boolean(x))
        const baseState: Record<string, string> = {}
        const baseRevisions: Record<string, number> = {}
        for (const id of touchedIds) {
            const bm = this.store.getBookmark(id)
            if (bm) {
                baseState[id] = bm.folder_id
                baseRevisions[id] = plannedRevisions?.[id] ?? bm.content_revision ?? 1
            }
        }
        const status = proposal && proposal.length > 0 ? 'proposed' : 'answered'
        this.store.db
            .prepare(
                'INSERT INTO organize_session (id, message, status, answer, proposal, base_state, base_revisions, created_at) VALUES (?,?,?,?,?,?,?,?)',
            )
            .run(
                sessionId,
                message,
                status,
                answer,
                proposal ? JSON.stringify(proposal) : null,
                Object.keys(baseState).length > 0 ? JSON.stringify(baseState) : null,
                Object.keys(baseRevisions).length > 0 ? JSON.stringify(baseRevisions) : null,
                now(),
            )

        // D27：有动作 → 直接提交生效（旧确认流的 /apply 端点已移除）
        if (status === 'proposed') {
            const result = this.apply(sessionId)
            return {
                sessionId,
                status: 'applied',
                answer,
                actions: proposal,
                versionId: result.versionId,
                applied: result.applied,
                conflicts: result.conflicts,
                appliedActions: result.appliedActions,
            }
        }
        return { sessionId, status: 'answered', answer, actions: proposal }
    }

    private extractScopeFolder(message: string): string | null {
        const m = /(?:整理|重新分类)\s*[\u4e00-\u9fa5A-Za-z0-9_ -]*?文件夹\s*(\S+)/.exec(message)
        if (m?.[1]) return m[1]
        // “整理 开发 文件夹” 形式
        const m2 = /(?:整理|重新分类)\s+(\S+)\s+文件夹/.exec(message)
        if (m2?.[1]) return m2[1]
        return null
    }

    private async planReclassify(scopeFolder: string | null): Promise<{
        proposal: OrganizeActionView[]
        summary: string
        scope: Array<{ id: string }>
        baseRevisions: Record<string, number>
    }> {
        let scope = this.store.listBookmarks({ limit: 'all' })
        if (scopeFolder) {
            const folder = this.store.findFolderByName(scopeFolder)
            if (!folder) {
                return { proposal: [], summary: `未找到文件夹「${scopeFolder}」`, scope: [], baseRevisions: {} }
            }
            scope = this.store.listBookmarks({ folderId: folder.id, limit: 'all' })
        }
        const { proposal, summary, baseRevisions } = await this.planReclassifyRows(scope, {
            scopeLabel: scopeFolder ?? '全库',
        })
        return { proposal, summary, scope, baseRevisions }
    }

    /** 计划内核（全库 / 目录级共用）：规则命中 → LLM 批量分类 → 只产出 move/createFolder */
    private async planReclassifyRows(
        scope: BookmarkRow[],
        opts: PlanScopeOptions,
    ): Promise<{ proposal: OrganizeActionView[]; summary: string; baseRevisions: Record<string, number> }> {
        const proposal: OrganizeActionView[] = []
        const pending: PendingItem[] = []
        // D92：修订基线在任何 await 之前采集——模型等待期间用户改过的条目在提交时按冲突跳过
        const baseRevisions: Record<string, number> = {}
        for (const bm of scope) baseRevisions[bm.id] = bm.content_revision ?? 1
        // D89 目录级：目标目录限定在子树内（含被整理目录自身——归到自身即 no-op）
        const allowedNames = opts.allowedFolderIds
            ? new Set(
                  this.store
                      .listFolders()
                      .filter(f => opts.allowedFolderIds!.has(f.id) && f.is_system_inbox !== 1)
                      .map(f => f.name),
              )
            : null

        // D124 语义第二道闸：每轮构建一次（原型按用户缓存 60s）；只读已有向量，零新增模型调用
        const gate = bookmarkGate(this.store, { semantic: new SensitiveSemanticIndex(this.store) })
        for (const bm of scope) {
            // D92/D43/D123 出网前唯一闸（私密 → 敏感词表 → 隐私域）：命中即不进 LLM 批次（供应商审核整包拒收）
            if (gate(bm)) continue
            const parsed = canonicalizeUrl(bm.url_canonical)
            const rule = parsed ? classifyByRules(parsed.registrableDomain, bm.title) : null
            if (rule && rule.confidence >= AUTO_MOVE_CONFIDENCE) {
                // D155：规则带站点类型时按层级路径解析（仅复用现有目录：有「开发/技术社区」落子目录，
                // 无则退回领域「开发」，绝不新建命名带分隔符的目录——新建语义归 ensureFolder 的领域级分支）。
                const ruleSegments = rulePathOf(rule)
                // 只有真正落到「站点类型」子目录（leaf 名匹配）才算层级命中；否则退回领域级旧语义
                const resolved = ruleSegments.length > 1
                    ? matchCategoryFolderGlobally(this.store.listFolders(), ruleSegments.join('/'))
                    : undefined
                const hierarchical = resolved && resolved.name === ruleSegments.at(-1) ? resolved : undefined
                const categoryName = hierarchical ? hierarchical.name : rule.category
                // 目录级整理只接受子树内已有目录；规则指向外部目录时保持原位（不跨出子树）
                if (allowedNames && !allowedNames.has(categoryName)) continue
                const target = hierarchical
                    ? hierarchical.id
                    : this.ensureFolder(rule.category, proposal, opts.createParentId ?? null, opts.allowedFolderIds)
                const targetName = this.store.getFolder(target)?.name ?? categoryName
                const from = this.store.getFolder(bm.folder_id)
                // D99：按目录 id 判 no-op（复用「B 开发」承接「开发」时，同名比较会把已在目标的条目误报成待挪）
                if (from && from.id !== target) {
                    proposal.push({
                        type: 'move',
                        bookmarkId: bm.id,
                        bookmarkTitle: bm.title,
                        fromFolder: from.name,
                        toFolder: targetName,
                        plannedFolderId: target,
                    })
                }
                continue
            }
            pending.push({ id: bm.id, title: bm.title, url: bm.url_canonical, folderId: bm.folder_id })
        }

        // F3.8 偏好记忆注入 + LLM 批量分类（无 LLM 时保留原位并在 summary 说明）
        const llm = this.llmFor('organize')
        const prefs = this.store.topCategories()
        const quarantined: PendingItem[] = []
        // D92：模型故障不再静默吞掉——未完成的判断如实计入说明，不能包装成「分类一致」
        // D104：按 LLM_CLASSIFY_BATCH 串行分批——全库整理既不再截前 500 条，也不一把梭单调用；
        // 单批失败（故障/限流/审核预算耗尽）只损失该批并如实计入 llmFailed，其余批次照常。
        let llmFailed = 0
        if (pending.length > 0 && llm) {
            const folderNames = opts.allowedFolderIds
                ? [...(allowedNames ?? [])]
                : this.store
                      .listFolders()
                      .filter(f => !f.is_system_inbox)
                      .map(f => f.name)
            const userRules = this.store.getOrganizeRules()
            const budget = { calls: 0 }
            // D123 拒收负缓存：上次已定位为肇因的内容不再发送（跳过不付费），按隔离语义处置
            const rejectedBefore = this.store.getRejectCache(pending.map(p => rejectFingerprintOf(p.title, p.url)))
            const fresh = pending.filter(p => !rejectedBefore.has(rejectFingerprintOf(p.title, p.url)))
            for (const item of pending) {
                if (!rejectedBefore.has(rejectFingerprintOf(item.title, item.url))) continue
                quarantined.push(item)
                proposal.push(this.markPrivateView(item, proposal))
            }
            const aiTaskKey = newId()
            const firstOrganize = isFirstOrganizePending(this.store)
            for (let i = 0; i < fresh.length; i += LLM_CLASSIFY_BATCH) {
                const slice = fresh.slice(i, i + LLM_CLASSIFY_BATCH)
                try {
                    const {
                        classified,
                        quarantined: isolated,
                        unprocessed,
                    } = await runWithAiTask(
                        this.store,
                        {
                            taskKey: aiTaskKey,
                            purpose: 'organize',
                            itemKeys: slice.map(p => p.id),
                            firstOrganize,
                        },
                        () =>
                            this.classifyPending(
                                llm,
                                slice,
                                folderNames,
                                prefs,
                                userRules,
                                budget,
                                opts.folderContext?.context,
                                opts.scopeLabel,
                            ),
                    )
                    // D123：隔离定位到的肇因项落负缓存——下一次整理不再重发、不再付费
                    if (isolated.length > 0) {
                        this.store.saveRejectCache(
                            isolated.map(p => ({
                                fingerprint: rejectFingerprintOf(p.title, p.url),
                                reason: 'content_rejected_by_model',
                            })),
                        )
                    }
                    for (const { item, category } of classified) {
                        const categoryName = category.trim()
                        // 目录名卫生：拒绝路径形态/超长/空名（模型偶尔返回「一级/二级」或整句），不据此建目录
                        if (!categoryName || categoryName.includes('/') || categoryName.length > 40) continue
                        // 目录级：模型可能自拟新目录名（允许在其下新建）；已有目录名必须在子树内
                        if (
                            allowedNames &&
                            !allowedNames.has(categoryName) &&
                            this.store.findFolderByName(categoryName)
                        ) {
                            continue
                        }
                        const target = this.ensureFolder(
                            categoryName,
                            proposal,
                            opts.createParentId ?? null,
                            opts.allowedFolderIds,
                        )
                        const targetName = this.store.getFolder(target)?.name ?? categoryName
                        const from = this.store.getFolder(item.folderId)
                        // D99：按目录 id 判 no-op，move 标签写实际落点目录名（复用编号前缀目录时不谎报类目原词）
                        if (from && from.id !== target) {
                            proposal.push({
                                type: 'move',
                                bookmarkId: item.id,
                                bookmarkTitle: item.title,
                                fromFolder: from.name,
                                toFolder: targetName,
                                plannedFolderId: target,
                            })
                        }
                    }
                    // D43 事后隔离：审核单点拒收定位到的肇因项 → 标私密并移入「私人收藏」，整次整理不再因它失败
                    quarantined.push(...isolated)
                    for (const item of isolated) {
                        proposal.push(this.markPrivateView(item, proposal))
                    }
                    llmFailed += unprocessed.length
                } catch (err) {
                    // LLM 故障/限流/返回无效：本批保持原位并如实说明，其余批次不受牵连
                    llmFailed += slice.length
                    console.warn('[organize] llm classify failed:', String(err).slice(0, 160))
                }
            }
        }

        if (!llm && pending.length > 0) {
            recordRuleUsage(this.store, {
                purpose: 'organize',
                taskKey: `rule_${newId()}`,
                itemKeys: scope.map(b => b.id),
                firstOrganize: isFirstOrganizePending(this.store),
            })
        }

        const quarantineNote =
            quarantined.length > 0
                ? `其中 ${quarantined.length} 条被供应商内容审核拒收，已自动标私密并移入「${PRIVATE_FOLDER_NAME}」（版本历史可撤销）。`
                : ''
        const scopeNote = opts.allowedFolderIds ? `目录「${opts.scopeLabel}」及其子目录` : '全库'
        const llmNote = !llm && pending.length > 0 ? '未配置模型：仅应用规则分类，其余保持原位。' : ''
        const failureNote = llmFailed > 0 ? `模型处理失败，未完成 ${llmFailed} 条判断，这些书签保持原位。` : ''
        const summary =
            proposal.length > 0
                ? `${scopeNote}共扫描 ${scope.length} 条，已直接归位 ${proposal.length} 项变更；每一次挪动都记入版本历史，可整批撤销（D27）。${quarantineNote}${llmNote}${failureNote}`
                : llmFailed > 0
                  ? `${scopeNote}共扫描 ${scope.length} 条。${failureNote}`
                  : `${scopeNote}共扫描 ${scope.length} 条，分类结果与现有目录一致，无需挪动。${quarantineNote}${llmNote}`
        return { proposal, summary, baseRevisions }
    }

    /**
     * D43 LLM 批量分类 + 审核失败二分隔离。
     * 二分隔离与拒收负缓存都在 `llm-isolation.ts`（单一实现，整理任务共用）：
     *  - 正常批次：一次调用返回全部结果（index 为本批内相对序号）。
     *  - 审核类错误：批量 >1 → 对半拆成两次串行重试（预算封顶 MAX_ISOLATE_CALLS）；
     *    批量 =1 → 该条即肇因项，隔离返回（上层标私密 + 移入私人收藏）。
     *  - 预算耗尽：本块放弃（不隔离、不误伤），放弃条目进 unprocessed 如实上报（不静默消失）。
     *  - 非审核错误（故障/限流）原样上抛，由调用方按批保持原位并计入失败。
     */
    private async classifyPending(
        llm: LlmClient,
        items: PendingItem[],
        folderNames: string[],
        prefs: unknown[],
        userRules: unknown[],
        budget: { calls: number },
        folderContext?: string,
        scopeLabel?: string,
    ): Promise<{
        classified: Array<{ item: PendingItem; category: string }>
        quarantined: PendingItem[]
        /** 隔离预算耗尽时放弃的条目：调用方计入 llmFailed（D104：失败必须可数） */
        unprocessed: PendingItem[]
    }> {
        if (items.length === 0) return { classified: [], quarantined: [], unprocessed: [] }
        const call = async (slice: PendingItem[]) => {
            const summaries = slice.map(item => this.store.getCache(item.id)?.l1_summary ?? '')
            const out = await runWithAiCall(() => llm.chatJson<{
                results: Array<{ index: number; category: string; confidence: number; purpose?: unknown }>
            }>([
                {
                    role: 'system',
                    content:
                        '你是书签分类助手。' + CLASSIFY_PRINCIPLE +
                        (folderContext
                            ? `现有目录（格式「路径：代表书签」——按代表书签归纳各目录的实际收录范围，不要仅凭目录名字面猜测）：\n${folderContext}\n`
                            : `现有目录：${JSON.stringify(folderNames)}`) +
                        (prefs.length > 0 ? `。用户常用目录（仅供同用途时参考）：${JSON.stringify(prefs)}` : '') +
                        (userRules.length > 0 ? `。用户整理偏好（必须遵守）：${JSON.stringify(userRules)}` : '') +
                        PURPOSE_INSTRUCTIONS +
                        (folderContext && scopeLabel ? `新目录将创建在「${scopeLabel}」下。` : '') +
                        `只返回 JSON {"results":[{"index":0,${PURPOSE_SCHEMA}}]}，每条独立判断。`,
                },
                {
                    role: 'user',
                    content: JSON.stringify(
                        slice.map((p, i) => ({
                            index: i,
                            title: p.title,
                            url: p.url,
                            summary: summaries[i],
                        })),
                    ),
                },
            ]))
            const rows: Array<{ item: PendingItem; category: string }> = []
            for (const r of out.results ?? []) {
                const item = slice[r.index]
                if (!item) continue
                const decision = decidePurpose(r.purpose, [item.title, summaries[r.index]], folderNames)
                if (decision !== undefined) {
                    if (decision) rows.push({ item, category: decision.category })
                    continue
                }
                if ((r.confidence ?? 0) < 0.5 || !r.category || r.category === '未分类') {
                    continue
                }
                rows.push({ item, category: r.category })
            }
            return rows
        }
        const outcome = await runWithIsolation(items, call, budget)
        return { classified: outcome.ok, quarantined: outcome.rejected, unprocessed: outcome.abandoned }
    }

    /** D43 提议行：标私密 + 移入「私人收藏」（目录 find-or-create，撤销时空目录会被回收） */
    private markPrivateView(item: PendingItem, proposal: OrganizeActionView[]): OrganizeActionView {
        const plannedFolderId = this.ensureFolder(PRIVATE_FOLDER_NAME, proposal)
        return {
            type: 'markPrivate',
            bookmarkId: item.id,
            bookmarkTitle: item.title,
            toFolder: PRIVATE_FOLDER_NAME,
            plannedFolderId,
        }
    }

    private ensureFolder(
        name: string,
        proposal: OrganizeActionView[],
        parentId: string | null = null,
        scopeIds?: Set<string>,
    ): string {
        // D89：目录级整理先按「子树任意深度」解析同名现有目录——此前只查直接子级，
        // 模型返回孙级目录名（如 工作/开发/前端 的「前端」）会在父级下建出重复目录（D55/D71 病灶）。
        // D99：每层精确名未命中后再试编号前缀归一化唯一匹配（本地已有目录优先，歧义不猜）。
        if (scopeIds) {
            const rows = this.store.listFolders().filter(f => scopeIds.has(f.id) && f.is_system_inbox !== 1)
            const inScope = rows.find(f => f.name === name)
            if (inScope) return inScope.id
            const prefixed = matchFolderByCodePrefix(rows, name)
            if (prefixed) return prefixed.id
        } else if (parentId) {
            const rows = this.store.listFolders().filter(f => f.parent_id === parentId && f.is_system_inbox !== 1)
            const sibling = rows.find(f => f.name === name)
            if (sibling) return sibling.id
            const prefixed = matchFolderByCodePrefix(rows, name)
            if (prefixed) return prefixed.id
        } else {
            const existing = matchCategoryFolderGlobally(this.store.listFolders(), name)
            if (existing) return existing.id
        }
        // proposal 里已计划创建（同一父级下同名只建一次）
        const planned = proposal.find(
            a => a.type === 'createFolder' && a.folderName === name && (a.parentFolderId ?? null) === parentId,
        )
        if (planned?.plannedFolderId) return planned.plannedFolderId
        const plannedFolderId = newId()
        proposal.push({
            type: 'createFolder',
            folderName: name,
            plannedFolderId,
            ...(parentId ? { parentFolderId: parentId } : {}),
        })
        return plannedFolderId
    }

    private planMergeDuplicates(): {
        proposal: OrganizeActionView[]
        summary: string
    } {
        // D103/D109：与「重复」页签实时视图同源——store.duplicateSuggestions 是重复判定 + 保留方规则的唯一实现
        // （registrableDomain+title 分组、跳过私密、全库无截断、保留收藏最早的一条），页签列什么这里就合什么。
        // 此前本处自建分组且只扫最新 500 条，报告却扫 10000：大库重复组落在窗口外
        // → 报告 7 组、执行 0 组，「合并全部」点了没反应。
        const proposal: OrganizeActionView[] = this.store.duplicateSuggestions().map(g => ({
            type: 'merge',
            bookmarkId: g.keep,
            bookmarkTitle: g.title,
            mergeFrom: g.dupes,
        }))
        return {
            proposal,
            summary:
                proposal.length > 0
                    ? `发现 ${proposal.length} 组重复，已合并（保留最早收藏的一条，其余软归档）；7 天内可在版本历史一键恢复（D28）。`
                    : '未发现重复书签。',
        }
    }

    /**
     * 提交内核（A3-3 事务化 + A3-4 冲突检测 + A3-5 软归档 + DEV-08 统一提交内核）。
     * 仅由 handleMessage 在同请求内调用（D27：对外不再有独立 apply 步骤）。
     * - 幂等：会话已 applied → 返回既有版本（崩溃重试不产生第二份版本）。
     * - 整个提交在单事务：目录创建（按 plannedFolderId 映射）、每项重查（revision/隐私/
     *   目标存在性）、移动、软归档、版本记录；任意一步抛错 → ROLLBACK。
     * - 合并 = 软归档：被合并方 archived_into=保留方，正文缓存/快照/隐私属性全保留。
     */
    private apply(sessionId: string): {
        versionId: string
        applied: number
        conflicts: Array<{ bookmarkId: string; reason: string }>
        appliedActions: Array<{
            type: string
            toFolderName?: string
            bookmarkId?: string
            fromFolderId?: string
            toFolderId?: string
        }>
    } {
        const session = this.store.db.prepare('SELECT * FROM organize_session WHERE id = ?').get(sessionId) as
            { id: string; status: string; proposal: string | null; base_revisions: string | null } | undefined
        if (!session || !session.proposal) {
            throw new Error('session_not_proposed')
        }
        // DEV-08 幂等：已提交（或崩溃后重试）→ 返回原版本结果
        if (session.status === 'applied') {
            const existing = this.store.getVersionBySession(sessionId)
            if (existing) {
                return {
                    versionId: existing.id,
                    applied: existing.actions.length,
                    conflicts: [],
                    appliedActions: [],
                }
            }
        }
        if (session.status !== 'proposed') {
            throw new Error('session_not_proposed')
        }
        const proposal = JSON.parse(session.proposal) as OrganizeActionView[]
        const baseRevisions = (session.base_revisions ? JSON.parse(session.base_revisions) : {}) as Record<
            string,
            number
        >
        const conflicts: Array<{ bookmarkId: string; reason: string }> = []
        const appliedActions: Array<{
            type: string
            toFolderName?: string
            bookmarkId?: string
            fromFolderId?: string
            toFolderId?: string
        }> = []
        const versionActions: unknown[] = []
        const db = this.store.db

        db.exec('BEGIN')
        try {
            // ① createFolder：plannedFolderId → 实际目录 ID 映射（同名目录按 ID 区分；
            //    已存在同名目录即复用，不再重复创建——未勾选的目录创建不会执行，见下方按需解析）
            const plannedToActual = new Map<string, string>()
            for (const action of proposal) {
                if (action.type === 'createFolder' && action.folderName && action.plannedFolderId) {
                    const parentId = action.parentFolderId ?? null
                    const existing = parentId
                        ? this.store
                              .listFolders()
                              .find(
                                  f =>
                                      f.parent_id === parentId &&
                                      f.name === action.folderName &&
                                      f.is_system_inbox !== 1,
                              )
                        : this.store.findFolderByName(action.folderName)
                    if (existing && !existing.is_system_inbox) {
                        plannedToActual.set(action.plannedFolderId, existing.id)
                    } else {
                        const parent = parentId ? this.store.getFolder(parentId) : undefined
                        const created = this.store.createFolder(
                            action.folderName,
                            parentId,
                            'ai_created',
                            false,
                            parent?.root ?? 'bar',
                        )
                        plannedToActual.set(action.plannedFolderId, created.id)
                        // D92：记录创建后的父/根——撤销时据此识别「用户已改名/搬家/放入内容」的目录并保留
                        versionActions.push({
                            type: 'createFolder',
                            folderId: created.id,
                            name: created.name,
                            createdParentId: created.parent_id ?? null,
                            createdRoot: created.root === 'other' ? 'other' : 'bar',
                        })
                    }
                }
            }
            // ② move / merge（软归档）——每项在事务内重查（DEV-08 commitCheck）
            for (const action of proposal) {
                if (action.type === 'move' && action.bookmarkId) {
                    const targetId =
                        (action.plannedFolderId
                            ? (plannedToActual.get(action.plannedFolderId) ??
                              this.store.getFolder(action.plannedFolderId)?.id)
                            : undefined) ??
                        (action.toFolder ? this.store.findFolderByName(action.toFolder)?.id : undefined)
                    if (!targetId) continue
                    const before = this.store.getBookmark(action.bookmarkId)
                    const baseRev = baseRevisions[action.bookmarkId]
                    const check = commitCheck(this.store, action.bookmarkId, {
                        baseRevision: baseRev,
                        targetFolderId: targetId,
                    })
                    if (!check.ok) {
                        if (check.reason) conflicts.push({ bookmarkId: action.bookmarkId, reason: check.reason })
                        continue
                    }
                    if (!before || before.folder_id === targetId) continue // 已在目标：no-op
                    this.store.moveBookmark(action.bookmarkId, targetId)
                    versionActions.push({
                        type: 'move',
                        bookmarkId: action.bookmarkId,
                        fromFolderId: before.folder_id,
                        toFolderId: targetId,
                        revisionAfter: this.store.getBookmark(action.bookmarkId)?.content_revision ?? 1,
                    })
                    appliedActions.push({
                        type: 'move',
                        toFolderName: this.store.getFolder(targetId)?.name,
                        bookmarkId: action.bookmarkId,
                        fromFolderId: before.folder_id,
                        toFolderId: targetId,
                    })
                } else if (action.type === 'merge' && action.bookmarkId) {
                    const archivedRows: unknown[] = []
                    for (const dupId of action.mergeFrom ?? []) {
                        const baseRev = baseRevisions[dupId]
                        const check = commitCheck(this.store, dupId, { baseRevision: baseRev })
                        if (!check.ok) {
                            if (check.reason) conflicts.push({ bookmarkId: dupId, reason: check.reason })
                            continue
                        }
                        const row = this.store.getBookmark(dupId)!
                        // A3-5 软归档：不删除，标记 archived_into；正文缓存/快照/隐私属性保留
                        db.prepare('UPDATE bookmarks SET archived_into = ? WHERE id = ?').run(action.bookmarkId, dupId)
                        archivedRows.push({
                            id: row.id,
                            folder_id: row.folder_id,
                            archived_from: row.archived_into ?? null,
                        })
                    }
                    if (archivedRows.length > 0) {
                        versionActions.push({ type: 'merge', keepId: action.bookmarkId, archivedRows })
                        appliedActions.push({ type: 'merge' })
                    }
                } else if (action.type === 'markPrivate' && action.bookmarkId) {
                    // D43：标私密不走 commitCheck 的隐私门——本动作的目的就是把敏感项标成私密；
                    // revision 冲突检测与"已删除"检查照常（用户等待期间改过的项不覆盖）。
                    const before = this.store.getBookmark(action.bookmarkId)
                    if (!before) {
                        conflicts.push({ bookmarkId: action.bookmarkId, reason: 'bookmark_deleted' })
                        continue
                    }
                    const baseRev = baseRevisions[action.bookmarkId]
                    if (baseRev !== undefined && (before.content_revision ?? 1) !== baseRev) {
                        conflicts.push({ bookmarkId: action.bookmarkId, reason: 'modified_after_proposal' })
                        continue
                    }
                    const targetId =
                        (action.plannedFolderId
                            ? (plannedToActual.get(action.plannedFolderId) ??
                              this.store.getFolder(action.plannedFolderId)?.id)
                            : undefined) ??
                        (action.toFolder ? this.store.findFolderByName(action.toFolder)?.id : undefined)
                    const needMove = Boolean(targetId && before.folder_id !== targetId)
                    if (before.is_private === 1 && !needMove) continue // 幂等：已是目标态
                    if (before.is_private !== 1) this.store.updateBookmark(action.bookmarkId, { is_private: 1 })
                    if (needMove) {
                        this.store.moveBookmark(action.bookmarkId, targetId!)
                        enqueueMirrorMoves(this.store, action.bookmarkId, targetId!)
                    }
                    // is_private/folder_id 变更会 bump content_revision → revisionAfter 记最终值（rollback 守卫用）
                    const after = this.store.getBookmark(action.bookmarkId)
                    versionActions.push({
                        type: 'markPrivate',
                        bookmarkId: action.bookmarkId,
                        fromPrivate: before.is_private,
                        fromFolderId: before.folder_id,
                        toFolderId: needMove ? targetId! : null,
                        revisionAfter: after?.content_revision ?? 1,
                    })
                    appliedActions.push({
                        type: 'markPrivate',
                        toFolderName: needMove ? PRIVATE_FOLDER_NAME : undefined,
                    })
                }
            }
            // ③ 版本记录 + 会话状态（同事务）
            const versionId = this.store.saveVersion(sessionId, versionActions)
            db.prepare("UPDATE organize_session SET status = 'applied' WHERE id = ?").run(sessionId)
            db.exec('COMMIT')
            return { versionId, applied: versionActions.length, conflicts, appliedActions }
        } catch (err) {
            db.exec('ROLLBACK')
            throw err
        }
    }

    /**
     * 回滚（DEV-08）：逆放 diff，生成新 undo 版本（reverts_version_id 指向原版本），
     * 原历史不删除。撤销与反向镜像入队同事务（崩溃无空窗）。
     * apply 后用户又改过的项跳过并在 skipped 中报告，不破坏用户修改；
     * 待执行的旧镜像操作一并取消（避免旧移动晚到覆盖撤销）。
     */
    rollback(versionId: string): {
        reversed: number
        skipped: Array<{ bookmarkId: string; reason: string }>
        undoVersionId: string
        /** D92 真实回执拆分：恢复的书签（归位/转换）与实际回收的空目录分别计数 */
        restoredBookmarks: number
        removedFolders: number
        /** 本次恢复的既有资料分类条数（任务新建资料的分类随资料保留，不计） */
        categoriesRestored: number
    } {
        const version = this.store.getVersion(versionId)
        if (!version || version.reverted) throw new Error('version_not_found_or_reverted')
        let reversed = 0
        let restoredBookmarks = 0
        let removedFolders = 0
        let categoriesRestored = 0
        const skipped: Array<{ bookmarkId: string; reason: string }> = []
        const undoActions: unknown[] = []
        const reconverted: string[] = [] // D91：undo 再回滚时重新转资料的条目
        const lifecycleChanged: string[] = []
        const db = this.store.db

        db.exec('BEGIN')
        try {
            for (const raw of [...version.actions].reverse()) {
                const a = raw as Record<string, unknown>
                if (a.type === 'move') {
                    const bmId = String(a.bookmarkId)
                    const current = this.store.getBookmark(bmId)
                    if (!current) {
                        skipped.push({ bookmarkId: bmId, reason: 'bookmark_deleted' })
                        continue
                    }
                    // D91：归位后又被转资料的条目，move 回滚不适用——先在资料页恢复为书签
                    if (current.materialized_at) {
                        skipped.push({ bookmarkId: bmId, reason: 'converted_to_material' })
                        continue
                    }
                    // A3-4/DEV-08：apply 之后用户又手动改过（revision 变化）→ 跳过，不破坏用户修改
                    const revAfter = a.revisionAfter as number | undefined
                    if (revAfter !== undefined && current.content_revision !== revAfter) {
                        skipped.push({ bookmarkId: bmId, reason: 'modified_after_apply' })
                        continue
                    }
                    const fromFolderId = String(a.fromFolderId)
                    if (!this.store.getFolder(fromFolderId)) {
                        skipped.push({ bookmarkId: bmId, reason: 'target_folder_missing' })
                        continue
                    }
                    this.store.moveBookmark(bmId, fromFolderId)
                    // 用户撤销归位就是退出该轮自动处理；在途识别/补扫不得再把它转换。
                    this.store.clearInboxState(bmId)
                    // 反向镜像入队（同事务）+ 取消待执行的旧移动（先撤销先取消，避免晚到覆盖）
                    const folder = this.store.getFolder(fromFolderId)!
                    for (const ident of this.store.identitiesForApp(bmId)) {
                        this.store.enqueueBrowserOpIdempotent({
                            deviceId: ident.device_id,
                            op: 'move',
                            browserBookmarkId: ident.browser_bookmark_id,
                            targetBrowserParentId: `app-folder:${folder.id}`,
                            payload: {
                                folderName: folder.name,
                                appFolderId: folder.id,
                                folderPath: this.store.folderPath(folder.id),
                                folderRoot: folder.root === 'other' ? 'other' : 'bar',
                            },
                        })
                        this.store.cancelPendingBrowserOps(
                            ident.device_id,
                            ident.browser_bookmark_id,
                            folder.name,
                            folder.id,
                        )
                    }
                    undoActions.push({
                        type: 'move',
                        bookmarkId: bmId,
                        fromFolderId: current.folder_id,
                        toFolderId: fromFolderId,
                        revisionAfter: this.store.getBookmark(bmId)?.content_revision,
                    })
                    reversed++
                    restoredBookmarks++
                } else if (a.type === 'merge') {
                    for (const row of (a.archivedRows ?? []) as Array<Record<string, unknown>>) {
                        const id = String(row.id)
                        const exists = this.store.getBookmark(id)
                        if (!exists) {
                            skipped.push({ bookmarkId: id, reason: 'bookmark_deleted' })
                            continue
                        }
                        if (exists.archived_into === null) {
                            // 用户在合并后已自行处理（恢复或移动过）→ 不覆盖
                            skipped.push({ bookmarkId: id, reason: 'already_restored_by_user' })
                            continue
                        }
                        // 软归档恢复：清除标记，回原目录；正文缓存/快照关联从未删除，天然可用
                        db.prepare('UPDATE bookmarks SET archived_into = NULL WHERE id = ?').run(id)
                        db.prepare('UPDATE bookmarks SET folder_id = ? WHERE id = ?').run(row.folder_id as string, id)
                        undoActions.push({ type: 'unmerge', bookmarkId: id, folderId: row.folder_id })
                        reversed++
                        restoredBookmarks++
                    }
                } else if (a.type === 'createFolder') {
                    // D92：AI 新建目录被用户改名/搬家后即使为空也保留——仅回收仍保持创建时父/根且未经修改的空目录
                    const created = this.store.getFolder(String(a.folderId))
                    const touchedByUser =
                        created !== undefined &&
                        a.createdParentId !== undefined &&
                        ((created.parent_id ?? null) !== (a.createdParentId ?? null) ||
                            (created.root === 'other' ? 'other' : 'bar') !== (a.createdRoot ?? 'bar') ||
                            (created.rev ?? 0) !== 0)
                    if (touchedByUser) {
                        skipped.push({ bookmarkId: '', reason: 'folder_modified_by_user' })
                        continue
                    }
                    // 未实际删除（已有新内容/子目录）不计撤销成功——reversed 是真实回执，不是动作数
                    if (this.store.deleteFolderIfEmpty(String(a.folderId))) {
                        undoActions.push({ type: 'deleteFolderIfEmpty', folderId: a.folderId })
                        reversed++
                        removedFolders++
                    } else {
                        skipped.push({ bookmarkId: '', reason: 'folder_in_use' })
                    }
                } else if (a.type === 'pruneFolder') {
                    // D147：撤销 realign 清理的旧目录 → 按原 id 复活。逆序下它在 move 之前处理，
                    // 使随后「移回」能把书签放回原本存在的目录；已复活（或用户已重建）则跳过。
                    const f = a.folder as {
                        id: string
                        name: string
                        parent_id: string | null
                        root?: string
                        sort?: number
                        source?: string
                    }
                    if (!f?.id || this.store.getFolder(f.id)) {
                        skipped.push({ bookmarkId: '', reason: 'folder_exists' })
                        continue
                    }
                    this.store.recreateFolder(f)
                    undoActions.push({ type: 'deleteFolderIfEmpty', folderId: f.id })
                    reversed++
                } else if (a.type === 'markPrivate') {
                    // D43 撤销：还原私密位 + 移回原目录 + 反向镜像入队（同事务）
                    const bmId = String(a.bookmarkId)
                    const current = this.store.getBookmark(bmId)
                    if (!current) {
                        skipped.push({ bookmarkId: bmId, reason: 'bookmark_deleted' })
                        continue
                    }
                    const revAfter = a.revisionAfter as number | undefined
                    if (revAfter !== undefined && current.content_revision !== revAfter) {
                        skipped.push({ bookmarkId: bmId, reason: 'modified_after_apply' })
                        continue
                    }
                    const fromPrivate = Number(a.fromPrivate) === 1 ? 1 : 0
                    const fromFolderId = a.fromFolderId ? String(a.fromFolderId) : null
                    let changed = false
                    if (current.is_private !== fromPrivate) {
                        this.store.updateBookmark(bmId, { is_private: fromPrivate })
                        changed = true
                    }
                    let movedBack = false
                    if (fromFolderId && current.folder_id !== fromFolderId) {
                        const folder = this.store.getFolder(fromFolderId)
                        if (!folder) {
                            skipped.push({ bookmarkId: bmId, reason: 'target_folder_missing' })
                        } else {
                            this.store.moveBookmark(bmId, fromFolderId)
                            for (const ident of this.store.identitiesForApp(bmId)) {
                                this.store.enqueueBrowserOpIdempotent({
                                    deviceId: ident.device_id,
                                    op: 'move',
                                    browserBookmarkId: ident.browser_bookmark_id,
                                    targetBrowserParentId: `app-folder:${folder.id}`,
                                    payload: {
                                        folderName: folder.name,
                                        appFolderId: folder.id,
                                        folderPath: this.store.folderPath(folder.id),
                                        folderRoot: folder.root === 'other' ? 'other' : 'bar',
                                    },
                                })
                                this.store.cancelPendingBrowserOps(
                                    ident.device_id,
                                    ident.browser_bookmark_id,
                                    folder.name,
                                    folder.id,
                                )
                            }
                            movedBack = true
                            changed = true
                        }
                    }
                    if (changed) {
                        // 同形记录（markPrivate 语义），undo 版本自身可再回滚（重标私密 + 移回私人收藏）
                        undoActions.push({
                            type: 'markPrivate',
                            bookmarkId: bmId,
                            fromPrivate: current.is_private,
                            toPrivate: fromPrivate,
                            fromFolderId: current.folder_id,
                            toFolderId: movedBack ? fromFolderId : null,
                            revisionAfter: this.store.getBookmark(bmId)?.content_revision ?? 1,
                        })
                        reversed++
                        restoredBookmarks++
                    }
                } else if (a.type === 'convertToMaterial') {
                    // D91 撤销转资料：恢复为书签（清 materialized_at + upsert change → 扩展重建节点）
                    const bmId = String(a.bookmarkId)
                    const current = this.store.getBookmark(bmId)
                    if (!current) {
                        skipped.push({ bookmarkId: bmId, reason: 'bookmark_deleted' })
                        continue
                    }
                    if (!current.materialized_at) {
                        skipped.push({ bookmarkId: bmId, reason: 'already_restored_by_user' })
                        continue
                    }
                    const restored = this.store.restoreMaterialBookmark(bmId, {
                        revision: Number(a.revisionAfter),
                        generation: Number(a.materializedGeneration),
                        versionId,
                    })
                    if (!restored) {
                        skipped.push({ bookmarkId: bmId, reason: 'modified_after_apply' })
                        continue
                    }
                    undoActions.push({
                        type: 'restoreBookmark',
                        bookmarkId: bmId,
                        revisionAfter: restored.content_revision,
                        materializedGeneration: restored.materialized_generation,
                    })
                    lifecycleChanged.push(bmId)
                    reversed++
                    restoredBookmarks++
                    // D92：既有资料的分类回到任务写入前的值；本次新建资料的分类随资料保留。
                    // 分类在任务之后又被改过（修订不符）则保留，不覆盖后续意图。
                    if (a.materialCreated === false && a.materialId) {
                        const categoryRestored = this.store.restoreMaterialCategory(
                            String(a.materialId),
                            {
                                category: a.categoryBefore == null ? null : String(a.categoryBefore),
                                source: a.categorySourceBefore == null ? null : String(a.categorySourceBefore),
                            },
                            Number(a.categoryRevisionAfter),
                        )
                        if (categoryRestored) categoriesRestored++
                    }
                } else if (a.type === 'restoreBookmark') {
                    // undo 版本被再次回滚：重新转资料（资格仍满足时；资料被 dismiss 等 → 跳过）
                    const bmId = String(a.bookmarkId)
                    const r = this.store.convertToMaterial(bmId, {
                        revision: Number(a.revisionAfter),
                        generation: Number(a.materializedGeneration),
                        versionId,
                    })
                    if (!r) {
                        skipped.push({ bookmarkId: bmId, reason: 'convert_no_longer_eligible' })
                        continue
                    }
                    undoActions.push({
                        type: 'convertToMaterial',
                        bookmarkId: bmId,
                        fromFolderId: r.folderId,
                        revisionAfter: this.store.getBookmark(bmId)?.content_revision ?? 1,
                        materializedGeneration: this.store.getBookmark(bmId)?.materialized_generation,
                    })
                    reconverted.push(bmId)
                    lifecycleChanged.push(bmId)
                    reversed++
                } else if (a.type === 'rename') {
                    const folderId = String(a.folderId ?? '')
                    const current = this.store.getFolder(folderId)
                    if (!current) {
                        skipped.push({ bookmarkId: '', reason: 'folder_missing' })
                        continue
                    }
                    const revAfter = a.revAfter as number | undefined
                    if (revAfter !== undefined && (current.rev ?? 0) !== revAfter) {
                        skipped.push({ bookmarkId: '', reason: 'folder_modified_by_user' })
                        continue
                    }
                    const fromName = typeof a.fromName === 'string' ? a.fromName : ''
                    if (!fromName) {
                        skipped.push({ bookmarkId: '', reason: 'folder_modified_by_user' })
                        continue
                    }
                    const renamed = this.store.renameFolder(folderId, fromName)
                    if (!renamed) {
                        skipped.push({ bookmarkId: '', reason: 'folder_modified_by_user' })
                        continue
                    }
                    undoActions.push({
                        type: 'rename',
                        folderId,
                        fromName: current.name,
                        toName: fromName,
                        revAfter: renamed.rev ?? 0,
                    })
                    reversed++
                } else if (a.type === 'moveFolder') {
                    const folderId = String(a.folderId ?? '')
                    const current = this.store.getFolder(folderId)
                    if (!current) {
                        skipped.push({ bookmarkId: '', reason: 'folder_missing' })
                        continue
                    }
                    const revAfter = a.revAfter as number | undefined
                    if (revAfter !== undefined && (current.rev ?? 0) !== revAfter) {
                        skipped.push({ bookmarkId: '', reason: 'folder_modified_by_user' })
                        continue
                    }
                    const fromParentId = a.fromParentId == null || a.fromParentId === '' ? null : String(a.fromParentId)
                    if (fromParentId && !this.store.getFolder(fromParentId)) {
                        skipped.push({ bookmarkId: '', reason: 'target_folder_missing' })
                        continue
                    }
                    const fromRoot = a.fromRoot === 'other' ? 'other' : 'bar'
                    const moved = this.store.moveFolder(folderId, fromParentId, fromRoot)
                    if (!moved) {
                        skipped.push({ bookmarkId: '', reason: 'invalid_move' })
                        continue
                    }
                    undoActions.push({
                        type: 'moveFolder',
                        folderId,
                        fromParentId: current.parent_id,
                        toParentId: fromParentId,
                        fromRoot: current.root === 'other' ? 'other' : 'bar',
                        toRoot: fromRoot,
                        revAfter: moved.rev ?? 0,
                    })
                    reversed++
                } else if (a.type === 'updateBookmark') {
                    const bmId = String(a.bookmarkId ?? '')
                    const current = this.store.getBookmark(bmId)
                    if (!current) {
                        skipped.push({ bookmarkId: bmId, reason: 'bookmark_deleted' })
                        continue
                    }
                    if (current.materialized_at) {
                        skipped.push({ bookmarkId: bmId, reason: 'converted_to_material' })
                        continue
                    }
                    const revAfter = a.revisionAfter as number | undefined
                    if (revAfter !== undefined && current.content_revision !== revAfter) {
                        skipped.push({ bookmarkId: bmId, reason: 'modified_after_apply' })
                        continue
                    }
                    const fields: {
                        title?: string
                        description?: string | null
                        url_raw?: string
                        url_canonical?: string
                        url_key_version?: number
                    } = {}
                    if (typeof a.fromTitle === 'string') fields.title = a.fromTitle
                    if (a.fromDescription !== undefined) {
                        fields.description = a.fromDescription == null ? null : String(a.fromDescription)
                    }
                    if (typeof a.fromUrl === 'string' && a.fromUrl !== current.url_raw) {
                        const canon = canonicalizeUrl(a.fromUrl)
                        if (!canon) {
                            skipped.push({ bookmarkId: bmId, reason: 'modified_after_apply' })
                            continue
                        }
                        const dup = this.store.findByCanonical(canon.canonical)
                        if (dup && dup.id !== bmId) {
                            skipped.push({ bookmarkId: bmId, reason: 'duplicate_url' })
                            continue
                        }
                        fields.url_raw = a.fromUrl
                        fields.url_canonical = canon.canonical
                        fields.url_key_version = canon.rulesVersion
                        this.store.clearCache(bmId)
                    }
                    if (Object.keys(fields).length === 0) continue
                    this.store.updateBookmark(bmId, fields)
                    const after = this.store.getBookmark(bmId)
                    undoActions.push({
                        type: 'updateBookmark',
                        bookmarkId: bmId,
                        fromTitle: current.title,
                        toTitle: after?.title ?? current.title,
                        fromUrl: current.url_raw,
                        toUrl: after?.url_raw ?? current.url_raw,
                        fromDescription: current.description,
                        toDescription: after?.description ?? current.description,
                        revisionAfter: after?.content_revision ?? current.content_revision,
                    })
                    reversed++
                    restoredBookmarks++
                }
            }
            // 撤销本身是一条可审计的新版本（原历史保留、标记 reverted）
            const undoVersionId = this.store.saveVersion(null, undoActions, {
                kind: 'undo',
                revertsVersionId: versionId,
                // 重新转资料产生的 undo 版本沿用同一标签（首页/popup 文案一致）
                label: reconverted.length > 0 ? 'material_convert' : null,
            })
            for (const bmId of lifecycleChanged) this.store.setMaterialVersion(bmId, undoVersionId)
            this.store.markReverted(versionId)
            db.exec('COMMIT')
            return { reversed, skipped, undoVersionId, restoredBookmarks, removedFolders, categoriesRestored }
        } catch (err) {
            db.exec('ROLLBACK')
            throw err
        }
    }

    /**
     * D43 敏感内容旁路 · 功能点内核（tidy）：全库扫描命中且未标私密的条目
     * → is_private=1 + 移入「私人收藏」（find-or-create）+ 浏览器镜像入队 + 写 organize_version，
     * 全部单事务——任意一步失败整体回滚，不留半提交。
     * 幂等：再跑一次只处理增量；永不删除（红线③）；撤销走通用 /organize/rollback（markPrivate 逆放）。
     * D123：词表判定含用户词素（host + 标题），体检的一键标私密共用同一实现。
     */
    sweepSensitive(): {
        scanned: number
        marked: number
        versionId: string | null
        folderName: string
    } {
        const rows = this.store.listBookmarks({ limit: 'all' })
        const words = this.store.userSensitivePatterns()
        const hits = rows.filter(b => b.is_private !== 1 && isSensitiveContent(b.url_canonical, b.title, { words }))
        return { scanned: rows.length, ...this.applySensitiveBypass(hits), folderName: PRIVATE_FOLDER_NAME }
    }

    /** D123 体检一键标私密：只处理指定条目（同一单事务 + 版本，撤销走通用 rollback） */
    markPrivateSubset(bookmarkIds: string[]): {
        marked: number
        versionId: string | null
        folderName: string
    } {
        const ids = new Set(bookmarkIds)
        const rows = this.store.listBookmarks({ limit: 'all' }).filter(b => ids.has(b.id) && b.is_private !== 1)
        const { marked, versionId } = this.applySensitiveBypass(rows)
        return { marked, versionId, folderName: PRIVATE_FOLDER_NAME }
    }

    /** 旁路内核（sweep 与体检子集共用）：单事务标私密 + 移入「私人收藏」+ 镜像 + 版本 */
    private applySensitiveBypass(hits: BookmarkRow[]): { marked: number; versionId: string | null } {
        const db = this.store.db
        if (hits.length === 0) return { marked: 0, versionId: null }
        db.exec('BEGIN')
        try {
            const actions: unknown[] = []
            let folder = this.store.findFolderByName(PRIVATE_FOLDER_NAME)
            if (!folder) {
                folder = this.store.createFolder(PRIVATE_FOLDER_NAME, null, 'ai_created')
                actions.push({ type: 'createFolder', folderId: folder.id, name: folder.name })
            }
            const target = folder
            for (const before of hits) {
                const needMove = before.folder_id !== target.id
                this.store.updateBookmark(before.id, { is_private: 1 })
                if (needMove) {
                    this.store.moveBookmark(before.id, target.id)
                    enqueueMirrorMoves(this.store, before.id, target.id)
                }
                actions.push({
                    type: 'markPrivate',
                    bookmarkId: before.id,
                    fromPrivate: before.is_private,
                    fromFolderId: before.folder_id,
                    toFolderId: needMove ? target.id : null,
                    revisionAfter: this.store.getBookmark(before.id)?.content_revision ?? 1,
                })
            }
            const versionId = this.store.saveVersion(null, actions)
            db.exec('COMMIT')
            return { marked: hits.length, versionId }
        } catch (err) {
            db.exec('ROLLBACK')
            throw err
        }
    }
}
