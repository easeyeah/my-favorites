import { PreferenceOptions } from './preference-options'
import { toast } from '@/components/shared'

/** D101 转资料后书签处理策略：remove（默认，软移出隐藏，浏览器节点同步移除）/ keep（保留在原目录，双份并存） */
type MaterialBookmarkPolicy = 'remove' | 'keep'

const MATERIAL_POLICY_OPTIONS: Array<{ key: MaterialBookmarkPolicy; title: string; desc: string }> = [
    {
        key: 'remove',
        title: '移出书签库（推荐）',
        desc: '转资料后书签从目录树与浏览器收藏夹移除（软移出，可在资料页「恢复书签」找回）；资料库成为该内容的唯一落点。',
    },
    {
        key: 'keep',
        title: '保留在原目录',
        desc: '书签原地不动，资料与书签双份并存；对同一网址重复收藏不会重复入库。',
    },
]

export function MaterialPolicyCard() {
    return (
        <div className="text-sm">
            <PreferenceOptions
                label="转资料后如何处理书签"
                options={MATERIAL_POLICY_OPTIONS}
                setting="materialBookmarkPolicy"
                defaultValue="remove"
                onSaved={key => toast.ok(key === 'remove' ? '已切换：转资料后移出书签库' : '已切换：转资料后书签保留在原目录')}
            />
            <p className="settings-help mt-3">
                策略对所有转资料入口生效（显式「转资料」/ 收纳盒自动转资料 / 目录提取扫描 /
                整理任务分流）。已入库资料不受切换影响，历史条目维持原状。
            </p>
        </div>
    )
}
