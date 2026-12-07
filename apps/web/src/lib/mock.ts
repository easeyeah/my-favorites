/**
 * 演示模式 mock 后端：URL 带 ?mock 进入（或 VITE_MOCK=1），?nomock 退出。
 * 在 api.ts 网络层统一拦截——页面代码与服务端数据契约完全不变，无服务端也能跑通全部界面。
 * 内存数据库挂 globalThis（HMR/路由切换不丢状态）；增删改都真实生效（移动/回滚/发布/整理会话）。
 */
import type {
    Bookmark,
    DupSuggestion,
    DupView,
    FolderTreeNode,
    HealthReport,
    LinkCheckReport,
    LinkCheckStatus,
    LinkCheckTaskView,
    MaterialDetail,
    MaterialRow,
    NavSite,
    NavSiteDetail,
    ProviderConfigRow,
    Stats,
    SystemUser,
    TokenRow,
    VersionRow,
} from './api'
import {
    auditSensitiveCandidate,
    isSensitiveHost,
    normalizeSensitiveWord,
    PRIVATE_FOLDER_NAME,
    SEMANTIC_MARGIN_THRESHOLD,
    SEMANTIC_MIN_SIM,
    SENSITIVE_BUILTIN_COUNT,
    sortFoldersByName,
} from '@mf/shared'
import { mockOrganizeTask } from './mock-organize-task'

const MOCK_KEY = 'mf-mock-demo'

export function isMock(): boolean {
    if (typeof location === 'undefined') return false
    const qs = new URLSearchParams(location.search)
    if (qs.has('mock')) {
        localStorage.setItem(MOCK_KEY, '1')
        return true
    }
    if (qs.has('nomock')) {
        localStorage.removeItem(MOCK_KEY)
        return false
    }
    return (
        localStorage.getItem(MOCK_KEY) === '1' ||
        (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_MOCK === '1'
    )
}

// ---------- 内存数据库 ----------

interface MockVersion extends VersionRow {
    moves?: Array<{ id: string; from: string }>
    /** 本批 AI 新建的目录（rollback 时已空则删——与服务端 deleteFolderIfEmpty 同口径） */
    createdFolders?: string[]
    /** D43：本批标私密的条目（撤销时还原 is_private=0，与服务端 markPrivate 逆放同口径） */
    unmarkPrivate?: string[]
    /** D91：本批转资料条目（撤销=恢复书签） */
    convertIds?: string[]
}

/** D61 资料库条目（演示态）：正文/摘要不复制，读时从 bookmark.cache 派生。
 *  D91：materialized=1 表示书签已转资料（书签面隐藏，行操作可恢复） */
interface MockMaterial {
    id: string
    bookmark_id: string
    type: 'article' | 'video' | 'image'
    category: string | null
    created_at: string
    signals: string[]
    textLen: number
    cover: boolean
    materialized?: 0 | 1
}

/** D91：mock 书签的转资料标记（Bookmark 类型外的演示字段） */
type DemoBookmark = Bookmark & { materialized?: boolean }

/** D65 演示分类映射：按 URL/标题给 mock 材料配两级路径（模拟 AI 摘要顺带产出） */
function mockCategory(b: { title: string; url_canonical: string }): string | null {
    const t = b.title + b.url_canonical
    if (/rust|react|tailwind|css|typescript|扩展|bilibili|youtube|vite/i.test(t)) return '技术开发/前端'
    if (/docker|postgresql|nginx|kubernetes|webpack|node|aspnet/i.test(t)) return '技术开发/后端'
    if (/cs 自学|mit 6|算法|课程/i.test(t)) return '学习教育/计算机'
    if (/笔记|写作|卡片/i.test(t)) return '学习教育/方法论'
    if (/中国色|配色|海天霞|dribbble|mobbin|figma/i.test(t)) return '创意设计/配色灵感'
    if (/周刊|科技爱好者/i.test(t)) return '技术开发/行业观察'
    return null
}

interface MockDb {
    seq: number
    folders: Array<{ id: string; name: string; parent_id: string | null; is_system_inbox: number }>
    bookmarks: Bookmark[]
    materials: MockMaterial[]
    versions: MockVersion[]
    sites: NavSite[]
    siteDetail: Record<string, NavSiteDetail>
    providers: ProviderConfigRow[]
    tokens: TokenRow[]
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
    privacy: string[]
    /** D123 用户词表 + 体检忽略（演示态） */
    sensitiveWords: string[]
    sensitiveIgnores: string[]
    webhooks: Array<{ id: string; url: string; events: string[]; enabled: boolean }>
    /** D58 操作审计日志（演示态） */
    audit: Array<{ id: number; kind: string; detail: string; source: string | null; created_at: string }>
    lastLink: LinkCheckReport
}

const h = (n: number) => new Date(Date.now() - n * 3600_000).toISOString()
const d = (n: number) => new Date(Date.now() - n * 86400_000).toISOString()

function seed(): MockDb {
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
                scope: { folderIds: ['f-dev', 'f-design'] },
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
        organizeRules: ['同一文档的多个版本共存时不合并'],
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
        lastLink,
    }
}

/** 演示模式图标：域名哈希定色 + 首字母 SVG（离线可复现，模拟真实 favicon 的观感） */
function demoFavicon(host: string): string {
    let h = 0
    for (const ch of host) h = (h * 31 + ch.charCodeAt(0)) >>> 0
    const letter = (host[0] ?? '?').toUpperCase()
    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
        `<rect width="32" height="32" rx="7" fill="hsl(${h % 360} 55% 50%)"/>` +
        `<text x="16" y="22" font-family="system-ui,sans-serif" font-size="16" font-weight="700" fill="#fff" text-anchor="middle">${letter}</text></svg>`
    return `data:image/svg+xml,${encodeURIComponent(svg)}`
}

function cacheFail(b: Bookmark): string | undefined {
    return (b as Bookmark & { cache?: { fail_reason?: string | null } }).cache?.fail_reason ?? undefined
}

// globalThis 单例：HMR / 路由切换不丢；数据结构变更时升版本自动重播种
const DB_VERSION = 7
const g = globalThis as typeof globalThis & { __mfMockDb?: MockDb; __mfMockDbV?: number }
const db: MockDb = (() => {
    if (g.__mfMockDb && g.__mfMockDbV === DB_VERSION) return g.__mfMockDb
    const fresh = seed()
    g.__mfMockDb = fresh
    g.__mfMockDbV = DB_VERSION
    return fresh
})()

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const nid = (p: string) => `${p}-${(db.seq++).toString(36)}`
const now = () => new Date().toISOString()

/** 网络层拦截时统一加一点拟真延迟，骨架屏/转场可见 */
export async function mockRequestAsync(method: string, rawPath: string, ctx: MockCtx): Promise<unknown> {
    await sleep(140 + Math.random() * 240)
    const data = mockRequest(method, rawPath, ctx)
    // D82：演示态与真实 SSE 同口径——写操作生效后派发模拟门铃，已打开的页面实时校准。
    // 事件名与 lib/events.ts 的 MOCK_CHANGE_EVENT 一致（不反向 import，避免 mock↔events 循环）
    if (method !== 'GET' && data !== undefined && typeof window !== 'undefined') {
        window.dispatchEvent(new Event('mf:mock-change'))
    }
    return data
}

/** D82 演示/自检用：模拟「浏览器侧外部变更」（真实链路是扩展同步 → 服务端 → SSE）。
 *  仅 ?mock 生效；直接改内存库后门铃通知页面，用于验证编辑冲突/删除失效等交互。 */
export function installMockSimulator(): void {
    if (typeof window === 'undefined' || !isMock()) return
    ;(window as unknown as Record<string, unknown>).__mfMockSimulate = {
        emit: () => window.dispatchEvent(new Event('mf:mock-change')),
        deleteBookmark: (id: string) => {
            const i = db.bookmarks.findIndex(b => b.id === id)
            if (i >= 0) db.bookmarks.splice(i, 1)
            window.dispatchEvent(new Event('mf:mock-change'))
        },
        renameBookmark: (id: string, title: string) => {
            const b = db.bookmarks.find(x => x.id === id)
            if (b) b.title = title
            window.dispatchEvent(new Event('mf:mock-change'))
        },
        deleteFolder: (id: string) => {
            const ids = new Set<string>([id])
            let grew = true
            while (grew) {
                grew = false
                for (const f of db.folders) {
                    if (f.parent_id && ids.has(f.parent_id) && !ids.has(f.id)) {
                        ids.add(f.id)
                        grew = true
                    }
                }
            }
            db.folders = db.folders.filter(f => !ids.has(f.id))
            db.bookmarks = db.bookmarks.filter(b => !ids.has(b.folder_id))
            window.dispatchEvent(new Event('mf:mock-change'))
        },
    }
}

// ---------- 派生数据 ----------

// D111：与服务端 listFolders 同序（目录名本地化自然序）——演示态的目录树就是真实实例会呈现的顺序
function folderTree(): FolderTreeNode[] {
    return sortFoldersByName(db.folders).map(f => {
        const own = db.bookmarks.filter(b => b.folder_id === f.id && !(b as DemoBookmark).materialized).length
        // 子树 totalCount：父目录聚拢全部后代
        const ids = new Set<string>([f.id])
        let grew = true
        while (grew) {
            grew = false
            for (const x of db.folders) {
                if (x.parent_id && ids.has(x.parent_id) && !ids.has(x.id)) {
                    ids.add(x.id)
                    grew = true
                }
            }
        }
        return {
            ...f,
            directCount: own,
            totalCount: db.bookmarks.filter(b => ids.has(b.folder_id) && !(b as DemoBookmark).materialized).length,
        }
    })
}

