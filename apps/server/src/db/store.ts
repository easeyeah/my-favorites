/** 仓储层 —— 全部 SQL 集中在此，路由不直接摸 SQL。
 *  D106 分层下的 partial-class 拆分：类壳（连接解析/钩子/静态工具）在本文件，方法按领域
 *  分布在 store/*.ts（方法组对象 + Object.assign(Store.prototype, …) + 显式签名接口合并）——
 *  调用方 store.xxx() 零改动，SQL 仍单点收口在 db/ 层。领域文件经 this: Store 互访，
 *  运行时依赖只有 rows.ts（类型与载荷助手），无循环。接口签名与实现的一致性由 DomainCheck 编译期校验。 */
import { randomBytes } from 'node:crypto'
import { type Db } from './connection'
import type { BrowserReimportCounts, BrowserReimportItem, BrowserReimportTask } from '@mf/shared'
import { bindLibraryWriteEpoch } from './reimport-guard'
import { browserReimportMethods, type ReimportCreateInput } from './store/browser-reimport'
import { type FolderRow, type BookmarkRow, type MaterialConversionCandidate, type ClassificationSignalRow, type ClassificationModelRow, type TaxonomyCandidateRow, type LinkCheckTaskRow, type OrganizeTaskScope, type OrganizeTaskRow, type OrganizeTaskItemRow, type MaterialFilter, type DuplicateSuggestion, type FolderMergeSuggestionRow } from './store/rows'
import { foldersMethods, type ImportedFolderPathInput } from './store/folders'
import { foldersSynonymMethods, type FolderSynonymSide, type FolderMergeResult, type SynonymPatrolCandidate } from './store/folders-synonym'
import { bookmarksMethods, type BookmarkListFilter } from './store/bookmarks'
import { materialsMethods } from './store/materials'
import { sensitiveMethods } from './store/sensitive'
import { contentMethods } from './store/content'
import { organizeMethods } from './store/organize'
import { syncMethods } from './store/sync'
import { privacyMethods } from './store/privacy'
import { maintenanceMethods } from './store/maintenance'
import { settingsMethods } from './store/settings'
import { navMethods, type NavItem, type NavScope, type NavScopeItem } from './store/nav'
import { inboxMethods } from './store/inbox'
import { searchMethods } from './store/search'
import { analyticsMethods } from './store/analytics'
import type { AuditMeta, AuditQuery, AuditRecord } from './registry'

export * from './store/rows'
export type { ReimportCreateInput } from './store/browser-reimport'
export type { FolderSynonymSide, FolderMergeResult, SynonymPatrolCandidate } from './store/folders-synonym'
export type { NavItem, NavScope, NavScopeItem, NavScopeMode } from './store/nav'

export class Store {
    onSnapshotQueued?: () => void
    /** D245：书签写入成功后通知云端基础网址上报；自建不接线 */
    onBookmarkWritten?: (bookmark: { url_raw: string; url_canonical: string; is_private: number }) => void
    /** D214：当前部署实例标识（buildApp 装配时注入；用户库审计写入时带上） */
    auditInstanceId?: string
    /**
     * D67：数据源可以是固定 Db（自建/既有测试）或解析器（云端按请求上下文取用户库）。
     * this.db 每次访问时解析——公开路由/后台无上下文时回退主库（tenancy.ts）。
     */
    private readonly dbSource: Db | (() => Db)

    constructor(dbSource: Db | (() => Db)) {
        this.dbSource = dbSource
    }

    get db(): Db {
        const db = typeof this.dbSource === 'function' ? this.dbSource() : this.dbSource
        bindLibraryWriteEpoch(db)
        return db
    }

    // ---------- 变更日志（多端同步） ----------
    // D46 防回环的发起设备标记已迁至请求上下文（tenancy.currentSyncDevice）：
    // sync-apply 以 runAsSyncDevice 包裹执行体，产生的变更日志自动携带发起设备
    //（该设备 pullChanges 时被排除）；其他改动路径无上下文，device=null 全员下发。
    // D67 由单例可变字段改为 ALS——多用户下全局字段会跨用户污染防回环标记。


    // ==================== M2/M3：鉴权 / 同步 / 维护 / 偏好 / 供应商 / 设置 ====================
    // ---------- 鉴权 token（D67 迁至 registry.ts——令牌是跨用户共享面，主库承载） ----------
    // ---------- 变更日志（多端同步） ----------
    /** D214：云端装配同步准入，未提供时自建不增加查询。 */
    assertBookmarkCapacity?: (delta: number, replace?: boolean) => void
    /** D50：变更日志落库后的进程内广播钩子（buildApp 挂 SSE 推送；异常绝不影响写入主路径） */
    onRecorded?: (ch: { entity: string; entity_id: string; op: string; device: string | null; user?: string }) => void

    // ==================== nav（DEV-01：显式发布集合 / 密码 / revision） ====================

    /** 加密随机 slug（不可枚举；冲突时上层重试） */
    static newNavSlug(): string {
        return randomBytes(9).toString('base64url')
    }
}

