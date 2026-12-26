/**
 * 数据库迁移与备份基础设施（A3-1，2026-11-17）
 *
 * 设计：
 *  - 有序、带版本号的迁移：schema_migrations 表记录已应用版本，只前进不回滚（AGENTS.md）。
 *  - 迁移前备份：node:sqlite 无 backup API，采用 SQLite 官方推荐的在线备份等效方案：
 *    `VACUUM INTO 'file'` —— 在 WAL 活跃下产出一致性快照（写事务级一致，含 WAL 内容）。
 *  - 旧库升级路径：基线 schema（M1 一次性 migrate()）= 版本 1；此后每个变更一个版本。
 */
import type { DatabaseSync } from 'node:sqlite'
import { mkdirSync, existsSync, copyFileSync, rmSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { canonicalizeUrl, classifyBookmarkRoot, isVirtualLibraryFolderName } from '@mf/shared'
import { registerReimportGuard } from './reimport-guard'

/** 迁移步骤：version 单调递增；name 进日志；up 只前进 */
export interface Migration {
    version: number
    name: string
    up: (db: DatabaseSync) => void
}

/**
 * 版本 1：基线 = M1/M2/M3 全量 schema（原 db.ts migrate() 的内容）。
 * 旧库（无 schema_migrations 表）首次运行本框架时按"已处于版本 1"处理：
 * 用 CREATE TABLE IF NOT EXISTS 幂等重放，不破坏现有数据。
 */
export const BASELINE_MIGRATION: Migration = {
    version: 1,
    name: 'baseline_m1_m2_m3',
    up: db => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY, parent_id TEXT, name TEXT NOT NULL,
        sort INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'user',
        is_system_inbox INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bookmarks (
        id TEXT PRIMARY KEY,
        folder_id TEXT NOT NULL REFERENCES folders(id),
        url_raw TEXT NOT NULL, url_canonical TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL, description TEXT, status TEXT NOT NULL DEFAULT 'normal',
        favicon_url TEXT, cover_url TEXT, added_at TEXT NOT NULL, last_checked_at TEXT,
        pinned INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bookmarks_folder ON bookmarks(folder_id);
      CREATE TABLE IF NOT EXISTS content_cache (
        bookmark_id TEXT PRIMARY KEY REFERENCES bookmarks(id) ON DELETE CASCADE,
        l1_summary TEXT, l1_tags TEXT, keywords TEXT, l2_text TEXT, lang TEXT,
        fetched_via TEXT, fetched_at TEXT, fail_reason TEXT
      );
      CREATE TABLE IF NOT EXISTS domain_cache (
        domain TEXT PRIMARY KEY, category TEXT NOT NULL,
        hits INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS organize_version (
        id TEXT PRIMARY KEY, session_id TEXT, actions TEXT NOT NULL,
        created_at TEXT NOT NULL, reverted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS organize_session (
        id TEXT PRIMARY KEY, message TEXT NOT NULL, status TEXT NOT NULL,
        answer TEXT, proposal TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS idempotency (
        key TEXT PRIMARY KEY, result TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, props TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snapshot (
        id TEXT PRIMARY KEY, bookmark_id TEXT NOT NULL,
        format TEXT NOT NULL DEFAULT 'mhtml', path TEXT NOT NULL,
        size INTEGER NOT NULL, created_at TEXT NOT NULL, via TEXT NOT NULL DEFAULT 'extension_mhtml'
      );
      CREATE TABLE IF NOT EXISTS privacy_domain (pattern TEXT PRIMARY KEY, builtin INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS nav_site (
        slug TEXT PRIMARY KEY, title TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'unlisted', created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tokens (token TEXT PRIMARY KEY, label TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, entity TEXT NOT NULL, entity_id TEXT NOT NULL,
        op TEXT NOT NULL, payload TEXT, device TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS maintenance_report (
        id TEXT PRIMARY KEY, type TEXT NOT NULL, findings TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS provider_config (
        id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, base_url TEXT NOT NULL, api_key TEXT,
        purpose_models TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
        // 原增量列（对旧库幂等）
        const addColumn = (table: string, column: string, decl: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(c => c.name === column)) {
                db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
            }
        }
        addColumn('nav_site', 'template', "TEXT NOT NULL DEFAULT 'grid'")
        addColumn('nav_site', 'password_hash', 'TEXT')
        addColumn('bookmarks', 'is_private', 'INTEGER NOT NULL DEFAULT 0')
        addColumn('content_cache', 'embedding', 'TEXT')
        // 内置隐私域名（幂等重放）
        const builtin = ['*.bank', '*.local', 'localhost', '127.0.0.1', 'icloud.com', 'alipay.com', 'tenpay.com']
        const ins = db.prepare('INSERT OR IGNORE INTO privacy_domain (pattern, builtin) VALUES (?, 1)')
        for (const p of builtin) ins.run(p)
    },
}

/**
 * 版本 2：A3-2/A3-5 整理提案与软归档支撑。
 *  - organize_session 增加 base_revision（提案生成时的数据版本）与 status 冲突语义；
 *  - bookmarks 增加 archived_into（软归档：被合并方的保留指向，A3-5）；
 *  - bookmarks 增加 content_revision（A3-4 冲突检测：用户手改 bump）。
 */
export const MIGRATION_V2_SOFT_ARCHIVE: Migration = {
    version: 2,
    name: 'organize_revision_and_soft_archive',
    up: db => {
        const addColumn = (table: string, column: string, decl: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(c => c.name === column)) {
                db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
            }
        }
        addColumn('bookmarks', 'archived_into', 'TEXT') // 软归档指向保留方 bookmark id（NULL=正常）
        addColumn('bookmarks', 'content_revision', 'INTEGER NOT NULL DEFAULT 1') // 用户手改/内容变更计数
        addColumn('organize_session', 'base_state', 'TEXT') // 提案生成时各书签 {id: folder_id} 快照
        addColumn('organize_session', 'base_revisions', 'TEXT') // 提案生成时 {id: content_revision}
        // 软归档书签不出现在常规列表/导航（部分索引，查询用 WHERE archived_into IS NULL）
    },
}

/**
 * 版本 3：A2 身份映射与持久化待执行操作。
 *  - 设备表 + 浏览器书签映射（device_id + browser_bookmark_id ↔ app_bookmark_id 唯一）；
 *  - 浏览器待执行操作队列（pending_browser_ops：镜像模式 D20 的持久待执行记录）。
 */
export const MIGRATION_V3_IDENTITY: Migration = {
    version: 3,
    name: 'device_identity_and_pending_ops',
    up: db => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS device (
        device_id TEXT PRIMARY KEY,
        label TEXT,
        created_at TEXT NOT NULL,
        last_seen_at TEXT
      );
      CREATE TABLE IF NOT EXISTS bookmark_identity (
        device_id TEXT NOT NULL,
        browser_bookmark_id TEXT NOT NULL,
        app_bookmark_id TEXT NOT NULL,
        mapped_at TEXT NOT NULL,
        PRIMARY KEY (device_id, browser_bookmark_id)
      );
      CREATE INDEX IF NOT EXISTS idx_identity_app ON bookmark_identity(app_bookmark_id);
      CREATE TABLE IF NOT EXISTS pending_browser_ops (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        op TEXT NOT NULL,             -- move | create | remove
        browser_bookmark_id TEXT,
        target_browser_parent_id TEXT,
        payload TEXT,
        status TEXT NOT NULL DEFAULT 'pending',  -- pending | done | failed | cancelled
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_status ON pending_browser_ops(status);
    `)
    },
}

/**
 * 版本 4：DEV-13 保守 URL 查重键（规则 v2）迁移。
 *  - bookmarks.url_key_version 记录每行键规则版本；
 *  - 用 raw URL 重算全部存量键；碰撞/无法解析的行保留旧键并出报告（不 DELETE/不覆盖）。
 */
export const MIGRATION_V4_URL_KEYS: Migration = {
    version: 4,
    name: 'conservative_url_keys',
    up: db => {
        const addColumn = (table: string, column: string, decl: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(c => c.name === column)) {
                db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
            }
        }
        addColumn('bookmarks', 'url_key_version', 'INTEGER NOT NULL DEFAULT 1')

        // {canonical URL} → 首个申请该键的书签 id；后续同键行视为碰撞
        const claimed = new Map<string, string>()
        const collisions: Array<{ id: string; url_raw: string; keptKey: string; newKey: string }> = []
        const invalid: Array<{ id: string; url_raw: string }> = []
        const rows = db
            .prepare('SELECT id, url_raw, url_canonical FROM bookmarks ORDER BY created_at, id')
            .all() as Array<{ id: string; url_raw: string; url_canonical: string }>
        const update = db.prepare('UPDATE bookmarks SET url_canonical = ?, url_key_version = 2 WHERE id = ?')
        const report: Record<string, unknown> = { scanned: rows.length, recomputed: 0, collisions: [], invalid: [] }
        for (const r of rows) {
            let newKey: string | null = null
            try {
                // 直接复用 @mf/shared canonicalizeUrl（同步纯函数，静态 import 即可）——
                // 迁移产物必须与运行时入库键逐字节一致，内联复制曾与 v2 漂移（缺编码归一）导致静默重复。
                newKey = canonicalizeUrl(r.url_raw)?.canonical ?? null
            } catch {
                newKey = null
            }
            if (!newKey) {
                invalid.push({ id: r.id, url_raw: r.url_raw })
                continue
            }
            if (newKey === r.url_canonical) {
                update.run(r.url_canonical, r.id) // 键未变，仅补版本标记
                continue
            }
            const owner = claimed.get(newKey)
            if (owner !== undefined && owner !== r.id) {
                // 碰撞：保留全部实体，后到者维持旧键（查重可能漏合并，绝不删除/覆盖）
                collisions.push({ id: r.id, url_raw: r.url_raw, keptKey: r.url_canonical, newKey })
                continue
            }
            claimed.set(newKey, r.id)
            update.run(newKey, r.id)
            report.recomputed = ((report.recomputed as number) ?? 0) + 1
        }
        report.collisions = collisions
        report.invalid = invalid
        if (collisions.length > 0 || invalid.length > 0) {
            db.prepare('INSERT INTO maintenance_report (id, type, findings, created_at) VALUES (?,?,?,?)').run(
                crypto.randomUUID(),
                'url_key_migration',
                JSON.stringify(report),
                new Date().toISOString(),
            )
        }
    },
}

/**
 * 版本 5：DEV-01 导航站显式发布集合。
 *  - nav_site 增加 published（默认 0：存量站点降级为待确认，不再全库公开）、revision、updated_at；
 *  - 显式发布集合表（站点 × 目录 / 站点 × 书签），公开页只渲染集合内元数据。
 */
export const MIGRATION_V5_NAV_PUBLICATION: Migration = {
    version: 5,
    name: 'nav_site_publication_scope',
    up: db => {
        const addColumn = (table: string, column: string, decl: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(c => c.name === column)) {
                db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
            }
        }
        addColumn('nav_site', 'published', 'INTEGER NOT NULL DEFAULT 0')
        addColumn('nav_site', 'revision', 'INTEGER NOT NULL DEFAULT 1')
        addColumn('nav_site', 'updated_at', 'TEXT')
        db.exec(`
      CREATE TABLE IF NOT EXISTS nav_site_folder (
        slug TEXT NOT NULL, folder_id TEXT NOT NULL, PRIMARY KEY (slug, folder_id)
      );
      CREATE TABLE IF NOT EXISTS nav_site_bookmark (
        slug TEXT NOT NULL, bookmark_id TEXT NOT NULL, PRIMARY KEY (slug, bookmark_id)
      );
    `)
    },
}

/**
 * 版本 6：DEV-05 令牌加固。
 *  - tokens 增加 token_id（非密随机 ID，撤销用）、token_hash（SHA-256 摘要）、
 *    expires_at / revoked_at / last_used_at；
 *  - 存量明文 token 迁移为摘要（备份中不再存在可用 bearer 明文）。
 */
export const MIGRATION_V6_TOKEN_HARDENING: Migration = {
    version: 6,
    name: 'token_digest_and_lifecycle',
    up: db => {
        const addColumn = (table: string, column: string, decl: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(c => c.name === column)) {
                db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
            }
        }
        addColumn('tokens', 'token_id', 'TEXT')
        addColumn('tokens', 'token_hash', 'TEXT')
        addColumn('tokens', 'expires_at', 'TEXT')
        addColumn('tokens', 'revoked_at', 'TEXT')
        addColumn('tokens', 'last_used_at', 'TEXT')
        db.exec('CREATE INDEX IF NOT EXISTS idx_tokens_hash ON tokens(token_hash);')
        db.exec('CREATE INDEX IF NOT EXISTS idx_tokens_id ON tokens(token_id);')
        // 存量明文 → 摘要（不可逆；旧 bearer 立即失效，用户需重新登录——升级说明记录）
        const rows = db.prepare('SELECT token FROM tokens WHERE token_hash IS NULL').all() as Array<{ token: string }>
        const upd = db.prepare("UPDATE tokens SET token_id = ?, token_hash = ?, token = 'migrated' WHERE token = ?")
        for (const r of rows) {
            const id = crypto.randomUUID()
            const digest = createHash('sha256').update(r.token).digest('hex')
            upd.run(id, digest, r.token)
        }
    },
}

/**
 * 版本 7：DEV-08 撤销即新版本 + DEV-03 快照清理待办台账。
 *  - organize_version.reverts_version_id：撤销生成的补偿版本指向原版本（原历史不删除）；
 *  - pending_snapshot_deletions：文件删除失败保留待清理记录（不"删索引即成功"）。
 */
export const MIGRATION_V7_UNDO_AND_PURGE_LEDGER: Migration = {
    version: 7,
    name: 'undo_version_and_purge_ledger',
    up: db => {
        const addColumn = (table: string, column: string, decl: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(c => c.name === column)) {
                db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
            }
        }
        addColumn('organize_version', 'reverts_version_id', 'TEXT')
        addColumn('organize_version', 'kind', "TEXT NOT NULL DEFAULT 'apply'")
        db.exec(`
      CREATE TABLE IF NOT EXISTS pending_snapshot_deletions (
        id TEXT PRIMARY KEY, path TEXT NOT NULL, reason TEXT NOT NULL, attempted_at TEXT NOT NULL
      );
    `)
    },
}

/**
 * 版本 8：原型补齐底座（2026-11-20）。
 *  - bookmarks.site_type：站点化三类（site_tool/site_ref/content，D30/D31，可空=未分析）；
 *  - bookmarks.suspect_streak / last_fail_reason：疑似失效连续周期与可解释失败原因（原型 14）；
 *  - nav_site.config：导航站配置 JSON（主题色/搜索引擎/显示选项/水印/自定义卡/包含资料站，原型 13）；
 *  - hook：集成 Hook（D33 出站 Webhook，事件/HMAC/粒度/启停）；
 *  - inbox_state：收纳盒条目状态机（pending/classifying/placed/ambiguous/privacy_hold/retry，原型 06）；
 *  - bookmark_click：应用内点击计数（D29 最常访问数据源）。
 */
export const MIGRATION_V8_PROTO_BASE: Migration = {
    version: 8,
    name: 'proto_feature_base',
    up: db => {
        const addColumn = (table: string, column: string, decl: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(c => c.name === column)) {
                db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
            }
        }
        addColumn('bookmarks', 'site_type', 'TEXT')
        addColumn('bookmarks', 'suspect_streak', 'INTEGER NOT NULL DEFAULT 0')
        addColumn('bookmarks', 'last_fail_reason', 'TEXT')
        addColumn('nav_site', 'config', 'TEXT')
        db.exec(`
      CREATE TABLE IF NOT EXISTS hook (
        id TEXT PRIMARY KEY, label TEXT NOT NULL, url TEXT NOT NULL,
        events TEXT NOT NULL DEFAULT '[]', secret TEXT, granularity TEXT NOT NULL DEFAULT 'meta',
        enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbox_state (
        bookmark_id TEXT PRIMARY KEY REFERENCES bookmarks(id) ON DELETE CASCADE,
        state TEXT NOT NULL, confidence REAL, reason TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
        version_id TEXT
      );
      CREATE TABLE IF NOT EXISTS bookmark_click (
        bookmark_id TEXT PRIMARY KEY REFERENCES bookmarks(id) ON DELETE CASCADE,
        clicks INTEGER NOT NULL DEFAULT 0, last_at TEXT NOT NULL
      );
    `)
    },
}

/**
 * 版本 9：操作审计日志（D58，2026-11-21）。
 *  - audit_log：认证（登录成功/失败/限速）、令牌（签发/撤销）、配置（偏好/供应商/Webhook/发布）
 *    四类事件的持久化审计记录——此前登录失败/限速只在内存滑窗（重启即失），
 *    配置变更无任何痕迹，自建端暴露公网时被爆破无感知。
 *  - 红线：detail 一行人类可读摘要，绝不落密码/token 原值/apiKey/摘要；
 *    source 存客户端标识（IP 或 clientKey），供单用户追溯来源。
 *  - 保留策略在 store.pruneRetention（每日 + 启动时裁剪，audit_log 保最近 1000 条）。
 */
export const MIGRATION_V9_AUDIT_LOG: Migration = {
    version: 9,
    name: 'audit_log',
    up: db => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        detail TEXT,
        source TEXT,
        created_at TEXT NOT NULL
      );
    `)
    },
}

/**
 * 版本 10：资料库（D61，2026-11-21）。
 *  - material：收藏内容三级识别（D32）的一级实体——文章（仅已存全文）/视频（仅元数据，不下载本体）/
 *    图片（主图落盘）。正文/摘要不复制，引用 content_cache（删规则连带清理自然生效）；
 *  - bookmark_id UNIQUE：一条收藏至多一条资料条目（覆盖型 upsert）；
 *  - 封面文件落 DATA_DIR/materials/ 目录（与快照同款本地磁盘对象，单文件 SQLite 红线不破坏）；
 *  - status=dismissed：用户主动移出资料库的软删位（防 capture/crawl 再生成"复活"）；
 *  - 存量回灌：启动时一次性纯本地分类回灌（materials.ts backfillMaterials，零网络零封面）。
 */
export const MIGRATION_V10_MATERIAL: Migration = {
    version: 10,
    name: 'material_library',
    up: db => {
        // DDL 逐条以 prepared statement 执行（等价于一次性 exec；迁移框架 up 内不得拼接用户输入）
        const statements = [
            'CREATE TABLE IF NOT EXISTS material (',
            '  id TEXT PRIMARY KEY,',
            '  bookmark_id TEXT NOT NULL UNIQUE REFERENCES bookmarks(id) ON DELETE CASCADE,',
            '  type TEXT NOT NULL,',
            "  status TEXT NOT NULL DEFAULT 'active',",
            '  cover_path TEXT,',
            '  cover_mime TEXT,',
            '  cover_size INTEGER,',
            '  cover_url TEXT,',
            "  meta TEXT NOT NULL DEFAULT '{}',",
            "  signals TEXT NOT NULL DEFAULT '[]',",
            '  created_at TEXT NOT NULL,',
            '  updated_at TEXT NOT NULL',
            ');',
        ]
        db.prepare(statements.join('\n')).run()
        db.prepare('CREATE INDEX IF NOT EXISTS idx_material_type ON material(type, status)').run()
    },
}

/**
 * 版本 11：资料库自有 AI 分类体系（D65，2026-11-21）。
 *  - material.category：AI 生成的两级分类路径（"一级/二级" 存储形态，"/" 连接；NULL=未分类）。
 *    资料库不沿用书签目录（D65：分类按内容语义，AI 一等消费者视角），左树/筛选/MCP 以此为准。
 *  - 存量回灌：pipeline.backfillCategories 涓流分类（复用摘要 LLM 调用形态，≤5 条/轮）。
 */
export const MIGRATION_V11_MATERIAL_CATEGORY: Migration = {
    version: 11,
    name: 'material_category',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(material)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'category')) {
            db.prepare('ALTER TABLE material ADD COLUMN category TEXT').run()
        }
    },
}

/**
 * 版本 12：多形态账号内核（D67，2026-11-21）。
 *  - users：统一用户账号（owner id='self'；D68 起也会 provisioning 到 users 表）；
 *  - tokens.user_id：令牌归属（存量回填 'self'；云端按用户签发/隔离列表）；
 *  - public_slugs：公开站点 slug → 数据属主索引（云端 /s/:slug 路由到用户库）；
 *    存量已发布站点回填 'self'（自建主库生效；用户库内行不被消费，无害）。
 *  数据隔离策略：每用户一个 SQLite 文件（云端注册即建库跑同一套迁移），
 *  主库承载 users/令牌/部署级设置/认证审计/公开索引——仓储层 SQL 零改写。
 */
export const MIGRATION_V12_MULTIUSER: Migration = {
    version: 12,
    name: 'multiuser_accounts',
    up: db => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        display_name TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS public_slugs (
        slug TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `)
        const cols = db.prepare('PRAGMA table_info(tokens)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'user_id')) {
            db.prepare('ALTER TABLE tokens ADD COLUMN user_id TEXT').run()
        }
        db.prepare("UPDATE tokens SET user_id = 'self' WHERE user_id IS NULL").run()
        db.prepare(
            "INSERT OR IGNORE INTO public_slugs (slug, user_id, updated_at) SELECT slug, 'self', ? FROM nav_site WHERE published = 1",
        ).run(new Date().toISOString())
    },
}

/**
 * 版本 13：统一部署的系统管理（D73，2026-11-22）。
 *  - users.role：首个账号与既有 owner 为 admin，其余默认 user；
 *  - users.disabled_at：停用即撤销访问，数据文件保留，可随时恢复；
 *  既有纯注册部署若没有 owner，最早注册者提升为管理员，避免升级后无人能进系统管理。
 */
export const MIGRATION_V13_SYSTEM_ADMIN: Migration = {
    version: 13,
    name: 'system_admin_and_user_status',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'role')) {
            db.prepare("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'").run()
        }
        if (!cols.some(c => c.name === 'disabled_at')) {
            db.prepare('ALTER TABLE users ADD COLUMN disabled_at TEXT').run()
        }
        db.prepare("UPDATE users SET role = 'admin' WHERE id = 'self'").run()
        db.prepare(
            `UPDATE users SET role = 'admin'
       WHERE id = (SELECT id FROM users ORDER BY created_at, id LIMIT 1)
         AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin')`,
        ).run()
    },
}

/**
 * v14（D77 分类自检）：inbox_state.reviewed_at——自动归位条目的一次性复核标记。
 * 复核（kept/moved）即终结，防 LLM 非确定性来回振荡；NULL=待复核（ patrol 候选）。
 */
export const MIGRATION_V14_PLACEMENT_REVIEW: Migration = {
    version: 14,
    name: 'placement_review',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(inbox_state)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'reviewed_at')) {
            db.prepare('ALTER TABLE inbox_state ADD COLUMN reviewed_at TEXT').run()
        }
    },
}

/**
 * v15（D81 同步协议整改，评审 §3-A/C/D）：
 *  - folder_identity：目录稳定身份（device_id + browser_folder_id ↔ app_folder_id）。
 *    路径名仅作初次导入匹配，绑定后按 ID 同步——根治改名/搬家/同名族分叉（D80 Tier1-A）。
 *  - folders.root：浏览器根映射（bar=书签栏 / other=其他书签），不同根下同名目录不串号。
 *  - device.sync_enabled：已同步设备标记——停发镜像 ops（D80 Tier2-D），mirrorGuard 时间窗退役。
 *  - sync_op_receipt：操作回执（opId 幂等，事务内数据修改+变更日志+回执；7 天保留裁剪）。
 *  - sync_meta.generation：库代际标识——DB 恢复/替换后游标失效判定（reset_required 协议）。
 */
export const MIGRATION_V15_SYNC_PROTOCOL: Migration = {
    version: 15,
    name: 'sync_protocol',
    up: db => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS folder_identity (
        device_id TEXT NOT NULL,
        browser_folder_id TEXT NOT NULL,
        app_folder_id TEXT NOT NULL,
        mapped_at TEXT NOT NULL,
        PRIMARY KEY (device_id, browser_folder_id)
      );
      CREATE INDEX IF NOT EXISTS idx_folder_identity_app ON folder_identity(device_id, app_folder_id);
      CREATE TABLE IF NOT EXISTS sync_op_receipt (
        op_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        result TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
        const folderCols = db.prepare('PRAGMA table_info(folders)').all() as Array<{ name: string }>
        if (!folderCols.some(c => c.name === 'root')) {
            db.prepare("ALTER TABLE folders ADD COLUMN root TEXT NOT NULL DEFAULT 'bar'").run()
        }
        const deviceCols = db.prepare('PRAGMA table_info(device)').all() as Array<{ name: string }>
        if (!deviceCols.some(c => c.name === 'sync_enabled')) {
            db.prepare('ALTER TABLE device ADD COLUMN sync_enabled INTEGER NOT NULL DEFAULT 0').run()
        }
        db.prepare("INSERT OR IGNORE INTO sync_meta (key, value) VALUES ('generation', ?)").run(randomUUID())
    },
}

/**
 * v16（D81 复核 SYNC-R04/R05）：folders.rev——目录修订号。
 *  目录改名/搬家（含跨根）递增；变更载荷、同步回执、快照与目录列表均携带。
 *  与书签 content_revision 对称：出站操作的 baseRevision 固定绑定生成时的库侧修订，
 *  服务端据此检测「响应丢失后重放的过期操作」——不覆盖后续修改（不宣称后发生效）。
 */
export const MIGRATION_V16_FOLDER_REVISION: Migration = {
    version: 16,
    name: 'folder_revision',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(folders)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'rev')) {
            db.prepare('ALTER TABLE folders ADD COLUMN rev INTEGER NOT NULL DEFAULT 0').run()
        }
    },
}

