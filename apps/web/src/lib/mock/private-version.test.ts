import { expect, it } from 'vitest'
import { db, seed } from './db'
import { handleSensitive } from './handlers/sensitive'
import { handleOrganize } from './handlers/organize'
import { projectMockVersionDetail } from './version-view'

it('D174 演示态按实际方向记录连续撤销，关闭私密隐藏全部历史', () => {
    Object.assign(db, seed())
    const item = db.bookmarks.find(b => b.is_private !== 1)!
    const ctx = { query: new URLSearchParams(), headers: { 'X-MF-Private': '1' } }
    const path = '/sensitive/audit/mark'
    handleSensitive('POST', path, [], { ...ctx, body: { bookmarkIds: [item.id] } }, path)
    for (const op of ['标记私密', '取消私密', '标记私密']) {
        const v = db.versions[0]!
        expect(projectMockVersionDetail(v, ctx, 10, 0).actions.map(a => a.op)).toEqual([op])
        expect(projectMockVersionDetail(v, { query: ctx.query }, 10, 0).visibleTotal).toBe(0)
        expect(item.is_private).toBe(op === '标记私密' ? 1 : 0)
        const route = '/organize/rollback/' + v.id
        handleOrganize('POST', route, ['organize', 'rollback', v.id], ctx, route)
    }
})
