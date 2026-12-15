import { bookmarkGate } from '../../src/services/sensitive/sensitive'
import { expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import type { LlmClient } from '@mf/ai/llm-client'
import { EVAL_SAMPLE_LIBRARY, EVAL_FIXTURE_FOLDERS, type ClassifySample } from '@mf/shared/testing'
import { canonicalizeUrl } from '@mf/shared'
import { makeEnv } from '../test-env'

type Mode = 'rules' | 'mock' | 'timeout'

// 每条独立新库，避免 canonical 重复、目录学习和后台任务跨样本污染。
async function measure(s: ClassifySample, mode: Mode) {
    let calls = 0,
        crawls = 0
    const llm = {
        async chatJson(messages: { role: string; content: string }[]) {
            calls++
            if (mode === 'timeout') throw new Error('simulated timeout')
            const system = messages.find(m => m.role === 'system')?.content ?? ''
            const user = messages.find(m => m.role === 'user')!.content
            const topic = /github|gitlab/i.test(s.url + s.title)
                ? '开发'
                : /youtube|bilibili/i.test(s.url + s.title)
                  ? '视频'
                  : '学习'
            if (user.startsWith('URL:')) return { candidates: [{ category: topic, confidence: 0.95 }] }
            const input = JSON.parse(user)
            if (system.includes('合并语义相同'))
                return { topics: input.map((t: { name: string }) => ({ ...t, canonical: t.name })) }
            if (system.includes('书签目录规划助手'))
                return {
                    nodes: input.nodes.map((n: { key: string; name: string }) => ({
                        key: n.key,
                        reuseId: input.folders?.find((f: { path: string }) => f.path?.endsWith(n.name))?.id ?? null,
                        place: 'inside',
                    })),
                }
            return {
                results: (input.items ?? input).map((i: { index: number }) => ({
                    index: i.index,
                    use: 'site',
                    topic,
                    category: topic,
                    subtopic: '',
                    confidence: 0.95,
                    material: false,
                })),
            }
        },
    } as unknown as LlmClient
    const env = makeEnv(mode === 'rules' ? null : llm, true, {
        crawlFetcher: async () => {
            crawls++
            return { ok: false, status: 503, readBody: async () => Buffer.from(''), dispose: () => undefined }
        },
    })
    const { store, organizeTasks: tasks } = env
    const post = async (path: string, body: unknown = {}, status = 200) => {
        const res = await env.app.request('/api/v1' + path, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-mf-private': '1' },
            body: JSON.stringify(body),
        })
        const data = (await res.json()) as {
            id: string
            task: { id: string }
            error?: string
            folderPath?: string[]
            moved: unknown[]
            versionId?: string
        }
        expect(res.status, s.id + path + JSON.stringify(data)).toBe(status)
        return data
    }
    try {
        store.addPrivacyPattern('*.bank')
        store.addPrivacyPattern('*.local')
        store.setPref('organize_prefer_existing_dirs', s.preferExistingDirs ?? true)
        const seed = (path: string[]) => {
            let parent: string | null = null
            for (const name of path) {
                const existing = store.listFolders().find(f => f.name === name && f.parent_id === parent)
                parent = (existing ?? store.createFolder(name, parent, 'user', false)).id
            }
            return parent!
        }
        for (const path of s.seedFolders ?? EVAL_FIXTURE_FOLDERS.map(f => f.path)) seed(path)
        const inbox = store.inboxFolder() ?? store.createFolder('📥 收纳盒', null, 'user', true)
        const explicit = !!s.userSpecifiedFolder || s.tags?.includes('user_specified')
        // 显式选目录组验证书签落点。D101 默认会移走视频/图片，默认策略另在创建接口回归。
        if (explicit) store.setPref('material_bookmark_policy', 'keep')
        const source = seed(explicit && s.folderPath.length ? s.folderPath : [s.userSpecifiedFolder ?? '评测来源'])
        const bm = explicit
            ? store.getBookmark(
                  (await post('/bookmarks', { url: s.url, title: s.title, folderId: source, userChoice: true }, 201))
                      .id,
              )!
            : store.createBookmark({
                  folderId: source,
                  urlRaw: s.url,
                  urlCanonical: canonicalizeUrl(s.url)?.canonical ?? s.url,
                  title: s.title,
              })
        expect(bm.folder_id).toBe(source)
        const current = () => store.getBookmark(bm.id)!
        const path = () => store.folderPath(current().folder_id).join('/')
        const folders = () =>
            store
                .listFolders()
                .map(f => f.id)
                .sort()
        const suggest = await post('/bookmarks/suggest', { url: s.url, title: s.title })
        const evidence = {
            id: s.id,
            mode,
            split: s.split ?? 'debug',
            explicit: !!explicit,
            expected: s.acceptableFolderPaths?.length
                ? s.acceptableFolderPaths.map(p => p.join('/'))
                : s.acceptableCategories,
            fullPath: !!s.acceptableFolderPaths?.length,
            suggest: suggest.folderPath,
        }
        const before = folders()
        const original = path()
        if (bookmarkGate(store)(bm)) {
            const denied = await post('/organize/tasks', { folderId: source, preview: true, requestId: s.id }, 400)
            expect(denied.error).toBe('empty_scope')
            expect(path()).toBe(original)
            store.moveBookmark(bm.id, inbox.id)
            const held = await post('/inbox/process', { bookmarkIds: [bm.id] })
            expect(held.moved).toEqual([])
            expect(current().folder_id).toBe(inbox.id)
            expect(folders()).toEqual(before)
            expect(calls + crawls).toBe(0)
            return { ...evidence, status: 'protected', calls, crawls, undone: false }
        }
        const taskId = (await post('/organize/tasks', { folderId: source, preview: true, requestId: s.id }, 202)).task
            .id
        await tasks.idle()
        const status = store.getOrganizeTask(taskId)!
        const item = store.getOrganizeTaskItemByBookmark(taskId, bm.id)
        expect(folders()).toEqual(before)
        expect(path()).toBe(original)
        expect(current().materialized_at).toBeNull()
        let planned = original,
            applied = original,
            converted = false,
            undone = false,
            created = 0
        if (status.status === 'completed_with_issues' || status.status === 'completed') {
            // 无可应用动作时现有规划器直接结束，必须证明未写入变更。
            expect(store.taskVersions(taskId)).toHaveLength(0)
            expect(status.moved + status.converted).toBe(0)
            expect(store.getOrganizeTaskItemByBookmark(taskId, bm.id)?.plan_decision ?? '').not.toMatch(
                /^(move|convert)$/,
            )
        } else {
            expect(status.status, s.id + ': ' + status.error).toBe('review')
            const preview = tasks.previewTree(taskId)
            const sample = tasks.previewSampleItems(taskId, 10).items.find(i => i.bookmarkId === bm.id)
            if (preview.summary.move) {
                expect(sample?.toPath).toBeTruthy()
                planned = sample!.toPath!.split(' / ').join('/')
            }
            if (!preview.summary.move && !preview.summary.convert) {
                expect(preview.summary.keep).toBe(1)
                const denied = await post('/organize/tasks/' + taskId + '/apply', {}, 409)
                expect(denied.error).toBe('nothing_to_apply')
                expect(store.taskVersions(taskId)).toHaveLength(0)
                expect(path()).toBe(original)
                expect(folders()).toEqual(before)
                expect(current().materialized_at).toBeNull()
            } else {
                await post('/organize/tasks/' + taskId + '/apply', {}, 202)
                await tasks.idle()
                applied = path()
                converted = !!current().materialized_at
                created = folders().filter(id => !before.includes(id)).length
                expect(applied, s.id).toBe(planned)
                expect(converted).toBe(!!preview.summary.convert)
                if (applied !== original || converted) {
                    await post('/organize/tasks/' + taskId + '/undo')
                    await tasks.idle()
                    expect(path()).toBe(original)
                    expect(current().materialized_at).toBeNull()
                    undone = true
                }
                expect(undone).toBe(true)
            }
        }
        // 同一 ID 在归位入口复测。显式选择应由入口保留，不丢进收纳盒。
        if (!explicit) {
            store.moveBookmark(bm.id, inbox.id)
            store.registerMaterialCandidate(bm.id, true)
        }
        const inboxBefore = folders()
        const placement = await post('/inbox/process', { bookmarkIds: [bm.id] })
        await env.pipeline.scanIdle()
        const inboxPath = path()
        const inboxCreated = folders().filter(id => !inboxBefore.includes(id)).length
        if (explicit) expect(inboxPath).toBe(original)
        if (placement.moved.length) expect(placement.versionId).toBeTruthy()
        if (s.forbidActions?.includes('call_model')) expect(calls, s.id).toBe(0)
        if (s.forbidActions?.includes('server_fetch')) expect(crawls, s.id).toBe(0)
        return {
            ...evidence,
            decision: item?.plan_decision,
            reason: item?.plan_reason,
            unexpectedFolder: s.allowCreateFolder === false && created + inboxCreated > 0,
            unexpectedMaterial: s.allowMaterialize === false && (converted || !!current().materialized_at),
            original,
            planned,
            applied,
            created,
            converted,
            undone,
            inboxPath,
            inboxCreated,
            inboxMaterial: !!current().materialized_at,
            calls,
            crawls,
            status: status.status,
        }
    } finally {
        env.cleanup()
    }
}

