import type { Bookmark, LinkCheckReport, NavSite, NavSiteDetail, ProviderConfigRow, SystemUser, TokenRow, VersionRow } from '../api'

// D139：判定与常量收口 mock-mode（生产 bundle 可静态包含的最小模块）；本出口保留兼容内部消费方
export { MOCK_KEY, isMock } from '../mock-mode'

// ---------- 内存数据库 ----------
export interface MockVersion extends VersionRow {
    moves?: Array<{ id: string; from: string; to?: string }>
    /** 本批 AI 新建的目录（rollback 时已空则删——与服务端 deleteFolderIfEmpty 同口径） */
    createdFolders?: string[]
    /** D174：本批 moves 同时完成的私密状态变化，记录实际目标值。 */
    privateTarget?: 0 | 1
    /** D91：本批转资料条目（撤销=恢复书签） */
    convertIds?: string[]
}

/** D61 资料库条目（演示态）：正文/摘要不复制，读时从 bookmark.cache 派生。
 *  D91：materialized=1 表示书签已转资料（书签面隐藏，行操作可恢复） */
export interface MockMaterial {
    id: string
    bookmark_id: string
    type: 'article' | 'video' | 'image'
    category: string | null
    created_at: string
    signals: string[]
    textLen: number
    cover: boolean
    materialized?: 0 | 1
    /** D136：与真实服务端同口径——移出是软删（dismissed），可恢复 */
    status?: 'active' | 'dismissed'
    dismissed_at?: string
}

/** D91：mock 书签的转资料标记（Bookmark 类型外的演示字段） */
export type DemoBookmark = Bookmark & { materialized?: boolean }

export interface MockDb {
    seq: number
    folders: Array<{ id: string; name: string; parent_id: string | null; is_system_inbox: number }>
    bookmarks: Bookmark[]
    materials: MockMaterial[]
    versions: MockVersion[]
    sites: NavSite[]
    siteDetail: Record<string, NavSiteDetail>
    providers: ProviderConfigRow[]
    tokens: TokenRow[]
    /** D240：MCP 待确认删除清单（演示态） */
    mcpPendingDeletes: Array<{
        id: string
        kind: 'bookmark' | 'folder'
        target_id: string
        title: string
        url: string | null
        folder_path: string[]
        bookmark_count: number
        created_at: string
    }>
    registrationOpen: boolean
    users: SystemUser[]
    /** D28 整理通知方式（管理台侧演示态） */
    notifyStyle: 'toast' | 'silent'
    /** 原型 12 整理偏好规则（演示态） */
    organizeRules: string[]
    /** D101 转资料后书签处理策略（演示态） */
    materialBookmarkPolicy: 'remove' | 'keep'
    /** D120 已有目录优先（演示态；默认关 = 全新分类） */
    preferExistingDirs: boolean
    /** D125 顶层大类数量与已应用骨架（演示态） */
    organizeCategoryCount: number
    organizeTaxonomy: {
        version: number
        categories: Array<{ name: string; description: string }>
        appliedAt: string
    } | null
    learningEnabled: boolean
    learningSignals: Array<{
        id: string
        bookmark_id: string
        title: string
        from_name: string | null
        to_name: string | null
        kind: string
        weight: number
        source: string
        created_at: string
    }>
    learningCandidates: Array<{
        id: string
        label: string
        sample_ids: string
        count: number
        cohesion: number
        status: string
        created_at: string
        updated_at: string
    }>
    /** D156 目录合并建议（演示态；真实端由体检涓流产出、合并不自动执行） */
    folderSynonymSuggestions: Array<{
        id: string
        from_folder_id: string
        to_folder_id: string
        method: string
        score: number
        status: string
        evidence: string | null
        created_at: string
        updated_at: string
    }>
    privacy: string[]
    /** D123 用户词表 + 体检忽略（演示态） */
    sensitiveWords: string[]
    sensitiveIgnores: string[]
    webhooks: Array<{ id: string; url: string; events: string[]; enabled: boolean }>
    /** D58 操作审计日志（演示态） */
    audit: Array<{ id: number; kind: string; detail: string; source: string | null; created_at: string }>
    /** D213 个人分析授权（演示态默认关闭） */
    analyticsEnabled: boolean
    analyticsDataCleared: boolean
    lastLink: LinkCheckReport
}

