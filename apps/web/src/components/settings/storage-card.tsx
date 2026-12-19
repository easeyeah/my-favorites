import type { StorageStats } from '@mf/shared'
import { useEffect, useState } from 'react'
import { apiCall } from '@/lib/api'
import { useShell } from '@/components/layout'
import { SectionTitle } from './section-title'

function storageSize(bytes: number): string {
    return new Intl.NumberFormat('zh-CN', { style: 'unit', unit: bytes >= 1_000_000_000 ? 'gigabyte' : 'megabyte',
        maximumFractionDigits: 2 }).format(bytes / (bytes >= 1_000_000_000 ? 1_000_000_000 : 1_000_000))
}

export function StorageCard() {
    const { cfg, deployment, subscription } = useShell()
    const [result, setResult] = useState<{ cfg: typeof cfg; info: StorageStats | null }>()
    const [active, setActive] = useState<number | null>(null)

    useEffect(() => {
        let current = true
        apiCall<StorageStats>(cfg, '/stats/storage', undefined, 5000)
            .then(info => { if (current) setResult({ cfg, info }) })
            .catch(() => { if (current) setResult({ cfg, info: null }) })
        return () => { current = false }
    }, [cfg])

    const storage = result?.cfg === cfg ? result : undefined
    const info = storage?.info
    if (deployment === 'cloud' || info?.scope === 'account') {
        const limit = subscription?.view?.subscription?.snapshotLimitBytes
        const used = info?.scope === 'account' ? info.snapshotBytes : undefined
        return (
            <section className="text-sm">
                <SectionTitle>快照存储</SectionTitle>
                <p className="settings-help">官方云按账号计量快照。达到套餐上限后暂停新增快照。</p>
                <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-2 rounded-xl bg-muted/40 p-3 text-xs">
                    <div><dt className="text-muted-foreground">已用</dt><dd className="mt-1 font-medium">
                        {used !== undefined ? storageSize(used) : storage ? '暂不可用' : '正在读取…'}
                    </dd></div>
                    <div><dt className="text-muted-foreground">套餐额度</dt><dd className="mt-1 font-medium">
                        {limit === null ? '不限' : limit !== undefined ? storageSize(limit) : '暂不可用'}
                    </dd></div>
                </dl>
                <a className="mt-2 inline-block text-xs text-primary hover:underline" href="#settings/account">查看订阅与余额</a>
            </section>
        )
    }
    if (!info) return null
    const rows: Array<{ label: string; mb: number }> = [
        { label: 'SQLite 数据库', mb: info.sqliteMb },
        { label: '快照', mb: info.snapshotsMb },
        { label: '图标缓存', mb: info.iconsMb },
        { label: '备份', mb: info.backupsMb },
    ]
    const total = Math.max(info.totalMb, 0.1)
    // 环形饼图分片（SVG circle + dasharray；品牌靛蓝系实色阶梯。
    // slice/dot 两套字面类名必须成对写全——图例色点若用 replace 从 stroke 类名派生 bg 类名，
    // 派生串不在源码里，Tailwind 扫描器不会生成该工具类，色块会变成透明）
    // 主色透明度阶梯（规范第 1 条：品牌色板其余三色不进控制台，indigo-300 ≈ #C7D2FE 违规——改 primary 透明度分档）
    const SEG_SHADES: Array<{ slice: string; dot: string }> = [
        { slice: 'stroke-primary', dot: 'bg-primary' },
        { slice: 'stroke-primary/70', dot: 'bg-primary/70' },
        { slice: 'stroke-primary/45', dot: 'bg-primary/45' },
        { slice: 'stroke-primary/20', dot: 'bg-primary/20' },
    ]
    const R = 40
    const CIRC = 2 * Math.PI * R
    let acc = 0
    // 色深按占比排名分配（面积越大颜色越深），图例色块随行联动
    const rankOf = new Map(
        rows
            .map((r, i) => ({ i, frac: Math.min(r.mb / total, 1) }))
            .sort((a, b) => b.frac - a.frac)
            .map((o, rank) => [o.i, rank]),
    )
    const segs = rows.map((r, i) => {
        const frac = Math.min(r.mb / total, 1)
        const seg = {
            ...r,
            frac,
            offset: acc,
            shade: SEG_SHADES[rankOf.get(i)!]!['slice'],
            dot: SEG_SHADES[rankOf.get(i)!]!['dot'],
        }
        acc += frac
        return seg
    })
    const cur = active !== null ? segs[active] : null
    return (
        <div className="text-sm">
            <SectionTitle>存储用量</SectionTitle>
            <div className="flex flex-col items-center gap-6 sm:flex-row">
                <div className="relative size-36 shrink-0 animate-in fade-in zoom-in-95 duration-300">
                    <svg viewBox="0 0 100 100" className="-rotate-90 size-full" role="img" aria-label="存储用量占比">
                        <circle cx="50" cy="50" r={R} fill="none" strokeWidth="18" className="stroke-muted" />
                        {segs.map((s, i) =>
                            s.frac > 0.001 ? (
                                <circle
                                    key={s.label}
                                    cx="50"
                                    cy="50"
                                    r={R}
                                    fill="none"
                                    strokeWidth={active === i ? 20 : 18}
                                    strokeDasharray={`${(s.frac * CIRC).toFixed(2)} ${CIRC.toFixed(2)}`}
                                    strokeDashoffset={(-s.offset * CIRC).toFixed(2)}
                                    className={`${s.shade} cursor-pointer`}
                                    style={{
                                        opacity: active === null || active === i ? 1 : 0.35,
                                        transition: 'stroke-width .18s ease, opacity .18s ease',
                                    }}
                                    onMouseEnter={() => setActive(i)}
                                    onMouseLeave={() => setActive(null)}
                                    onClick={() => setActive(a => (a === i ? null : i))}
                                />
                            ) : null,
                        )}
                    </svg>
                    {/* 环心读数：悬停/点选分片时显示该项统计值，平时显示合计 */}
                    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-5 text-center">
                        {cur ? (
                            <div key={cur.label} className="animate-in fade-in duration-150">
                                <span className="text-sm font-semibold tabular">{cur.mb.toFixed(1)} MB</span>
                                <span className="text-muted-foreground mt-0.5 block text-xs leading-snug">
                                    {Math.round((cur.mb / total) * 100)}% · {cur.label}
                                </span>
                            </div>
                        ) : (
                            <>
                                <span className="text-sm font-semibold tabular">{info.totalMb} MB</span>
                                <span className="text-muted-foreground text-xs">合计</span>
                            </>
                        )}
                    </div>
                </div>
                <ul className="w-full min-w-0 flex-1">
                    {segs.map((s, i) => (
                        <li key={s.label}>
                            <button
                                type="button"
                                className="data-row flex w-full items-center gap-2.5 px-2 py-1.5 text-left"
                                onMouseEnter={() => setActive(i)}
                                onMouseLeave={() => setActive(null)}
                                onClick={() => setActive(a => (a === i ? null : i))}
                            >
                                <span className={`size-2.5 shrink-0 rounded-sm ${s.dot}`} />
                                <span
                                    className="list-title min-w-0 flex-1 truncate"
                                    data-current={active === i}
                                >
                                    {s.label}
                                </span>
                                <span className="text-muted-foreground text-xs">
                                    {s.mb.toFixed(1)} MB · {Math.round((s.mb / total) * 100)}%
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
            </div>
            {deployment === 'selfhosted' && (
                <p className="settings-help mt-3">快照保存在服务器数据目录。可用容量取决于服务器磁盘。</p>
            )}
        </div>
    )
}