/**
 * v17（D91 收纳盒自动转资料）：
 *  - bookmarks.materialized_at：书签软移出标记。隐藏行以唯一系统收纳盒作内部 FK 锚点，
 *    materialized_from_folder_id（无 FK）保留原目录；materialize change 与真实 delete 明确区分。
 *  - generation + version_id：转换/恢复的 CAS 与版本归属，旧撤销不得作用于新的转换。
 *  - material_conversion_candidate：仅新收纳盒入口登记的持久候选；URL/修订/隐私修订绑定，
 *    授权正文与当轮成功证据、失败原因、重试时间持久化。迁移不登记任何存量。
 *  - organize_version.label：版本用途标签（'material_convert' = 转资料批次），首页/popup 文案区分。
 *  - inbox_state.convert_version_id：本条转资料所属版本（收纳盒去向行「撤销」直达转换版本）。
 */
export const MIGRATION_V17_MATERIAL_CONVERT: Migration = {
    version: 17,
    name: 'material_convert',
    up: db => {
        const bookmarkCols = db.prepare('PRAGMA table_info(bookmarks)').all() as Array<{ name: string }>
        for (const [column, declaration] of [
            ['materialized_at', 'TEXT'],
            ['materialized_from_folder_id', 'TEXT'],
            ['materialized_generation', 'INTEGER NOT NULL DEFAULT 0'],
            ['materialized_version_id', 'TEXT'],
        ]) {
            if (!bookmarkCols.some(c => c.name === column)) {
                db.prepare(`ALTER TABLE bookmarks ADD COLUMN ${column} ${declaration}`).run()
            }
        }
        db.exec(`
      CREATE TABLE IF NOT EXISTS material_conversion_candidate (
        bookmark_id TEXT PRIMARY KEY REFERENCES bookmarks(id) ON DELETE CASCADE,
        entry_id TEXT NOT NULL,
        url_raw TEXT NOT NULL,
        content_revision INTEGER NOT NULL,
        privacy_revision INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        authorized_text TEXT,
        evidence_kind TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        fail_reason TEXT,
        next_attempt_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conversion_candidate_pending
        ON material_conversion_candidate(state, next_attempt_at);
    `)
        const versionCols = db.prepare('PRAGMA table_info(organize_version)').all() as Array<{ name: string }>
        if (!versionCols.some(c => c.name === 'label')) {
            db.prepare('ALTER TABLE organize_version ADD COLUMN label TEXT').run()
        }
        const inboxCols = db.prepare('PRAGMA table_info(inbox_state)').all() as Array<{ name: string }>
        if (!inboxCols.some(c => c.name === 'convert_version_id')) {
            db.prepare('ALTER TABLE inbox_state ADD COLUMN convert_version_id TEXT').run()
        }
    },
}

