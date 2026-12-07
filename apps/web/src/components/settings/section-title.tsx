import type { ReactNode } from 'react'

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
    return (
        <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-xs font-semibold">{children}</p>
            {right}
        </div>
    )
}

// ---------- 功能模块 ----------
