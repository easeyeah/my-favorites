import { h, db, type MockCtx } from '../db'

export function handleLearning(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    // D129 用户私有分类学习（演示态固定记忆，不随真实模型变化）
    if (method === 'GET' && path === '/learning/status') {
        return {
            enabled: db.learningEnabled,
            activeModel: 3,
            featureModel: 'bookmark_embedding',
            sampleCount: db.learningSignals.length,
            modelSampleCount: 68,
            metrics: { directPrecision: 0.962, coverage: 0.31 },
            lastTrainedAt: h(1),
            lastError: null,
        }
    }

    if (method === 'GET' && path === '/learning/signals') {
        return { items: db.learningSignals, total: db.learningSignals.length }
    }

    if (method === 'DELETE' && seg[0] === 'learning' && seg[1] === 'signals' && seg[2]) {
        db.learningSignals = db.learningSignals.filter(x => x.id !== seg[2])
        return { ok: true }
    }

    if (method === 'POST' && path === '/learning/feedback') return { ok: true }

    if (method === 'POST' && path === '/learning/retrain') return { jobId: 'learning-demo', status: 'queued' }

    if (method === 'POST' && path === '/learning/rollback') return { ok: true, activeModel: 2 }

    if (method === 'POST' && path === '/learning/reset') {
        db.learningSignals = []
        db.learningCandidates = []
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
