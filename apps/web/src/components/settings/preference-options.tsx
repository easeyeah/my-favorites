import { useEffect, useId, useState } from 'react'
import { Btn, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { ApiError, apiCall } from '@/lib/api'

type Option<T extends string> = { key: T; title: string; desc: string }

export function PreferenceOptions<T extends string>({
    label, options, setting, defaultValue, onSaved,
}: {
    label: string
    options: Option<T>[]
    setting: 'notifyStyle' | 'materialBookmarkPolicy'
    defaultValue: T
    onSaved: (value: T) => void
}) {
    const name = useId()
    const { cfg } = useShell()
    const [value, setValue] = useState<T>()
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState(false)
    const [revision, setRevision] = useState(0)

    useEffect(() => {
        let current = true
        setValue(undefined)
        setError(false)
        apiCall<Partial<Record<typeof setting, T>>>(cfg, '/settings/prefs')
            .then(result => { if (current) setValue(result[setting] ?? defaultValue) })
            .catch(() => { if (current) setError(true) })
        return () => { current = false }
    }, [cfg, setting, defaultValue, revision])

    async function pick(next: T) {
        if (!value || value === next || saving) return
        setValue(next)
        setSaving(true)
        try {
            await apiCall(cfg, '/settings/prefs', { method: 'PATCH', body: JSON.stringify({ [setting]: next }) })
            onSaved(next)
        } catch (e) {
            setValue(value)
            toast.err(`保存失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setSaving(false)
        }
    }

    if (error) return (
        <div role="alert" className="flex items-center gap-2">
            无法读取{label}。<Btn onClick={() => setRevision(n => n + 1)}>重试</Btn>
        </div>
    )
    if (!value) return <p role="status" className="settings-help">正在读取{label}…</p>
    return (
        <fieldset aria-busy={saving}>
            <legend className="sr-only">{label}</legend>
            {options.map((option, index) => (
                <div key={option.key}>
                    {index > 0 && <div aria-hidden className="h-px bg-border/60" />}
                    <label className="data-row flex cursor-pointer items-center gap-4 py-3 has-focus-visible:outline-offset-2">
                        <span className="min-w-0 flex-1">
                            <span className="flex items-baseline gap-2">
                                <span className="list-title" data-current={value === option.key}>{option.title}</span>
                                {option.key === defaultValue && <span className="text-xs font-normal text-muted-foreground">默认</span>}
                            </span>
                            <span className="settings-help mt-1 block">{option.desc}</span>
                        </span>
                        <input
                            type="radio"
                            name={name}
                            aria-disabled={saving}
                            checked={value === option.key}
                            onChange={() => void pick(option.key)}
                            className="size-4 shrink-0 accent-primary"
                        />
                    </label>
                </div>
            ))}
        </fieldset>
    )
}
