import type { OrganizeTaskScope } from '../../db/store'

/** D229：所选书签一次重新归类的上限。整库整理不走这条上限。 */
export const SELECTION_RECLASSIFY_MAX = 5000

/** D229：所选范围在界面上的缺省名（单条用书签标题） */
export const SELECTION_SCOPE_NAME = '所选书签'

/**
 * 没有来源目录的整理范围：整库（D110）与所选书签（D229）。
 * 规划映射、预览树、新建目录落点按整库口径；整库专属的收纳盒排除与大类骨架不套到所选范围。
 */
export function isUnrootedOrganizeScope(scope: string | null | undefined): boolean {
    return scope === 'library' || scope === 'selection'
}

export function parseOrganizeTaskScope(raw: unknown): OrganizeTaskScope | null {
    if (raw === undefined || raw === 'folder') return 'folder'
    if (raw === 'library' || raw === 'selection') return raw
    return null
}
