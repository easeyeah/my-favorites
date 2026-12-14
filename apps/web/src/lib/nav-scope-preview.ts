/**
 * D170：「将公开 N 项」预览——服务端按真实发布口径现算（`POST /nav/scope/preview`），与发布同一份求值。
 *
 * - 范围变化后防抖：连续勾选目录不逐发（整库量级的一条 SQL + 敏感词匹配）。
 * - 同一个范围只在请求真正发出后不再重取：保存后的快照对齐不会闪一次「统计中」。
 * - 防抖未触发时被清掉的定时器不算数——否则详情在防抖窗口内返回会把请求吞掉，页面永远停在
 *   「统计中」（站点已存在且范围恰为默认值时必现，真实实例上撞到过）。
 * - 响应只认「发出它的范围仍是当前范围」：上一个范围的请求在途、新范围还在防抖窗口内时，
 *   它的迟到响应不得漏进来（否则统计行先闪一下旧数）；失败如实返回 'error'，不冒充 0，
 *   也不阻塞保存（发布时服务端仍会校验）。
 */
import { useEffect, useRef, useState } from 'react'
import { apiCall, type AdminConfig, type NavScopePreview } from './api'
import { scopeBody, scopeKey, type NavScopeForm } from './nav-config'

export type NavScopePreviewState = NavScopePreview | 'loading' | 'error'

/** 预览防抖窗口：足以吞掉弹窗里的连点，又不至于让人等 */
export const SCOPE_PREVIEW_DEBOUNCE_MS = 300

export function useNavScopePreview(scope: NavScopeForm, cfg: AdminConfig): NavScopePreviewState {
    const [preview, setPreview] = useState<NavScopePreviewState>('loading')
    /** 当前表单范围的键（最新一轮 effect 看到的）——响应只认它 */
    const currentKeyRef = useRef<string | null>(null)
    /** 页面上这份状态属于哪个范围（置为统计中时记下） */
    const stateKeyRef = useRef<string | null>(null)
    /** 最近一次真正发出请求的范围键（不是「见过的键」） */
    const issuedKeyRef = useRef<string | null>(null)

    useEffect(() => {
        const key = scopeKey(scope)
        currentKeyRef.current = key
        // 这个范围已发过请求、且页面上的状态正是它的（结果已到或仍在途）→ 不重取
        if (issuedKeyRef.current === key && stateKeyRef.current === key) return
        // 切走再切回（上一个范围的统计中把状态盖掉了）要重取，否则停在统计中
        setPreview('loading')
        stateKeyRef.current = key
        const timer = setTimeout(() => {
            issuedKeyRef.current = key
            apiCall<NavScopePreview>(cfg, '/nav/scope/preview', {
                method: 'POST',
                body: JSON.stringify(scopeBody(scope)),
            })
                .then(p => {
                    if (currentKeyRef.current === key) setPreview(p)
                })
                .catch(() => {
                    if (currentKeyRef.current === key) setPreview('error')
                })
        }, SCOPE_PREVIEW_DEBOUNCE_MS)
        // 依赖变化（含同键的新对象）会清掉未触发的定时器——下一轮按「是否已发出」决定是否重排
        return () => clearTimeout(timer)
    }, [scope, cfg])

    return preview
}
