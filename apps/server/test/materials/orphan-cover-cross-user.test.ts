/**
 * D134 回归：孤儿封面清理跨用户误删。
 * materials 目录全实例共享；旧实现逐用户库判孤儿，第一个用户的 sweep 会删掉其他用户的封面
 * （DB 行还在、GET /cover 404）。修复 = 判定跨主库 + 全部用户库（makeCoverExistsAnywhere）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import { runAsUser } from '../../src/db/tenancy'
import { sweepOrphanCovers, makeCoverExistsAnywhere } from '../../src/services/materials/materials'

let env: TestEnv | undefined
afterEach(() => {
    env?.cleanup()
    env = undefined
})

/** 在指定用户库建一条带封面的 material（raw insert：测试只关心存在性判定） */
function seedMaterialWithCover(userId: string | null, materialId: string) {
    const seed = () => {
        const db = env!.store.db
        const bmId = `bm-${materialId}`
        const folderId = `folder-${materialId}`
        const now = new Date().toISOString()
        db.prepare(`INSERT INTO folders (id, name, created_at) VALUES (?, ?, ?)`).run(folderId, materialId, now)
        db.prepare(
            `INSERT INTO bookmarks (id, folder_id, url_raw, url_canonical, title, added_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(bmId, folderId, `https://example.com/${materialId}`, `https://example.com/${materialId}`, materialId, now, now)
        db.prepare(
            `INSERT INTO material (id, bookmark_id, type, created_at, updated_at) VALUES (?, ?, 'article', ?, ?)`,
        ).run(materialId, bmId, now, now)
    }
    if (userId) runAsUser(userId, seed)
    else seed()
    const dir = path.join(env!.dataDir, 'materials')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${materialId}.jpg`), 'fake-cover')
}

describe('D134：孤儿封面清理不得跨用户误删', () => {
    it('用户 B 的封面：跨库判定保留；单库判定（旧行为）确实误删', () => {
        env = makeEnv(null)
        const userB = env.registry.createUser('cover-user-b', 'hash', null, 'user')
        env.userDbs.dbFor(userB.id)
        seedMaterialWithCover(userB.id, 'mat-b')
        seedMaterialWithCover(null, 'mat-main')
        // 真孤儿：任何库都没有行
        const orphanDir = path.join(env.dataDir, 'materials')
        fs.writeFileSync(path.join(orphanDir, 'mat-orphan.jpg'), 'fake')

        // 旧行为对照：只用主库判定 → 用户 B 的封面被当孤儿（回退验证）
        const singleStore = (id: string) => Boolean(env!.store.getMaterial(id) || env!.store.materialExists(id))
        const wrongSwept = sweepOrphanCovers(env.dataDir, singleStore)
        expect(wrongSwept).toBe(2) // mat-b 与 mat-orphan 都被删——这正是缺陷
        expect(fs.existsSync(path.join(orphanDir, 'mat-b.jpg'))).toBe(false)

        // 修复后：重建文件，跨库判定只删真孤儿
        fs.writeFileSync(path.join(orphanDir, 'mat-b.jpg'), 'fake-cover')
        fs.writeFileSync(path.join(orphanDir, 'mat-orphan.jpg'), 'fake')
        const exists = makeCoverExistsAnywhere(env.store, env.registry.listUserIds())
        const swept = sweepOrphanCovers(env.dataDir, exists)
        expect(swept).toBe(1)
        expect(fs.existsSync(path.join(orphanDir, 'mat-b.jpg'))).toBe(true)
        expect(fs.existsSync(path.join(orphanDir, 'mat-main.jpg'))).toBe(true)
        expect(fs.existsSync(path.join(orphanDir, 'mat-orphan.jpg'))).toBe(false)
    })
})