/**
 * v18（D92 目录整理任务，《书签目录自动整理重设计》）：
 *  - organize_task：用户显式发起的一次目录整理——固定范围总数、moved/converted/unchanged/skipped/failed 计数、
 *    状态/阶段/执行方式、运行租约、共用主题树与目录图（key→真实目录 ID）、撤销游标与回执。
 *  - organize_task_item：任务内一条来源收藏一行——await 前基线（原目录/修订/隐私修订）、逐条判断与原因、
 *    批次与版本回执；受保护条目不落行（只计入 protected_count，不留标题/URL）。
 *  - material.category_revision / category_source：资料分类写入的 CAS 与来源（auto / organize_task），
 *    迟到的摘要与回填不得覆盖显式整理任务的分类。
 *  - organize_version.task_id / task_batch：一次任务的多批版本可聚合展示与整次撤销。
 */
export const MIGRATION_V18_ORGANIZE_TASK: Migration = {
    version: 18,
    name: 'organize_task',
    up: db => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS organize_task (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE,
        folder_id TEXT NOT NULL,
        folder_name TEXT NOT NULL,
        status TEXT NOT NULL,
        phase TEXT NOT NULL DEFAULT 'scope',
        phase_note TEXT,
        mode TEXT NOT NULL DEFAULT 'ai',
        total INTEGER NOT NULL DEFAULT 0,
        moved INTEGER NOT NULL DEFAULT 0,
        converted INTEGER NOT NULL DEFAULT 0,
        new_materials INTEGER NOT NULL DEFAULT 0,
        reused_materials INTEGER NOT NULL DEFAULT 0,
        unchanged INTEGER NOT NULL DEFAULT 0,
        skipped INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        protected_count INTEGER NOT NULL DEFAULT 0,
        excluded_archived INTEGER NOT NULL DEFAULT 0,
        planned_new_folders INTEGER NOT NULL DEFAULT 0,
        created_folders INTEGER NOT NULL DEFAULT 0,
        reused_folders INTEGER NOT NULL DEFAULT 0,
        planned_categories INTEGER NOT NULL DEFAULT 0,
        new_categories INTEGER NOT NULL DEFAULT 0,
        reused_categories INTEGER NOT NULL DEFAULT 0,
        plan_json TEXT,
        error TEXT,
        lease TEXT,
        lease_at TEXT,
        revision INTEGER NOT NULL DEFAULT 0,
        can_continue INTEGER NOT NULL DEFAULT 1,
        continue_expires_at TEXT,
        undo_status TEXT NOT NULL DEFAULT 'none',
        undo_cursor INTEGER NOT NULL DEFAULT 0,
        undo_restored INTEGER NOT NULL DEFAULT 0,
        undo_kept INTEGER NOT NULL DEFAULT 0,
        undo_categories INTEGER NOT NULL DEFAULT 0,
        undo_folders INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        started_at TEXT,
        phase_at TEXT,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_organize_task_status ON organize_task(status, created_at);
      CREATE TABLE IF NOT EXISTS organize_task_item (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES organize_task(id) ON DELETE CASCADE,
        bookmark_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        title TEXT,
        base_folder_id TEXT NOT NULL,
        base_revision INTEGER NOT NULL,
        privacy_revision INTEGER NOT NULL,
        kind TEXT,
        material_type TEXT,
        evidence_ref TEXT,
        decision TEXT NOT NULL DEFAULT 'remaining',
        reason TEXT,
        plan_decision TEXT,
        plan_target_key TEXT,
        plan_category TEXT,
        plan_material_type TEXT,
        plan_reason TEXT,
        from_path TEXT,
        to_path TEXT,
        category_before TEXT,
        material_before TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        batch INTEGER,
        version_id TEXT,
        retryable INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        UNIQUE(task_id, bookmark_id)
      );
      CREATE INDEX IF NOT EXISTS idx_organize_task_item_task ON organize_task_item(task_id, seq);
    `)
        const addColumn = (table: string, column: string, declaration: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(c => c.name === column)) {
                db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`).run()
            }
        }
        addColumn('material', 'category_revision', 'INTEGER NOT NULL DEFAULT 0')
        addColumn('material', 'category_source', 'TEXT')
        addColumn('organize_version', 'task_id', 'TEXT')
        addColumn('organize_version', 'task_batch', 'INTEGER')
    },
}

