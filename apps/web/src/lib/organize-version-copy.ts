/**
 * D173：整理版本面向用户的文案——禁止 diff / JSON / rollback / epoch 等内部术语。
 */
import { INBOX_FOLDER_TITLE } from '@mf/shared'
import { inboxLabel } from './library-view'
import type { VersionActionView, VersionRow, VersionSample } from './api'

// 历史版本只有显示名，没有目录身份。仅处理精确的系统名，不剥用户自取前缀。
export function versionFolderLabel(name: string) {
    return name === INBOX_FOLDER_TITLE ? inboxLabel(name) : name
}

export const VERSION_UNDO_HINT = '撤销会恢复这次整理前的位置，保留你之后的手动修改'

export function versionHeadline(v: VersionRow): string {
    if (v.headline) return v.headline
    const n = v.visibleActionCount ?? v.actionCount
    if (v.label === 'material_convert') {
        return v.kind === 'undo' ? `重新收入资料库，${n} 项` : `自动收入资料库，${n} 项`
    }
    if (v.label === 'organize_task') {
        const batch = v.task_batch ? ` · 第 ${v.task_batch} 批` : ''
        return v.kind === 'undo' ? `撤销目录整理${batch}，${n} 项` : `目录整理${batch}，${n} 项变更`
    }
    if (v.kind === 'undo') return `撤销操作，${n} 项变更`
    return `自动整理，${n} 项变更`
}

export function formatSampleLine(sample: VersionSample | null | undefined): string | null {
    if (!sample) return null
    if (sample.title === null && !sample.fromLabel && !sample.toLabel) return null
    const title = sample.title ?? '原条目已不可用'
    if (sample.fromLabel && sample.toLabel) return `${title}\n${versionFolderLabel(sample.fromLabel)} → ${versionFolderLabel(sample.toLabel)}`
    if (sample.toLabel) return `${title}\n→ ${versionFolderLabel(sample.toLabel)}`
    return title
}

export function formatReason(action: Pick<VersionActionView, 'reason' | 'reasonMissing' | 'unavailable'>): string {
    if (action.unavailable) return '原条目已不可用'
    if (action.reason) return action.reason
    if (action.reasonMissing) return '当时未记录原因'
    return ''
}

export function formatActionPath(action: VersionActionView): string {
    if (action.unavailable) return '原条目已不可用'
    if (action.fromLabel && action.toLabel) return `${versionFolderLabel(action.fromLabel)} → ${versionFolderLabel(action.toLabel)}`
    if (action.toLabel) return `→ ${versionFolderLabel(action.toLabel)}`
    if (action.fromLabel) return versionFolderLabel(action.fromLabel)
    return action.op
}
