import { supportsPurpose } from '../pipeline/purpose-match'
import { isCatchAllFolderName } from '../pipeline/purpose'
import { PRIVATE_FOLDER_NAME, matchFolderByCodePrefix, matchFolderExact, stripFolderCodePrefix } from '@mf/shared'
import { GENERIC_TOP_MATCH } from './plan-data'

export function matchExistingChildFolder(
    name: string,
    parentId: string,
    folders: Array<{ id: string; name: string; parent_id: string | null; is_system_inbox?: number | null }>,
): string | null {
    const children = folders.filter(f => f.parent_id === parentId && f.is_system_inbox !== 1)
    const exact = matchFolderExact(children, name.trim())
    if (exact) return exact.id
    const prefixed = matchFolderByCodePrefix(children, name.trim())
    if (prefixed) return prefixed.id
    const target = stripFolderCodePrefix(name.trim()).replace(/\s+/g, '').toLowerCase()
    if (target.length < 2) return null
    let bestId: string | null = null
    let tie = false
    for (const f of children) {
        if (!supportsPurpose({ label: name }, f.name)) continue
        const n = stripFolderCodePrefix(f.name.trim()).replace(/\s+/g, '').toLowerCase()
        if (n.length < 2) continue
        if (n.startsWith(target) || target.startsWith(n)) {
            if (bestId) tie = true
            else bestId = f.id
        }
    }
    return bestId && !tie ? bestId : null
}

export function matchExistingTopFolder(
    name: string,
    folders: Array<{ id: string; name: string; parent_id: string | null; is_system_inbox?: number | null }>,
): string | null {
    const target = stripFolderCodePrefix(name.trim()).replace(/\s+/g, '').toLowerCase()
    if (target.length < 2) return null
    let bestId: string | null = null
    let bestScore = 0
    let tie = false
    for (const f of folders) {
        if (f.parent_id !== null || f.is_system_inbox === 1 || f.name === PRIVATE_FOLDER_NAME) continue
        if (!supportsPurpose({ label: name }, f.name)) continue
        const n = stripFolderCodePrefix(f.name.trim()).replace(/\s+/g, '').toLowerCase()
        if (n.length < 2 || GENERIC_TOP_MATCH.has(n)) continue
        let score = 0
        if (n === target) score = 100
        else if (n.startsWith(target) || n.endsWith(target)) score = 70
        else if (target.startsWith(n) || target.endsWith(n)) score = 60
        else if (n.includes(target) || target.includes(n)) score = 40
        if (score === 0) continue
        if (score > bestScore) {
            bestId = f.id
            bestScore = score
            tie = false
        } else if (score === bestScore) tie = true
    }
    return bestScore > 0 && !tie ? bestId : null
}

/** D232：所选重新归类对照库内任意现有目录，含嵌套目录；兜底目录不作落点。歧义不猜。 */
export function matchExistingAnyFolder(
    name: string,
    folders: Array<{ id: string; name: string; parent_id: string | null; is_system_inbox?: number | null }>,
): string | null {
    const target = stripFolderCodePrefix(name.trim()).replace(/\s+/g, '').toLowerCase()
    if (target.length < 2 || isCatchAllFolderName(name)) return null
    let bestId: string | null = null
    let bestScore = 0
    let tie = false
    for (const f of folders) {
        if (f.is_system_inbox === 1 || f.name === PRIVATE_FOLDER_NAME || isCatchAllFolderName(f.name)) continue
        if (!supportsPurpose({ label: name }, f.name)) continue
        const n = stripFolderCodePrefix(f.name.trim()).replace(/\s+/g, '').toLowerCase()
        if (n.length < 2 || GENERIC_TOP_MATCH.has(n)) continue
        let score = 0
        if (n === target) score = 100
        else if (n.startsWith(target) || n.endsWith(target)) score = 70
        else if (target.startsWith(n) || target.endsWith(n)) score = 60
        else if (n.includes(target) || target.includes(n)) score = 40
        if (score === 0) continue
        if (score > bestScore) {
            bestId = f.id
            bestScore = score
            tie = false
        } else if (score === bestScore) tie = true
    }
    return bestScore > 0 && !tie ? bestId : null
}
