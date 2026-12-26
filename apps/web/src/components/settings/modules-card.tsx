import { Switch } from '@/components/shared'
import { useShell } from '@/components/layout'
import { MODULES } from '@/lib/modules'
import { SettingsGroup, SettingsRow } from '@/components/settings/settings-row'

export function ModulesCard() {
    const { modules, setModules } = useShell()
    return (
        <div className="text-sm">
            <SettingsGroup>
                {MODULES.map(m => (
                    <SettingsRow key={m.id} label={m.title} hint={m.desc}>
                        <Switch
                            checked={modules[m.id]}
                            onChange={v => setModules({ ...modules, [m.id]: v })}
                            label={m.title}
                        />
                    </SettingsRow>
                ))}
            </SettingsGroup>
            <p className="settings-help mt-3">
                关闭只隐藏入口、停用任务；书签库是核心，不可关闭；数据永不删除。
            </p>
        </div>
    )
}