function buildLinkReport(): LinkCheckReport {
    const dead = db.bookmarks.filter(b => b.status === 'dead')
    const suspect = db.bookmarks.filter(b => b.status === 'normal' && cacheFail(b)?.startsWith('403'))
    const checked = db.bookmarks.filter(b => b.status !== 'archived').length
    return {
        id: nid('rpt'),
        created_at: now(),
        findings: {
            checked,
            dead: dead.length,
            suspect: suspect.length,
            normal: checked - dead.length - suspect.length,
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
}

// ---------- 规则引擎式的收纳盒 / 整理建议 ----------

const MOVE_RULES: Array<[RegExp, string]> = [
    [/rust|typescript|css|react|vue|node|前端|docker|k8s|nginx|postgres|算法|程序/i, 'f-dev'],
    [/设计|配色|figma|dribbble|ui/i, 'f-design'],
    [/读书|笔记|essay|周刊|程序员/i, 'f-read'],
    [/电影|豆瓣|bilibili|b 站|剧|影/i, 'f-media'],
    [/课程|教程|学习|指南|速查|cheatsheet/i, 'f-learn'],
    [/面馆|探店|购票|发布会|生活/i, 'f-life'],
]

function suggestFolder(b: Bookmark): string {
    for (const [re, fid] of MOVE_RULES) if (re.test(b.title) || re.test(b.url_canonical)) return fid
    return 'f-read'
}

const fname = (id: string): string => db.folders.find(f => f.id === id)?.name ?? id

function applyMoves(
    items: Array<{ id: string; to: string }>,
    kind: string,
    createdFolders: string[] = [],
): MockVersion {
    const moves = items.map(({ id, to }) => {
        const b = db.bookmarks.find(x => x.id === id)!
        const from = b.folder_id
        b.folder_id = to
        return { id, from }
    })
    const v: MockVersion = {
        id: nid('ver'),
        session_id: null,
        kind,
        reverted: 0,
        created_at: now(),
        actionCount: moves.length,
        moves,
        createdFolders,
    }
    db.versions.unshift(v)
    return v
}

function addVersion(kind: string, actionCount: number): void {
    db.versions.unshift({
        id: nid('ver'),
        session_id: null,
        kind,
        reverted: 0,
        created_at: now(),
        actionCount,
        moves: [],
    })
}

/**
 * 重复书签建议（演示态）：每次调用按当前书签现算——与服务端 GET /maintenance/duplicates 同语义（D109）。
 * 此前这里是「合并后手动重建的快照」，恰好掩盖了真实服务端快照永不更新的缺陷。
 * 保留方 = 收藏最早的一条（同刻按 id 决胜），与服务端规则一致。
 */
function dupSuggestions(): DupView['suggestions'] {
    const byKey = new Map<string, string[]>()
    for (const b of db.bookmarks) {
        const key = b.url_canonical.replace(/\/$/, '').toLowerCase()
        byKey.set(key, [...(byKey.get(key) ?? []), b.id])
    }
    const groups: DupSuggestion[] = []
    for (const ids of byKey.values()) {
        if (ids.length < 2) continue
        const sorted = ids
            .map(id => db.bookmarks.find(b => b.id === id)!)
            .sort((a, b) => a.added_at.localeCompare(b.added_at) || a.id.localeCompare(b.id))
        const keep = sorted[0]!
        groups.push({
            keep: keep.id,
            title: keep.title,
            dupes: sorted.slice(1).map(b => b.id),
            items: sorted.map(b => ({
                id: b.id,
                title: b.title,
                url: b.url_canonical,
                added_at: b.added_at,
                isKeep: b.id === keep.id,
            })),
        })
    }
    return groups
}

// ---------- 请求路由 ----------

export interface MockCtx {
    query: URLSearchParams
    body?: unknown
    html?: string
    /** D43：api 层透传请求头——X-MF-Private 与服务端边界同语义（缺省不显示私密） */
    headers?: Record<string, string>
}

const privateVisibleIn = (ctx: MockCtx): boolean =>
    Object.entries(ctx.headers ?? {}).some(([k, v]) => k.toLowerCase() === 'x-mf-private' && v === '1')

const subtreeIds = (folderId: string): Set<string> => {
    const ids = new Set<string>([folderId])
    let grew = true
    while (grew) {
        grew = false
        for (const f of db.folders) {
            if (f.parent_id && ids.has(f.parent_id) && !ids.has(f.id)) {
                ids.add(f.id)
                grew = true
            }
        }
    }
    return ids
}

/** 返回 undefined = 路由未命中（调用方按 404 处理） */
export function mockRequest(method: string, rawPath: string, ctx: MockCtx): unknown {
    const path = rawPath.replace(/^\/api\/v1/, '').split('?')[0] ?? ''
    const seg = path.split('/').filter(Boolean)

    // D92 目录整理任务（含版本历史里撤销任务批次）：数据与 ID 生成经 env 注入，避免循环引用
    const organizeTask = mockOrganizeTask(method, path, ctx, {
        db: () => ({ folders: db.folders, bookmarks: db.bookmarks, materials: db.materials, versions: db.versions }),
        preferExistingDirs: db.preferExistingDirs,
        nid,
        now,
    })
    if (organizeTask !== null) return organizeTask

    // ---------- D61 资料库 ----------
    const materialRow = (m: MockMaterial, detail: boolean): MaterialRow | MaterialDetail | null => {
        const b = db.bookmarks.find(x => x.id === m.bookmark_id)
        if (!b) return null
        const cache = (b as Bookmark & { cache?: { l1_summary?: string | null; l1_tags?: string[] } }).cache
        const folder = db.folders.find(f => f.id === b.folder_id)
        const base: MaterialRow = {
            id: m.id,
            bookmark_id: b.id,
            type: m.type,
            category: m.category,
            title: b.title,
            url_canonical: b.url_canonical,
            url_raw: b.url_raw,
            favicon_url: b.favicon_url,
            folder_id: b.folder_id,
            folder_name: folder?.name ?? null,
            added_at: b.added_at,
            l1_summary: cache?.l1_summary ?? null,
            l1_tags: cache?.l1_tags ?? [],
            l2_len: m.textLen,
            snapshot_count: 0,
            cover_url: null,
            cover_mime: m.cover ? 'image/svg+xml' : null,
            has_cover: m.cover,
            signals: m.signals,
            meta: {},
            created_at: m.created_at,
            // 书签 mock 仍用 boolean；列表/详情 DTO 只暴露 numeric 0/1，兼容旧 HMR 材料字段。
            materialized: ((b as DemoBookmark).materialized ?? m.materialized) ? 1 : 0,
        }
        if (!detail) return base
        // 演示正文：文章给生成段；视频/图片仅元数据（与服务端语义一致）
        const body =
            m.type === 'article' && m.textLen > 0
                ? `${cache?.l1_summary ?? b.title}。\n\n这是一段演示正文：资料库条目引用内容缓存，不在条目内复制全文。真机上此处展示扩展就地捕获（或服务端补漏抓取）的正文文本，上限 2 万字。`.repeat(
                      3,
                  )
                : null
        return { ...base, is_private: b.is_private, l2_text: body }
    }
    if (method === 'GET' && path === '/materials') {
        const type = ctx.query.get('type') ?? ''
        const q = (ctx.query.get('q') ?? '').trim().toLowerCase()
        const all = db.materials
            .map(m => materialRow(m, false))
            .filter((r): r is MaterialRow => r !== null)
            .filter(r => {
                const b = db.bookmarks.find(x => x.id === r.bookmark_id)
                return privateVisibleIn(ctx) || b?.is_private !== 1
            })
        const counts = {
            total: all.length,
            article: all.filter(r => r.type === 'article').length,
            video: all.filter(r => r.type === 'video').length,
            image: all.filter(r => r.type === 'image').length,
        }
        const filtered = all
            .filter(r => (type ? r.type === type : true))
            .filter(r => {
                if (ctx.query.get('uncategorized') === '1') return r.category === null
                const category = ctx.query.get('category') ?? ''
                if (!category) return true
                return r.category === category || (r.category ?? '').startsWith(`${category}/`)
            })
            .filter(r => (q ? `${r.title} ${r.url_canonical} ${r.l1_summary ?? ''}`.toLowerCase().includes(q) : true))
            .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
        const limit = Math.min(200, Math.max(1, Math.trunc(Number(ctx.query.get('limit')) || 10)))
        const offset = Math.max(0, Math.trunc(Number(ctx.query.get('offset')) || 0))
        return { items: filtered.slice(offset, offset + limit), counts, total: filtered.length }
    }
    if (method === 'GET' && path === '/materials/facets') {
        // 分面统计（演示态）：AI 分类树计数 + AI 标签频次榜，从 mock 材料实时聚合
        const catMap = new Map<string, number>()
        const tagMap = new Map<string, number>()
        for (const m of db.materials) {
            if (m.category) catMap.set(m.category, (catMap.get(m.category) ?? 0) + 1)
            const b = db.bookmarks.find(x => x.id === m.bookmark_id)
            const tags = (b as Bookmark & { cache?: { l1_tags?: string[] } })?.cache?.l1_tags ?? []
            for (const t of tags) tagMap.set(t, (tagMap.get(t) ?? 0) + 1)
        }
        return {
            categories: [...catMap.entries()]
                .map(([category, count]) => ({ category, count }))
                .sort((a, b) => b.count - a.count),
            tags: [...tagMap.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count),
        }
    }
    if (method === 'GET' && seg[0] === 'materials' && seg.length === 2) {
        const m = db.materials.find(x => x.id === seg[1])
        const row = m ? materialRow(m, true) : null
        return row ?? undefined
    }
    if (method === 'DELETE' && seg[0] === 'materials' && seg.length === 2) {
        const idx = db.materials.findIndex(x => x.id === seg[1])
        const m = db.materials[idx]
        if (!m) return { error: 'not_found' }
        // 与真实路由同口径：必须先恢复为书签，不能无动作却返回 ok。
        if (materialRow(m, false)?.materialized === 1) return { error: 'restore_first' }
        db.materials.splice(idx, 1)
        return { ok: true }
    }
    // D91：恢复只改变书签可见性，资料保留；用户直接操作不改批次版本的撤销状态。
    if (method === 'POST' && seg[0] === 'materials' && seg.length === 3 && seg[2] === 'restore') {
        const m = db.materials.find(x => x.id === seg[1])
        if (!m) return { error: 'not_found' }
        const b = db.bookmarks.find(x => x.id === m.bookmark_id) as DemoBookmark | undefined
        if (!b || (b.is_private === 1 && !privateVisibleIn(ctx))) return { error: 'not_found' }
        if (materialRow(m, false)?.materialized !== 1) return { error: 'already_bookmark' }
        b.materialized = false
        m.materialized = 0
        return { ok: true }
    }

    // ---------- GET ----------
    if (method === 'GET' && path === '/stats') {
        const s: Stats = {
            total: db.bookmarks.filter(b => !(b as DemoBookmark).materialized).length,
            dead: db.bookmarks.filter(b => b.status === 'dead').length,
            suspect: db.bookmarks.filter(b => b.status === 'suspect').length,
            folders: db.folders.filter(f => f.is_system_inbox !== 1).length,
            navSites: db.sites.filter(x => x.published === 1).length,
        }
        return s
    }
    if (method === 'GET' && path === '/health-report') {
        const r: HealthReport = {
            dead: db.bookmarks.filter(b => b.status === 'dead').length,
            suspect: db.bookmarks.filter(b => b.status === 'suspect').length,
            duplicates: dupSuggestions().length,
            stale: 12,
            oldestBookmark: d(2400),
            snapshotUsageMb: 86,
        }
        return r
    }
    if (method === 'GET' && (path === '/folders/tree' || path === '/folders')) return folderTree()
    if (method === 'GET' && path === '/favicon') {
        // 演示模式不出网：按域名生成确定性品牌色字母图标，模拟服务端"抓取原始 favicon 并入库"
        const url = ctx.query.get('url') ?? ''
        let host = ''
        try {
            host = new URL(url).hostname
        } catch {
            return { favicon_url: null }
        }
        if (db.privacy.some(p => host.endsWith(p.replace(/^\*/, '.')))) return { favicon_url: null }
        const bm = db.bookmarks.find(b => b.url_canonical === url)
        if (bm?.favicon_url) return { favicon_url: bm.favicon_url }
        const icon = demoFavicon(host)
        if (bm) bm.favicon_url = icon
        return { favicon_url: icon }
    }
    if (method === 'GET' && (path === '/bookmarks' || path === '/bookmarks/page')) {
        const paged = path === '/bookmarks/page'
        const folderId = ctx.query.get('folderId') ?? undefined
        const status = ctx.query.get('status') ?? undefined
        const limit = Number(ctx.query.get('limit') ?? 100)
        const offset = Number(ctx.query.get('offset') ?? 0)
        let list = db.bookmarks
        // D91：转资料条目从书签面排除（资料页可恢复）
        list = list.filter(b => !(b as DemoBookmark).materialized)
        // D43 边界与服务端一致：默认过滤私密，X-MF-Private 为已鉴权管理面的显式显示开关
        if (!privateVisibleIn(ctx)) list = list.filter(b => b.is_private !== 1)
        if (folderId) {
            const ids = subtreeIds(folderId)
            list = list.filter(b => ids.has(b.folder_id))
        }
        if (status === 'invalid') {
            // D108：「失效」页合并视图——确认失效在前、疑似在后（与服务端 status=invalid 同序，可翻页）
            list = [
                ...list.filter(b => b.status === 'dead'),
                ...list.filter(b => b.status === 'normal' && cacheFail(b)?.startsWith('403')),
            ]
        } else if (status === 'suspect') {
            // 疑似失效：未被确认失效、抓取被 403 反爬拦截（保守规则仅标注）
            list = list.filter(b => b.status === 'normal' && cacheFail(b)?.startsWith('403'))
        } else if (status) {
            list = list.filter(b => b.status === status)
        }
        return paged
            ? { items: list.slice(offset, offset + limit), total: list.length }
            : list.slice(offset, offset + limit)
    }
    if (method === 'GET' && seg[0] === 'bookmarks' && seg.length === 2) {
        const b = db.bookmarks.find(x => x.id === seg[1])
        return b ? { ...b, cache: (b as BookmarkDetailLike).cache ?? null } : undefined
    }
    if (method === 'GET' && path === '/search') {
        const q = (ctx.query.get('q') ?? '').toLowerCase()
        return {
            results: db.bookmarks.filter(
                b =>
                    !(b as DemoBookmark).materialized &&
                    (privateVisibleIn(ctx) || b.is_private !== 1) &&
                    (b.title.toLowerCase().includes(q) || b.url_canonical.toLowerCase().includes(q)),
            ),
        }
    }
    if (method === 'GET' && path === '/organize/versions') {
        const limit = Math.min(200, Math.max(1, Math.trunc(Number(ctx.query.get('limit')) || 50)))
        const offset = Math.max(0, Math.trunc(Number(ctx.query.get('offset')) || 0))
        return { versions: db.versions.slice(offset, offset + limit), total: db.versions.length }
    }
    if (method === 'GET' && seg[0] === 'maintenance' && seg[1] === 'report' && seg[2] === 'latest') {
        // D109：duplicate_scan 报告快照已退役（真实服务端 410）——演示态同样不提供，避免照着 mock 写出读快照的页面
        return ctx.query.get('type') === 'link_check' ? db.lastLink : undefined
    }
    // D109 重复书签实时视图：每次请求现算（与「合并全部」同源）
    if (method === 'GET' && path === '/maintenance/duplicates') {
        const suggestions = dupSuggestions()
        return { groups: suggestions.length, suggestions }
    }
    // D105 失效检测后台任务（演示态）：内存任务按时间惰性推进，进度快照可轮询
    if (method === 'GET' && path === '/maintenance/links/status') {
        return { task: mockLinkTask ? advanceMockLinkTask() : null, recent: mockLinkRecent }
    }
    if (method === 'GET' && path === '/nav/sites') return db.sites
    if (method === 'GET' && seg[0] === 'nav' && seg[1] === 'sites' && seg.length === 3)
        return db.siteDetail[seg[2] ?? '']
    if (method === 'GET' && path === '/settings/providers') return db.providers
    // D28 通知偏好（管理台侧）：读 + 改（演示态存内存）
    if (method === 'GET' && path === '/settings/prefs') {
        return {
            topCategories: ['开发', '工具', '阅读清单'],
            adoption: {},
            notifyStyle: db.notifyStyle,
            organizeRules: db.organizeRules,
            materialBookmarkPolicy: db.materialBookmarkPolicy,
            preferExistingDirs: db.preferExistingDirs,
            organizeCategoryCount: db.organizeCategoryCount,
            organizeTaxonomy: db.organizeTaxonomy,
            learningEnabled: db.learningEnabled,
            learningStatus: {
                activeModel: 3,
                sampleCount: db.learningSignals.length,
                lastTrainedAt: h(1),
                lastError: null,
            },
        }
    }
    if (method === 'PATCH' && path === '/settings/prefs') {
        const body = (ctx.body ?? {}) as {
            notifyStyle?: string
            organizeRules?: string[]
            materialBookmarkPolicy?: string
            preferExistingDirs?: boolean
            organizeCategoryCount?: number
            organizeTaxonomy?: null
            learningEnabled?: boolean
        }
        if (body.notifyStyle === 'toast' || body.notifyStyle === 'silent') db.notifyStyle = body.notifyStyle
        if (Array.isArray(body.organizeRules)) db.organizeRules = body.organizeRules
        if (body.materialBookmarkPolicy === 'remove' || body.materialBookmarkPolicy === 'keep')
            db.materialBookmarkPolicy = body.materialBookmarkPolicy
        if (typeof body.preferExistingDirs === 'boolean') db.preferExistingDirs = body.preferExistingDirs
        if (
            typeof body.organizeCategoryCount === 'number' &&
            body.organizeCategoryCount >= 5 &&
            body.organizeCategoryCount <= 15
        ) {
            db.organizeCategoryCount = Math.trunc(body.organizeCategoryCount)
        }
        // D125：只接受 null（清空骨架），与服务端同口径
        if (body.organizeTaxonomy === null) db.organizeTaxonomy = null
        if (typeof body.learningEnabled === 'boolean') db.learningEnabled = body.learningEnabled
        return {
            ok: true,
            notifyStyle: db.notifyStyle,
            organizeRules: db.organizeRules,
            materialBookmarkPolicy: db.materialBookmarkPolicy,
            preferExistingDirs: db.preferExistingDirs,
            organizeCategoryCount: db.organizeCategoryCount,
            organizeTaxonomy: db.organizeTaxonomy,
        }
    }
    // D129 用户私有分类学习（演示态固定记忆，不随真实模型变化）
    if (method === 'GET' && path === '/learning/status') {
        return {
            enabled: db.learningEnabled,
            activeModel: 3,
            featureModel: 'bookmark_embedding',
            sampleCount: db.learningSignals.length,
            modelSampleCount: 68,
            metrics: { directPrecision: 0.962, coverage: 0.31 },
            lastTrainedAt: h(1),
            lastError: null,
        }
    }
    if (method === 'GET' && path === '/learning/signals') {
        return { items: db.learningSignals, total: db.learningSignals.length }
    }
    if (method === 'DELETE' && seg[0] === 'learning' && seg[1] === 'signals' && seg[2]) {
        db.learningSignals = db.learningSignals.filter(x => x.id !== seg[2])
        return { ok: true }
    }
    if (method === 'POST' && path === '/learning/feedback') return { ok: true }
    if (method === 'POST' && path === '/learning/retrain') return { jobId: 'learning-demo', status: 'queued' }
    if (method === 'POST' && path === '/learning/rollback') return { ok: true, activeModel: 2 }
    if (method === 'POST' && path === '/learning/reset') {
        db.learningSignals = []
        db.learningCandidates = []
        return { ok: true }
    }
    if (method === 'GET' && path === '/learning/candidates') {
        return {
            items: db.learningCandidates.filter(x => x.status === 'pending'),
            total: db.learningCandidates.filter(x => x.status === 'pending').length,
        }
    }
    if (method === 'POST' && seg[0] === 'learning' && seg[1] === 'candidates' && seg[3] === 'accept') {
        const item = db.learningCandidates.find(x => x.id === seg[2])
        if (item) item.status = 'accepted'
        return { ok: true, moved: item?.count ?? 0 }
    }
    if (method === 'POST' && seg[0] === 'learning' && seg[1] === 'candidates' && seg[3] === 'dismiss') {
        const item = db.learningCandidates.find(x => x.id === seg[2])
        if (item) item.status = 'dismissed'
        return { ok: true }
    }
    if (method === 'POST' && path === '/learning/predict') {
        return {
            found: true,
            topFolderId: 'f-dev',
            path: '开发',
            confidence: 0.92,
            margin: 0.18,
            evidence: [{ bookmarkId: 'b-dev-1', title: 'TypeScript 手册', sim: 0.91 }],
            direct: true,
        }
    }
    // 在线模型列表（演示：模拟供应商 /models 响应）
    if (method === 'GET' && seg[0] === 'settings' && seg[1] === 'providers' && seg[2] && seg[3] === 'models') {
        return {
            models: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v3-0324', 'deepseek-r1-0528', 'deepseek-coder'],
        }
    }
    if (method === 'GET' && path === '/auth/tokens') return { tokens: db.tokens }
    if (method === 'GET' && path === '/auth/me')
        return {
            userId: 'self',
            username: 'demo',
            displayName: '演示账号',
            role: 'admin',
            isAdmin: true,
            registrationOpen: db.registrationOpen,
            deployMode: 'unified',
        }
    if (method === 'GET' && path === '/admin/system') {
        return { registrationOpen: db.registrationOpen, users: db.users }
    }
    if (method === 'PATCH' && path === '/admin/system') {
        const body = (ctx.body ?? {}) as { registrationOpen?: boolean }
        if (typeof body.registrationOpen === 'boolean') db.registrationOpen = body.registrationOpen
        return { registrationOpen: db.registrationOpen }
    }
    if (method === 'POST' && path === '/admin/users') {
        const body = (ctx.body ?? {}) as { username?: string; role?: 'admin' | 'user' }
        const user: SystemUser = {
            id: nid('user'),
            username: body.username ?? 'new-user',
            display_name: null,
            role: body.role ?? 'user',
            disabled_at: null,
            created_at: now(),
        }
        db.users.push(user)
        return { user }
    }
    if (method === 'PATCH' && seg[0] === 'admin' && seg[1] === 'users' && seg.length === 3) {
        const user = db.users.find(item => item.id === seg[2])
        if (!user) return undefined
        const body = (ctx.body ?? {}) as { disabled?: boolean; role?: 'admin' | 'user'; newPassword?: string }
        if (body.role) user.role = body.role
        if (body.disabled !== undefined) user.disabled_at = body.disabled ? now() : null
        return { user, revokedTokens: body.newPassword || body.disabled ? 1 : 0 }
    }
    if (method === 'GET' && path === '/audit') {
        const pageSize = Math.min(500, Math.max(1, Number(ctx.query.get('limit')) || 25))
        const total = db.audit.length
        const totalPages = Math.max(1, Math.ceil(total / pageSize))
        const page = Math.min(totalPages, Math.max(1, Number(ctx.query.get('page')) || 1))
        return {
            events: db.audit
                .slice((page - 1) * pageSize, page * pageSize)
                .map(e => ({ ...e, eventId: `registry:${e.id}` })),
            total,
            page,
            pageSize,
            totalPages,
        }
    }
    if (method === 'GET' && path === '/privacy/rules') return { patterns: [...db.privacy], revision: 7 }
    if (method === 'GET' && path === '/stats/storage') {
        const marks = db.bookmarks.length
        const sqliteMb = +(0.4 + marks * 0.02).toFixed(1)
        const snapshotsMb = +(db.bookmarks.filter(b => b.status !== 'archived').length * 0.35).toFixed(1)
        const iconsMb = +(marks * 0.015).toFixed(2)
        const backupsMb = 12.5
        const totalMb = +(sqliteMb + snapshotsMb + iconsMb + backupsMb).toFixed(1)
        return { sqliteMb, snapshotsMb, iconsMb, backupsMb, totalMb }
    }
    if (method === 'GET' && path === '/settings/webhooks') return { webhooks: db.webhooks }
    if (method === 'POST' && path === '/settings/webhooks') {
        const body = (ctx.body ?? {}) as { url?: string; events?: string[] }
        if (!body.url || !/^https?:\/\//.test(body.url)) return { error: 'url_required' }
        const wh = { id: nid('wh'), url: body.url, events: body.events ?? ['bookmark.added'], enabled: true }
        db.webhooks.push(wh)
        return wh
    }
    if (method === 'PATCH' && seg[0] === 'settings' && seg[1] === 'webhooks' && seg.length === 3) {
        const wh = db.webhooks.find(x => x.id === seg[2])
        if (!wh) return { error: 'not_found' }
        const body = (ctx.body ?? {}) as { enabled?: boolean }
        if (body.enabled !== undefined) wh.enabled = body.enabled
        return wh
    }
    if (method === 'DELETE' && seg[0] === 'settings' && seg[1] === 'webhooks' && seg.length === 3) {
        db.webhooks = db.webhooks.filter(x => x.id !== seg[2])
        return { ok: true }
    }
    if (method === 'POST' && seg[0] === 'settings' && seg[1] === 'webhooks' && seg[3] === 'test' && seg.length === 4) {
        const wh = db.webhooks.find(x => x.id === seg[2])
        if (!wh) return undefined
        if (!/^https?:\/\//.test(wh.url)) return { ok: false, error: 'url_invalid' }
        return { ok: true }
    }

    // ---------- 书签写操作 ----------
    if (method === 'PATCH' && seg[0] === 'bookmarks' && seg.length === 2) {
        const b = db.bookmarks.find(x => x.id === seg[1])
        if (!b) return undefined
        const body = (ctx.body ?? {}) as Record<string, unknown>
        if (typeof body.folderId === 'string') b.folder_id = body.folderId
        if (typeof body.status === 'string') b.status = body.status
        if (body.isPrivate !== undefined) b.is_private = body.isPrivate ? 1 : 0
        if (typeof body.title === 'string') b.title = body.title
        if (typeof body.pinned === 'boolean') b.pinned = body.pinned ? 1 : 0
        // D52 编辑：mock 简化处理 url/description（不做查重冲突模拟）
        if (typeof body.url === 'string' && body.url.trim()) {
            const next = body.url.trim().replace(/\/$/, '')
            if (db.bookmarks.some(x => x.id !== b.id && x.url_canonical.replace(/\/$/, '') === next))
                return { error: 'duplicate_url' }
            b.url_raw = body.url.trim()
            b.url_canonical = next
        }
        if (typeof body.description === 'string') b.description = body.description || null
        return b
    }
    if (method === 'DELETE' && seg[0] === 'bookmarks' && seg.length === 2) {
        db.bookmarks = db.bookmarks.filter(x => x.id !== seg[1])
        db.lastLink = { ...buildLinkReport(), created_at: db.lastLink.created_at }
        return { ok: true }
    }
    if (method === 'POST' && path === '/bookmarks') {
        const body = (ctx.body ?? {}) as { url: string; title?: string; folderId?: string }
        const canon = body.url.trim()
        if (db.bookmarks.some(b => b.url_canonical.replace(/\/$/, '') === canon.replace(/\/$/, '')))
            return { ...db.bookmarks[0], duplicate: true }
        const b: Bookmark = {
            id: nid('b'),
            folder_id: body.folderId ?? 'f-inbox',
            url_raw: canon,
            url_canonical: canon,
            title: body.title || canon,
            description: null,
            status: 'normal',
            favicon_url: null,
            added_at: now(),
            last_checked_at: null,
            pinned: 0,
            is_private: 0,
        }
        db.bookmarks.unshift(b)
        const sug = suggestFolder(b)
        const nameOf = (id: string) => db.folders.find(f => f.id === id)?.name ?? id
        return { ...b, suggest: sug !== b.folder_id ? { folderPath: [nameOf(sug)] } : undefined }
    }
    if (method === 'POST' && path === '/folders') {
        const body = (ctx.body ?? {}) as { name: string; parentId?: string }
        db.folders.push({ id: nid('f'), name: body.name, parent_id: body.parentId ?? null, is_system_inbox: 0 })
        return { ok: true }
    }
    if (method === 'PATCH' && seg[0] === 'folders' && seg.length === 2) {
        const body = (ctx.body ?? {}) as { name?: string; parentId?: string | null }
        const f = db.folders.find(x => x.id === seg[1])
        if (!f || f.is_system_inbox === 1) return { error: 'not_found_or_system' }
        if (body.parentId !== undefined) {
            const parentId = body.parentId || null
            if (parentId && !db.folders.some(x => x.id === parentId)) return { error: 'invalid_move' }
            // 防成环：目标不能是自身或自身后代（与服务端 moveFolder 同口径）
            if (parentId && subtreeIds(f.id).has(parentId)) return { error: 'invalid_move' }
            f.parent_id = parentId
        }
        if (body.name?.trim()) f.name = body.name.trim()
        if (body.parentId === undefined && !body.name?.trim()) return { error: 'name_or_parentId_required' }
        return f
    }
    if (method === 'DELETE' && seg[0] === 'folders' && seg.length === 2) {
        const f = db.folders.find(x => x.id === seg[1])
        if (!f) return undefined
        if (f.is_system_inbox === 1) return { error: 'system_folder' }
        // D73/D89 演示态同口径：树删（目录 + 子目录 + 书签 + 关联资料）
        const ids = subtreeIds(f.id)
        const removedBookmarks = db.bookmarks.filter(b => ids.has(b.folder_id))
        db.folders = db.folders.filter(x => !ids.has(x.id))
        db.bookmarks = db.bookmarks.filter(b => !ids.has(b.folder_id))
        const alive = new Set(db.bookmarks.map(b => b.id))
        db.materials = db.materials.filter(m => alive.has(m.bookmark_id))
        return { ok: true, folders: ids.size - 1, bookmarks: removedBookmarks.length }
    }

    // ---------- 收纳盒 / 整理 / 回滚 ----------
    // ---------- 原型补齐端点（mock 演示态） ----------
    if (method === 'GET' && path === '/inbox/count') {
        const n = db.bookmarks.filter(b => b.folder_id === 'f-inbox').length
        return { count: n, ambiguous: Math.min(1, n) }
    }
    if (method === 'GET' && path === '/inbox/items') {
        const items = db.bookmarks
            .filter(b => b.folder_id === 'f-inbox')
            .map((b, i) => ({
                id: b.id,
                title: b.title,
                url_canonical: b.url_canonical,
                added_at: b.added_at,
                is_private: b.url_canonical.includes('bank') ? 1 : 0,
                state: b.url_canonical.includes('bank') ? 'privacy_hold' : i % 4 === 0 ? 'ambiguous' : 'pending',
                confidence: i % 4 === 0 ? 0.41 : null,
                reason: null,
                attempts: i % 4 === 1 ? 2 : 0,
                suggestCategory: i % 4 === 0 ? '生活' : null,
                domainRuleFolderId: null,
            }))
        // D54：mock 收纳盒视图也要能演示「最近自动归位」区（去向目录名 + 理由 + 版本可撤销）
        const folderNameOf = (fid: string) => db.folders.find(x => x.id === fid)?.name ?? '未整理'
        // D91：转资料条目排首位，去向显示「资料库」
        const converted = db.bookmarks
            .filter(b => (b as DemoBookmark).materialized)
            .map(b => ({
                bookmark_id: b.id,
                title: b.title,
                url_canonical: b.url_canonical,
                reason: null,
                updated_at: b.added_at,
                version_id: null,
                folder_name: null,
                materialized: 1,
                convert_version_id: 'ver-d91-convert',
            }))
        const normal = db.bookmarks
            .filter(b => b.folder_id !== 'f-inbox' && !b.archived_into && !(b as DemoBookmark).materialized)
            .map((b, i) => ({
                bookmark_id: b.id,
                title: b.title,
                url_canonical: b.url_canonical,
                reason: ['域名映射', '标题关键词', '域名映射', null, 'LLM 分类'][i] ?? null,
                updated_at: b.added_at,
                version_id: `v-demo-${i}`,
                folder_name: folderNameOf(b.folder_id),
            }))
        const placed = [...converted, ...normal]
        const placedLimit = Math.min(200, Math.max(1, Math.trunc(Number(ctx.query.get('placedLimit')) || 10)))
        const placedOffset = Math.max(0, Math.trunc(Number(ctx.query.get('placedOffset')) || 0))
        return {
            items,
            placed: placed.slice(placedOffset, placedOffset + placedLimit),
            placedTotal: placed.length,
            ambiguousCount: items.filter(x => x.state === 'ambiguous').length,
        }
    }
    if (method === 'POST' && path === '/inbox/assign') {
        const { bookmarkId, folderId } = (ctx.body ?? {}) as { bookmarkId?: string; folderId?: string }
        const b = db.bookmarks.find(x => x.id === bookmarkId)
        if (b && folderId) b.folder_id = folderId
        return { ok: true }
    }
    if (method === 'POST' && path === '/inbox/retry') return { moved: 0, left: [] }
    if (method === 'GET' && path === '/nav/projection') {
        return {
            projection: {
                built_at: new Date().toISOString(),
                counts: { sites: 12, refs: 3, merged: 8, upgraded: 2, content: 17 },
                sites: [
                    { domain: 'github.com', title: 'GitHub', url: 'https://github.com', upgraded: false, count: 4 },
                    { domain: 'figma.com', title: 'Figma', url: 'https://figma.com', upgraded: false, count: 1 },
                ],
                refs: [
                    { domain: 'developer.mozilla.org', title: 'MDN Web Docs', url: 'https://developer.mozilla.org' },
                ],
                merged: [{ domain: 'zhihu.com', siteTitle: '知乎', contentCount: 3 }],
                contentCount: 17,
            },
        }
    }
    if (method === 'POST' && path === '/nav/projection/rebuild') {
        return {
            ok: true,
            counts: { sites: 12, refs: 3, merged: 8, upgraded: 2, content: 17 },
            built_at: new Date().toISOString(),
        }
    }
    if (method === 'GET' && path === '/nav/projection/list') {
        const kind = ctx.query.get('kind') ?? 'sites'
        if (kind === 'content') {
            const rows = db.bookmarks
                .slice(0, 6)
                .map(b => ({ id: b.id, title: b.title, url_canonical: b.url_canonical, folder_id: b.folder_id }))
            return { rows }
        }
        return {
            rows: [{ domain: 'github.com', title: 'GitHub', url: 'https://github.com', upgraded: false, count: 4 }],
        }
    }
    if (method === 'GET' && path === '/bookmarks/top') {
        const items = db.bookmarks.slice(0, 8).map(b => ({
            id: b.id,
            title: b.title,
            url_canonical: b.url_canonical,
            favicon_url: b.favicon_url,
            clicks: 3,
        }))
        return { items }
    }
    if (method === 'POST' && /^\/bookmarks\/[\w-]+\/click$/.test(path)) return { ok: true }
    // D108：失效页实时摘要（演示态由内存库实时派生——与真实服务端「数字取实时、报告只说明上次检了多少」同口径）
    if (method === 'GET' && path === '/maintenance/links/summary') {
        const fid = ctx.query.get('folderId')
        const scope = db.bookmarks.filter(
            b => !(b as DemoBookmark).materialized && (!fid || subtreeIds(fid).has(b.folder_id)),
        )
        return {
            dead: scope.filter(b => b.status === 'dead').length,
            suspect: scope.filter(b => b.status === 'normal' && cacheFail(b)?.startsWith('403')).length,
            lastCheck: {
                at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
                checked: db.bookmarks.filter(b => b.status !== 'archived').length,
            },
            archiveCandidates: [],
        }
    }
    // D108：一键归档范围内全部确认失效书签（演示态）
    if (method === 'POST' && path === '/bookmarks/archive-dead') {
        const fid = (ctx.body as { folderId?: string | null } | undefined)?.folderId ?? null
        const ids = fid ? subtreeIds(fid) : null
        let archived = 0
        for (const b of db.bookmarks) {
            if (b.status === 'dead' && (ids === null || ids.has(b.folder_id))) {
                b.status = 'archived'
                archived++
            }
        }
        return { archived }
    }
    // D108 追加：清空全部已归档（演示态）——与服务端一样要求显式 confirm；真删 db 里 archived 行
    if (method === 'POST' && path === '/bookmarks/purge-archived') {
        if ((ctx.body as { confirm?: boolean } | undefined)?.confirm !== true) return undefined
        let deleted = 0
        for (let i = db.bookmarks.length - 1; i >= 0; i--) {
            if (db.bookmarks[i]!.status === 'archived') {
                db.bookmarks.splice(i, 1)
                deleted++
            }
        }
        return { deleted, freedSnapshots: 0 }
    }
    if (method === 'GET' && path === '/snapshots' && ctx.query.get('bookmarkId')) {
        return {
            snapshots: [
                {
                    id: nid('snap'),
                    created_at: new Date().toISOString(),
                    size: 2.1 * 1024 * 1024,
                    via: 'extension_capture',
                },
            ],
        }
    }
    if (method === 'POST' && path === '/inbox/process') {
        const inb = db.bookmarks.filter(b => b.folder_id === 'f-inbox')
        if (inb.length === 0) return { moved: 0, items: [] }
        const targets = inb.map(b => ({ b, to: suggestFolder(b) }))
        applyMoves(
            targets.map(({ b, to }) => ({ id: b.id, to })),
            '收纳盒自动归位',
        )
        const items = targets.map(({ b, to }) => ({ title: b.title, to: fname(to) }))
        return { moved: items.length, items }
    }
    // D89 目录级重新整理（演示态）：子树内前 3 条归入该目录下的「AI 精选」子目录
    if (method === 'POST' && path === '/organize/folder') {
        const body = (ctx.body ?? {}) as { folderId?: string; includeSubfolders?: boolean }
        const root = db.folders.find(f => f.id === body.folderId)
        if (!root) return { error: 'folder_not_found' }
        const ids = body.includeSubfolders === false ? new Set([root.id]) : subtreeIds(root.id)
        const marks = db.bookmarks.filter(b => ids.has(b.folder_id) && b.status !== 'dead' && b.is_private !== 1)
        const subName = 'AI 精选'
        const createdFolders: string[] = []
        let sub = db.folders.find(f => f.parent_id === root.id && f.name === subName)
        if (!sub) {
            sub = { id: nid('f'), name: subName, parent_id: root.id, is_system_inbox: 0 }
            db.folders.push(sub)
            createdFolders.push(sub.id)
        }
        const moved = marks.slice(0, 3)
        const version =
            moved.length > 0
                ? applyMoves(
                      moved.map(b => ({ id: b.id, to: sub!.id })),
                      `整理目录「${root.name}」`,
                      createdFolders,
                  )
                : null
        return {
            sessionId: nid('ses'),
            status: moved.length > 0 ? 'applied' : 'answered',
            answer:
                moved.length > 0
                    ? `目录「${root.name}」及其子目录共扫描 ${marks.length} 条，已直接归位 ${moved.length} 项变更（版本历史可撤销）。`
                    : `目录「${root.name}」共扫描 ${marks.length} 条，分类结果与现有目录一致，无需挪动。`,
            actions: moved.map(b => ({
                type: 'move',
                bookmarkTitle: b.title,
                fromFolder: fname(b.folder_id),
                toFolder: subName,
            })),
            versionId: version?.id,
            applied: moved.length,
        }
    }
    if (method === 'POST' && path === '/organize/sessions') {
        // D27 act + undo：一次调用 = 计划 + 直接生效；actions 只作事后只读明细
        const msg = String((ctx.body as { message?: string })?.message ?? '')
        const id = nid('ses')
        if (/合并|重复/.test(msg)) {
            const sugg = dupSuggestions()
            if (sugg.length === 0) {
                return {
                    sessionId: id,
                    status: 'answered',
                    answer: '扫了一遍全库，没有发现重复书签，这一步可以跳过 ✅',
                    actions: null,
                }
            }
            const dupes = sugg.flatMap(g => g.dupes)
            db.bookmarks = db.bookmarks.filter(b => !dupes.includes(b.id))
            addVersion('合并重复', dupes.length)
            return {
                sessionId: id,
                status: 'applied',
                answer: `发现 ${sugg.length} 组重复书签（同域名同标题 / 规范 URL 撞车）。已合并：每组保留最早收藏的一条，其余直接移除——7 天内可在版本历史一键恢复。`,
                actions: sugg.map(g => ({ type: 'merge', bookmarkTitle: g.title, mergeFrom: g.dupes })),
                versionId: db.versions[0]!.id,
                applied: dupes.length,
            }
        }
        if (/归档|arch/i.test(msg)) {
            // 红线③：归档/删除类永不自动执行——只出建议清单（answered，无版本）
            const candidates = [...db.bookmarks]
                .filter(b => b.status === 'normal')
                .sort((a, b) => a.added_at.localeCompare(b.added_at))
                .slice(0, 4)
            return {
                sessionId: id,
                status: 'answered',
                answer: `找出 ${candidates.length} 条归档候选（收藏较早且近期未访问）。清单仅供参考，是否归档由你决定——归档/删除类永不自动执行。`,
                actions: candidates.map(b => ({
                    type: 'archive',
                    bookmarkTitle: b.title,
                    fromFolder: db.folders.find(f => f.id === b.folder_id)?.name ?? '未整理',
                })),
            }
        }
        if (/撤销|回滚/.test(msg)) {
            return {
                sessionId: id,
                status: 'answered',
                answer: '撤销请直接用右侧「版本历史」里的回滚按钮——回滚 = 逆放 diff 生成新版本，历史永不删除。',
                actions: null,
            }
        }
        // 整理全部书签已改走整理任务（D110，mock-organize-task.ts）；本接口在演示态只剩「合并重复」与说明性回答
        return {
            sessionId: id,
            status: 'answered',
            answer: '演示态支持：合并重复、归档建议与撤销说明。整理请用目录右键「整理此目录」或目录树底部的「整理全部书签」。',
            actions: null,
        }
    }
    // D43 敏感内容旁路功能点：词表命中且未标私密 → 标私密 + 移入「私人收藏」（幂等，撤销走通用 rollback）
    if (method === 'POST' && path === '/tidy/sensitive') {
        const hits = db.bookmarks.filter(b => b.is_private !== 1 && isSensitiveHost(b.url_canonical))
        if (hits.length === 0) {
            return { scanned: db.bookmarks.length, marked: 0, versionId: null, folderName: PRIVATE_FOLDER_NAME }
        }
        let pf = db.folders.find(f => f.name === PRIVATE_FOLDER_NAME)
        const createdFolders: string[] = []
        if (!pf) {
            pf = { id: nid('f'), name: PRIVATE_FOLDER_NAME, parent_id: null, is_system_inbox: 0 }
            db.folders.push(pf)
            createdFolders.push(pf.id)
        }
        const pfId = pf.id
        const moves = hits.map(b => {
            const from = b.folder_id
            b.is_private = 1
            b.folder_id = pfId
            return { id: b.id, from }
        })
        const v: MockVersion = {
            id: nid('ver'),
            session_id: null,
            kind: '敏感内容旁路',
            reverted: 0,
            created_at: now(),
            actionCount: moves.length + createdFolders.length,
            moves,
            createdFolders,
            unmarkPrivate: hits.map(b => b.id),
        }
        db.versions.unshift(v)
        return { scanned: db.bookmarks.length, marked: hits.length, versionId: v.id, folderName: PRIVATE_FOLDER_NAME }
    }

    // ---------- D123 敏感内容治理（词表 / 体检 / 一键标私密 / 忽略） ----------
    if (method === 'GET' && path === '/sensitive/words') {
        return {
            words: db.sensitiveWords.map((pattern, i) => ({ id: `sw-${i}`, pattern, created_at: now() })),
            builtinCount: SENSITIVE_BUILTIN_COUNT,
        }
    }
    if (method === 'POST' && path === '/sensitive/words') {
        const pattern = normalizeSensitiveWord(String((ctx.body as { pattern?: string } | undefined)?.pattern ?? ''))
        if (!pattern) return { error: 'invalid_pattern' }
        const created = !db.sensitiveWords.includes(pattern)
        if (created) db.sensitiveWords.push(pattern)
        return { id: `sw-${db.sensitiveWords.indexOf(pattern)}`, pattern, created }
    }
    if (method === 'DELETE' && seg[0] === 'sensitive' && seg[1] === 'words' && seg.length === 3) {
        const idx = Number((seg[2] ?? '').replace(/^sw-/, ''))
        if (Number.isInteger(idx) && db.sensitiveWords[idx]) db.sensitiveWords.splice(idx, 1)
        return { ok: true }
    }
    if (method === 'GET' && path === '/sensitive/audit') {
        const words = db.sensitiveWords
        const inboxIds = new Set(db.folders.filter(f => f.is_system_inbox === 1).map(f => f.id))
        const folderName = (id: string) => db.folders.find(f => f.id === id)?.name ?? ''
        const counts = { hit: 0, high: 0, medium: 0, low: 0 }
        const live = db.bookmarks.filter(
            b =>
                b.is_private !== 1 &&
                b.status !== 'archived' &&
                !(b as DemoBookmark).materialized &&
                !inboxIds.has(b.folder_id) &&
                !db.sensitiveIgnores.includes(b.id),
        )
        const candidates = live
            .map(b => {
                const audit = auditSensitiveCandidate(b.url_canonical, b.title, { words })
                return { b, audit }
            })
            .filter(({ audit }) => audit.tier !== 'none')
            .map(({ b, audit }) => {
                counts[audit.tier as 'hit' | 'high' | 'medium' | 'low'] += 1
                return {
                    bookmarkId: b.id,
                    title: b.title,
                    url: b.url_canonical,
                    folderId: b.folder_id,
                    folderName: folderName(b.folder_id),
                    tier: audit.tier,
                    score: audit.score,
                    signals: audit.signals,
                    inRejectCache: false,
                }
            })
            .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'zh'))
        return {
            scanned: db.bookmarks.length,
            counts,
            candidates,
            // D124 语义闸：演示库没有向量，如实返回不可用（真实形态由服务端读 bookmark_embedding）
            ...(rawPath.includes('semantic=1')
                ? {
                      semantic: {
                          layer: {
                              available: false,
                              reason: 'no_vectors' as const,
                              threshold: SEMANTIC_MARGIN_THRESHOLD,
                              minSim: SEMANTIC_MIN_SIM,
                              sensitiveCount: 0,
                              normalCount: 0,
                              embedded: 0,
                              eligible: live.length,
                          },
                          judged: 0,
                          flagged: 0,
                      },
                  }
                : {}),
        }
    }
    if (method === 'POST' && path === '/sensitive/audit/mark') {
        const ids = new Set((ctx.body as { bookmarkIds?: string[] } | undefined)?.bookmarkIds ?? [])
        const hits = db.bookmarks.filter(b => ids.has(b.id) && b.is_private !== 1)
        if (hits.length === 0) return { marked: 0, versionId: null, folderName: PRIVATE_FOLDER_NAME }
        let pf = db.folders.find(f => f.name === PRIVATE_FOLDER_NAME)
        const createdFolders: string[] = []
        if (!pf) {
            pf = { id: nid('f'), name: PRIVATE_FOLDER_NAME, parent_id: null, is_system_inbox: 0 }
            db.folders.push(pf)
            createdFolders.push(pf.id)
        }
        const pfId = pf.id
        const moves = hits.map(b => {
            const from = b.folder_id
            b.is_private = 1
            b.folder_id = pfId
            return { id: b.id, from }
        })
        const v: MockVersion = {
            id: nid('ver'),
            session_id: null,
            kind: '隐私体检标私密',
            reverted: 0,
            created_at: now(),
            actionCount: moves.length + createdFolders.length,
            moves,
            createdFolders,
            unmarkPrivate: hits.map(b => b.id),
        }
        db.versions.unshift(v)
        return { marked: hits.length, versionId: v.id, folderName: PRIVATE_FOLDER_NAME }
    }
    if (method === 'POST' && path === '/sensitive/audit/ignore') {
        const ids = (ctx.body as { bookmarkIds?: string[] } | undefined)?.bookmarkIds ?? []
        for (const id of ids) if (!db.sensitiveIgnores.includes(id)) db.sensitiveIgnores.push(id)
        return { ignored: ids.length }
    }
    if (method === 'POST' && seg[0] === 'organize' && seg[1] === 'rollback' && seg.length === 3) {
        const v = db.versions.find(x => x.id === seg[2])
        if (!v) return undefined
        let n = 0
        // D43：先还原本批标过私密的条目（与服务端 markPrivate 逆放同口径）
        for (const id of v.unmarkPrivate ?? []) {
            const b = db.bookmarks.find(x => x.id === id)
            if (b && b.is_private === 1) {
                b.is_private = 0
            }
        }
        // D91：转资料批次的撤销 = 恢复书签（资料保留）
        for (const id of v.convertIds ?? []) {
            const b = db.bookmarks.find(x => x.id === id) as DemoBookmark | undefined
            const m = db.materials.find(x => x.bookmark_id === id)
            if (b?.materialized) {
                b.materialized = false
                if (m) m.materialized = 0
                n++
            }
        }
        for (const mv of v.moves ?? []) {
            const b = db.bookmarks.find(x => x.id === mv.id)
            if (b) {
                b.folder_id = mv.from
                n++
            }
        }
        // createFolder 的逆操作（逆放序：书签已先移回，目录空则删；用户另投了书签进去则保留）
        for (const fid of v.createdFolders ?? []) {
            if (!db.bookmarks.some(b => b.folder_id === fid)) {
                db.folders = db.folders.filter(f => f.id !== fid)
                n++
            }
        }
        v.reverted = n || v.actionCount
        addVersion(`回滚 · ${v.kind}`, v.reverted)
        return { reversed: v.reverted }
    }

    // ---------- 维护任务 ----------
    // D105 失效检测后台任务（演示态）：启动即返回任务快照
    if (method === 'POST' && path === '/maintenance/links/run') {
        const body = (ctx.body ?? {}) as { folderId?: string | null }
        if (mockLinkTask && (mockLinkTask.status === 'running' || mockLinkTask.status === 'stopping')) {
            return { task: advanceMockLinkTask(), created: false, existing: true }
        }
        const ids = body.folderId ? subtreeIds(body.folderId) : null
        const targets = db.bookmarks.filter(
            b =>
                b.status !== 'archived' &&
                b.is_private !== 1 &&
                !(b as DemoBookmark).materialized &&
                (ids === null || ids.has(b.folder_id)),
        )
        const scopeLabel = body.folderId
            ? (db.folders.find(f => f.id === body.folderId)?.name ?? '所选目录')
            : '全部书签'
        mockLinkTask = {
            id: nid('ltask'),
            scope_folder_id: body.folderId ?? null,
            scope_label: scopeLabel,
            status: 'running',
            total: targets.length,
            checked: 0,
            dead: 0,
            suspect: 0,
            normal: 0,
            skipped: 0,
            error: null,
            report_id: null,
            started_at: now(),
            finished_at: null,
            targets,
        }
        mockLinkRecent = []
        return { task: advanceMockLinkTask(), created: true, existing: false }
    }
    if (method === 'POST' && path === '/maintenance/links/stop') {
        if (mockLinkTask && mockLinkTask.status === 'running') mockLinkTask.status = 'stopping'
        return { task: mockLinkTask ? advanceMockLinkTask() : null }
    }

    // ---------- 导航站 ----------
    if (method === 'POST' && path === '/nav/publish') {
        const body = (ctx.body ?? {}) as { title: string; template: string; password?: string; folderIds: string[] }
        const existing = db.sites[0]
        const slug = existing?.slug ?? nid('s').slice(-8)
        const count = db.bookmarks.filter(
            b => (body.folderIds ?? []).includes(b.folder_id) && b.is_private !== 1 && b.status !== 'archived',
        ).length
        db.sites = [
            { slug, title: body.title, template: body.template, published: 1, revision: (existing?.revision ?? 0) + 1 },
        ]
        db.siteDetail[slug] = {
            slug,
            title: body.title,
            template: body.template,
            published: 1,
            revision: (existing?.revision ?? 0) + 1,
            hasPassword: Boolean(body.password),
            scope: { folderIds: body.folderIds },
            itemCount: count,
        }
        return { slug, url: `/s/${slug}`, itemCount: count, published: true }
    }
    if (method === 'PATCH' && seg[0] === 'nav' && seg[1] === 'sites' && seg.length === 3) {
        const slug = seg[2] ?? ''
        const body = (ctx.body ?? {}) as { template?: string }
        const s = db.sites.find(x => x.slug === slug)
        if (s && body.template) s.template = body.template
        if (db.siteDetail[slug] && body.template) db.siteDetail[slug].template = body.template
        return { ok: true }
    }
    if (method === 'POST' && seg[0] === 'nav' && seg[1] === 'sites' && seg[3] === 'unpublish') {
        const slug = seg[2] ?? ''
        const s = db.sites.find(x => x.slug === slug)
        if (s) s.published = 0
        if (db.siteDetail[slug]) db.siteDetail[slug].published = 0
        return { ok: true }
    }

    // ---------- 设置 ----------
    if (method === 'POST' && path === '/settings/providers') {
        const body = (ctx.body ?? {}) as {
            id?: string
            providerId: string
            baseUrl: string
            purposeModels?: ProviderConfigRow['purpose_models']
        }
        if (body.id) {
            const r = db.providers.find(x => x.id === body.id)
            if (r) {
                r.provider_id = body.providerId
                r.base_url = body.baseUrl
                if (body.purposeModels) r.purpose_models = body.purposeModels
                return r
            }
        }
        const row: ProviderConfigRow = {
            id: nid('prov'),
            provider_id: body.providerId,
            base_url: body.baseUrl,
            api_key: '********',
            has_key: true,
            purpose_models: body.purposeModels ?? {},
            enabled: 1,
            created_at: now(),
        }
        db.providers.push(row)
        return row
    }
    if (method === 'POST' && seg[0] === 'settings' && seg[1] === 'providers' && seg[2] === 'test') {
        return { ok: true, sample: '（演示模式）你好，模型连接正常。' }
    }
    if (method === 'POST' && path === '/privacy/rules') {
        const body = (ctx.body ?? {}) as { add?: string[]; remove?: string[] }
        if (body.add) db.privacy = [...new Set([...db.privacy, ...body.add])]
        if (body.remove) db.privacy = db.privacy.filter(p => !body.remove!.includes(p))
        return { patterns: [...db.privacy], purged: body.remove ? { bookmarks: 0, snapshots: 0 } : null }
    }

    // ---------- 认证 / 导入 ----------
    if (method === 'POST' && path === '/auth/logout') return { ok: true }
    if (method === 'POST' && path === '/auth/password') {
        const body = (ctx.body ?? {}) as { oldPassword?: string; newPassword?: string }
        if (!body.oldPassword || !body.newPassword) return { error: 'old_new_password_required' }
        if (body.newPassword.length < 8) return { error: 'password_too_short_min_8' }
        return { changed: true }
    }
    if (method === 'DELETE' && seg[0] === 'auth' && seg[1] === 'tokens' && seg.length === 3) {
        db.tokens = db.tokens.filter(t => t.token_id !== seg[2])
        return { ok: true }
    }
    if (method === 'POST' && path === '/import/json') {
        const body = ctx.body as { bookmarks?: unknown[] } | null
        const n = Array.isArray(body?.bookmarks) ? body.bookmarks.length : 12
        return { restored: n, skipped: 0 }
    }
    if (method === 'POST' && path === '/bookmarks/ingest/html') {
        const n = (ctx.html?.match(/<a\s/g) ?? []).length || 18
        return { imported: n, skipped_duplicate: 2 }
    }
    return undefined
}

interface BookmarkDetailLike {
    cache?: { l1_summary?: string | null; l1_tags?: string[]; fail_reason?: string | null } | null
}

/** 免登录根路由（登录 / 首启设置）——演示模式任意密码可进 */
export function mockRootPost(path: string, body: unknown): unknown {
    if (path === '/auth/login') {
        const password = (body as { password?: string })?.password ?? ''
        if (!password) return { error: '密码不能为空' }
        return { token: 'mock-token-demo', tokenId: 'tok-demo' }
    }
    if (path === '/auth/register') {
        if (!db.registrationOpen) return { error: 'register_closed' }
        const b = (body as { username?: string; password?: string }) ?? {}
        if (!b.username || !b.password) return { error: '用户名与密码必填' }
        if (b.password.length < 8) return { error: 'password_too_short_min_8' }
        return { token: 'mock-token-demo', tokenId: 'tok-demo', username: b.username, displayName: null }
    }
    if (path === '/api/v1/admin/setup') return { token: 'mock-token-demo' }
    return { error: '未知的演示路由' }
}

/** 导出类接口：返回真实 blob，可下载打开 */
export function mockBlob(path: string): Blob {
    const p = path.split('?')[0] ?? ''
    // §10⑪ 快照净化查看（演示态）：演示专用净化页——结构与真实查看器一致（无脚本、内联样式）
    const snapView = p.match(/^\/snapshots\/([\w-]+)\/view$/)
    if (snapView) {
        const html = [
            '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
            '<title>演示快照（?mock）</title></head>',
            '<body style="font:15px/1.7 -apple-system,sans-serif;max-width:720px;margin:40px auto;padding:0 24px;color:#27272a">',
            '<div style="color:#a1a1aa;font-size:13px;margin-bottom:16px">📸 演示模式 · 净化视图（禁脚本/禁外联）</div>',
            '<h1 style="font-size:22px;margin:0 0 12px">这是一份演示快照</h1>',
            `<p>快照 <code>${snapView[1]}</code> 的真实内容需要在已连接服务端的实例中查看；`,
            '演示模式下展示此占位净化页。</p>',
            '<p style="color:#71717a">真实快照由扩展 <code>chrome.pageCapture.captureMHTML</code> 捕获，',
            '服务端解析并消毒后在此展示——原始页面脚本与外联资源均被移除。</p>',
            '</body></html>',
        ].join('\n')
        return new Blob([html], { type: 'text/html' })
    }
    // D61 资料库封面（演示态：确定性 SVG 占位图）与 Markdown 导出
    const coverMatch = p.match(/^\/api\/v1\/materials\/([\w-]+)\/cover$/) ?? p.match(/^\/materials\/([\w-]+)\/cover$/)
    if (coverMatch) {
        const svg = [
            '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">',
            '<rect width="640" height="360" fill="#e4e4e7"/>',
            '<circle cx="320" cy="180" r="72" fill="#d4d4d8"/>',
            '<circle cx="298" cy="160" r="12" fill="#a1a1aa"/>',
            '<circle cx="342" cy="160" r="12" fill="#a1a1aa"/>',
            '<path d="M290 200 Q320 226 350 200" stroke="#a1a1aa" stroke-width="8" fill="none" stroke-linecap="round"/>',
            '</svg>',
        ].join('')
        return new Blob([svg], { type: 'image/svg+xml' })
    }
    const exportMatch =
        p.match(/^\/api\/v1\/materials\/([\w-]+)\/export$/) ?? p.match(/^\/materials\/([\w-]+)\/export$/)
    if (exportMatch) {
        const m = db.materials.find(x => x.id === exportMatch[1])
        const b = m ? db.bookmarks.find(x => x.id === m.bookmark_id) : undefined
        const cache = (b as (Bookmark & { cache?: { l1_summary?: string } }) | undefined)?.cache
        const md = [
            '---',
            `title: "${b?.title ?? '演示条目'}"`,
            `source: "${b?.url_canonical ?? ''}"`,
            `kind: ${m?.type ?? 'article'}`,
            `collected: "${m?.created_at ?? now()}"`,
            '---',
            '',
            `# ${b?.title ?? '演示条目'}`,
            '',
            ...(cache?.l1_summary ? [`> ${cache.l1_summary}`, ''] : []),
            '（演示模式导出：真机导出包含已存全文与来源链接。）',
            '',
            '---',
            '',
            `原文：${b?.url_raw ?? ''}`,
            '',
        ].join('\n')
        return new Blob([md], { type: 'text/markdown' })
    }
    const adminExport = p.match(/^\/admin\/users\/([\w-]+)\/export$/)
    if (adminExport || p.endsWith('/export/user') || p.endsWith('/export/json')) {
        const account = adminExport ? (db.users.find(user => user.id === adminExport[1]) ?? null) : null
        const payload = {
            format: 'my-favorites-user-data',
            format_version: 1,
            exported_at: now(),
            account,
            folders: db.folders,
            bookmarks: db.bookmarks,
            caches: [],
            materials: db.materials,
        }
        return new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    }
    const rows = db.bookmarks.map(b => `<DT><A HREF="${b.url_canonical}">${b.title}</A>`).join('\n')
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n${rows}\n</DL><p>`
    return new Blob([html], { type: 'text/html' })
}

/**
 * D105 失效检测后台任务（演示态）：内存任务 + 按时间惰性推进（每条约 400ms），
 * 轮询 /maintenance/links/status 时按流逝时间补齐进度——与真实服务端「后台运行、
 * 快照查询」的交互形态一致，进度不依赖组件生命周期。
 */
interface MockLinkTask extends LinkCheckTaskView {
    targets: Bookmark[]
}
let mockLinkTask: MockLinkTask | null = null
let mockLinkRecent: LinkCheckStatus['recent'] = []

const MOCK_LINK_PACE_MS = 400

/** 按已流逝时间把任务推进到应有的进度（终态一次性收敛，重复调用幂等） */
function advanceMockLinkTask(): LinkCheckTaskView {
    const t = mockLinkTask!
    if (t.status === 'done' || t.status === 'stopped' || t.status === 'failed') return t
    // 推进到当前时刻（停止也要先结算在途进度——与真实服务端「在途批次完成后收尾」一致）
    const applyDue = (): void => {
        const due = Math.min(t.total, Math.floor((Date.now() - new Date(t.started_at).getTime()) / MOCK_LINK_PACE_MS))
        for (let i = t.checked; i < due; i++) {
            const b = t.targets[i % Math.max(t.targets.length, 1)]
            if (!b) break
            let verdict: 'normal' | 'suspect' | 'dead' = 'normal'
            if (b.status === 'dead') verdict = 'dead'
            else if (cacheFail(b)?.startsWith('403')) verdict = 'suspect'
            else if (i % 17 === 5) verdict = 'suspect' // 确定性伪随机（演示节奏）
            if (verdict === 'dead') t.dead += 1
            else if (verdict === 'suspect') t.suspect += 1
            else t.normal += 1
            t.checked += 1
            mockLinkRecent.unshift({ title: b.title, host: hostOf(b.url_canonical), verdict, detail: '演示进度' })
        }
        mockLinkRecent = mockLinkRecent.slice(0, 8)
    }
    if (t.status === 'stopping') {
        applyDue()
        t.status = 'stopped'
        t.finished_at = now()
        return t
    }
    applyDue()
    if (t.checked >= t.total) {
        t.status = 'done'
        t.finished_at = now()
    }
    return t
}

/** D89 目录资料扫描 SSE 的演示版：子树候选按索引确定性给出 新增 / 非内容页 / 失败 */
export async function* mockMaterialScanStream(
    folderId: string,
    limit: number,
): AsyncGenerator<{ event: 'start' | 'item' | 'done' | 'error'; data: Record<string, unknown> }> {
    const ids = subtreeIds(folderId)
    const existing = new Set(db.materials.map(m => m.bookmark_id))
    const candidates = db.bookmarks.filter(b => ids.has(b.folder_id) && b.is_private !== 1 && !existing.has(b.id))
    const take = candidates.slice(0, Math.min(limit, 12))
    await sleep(350)
    yield { event: 'start', data: { limit } }
    let created = 0
    let notContent = 0
    const failed: Array<{ id: string; title: string; url: string; reason: string }> = []
    for (let i = 0; i < take.length; i++) {
        const b = take[i]!
        await sleep(150 + Math.random() * 250)
        let status: 'created' | 'not_content' | 'failed' = 'created'
        let reason: string | undefined
        if (b.status === 'dead' || i % 7 === 3) {
            status = 'failed'
            reason =
                b.status === 'dead' ? 'crawl_failed:Error: HTTP 404' : 'crawl_failed:Error: timeout of 10000ms exceeded'
        } else if (i % 4 === 2) {
            status = 'not_content'
            reason = 'not_content_page'
        }
        if (status === 'created') {
            created += 1
            const path = (() => {
                try {
                    return new URL(b.url_canonical).pathname
                } catch {
                    return ''
                }
            })()
            const type: MockMaterial['type'] = /\.(jpe?g|png|webp|gif)(\?|#|$)/i.test(path)
                ? 'image'
                : /bilibili\.com\/video|youtube\.com\/watch|youtu\.be|b23\.tv/i.test(b.url_canonical)
                  ? 'video'
                  : 'article'
            db.materials.push({
                id: nid('mat'),
                bookmark_id: b.id,
                type,
                category: mockCategory(b),
                created_at: now(),
                signals: [],
                textLen: type === 'article' ? 1200 + (b.id.length % 5) * 200 : 0,
                cover: type !== 'article',
            })
        } else if (status === 'not_content') {
            notContent += 1
        } else {
            failed.push({ id: b.id, title: b.title, url: b.url_canonical, reason: reason ?? 'crawl_failed' })
        }
        yield {
            event: 'item',
            data: { id: b.id, title: b.title, url: b.url_canonical, status, reason, done: i + 1, total: take.length },
        }
    }
    yield {
        event: 'done',
        data: {
            total: take.length,
            processed: take.length,
            created,
            notContent,
            skipped: 0,
            failed,
            remaining: Math.max(0, candidates.length - take.length),
        },
    }
}

function hostOf(url: string): string {
    try {
        return new URL(url).host
    } catch {
        return url
    }
}

/** 供连接状态展示 */
export const MOCK_SERVER_INFO = {
    ok: true,
    form: 'demo',
    version: '0.3.2-mock',
    deployMode: 'unified' as const,
    registrationOpen: true,
}