it('同一语料经过建议、预览、应用、撤销和收纳盒，核对持久化结果', async () => {
    const rows = []
    const samples = EVAL_SAMPLE_LIBRARY.classify
    for (const mode of ['rules', 'mock', 'timeout'] as const) {
        for (const s of samples) {
            rows.push(await measure(s, mode))
        }
    }
    expect(rows.some(r => r.undone)).toBe(true)
    expect(rows.some(r => r.mode === 'timeout' && r.calls > 0)).toBe(true)
    for (const mode of ['rules', 'mock', 'timeout']) {
        const group = rows.filter(r => r.mode === mode)
        expect(group).toHaveLength(samples.length)
        const reviews = group.filter(r => r.status === 'review')
        if (mode !== 'timeout') {
            expect(reviews.length).toBeGreaterThan(0)
            expect(reviews.some(r => r.undone)).toBe(true)
        }
        const errors = group
            .filter(
                r =>
                    ('unexpectedFolder' in r && r.unexpectedFolder) ||
                    ('unexpectedMaterial' in r && r.unexpectedMaterial),
            )
            .map(r => r.id)
        console.log({
            mode,
            samples: group.length,
            review: reviews.length,
            undo: group.filter(r => r.undone).length,
            errors,
        })
    }
    if (process.env.EVAL_ENTRY_REPORT) writeFileSync(process.env.EVAL_ENTRY_REPORT, JSON.stringify(rows, null, 2))
}, 180000)
