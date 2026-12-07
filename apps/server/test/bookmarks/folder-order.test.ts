/**
 * D111 回归锁：目录顺序 = 目录名的本地化自然序，不再照搬建目录先后。
 * 此前 listFolders 直接返回 SQL 的 sort 序；sort 是建目录时间片，真实库里「B10 工具」
 * 的建目录时间排在「B01」之后、「B02」之前，目录树就成了「B01、B10、B02…」。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => env?.cleanup())

interface FolderRow {
    id: string
    name: string
    parent_id: string | null
    is_system_inbox: number
}

async function createFolder(name: string, parentId?: string): Promise<FolderRow> {
    const res = await env.app.request('/api/v1/folders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, parentId }),
    })
    expect(res.status).toBe(201)
    return (await res.json()) as FolderRow
}

/** 把目录的 sort 改成指定的建目录时间片（复刻真实库里的建目录先后） */
function setSort(folderId: string, sort: number): void {
    env.store.db.prepare('UPDATE folders SET sort = ? WHERE id = ?').run(sort, folderId)
}

async function get(path: string): Promise<FolderRow[]> {
    const res = await env.app.request(`/api/v1${path}`)
    expect(res.status).toBe(200)
    return (await res.json()) as FolderRow[]
}

const namesUnder = (rows: FolderRow[], parentId: string | null) =>
    rows.filter(f => f.parent_id === parentId && f.is_system_inbox !== 1).map(f => f.name)

describe('目录顺序（D111：目录名本地化自然序）', () => {
    it('目录树按名称顺次：B10 排在 B09 之后，不随建目录先后', async () => {
        env = makeEnv(null)
        const parent = await createFolder('B 开发')
        // 建目录先后与名称顺序不一致，sort 取真实库的建目录时间片（B10 紧跟 B01 建立）
        const created: Array<[string, number]> = [
            ['B01 前端', 897127888],
            ['B10 工具', 897128021],
            ['B02 后端', 897128041],
            ['B03 数据库', 897128154],
            ['B09 安全', 897128290],
        ]
        for (const [name, sort] of created) {
            setSort((await createFolder(name, parent.id)).id, sort)
        }

        const expected = ['B01 前端', 'B02 后端', 'B03 数据库', 'B09 安全', 'B10 工具']
        // 管理台目录树
        expect(namesUnder(await get('/folders/tree'), parent.id)).toEqual(expected)
        // 扩展目录下拉、同步引擎读的 /folders 与树同序
        expect(namesUnder(await get('/folders'), parent.id)).toEqual(expected)
        // 服务端内部消费方（整理提示词的目录清单、导航站分组、导出）走同一入口
        expect(namesUnder(env.store.listFolders() as unknown as FolderRow[], parent.id)).toEqual(expected)
    })

    it('汉字按拼音；改名的目录即时落到新位置', async () => {
        env = makeEnv(null)
        const created = []
        for (const name of ['前端', '开发', '后端']) created.push(await createFolder(name))
        expect(namesUnder(await get('/folders/tree'), null)).toEqual(['后端', '开发', '前端'])

        // 「前端」改名「设计」（she）：排到「开发」（kai）之后
        const target = created[0]!
        const res = await env.app.request(`/api/v1/folders/${target.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: '设计' }),
        })
        expect(res.status).toBe(200)
        expect(namesUnder(await get('/folders/tree'), null)).toEqual(['后端', '开发', '设计'])
    })

    it('名称分不出先后的目录保持先建的在前，与 findFolderByName 取到同一行', async () => {
        env = makeEnv(null)
        const first = await createFolder('工具')
        const later = await createFolder('工具')
        setSort(first.id, 10)
        setSort(later.id, 20)

        const rows = env.store.listFolders().filter(f => f.name === '工具')
        expect(rows.map(f => f.id)).toEqual([first.id, later.id])
        expect(env.store.findFolderByName('工具')?.id).toBe(first.id)
        // 名称仅大小写不同同样分不出先后
        const upper = await createFolder('GitHub')
        const lower = await createFolder('github')
        setSort(upper.id, 30)
        setSort(lower.id, 40)
        const order = env.store.listFolders().map(f => f.id)
        expect(order.indexOf(upper.id)).toBeLessThan(order.indexOf(lower.id))
    })
})
