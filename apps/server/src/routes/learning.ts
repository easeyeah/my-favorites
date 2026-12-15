import type { Hono } from 'hono'
import { normalizeFolderName } from '@mf/shared'
import type { RouteContext } from './context'
import { trainUserModel } from '../services/learning/trainer'
import { discoverCandidates } from '../services/learning/candidates'
import { predictForBookmark } from '../services/learning/predictor'

export function mountLearning(api: Hono, ctx: RouteContext): void {
    const { store } = ctx

    api.get('/learning/status', c => {
        const active = store.getClassificationModel()
        const metrics = active ? (JSON.parse(active.metrics) as Record<string, unknown>) : null
        return c.json({
            enabled: store.getPref('learning_enabled') !== false,
            activeModel: active?.version ?? null,
            featureModel: active?.feature_model ?? null,
            sampleCount: store.countLearningSignals(),
            modelSampleCount: active?.sample_count ?? 0,
            metrics,
            lastTrainedAt: active?.trained_at ?? store.getPref('learning_last_trained_at') ?? null,
            lastError: store.getPref('learning_last_error') ?? null,
        })
    })

    api.get('/learning/signals', c => {
        const limit = Math.min(200, Math.max(1, Number(c.req.query('limit')) || 50))
        const offset = Math.max(0, Number(c.req.query('offset')) || 0)
        return c.json({ items: store.listLearningSignals(limit, offset), total: store.countLearningSignals() })
    })

    api.delete('/learning/signals/:id', c => {
        const ok = store.deleteLearningSignal(c.req.param('id'))
        return ok ? c.json({ ok: true }) : c.json({ error: 'signal_not_found' }, 404)
    })

    api.post('/learning/feedback', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            bookmarkId?: string
            fromFolderId?: string
            toFolderId?: string
            kind?: 'reject' | 'explicit'
        }
        if (!body.bookmarkId || !body.toFolderId || !body.kind) {
            return c.json({ error: 'invalid_feedback', hint: '需要 bookmarkId、toFolderId 与 kind' }, 400)
        }
        const signal = store.recordLearningSignal({
            bookmarkId: body.bookmarkId,
            fromFolderId: body.fromFolderId,
            toFolderId: body.toFolderId,
            kind: body.kind,
            source: 'preview',
        })
        return signal
            ? c.json({ ok: true, signal })
            : c.json({ error: 'signal_not_recordable', hint: '私密、敏感或已物化书签不进入学习' }, 400)
    })

    api.post('/learning/retrain', c => {
        queueMicrotask(() => {
            try {
                const r = trainUserModel(store)
                store.setPref('learning_last_trained_at', new Date().toISOString())
                if (!r.trained) store.setPref('learning_last_error', r.reason ?? '训练未晋级')
                else store.setPref('learning_last_error', null)
            } catch (err) {
                store.setPref('learning_last_error', String(err))
            }
        })
        return c.json({ jobId: `learning-${Date.now()}`, status: 'queued' }, 202)
    })

    api.post('/learning/rollback', c => {
        const models = store.listClassificationModels()
        const activeIndex = models.findIndex(m => m.active === 1)
        const prev = activeIndex >= 0 ? models[activeIndex + 1] : models[1]
        if (!prev) return c.json({ error: 'no_previous_model', hint: '没有可回退的模型版本' }, 400)
        store.activateClassificationModel(prev.version)
        store.audit('learning.rollback', `回退私有分类模型到 v${prev.version}`, 'local')
        return c.json({ ok: true, activeModel: prev.version })
    })

    api.post('/learning/reset', c => {
        store.clearLearningData()
        store.setPref('learning_last_error', null)
        store.setPref('learning_last_trained_at', null)
        store.audit('learning.reset', '清空私有分类学习信号与模型', 'local')
        return c.json({ ok: true })
    })

    api.get('/learning/candidates', c => {
        return c.json({
            items: store.listTaxonomyCandidates('pending'),
            total: store.listTaxonomyCandidates('pending').length,
        })
    })

    api.post('/learning/candidates/:id/accept', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { label?: string; parentFolderId?: string | null }
        const candidate = store.listTaxonomyCandidates().find(x => x.id === c.req.param('id'))
        if (!candidate || candidate.status !== 'pending') return c.json({ error: 'candidate_not_found' }, 404)
        const label = (body.label ?? candidate.label).trim()
        if (!label) return c.json({ error: 'label_required' }, 400)
        const parent = body.parentFolderId ? store.getFolder(body.parentFolderId) : null
        if (body.parentFolderId && !parent) return c.json({ error: 'parent_folder_not_found' }, 400)
        // D156：用户显式接受新分类——不阻止，但目标父下已有同义目录时给出 hint（合并比新建更省）
        const normalized = normalizeFolderName(label)
        const sibling = store
            .listFolders()
            .find(f => f.is_system_inbox !== 1 && (f.parent_id ?? null) === (parent?.id ?? null) && normalizeFolderName(f.name) === normalized)
        const folder = store.createFolder(label, parent?.id ?? null, 'user', false)
        const ids = JSON.parse(candidate.sample_ids) as string[]
        const moved = store.batchMoveBookmarks(ids, folder.id)
        store.setTaxonomyCandidateStatus(candidate.id, 'accepted')
        store.audit('learning.candidate.accepted', `接受新分类候选：${label}（${ids.length} 条）`, 'local')
        return c.json(
            {
                ok: true,
                folder,
                moved: moved.moved,
                versionId: moved.versionId,
                ...(sibling
                    ? { similarExisting: { folderId: sibling.id, name: sibling.name } }
                    : {}),
            },
            201,
        )
    })

    api.post('/learning/candidates/:id/dismiss', c => {
        const ok = store.setTaxonomyCandidateStatus(c.req.param('id'), 'dismissed')
        return ok ? c.json({ ok: true }) : c.json({ error: 'candidate_not_found' }, 404)
    })

    api.post('/learning/predict', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { bookmarkId?: string }
        if (!body.bookmarkId) return c.json({ error: 'bookmarkId_required' }, 400)
        const prediction = predictForBookmark(store, body.bookmarkId)
        if (!prediction) return c.json({ found: false })
        return c.json({ found: true, ...prediction, direct: prediction.confidence >= 0.85 && prediction.margin >= 0.1 })
    })

    api.post('/learning/discover', c => {
        const created = discoverCandidates(store)
        return c.json({ ok: true, created })
    })
}
