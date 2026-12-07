import type { Store } from '../../db/store'
import { strongSignals } from './signals'

export const MODEL_MIN_SAMPLES = 30
export const MODEL_MIN_PER_CLASS = 3

export interface TrainResult {
    trained: boolean
    reason?: string
    version?: number
    sampleCount: number
}

export function trainUserModel(store: Store): TrainResult {
    const signals = strongSignals(store)
    const sampleCount = signals.length
    if (sampleCount < MODEL_MIN_SAMPLES) {
        return { trained: false, reason: `样本不足：需要 ${MODEL_MIN_SAMPLES} 条，当前 ${sampleCount} 条`, sampleCount }
    }
    const perClass = new Map<string, number>()
    for (const s of signals) if (s.to_folder_id) perClass.set(s.to_folder_id, (perClass.get(s.to_folder_id) ?? 0) + 1)
    const eligible = [...perClass.entries()].filter(([, n]) => n >= MODEL_MIN_PER_CLASS)
    if (eligible.length < 2) {
        return { trained: false, reason: '可训练类别不足：至少需要两个目录各包含 3 条强信号', sampleCount }
    }
    const models = eligible.map(([folderId]) => ({ folderId, path: store.folderPath(folderId).join('/') }))
    const sampleVectors = strongSignals(store)
        .map(s => s.bookmark_id)
        .filter((id, i, arr) => arr.indexOf(id) === i)
    let embeddingDim = 0
    for (const id of sampleVectors) {
        const emb = store.getBookmarkEmbedding(id)
        if (emb?.vec?.length) {
            embeddingDim = emb.vec.length
            break
        }
    }
    if (!embeddingDim) {
        return { trained: false, reason: '缺少 embedding 特征，当前保留文本近邻降级', sampleCount }
    }
    const model = store.saveClassificationModel({
        featureModel: 'bookmark_embedding',
        embeddingDim,
        topClasses: models,
        weights: { kind: 'centroid-memory-v1', alpha: 0.6 },
        metrics: { top1: null, directPrecision: null, coverage: 0, shadow: true },
        sampleCount,
    })
    return { trained: true, version: model.version, sampleCount }
}
