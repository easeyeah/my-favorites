import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AiUsageCard } from './ai-usage-card'
import { ShellContext } from '@/components/layout'
import type { AdminConfig } from '@/lib/api'
import { loadModules } from '@/lib/modules'

vi.mock('@/lib/api', async () => {
    const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
    return {
        ...actual,
        apiCall: vi.fn(async () => {
            return {
                range: '7d',
                cnyPerUsd: 7.2,
                summary: {
                    calls: 12,
                    promptTokens: 8000,
                    completionTokens: 2000,
                    totalTokens: 10000,
                    costUsdMicros: 9000,
                    costUsd: 0.009,
                    costCny: 0.065,
                    pricedCalls: 11,
                    unpricedCalls: 1,
                    peakCalls: 4,
                    offpeakCalls: 7,
                },
                byModel: [
                    {
                        model: 'deepseek-chat',
                        calls: 12,
                        promptTokens: 8000,
                        completionTokens: 2000,
                        totalTokens: 10000,
                        costUsdMicros: 9000,
                        costUsd: 0.009,
                        costCny: 0.065,
                        priceSource: 'seed',
                        peakCalls: 4,
                        offpeakCalls: 7,
                    },
                ],
                byDay: [
                    {
                        day: '2026-12-23',
                        calls: 12,
                        promptTokens: 8000,
                        completionTokens: 2000,
                        totalTokens: 10000,
                        costUsdMicros: 9000,
                        costUsd: 0.009,
                        costCny: 0.065,
                    },
                ],
                priceCatalog: { syncedAt: '2026-12-23T09:00:00.000Z', source: 'seed', modelCount: 18 },
                timeWindows: {
                    rules: ['DeepSeek：工作日高峰，其余空闲'],
                    deepseekNow: 'offpeak',
                    note: '按时段乘算。',
                },
            }
        }),
    }
})

const cfg: AdminConfig = { serverUrl: 'http://localhost:3000', token: 'mock-token' }

function renderCard() {
    return render(
        <ShellContext.Provider
            value={{
                cfg,
                setCfg: () => {},
                serverInfo: { ok: true, form: 'demo', version: '0.3.2-mock', deployMode: 'unified', registrationOpen: true },
                currentUser: null,
                connected: true,
                badges: { inbox: 0 },
                refreshBadges: () => {},
                modules: loadModules(),
                setModules: () => {},
            }}
        >
            <AiUsageCard />
        </ShellContext.Provider>,
    )
}

describe('用量报表界面', () => {
    it('说明默认收起，点提示按钮后展开；有数据时显示图表', async () => {
        renderCard()
        await waitFor(() => expect(screen.getByRole('group', { name: /按日Token柱状图/ })).toBeInTheDocument())
        expect(screen.queryByText(/费用按公开模型价目自动估算/)).not.toBeInTheDocument()
        expect(screen.getAllByText('deepseek-chat').length).toBeGreaterThan(0)
        expect(screen.queryByRole('navigation', { name: '用量按日分页' })).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '刷新价目' })).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: '说明' }))
        expect(screen.getByText(/费用按公开模型价目自动估算/)).toBeInTheDocument()
        expect(screen.getByText(/时段价（上海时区）/)).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: '说明' }))
        expect(screen.queryByText(/费用按公开模型价目自动估算/)).not.toBeInTheDocument()
    })

    it('切换图表指标会改柱状图标签', async () => {
        renderCard()
        await waitFor(() => expect(screen.getByRole('group', { name: /按日Token柱状图/ })).toBeInTheDocument())
        fireEvent.click(screen.getByRole('button', { name: '调用' }))
        expect(screen.getByRole('group', { name: /按日调用柱状图/ })).toBeInTheDocument()
    })
})
