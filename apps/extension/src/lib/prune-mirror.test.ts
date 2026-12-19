/**
 * D233 / D247：清理不得把业务目录拆到书签栏；误升目录按身份收回，同名不再放弃。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

type BmNode = {
    id: string
    title: string
    parentId?: string
    url?: string
    children?: BmNode[]
}

const mocks = vi.hoisted(() => ({
    api: vi.fn(),
    getConfig: vi.fn(),
    saveConfig: vi.fn(),
    browser: {
        storage: { local: { get: vi.fn(), set: vi.fn() } },
        bookmarks: {
            getTree: vi.fn(),
            get: vi.fn(),
            getChildren: vi.fn(),
            create: vi.fn(),
            move: vi.fn(),
            remove: vi.fn(),
            removeTree: vi.fn(),
        },
    },
}))

vi.mock('wxt/browser', () => ({ browser: mocks.browser }))
vi.mock('./api', () => ({
    api: mocks.api,
    getConfig: mocks.getConfig,
    saveConfig: mocks.saveConfig,
    trackEvent: vi.fn(),
}))
vi.mock('./executor', () => ({ withBrowserExecutor: async (fn: () => Promise<unknown>) => fn() }))
vi.mock('./browser-write-pause', () => ({ assertConnectionIdentity: async () => ({}) }))

const folders = [
    { id: 'dev', name: '开发', parent_id: null, root: 'bar' },
    { id: 'tech', name: '技术开发', parent_id: 'dev', root: 'bar' },
    { id: 'fe', name: '前端开发', parent_id: 'tech', root: 'bar' },
    { id: 'ai-dev', name: '人工智能与数据', parent_id: 'dev', root: 'bar' },
    { id: 'data', name: '数据', parent_id: null, root: 'bar' },
    { id: 'ai-data', name: '人工智能与数据', parent_id: 'data', root: 'bar' },
    { id: 'biz', name: '商业', parent_id: null, root: 'bar' },
    { id: 'ai-biz', name: '人工智能与数据', parent_id: 'biz', root: 'bar' },
    { id: 'inbox', name: '📥 收纳盒', parent_id: null, root: 'bar', is_system_inbox: 1 },
]

let nodes: Map<string, BmNode>
let seq: number
let stored: Record<string, unknown>
let folderIdentities: Array<{ browser_folder_id: string; app_folder_id: string; app_exists: boolean }>
let bookmarkIdentities: Array<{
    browser_bookmark_id: string
    app_bookmark_id: string
    app_exists: boolean
    folder_id: string | null
}>

function snapshot(node: BmNode): BmNode {
    return {
        id: node.id,
        title: node.title,
        parentId: node.parentId,
        url: node.url,
        children: node.url ? undefined : (node.children ?? []).map(child => snapshot(child)),
    }
}

function find(id: string): BmNode {
    const node = nodes.get(id)
    if (!node) throw new Error(`missing ${id}`)
    return node
}

function attach(parent: BmNode, child: BmNode, index?: number) {
    child.parentId = parent.id
    parent.children = parent.children ?? []
    if (typeof index === 'number') parent.children.splice(index, 0, child)
    else parent.children.push(child)
}

function detach(node: BmNode) {
    if (!node.parentId) return
    const parent = find(node.parentId)
    parent.children = (parent.children ?? []).filter(child => child.id !== node.id)
}

function seed(barChildren: BmNode[], otherChildren: BmNode[] = []) {
    nodes = new Map()
    seq = 100
    const bar: BmNode = { id: '1', title: '收藏夹栏', children: [] }
    const other: BmNode = { id: '2', title: '其他收藏夹', children: [] }
    const mobile: BmNode = { id: '3', title: '移动收藏夹', children: [] }
    const root: BmNode = { id: '0', title: '', children: [bar, other, mobile] }
    for (const node of [root, bar, other, mobile]) nodes.set(node.id, node)
    const materialize = (parent: BmNode, spec: BmNode) => {
        const node: BmNode = { id: spec.id, title: spec.title, url: spec.url, children: spec.url ? undefined : [] }
        nodes.set(node.id, node)
        attach(parent, node)
        for (const child of spec.children ?? []) materialize(node, child)
    }
    for (const child of barChildren) materialize(bar, child)
    for (const child of otherChildren) materialize(other, child)
    mocks.browser.bookmarks.getTree.mockImplementation(async () => [snapshot(root)])
    mocks.browser.bookmarks.getChildren.mockImplementation(async (id: string) =>
        (find(id).children ?? []).map(child => snapshot({ ...child, children: undefined })),
    )
    mocks.browser.bookmarks.get.mockImplementation(async (id: string) => [snapshot(find(id))])
    mocks.browser.bookmarks.create.mockImplementation(async ({ parentId, title }: { parentId: string; title: string }) => {
        const node: BmNode = { id: `n${++seq}`, title, children: [] }
        nodes.set(node.id, node)
        attach(find(parentId), node)
        return snapshot(node)
    })
    mocks.browser.bookmarks.move.mockImplementation(async (id: string, { parentId }: { parentId: string }) => {
        const node = find(id)
        detach(node)
        attach(find(parentId), node)
        return snapshot(node)
    })
    mocks.browser.bookmarks.removeTree.mockImplementation(async (id: string) => {
        const node = find(id)
        const drop = (cur: BmNode) => {
            for (const child of cur.children ?? []) drop(child)
            nodes.delete(cur.id)
        }
        detach(node)
        drop(node)
    })
}

const barTitles = () => (find('1').children ?? []).map(n => n.title)
const childTitles = (id: string) => (find(id).children ?? []).map(n => n.title)
const findByTitle = (parentId: string, title: string) =>
    (find(parentId).children ?? []).find(n => n.title === title)

beforeEach(() => {
    vi.resetModules()
    vi.resetAllMocks()
    stored = { mfDeviceId: 'device-1' }
    folderIdentities = []
    bookmarkIdentities = []
    mocks.browser.storage.local.get.mockImplementation(async (key: string) => ({ [key]: stored[key] }))
    mocks.browser.storage.local.set.mockImplementation(async (patch: Record<string, unknown>) => {
        Object.assign(stored, patch)
    })
    mocks.api.mockImplementation(async (path: string) => {
        if (path === '/folders') return structuredClone(folders)
        if (path.startsWith('/browser/folder-identities')) return { identities: folderIdentities }
        if (path.startsWith('/browser/identities')) return { identities: bookmarkIdentities }
        throw new Error(`Unexpected API ${path}`)
    })
})

describe('pruneEmptyMirrorFolders D247', () => {
    it('不得拆开栏上名叫「收藏夹」的业务目录', async () => {
        seed([
            {
                id: 'user-fav',
                title: '收藏夹',
                children: [{ id: 'nested', title: '前端开发', children: [] }],
            },
        ])
        const { pruneEmptyMirrorFolders } = await import('./device')
        await pruneEmptyMirrorFolders()
        expect(barTitles()).toEqual(['收藏夹'])
        expect(childTitles('user-fav')).toEqual(['前端开发'])
        expect(barTitles()).not.toContain('开发')
    })

    it('mf-整理 的子目录回到库内完整路径，不得摊到书签栏', async () => {
        seed([
            { id: 'dev-bar', title: '开发', children: [] },
            {
                id: 'mf',
                title: 'mf-整理',
                children: [{ id: 'fe-mf', title: '前端开发', children: [{ id: 'bm1', title: 'MDN', url: 'https://developer.mozilla.org/' }] }],
            },
        ])
        folderIdentities = [
            { browser_folder_id: 'dev-bar', app_folder_id: 'dev', app_exists: true },
            { browser_folder_id: 'fe-mf', app_folder_id: 'fe', app_exists: true },
        ]
        const { pruneEmptyMirrorFolders } = await import('./device')
        await pruneEmptyMirrorFolders()
        expect(barTitles()).toEqual(['开发'])
        expect(childTitles('dev-bar')).toEqual(['技术开发'])
        const tech = find('dev-bar').children?.[0]
        expect(tech?.title).toBe('技术开发')
        expect(childTitles(tech!.id)).toEqual(['前端开发'])
        const fe = tech?.children?.[0]
        expect(childTitles(fe!.id)).toEqual(['MDN'])
        expect(barTitles()).not.toContain('mf-整理')
    })

    it('空的「移动收藏夹」副本删除；非空副本内容回到移动根，不摊到栏上', async () => {
        seed([
            { id: 'empty-mobile', title: '移动收藏夹', children: [] },
            {
                id: 'filled-mobile',
                title: '移动收藏夹',
                children: [{ id: 'm1', title: '手机页', url: 'https://m.example/' }],
            },
            { id: 'dev-bar', title: '开发', children: [] },
        ])
        const { pruneEmptyMirrorFolders } = await import('./device')
        await pruneEmptyMirrorFolders()
        expect(barTitles()).toEqual(['开发'])
        expect(childTitles('3')).toEqual(['手机页'])
    })

    it('同名歧义目录按身份收回，不再留在栏上', async () => {
        seed([
            { id: 'dev-bar', title: '开发', children: [] },
            { id: 'data-bar', title: '数据', children: [] },
            { id: 'fe-bar', title: '前端开发', children: [{ id: 'bm1', title: 'MDN', url: 'https://developer.mozilla.org/' }] },
            { id: 'ai-bar', title: '人工智能与数据', children: [{ id: 'bm-ai', title: '模型', url: 'https://ai.example/' }] },
        ])
        folderIdentities = [
            { browser_folder_id: 'dev-bar', app_folder_id: 'dev', app_exists: true },
            { browser_folder_id: 'data-bar', app_folder_id: 'data', app_exists: true },
            { browser_folder_id: 'fe-bar', app_folder_id: 'fe', app_exists: true },
            { browser_folder_id: 'ai-bar', app_folder_id: 'ai-dev', app_exists: true },
        ]
        const { pruneEmptyMirrorFolders } = await import('./device')
        await pruneEmptyMirrorFolders()
        expect(barTitles()).toEqual(['开发', '数据'])
        expect(childTitles('dev-bar')).toEqual(['技术开发', '人工智能与数据'])
        const ai = findByTitle('dev-bar', '人工智能与数据')
        expect(childTitles(ai!.id)).toEqual(['模型'])
        expect(barTitles()).not.toContain('人工智能与数据')
        expect(barTitles()).not.toContain('前端开发')
    })

    it('同名合并到栏上的文件夹按书签身份拆回各自原目录', async () => {
        seed([
            { id: 'dev-bar', title: '开发', children: [] },
            { id: 'data-bar', title: '数据', children: [] },
            { id: 'biz-bar', title: '商业', children: [] },
            {
                id: 'ai-merged',
                title: '人工智能与数据',
                children: [
                    { id: 'bm-dev', title: '开发侧', url: 'https://dev.example/' },
                    { id: 'bm-data', title: '数据侧', url: 'https://data.example/' },
                    { id: 'bm-biz', title: '商业侧', url: 'https://biz.example/' },
                ],
            },
        ])
        folderIdentities = [
            { browser_folder_id: 'dev-bar', app_folder_id: 'dev', app_exists: true },
            { browser_folder_id: 'data-bar', app_folder_id: 'data', app_exists: true },
            { browser_folder_id: 'biz-bar', app_folder_id: 'biz', app_exists: true },
        ]
        bookmarkIdentities = [
            { browser_bookmark_id: 'bm-dev', app_bookmark_id: 'a1', app_exists: true, folder_id: 'ai-dev' },
            { browser_bookmark_id: 'bm-data', app_bookmark_id: 'a2', app_exists: true, folder_id: 'ai-data' },
            { browser_bookmark_id: 'bm-biz', app_bookmark_id: 'a3', app_exists: true, folder_id: 'ai-biz' },
        ]
        const { pruneEmptyMirrorFolders } = await import('./device')
        await pruneEmptyMirrorFolders()
        expect(barTitles()).toEqual(['开发', '数据', '商业'])
        expect(childTitles(findByTitle('dev-bar', '人工智能与数据')!.id)).toEqual(['开发侧'])
        expect(childTitles(findByTitle('data-bar', '人工智能与数据')!.id)).toEqual(['数据侧'])
        expect(childTitles(findByTitle('biz-bar', '人工智能与数据')!.id)).toEqual(['商业侧'])
        expect(barTitles()).not.toContain('人工智能与数据')
    })

    it('合法根目录留在栏上，旧的一次性收回标记不再阻止再次收回', async () => {
        stored.mfD233FlattenRepair = true
        seed([
            { id: 'dev-bar', title: '开发', children: [] },
            { id: 'biz-bar', title: '商业', children: [] },
            { id: 'ai-bar', title: '人工智能与数据', children: [] },
        ])
        folderIdentities = [
            { browser_folder_id: 'dev-bar', app_folder_id: 'dev', app_exists: true },
            { browser_folder_id: 'biz-bar', app_folder_id: 'biz', app_exists: true },
            { browser_folder_id: 'ai-bar', app_folder_id: 'ai-dev', app_exists: true },
        ]
        const { pruneEmptyMirrorFolders } = await import('./device')
        await pruneEmptyMirrorFolders()
        expect(barTitles()).toEqual(['开发', '商业'])
        expect(childTitles('dev-bar')).toContain('人工智能与数据')
    })
})
