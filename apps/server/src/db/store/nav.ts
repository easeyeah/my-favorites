import { now } from '../connection'
import type { Store } from '../store'

/** D170：公开范围模式——custom = 显式集合（D23 原语义，存量站点默认值）；all = 全部目录减去「不公开的目录」 */
export type NavScopeMode = 'custom' | 'all'

/** D170：站点的公开范围。excludeFolderIds 只在 all 模式有意义（不公开的目录，含子树） */
export interface NavScope {
    mode: NavScopeMode
    folderIds: string[]
    bookmarkIds: string[]
    excludeFolderIds: string[]
}

/** 公开站条目：仅元数据 + 允许的 L1 摘要——不含正文（l2_text）、不含快照内容、不含内部字段 */
export interface NavItem {
    id: string
    folder_id: string
    title: string
    url_raw: string
    favicon_url: string | null
    dead: boolean
    summary: string | null
    site_type: string | null
    has_snapshot: boolean
    added_at: string
}

/** 范围求值的内部行：比公开条目多带 url_canonical（敏感词计数口径与出网闸一致），永不直接进公开响应 */
export interface NavScopeItem extends NavItem {
    url_canonical: string
}

function toNavItem(r: NavScopeItem): NavItem {
    return {
        id: r.id,
        folder_id: r.folder_id,
        title: r.title,
        url_raw: r.url_raw,
        favicon_url: r.favicon_url,
        dead: r.dead,
        summary: r.summary,
        site_type: r.site_type,
        has_snapshot: r.has_snapshot,
        added_at: r.added_at,
    }
}

