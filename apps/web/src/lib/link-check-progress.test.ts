import { describe, expect, it } from 'vitest'
import { isLinkCheckActive, linkCheckPercent, linkCheckRemainLabel, linkCheckRemainShort } from './link-check-progress'
import type { LinkCheckTaskView } from '@/lib/api'

const task = (over: Partial<LinkCheckTaskView> = {}): LinkCheckTaskView => ({
    id: 't1',
    scope_folder_id: null,
    scope_label: '全部书签',
    status: 'running',
    total: 100,
    checked: 10,
    dead: 0,
    suspect: 0,
    normal: 10,
    skipped: 0,
    error: null,
    report_id: null,
    started_at: new Date(Date.now() - 10_000).toISOString(),
    finished_at: null,
    ...over,
})

describe('link-check-progress', () => {
    it('running / stopping 视为进行中', () => {
        expect(isLinkCheckActive(task())).toBe(true)
        expect(isLinkCheckActive(task({ status: 'stopping' }))).toBe(true)
        expect(isLinkCheckActive(task({ status: 'done' }))).toBe(false)
        expect(isLinkCheckActive(null)).toBe(false)
    })

    it('已检不足 3 条时提示正在估算', () => {
        expect(linkCheckRemainLabel(task({ checked: 2 }))).toBe('正在估算剩余时间…')
    })

    it('按已检速度估算剩余时间', () => {
        const current = task({ checked: 10, total: 20, started_at: new Date(Date.now() - 10_000).toISOString() })
        expect(linkCheckRemainLabel(current)).toMatch(/^大约还要 \d+ 秒$/)
        expect(linkCheckRemainShort(current)).toMatch(/^\d+s$/)
        expect(linkCheckPercent(current)).toBe(50)
    })
})
