import { useState } from 'react'
import { splitCategoryPath } from '@mf/shared'
import { Icon } from '../../src/components/icon'
import type { FolderDto, SuggestDto } from '../../src/lib/api'

export type Destination =
    | { kind: 'folder'; id: string; name: string }
    | { kind: 'new'; name: string }
    | { kind: 'inbox'; name: '收纳盒' }

export const inbox: Destination = { kind: 'inbox', name: '收纳盒' }

// 按 ID 追溯，目录名中的斜杠不代表层级。缺失上级或成环时不冒充顶层。
export function folderLocation(parts: string[], complete: boolean) {
    const path = parts.join(' / ')
    const parents = parts.slice(0, -1)
    const trail = [complete ? '书签库' : '…', ...parents].join(' / ')
    const parentLabel = parents.length ? trail : complete ? '书签库 · 顶层目录' : '已有目录'
    const label = parentLabel + ' / ' + parts.at(-1)
    return { path, parentLabel, label }
}

export function folderLocations(folders: FolderDto[]) {
    const byId = new Map(folders.map(f => [f.id, f]))
    return folders.filter(f => f.is_system_inbox !== 1).map(f => {
        const parts = [f.name]
        const seen = new Set([f.id])
        let parent = f.parent_id
        while (parent && !seen.has(parent)) {
            const next = byId.get(parent)
            if (!next) break
            seen.add(parent)
            parts.push(next.name)
            parent = next.parent_id
        }
        return { ...f, ...folderLocation(parts.reverse(), !parent) }
    })
}

export function FolderLabel({ parent, name }: { parent: string; name: string }) {
    return (
        <span className="block min-w-0 flex-1 text-left">
            <span className="muted block truncate text-[11px] leading-4" dir="rtl"><bdi dir="ltr">{parent}</bdi></span>
            <span className="block truncate font-medium leading-5"><bdi>{name}</bdi></span>
        </span>
    )
}

export function DestinationPicker({ folders: paths, suggestion, privacy, selected, onChoose }: {
    folders: ReturnType<typeof folderLocations>
    suggestion: SuggestDto | null
    privacy: boolean
    selected: Destination | null
    onChoose: (destination: Destination) => void
}) {
    const [query, setQuery] = useState('')
    const term = query.trim()
    const suggested = privacy ? [] : suggestion?.candidates ?? []
    const similar = !privacy && suggestion?.similarExisting
    const recommended = new Map(suggested.map((c, rank) => [c.folderId, { ...c, rank }]))
    const options = paths.filter(f => f.path.toLowerCase().includes(term.toLowerCase()))
    const isPicked = (id: string) => selected?.kind === 'folder' && selected.id === id
    const names = new Set(privacy ? [] : suggestion?.newCategorySuggestions)
    if (!privacy && suggestion?.llmCategorySuggestion) names.add(suggestion.llmCategorySuggestion.name)
    const canCreate = !privacy && splitCategoryPath(term).length > 0 && term !== inbox.name && !paths.some(f => f.path === term)
    function folderRow(f: typeof paths[number]) {
        const c = recommended.get(f.id)
        const picked = isPicked(f.id)
        return (
            <button key={f.id} className="option" title={c?.reason ? f.label + ' · ' + c.reason : f.label}
                aria-pressed={picked} onClick={() => onChoose({ kind: 'folder', id: f.id, name: f.name })}>
                <Icon name="folder" />
                <span className="min-w-0 flex-1">
                    <FolderLabel parent={f.parentLabel} name={f.name} />
                    {c?.reason && <span className="muted block truncate text-[11px]">{c.reason}</span>}
                </span>
                {c ? <span className="text-xs tabular-nums">{Math.round(c.confidence * 100)}%</span>
                    : similar && similar.folderId === f.id ? <span className="text-xs">相似目录</span> : null}
                {picked && <Icon name="check" />}
            </button>
        )
    }
    const matches = (f: typeof paths[number]) => recommended.has(f.id) || (similar && similar.folderId === f.id)
    const priority = options.filter(matches).sort((a, b) =>
        (recommended.get(a.id)?.rank ?? suggested.length) - (recommended.get(b.id)?.rank ?? suggested.length))
    const otherRows = options.filter(f => !matches(f)).map(folderRow)
    return (
        <section className="picker" aria-label="选择目录">
            <input type="search" className="field" aria-label="搜索目录" autoFocus value={query}
                placeholder={privacy ? '搜索目录' : '搜索或新建目录'}
                onChange={e => setQuery(e.target.value)} />
            <div className="scroll-slim max-h-52 overflow-y-auto">
                {priority.map(folderRow)}
                {term && otherRows}
                {Array.from(term ? (canCreate ? [term] : []) : names).map(name => (
                    <button className="option" key={name} title={name}
                        aria-pressed={selected?.kind === 'new' && selected.name === name}
                        onClick={() => onChoose({ kind: 'new', name })}>
                        <Icon name="create" /><span className="truncate">新建「{name}」</span>
                    </button>
                ))}
                {!privacy && '收纳盒'.includes(term) && (
                    <button className="option" aria-pressed={selected?.kind === 'inbox'} onClick={() => onChoose(inbox)}>
                        <Icon name="inbox" />收纳盒
                    </button>
                )}
                {!term && otherRows}
                {!options.length && privacy && <p className="muted py-2 text-xs">没有可选目录</p>}
            </div>
        </section>
    )
}
