/**
 * D153 归类准确性：域名规则表修订 + 缓存不得压过规则 + 建议不播报幽灵落点
 *
 * 缘起：用户实测 juejin.cn（开发者社区）被 popup 推荐「阅读」——
 * ① 规则表把 juejin.cn 登记为「阅读」（内容形式 ≠ 领域）；
 * ② domain_cache 一旦写入就永久以 0.9 压过规则表，规则修订后也纠正不过来；
 * ③ 未落到现有目录时仍返回 folderPath=[类目]，页内提示/添加弹窗把它当真实落点播报。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => env?.cleanup())

const jsonHeaders = { 'content-type': 'application/json' }

async function folder(name: string): Promise<{ id: string; name: string }> {
    return (await (
        await env.app.request('/api/v1/folders', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ name }),
        })
    ).json()) as { id: string; name: string }
}

async function suggest(url: string, title = '首页') {
    const res = await env.app.request('/api/v1/bookmarks/suggest', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ url, title }),
    })
    expect(res.status).toBe(200)
    return (await res.json()) as {
        category: string
        confidence: number
        source: string
        folderId: string | null
        folderPath: string[]
        candidates: Array<{ folderId: string; name: string; confidence: number }>
        newCategorySuggestions: string[]
    }
}

describe('D153 域名规则表是类目语义权威', () => {
    it('juejin 类目为「开发/技术社区」：旧缓存（阅读）必须让位，不会落回阅读', async () => {
        env = makeEnv()
        await folder('开发')
        const read = await folder('阅读')
        env.store.bumpDomain('juejin.cn', '阅读') // 旧规则时期留下的缓存

        const r = await suggest('https://e.juejin.cn/', '掘金酱')
        expect(r.source).toBe('domain_map')
        expect(r.category).toBe('开发/技术社区')
        // D155：库里没有「技术社区」子目录 → 不默认落泛目录，推荐新建；绝不落回阅读
        expect(r.folderId).not.toBe(read.id)
        expect(r.newCategorySuggestions).toContain('开发/技术社区')
        // 失效旧缓存被清掉
        expect(env.store.lookupDomain('juejin.cn')).toBeUndefined()
    })

    it('单层规则命中后二次走 domain_cache 加速（github→开发不变）', async () => {
        env = makeEnv()
        const dev = await folder('开发')
        await suggest('https://github.com/a/b')
        expect(env.store.lookupDomain('github.com')).toBe('开发')

        const second = await suggest('https://github.com/a/c')
        expect(second.source).toBe('domain_cache')
        expect(second.folderId).toBe(dev.id)
        expect(second.confidence).toBe(0.9)
    })

    it('缓存目录已被删除/改名：清掉缓存行，按规则重新判定', async () => {
        env = makeEnv()
        env.store.bumpDomain('juejin.cn', '阅读') // 库里没有「阅读」目录
        const r = await suggest('https://juejin.cn/')
        expect(r.source).toBe('domain_map')
        // D155：类目回显完整层级（领域/站点类型）
        expect(r.category).toBe('开发/技术社区')
        expect(env.store.lookupDomain('juejin.cn')).toBeUndefined()
    })

    it('未落到现有目录：folderPath 为空，不向消费方播报幽灵落点', async () => {
        env = makeEnv()
        const r = await suggest('https://juejin.cn/')
        expect(r.category).toBe('开发/技术社区')
        expect(r.folderId).toBeNull()
        expect(r.folderPath).toEqual([])
        // D155：声明了站点类型但库里没有该子目录 → 给出「新建分类」建议（而非静默新建）
        expect(r.newCategorySuggestions).toContain('开发/技术社区')

        // POST /bookmarks 返回的 suggest 同样不伪造（页内轻提示 / 管理台添加弹窗读这个字段）
        const created = (await (
            await env.app.request('/api/v1/bookmarks', {
                method: 'POST',
                headers: jsonHeaders,
                body: JSON.stringify({ url: 'https://juejin.cn/post/9', title: '掘金文章' }),
            })
        ).json()) as { suggest?: { folderPath?: string[] } }
        expect(created.suggest?.folderPath).toEqual([])
    })

    it('收纳盒规则归位：juejin 落到「开发/技术社区」子目录（D155 准确新建层级）', async () => {
        env = makeEnv()
        const dev = await folder('开发')
        const inbox = (await (await env.app.request('/api/v1/inbox/setup', { method: 'POST' })).json()) as {
            id: string
        }
        const bm = (await (
            await env.app.request('/api/v1/bookmarks', {
                method: 'POST',
                headers: jsonHeaders,
                body: JSON.stringify({ url: 'https://juejin.cn/post/77', title: '前端架构', folderId: inbox.id }),
            })
        ).json()) as { id: string }

        const res = await env.app.request('/api/v1/inbox/process', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({}),
        })
        expect(res.status).toBe(200)
        // D155：按规则层级准确建出「开发/技术社区」，书签落子目录（不落泛目录「开发」）
        const landed = env.store.getFolder(env.store.getBookmark(bm.id)!.folder_id)
        expect(landed?.name).toBe('技术社区')
        expect(landed?.parent_id).toBe(dev.id)
        // 绝不建成带分隔符的单体目录
        expect(env.store.listFolders().some(f => /[\\／/]/.test(f.name))).toBe(false)
    })
})
