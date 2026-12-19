import type { ReactNode } from 'react'

/** 设置面板内区块标题，右侧可挂动作按钮 */
export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
    return (
        <div className="mb-2 flex items-center justify-between gap-2">
            <h4 className="settings-section-title">{children}</h4>
            {right}
        </div>
    )
}
