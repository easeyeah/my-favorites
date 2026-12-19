import { PreferenceOptions } from './preference-options'
import { setNotifyStyle } from '@/components/shared'

// ---------- 通知偏好（统一服务端用户偏好；管理台提示与扩展归位角标共用） ----------

type NotifyStyle = 'toast' | 'silent'

const NOTIFY_OPTIONS: Array<{ key: NotifyStyle; title: string; desc: string }> = [
    { key: 'toast', title: '轻提示', desc: '整理完成后在管理台短暂提示，扩展工具栏显示归位角标。' },
    { key: 'silent', title: '静默', desc: '关闭完成提示和归位角标。你仍可在版本历史中查看或撤销整理。' },
]

export function NotifyCard() {
    return (
        <div className="text-sm">
            <p className="settings-help mb-3">选择当前账号的整理提醒方式。</p>
            <PreferenceOptions
                label="通知方式"
                options={NOTIFY_OPTIONS}
                setting="notifyStyle"
                defaultValue="toast"
                onSaved={setNotifyStyle}
            />
        </div>
    )
}