/**
 * v19（资料判定落库）：
 *  - 背景：官网/工具首页被误转资料的根因有三——捕获链路对 article「有全文即入库」零判定、
 *    D89 扫描在模型不可用/漏判时用 ≥800 字兜底、判定结果不落库（同一 URL 反复问、结论可翻转）。
 *  - content_cache 增列 page_kind_*：AI 内容判定结果随正文指纹（sha256）持久化——
 *    捕获/候选扫描/目录扫描/整理任务四条通道共用同一份判定，正文未变不再重问模型，结论不再翻转。
 *  - page_kind = 'content'（判定为内容页，可转资料）| 'entry'（判定为入口页/把握不足，保留书签）；
 *    page_kind_via 记录判定来源通道；正文变更（指纹不匹配）自动失效重新判定。
 */
export const MIGRATION_V19_MATERIAL_PAGE_VERDICT: Migration = {
    version: 19,
    name: 'material_page_verdict',
    up: db => {
        const addColumn = (table: string, column: string, declaration: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(c => c.name === column)) {
                db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`).run()
            }
        }
        addColumn('content_cache', 'page_kind', 'TEXT')
        addColumn('content_cache', 'page_kind_fingerprint', 'TEXT')
        addColumn('content_cache', 'page_kind_confidence', 'REAL')
        addColumn('content_cache', 'page_kind_at', 'TEXT')
        addColumn('content_cache', 'page_kind_via', 'TEXT')
        db.exec(
            'CREATE INDEX IF NOT EXISTS idx_content_cache_page_kind ON content_cache(page_kind, page_kind_fingerprint)',
        )
    },
}

/**
 * v20（D97 智能分类分级路由·第一阶段）：
 *  - bookmark_embedding：书签向量（bge-m3），独立于 content_cache——99% 书签没有缓存行，
 *    原型输入必须不依赖缓存存在；input_fingerprint = sha256(标题+描述+正文前600字)，
 *    正文/标题变更（指纹失配）自动失效重算（D96 page_kind 同模式）；
 *    fail_reason 落失败可观测（D62 非核心任务三件套）。
 *  - folder_prototype：目录质心原型（成员向量和归一化）；dirty 由 moveBookmark 与
 *    sweep 计数核对触发；folder 删除经 FK 级联清理。
 *  - 消费口径：margin（top1−top2）≥ 阈值才直出；成员 <5 的小目录不参与直出。
 */
export const MIGRATION_V20_EMBED_PROTOTYPE: Migration = {
    version: 20,
    name: 'embedding_prototype',
    up: db => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS bookmark_embedding (
        bookmark_id TEXT PRIMARY KEY REFERENCES bookmarks(id) ON DELETE CASCADE,
        vec TEXT NOT NULL,
        input_fingerprint TEXT NOT NULL,
        model TEXT NOT NULL,
        fail_reason TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS folder_prototype (
        folder_id TEXT PRIMARY KEY REFERENCES folders(id) ON DELETE CASCADE,
        vec TEXT NOT NULL,
        member_count INTEGER NOT NULL DEFAULT 0,
        dirty INTEGER NOT NULL DEFAULT 0,
        model TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bookmark_embedding_fingerprint ON bookmark_embedding(input_fingerprint);
    `)
    },
}

/**
 * v21（D100 资料内容判定重写）：
 *  - content_cache.page_kind_reason：判定理由码（repo_entry / article_content / nav_page /
 *    login_page / forum_page / list_page / ambiguous 等，material-judge 结构化判定产出）——
 *    「这条为什么没转资料」从事后不可知变成可查（D77 同族：自动化闭环要有可解释性）。
 *  - 旧数据空值 = 旧口径未记理由，不回填；新判定覆写。
 */
export const MIGRATION_V21_MATERIAL_JUDGE_REASON: Migration = {
    version: 21,
    name: 'material_judge_reason',
    up: db => {
        db.exec('ALTER TABLE content_cache ADD COLUMN page_kind_reason TEXT')
    },
}

/**
 * v22（D105 失效检测后台任务化）：
 *  - link_check_task：失效检测任务状态（每库同时最多一个任务）——检测循环的生命周期
 *    从「SSE 连接在则活」改为服务端后台运行：切换页签/关闭管理台/浏览器断开都不再中断。
 *  - 进度真相在库里：待检集合不建快照表，候选 = 范围内 last_checked_at < started_at
 *    （逐条落库天然一致），进程重启后按同一判据续跑，无需任务明细表。
 */
