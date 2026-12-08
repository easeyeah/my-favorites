/**
 * D111 目录显示顺序：凡是「按目录名列出目录」的地方——管理台目录树、扩展目录下拉、
 * 整理提示词里的目录清单、导航站分组、导出——共用这一个比较器。
 *
 * 口径 = 目录名的本地化自然序（zh 拼序 + 数字按数值）：
 *  - 「B01 … B09、B10」顺次，「第2章」排在「第10章」前。浏览器「按名称排序」是逐字符比较，
 *    B10 会排到 B2 前面——用户给目录加零补位编号，正是为了在那种排序下拿到想要的顺序；
 *  - 汉字按拼音（「后端 / 开发 / 前端」），拉丁字母不区分大小写。
 * 名称分不出先后（完全同名、仅大小写不同）时保持调用方给的先后：sortFoldersByName 是稳定排序。
 * store.listFolders 的 SQL 已按 sort（建目录时间片）排好，所以同名目录仍是先建的在前，
 * matchFolderExact 与 findFolderByName 取到同一行。
 *
 * 只管目录。书签列表有自己的口径（置顶优先、收藏时间倒序），不走这里。
 */
const FOLDER_NAME_COLLATOR = new Intl.Collator('zh', { numeric: true, sensitivity: 'base' })

/** 目录名先后：负数 a 在前、正数 b 在前、0 = 名称分不出先后 */
export function compareFolderNames(a: { name: string }, b: { name: string }): number {
    return FOLDER_NAME_COLLATOR.compare(a.name, b.name)
}

/** 按目录名排序的副本（不改入参）；名称分不出先后时保持入参顺序 */
export function sortFoldersByName<T extends { name: string }>(rows: readonly T[]): T[] {
    return rows.slice().sort(compareFolderNames)
}