export const navMethods = {
    saveNavSite(this: Store, slug: string, title: string): void {
        // D164 迁移 v34：visibility 残留列已退役（D23 后以 published 为公开位）
        this.db
            .prepare(
                'INSERT INTO nav_site (slug, title, template, password_hash, published, revision, created_at, updated_at) VALUES (?,? , \'grid\', NULL, 0, 1, ?, ?)',
            )
            .run(slug, title, now(), now())
    },

    getNavSite(this: Store, slug: string): { slug: string; title: string } | undefined {
        return this.db.prepare('SELECT slug, title FROM nav_site WHERE slug = ?').get(slug) as
            { slug: string; title: string } | undefined
    },

    getNavSiteFull(this: Store, slug: string):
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
        | undefined {
        return this.db
            .prepare(
                'SELECT slug, title, template, password_hash, published, revision, scope_mode, updated_at FROM nav_site WHERE slug = ?',
            )
            .get(slug) as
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
    },

    /**
     * DEV-01 PATCH 语义：以完整当前配置为基线，缺字段保持原值，显式 null 才移除密码。
     * （修复 E02：旧实现未传 password/template 时清空密码/重置模板）
     */
    updateNavSite(this: Store, slug: string, patch: { title?: string; template?: string; passwordHash?: string | null }): void {
        const current = this.getNavSiteFull(slug)
        if (!current) return
        this.db
            .prepare('UPDATE nav_site SET title = ?, template = ?, password_hash = ?, updated_at = ? WHERE slug = ?')
            .run(
                patch.title !== undefined ? patch.title : current.title,
                patch.template !== undefined ? patch.template : current.template,
                patch.passwordHash !== undefined ? patch.passwordHash : current.password_hash,
                now(),
                slug,
            )
        // 修改密码/模板影响已授权访客 → 撤销旧访问凭证（revision 入 cookie 签名）
        if (patch.passwordHash !== undefined) this.bumpNavRevision(slug)
    },

    /** 目录改名后保持发布集合有效（发布集合存 folder_id，不受改名影响；此处仅 bump） */
    bumpNavRevision(this: Store, slug: string): void {
        this.db.prepare('UPDATE nav_site SET revision = revision + 1, updated_at = ? WHERE slug = ?').run(now(), slug)
    },

    /**
     * 发布/更新公开范围（事务）：写入后 published=1 并 bump revision；每次发布整体替换三张范围行。
     * D170 两种模式：
     * - custom（D23 原语义）：只发布显式选择的书签与目录，空集合 = 拒绝发布；
     * - all：全部目录减去「不公开的目录」（含子树），之后新建的目录自动公开；
     *   收纳盒与「私人收藏」由读侧固定排除，不依赖这里的选择。
     * 两种模式写入后都按读侧同一口径现算条数，为 0 同样拒绝（无内容不留发布）。
     */
    publishNavSite(
        this: Store,
        slug: string,
        scope: NavScope,
        meta: { title?: string; template?: string; passwordHash?: string | null } = {},
    ): { itemCount: number } {
        const site = this.getNavSiteFull(slug)
        if (!site) throw new Error('site_not_found')
        const mode: NavScopeMode = scope.mode === 'all' ? 'all' : 'custom'
        // D134：收纳盒永不公开（红线④的服务端强制）——此前仅 web 过滤，直接调 API 可公开盒内书签。
        // 显式集合的目录与书签两条通道都校验；子树判定防收纳盒被移进已发布目录后的间接泄露。
        const inbox = this.inboxFolder()
        const inboxIds = inbox ? new Set(this.folderSubtreeIds(inbox.id)) : new Set<string>()
        if (mode === 'custom') {
            if (scope.folderIds.length === 0 && scope.bookmarkIds.length === 0) {
                throw new Error('empty_publication_scope')
            }
            if (scope.folderIds.some(id => inboxIds.has(id))) throw new Error('inbox_not_publishable')
            if (
                scope.bookmarkIds.some(id => {
                    const b = this.getBookmark(id)
                    return b !== undefined && inboxIds.has(b.folder_id)
                })
            ) {
                throw new Error('inbox_not_publishable')
            }
        }
        const db = this.db
        db.exec('BEGIN')
        try {
            // 校验引用存在（防悬挂）
            const bmIds = scope.bookmarkIds.filter(id => this.getBookmark(id))
            const folderIds = scope.folderIds.filter(id => this.getFolder(id))
            const excludedIds = scope.excludeFolderIds.filter(id => this.getFolder(id))
            db.prepare('DELETE FROM nav_site_folder WHERE slug = ?').run(slug)
            db.prepare('DELETE FROM nav_site_bookmark WHERE slug = ?').run(slug)
            db.prepare('DELETE FROM nav_site_excluded_folder WHERE slug = ?').run(slug)
            if (mode === 'custom') {
                const insF = db.prepare('INSERT OR IGNORE INTO nav_site_folder (slug, folder_id) VALUES (?,?)')
                for (const fid of folderIds) insF.run(slug, fid)
                const insB = db.prepare('INSERT OR IGNORE INTO nav_site_bookmark (slug, bookmark_id) VALUES (?,?)')
                for (const bid of bmIds) insB.run(slug, bid)
            } else {
                const insX = db.prepare('INSERT OR IGNORE INTO nav_site_excluded_folder (slug, folder_id) VALUES (?,?)')
                for (const fid of excludedIds) insX.run(slug, fid)
            }
            // 先落模式与站点字段再现算：navSiteItems 读的是行上的 scope_mode（事务内可见）
            db.prepare(
                'UPDATE nav_site SET published = 1, revision = revision + 1, scope_mode = ?, title = ?, template = ?, password_hash = ?, updated_at = ? WHERE slug = ?',
            ).run(
                mode,
                meta.title !== undefined ? meta.title : site.title,
                meta.template !== undefined ? meta.template : site.template,
                meta.passwordHash !== undefined ? meta.passwordHash : site.password_hash,
                now(),
                slug,
            )
            const itemCount = this.navSiteItems(slug).length
            if (itemCount === 0) throw new Error('empty_publication_scope')
            db.exec('COMMIT')
            return { itemCount }
        } catch (err) {
            db.exec('ROLLBACK')
            throw err
        }
    },

    /** 发布校验失败时回滚刚新建的空站点壳（默认私有红线：无内容不留站点） */
    deleteNavSiteRow(this: Store, slug: string): void {
        this.db.prepare('DELETE FROM nav_site WHERE slug = ?').run(slug)
    },

    /**
     * D164（A6）：删除站点——站点行 + 发布集合行一并清除（公开链接随路由层 registry.deleteSlug 失效）。
     * 已发布站点允许直接删（删除即下线）；不存在返回 false。
     */
    deleteNavSiteFull(this: Store, slug: string): boolean {
        const site = this.getNavSiteFull(slug)
        if (!site) return false
        const db = this.db
        db.exec('BEGIN')
        try {
            db.prepare('DELETE FROM nav_site WHERE slug = ?').run(slug)
            db.prepare('DELETE FROM nav_site_folder WHERE slug = ?').run(slug)
            db.prepare('DELETE FROM nav_site_bookmark WHERE slug = ?').run(slug)
            db.prepare('DELETE FROM nav_site_excluded_folder WHERE slug = ?').run(slug)
            db.exec('COMMIT')
            return true
        } catch (err) {
            db.exec('ROLLBACK')
            throw err
        }
    },

    /** 撤销发布：published=0 + bump revision（旧访问凭证失效；范围保留，原链接可重新发布） */
    unpublishNavSite(this: Store, slug: string): boolean {
        const site = this.getNavSiteFull(slug)
        if (!site) return false
        this.db
            .prepare('UPDATE nav_site SET published = 0, revision = revision + 1, updated_at = ? WHERE slug = ?')
            .run(now(), slug)
        return true
    },

    /** 站点的公开范围（发布配置回显与读侧求值共用；不含展开的书签/子树） */
    navSiteScope(this: Store, slug: string): NavScope {
        const folders = this.db
            .prepare('SELECT folder_id FROM nav_site_folder WHERE slug = ?')
            .all(slug) as unknown as Array<{ folder_id: string }>
        const bookmarks = this.db
            .prepare('SELECT bookmark_id FROM nav_site_bookmark WHERE slug = ?')
            .all(slug) as unknown as Array<{ bookmark_id: string }>
        const excluded = this.db
            .prepare('SELECT folder_id FROM nav_site_excluded_folder WHERE slug = ?')
            .all(slug) as unknown as Array<{ folder_id: string }>
        const site = this.getNavSiteFull(slug)
        return {
            mode: site?.scope_mode === 'all' ? 'all' : 'custom',
            folderIds: folders.map(r => r.folder_id),
            bookmarkIds: bookmarks.map(r => r.bookmark_id),
            excludeFolderIds: excluded.map(r => r.folder_id),
        }
    },

    /**
     * 范围求值（D170）：公开站数据、点击/搜索的范围校验、发布前预览都走这一个口径。
     * - custom：显式书签 ∪ 显式目录的子树（D164：发布「目录」= 公开该目录子树的当前内容，成员实时）；
     * - all：不限目录，读侧剔除「不公开的目录」的子树。
     * 私密 / 软归档 / 归档态 / 已转资料永不进结果（红线④）；收纳盒子树两种模式都排除（D134 纵深防御），
     * 「私人收藏」子树只在 all 模式固定排除——custom 模式可被显式选择（现状不变）。
     */
    navItemsInScope(this: Store, scope: NavScope): NavScopeItem[] {
        const custom = scope.mode !== 'all'
        const scopeFolderIds = custom ? scope.folderIds : []
        const scopeIds = new Set<string>()
        for (const fid of scopeFolderIds) for (const id of this.folderSubtreeIds(fid)) scopeIds.add(id)
        const scopeList = [...scopeIds]
        const bookmarkIds = custom ? scope.bookmarkIds : []
        // 集合以入参进入（不读范围表）：未落库的范围（发布前预览）与已发布范围同一实现求值
        const scopeWhere = custom
            ? ` AND (${bookmarkIds.length > 0 ? `b.id IN (${bookmarkIds.map(() => '?').join(',')})` : '0'}${
                  scopeList.length > 0 ? ` OR b.folder_id IN (${scopeList.map(() => '?').join(',')})` : ''
              })`
            : ''
        const rows = this.db
            .prepare(
                `SELECT DISTINCT b.id, b.folder_id, b.title, b.url_raw, b.url_canonical, b.favicon_url, b.status, b.site_type, b.added_at, c.l1_summary,
                (b.id IN (SELECT bookmark_id FROM snapshot)) AS has_snapshot
         FROM bookmarks b
         LEFT JOIN content_cache c ON c.bookmark_id = b.id
         WHERE b.archived_into IS NULL AND b.materialized_at IS NULL AND b.is_private = 0 AND b.status != 'archived'${scopeWhere}`,
            )
            .all(...bookmarkIds, ...scopeList) as unknown as Array<{
            id: string
            folder_id: string
            title: string
            url_raw: string
            url_canonical: string
            favicon_url: string | null
            status: string
            site_type: string | null
            added_at: string
            l1_summary: string | null
            has_snapshot: number
        }>
        // 读侧固定排除：收纳盒子树（存量发布集合/收纳盒被移进已发布目录都兜住）；
        // all 模式再叠加「私人收藏」子树与「不公开的目录」的子树
        const inbox = this.inboxFolder()
        const hidden = new Set<string>(inbox ? this.folderSubtreeIds(inbox.id) : [])
        if (!custom) {
            for (const id of this.protectedFolderIds()) hidden.add(id)
            for (const fid of scope.excludeFolderIds) for (const id of this.folderSubtreeIds(fid)) hidden.add(id)
        }
        return rows
            .filter(r => !hidden.has(r.folder_id))
            .map(r => ({
                id: r.id,
                folder_id: r.folder_id,
                title: r.title,
                url_raw: r.url_raw,
                url_canonical: r.url_canonical,
                favicon_url: r.favicon_url,
                dead: r.status === 'dead',
                summary: r.l1_summary,
                site_type: r.site_type,
                has_snapshot: r.has_snapshot === 1,
                added_at: r.added_at,
            }))
    },

    /**
     * 公开站数据：该站点当前范围下的条目——仅元数据 + 允许的 L1 摘要。
     * 内部字段（url_canonical）不随行外泄；点击 / 搜索的范围校验与渲染共用。
     */
    navSiteItems(this: Store, slug: string): NavItem[] {
        return this.navItemsInScope(this.navSiteScope(slug)).map(toNavItem)
    },

    navSites(this: Store): Array<{
        slug: string
        title: string
        template: string
        published: number
        revision: number
    }> {
        return this.db
            .prepare('SELECT slug, title, template, published, revision FROM nav_site ORDER BY created_at DESC')
            .all() as unknown as Array<{
            slug: string
            title: string
            template: string
            published: number
            revision: number
        }>
    },

    // ---------- 原型补齐底座（2026-11-20，迁移 v8） ----------

    /** 快照存在性（导航卡「📸 有快照」标识 / 书签库筛选；红线④：仅状态，永不给内容） */
    hasSnapshot(this: Store, bookmarkId: string): boolean {
        const row = this.db.prepare('SELECT 1 FROM snapshot WHERE bookmark_id = ? LIMIT 1').get(bookmarkId)
        return row !== undefined
    },

    /** 快照版本列表（原型 08/11：版本切换 tabs + 详情抽屉） */
    listSnapshots(this: Store, bookmarkId: string): Array<{ id: string; created_at: string; size: number; via: string }> {
        return this.db
            .prepare('SELECT id, created_at, size, via FROM snapshot WHERE bookmark_id = ? AND id NOT IN (SELECT id FROM pending_snapshot_deletions) ORDER BY created_at DESC')
            .all(bookmarkId) as Array<{ id: string; created_at: string; size: number; via: string }>
    },

    /** 扩展捕获的 MHTML 快照落行（文件已由路由层写入 DATA_DIR/snapshots/） */
    insertSnapshot(this: Store, id: string, bookmarkId: string, filePath: string, size: number): void {
        this.db
            .prepare(
                'INSERT INTO snapshot (id, bookmark_id, format, path, size, created_at, via) VALUES (?,?,?,?,?,?,?)',
            )
            .run(id, bookmarkId, 'mhtml', filePath, size, new Date().toISOString(), 'extension_mhtml')
        // D175：入队正文索引（后台涓流；查询路径不读文件）
        this.enqueueSnapshotIndex({ snapshotId: id, bookmarkId, path: filePath, size })
        this.onSnapshotQueued?.()
    },

    /** 快照受控访问行：归属书签的 URL/标题/私密位随行返回（view 与 download 共用，先过隐私判定） */
    getSnapshotWithBookmark(
        this: Store,
        id: string,
    ): { id: string; path: string; title: string; url_canonical: string; is_private: number } | undefined {
        return this.db
            .prepare(
                'SELECT s.id, s.path, b.title, b.url_canonical, b.is_private FROM snapshot s JOIN bookmarks b ON b.id = s.bookmark_id WHERE s.id = ? AND NOT EXISTS (SELECT 1 FROM pending_snapshot_deletions d WHERE d.id=s.id)',
            )
            .get(id) as
            { id: string; path: string; title: string; url_canonical: string; is_private: number } | undefined
    },

    /** 站点化分析：写回单条 site_type（D30/D31；分析是投影，不改其它书签数据） */
    setSiteType(this: Store, bookmarkId: string, siteType: string | null): void {
        this.db.prepare('UPDATE bookmarks SET site_type = ? WHERE id = ?').run(siteType, bookmarkId)
    },

    countBySiteType(this: Store): Record<string, number> {
        const rows = this.db
            .prepare(
                "SELECT COALESCE(site_type, 'unanalyzed') AS k, COUNT(*) AS c FROM bookmarks WHERE archived_into IS NULL AND materialized_at IS NULL GROUP BY k",
            )
            .all() as Array<{ k: string; c: number }>
        return Object.fromEntries(rows.map(r => [r.k, r.c]))
    },

    listBySiteType(
        this: Store,
        siteType: string,
        limit = 500,
    ): Array<{ id: string; title: string; url_canonical: string; folder_id: string }> {
        return this.db
            .prepare(
                'SELECT id, title, url_canonical, folder_id FROM bookmarks WHERE site_type = ? AND archived_into IS NULL AND materialized_at IS NULL ORDER BY added_at DESC LIMIT ?',
            )
            .all(siteType, limit) as Array<{ id: string; title: string; url_canonical: string; folder_id: string }>
    },

    /** 站点投影缓存（分析结果可随时重建；存 prefs JSON） */
    saveProjection(this: Store, projection: object): void {
        this.setPref('nav_projection', { ...projection, built_at: now() })
    },

    getProjection(this: Store): (Record<string, unknown> & { built_at?: string }) | undefined {
        return this.getPref('nav_projection') as (Record<string, unknown> & { built_at?: string }) | undefined
    },

    // ---------- nav_site.config（原型 13：主题色/引擎/显示选项/水印/自定义卡/包含资料站） ----------
    getNavSiteConfig(this: Store, slug: string): Record<string, unknown> {
        const row = this.db.prepare('SELECT config FROM nav_site WHERE slug = ?').get(slug) as
            { config: string | null } | undefined
        if (!row?.config) return {}
        try {
            return JSON.parse(row.config) as Record<string, unknown>
        } catch {
            return {}
        }
    },

    setNavSiteConfig(this: Store, slug: string, config: Record<string, unknown>): void {
        this.db
            .prepare('UPDATE nav_site SET config = ?, updated_at = ? WHERE slug = ?')
            .run(JSON.stringify(config), now(), slug)
    },
}