export const MIGRATION_V22_LINK_CHECK_TASK: Migration = {
    version: 22,
    name: 'link_check_task',
    up: db => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS link_check_task (
        id TEXT PRIMARY KEY,
        scope_folder_id TEXT,
        scope_label TEXT NOT NULL DEFAULT '全部书签',
        status TEXT NOT NULL DEFAULT 'running',
        total INTEGER NOT NULL DEFAULT 0,
        checked INTEGER NOT NULL DEFAULT 0,
        dead INTEGER NOT NULL DEFAULT 0,
        suspect INTEGER NOT NULL DEFAULT 0,
        normal INTEGER NOT NULL DEFAULT 0,
        skipped INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        report_id TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
    `)
    },
}

/**
 * v23（D110 整库整理任务）：
 *  - organize_task.scope：整理范围 folder | library——同一任务引擎承接「整理全部书签」。
 *    整库任务没有来源目录：folder_id 为空串、folder_name = 全部书签（存量任务缺省 folder，行为不变）。
 *  - organize_task.excluded_inbox：整库范围里留在收纳盒、由收纳盒流程处理的条数（目录范围恒为 0）。
 */
export const MIGRATION_V23_ORGANIZE_TASK_SCOPE: Migration = {
    version: 23,
    name: 'organize_task_scope',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(organize_task)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'scope')) {
            db.prepare("ALTER TABLE organize_task ADD COLUMN scope TEXT NOT NULL DEFAULT 'folder'").run()
        }
        if (!cols.some(c => c.name === 'excluded_inbox')) {
            db.prepare('ALTER TABLE organize_task ADD COLUMN excluded_inbox INTEGER NOT NULL DEFAULT 0').run()
        }
    },
}

/**
 * v24（整理预览 · 待评估）：
 *  - organize_task.preview / sample_seed / skip_convert / review_ok / review_wrong：预览任务的规划停放态
 *    与抽检计数（review_ok/review_wrong 落任务行——明细被保留裁剪后「抽检认可 N / M」仍可显示）。
 *  - organize_task.status 取值新增 review / discarded（本迁移只加列，取值由应用层写入）。
 *  - organize_task_item.verdict / verdict_at：逐条评估标记（NULL 未评 / 1 认可 / 0 不对）。
 *    方案本体仍是 plan_json：拟新建目录的 rejected / 改名都写在 plan_json 节点上，不加列。
 */
export const MIGRATION_V24_ORGANIZE_TASK_PREVIEW: Migration = {
    version: 24,
    name: 'organize_task_preview',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(organize_task)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'preview')) {
            db.prepare('ALTER TABLE organize_task ADD COLUMN preview INTEGER NOT NULL DEFAULT 0').run()
        }
        if (!cols.some(c => c.name === 'sample_seed')) {
            db.prepare('ALTER TABLE organize_task ADD COLUMN sample_seed INTEGER').run()
        }
        if (!cols.some(c => c.name === 'skip_convert')) {
            db.prepare('ALTER TABLE organize_task ADD COLUMN skip_convert INTEGER NOT NULL DEFAULT 0').run()
        }
        if (!cols.some(c => c.name === 'review_ok')) {
            db.prepare('ALTER TABLE organize_task ADD COLUMN review_ok INTEGER NOT NULL DEFAULT 0').run()
        }
        if (!cols.some(c => c.name === 'review_wrong')) {
            db.prepare('ALTER TABLE organize_task ADD COLUMN review_wrong INTEGER NOT NULL DEFAULT 0').run()
        }
        const itemCols = db.prepare('PRAGMA table_info(organize_task_item)').all() as Array<{ name: string }>
        if (!itemCols.some(c => c.name === 'verdict')) {
            db.prepare('ALTER TABLE organize_task_item ADD COLUMN verdict INTEGER').run()
        }
        if (!itemCols.some(c => c.name === 'verdict_at')) {
            db.prepare('ALTER TABLE organize_task_item ADD COLUMN verdict_at TEXT').run()
        }
    },
}

export const MIGRATION_V25_TOPIC_CACHE: Migration = {
    version: 25,
    name: 'topic_verdict_cache',
    up: db => {
        // D121 主题结论缓存：同指纹（缓存版本+标题+URL+模型）直接复用归纳结论——
        // 重跑 / 继续 / 引擎修复后的重新生成不再对已判条目重复计费
        db.exec(`CREATE TABLE IF NOT EXISTS topic_verdict_cache (
      fingerprint TEXT PRIMARY KEY,
      use TEXT NOT NULL,
      topic TEXT NOT NULL,
      subtopic TEXT NOT NULL DEFAULT '',
      confidence REAL NOT NULL DEFAULT 0,
      model TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )`)
    },
}

export const MIGRATION_V26_SENSITIVE_GOVERNANCE: Migration = {
    version: 26,
    name: 'sensitive_governance',
    up: db => {
        // D123 用户词表：内置常量之外用户自己增删的词素（host 片段或中文标题词）
        db.exec(`CREATE TABLE IF NOT EXISTS sensitive_word (
      id TEXT PRIMARY KEY,
      pattern TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    )`)
        // D123 拒收负缓存：二分隔离定位到的肇因条目按指纹落库——下次整理不再重发、不再付费
        db.exec(`CREATE TABLE IF NOT EXISTS llm_reject_cache (
      fingerprint TEXT PRIMARY KEY,
      model TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )`)
        // D123 体检忽略：用户判定「不是敏感内容」的条目，体检不再列出（数据层，本期无列表 UI）
        db.exec(`CREATE TABLE IF NOT EXISTS sensitive_ignore (
      bookmark_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL
    )`)
    },
}

/**
 * v27（整理大类体系）：
 *  - organize_task.category_count：本次任务期望的顶层大类数量（5–15，0 = 未指定，按 prefs/默认 8）。
 *    整理预览的「大类数量」档位随任务持久化，重新预览时读同一个值。
 *  - 大类骨架本身落 prefs（organize_library_taxonomy），不加表：它是用户级偏好，不是任务数据。
 */
export const MIGRATION_V27_ORGANIZE_TAXONOMY: Migration = {
    version: 27,
    name: 'organize_taxonomy',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(organize_task)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'category_count')) {
            db.prepare('ALTER TABLE organize_task ADD COLUMN category_count INTEGER NOT NULL DEFAULT 0').run()
        }
    },
}

/**
 * v28（用户私有分类模型与自动学习，D129）：
 *  - classification_signal：只记录用户直接动作与用户接受的整理方案，模型预测不回写为标签。
 *  - classification_model：每用户最近几个轻量模型版本；active 指针由晋级/回退切换。
 *  - taxonomy_candidate：聚类候选，建目录仍必须人工确认。
 */
export const MIGRATION_V28_USER_CLASSIFICATION: Migration = {
    version: 28,
    name: 'user_classification_learning',
    up: db => {
        db.exec(`CREATE TABLE IF NOT EXISTS classification_signal (
      id TEXT PRIMARY KEY,
      bookmark_id TEXT NOT NULL REFERENCES bookmarks(id) ON DELETE CASCADE,
      from_folder_id TEXT,
      from_path TEXT,
      to_folder_id TEXT,
      to_path TEXT,
      kind TEXT NOT NULL,
      weight REAL NOT NULL,
      source TEXT NOT NULL,
      model_version INTEGER,
      created_at TEXT NOT NULL,
      reverted_at TEXT
    )`)
        db.exec(`CREATE INDEX IF NOT EXISTS idx_signal_bookmark ON classification_signal(bookmark_id, created_at DESC)`)
        db.exec(`CREATE INDEX IF NOT EXISTS idx_signal_target ON classification_signal(to_folder_id, created_at DESC)`)

        db.exec(`CREATE TABLE IF NOT EXISTS classification_model (
      version INTEGER PRIMARY KEY,
      feature_model TEXT NOT NULL,
      embedding_dim INTEGER NOT NULL,
      top_classes TEXT NOT NULL,
      weights TEXT NOT NULL,
      metrics TEXT NOT NULL,
      trained_at TEXT NOT NULL,
      sample_count INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 0
    )`)

        db.exec(`CREATE TABLE IF NOT EXISTS taxonomy_candidate (
      id TEXT PRIMARY KEY,
      parent_folder_id TEXT,
      label TEXT NOT NULL,
      sample_ids TEXT NOT NULL,
      count INTEGER NOT NULL,
      cohesion REAL NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`)
    },
}

/**
 * v29（D135 性能批索引）：
 *  - idx_bookmarks_page：主列表/磁贴排序键 (pinned DESC, added_at DESC, id)——此前全库只有
 *    idx_bookmarks_folder，每次分页全表扫描+排序；
 *  - idx_events_name：/analytics/summary 按事件名聚合（此前 11 个名字各发一条 COUNT 全表扫描）。
 */
export const MIGRATION_V29_PERF_INDEXES: Migration = {
    version: 29,
    name: 'perf_indexes',
    up: db => {
        db.exec('CREATE INDEX IF NOT EXISTS idx_bookmarks_page ON bookmarks(pinned DESC, added_at DESC, id)')
        db.exec('CREATE INDEX IF NOT EXISTS idx_events_name ON events(name)')
    },
}

/** D151：正式库的写入汇聚面；账号、凭据、设置和重导暂存表不受此闸影响。 */
export const BROWSER_REIMPORT_PROTECTED_TABLES = [
    'bookmarks',
    'folders',
    'material',
    'content_cache',
    'inbox_state',
    'material_conversion_candidate',
    'bookmark_identity',
    'folder_identity',
    'pending_browser_ops',
    'changes',
    'snapshot',
    'bookmark_embedding',
    'folder_prototype',
] as const

/**
 * v30（D151 浏览器重新导入统一流程）：
 *  - 独立任务/批次暂存，单账号一个活动槽；正式库只在备份后的最终事务中替换。
 *  - trigger 同时拦普通写者与重导完成后迟到的旧异步写者（持久 epoch）。
 *  - UDF 只读 ALS，活动任务和 epoch 由 trigger 查询，避免 SQLite UDF 重入当前连接。
 *  - 使用 ABORT 而非 ROLLBACK：调用方的 SAVEPOINT/事务仍负责完整回滚。
 */
export const MIGRATION_V30_BROWSER_REIMPORT: Migration = {
    version: 30,
    name: 'browser_reimport_staging_and_write_guard',
    up: db => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS browser_reimport_task (
        id TEXT PRIMARY KEY,
        client_key TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('all','bar','other')),
        state TEXT NOT NULL CHECK(state IN ('uploading','committing','completed','cancelled','failed','expired')),
        total INTEGER NOT NULL CHECK(total > 0),
        received INTEGER NOT NULL DEFAULT 0 CHECK(received >= 0 AND received <= total),
        before_json TEXT NOT NULL,
        revision TEXT NOT NULL,
        backup_file TEXT,
        backup_created_at TEXT,
        report_json TEXT,
        error_code TEXT,
        error_hint TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_reimport_active
        ON browser_reimport_task((1)) WHERE state IN ('uploading','committing');
      CREATE INDEX IF NOT EXISTS idx_browser_reimport_device
        ON browser_reimport_task(device_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS browser_reimport_batch (
        task_id TEXT NOT NULL REFERENCES browser_reimport_task(id) ON DELETE CASCADE,
        offset INTEGER NOT NULL CHECK(offset >= 0),
        payload TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        item_count INTEGER NOT NULL CHECK(item_count > 0),
        PRIMARY KEY(task_id, offset)
      );
      CREATE TABLE IF NOT EXISTS library_write_epoch (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        epoch INTEGER NOT NULL DEFAULT 0 CHECK(epoch >= 0)
      );
      INSERT OR IGNORE INTO library_write_epoch(singleton, epoch) VALUES (1, 0);
    `)
        const guard = `
          SELECT CASE
            WHEN mf_reimport_task() = '__schema__' THEN NULL
            WHEN EXISTS (
              SELECT 1 FROM browser_reimport_task
              WHERE (state = 'committing' OR (state = 'uploading' AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')))
                AND id != mf_reimport_task()
            ) THEN RAISE(ABORT, 'browser_reimport_active')
            WHEN mf_reimport_task() != '' AND NOT EXISTS (
              SELECT 1 FROM browser_reimport_task WHERE id = mf_reimport_task() AND state = 'committing'
            ) THEN RAISE(ABORT, 'library_write_stale')
            WHEN mf_library_epoch() IS NOT NULL
              AND mf_library_epoch() != (SELECT epoch FROM library_write_epoch WHERE singleton = 1)
              AND NOT EXISTS (
                SELECT 1 FROM browser_reimport_task WHERE id = mf_reimport_task() AND state = 'committing'
              ) THEN RAISE(ABORT, 'library_write_stale')
          END;
        `
        for (const table of BROWSER_REIMPORT_PROTECTED_TABLES) {
            for (const op of ['INSERT', 'UPDATE', 'DELETE'] as const) {
                db.exec(`CREATE TRIGGER IF NOT EXISTS guard_reimport_${table}_${op.toLowerCase()}
                  BEFORE ${op} ON ${table} BEGIN ${guard} END;`)
            }
        }
        // 长任务必须在创建时即拒绝，不能先开始模型/网络工作、最后写正式库才发现账号已上锁。
        for (const table of ['organize_task', 'organize_session', 'link_check_task']) {
            db.exec(`CREATE TRIGGER IF NOT EXISTS guard_reimport_${table}_insert
              BEFORE INSERT ON ${table} BEGIN ${guard} END;`)
        }
    },
}