/** 领域方法并入 Store 类型（签名自源码生成，与 store/*.ts 实现一一对应） */
export interface Store {
    listFolders(): FolderRow[]
    getFolder(id: string): FolderRow | undefined
    renameFolder(id: string, name: string): FolderRow | undefined
    renameSystemFolder(id: string, name: string): FolderRow | undefined
    findFolderByName(name: string): FolderRow | undefined
    folderSubtreeIds(folderId: string): string[]
    findFolderUnder(name: string, parentId: string | null, root?: string): FolderRow | undefined
    findUnclaimedFolderUnder(
        name: string,
        parentId: string | null,
        root: string,
        deviceId: string,
    ): FolderRow | undefined
    createFolder(
        name: string,
        parentId: string | null,
        source?: string,
        isSystemInbox?: boolean,
        root?: string,
    ): FolderRow
    ensurePath(path: string[], root?: string): FolderRow
    ensureImportedPath(input: ImportedFolderPathInput, deviceId?: string): FolderRow
    moveFolder(id: string, newParentId: string | null, newRoot?: string): FolderRow | undefined
    updateSubtreeRoot(rootId: string, root: string): void
    inboxFolder(): FolderRow | undefined
    protectedFolderIds(): string[]
    recreateFolder(row: {
        id: string
        name: string
        parent_id: string | null
        root?: string
        sort?: number
        source?: string
    }): void
    deleteFolderIfEmpty(id: string): boolean
    deleteFolderTree(
        id: string,
        opts?: { skipMirrorRemoveForDevice?: string },
    ): { folders: number; bookmarks: number }
    deleteFolderTreeInner(
        id: string,
        opts: { skipMirrorRemoveForDevice?: string },
        acc: { folders: number; bookmarks: number },
    ): void
    getBookmark(id: string): BookmarkRow | undefined
    /** D173：版本投影批量预载，禁止投影循环内逐条 getBookmark */
    getBookmarksByIds(ids: string[]): Map<string, BookmarkRow>
    findByCanonical(urlCanonical: string): BookmarkRow | undefined
    createBookmark(input: {
        folderId: string
        urlRaw: string
        urlCanonical: string
        title: string
        description?: string | null
        faviconUrl?: string | null
        addedAt?: string
        /** D151：继承的私密标记与首次 INSERT/变更载荷原子写入。 */
        isPrivate?: boolean | 0 | 1
        /** 查重键规则版本（DEV-13；与 @mf/shared URL_KEY_RULES_VERSION 一致） */
        urlKeyVersion?: number
        /** 仅批量操作在同一同步调用栈内已校验整批配额时提供。 */
        batchCapacityChecked?: true
    }): BookmarkRow
    updateBookmark(id: string, fields: Partial<BookmarkRow>): void
    moveBookmark(id: string, toFolderId: string): BookmarkRow | undefined
    deleteBookmark(id: string, opts?: { skipMirrorRemoveForDevice?: string }): BookmarkRow | undefined
    purgeArchived(): { deleted: number; freedSnapshots: number }
    registerMaterialCandidate(bookmarkId: string, newEntry?: boolean): void
    getMaterialCandidate(bookmarkId: string): MaterialConversionCandidate | undefined
    materialCandidateMatches(cand: MaterialConversionCandidate): boolean
    rebaseMaterialCandidate(bookmarkId: string, previousRevision: number): void
    authorizeMaterialCandidateText(bookmarkId: string, text: string): void
    setMaterialCandidateState(bookmarkId: string, state: string, reason?: string | null, kind?: string): void
    pendingMaterialCandidates(limit?: number): MaterialConversionCandidate[]
    convertToMaterial(
        bookmarkId: string,
        undo?: { revision: number; generation: number; versionId: string },
    ): { folderId: string; anchored: boolean } | false
    anchorConvertedBookmark(bookmarkId: string): { folderId: string } | false
    getMaterialBookmarkPolicy(): 'remove' | 'keep'
    getTopicVerdictCache(
        fingerprints: string[],
        model: string,
    ): Map<string, { use: string; topic: string; subtopic: string; confidence: number }>
    saveTopicVerdictCache(
        rows: Array<{
            fingerprint: string
            use: string
            topic: string
            subtopic: string
            confidence: number
            model: string
        }>,
    ): void
    clearTopicVerdictCache(): number
    listSensitiveWords(): Array<{ id: string; pattern: string; created_at: string }>
    addSensitiveWord(pattern: string): { id: string; pattern: string; created: boolean }
    deleteSensitiveWord(id: string): boolean
    userSensitivePatterns(): string[]
    getRejectCache(fingerprints: string[]): Set<string>
    saveRejectCache(rows: Array<{ fingerprint: string; model?: string; reason?: string }>): void
    pruneRejectCache(days?: number): number
    listSensitiveIgnores(): Set<string>
    addSensitiveIgnore(bookmarkId: string): void
    restoreMaterialBookmark(
        bookmarkId: string,
        expected?: { revision: number; generation: number; versionId: string },
    ): BookmarkRow | undefined
    setMaterialVersion(bookmarkId: string, versionId: string): void
    convertToMaterialFromTask(
        bookmarkId: string,
        input: { type: string; signals?: string[]; meta?: Record<string, unknown>; category: string[] },
    ):
        | {
              materialId: string
              materialCreated: boolean
              categoryBefore: string | null
              categorySourceBefore: string | null
              categoryRevisionAfter: number
              fromFolderId: string
          }
        | { error: 'bookmark_unavailable' | 'material_dismissed' | 'category_invalid' | 'home_entry' }
    clearCache(bookmarkId: string): void
    identitiesWithState(deviceId: string): Array<{
        browser_bookmark_id: string
        app_bookmark_id: string
        app_exists: boolean
        materialized: number
        url_raw: string | null
        folder_id: string | null
    }>
    invalidListFilter(filter?: BookmarkListFilter): BookmarkListFilter | undefined
    listBookmarks(filter?: BookmarkListFilter): BookmarkRow[]
    /** D135：与 listBookmarks 同一过滤口径的 COUNT（页码分页 total；区别于统计口径 countBookmarks） */
    countBookmarksPage(filter?: BookmarkListFilter): number
    batchMoveBookmarks(
        ids: string[],
        toFolderId: string,
    ): { moved: number; versionId: string | null; movedIds: string[] }
    storeMoveWithinBatch(id: string, toFolderId: string): void
    resetLibraryForReimport(deviceId?: string): {
        bookmarks: number
        folders: number
        materials: number
        identities: number
    }
    browserReimportInventory(): { counts: BrowserReimportCounts; revision: string }
    getBrowserReimport(id: string): BrowserReimportTask | null
    activeBrowserReimport(): BrowserReimportTask | null
    latestBrowserReimport(deviceId: string): BrowserReimportTask | null
    createBrowserReimport(input: ReimportCreateInput): BrowserReimportTask
    stageBrowserReimport(id: string, offset: number, items: BrowserReimportItem[]): BrowserReimportTask
    cancelBrowserReimport(id: string): BrowserReimportTask
    prepareBrowserReimportCommit(id: string): BrowserReimportTask
    finishBrowserReimport(id: string, backupFilename: string): BrowserReimportTask
    failBrowserReimport(id: string, code: string, hint: string, backupFilename?: string): BrowserReimportTask
    recoverBrowserReimports(backups?: Record<string, { filename: string; createdAt: string }>): void
    search(q: string, limit?: number, opts?: { includePrivate?: boolean }): BookmarkRow[]
    invalidListFilter(filter?: BookmarkListFilter): BookmarkListFilter | undefined
    countInvalid(folderId?: string): { dead: number; suspect: number }
    scopeLinkChecked(folderId?: string): boolean
    archiveDead(folderId?: string): number
    countBookmarks(): { total: number; dead: number; suspect: number }
    insertImportedFolder(f: {
        id: string
        parent_id: string | null
        name: string
        source?: string
        is_system_inbox?: number
        sort?: number
        root?: string
        rev?: number
    }): 'inserted' | 'exists' | 'inbox_conflict'
    insertImportedBookmark(b: {
        id: string
        folder_id: string
        url_raw: string
        url_canonical: string
        title: string
        description: string | null
        status: string
        favicon_url: string | null
        cover_url: string | null
        added_at: string
        last_checked_at: string | null
        pinned: number
        is_private: number
        created_at: string
        archived_into?: string | null
        materialized_at?: string | null
        materialized_from_folder_id?: string | null
        materialized_generation?: number
        materialized_version_id?: string | null
        content_revision?: number
        site_type?: string | null
        suspect_streak?: number
        last_fail_reason?: string | null
        url_key_version?: number
    }): boolean
    restoreImportedExtras(payload: {
        caches?: Array<Record<string, unknown>>
        materials?: Array<Record<string, unknown>>
        inbox?: Array<Record<string, unknown>>
    }): { caches: number; materials: number; inbox: number }
    upsertCache(input: {
        bookmarkId: string
        l1Summary?: string | null
        l1Tags?: string[]
        keywords?: string[]
        l2Text?: string | null
        lang?: string | null
        fetchedVia: string
        failReason?: string | null
    }): void
    getCache(bookmarkId: string): Record<string, unknown> | undefined
    getPageVerdict(bookmarkId: string, fingerprint: string): 'content' | 'entry' | null
    setPageVerdict(
        bookmarkId: string,
        fingerprint: string,
        kind: 'content' | 'entry',
        confidence: number,
        via: string,
        reason?: string | null,
    ): void
    setBookmarkEmbedding(bookmarkId: string, vec: number[], fingerprint: string, model: string): void
    setBookmarkEmbeddingFail(bookmarkId: string, reason: string): void
    getBookmarkEmbedding(bookmarkId: string): { vec: number[]; fingerprint: string; model: string } | undefined
    getBookmarkEmbeddings(bookmarkIds: string[]): Map<string, { vec: number[]; fingerprint: string; model: string }>
    embeddedBookmarksSample(limit: number): Array<{ id: string; title: string; url_canonical: string; vec: number[] }>
    countEmbeddedBookmarks(): { embedded: number; eligible: number }
    embeddingCandidates(limit: number): Array<{
        id: string
        title: string
        description: string | null
        excerpt: string | null
        fingerprint: string | null
    }>
    markPrototypesDirty(folderIds: Array<string | null | undefined>): void
    getDirtyPrototypeFolders(limit: number): string[]
    setPrototype(folderId: string, vec: number[], memberCount: number, model: string): void
    undonePlacementExamples(
        folderId: string,
        scanLimit?: number,
        cap?: number,
    ): Array<{ bookmarkId: string; title: string | null; vec: number[] | null }>
    getFolderPrototypes(): Array<{ folderId: string; name: string; path: string; vec: number[]; memberCount: number }>
    getPrototypeMemberVectors(folderId: string): number[][]
    bookmarksMissingContent(limit?: number): BookmarkRow[]
    bookmarksMissingSummary(limit?: number): BookmarkRow[]
    upsertMaterial(input: { bookmarkId: string; type: string; signals?: string[]; meta?: Record<string, unknown> }): {
        id: string
        created: boolean
    }
    materialWhere(filter: MaterialFilter): { conds: string[]; args: (string | number)[] }
    countFilteredMaterials(filter: MaterialFilter): number
    listMaterials(filter: MaterialFilter): Array<Record<string, unknown>>
    listMaterialsForExport(filter: MaterialFilter, limit: number, offset: number): Array<Record<string, unknown>>
    setContentCleanText(bookmarkId: string, text: string): void
    getMaterial(id: string): Record<string, unknown> | undefined
    materialExists(id: string): boolean
    materialFacets(includePrivate?: boolean): {
        categories: Array<{ category: string; count: number }>
        tags: Array<{ tag: string; count: number }>
    }
    setMaterialCategory(id: string, path: string[], opts?: { source?: 'auto' | 'organize_task' }): boolean
    getMaterialCategoryState(
        id: string,
    ): { id: string; category: string | null; category_revision: number; category_source: string | null } | undefined
    restoreMaterialCategory(
        id: string,
        before: { category: string | null; source: string | null },
        expectedRevision: number,
    ): boolean
    materialsMissingCategory(limit?: number): Array<{ id: string; bookmark_id: string }>
    getMaterialByBookmark(bookmarkId: string): { id: string } | undefined
    getActiveMaterialByBookmark(bookmarkId: string): { id: string } | undefined
    countMaterials(includePrivate?: boolean): { total: number; article: number; video: number; image: number }
    dismissMaterial(id: string): boolean
    setMaterialCover(id: string, cover: { mime: string; size: number; url: string; relPath: string }): void
    getMaterialCoverPath(id: string): { relPath: string; mime: string } | undefined
    dismissMaterialEntry(
        id: string,
    ):
        | { status: 'ok'; restoredBookmark: boolean; coverRelPath: string | null }
        | { status: 'not_found' | 'restore_conflict' }
    restoreMaterialEntry(bookmarkId: string): 'ok' | 'already_bookmark'
    listDismissedMaterials(limit?: number): Array<{
        id: string
        bookmark_id: string
        type: string
        category: string | null
        title: string
        url_raw: string
        updated_at: string
    }>
    reinstateMaterial(id: string): 'ok' | 'not_found'
    clearMaterialCover(id: string): void
    lookupDomain(domain: string): string | undefined
    bumpDomain(domain: string, category: string): void
    forgetDomain(domain: string): void
    saveVersion(
        sessionId: string | null,
        actions: unknown[],
        opts?: {
            kind?: 'apply' | 'undo'
            revertsVersionId?: string | null
            label?: string | null
            /** D92：目录整理任务关联——一次任务的多批版本可聚合展示与整次撤销 */
            taskId?: string | null
            taskBatch?: number | null
        },
    ): string
    getVersion(id: string):
        | {
              id: string
              actions: unknown[]
              reverted: number
              session_id: string | null
              kind: string
              reverts_version_id: string | null
              label: string | null
              task_id: string | null
              task_batch: number | null
              created_at: string
          }
        | undefined
    getVersionBySession(sessionId: string): { id: string; actions: unknown[]; reverted: number } | undefined
    markReverted(id: string): void
    countVersions(): number
    listVersions(
        limit?: number,
        offset?: number,
    ): Array<{
        id: string
        session_id: string | null
        kind: string
        reverted: number
        created_at: string
        actionCount: number
        label: string | null
        task_id: string | null
        task_batch: number | null
        actions: unknown[]
    }>
    getIdempotent(key: string): unknown | undefined
    saveIdempotent(key: string, result: unknown): void
    recordEvents(events: Array<{ name: string; props?: unknown }>): number
    countEvents(name?: string): number
    countEventsGrouped(names: string[]): Record<string, number>
    privacyPatterns(): string[]
    addPrivacyPattern(pattern: string): void
    removePrivacyPattern(pattern: string): void
    privacyRevision(): number
    bumpPrivacyRevision(): void
    privacyRules(): { patterns: string[]; revision: number }
    purgeContentForPrivacyRules(isPrivacy: (url: string) => boolean): {
        bookmarks: number
        snapshots: number
        failedFileDeletions: number
    }
    retryPendingSnapshotDeletions(): number
    ensureDevice(deviceId: string, label?: string): void
    upsertIdentity(input: { deviceId: string; browserBookmarkId: string; appBookmarkId: string }): void
    findAppBookmarkId(deviceId: string, browserBookmarkId: string): string | undefined
    identitiesForApp(appBookmarkId: string): Array<{ device_id: string; browser_bookmark_id: string }>
    unbindIdentity(deviceId: string, browserBookmarkId: string): void
    upsertFolderIdentity(input: {
        deviceId: string
        browserFolderId: string
        appFolderId: string
        replaceFromAppFolderId?: string
        liveBrowserFolderIds?: string[]
    }): void
    findAppFolderId(deviceId: string, browserFolderId: string): string | undefined
    folderIdentities(
        deviceId: string,
    ): Array<{ browser_folder_id: string; app_folder_id: string; app_exists: boolean }>
    deleteFolderIdentitiesForApp(appFolderId: string): void
    deleteFolderIdentity(deviceId: string, browserFolderId: string): void
    resolveBoundFolderId(deviceId: string, browserFolderId: string): string | undefined
    setDeviceSyncEnabled(deviceId: string, enabled: boolean): void
    deviceSyncEnabled(deviceId: string): boolean
    listDevices(): Array<{
        device_id: string
        label: string | null
        sync_enabled: number
        last_seen_at: string | null
        created_at: string
    }>
    enqueueBrowserOp(input: {
        deviceId: string
        /** move=归位镜像；remove=D44 受控镜像删除；reorder=D45 按管理台顺序重排浏览器文件夹 */
        op: 'move' | 'create' | 'remove' | 'reorder'
        browserBookmarkId?: string | null
        targetBrowserParentId?: string | null
        payload?: unknown
    }): number
    enqueueBrowserOpIdempotent(input: Parameters<Store['enqueueBrowserOp']>[0]): number | null
    pendingBrowserOps(deviceId?: string): Array<{
        id: number
        device_id: string
        op: string
        browser_bookmark_id: string | null
        target_browser_parent_id: string | null
        payload: unknown
        attempts: number
    }>
    completeBrowserOp(id: number, status: 'done' | 'failed' | 'cancelled', lastError?: string): boolean
    cancelPendingBrowserOps(
        deviceId: string,
        browserBookmarkId: string,
        targetFolderName?: string,
        targetFolderId?: string,
    ): number
    cancelPendingReorderOps(deviceId: string, targetBrowserParentId: string): number
    bumpBrowserOpAttempt(id: number, error: string): void
    recordChange(entity: string, entityId: string, op: string, payload: unknown, device?: string): void
    pullChanges(
        cursor: number,
        device: string | null,
        limit?: number,
    ): {
        items: Array<{
            id: number
            entity: string
            entity_id: string
            op: string
            payload: unknown
            device: string | null
        }>
        cursor: number
    }
    maxChangeId(): number
    minChangeId(): number | null
    saveBrowserOrder(folders: string[], bookmarks: string[]): boolean
    readBrowserOrder(): { folders: string[]; bookmarks: string[] } | null
    rememberImportedBrowserOrder(folders: string[], bookmarks: string[]): boolean
    clearBrowserOrder(): void
    syncGeneration(): string
    syncSnapshot(): {
        folders: FolderRow[]
        bookmarks: Array<{
            id: string
            folder_id: string
            title: string
            url_raw: string
            url_canonical: string
            pinned: number
            status: string
            content_revision: number
        }>
        watermark: number
        generation: string
        minAvailableId: number | null
    }
    opReceipt(opId: string): unknown | null
    saveOpReceipt(opId: string, deviceId: string, result: unknown): void
    audit(kind: string, detail: string, source?: string | null, meta?: AuditMeta): void
    listAudit(limit?: number): AuditRecord[]
    queryAudit(q: AuditQuery): AuditRecord[]
    countAudit(q: Pick<AuditQuery, 'scopes' | 'subjectUserId' | 'actorUserId'>): number
    getAuditById(id: number): AuditRecord | undefined
    pruneRetention(): {
        changes: number
        events: number
        idempotency: number
        audit: number
        rejects: number
        aiUsage: number
        analytics: {
            events: number
            placements: number
            searchSessions: number
            bookmarkOpens: number
            anonymousClicks: number
            rollups: number
        }
    }
    recordAiUsage(input: {
        purpose: string
        kind: string
        model: string
        promptTokens: number
        completionTokens: number
        totalTokens: number
        costUsdMicros: number | null
        priceSource: string | null
        priceBand?: string | null
        usageMissing?: boolean
        costSource?: string | null
        taskKey?: string | null
        processedItems?: number
        outcome?: 'success' | 'timeout' | 'rejected' | 'error' | 'cache_hit' | 'rule' | 'skipped'
        attempt?: number
        durationMs?: number | null
        firstOrganize?: boolean
    }): string
    aiUsageReport(range: 'today' | '7d' | '30d'): {
        summary: {
            calls: number
            promptTokens: number
            completionTokens: number
            totalTokens: number
            costUsdMicros: number | null
            pricedCalls: number
            unpricedCalls: number
            peakCalls: number
            offpeakCalls: number
        }
        byModel: Array<{
            model: string
            calls: number
            promptTokens: number
            completionTokens: number
            totalTokens: number
            costUsdMicros: number | null
            priceSource: string | null
            peakCalls: number
            offpeakCalls: number
        }>
        byDay: Array<{
            day: string
            calls: number
            promptTokens: number
            completionTokens: number
            totalTokens: number
            costUsdMicros: number | null
        }>
    }
    pruneOpReceipts(): number
    saveReport(type: string, findings: unknown): string
    latestReport(type: string): { id: string; findings: unknown; created_at: string } | undefined
    listReports(type?: string): Array<{ id: string; type: string; created_at: string }>
    candidatesForLinkCheck(limit: number): BookmarkRow[]
    createLinkTask(row: LinkCheckTaskRow): void
    getLinkTask(id: string): LinkCheckTaskRow | null
    latestLinkTask(): LinkCheckTaskRow | null
    updateLinkTask(id: string, fields: Partial<LinkCheckTaskRow>): void
    countLinkCheckScope(scopeFolderIds: string[] | null): number
    pendingLinkCheckBatch(scopeFolderIds: string[] | null, startedAt: string, limit: number): BookmarkRow[]
    recentLinkChecks(scopeFolderIds: string[] | null, startedAt: string, limit: number): BookmarkRow[]
    duplicateGroups(): Array<{ key: string; items: BookmarkRow[] }>
    duplicateSuggestions(): DuplicateSuggestion[]
    staleStats(daysThreshold?: number): { stale: number; oldestCheck: string | null }
    getPref(key: string): unknown
    setPref(key: string, value: unknown): void
    recordLearningSignal(input: {
        bookmarkId: string
        fromFolderId?: string | null
        toFolderId?: string | null
        kind: ClassificationSignalRow['kind']
        weight?: number
        source: ClassificationSignalRow['source']
        modelVersion?: number | null
    }): ClassificationSignalRow | null
    getLearningSignal(id: string): ClassificationSignalRow | null
    listLearningSignals(
        limit?: number,
        offset?: number,
    ): Array<ClassificationSignalRow & { title: string; from_name: string | null; to_name: string | null }>
    countLearningSignals(): number
    deleteLearningSignal(id: string): boolean
    revertLearningSignal(bookmarkId: string): void
    saveClassificationModel(input: {
        featureModel: string
        embeddingDim: number
        topClasses: unknown
        weights: unknown
        metrics: unknown
        sampleCount: number
    }): ClassificationModelRow
    getClassificationModel(version?: number): ClassificationModelRow | null
    listClassificationModels(limit?: number): ClassificationModelRow[]
    activateClassificationModel(version: number): boolean
    clearLearningData(): void
    listTaxonomyCandidates(status?: 'pending' | 'accepted' | 'dismissed'): TaxonomyCandidateRow[]
    saveTaxonomyCandidate(input: {
        parentFolderId?: string | null
        label: string
        sampleIds: string[]
        cohesion: number
    }): TaxonomyCandidateRow
    setTaxonomyCandidateStatus(id: string, status: 'accepted' | 'dismissed'): boolean
    recordCategoryAdoption(category: string): void
    topCategories(limit?: number): string[]
    folderSampleTitles(perFolder?: number, allow?: (url: string, title: string, id: string) => boolean): Map<string, string[]>
    organizeBookmarkInventory(): import('./store/rows').OrganizeInventoryRow[]
    listProviderConfigs(): Array<Record<string, unknown>>
    saveProviderConfig(input: {
        id?: string
        providerId: string
        baseUrl: string
        apiKey?: string | null
        purposeModels?: Record<string, string>
        enabled?: boolean
    }): string
    enabledProviderConfigs(): Array<{
        id: string
        provider_id: string
        base_url: string
        api_key: string | null
        purpose_models: Record<string, string>
    }>
    getSetting(key: string): string | null
    setSetting(key: string, value: string): void
    snapshotUsageBytes(): number
    folderTree(privateVisibleOnly: boolean): Array<{
        id: string
        name: string
        parent_id: string | null
        is_system_inbox: number
        directCount: number
        totalCount: number
    }>
    // ---------- D156 分类池膨胀治理 ----------
    folderUsageScores(halfLifeDays?: number): Map<string, number>
    synonymPatrolCandidates(minBookmarks: number, limit: number): SynonymPatrolCandidate[]
    folderSynonymSide(folderId: string, sampleLimit?: number): FolderSynonymSide | undefined
    markSynonymChecked(folderIds: string[]): void
    listSynonymPairs(candidateIds: string[]): Array<{ a: FolderRow; b: FolderRow }>
    upsertFolderMergeSuggestion(input: {
        a: { id: string; name: string }
        b: { id: string; name: string }
        score: number
        method: string
        evidence: unknown
    }): void
    listFolderMergeSuggestions(): Array<
        FolderMergeSuggestionRow & { from_name: string; to_name: string; aCount: number; bCount: number }
    >
    dismissFolderMergeSuggestion(id: string): boolean
    staleSynonymSuggestionsFor(folderIds: string[]): void
    openSynonymFolderIds(): string[]
    mergeFoldersAtomic(
        fromId: string,
        toId: string,
        label: string,
        opts?: { taskId?: string | null; taskBatch?: number | null },
    ): { movedBookmarks: number; removedFolders: number; versionId: string }
    saveNavSite(slug: string, title: string): void
    getNavSite(slug: string): { slug: string; title: string } | undefined
    getNavSiteFull(slug: string):
        | {
              slug: string
              title: string
              template: string
              password_hash: string | null
              published: number
              revision: number
              scope_mode: string
              updated_at: string | null
          }
        | undefined
    updateNavSite(slug: string, patch: { title?: string; template?: string; passwordHash?: string | null }): void
    bumpNavRevision(slug: string): void
    publishNavSite(
        slug: string,
        scope: NavScope,
        meta?: { title?: string; template?: string; passwordHash?: string | null },
    ): { itemCount: number }
    deleteNavSiteRow(slug: string): void
    deleteNavSiteFull(slug: string): boolean
    unpublishNavSite(slug: string): boolean
    navSiteScope(slug: string): NavScope
    navItemsInScope(scope: NavScope): NavScopeItem[]
    navSiteItems(slug: string): NavItem[]
    navSites(): Array<{
        slug: string
        title: string
        template: string
        published: number
        revision: number
    }>
    hasSnapshot(bookmarkId: string): boolean
    listSnapshots(bookmarkId: string): Array<{ id: string; created_at: string; size: number; via: string }>
    insertSnapshot(id: string, bookmarkId: string, filePath: string, size: number): void
    getSnapshotWithBookmark(
        id: string,
    ): { id: string; path: string; title: string; url_canonical: string; is_private: number } | undefined
    setSiteType(bookmarkId: string, siteType: string | null): void
    countBySiteType(): Record<string, number>
    listBySiteType(
        siteType: string,
        limit?: number,
    ): Array<{ id: string; title: string; url_canonical: string; folder_id: string }>
    saveProjection(projection: object): void
    getProjection(): (Record<string, unknown> & { built_at?: string }) | undefined
    getNavSiteConfig(slug: string): Record<string, unknown>
    setNavSiteConfig(slug: string, config: Record<string, unknown>): void
    listHooks(): Array<{
        id: string
        label: string
        url: string
        events: string[]
        granularity: string
        enabled: number
        has_secret: boolean
        created_at: string
    }>
    saveHook(input: {
        id?: string
        label: string
        url: string
        events: string[]
        granularity?: string
        secret?: string | null
        enabled?: boolean
    }): { id: string }
    deleteHook(id: string): boolean
    getHook(id: string):
        | {
              id: string
              label: string
              url: string
              events: string[]
              secret: string | null
              granularity: string
              enabled: number
          }
        | undefined
    enabledHooksForEvent(
        event: string,
    ): Array<{ id: string; label: string; url: string; secret: string | null; granularity: string }>
    upsertInboxState(
        bookmarkId: string,
        state: string,
        confidence?: number | null,
        reason?: string | null,
        attempts?: number,
    ): void
    getInboxState(bookmarkId: string):
        | {
              state: string
              confidence: number | null
              reason: string | null
              attempts: number
              reviewed_at: string | null
          }
        | undefined
    classificationReviewCandidates(limit: number): string[]
    markClassificationReviewed(bookmarkId: string): void
    clearInboxState(bookmarkId: string): void
    /** 条目已在收纳盒内时标记 pending 并登记资料候选（D78 重新分类汇聚点） */
    markInboxReentry(bookmarkId: string): void
    setInboxStateVersion(bookmarkId: string, versionId: string): void
    setInboxConvertVersion(bookmarkId: string, versionId: string | null): void
    countInboxRecentPlaced(): number
    listInboxRecentPlaced(
        limit?: number,
        offset?: number,
    ): Array<{
        bookmark_id: string
        title: string
        url_canonical: string
        reason: string | null
        updated_at: string
        version_id: string | null
        folder_name: string | null
        materialized: number
        convert_version_id: string | null
    }>
    listInboxWithState(): Array<{
        id: string
        title: string
        url_canonical: string
        added_at: string
        is_private: number
        state: string
        confidence: number | null
        reason: string | null
        attempts: number
    }>
    getDomainPlaceRules(): Record<string, string>
    setDomainPlaceRule(domain: string, folderId: string | null): void
    getOrganizeRules(): string[]
    setOrganizeRules(rules: string[]): void
    addOrganizeRule(rule: string): void
    recordBookmarkClick(bookmarkId: string): void
    bookmarkClickCounts(bookmarkIds: string[]): Map<string, number>
    topClickedBookmarks(
        limit?: number,
    ): Array<{ id: string; title: string; url_canonical: string; favicon_url: string | null; clicks: number }>
    ntpTiles(limit?: number): {
        basis: 'clicks' | 'recent'
        items: Array<{ id: string; title: string; url_canonical: string; favicon_url: string | null; clicks: number }>
    }
    getSiteFavicon(host: string): {
        host: string
        favicon_url: string | null
        fail_reason: string | null
        fetched_at: string | null
        next_attempt_at: string | null
    } | undefined
    upsertSiteFavicon(input: {
        host: string
        faviconUrl?: string | null
        failReason?: string | null
        nextAttemptAt?: string | null
    }): void
    listFaviconBookmarks(): Array<{
        id: string
        url_canonical: string
        url_raw: string
        favicon_url: string | null
        is_private: number
    }>
    setBookmarkFavicon(id: string, faviconUrl: string): void
    subtreeBookmarks(rootFolderId: string): BookmarkRow[]
    libraryBookmarks(excludeFolderIds: string[]): BookmarkRow[]
    countActiveBookmarksIn(folderIds: string[]): number
    folderPath(folderId: string): string[]
    folderDepth(folderId: string): number
    getOrganizeTask(id: string): OrganizeTaskRow | undefined
    findOrganizeTaskByRequest(requestId: string): OrganizeTaskRow | undefined
    activeOrganizeTask(): OrganizeTaskRow | undefined
    interruptibleOrganizeTasks(): OrganizeTaskRow[]
    countOrganizeTasks(): number
    listOrganizeTasks(limit?: number, offset?: number): OrganizeTaskRow[]
    updateOrganizeTask(id: string, fields: Record<string, unknown>): void
    bumpOrganizeTask(id: string, fields?: Record<string, unknown>, touchPhase?: boolean): void
    countOrganizeTaskPlanned(taskId: string): number
    organizeTaskMovedTargetKeys(taskId: string): string[]
    organizeTaskTargetCounts(taskId: string): { folders: Map<string, number>; categories: Map<string, number> }
    createOrganizeTask(task: OrganizeTaskRow, items: OrganizeTaskItemRow[]): void
    listOrganizeTaskItems(
        taskId: string,
        opts?: { decisions?: string[]; limit?: number; offset?: number; recent?: boolean },
    ): OrganizeTaskItemRow[]
    countOrganizeTaskItems(taskId: string, decisions?: string[]): number
    updateOrganizeTaskItem(id: string, fields: Record<string, unknown>): void
    getOrganizeTaskItemByBookmark(taskId: string, bookmarkId: string): OrganizeTaskItemRow | undefined
    organizeTaskItemsByDecision(taskId: string, decisions: string[]): OrganizeTaskItemRow[]
    getOrganizeTaskItem(id: string): OrganizeTaskItemRow | undefined
    latestReviewOrganizeTask(): OrganizeTaskRow | undefined
    reviewOrganizeTaskForScope(scope: OrganizeTaskScope, folderId: string): OrganizeTaskRow | undefined
    organizeTaskProposedCounts(taskId: string): {
        move: number
        convert: number
        keep: number
        skip: number
        fail: number
    }
    setOrganizeTaskItemVerdict(id: string, verdict: 0 | 1 | null): void
    organizeTaskVerdictCounts(taskId: string): { ok: number; wrong: number }
    bookmarkCountsByFolder(): Map<string, number>
    taskVersions(taskId: string): Array<{ id: string; batch: number | null; reverted: number }>
    organizeTaskCounters(taskId: string): {
        moved: number
        converted: number
        newMaterials: number
        reusedMaterials: number
        unchanged: number
        skipped: number
        failed: number
        remaining: number
        /** unchanged 中「证据不足」的条目数 */
        insufficient: number
        /** D95：unchanged 中「同类太少，未单独建目录」的条目数 */
        tooFew: number
        /** D110：unchanged 中因目录数量达上限而保留原位的条目数（顶级上限 / 整库新建上限） */
        capped: number
    }
    pruneOrganizeTasks(): number
    inSavepoint<T>(name: string, fn: () => T): T
    inTransaction<T>(fn: () => T): T
    getOrganizeTaskGuard(taskId: string): { status: string; lease: string | null; undo_status: string } | undefined
    setOrganizeTaskItemVersion(itemId: string, versionId: string): void
    appendOrganizeTaskEvent(taskId: string, phase: string, message: string, bookmarkId?: string | null): number
    listOrganizeTaskEvents(
        taskId: string,
        after?: number,
        limit?: number,
    ): Array<{ seq: number; phase: string; message: string; bookmark_id: string | null; created_at: string }>
    countOrganizeTaskEvents(taskId: string): number
    // ---------- D175 统一检索 / 快照正文索引 ----------
    snapshotIndexStats(): { pending: number; ready: number; failed: number; skipped: number }
    enqueueSnapshotIndex(input: { snapshotId: string; bookmarkId: string; path: string; size: number }): void
    listSnapshotsMissingIndex(limit?: number): Array<{ id: string; bookmark_id: string; path: string; size: number }>
    pendingSnapshotIndexBatch(limit?: number, maxAttempts?: number): import('./store/search').SnapshotIndexRow[]
    retrySnapshotIndex(): number
    snapshotIndexCurrent(row: import('./store/search').SnapshotIndexRow): boolean
    commitSnapshotIndex(input: {
        row: import('./store/search').SnapshotIndexRow
        status: 'ready' | 'failed' | 'skipped'
        bodyText?: string | null
        failReason?: string | null
    }): boolean
    deleteSnapshotIndex(snapshotId: string): void
    deleteSnapshotIndexForBookmark(bookmarkId: string): void
    searchUnifiedCandidates(
        q: string,
        opts: import('./store/search').SearchOptions,
    ): Generator<import('./store/search').SearchCandidateRow>
}

