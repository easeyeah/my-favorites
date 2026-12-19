/**
 * 书签行 / 目录树右键浮层（自 library.tsx 抽出）。动作清单由页面计算后传入——
 * 浮层只负责定位、关闭与渲染，不持有页面状态机（D52/D89 同款轻量浮层，shadow 分层）。
 */
import type { ReactNode } from 'react'
import { ChevronRight, Trash2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { Bookmark, FolderTreeNode } from '@/lib/api'

export interface MenuAction {
    label: string
    icon: ReactNode
    run: () => void
    disabled?: boolean
}

/** D52 行右键菜单：动作全部复用页面 handler；onMouseDown 阻止冒泡到 window 关闭监听（否则点击落空） */
export function BookmarkContextMenu({
    menu,
    actions,
    onClose,
    onDelete,
}: {
    menu: { x: number; y: number; b: Bookmark }
    actions: MenuAction[]
    onClose: () => void
    onDelete: (b: Bookmark) => void
}) {
    return (
        <div
            role="menu"
            aria-label="书签操作"
            className="bg-popover text-popover-foreground shadow-lg z-50 fixed min-w-[172px] rounded-xl border p-1"
            style={{
                left: Math.min(menu.x, window.innerWidth - 190),
                top: Math.min(menu.y, window.innerHeight - 260),
            }}
            onMouseDown={e => {
                e.preventDefault()
                e.stopPropagation()
            }}
            onContextMenu={e => e.preventDefault()}
        >
            <button
                role="menuitem"
                className="hover:font-semibold focus-visible:font-semibold flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors"
                onClick={() => {
                    window.open(menu.b.url_canonical, '_blank', 'noreferrer')
                    onClose()
                }}
            >
                <ChevronRight className="text-muted-foreground size-3.5" /> 打开原页
            </button>
            {actions.map(a => (
                <button
                    key={a.label}
                    role="menuitem"
                    className="hover:font-semibold focus-visible:font-semibold flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors"
                    onClick={() => {
                        onClose()
                        a.run()
                    }}
                >
                    <span className="text-muted-foreground">{a.icon}</span> {a.label}
                </button>
            ))}
            <div className="border-border/50 my-1 border-t" />
            <button
                role="menuitem"
                className="text-destructive hover:bg-destructive/10 flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors"
                onClick={() => {
                    onClose()
                    onDelete(menu.b)
                }}
            >
                <Trash2 className="size-3.5" /> 删除…
            </button>
        </div>
    )
}

/** D89 目录右键菜单：收纳盒行仅「打开 / AI 归位」（动作清单已按 is_system_inbox 收敛） */
export function FolderContextMenu({
    menu,
    actions,
    onClose,
    onDelete,
}: {
    menu: { x: number; y: number; folder: FolderTreeNode }
    actions: MenuAction[]
    onClose: () => void
    onDelete: (folder: FolderTreeNode) => void
}) {
    return (
        <div
            role="menu"
            aria-label="目录操作"
            className="bg-popover text-popover-foreground shadow-lg z-50 fixed min-w-[184px] rounded-xl border p-1"
            style={{
                left: Math.min(menu.x, window.innerWidth - 202),
                top: Math.min(
                    menu.y,
                    window.innerHeight - (menu.folder.is_system_inbox === 1 ? 130 : 320),
                ),
            }}
            onMouseDown={e => {
                e.preventDefault()
                e.stopPropagation()
            }}
            onContextMenu={e => e.preventDefault()}
        >
            {actions.map(a => (
                <button
                    key={a.label}
                    role="menuitem"
                    disabled={a.disabled}
                    className={cn(
                        'hover:font-semibold focus-visible:font-semibold flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors',
                        a.disabled && 'pointer-events-none opacity-40',
                    )}
                    onClick={() => {
                        onClose()
                        a.run()
                    }}
                >
                    <span className="text-muted-foreground">{a.icon}</span> {a.label}
                </button>
            ))}
            {menu.folder.is_system_inbox !== 1 && (
                <>
                    <div className="border-border/50 my-1 border-t" />
                    <button
                        role="menuitem"
                        className="text-destructive hover:bg-destructive/10 flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors"
                        onClick={() => {
                            const target = menu.folder
                            onClose()
                            onDelete(target)
                        }}
                    >
                        <Trash2 className="size-3.5" /> 删除目录…
                    </button>
                </>
            )}
        </div>
    )
}