/**
 * v31（D156 分类池膨胀治理）：
 *  - folders.synonym_checked_at：同义体检涓流的幂等标记（书签数显著变化允许重检）。
 *  - folder_merge_suggestion：合并建议清单。语义打分只用于排序与证据，合并永不自动执行。
 *    from/to 入库前归一为有序对（防双向重复行）；status: open | merged | dismissed | stale。
 */
export const MIGRATION_V31_FOLDER_SYNONYM: Migration = {
    version: 31,
    name: 'folder_synonym_suggestions',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(folders)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'synonym_checked_at')) {
            db.prepare('ALTER TABLE folders ADD COLUMN synonym_checked_at TEXT').run()
        }
        // 检时的书签数：书签数变化 ±50% 允许重检（PATROL_RECHECK_DELTA），结构显著变动后旧结论可能失效
        if (!cols.some(c => c.name === 'synonym_checked_count')) {
            db.prepare('ALTER TABLE folders ADD COLUMN synonym_checked_count INTEGER').run()
        }
        db.exec(`
      CREATE TABLE IF NOT EXISTS folder_merge_suggestion (
        id TEXT PRIMARY KEY,
        from_folder_id TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
        to_folder_id TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
        method TEXT NOT NULL,
        score REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        evidence TEXT,
        fail_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_folder_merge_pair
        ON folder_merge_suggestion(from_folder_id, to_folder_id) WHERE status IN ('open','dismissed');
      CREATE INDEX IF NOT EXISTS idx_folder_merge_status ON folder_merge_suggestion(status, score DESC);
    `)
    },
}

/**
 * v32（D156 补列）：folders.synonym_checked_count。
 * v31 开发期间被 tsx watch 中间态提前应用到真实实例（当时只含 checked_at 一列）；
 * 迁移只前进不回滚，补列以新版本号落地。新库（v31 完整形态）此列已存在，幂等跳过。
 */
export const MIGRATION_V32_FOLDER_SYNONYM_COUNT_COLUMN: Migration = {
    version: 32,
    name: 'folder_synonym_checked_count',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(folders)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'synonym_checked_count')) {
            db.prepare('ALTER TABLE folders ADD COLUMN synonym_checked_count INTEGER').run()
        }
    },
}

/**
 * v33（D162 正文提纯）：content_cache.l2_clean_text——AI 正文提纯的落库列。
 * 查看/导出渲染优先取提纯版（NULL = 未提纯，回退 l2_text 原文）；幂等加列（v32 同模式）。
 */
export const MIGRATION_V33_CONTENT_CLEAN_TEXT: Migration = {
    version: 33,
    name: 'content_clean_text',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(content_cache)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'l2_clean_text')) {
            db.prepare('ALTER TABLE content_cache ADD COLUMN l2_clean_text TEXT').run()
        }
    },
}

/**
 * v34（D164 导航站改版）：nav_site.visibility 残留列退役。
 * D23 后以 published 为公开位，visibility 恒写 'private' 且无读方（14-导航站.md §6⑪）；幂等删列（v32 同模式）。
 */
export const MIGRATION_V34_DROP_NAV_VISIBILITY: Migration = {
    version: 34,
    name: 'drop_nav_visibility',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(nav_site)').all() as Array<{ name: string }>
        if (cols.some(c => c.name === 'visibility')) {
            db.prepare('ALTER TABLE nav_site DROP COLUMN visibility').run()
        }
    },
}

/**
 * v35（D170 导航站公开范围反转）：nav_site.scope_mode + nav_site_excluded_folder。
 * D23 的范围层从「显式挑选目录」扩为两种模式——custom = 显式集合（存量站点，默认值保持原语义）；
 * all = 全部目录减去 nav_site_excluded_folder 记下的「不公开的目录」（收纳盒与「私人收藏」由读侧固定排除）。
 * 幂等加列 + 建表（v5 / v32 同模式）。
 */
export const MIGRATION_V35_NAV_SCOPE_MODE: Migration = {
    version: 35,
    name: 'nav_scope_mode',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(nav_site)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'scope_mode')) {
            db.prepare("ALTER TABLE nav_site ADD COLUMN scope_mode TEXT NOT NULL DEFAULT 'custom'").run()
        }
        db.exec(`
            CREATE TABLE IF NOT EXISTS nav_site_excluded_folder (
                slug TEXT NOT NULL, folder_id TEXT NOT NULL, PRIMARY KEY (slug, folder_id)
            );
        `)
    },
}

// D174：旧任务没有记录用户选择的批次，不能猜测为整次撤销。保留历史并允许重新发起。
export const MIGRATION_V36_UNDO_SCOPE: Migration = {
    version: 36,
    name: 'organize_undo_scope',
    up: db => {
        db.exec(`
            ALTER TABLE organize_task ADD COLUMN undo_scope TEXT;
            UPDATE organize_task SET undo_status = 'failed', revision = revision + 1
            WHERE undo_status IN ('pending','running');
        `)
    },
}

/**
 * v37（D175 统一检索）：快照正文索引台账。
 * 只存纯文本与状态，不存原始 HTML；存量回填由后台 enqueue + 涓流处理。
 */
export const MIGRATION_V37_SNAPSHOT_TEXT_INDEX: Migration = {
    version: 37,
    name: 'snapshot_text_index',
    up: db => {
        db.exec(`
            CREATE TABLE IF NOT EXISTS snapshot_text_index (
                snapshot_id TEXT PRIMARY KEY,
                bookmark_id TEXT NOT NULL,
                status TEXT NOT NULL,
                body_text TEXT,
                body_chars INTEGER NOT NULL DEFAULT 0,
                fail_reason TEXT,
                attempts INTEGER NOT NULL DEFAULT 0,
                source_size INTEGER,
                source_path TEXT,
                indexed_at TEXT,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_snapshot_text_status
                ON snapshot_text_index(status, updated_at);
            CREATE INDEX IF NOT EXISTS idx_snapshot_text_bookmark
                ON snapshot_text_index(bookmark_id);
        `)
    },
}

// D176 只清除失效的派生文本。原始文件及其清理台账仍由原生命周期管理。
export const MIGRATION_V38_SNAPSHOT_LIFETIME: Migration = {
    version: 38,
    name: 'snapshot_index_lifetime',
    up: db => {
        db.exec(`
            ALTER TABLE snapshot_text_index ADD COLUMN generation TEXT;
            UPDATE snapshot_text_index SET generation=hex(randomblob(16));
            DELETE FROM snapshot_text_index AS i WHERE NOT EXISTS (
                SELECT 1 FROM snapshot s JOIN bookmarks b ON b.id=s.bookmark_id
                WHERE s.id=i.snapshot_id AND s.bookmark_id=i.bookmark_id
                  AND s.path=i.source_path AND s.size=i.source_size AND b.is_private=0
                  AND NOT EXISTS (SELECT 1 FROM pending_snapshot_deletions d WHERE d.id=s.id)
            );
            UPDATE snapshot_text_index SET status='pending', attempts=0, fail_reason=NULL
              WHERE fail_reason='file_too_large_for_index' AND source_size<=20971520;
            CREATE TRIGGER drop_index_on_snapshot_delete AFTER DELETE ON snapshot BEGIN
              DELETE FROM snapshot_text_index WHERE snapshot_id=OLD.id;
            END;
            CREATE TRIGGER drop_index_on_snapshot_update AFTER UPDATE ON snapshot BEGIN
              DELETE FROM snapshot_text_index WHERE snapshot_id=OLD.id;
            END;
            CREATE TRIGGER drop_index_on_snapshot_replace AFTER INSERT ON snapshot BEGIN
              DELETE FROM snapshot_text_index WHERE snapshot_id=NEW.id;
            END;
            CREATE TRIGGER drop_index_on_pending_delete AFTER INSERT ON pending_snapshot_deletions BEGIN
              DELETE FROM snapshot_text_index WHERE snapshot_id=NEW.id;
            END;
            CREATE TRIGGER drop_index_on_bookmark_delete AFTER DELETE ON bookmarks BEGIN
              DELETE FROM snapshot_text_index WHERE bookmark_id=OLD.id;
            END;
            CREATE TRIGGER drop_index_on_private AFTER UPDATE OF is_private ON bookmarks WHEN NEW.is_private=1 BEGIN
              DELETE FROM snapshot_text_index WHERE bookmark_id=OLD.id;
            END;
        `)
    },
}

