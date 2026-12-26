/**
 * D251：MCP 显式转资料与资料 Markdown 导出。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeEnv, json, type TestEnv } from '../test-env'
import { MCP_CONVERT_BATCH, MCP_EXPORT_BATCH } from '../../src/services/materials/mcp'

let env: TestEnv
const longText = 'MCP 转资料验证正文，需要超过文章入库字数门槛。'.repeat(20)

const rpc = async (body: Record<string, unknown>): Promise<Response> =>
    env.app.request('/api/v1/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })

const callTool = async (
    name: string,
    args: Record<string, unknown> = {},
): Promise<{ isError?: boolean; text: string; data: Record<string, unknown> }> => {
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    const out = (await json(res)) as { result: { content: Array<{ text: string }>; isError?: boolean } }
    const text = out.result.content[0]?.text ?? ''
    let data: Record<string, unknown> = {}
    try {
        data = JSON.parse(text) as Record<string, unknown>
    } catch {
        data = {}
    }
    return { isError: out.result.isError, text, data }
}

beforeAll(() => {
    env = makeEnv(null, true)
})

afterAll(() => env.cleanup())

describe('D251 MCP 转资料与资料导出', () => {
    it('bookmarks_convert 把有正文的书签建成资料，再次调用返回 already', async () => {
        const folder = env.store.ensurePath(['D251转资料'])
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://d251.example/article',
            urlCanonical: 'https://d251.example/article',
            title: 'D251 示例文章',
        })
        env.store.upsertCache({
            bookmarkId: bm.id,
            l2Text: longText,
            fetchedVia: 'extension_capture',
        })

        const first = await callTool('bookmarks_convert', { id: bm.id })
        expect(first.isError).toBeFalsy()
        expect(first.data.converted).toBe(1)
        const item = (first.data.items as Array<Record<string, unknown>>)[0]!
        expect(item.status).toBe('created')
        expect(item.material_id).toBeTruthy()
        expect(env.store.getActiveMaterialByBookmark(bm.id)?.id).toBe(item.material_id)

        const again = await callTool('bookmarks_convert', { id: bm.id })
        expect(again.isError).toBeFalsy()
        expect(again.data.already).toBe(1)
    })

    it('私密书签不能转资料；缺 id 与超量批次失败', async () => {
        const folder = env.store.ensurePath(['D251私密'])
        const priv = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://d251.example/private',
            urlCanonical: 'https://d251.example/private',
            title: '私密页',
        })
        env.store.updateBookmark(priv.id, { is_private: 1 })
        const denied = await callTool('bookmarks_convert', { id: priv.id })
        expect(denied.isError).toBeFalsy()
        expect(denied.data.failed).toBe(1)
        expect(((denied.data.items as Array<{ reason: string }>)[0]!.reason)).toBe('privacy_domain')
        expect(env.store.getActiveMaterialByBookmark(priv.id)).toBeUndefined()

        expect((await callTool('bookmarks_convert', {})).text).toContain('bookmark_id_required')
        const tooMany = await callTool('bookmarks_convert', {
            ids: Array.from({ length: MCP_CONVERT_BATCH + 1 }, (_, i) => `id-${i}`),
        })
        expect(tooMany.isError).toBe(true)
        expect(tooMany.text).toContain('convert_batch_too_large')
    })

    it('materials_export 返回与单条导出同源的 Markdown；私密资料不导出', async () => {
        const search = await callTool('materials_search', { q: 'D251 示例文章' })
        const material = (search.data.materials as Array<{ id: string; title: string }>)[0]
        expect(material).toBeTruthy()

        const exported = await callTool('materials_export', { id: material!.id })
        expect(exported.isError).toBeFalsy()
        expect(String(exported.data.markdown)).toContain('# D251 示例文章')
        expect(String(exported.data.markdown)).toContain(longText)
        expect((exported.data.items as Array<{ filename: string }>)[0]!.filename).toContain('.md')

        const folder = env.store.ensurePath(['D251私密资料'])
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://d251.example/secret-article',
            urlCanonical: 'https://d251.example/secret-article',
            title: '私密资料',
        })
        env.store.upsertCache({ bookmarkId: bm.id, l2Text: longText, fetchedVia: 'extension_capture' })
        env.store.upsertMaterial({ bookmarkId: bm.id, type: 'article', signals: [], meta: { textLen: longText.length } })
        env.store.updateBookmark(bm.id, { is_private: 1 })
        const secret = env.store.getMaterialByBookmark(bm.id)
        const hidden = await callTool('materials_export', { id: secret!.id })
        expect(hidden.isError).toBe(true)
        expect(hidden.text).toContain('nothing_to_export')
    })

    it('关闭知识库导出后批量导出失败，单条导出仍可用', async () => {
        env.store.setPref('modules', { navsite: true, ai: true, kbexport: false })
        const batch = await callTool('materials_export', { q: 'D251' })
        expect(batch.isError).toBe(true)
        expect(batch.text).toContain('module_disabled')

        const search = await callTool('materials_search', { q: 'D251 示例文章' })
        const id = (search.data.materials as Array<{ id: string }>)[0]!.id
        const single = await callTool('materials_export', { id })
        expect(single.isError).toBeFalsy()
        expect(String(single.data.markdown)).toContain('# D251 示例文章')

        env.store.setPref('modules', { navsite: true, ai: true, kbexport: true })
        const ok = await callTool('materials_export', { q: 'D251 示例文章', limit: MCP_EXPORT_BATCH })
        expect(ok.isError).toBeFalsy()
        expect(Number(ok.data.count)).toBeGreaterThanOrEqual(1)
    })
})
