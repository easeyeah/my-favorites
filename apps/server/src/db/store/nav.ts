import { now } from '../connection'
import type { Store } from '../store'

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
              updated_at: string | null
          }
        | undefined {
        return this.db
            .prepare(
                'SELECT slug, title, template, password_hash, published, revision, updated_at FROM nav_site WHERE slug = ?',
            )
            .get(slug) as
            | {
                  slug: string
                  title: string
                  template: string
                  password_hash: string | null
                  published: number
                  revision: number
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
     * 发布/更新发布集合（事务）：显式选择的书签与目录，写入后 published=1 并 bump revision。
     * 只发布显式集合；未选择任何项 = 拒绝发布（默认私有红线）。
     */
    publishNavSite(this: Store, 
        slug: string,
        selection: { folderIds: string[]; bookmarkIds: string[] },
        meta: { title?: string; template?: string; passwordHash?: string | null } = {},
    ): { itemCount: number } {
        const site = this.getNavSiteFull(slug)
        if (!site) throw new Error('site_not_found')
        if (selection.folderIds.length === 0 && selection.bookmarkIds.length === 0) {
            throw new Error('empty_publication_scope')
        }
        // D134：收纳盒永不公开（红线④的服务端强制）——此前仅 web 过滤，直接调 API 可公开盒内书签。
        // 目录与书签两条选择通道都校验；子树判定防收纳盒被移进已发布目录后的间接泄露。
        const inbox = this.inboxFolder()
        if (inbox) {
            const inboxIds = new Set(this.folderSubtreeIds(inbox.id))
            if (selection.folderIds.some(id => inboxIds.has(id))) throw new Error('inbox_not_publishable')
            if (
                selection.bookmarkIds.some(id => {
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
            const bmIds = selection.bookmarkIds.filter(id => this.getBookmark(id))
            const folderIds = selection.folderIds.filter(id => this.getFolder(id))
            db.prepare('DELETE FROM nav_site_folder WHERE slug = ?').run(slug)
            db.prepare('DELETE FROM nav_site_bookmark WHERE slug = ?').run(slug)
            const insF = db.prepare('INSERT OR IGNORE INTO nav_site_folder (slug, folder_id) VALUES (?,?)')
            for (const fid of folderIds) insF.run(slug, fid)
            const insB = db.prepare('INSERT OR IGNORE INTO nav_site_bookmark (slug, bookmark_id) VALUES (?,?)')
            for (const bid of bmIds) insB.run(slug, bid)
            const itemCount = this.navSiteItems(slug).length
            if (itemCount === 0) throw new Error('empty_publication_scope')
            db.prepare(
                'UPDATE nav_site SET published = 1, revision = revision + 1, title = ?, template = ?, password_hash = ?, updated_at = ? WHERE slug = ?',
            ).run(
                meta.title !== undefined ? meta.title : site.title,
                meta.template !== undefined ? meta.template : site.template,
                meta.passwordHash !== undefined ? meta.passwordHash : site.password_hash,
                now(),
                slug,
            )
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
            db.exec('COMMIT')
            return true
        } catch (err) {
            db.exec('ROLLBACK')
            throw err
        }
    },

    /** 撤销发布：published=0 + bump revision（旧访问凭证与发布集合同时失效） */
    unpublishNavSite(this: Store, slug: string): boolean {
        const site = this.getNavSiteFull(slug)
        if (!site) return false
        this.db
            .prepare('UPDATE nav_site SET published = 0, revision = revision + 1, updated_at = ? WHERE slug = ?')
            .run(now(), slug)
        return true
    },

    /** 显式发布集合（发布配置回显用；不含展开的书签） */
    navSiteScope(this: Store, slug: string): { folderIds: string[]; bookmarkIds: string[] } {
        const folders = this.db
            .prepare('SELECT folder_id FROM nav_site_folder WHERE slug = ?')
            .all(slug) as unknown as Array<{ folder_id: string }>
        const bookmarks = this.db
            .prepare('SELECT bookmark_id FROM nav_site_bookmark WHERE slug = ?')
            .all(slug) as unknown as Array<{ bookmark_id: string }>
        return {
            folderIds: folders.map(r => r.folder_id),
            bookmarkIds: bookmarks.map(r => r.bookmark_id),
        }
    },

    /**
     * 公开站数据：仅显式集合内的书签，过滤私密/软归档/归档态，
     * 仅元数据 + 允许的 L1 摘要——不含正文（l2_text）、不含快照内容、不含内部字段。
     * D164（A5）：目录选择递归展开子树——发布「目录」= 公开该目录子树的当前内容；
     * 子树 id 一次求出后进 IN 列表（成员实时，发布后子目录新增书签无需重新发布）。
     */
    navSiteItems(this: Store, slug: string): Array<{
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
    }> {
        const scopeFolderIds = this.navSiteScope(slug).folderIds
        const scopeIds = new Set(scopeFolderIds)
        for (const fid of scopeFolderIds) for (const id of this.folderSubtreeIds(fid)) scopeIds.add(id)
        const scopeList = [...scopeIds]
        const folderMatch =
            scopeList.length > 0 ? ` OR b.folder_id IN (${scopeList.map(() => '?').join(',')})` : ''
        const rows = this.db
            .prepare(
                `SELECT DISTINCT b.id, b.folder_id, b.title, b.url_raw, b.favicon_url, b.status, b.site_type, b.added_at, c.l1_summary,
                (b.id IN (SELECT bookmark_id FROM snapshot)) AS has_snapshot
         FROM bookmarks b
         LEFT JOIN content_cache c ON c.bookmark_id = b.id
         WHERE b.archived_into IS NULL AND b.materialized_at IS NULL AND b.is_private = 0 AND b.status != 'archived'
           AND (b.id IN (SELECT bookmark_id FROM nav_site_bookmark WHERE slug = ?)${folderMatch})`,
            )
            .all(slug, ...scopeList) as unknown as Array<{
            id: string
            folder_id: string
            title: string
            url_raw: string
            favicon_url: string | null
            status: string
            site_type: string | null
            added_at: string
            l1_summary: string | null
            has_snapshot: number
        }>
        // D134：纵深防御——展开结果排除收纳盒子树（存量发布集合/收纳盒被移进已发布目录都兜住）
        const inbox = this.inboxFolder()
        const inboxIds = inbox ? new Set(this.folderSubtreeIds(inbox.id)) : new Set<string>()
        return rows
            .filter(r => !inboxIds.has(r.folder_id))
            .map(r => ({
                id: r.id,
                folder_id: r.folder_id,
                title: r.title,
                url_raw: r.url_raw,
                favicon_url: r.favicon_url,
                dead: r.status === 'dead',
                summary: r.l1_summary,
                site_type: r.site_type,
                has_snapshot: r.has_snapshot === 1,
                added_at: r.added_at,
            }))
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
            .prepare('SELECT id, created_at, size, via FROM snapshot WHERE bookmark_id = ? ORDER BY created_at DESC')
            .all(bookmarkId) as Array<{ id: string; created_at: string; size: number; via: string }>
    },

    /** 扩展捕获的 MHTML 快照落行（文件已由路由层写入 DATA_DIR/snapshots/） */
    insertSnapshot(this: Store, id: string, bookmarkId: string, filePath: string, size: number): void {
        this.db
            .prepare(
                'INSERT INTO snapshot (id, bookmark_id, format, path, size, created_at, via) VALUES (?,?,?,?,?,?,?)',
            )
            .run(id, bookmarkId, 'mhtml', filePath, size, new Date().toISOString(), 'extension_mhtml')
    },

    /** 快照受控访问行：归属书签的 URL/标题/私密位随行返回（view 与 download 共用，先过隐私判定） */
    getSnapshotWithBookmark(this: Store, 
        id: string,
    ): { id: string; path: string; title: string; url_canonical: string; is_private: number } | undefined {
        return this.db
            .prepare(
                'SELECT s.id, s.path, b.title, b.url_canonical, b.is_private FROM snapshot s JOIN bookmarks b ON b.id = s.bookmark_id WHERE s.id = ?',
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

    listBySiteType(this: Store, 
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