/** D192：AI 用量事件——token + 当时估价（微美元）；保留策略见 pruneRetention 最近 5000 条 */
export const MIGRATION_V39_AI_USAGE: Migration = {
    version: 39,
    name: 'ai_usage_event',
    up: db => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS ai_usage_event (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        purpose TEXT NOT NULL,
        kind TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd_micros INTEGER,
        price_source TEXT,
        usage_missing INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage_event(created_at);
      CREATE INDEX IF NOT EXISTS idx_ai_usage_model_created ON ai_usage_event(model, created_at);
    `)
    },
}

/** D193：用量事件记录高峰/空闲档 */
export const MIGRATION_V40_AI_USAGE_PRICE_BAND: Migration = {
    version: 40,
    name: 'ai_usage_price_band',
    up: db => {
        db.exec(`ALTER TABLE ai_usage_event ADD COLUMN price_band TEXT`)
    },
}

/**
 * D213：产品分析与使用反馈——版本化分析事件、短期关联键、搜索会话、按日使用事实、
 * 匿名公开站点击、失败计数、日汇总（13 个月）与成本来源输入。
 * 原始分析事件与旧 `events` 表隔离；业务关联键只留本用户库，不随导出/官方出口外发。
 */
export const MIGRATION_V41_ANALYTICS: Migration = {
    version: 41,
    name: 'analytics_product_usage',
    up: db => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS analytics_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        schema_version INTEGER NOT NULL,
        name TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        surface TEXT NOT NULL,
        app_version TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'client',
        props TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_analytics_event_name_time ON analytics_event(name, occurred_at);
      CREATE INDEX IF NOT EXISTS idx_analytics_event_time ON analytics_event(occurred_at);
      CREATE INDEX IF NOT EXISTS idx_analytics_event_received ON analytics_event(received_at);

      CREATE TABLE IF NOT EXISTS analytics_placement (
        id TEXT PRIMARY KEY,
        bookmark_id TEXT NOT NULL,
        folder_id TEXT NOT NULL,
        version_id TEXT,
        task_kind TEXT NOT NULL DEFAULT 'organize',
        source TEXT NOT NULL DEFAULT 'unknown',
        created_at TEXT NOT NULL,
        corrected_at TEXT,
        corrected_to_folder_id TEXT,
        correction_kind TEXT,
        truncated_at TEXT,
        truncated_reason TEXT,
        settled_at TEXT,
        corrected_24h INTEGER,
        corrected_7d INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_analytics_placement_bookmark ON analytics_placement(bookmark_id, corrected_at);
      CREATE INDEX IF NOT EXISTS idx_analytics_placement_created ON analytics_placement(created_at);

      CREATE TABLE IF NOT EXISTS analytics_search_session (
        session_id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL,
        ended_at TEXT,
        entry TEXT NOT NULL DEFAULT 'other',
        mode TEXT NOT NULL DEFAULT 'keyword',
        query_changes INTEGER NOT NULL DEFAULT 0,
        result_count_bucket TEXT NOT NULL DEFAULT '0',
        outcome TEXT,
        opened_at TEXT,
        first_open_rank_bucket TEXT,
        elapsed_ms INTEGER,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_analytics_search_started ON analytics_search_session(started_at);

      CREATE TABLE IF NOT EXISTS analytics_bookmark_open (
        bookmark_id TEXT NOT NULL,
        open_date TEXT NOT NULL,
        first_opened_at TEXT NOT NULL,
        last_opened_at TEXT NOT NULL,
        opens INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (bookmark_id, open_date)
      );
      CREATE INDEX IF NOT EXISTS idx_analytics_bookmark_open_date ON analytics_bookmark_open(open_date);

      CREATE TABLE IF NOT EXISTS analytics_anonymous_click (
        day TEXT PRIMARY KEY,
        clicks INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS analytics_failure_counter (
        kind TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        last_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS analytics_daily_rollup (
        day TEXT NOT NULL,
        category TEXT NOT NULL,
        dimension TEXT NOT NULL DEFAULT '{}',
        numerator REAL NOT NULL DEFAULT 0,
        denominator REAL NOT NULL DEFAULT 0,
        sample INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (day, category, dimension)
      );

      CREATE TABLE IF NOT EXISTS analytics_cost_input (
        month TEXT NOT NULL,
        category TEXT NOT NULL,
        source TEXT NOT NULL,
        amount_cny REAL NOT NULL,
        complete INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        PRIMARY KEY (month, category, source)
      );
    `)
        // D213：AI 用量账本补成本来源（official / byok / local / rule / unknown）
        const cols = db.prepare('PRAGMA table_info(ai_usage_event)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'cost_source')) {
            db.exec(`ALTER TABLE ai_usage_event ADD COLUMN cost_source TEXT NOT NULL DEFAULT 'unknown'`)
        }
    },
}



/**
 * D213 补强：AI 成本可归因到任务与去重处理条数、结果/重试/超时/拒绝/缓存/缺失统计，
 * 以及整理预览抽检最终评价（同一任务条目只保留最终 verdict）。
 */
export const MIGRATION_V42_ANALYTICS_COST_PREVIEW: Migration = {
    version: 42,
    name: 'analytics_ai_task_preview_rating',
    up: db => {
        const addColumn = (table: string, column: string, decl: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
        }
        addColumn('ai_usage_event', 'task_key', 'TEXT')
        addColumn('ai_usage_event', 'processed_items', 'INTEGER NOT NULL DEFAULT 0')
        addColumn('ai_usage_event', 'outcome', "TEXT NOT NULL DEFAULT 'success'")
        addColumn('ai_usage_event', 'attempt', 'INTEGER NOT NULL DEFAULT 1')
        addColumn('ai_usage_event', 'duration_ms', 'INTEGER')
        addColumn('ai_usage_event', 'first_organize', 'INTEGER NOT NULL DEFAULT 0')
        db.exec(`
      CREATE TABLE IF NOT EXISTS ai_task_item (
        task_key TEXT NOT NULL,
        item_key TEXT NOT NULL,
        purpose TEXT NOT NULL DEFAULT 'organize',
        first_organize INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_key, item_key)
      );
      CREATE INDEX IF NOT EXISTS idx_ai_task_item_created ON ai_task_item(created_at);
      CREATE TABLE IF NOT EXISTS analytics_preview_rating (
        task_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        verdict TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'unknown',
        confidence_band TEXT NOT NULL DEFAULT 'unknown',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (task_id, item_id)
      );
      CREATE INDEX IF NOT EXISTS idx_analytics_preview_updated ON analytics_preview_rating(updated_at);
    `)
    },
}

/**
 * D214：审计事件归属字段（范围/操作者/主体/实例）、云端权益缓存与 AI 预留对账台账。
 * 存量审计行无法可靠按用户名文本猜测归属，统一进入 restricted（受限审计），
 * 只有实例管理员（自建）与运营服务身份可读；普通用户只能看 subject = 本人的个人记录。
 * 存量数据卷未写 deployment_mode/instance_id：由启动层按自建固化身份。
 */
/**
 * D233：永久根不得留在库内。解除 browser_folder_id 0/1/2/3 的目录身份；
 * 根级永久标题目录把书签迁到同根「未整理」、子目录升到根级后删除空壳。不删书签。
 */
export const MIGRATION_V44_PERMANENT_BOOKMARK_ROOTS: Migration = {
    version: 44,
    name: 'permanent_bookmark_roots',
    up: db => {
        db.prepare(`DELETE FROM folder_identity WHERE browser_folder_id IN ('0','1','2','3')`).run()
        const tableExists = (name: string): boolean =>
            Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name))
        const folders = db
            .prepare(
                `SELECT id, name, root, is_system_inbox FROM folders
         WHERE parent_id IS NULL OR parent_id NOT IN (SELECT id FROM folders)`,
            )
            .all() as Array<{ id: string; name: string; root: string | null; is_system_inbox: number }>
        const ensureUntidy = (root: string): string => {
            const found = db
                .prepare(
                    `SELECT id FROM folders WHERE name = '未整理' AND IFNULL(root,'bar') = ?
             AND (parent_id IS NULL OR parent_id NOT IN (SELECT id FROM folders))
             ORDER BY sort LIMIT 1`,
                )
                .get(root) as { id: string } | undefined
            if (found) return found.id
            const id = randomUUID()
            db.prepare(
                `INSERT INTO folders (id, parent_id, name, sort, source, is_system_inbox, created_at, root, rev)
         VALUES (?, NULL, '未整理', 0, 'imported', 0, ?, ?, 0)`,
            ).run(id, new Date().toISOString(), root)
            return id
        }
        for (const folder of folders) {
            if (folder.is_system_inbox === 1) continue
            if (!isVirtualLibraryFolderName(folder.name)) continue
            const destRoot = classifyBookmarkRoot({ title: folder.name }) === 'other' ? 'other' : folder.root === 'other' ? 'other' : 'bar'
            const untidyId = ensureUntidy(destRoot)
            db.prepare(`UPDATE bookmarks SET folder_id = ? WHERE folder_id = ?`).run(untidyId, folder.id)
            db.prepare(`UPDATE folders SET parent_id = NULL, root = ? WHERE parent_id = ?`).run(destRoot, folder.id)
            db.prepare(`DELETE FROM folder_identity WHERE app_folder_id = ?`).run(folder.id)
            if (tableExists('nav_site_folder')) {
                db.prepare(`DELETE FROM nav_site_folder WHERE folder_id = ?`).run(folder.id)
            }
            if (tableExists('folder_prototype')) {
                db.prepare(`DELETE FROM folder_prototype WHERE folder_id = ?`).run(folder.id)
            }
            db.prepare(`DELETE FROM folders WHERE id = ?`).run(folder.id)
        }
    },
}

/**
 * D248：去掉疑似失效中间态。存量 suspect 里 HTTP 521 升为确认失效，其余恢复正常。
 */
export const MIGRATION_V45_CLEAR_SUSPECT_STATUS: Migration = {
    version: 45,
    name: 'clear_suspect_status',
    up: db => {
        db.prepare(
            `UPDATE bookmarks
       SET status = 'dead', suspect_streak = 0, last_fail_reason = 'HTTP 521 源站不可用'
       WHERE status = 'suspect' AND last_fail_reason LIKE 'HTTP 521%'`,
        ).run()
        db.prepare(
            `UPDATE bookmarks
       SET status = 'normal', suspect_streak = 0, last_fail_reason = NULL
       WHERE status = 'suspect'`,
        ).run()
    },
}

/**
 * D249：去掉目录 / 整库整理预览。存量待评估任务放弃，零变更；所选重新归类的待确认保留。
 */
export const MIGRATION_V46_DISCARD_LIBRARY_PREVIEW: Migration = {
    version: 46,
    name: 'discard_library_preview',
    up: db => {
        db.prepare(
            `UPDATE organize_task
       SET status = 'discarded', error = 'preview_removed', finished_at = ?, can_continue = 0,
           lease = NULL, lease_at = NULL
       WHERE status = 'review' AND scope != 'selection'`,
        ).run(new Date().toISOString())
    },
}

/**
 * 书签图标按站点缓存：同一 host 只抓一次，后台补扫回填缺图书签。
 * 存量 data URL 图标回填到站点表，远程地址留给补扫升级。
 */
/**
 * 登录会话绑定客户端标识。同一浏览器或插件再次登录时替换旧令牌，
 * 避免只签发不收回导致会话列表堆积。
 */
