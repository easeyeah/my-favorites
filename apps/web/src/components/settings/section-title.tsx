import type { ReactNode } from 'react'

/** 设置面板内区块标题（全站统一）：text-xs font-semibold，右侧可挂动作按钮 */
export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
    return (
        <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-xs font-semibold">{children}</p>
            {right}
        </div>
    )
}

// ---------- 功能模块 ----------
