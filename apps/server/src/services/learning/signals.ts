import type { Store, ClassificationSignalRow } from '../../db/store'

export const SIGNAL_DECAY_DAYS = 180

export function strongSignals(store: Store, limit = 500): ClassificationSignalRow[] {
    const cutoff = new Date(Date.now() - SIGNAL_DECAY_DAYS * 86_400_000).toISOString()
    return store.db
        .prepare(
            `SELECT * FROM classification_signal
       WHERE reverted_at IS NULL AND created_at >= ? AND weight > 0
       ORDER BY created_at DESC LIMIT ?`,
        )
        .all(cutoff, limit) as unknown as ClassificationSignalRow[]
}