export const MIGRATION_V49_TOKEN_CLIENT: Migration = {
    version: 49,
    name: 'token_client_id',
    up: db => {
        const cols = db.prepare('PRAGMA table_info(tokens)').all() as Array<{ name: string }>
        if (!cols.some(c => c.name === 'client_id')) {
            db.exec('ALTER TABLE tokens ADD COLUMN client_id TEXT')
        }
        db.exec('CREATE INDEX IF NOT EXISTS idx_tokens_client ON tokens(user_id, client_id)')
    },
}

export const MIGRATION_V48_SITE_FAVICON: Migration = {
    version: 48,
    name: 'site_favicon_cache',
    up: db => {
        db.exec(`
      CREATE TABLE IF NOT EXISTS site_favicon (
        host TEXT PRIMARY KEY,
        favicon_url TEXT,
        fail_reason TEXT,
        fetched_at TEXT,
        next_attempt_at TEXT
      );
    `)
        const rows = db
            .prepare(
                `SELECT url_canonical, favicon_url FROM bookmarks
                 WHERE favicon_url LIKE 'data:image/%'`,
            )
            .all() as Array<{ url_canonical: string; favicon_url: string }>
        const insert = db.prepare(
            `INSERT INTO site_favicon (host, favicon_url, fail_reason, fetched_at, next_attempt_at)
             VALUES (?, ?, NULL, ?, NULL)
             ON CONFLICT(host) DO NOTHING`,
        )
        const ts = new Date().toISOString()
        for (const row of rows) {
            try {
                const parsed = new URL(row.url_canonical)
                if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
                const host = parsed.host.toLowerCase()
                if (!host) continue
                insert.run(host, row.favicon_url, ts)
            } catch {
                /* 坏网址跳过 */
            }
        }
    },
}

/**
 * D252：整理过程流、规划检查点、完整视野与结构方案落库。
 * 主题缓存指纹升级后旧行自然失效，本迁移不删缓存表。
 */
export const MIGRATION_V47_ORGANIZE_AGENT: Migration = {
    version: 47,
    name: 'organize_agent_vision_events',
    up: db => {
        const addColumn = (table: string, column: string, decl: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
        }
        addColumn('organize_task', 'checkpoint_json', 'TEXT')
        addColumn('organize_task', 'vision_json', 'TEXT')
        addColumn('organize_task', 'structure_json', 'TEXT')
        addColumn('organize_task', 'tree_fingerprint', 'TEXT')
        db.exec(`
      CREATE TABLE IF NOT EXISTS organize_task_event (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES organize_task(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        phase TEXT NOT NULL,
        message TEXT NOT NULL,
        bookmark_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(task_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_organize_task_event_task ON organize_task_event(task_id, seq);
    `)
    },
}

export const MIGRATION_V43_DEPLOYMENT_AUDIT_ENTITLEMENT: Migration = {
    version: 43,
    name: 'deployment_audit_entitlement',
    up: db => {
        const addColumn = (table: string, column: string, decl: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
        }
        addColumn('audit_log', 'scope', "TEXT NOT NULL DEFAULT 'restricted'")
        addColumn('audit_log', 'actor_user_id', 'TEXT')
        addColumn('audit_log', 'subject_user_id', 'TEXT')
        addColumn('audit_log', 'instance_id', 'TEXT')
        db.exec(`
      CREATE INDEX IF NOT EXISTS idx_audit_scope_subject_time
        ON audit_log(scope, subject_user_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_scope_time
        ON audit_log(scope, created_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS ops_entitlement_cache (
        user_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        valid_until TEXT NOT NULL,
        instance_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ops_ai_reservation (
        request_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        action TEXT NOT NULL,
        model TEXT NOT NULL,
        estimated_points INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ops_ai_reservation_status ON ops_ai_reservation(status, updated_at);
    `)
    },
}

/** 全部迁移按版本升序注册（只追加） */
export const MIGRATIONS: Migration[] = [
    BASELINE_MIGRATION,
    MIGRATION_V2_SOFT_ARCHIVE,
    MIGRATION_V3_IDENTITY,
    MIGRATION_V4_URL_KEYS,
    MIGRATION_V5_NAV_PUBLICATION,
    MIGRATION_V6_TOKEN_HARDENING,
    MIGRATION_V7_UNDO_AND_PURGE_LEDGER,
    MIGRATION_V8_PROTO_BASE,
    MIGRATION_V9_AUDIT_LOG,
    MIGRATION_V10_MATERIAL,
    MIGRATION_V11_MATERIAL_CATEGORY,
    MIGRATION_V12_MULTIUSER,
    MIGRATION_V13_SYSTEM_ADMIN,
    MIGRATION_V14_PLACEMENT_REVIEW,
    MIGRATION_V15_SYNC_PROTOCOL,
    MIGRATION_V16_FOLDER_REVISION,
    MIGRATION_V17_MATERIAL_CONVERT,
    MIGRATION_V18_ORGANIZE_TASK,
    MIGRATION_V19_MATERIAL_PAGE_VERDICT,
    MIGRATION_V20_EMBED_PROTOTYPE,
    MIGRATION_V21_MATERIAL_JUDGE_REASON,
    MIGRATION_V22_LINK_CHECK_TASK,
    MIGRATION_V23_ORGANIZE_TASK_SCOPE,
    MIGRATION_V24_ORGANIZE_TASK_PREVIEW,
    MIGRATION_V25_TOPIC_CACHE,
    MIGRATION_V26_SENSITIVE_GOVERNANCE,
    MIGRATION_V27_ORGANIZE_TAXONOMY,
    MIGRATION_V28_USER_CLASSIFICATION,
    MIGRATION_V29_PERF_INDEXES,
    MIGRATION_V30_BROWSER_REIMPORT,
    MIGRATION_V31_FOLDER_SYNONYM,
    MIGRATION_V32_FOLDER_SYNONYM_COUNT_COLUMN,
    MIGRATION_V33_CONTENT_CLEAN_TEXT,
    MIGRATION_V34_DROP_NAV_VISIBILITY,
    MIGRATION_V35_NAV_SCOPE_MODE,
    MIGRATION_V36_UNDO_SCOPE,
    MIGRATION_V37_SNAPSHOT_TEXT_INDEX,
    MIGRATION_V38_SNAPSHOT_LIFETIME,
    MIGRATION_V39_AI_USAGE,
    MIGRATION_V40_AI_USAGE_PRICE_BAND,
    MIGRATION_V41_ANALYTICS,
    MIGRATION_V42_ANALYTICS_COST_PREVIEW,
    MIGRATION_V43_DEPLOYMENT_AUDIT_ENTITLEMENT,
    MIGRATION_V44_PERMANENT_BOOKMARK_ROOTS,
    MIGRATION_V45_CLEAR_SUSPECT_STATUS,
    MIGRATION_V46_DISCARD_LIBRARY_PREVIEW,
    MIGRATION_V47_ORGANIZE_AGENT,
    MIGRATION_V48_SITE_FAVICON,
    MIGRATION_V49_TOKEN_CLIENT,
]

export function appliedVersions(db: DatabaseSync): Set<number> {
    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL
  )`)
    const rows = db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>
    return new Set(rows.map(r => r.version))
}

export interface MigrateResult {
    applied: Array<{ version: number; name: string }>
    fromVersion: number
    toVersion: number
    backupPath: string | null
}

/**
 * 执行迁移（带自动备份）。
 * - 首次（无 schema_migrations 记录但库文件已存在）：先备份再跑基线。
 * - 有待应用版本：备份 → 逐版本事务执行 → 记录。
 * - 任何一步失败：抛错且不留半套（单版本事务回滚）。
 */
export function migrateWithBackup(db: DatabaseSync, dataDir: string): MigrateResult {
    // 直接迁移的工具/测试连接也必须拥有 UDF；openDb 先注册的逻辑库 key 不会被覆盖。
    registerReimportGuard(db)
    mkdirSync(path.join(dataDir, 'backups'), { recursive: true })
    const current = appliedVersions(db)
    const pending = MIGRATIONS.filter(m => !current.has(m.version)).sort((a, b) => a.version - b.version)
    const dbFile = path.join(dataDir, 'my-favorites.db')
    const fromVersion = Math.max(0, ...current)

    if (pending.length === 0) {
        return { applied: [], fromVersion, toVersion: fromVersion, backupPath: null }
    }

    // 迁移前备份（WAL 活跃下一致性快照：VACUUM INTO 等效在线备份）
    let backupPath: string | null = null
    if (existsSync(dbFile)) {
        backupPath = backupDb(
            db,
            dbFile,
            path.join(dataDir, 'backups', `pre-migrate-v${pending[0]!.version}-${Date.now()}.db`),
        )
    }

    for (const m of pending) {
        db.exec('BEGIN')
        try {
            m.up(db)
            db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?,?,?)').run(
                m.version,
                m.name,
                new Date().toISOString(),
            )
            db.exec('COMMIT')
        } catch (err) {
            db.exec('ROLLBACK')
            // 失败时清理本次备份？保留——失败现场对排查有价值，且占用极小
            throw new Error(`migration v${m.version} (${m.name}) failed: ${String(err)}`)
        }
    }
    return {
        applied: pending.map(m => ({ version: m.version, name: m.name })),
        fromVersion,
        toVersion: Math.max(...pending.map(m => m.version)),
        backupPath,
    }
}

/**
 * SQLite 在线备份（WAL 安全）。
 * VACUUM INTO 在写事务级一致地导出整个库（含 WAL 中未 checkpoint 的内容），
 * 优于直接复制主文件（会丢 WAL / 撕裂）。兜底：checkpoint 后复制源文件。
 */
export function backupDb(db: DatabaseSync, sourceDbFile: string, targetPath: string): string {
    mkdirSync(path.dirname(targetPath), { recursive: true })
    try {
        db.prepare('VACUUM INTO ?').run(targetPath)
        return targetPath
    } catch {
        // 兜底：强制 checkpoint 落盘后复制主文件（VACUUM INTO 不可用时）
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        copyFileSync(sourceDbFile, targetPath)
        return targetPath
    }
}