/** D213：分析领域方法组签名并入 Store（与显式签名同一编译期校验） */
export interface Store extends AnalyticsMethodsSurface {}
type AnalyticsMethodsSurface = typeof analyticsMethods

Object.assign(Store.prototype, foldersMethods, foldersSynonymMethods, bookmarksMethods, materialsMethods, sensitiveMethods, contentMethods, organizeMethods, syncMethods, privacyMethods, maintenanceMethods, settingsMethods, navMethods, inboxMethods, browserReimportMethods, searchMethods, analyticsMethods)

/** 编译期校验：各领域方法组必须可赋值到 Store 对应签名（防接口与实现漂移） */
type DomainCheck<U> = U extends { [K in keyof U]: K extends keyof Store ? Store[K] : never } ? true : never
const _check_folders: DomainCheck<typeof foldersMethods> = true
const _check_folders_synonym: DomainCheck<typeof foldersSynonymMethods> = true
const _check_bookmarks: DomainCheck<typeof bookmarksMethods> = true
const _check_materials: DomainCheck<typeof materialsMethods> = true
const _check_sensitive: DomainCheck<typeof sensitiveMethods> = true
const _check_content: DomainCheck<typeof contentMethods> = true
const _check_organize: DomainCheck<typeof organizeMethods> = true
const _check_sync: DomainCheck<typeof syncMethods> = true
const _check_privacy: DomainCheck<typeof privacyMethods> = true
const _check_maintenance: DomainCheck<typeof maintenanceMethods> = true
const _check_settings: DomainCheck<typeof settingsMethods> = true
const _check_nav: DomainCheck<typeof navMethods> = true
const _check_inbox: DomainCheck<typeof inboxMethods> = true
const _check_browser_reimport: DomainCheck<typeof browserReimportMethods> = true
const _check_search: DomainCheck<typeof searchMethods> = true
const _check_analytics: DomainCheck<typeof analyticsMethods> = true
