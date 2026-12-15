/**
 * D143：层级类目逐级建子目录——模型/规则返回「娱乐\视频」「A > B」这类带分隔符的类目名时，
 * ensureCategoryFolder 不再把整串当一个目录名落库，而是逐级复用已有目录、缺哪级补哪级；
 * 整串能命中已有目录（D99/D131 梯子）时仍优先复用，零漂移。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => env?.cleanup())

describe('ensureCategoryFolder 层级建目录（D143）', () => {
    it('反斜杠类目 → 顶级父 + 子目录，绝不再建「娱乐\\视频」单体目录', async () => {
        env = await makeEnv()
        const { store, pipeline } = env
        const target = pipeline.ensureCategoryFolder('娱乐\\视频')
        const leaf = store.getFolder(target.id)
        expect(leaf?.name).toBe('视频')
        expect(leaf?.parent_id).toBeTruthy()
        const parent = store.getFolder(leaf!.parent_id!)
        expect(parent?.name).toBe('娱乐')
        expect(parent?.parent_id).toBeNull()
        // 全库不存在把分隔符当名字一部分的目录
        expect(store.listFolders().some(f => /[\\／/]/.test(f.name))).toBe(false)
    })

    it('首级编号前缀复用已有目录（「娱乐」命中「E 娱乐」），只补建子级', async () => {
        env = await makeEnv()
        const { store, pipeline } = env
        const e = store.createFolder('E 娱乐', null, 'user')
        const before = store.listFolders().length
        const target = pipeline.ensureCategoryFolder('娱乐/短视频')
        expect(store.getFolder(target.id)?.parent_id).toBe(e.id)
        expect(store.listFolders().length).toBe(before + 1)
    })

    it('整串命中已有层级路径时直接复用，不新建（D131 梯子零漂移）', async () => {
        env = await makeEnv()
        const { store, pipeline } = env
        const movie = store.createFolder('影视', null, 'user')
        const short = store.createFolder('短视频', movie.id, 'user')
        const before = store.listFolders().length
        expect(pipeline.ensureCategoryFolder('影视/短视频').id).toBe(short.id)
        expect(store.listFolders().length).toBe(before)
    })

    it('单级类目行为不变：命中即复用，未命中建顶级', async () => {
        env = await makeEnv()
        const { store, pipeline } = env
        const dev = store.createFolder('B 开发', null, 'user')
        expect(pipeline.ensureCategoryFolder('开发').id).toBe(dev.id)
        const fresh = pipeline.ensureCategoryFolder('硬件')
        expect(store.getFolder(fresh.id)?.parent_id).toBeNull()
    })
})
