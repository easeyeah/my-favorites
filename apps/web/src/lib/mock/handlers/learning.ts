import { h, db, type MockCtx } from '../db'

export function handleLearning(method: string, path: string, seg: string[], ctx: MockCtx): unknown {
    // D129 用户私有分类学习（演示态固定记忆，不随真实模型变化）
    if (method === 'GET' && path === '/learning/status') {
        return {
            enabled: db.learningEnabled,
            activeModel: db.learningModelVersion,
            featureModel: db.learningModelVersion ? 'bookmark_embedding' : null,
            sampleCount: db.learningSignals.length,
            modelSampleCount: db.learningModelVersion ? 30 : 0,
            metrics: null,
            lastTrainedAt: db.learningModelVersion ? h(1) : null,
            lastError: null,
        }
    }

    if (method === 'GET' && path === '/learning/signals') {
        const limit = Math.min(200, Math.max(1, Number(ctx.query.get('limit')) || 50))
        const offset = Math.max(0, Number(ctx.query.get('offset')) || 0)
        return { items: db.learningSignals.slice(offset, offset + limit), total: db.learningSignals.length }
    }

    if (method === 'DELETE' && seg[0] === 'learning' && seg[1] === 'signals' && seg[2]) {
        db.learningSignals = db.learningSignals.filter(x => x.id !== seg[2])
        return { ok: true }
    }

    if (method === 'POST' && path === '/learning/feedback') return { ok: true }

    if (method === 'POST' && path === '/learning/retrain') return { jobId: 'learning-demo', status: 'queued' }

    if (method === 'POST' && path === '/learning/rollback') {
        db.learningModelVersion = db.learningModelVersion ? Math.max(1, db.learningModelVersion - 1) : null
        return { ok: true, activeModel: db.learningModelVersion }
    }

    if (method === 'POST' && path === '/learning/reset') {
        db.learningSignals = []
        db.learningCandidates = []
        db.learningModelVersion = null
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
    return undefined
}
