import { Switch } from '@/components/shared'
import { useShell } from '@/components/layout'
import { MODULES } from '@/lib/modules'

export function ModulesCard() {
    const { modules, setModules } = useShell()
    return (
        <div className="text-sm">
            <ul className="divide-border/60 divide-y">
                {MODULES.map(m => (
                    <li key={m.id} className="flex items-center gap-4 py-3.5">
                        <div className="min-w-0 flex-1">
                            <p className="text-sm font-medium">{m.title}</p>
                            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">{m.desc}</p>
                        </div>
                        <Switch
                            checked={modules[m.id]}
                            onChange={v => setModules({ ...modules, [m.id]: v })}
                            label={m.title}
                        />
                    </li>
                ))}
            </ul>
            <p className="text-muted-foreground mt-2 text-[11px]">
                关闭只隐藏入口、停用任务；书签库是核心，不可关闭；数据永不删除。
            </p>
        </div>
    )
}