/** D65 演示分类映射：按 URL/标题给 mock 材料配两级路径（模拟 AI 摘要顺带产出） */
export function mockCategory(b: { title: string; url_canonical: string }): string | null {
    const t = b.title + b.url_canonical
    if (/rust|react|tailwind|css|typescript|扩展|bilibili|youtube|vite/i.test(t)) return '技术开发/前端'
    if (/docker|postgresql|nginx|kubernetes|webpack|node|aspnet/i.test(t)) return '技术开发/后端'
    if (/cs 自学|mit 6|算法|课程/i.test(t)) return '学习教育/计算机'
    if (/笔记|写作|卡片/i.test(t)) return '学习教育/方法论'
    if (/中国色|配色|海天霞|dribbble|mobbin|figma/i.test(t)) return '创意设计/配色灵感'
    if (/周刊|科技爱好者/i.test(t)) return '技术开发/行业观察'
    return null
}

export const h = (n: number) => new Date(Date.now() - n * 3600_000).toISOString()

export const d = (n: number) => new Date(Date.now() - n * 86400_000).toISOString()

export function seed(): MockDb {
    /** cache 为 BookmarkDetail 的扩展字段：detail 路由回传，列表路由不影响 */
    const B = (
        id: string,
        folder_id: string,
        title: string,
        url: string,
        extra: Partial<Bookmark> & { summary?: string; tags?: string[]; fail?: string } = {},
    ): Bookmark => {
        const { summary, tags, fail, ...rest } = extra
        const base: Bookmark = {
            id,
            folder_id,
            url_raw: url,
            url_canonical: url,
            title,
            description: null,
            status: 'normal',
            favicon_url: null,
            added_at: d(3 + Math.floor(Math.random() * 200)),
            last_checked_at: h(30),
            pinned: 0,
            is_private: 0,
            ...rest,
        }
        if (summary || tags || fail) {
            Object.assign(base, {
                cache: {
                    l1_summary: summary ?? null,
                    l1_tags: tags,
                    lang: 'zh',
                    fetched_via: 'server-crawl',
                    fetched_at: h(26),
                    fail_reason: fail ?? null,
                },
            })
        }
        return base
    }

    const bookmarks: Bookmark[] = [
        // 收纳盒（@inbox）：6 条增量
        B('b-in1', 'f-inbox', 'Rust 1.82 发布说明', 'https://rust-lang.org/releases/1-82', {
            added_at: h(3),
            summary: 'Rust 1.82 带来了新的生命周期语法与不安全属性检查改进。',
            tags: ['rust', '发布说明'],
        }),
        B('b-in2', 'f-inbox', '用 AI 重做了一遍个人知识库', 'https://sspai.com/post/9handbook', { added_at: h(5) }),
        B('b-in3', 'f-inbox', 'CSS Anchor Positioning 一览', 'https://css-tricks.com/css-anchor-positioning', {
            added_at: h(9),
        }),
        B('b-in4', 'f-inbox', '这家面馆只开三小时', 'https://m.dianping.com/shop/angler-noodle', {
            added_at: h(26),
            is_private: 1,
        }),
        B('b-in5', 'f-inbox', 'TypeScript 泛型工具类型速查', 'https://typescript-toolkit.dev/cheatsheet', {
            added_at: h(31),
        }),
        B('b-in6', 'f-inbox', '2026 秋季新品发布会汇总', 'https://apple.com/events/fall-2026', { added_at: h(50) }),

        // 开发工具 / 前端 / 后端
        B('b-1', 'f-fe', 'React 官方文档', 'https://react.dev/learn', {
            summary: 'React 官方学习教程：组件、状态、数据流与 Hooks 的现代用法。',
            tags: ['react', '前端', '文档'],
            added_at: d(120),
        }),
        B('b-2', 'f-fe', 'Vite 7 迁移指南', 'https://vite.dev/guide/migration', {
            tags: ['vite', '构建'],
            added_at: d(90),
        }),
        B('b-3', 'f-fe', 'Tailwind CSS v4 官方文档', 'https://tailwindcss.com/docs', {
            summary: 'v4 的 CSS-first 配置与主题变量体系。',
            tags: ['css', 'tailwind'],
        }),
        B('b-4', 'f-fe', 'Tailwind CSS v4 文档（备用镜像）', 'https://tailwindcss.com/docs/', { added_at: d(10) }),
        B('b-5', 'f-fe', 'MDN Web 文档', 'https://developer.mozilla.org/zh-CN/', { tags: ['web', '参考'] }),
        B('b-6', 'f-fe', 'Can I Use', 'https://caniuse.com/', {}),
        B('b-7', 'f-be', 'Docker 官方文档', 'https://docs.docker.com/', { tags: ['docker', '运维'] }),
        B('b-8', 'f-be', 'PostgreSQL 17 发布说明', 'https://www.postgresql.org/docs/17/release', {
            fail: '403（反爬拦截）',
        }),
        B('b-9', 'f-be', 'Nginx 配置生成器', 'https://nginxconfig.io/', {}),
        B('b-10', 'f-be', 'Kubernetes 中文社区', 'https://kubernetes.org.cn/', {}),
        B('b-29', 'f-be', 'Docker Hub', 'https://hub.docker.com/', { tags: ['docker', '镜像'] }),
        B('b-30', 'f-be', 'Portainer 容器管理面板', 'https://portainer.io/', {}),
        B('b-11', 'f-dev', '阮一峰的科技爱好者周刊', 'https://www.ruanyifeng.com/blog/weekly', {
            summary: '每周记录值得分享的科技内容，读书、工具与行业观察。',
            tags: ['周刊'],
        }),
        B('b-12', 'f-dev', '深入 Node.js 事件循环（旧博客）', 'http://old-blog.example.com/node-event-loop', {
            status: 'dead',
            added_at: d(1500),
            fail: '连接超时',
        }),
        B('b-31', 'f-dev', 'AI 工具集导航', 'https://ai-tools.example.com/', { tags: ['AI', '导航'] }),

        // 设计灵感
        B('b-13', 'f-design', 'Dribbble', 'https://dribbble.com/', { tags: ['设计', '灵感'] }),
        B('b-14', 'f-design', 'Mobbin · 移动端设计模式库', 'https://mobbin.com/', {}),
        B('b-15', 'f-design', '中国色', 'http://zhongguose.com/', {
            summary: '中国传统色色谱，附 RGB/CMYK 值，适合找国风配色。',
            tags: ['配色', '国风'],
        }),
        B('b-16', 'f-design', 'Figma 学习手册', 'https://figma.com/resource-library/', {}),

        // 阅读清单
        B('b-17', 'f-read', 'Paul Graham Essays', 'https://paulgraham.com/articles', { tags: ['随笔'] }),
        B('b-18', 'f-read', '《卡片笔记写作法》读书笔记', 'https://sspai.com/post/card-notes', {
            summary: '以卡片盒笔记法为核心的实践总结：日常收集、每周回顾、长期沉淀。',
            tags: ['笔记', '读书'],
        }),
        B('b-19', 'f-read', '漫谈程序员的三种成长曲线', 'https://blog.example-curve.dev/growth', {
            status: 'dead',
            added_at: d(900),
            fail: 'HTTP 410 Gone',
        }),
        B('b-20', 'f-read', 'Hacker News', 'https://news.ycombinator.com/', { fail: '403（反爬拦截）' }),

        // 影音娱乐（含 D61 资料库演示样本：视频凭 URL 形态入库）
        B('b-21', 'f-media', '豆瓣电影 Top250', 'https://movie.douban.com/top250', { is_private: 1, added_at: d(700) }),
        B('b-22', 'f-media', 'B 站收藏夹：纪录片区', 'https://space.bilibili.com/favlist', {}),
        B(
            'b-v1',
            'f-media',
            '【中文字幕】从零构建一个浏览器扩展的完整过程',
            'https://www.bilibili.com/video/BV1demo01',
            { added_at: h(9) },
        ),
        B('b-v2', 'f-learn', 'MIT 6.006 Lecture 1: Algorithmic Thinking', 'https://www.youtube.com/watch?v=HgNb4rot', {
            added_at: d(2),
        }),
        B('b-img1', 'f-design', '中国传统色·海天霞（色谱参考图）', 'https://zhongguose.com/colors/haitianxia.png', {
            added_at: d(1),
        }),
        // D43 敏感旁路演示样本：合成域名（词表命中），不引用任何真实站点
        B('b-sens1', 'f-media', '敏感样例·命中站点甲', 'https://pornclips.example', { added_at: d(60) }),
        B('b-sens2', 'f-media', '敏感样例·命中站点乙', 'https://hd-xxx-video.example', { added_at: d(58) }),

        // 学习课程
        B('b-23', 'f-learn', 'MIT 6.006 算法导论', 'https://ocw.mit.edu/courses/6-006', { tags: ['算法', '课程'] }),
        B('b-24', 'f-learn', 'CS 自学指南', 'https://csdiy.wiki/', {
            summary: '汇总全世界优秀的计算机自学课程与学习路线。',
            tags: ['CS', '自学'],
        }),

        // 生活服务（含归档样例）
        B('b-25', 'f-life', '12306 购票', 'https://www.12306.cn/', { is_private: 1 }),
        B('b-26', 'f-life', '国家图书馆', 'http://www.nlc.cn/', { status: 'archived', added_at: d(2100) }),
        B('b-27', 'f-life', '2019 年前端工具盘点（过时）', 'https://medium.com/front-tools-2019', {
            status: 'archived',
            added_at: d(2400),
        }),
        B('b-28', 'f-dev', '老版 Webpack 4 教程', 'https://webpack-archive.example.com/v4', {
            status: 'dead',
            added_at: d(1300),
            fail: 'DNS 解析失败',
        }),
    ]

    const folders = [
        { id: 'f-inbox', name: '收纳盒', parent_id: null, is_system_inbox: 1 },
        { id: 'f-dev', name: '开发工具', parent_id: null, is_system_inbox: 0 },
        { id: 'f-fe', name: '前端', parent_id: 'f-dev', is_system_inbox: 0 },
        { id: 'f-be', name: '后端与运维', parent_id: 'f-dev', is_system_inbox: 0 },
        { id: 'f-design', name: '设计灵感', parent_id: null, is_system_inbox: 0 },
        { id: 'f-read', name: '阅读清单', parent_id: null, is_system_inbox: 0 },
        { id: 'f-media', name: '影音娱乐', parent_id: null, is_system_inbox: 0 },
        { id: 'f-learn', name: '学习课程', parent_id: null, is_system_inbox: 0 },
        { id: 'f-life', name: '生活服务', parent_id: null, is_system_inbox: 0 },
        // D156：一对同义目录（浏览器直建形态——空白差异），配一条已体检的建议，演示真实 patrol 产出后的状态
        { id: 'f-read2', name: '阅读清单 ', parent_id: null, is_system_inbox: 0 },
    ]

    const dead = bookmarks.filter(b => b.status === 'dead')
    const suspect = bookmarks.filter(
        b =>
            b.status === 'normal' &&
            (b as Bookmark & { cache?: { fail_reason?: string } }).cache?.fail_reason?.startsWith('403'),
    )

    const lastLink: LinkCheckReport = {
        id: 'rpt-link-seed',
        created_at: h(40),
        findings: {
            checked: bookmarks.filter(b => b.status !== 'archived').length,
            dead: dead.length,
            suspect: suspect.length,
            normal: bookmarks.filter(b => b.status !== 'archived').length - dead.length - suspect.length,
            results: [
                ...dead.map(b => ({
                    id: b.id,
                    url: b.url_canonical,
                    title: b.title,
                    verdict: 'dead' as const,
                    detail: cacheFail(b) ?? '探测失败',
                })),
                ...suspect.map(b => ({
                    id: b.id,
                    url: b.url_canonical,
                    title: b.title,
                    verdict: 'suspect' as const,
                    detail: cacheFail(b) ?? '403（反爬拦截）',
                })),
            ],
        },
    }
    const versions: MockVersion[] = [
        {
            id: 'ver-d91-convert',
            session_id: null,
            kind: '收纳盒自动归位',
            label: 'material_convert',
            reverted: 0,
            created_at: h(1),
            actionCount: 1,
            moves: [],
            convertIds: ['b-v1'],
        },
        {
            id: 'ver-a1b2c3d4',
            session_id: null,
            kind: '收纳盒自动归位',
            reverted: 0,
            created_at: h(2),
            actionCount: 3,
            moves: [],
        },
        {
            id: 'ver-e5f6a7b8',
            session_id: null,
            kind: '「开发工具」重分类',
            reverted: 0,
            created_at: d(1),
            actionCount: 12,
            moves: [],
        },
        {
            id: 'ver-c9d0e1f2',
            session_id: null,
            kind: '合并重复',
            reverted: 1,
            created_at: d(3),
            actionCount: 1,
            moves: [],
        },
    ]

    // D91：一条已转资料的视频（书签面隐藏，资料页可恢复）——模拟收纳盒自动分流
    const convertedVideo = bookmarks.find(b => b.id === 'b-v1')
    if (convertedVideo) (convertedVideo as DemoBookmark).materialized = true

    // D61 资料库演示：文章须已存全文（summary 即有内容），视频/图片凭 URL 形态入库
    const materials: MockMaterial[] = bookmarks
        .filter(b => {
            const c = (b as Bookmark & { cache?: { l1_summary?: string } }).cache
            if (b.is_private === 1 || b.status === 'dead' || b.status === 'archived') return false
            if (/\.(jpe?g|png|webp|gif)(\?|#|$)/i.test(new URL(b.url_canonical).pathname)) return true
            if (/bilibili\.com\/video|youtube\.com\/watch|youtu\.be\/|b23\.tv/i.test(b.url_canonical)) return true
            return Boolean(c?.l1_summary)
        })
        .map(b => {
            let type: MockMaterial['type'] = 'article'
            const signals = []
            const path = new URL(b.url_canonical).pathname
            if (/\.(jpe?g|png|webp|gif)(\?|#|$)/i.test(path)) {
                type = 'image'
                signals.push('图片直链')
            } else if (/bilibili\.com\/video|youtube\.com\/watch|youtu\.be\/|b23\.tv/i.test(b.url_canonical)) {
                type = 'video'
                signals.push(b.url_canonical.includes('bilibili') ? '哔哩哔哩' : 'YouTube')
            }
            const summary = (b as Bookmark & { cache?: { l1_summary?: string } }).cache?.l1_summary ?? ''
            return {
                id: `mat-${b.id}`,
                bookmark_id: b.id,
                type,
                category: mockCategory(b),
                created_at: b.added_at,
                signals,
                textLen: summary ? 1800 + (b.id.length % 7) * 260 : 0,
                cover: type !== 'article',
                materialized: (b as DemoBookmark).materialized ? 1 : 0,
            }
        })

    return {
        seq: 100,
        folders,
        bookmarks,
        materials,
        versions,
        sites: [{ slug: 'x7k2pq9m', title: '我的导航站', template: 'grid', published: 1, revision: 3 }],
        siteDetail: {
            x7k2pq9m: {
                slug: 'x7k2pq9m',
                title: '我的导航站',
                template: 'grid',
                published: 1,
                revision: 3,
                hasPassword: false,
                scope: { mode: 'custom', folderIds: ['f-dev', 'f-design'] },
                itemCount: 16,
            },
        },
        providers: [
            {
                id: 'prov-1',
                provider_id: 'deepseek',
                base_url: 'https://api.deepseek.com/v1',
                api_key: '********',
                has_key: true,
                purpose_models: { organize: 'deepseek-chat', summarize: 'deepseek-chat' },
                enabled: 1,
                created_at: d(6),
            },
        ],
        tokens: [
            {
                token_id: 'tok-9f8e7d6c',
                label: '本机 Chrome 扩展',
                created_at: d(17),
                expires_at: null,
                revoked_at: null,
                last_used_at: h(1),
            },
            {
                token_id: 'tok-1a2b3c4d',
                label: 'web-admin',
                created_at: d(9),
                expires_at: null,
                revoked_at: null,
                last_used_at: h(4),
            },
        ],
        mcpPendingDeletes: [
            {
                id: 'mcp-del-1',
                kind: 'bookmark',
                target_id: 'b-6',
                title: 'Can I Use',
                url: 'https://caniuse.com/',
                folder_path: ['开发工具', '前端'],
                bookmark_count: 1,
                created_at: h(2),
            },
            {
                id: 'mcp-del-2',
                kind: 'folder',
                target_id: 'f-design',
                title: '设计灵感',
                url: null,
                folder_path: ['设计灵感'],
                bookmark_count: 5,
                created_at: h(5),
            },
        ],
        registrationOpen: true,
        users: [
            {
                id: 'self',
                username: 'demo',
                display_name: '演示管理员',
                role: 'admin',
                disabled_at: null,
                created_at: d(30),
            },
            {
                id: 'u-family',
                username: 'family',
                display_name: '家庭成员',
                role: 'user',
                disabled_at: null,
                created_at: d(12),
            },
            {
                id: 'u-paused',
                username: 'paused',
                display_name: null,
                role: 'user',
                disabled_at: d(2),
                created_at: d(20),
            },
        ],
        notifyStyle: 'toast',
        organizeRules: ['编程教程优先归入「开发学习」'],
        materialBookmarkPolicy: 'remove',
        preferExistingDirs: false,
        organizeCategoryCount: 8,
        organizeTaxonomy: null,
        learningEnabled: true,
        learningSignals: [
            {
                id: 'ls-1',
                bookmark_id: 'b-dev-1',
                title: 'TypeScript 手册',
                from_name: '开发',
                to_name: '前端',
                kind: 'move',
                weight: 1,
                source: 'web',
                created_at: h(2),
            },
            {
                id: 'ls-2',
                bookmark_id: 'b-tool-1',
                title: 'Excalidraw',
                from_name: '工具',
                to_name: '设计',
                kind: 'batch_move',
                weight: 1,
                source: 'web',
                created_at: h(8),
            },
        ],
        learningCandidates: [
            {
                id: 'lc-1',
                label: '卫星遥感',
                sample_ids: JSON.stringify(['b-1', 'b-2', 'b-3', 'b-4', 'b-5', 'b-6', 'b-7', 'b-8']),
                count: 8,
                cohesion: 0.81,
                status: 'pending',
                created_at: d(1),
                updated_at: d(1),
            },
        ],
        // D156：预置一组「名称归一相同」的真同义示例（演示真实端体检产出形态；合并仍需用户点击）
        folderSynonymSuggestions: [
            {
                id: 'fs-1',
                from_folder_id: 'f-read',
                to_folder_id: 'f-read2',
                method: 'name',
                score: 1,
                status: 'open',
                evidence: JSON.stringify({ nameEqual: true, nameSimilarity: 1, hostOverlap: null }),
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
            },
        ],
        privacy: ['*.12306.cn', '*.alipay.com', '*.icbc.com.cn', '*.gov.cn', '*.dianping.com', '*.bank-of-china.com'],
        sensitiveWords: [],
        sensitiveIgnores: [],
        webhooks: [{ id: 'wh-1', url: 'https://hooks.example.com/mf', events: ['bookmark.added'], enabled: true }],
        audit: [
            {
                id: 10,
                kind: 'system.registration_changed',
                detail: '关闭公开注册',
                source: '192.168.1.8',
                created_at: h(0.5),
            },
            { id: 9, kind: 'auth.login', detail: '登录成功（web-admin）', source: '192.168.1.8', created_at: h(1) },
            { id: 8, kind: 'settings.changed', detail: '更新偏好：通知方式', source: '192.168.1.8', created_at: h(3) },
            {
                id: 7,
                kind: 'nav.published',
                detail: '发布导航站 /s/k7x2m9（公开 12 项）',
                source: '192.168.1.8',
                created_at: h(6),
            },
            {
                id: 6,
                kind: 'provider.saved',
                detail: '保存 AI 供应商配置：deepseek',
                source: '192.168.1.8',
                created_at: h(26),
            },
            {
                id: 5,
                kind: 'auth.failed',
                detail: '登录失败：密码错误（admin）',
                source: '203.0.113.44',
                created_at: h(31),
            },
            {
                id: 4,
                kind: 'auth.failed',
                detail: '登录失败：密码错误（admin）',
                source: '203.0.113.44',
                created_at: h(31),
            },
            { id: 3, kind: 'auth.rate_limited', detail: '登录被限速', source: '203.0.113.44', created_at: h(31) },
            {
                id: 2,
                kind: 'token.revoked',
                detail: '退出登录（撤销当前令牌）',
                source: '192.168.1.8',
                created_at: d(2),
            },
            {
                id: 1,
                kind: 'setup.done',
                detail: '管理员密码初始化完成（引导凭据已失效）',
                source: '192.168.1.8',
                created_at: d(17),
            },
        ],
        analyticsEnabled: false,
        analyticsDataCleared: false,
        lastLink,
    }
}

/** 演示模式图标：域名哈希定色 + 首字母 SVG（离线可复现，模拟真实 favicon 的观感） */
export function demoFavicon(host: string): string {
    let h = 0
    for (const ch of host) h = (h * 31 + ch.charCodeAt(0)) >>> 0
    const letter = (host[0] ?? '?').toUpperCase()
    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
        `<rect width="32" height="32" rx="7" fill="hsl(${h % 360} 55% 50%)"/>` +
        `<text x="16" y="22" font-family="system-ui,sans-serif" font-size="16" font-weight="700" fill="#fff" text-anchor="middle">${letter}</text></svg>`
    return `data:image/svg+xml,${encodeURIComponent(svg)}`
}

export function cacheFail(b: Bookmark): string | undefined {
    return (b as Bookmark & { cache?: { fail_reason?: string | null } }).cache?.fail_reason ?? undefined
}

// globalThis 单例：HMR / 路由切换不丢；数据结构变更时升版本自动重播种
export const DB_VERSION = 7

export const g = globalThis as typeof globalThis & { __mfMockDb?: MockDb; __mfMockDbV?: number }

export const db: MockDb = (() => {
    if (g.__mfMockDb && g.__mfMockDbV === DB_VERSION) return g.__mfMockDb
    const fresh = seed()
    g.__mfMockDb = fresh
    g.__mfMockDbV = DB_VERSION
    return fresh
})()

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

export const nid = (p: string) => `${p}-${(db.seq++).toString(36)}`

export const now = () => new Date().toISOString()

// ---------- 请求路由 ----------
export interface MockCtx {
    query: URLSearchParams
    body?: unknown
    html?: string
    /** D43：api 层透传请求头——X-MF-Private 与服务端边界同语义（缺省不显示私密） */
    headers?: Record<string, string>
}
