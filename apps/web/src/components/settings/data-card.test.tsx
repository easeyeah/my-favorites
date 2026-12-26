import { describe, expect, it } from 'vitest'
import type { ReactNode } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { DataCard } from './data-card'
import { ShellContext } from '@/components/layout'
import { loadModules } from '@/lib/modules'
import type { AdminConfig } from '@/lib/api'

const cfg: AdminConfig = { serverUrl: 'http://localhost:3000', token: 'mock-token' }

function renderCard(node: ReactNode = <DataCard />) {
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
            {node}
        </ShellContext.Provider>,
    )
}

describe('数据管理界面', () => {
    it('默认只露出导入和导出，格式与来源进弹窗', async () => {
        renderCard()
        expect(await screen.findByRole('button', { name: '导入' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '导出' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '导出 JSON' })).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '导入 JSON 或 HTML…' })).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '补入缺失书签…' })).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: '导入' }))
        expect(await screen.findByRole('dialog', { name: '导入' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '补入缺失书签…' })).toBeInTheDocument()
        expect(screen.getByText('选择 HTML')).toBeInTheDocument()
        expect(screen.getByText('选择 JSON')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '仅收藏夹栏' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: '补入缺失书签…' }))
        expect(await screen.findByRole('dialog', { name: '补入缺失书签' })).toBeInTheDocument()
        expect(await screen.findByText('来源有效链接：12 条（仅 http/https）')).toBeInTheDocument()
        fireEvent.keyDown(screen.getByRole('dialog', { name: '补入缺失书签' }), { key: 'Escape' })

        fireEvent.click(screen.getByRole('button', { name: '导出' }))
        expect(await screen.findByRole('dialog', { name: '导出' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '导出 JSON' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '导出 HTML' })).toBeInTheDocument()
    })

    it('高级操作直接展示替换与恢复，恢复先确认', async () => {
        renderCard()
        expect(await screen.findByText('高级操作')).toBeInTheDocument()
        expect(screen.queryByText('高级操作 · 替换整个书签库')).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: '选择备份' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '从浏览器重新导入…' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: '从浏览器重新导入…' }))
        expect(await screen.findByRole('dialog', { name: '从浏览器重新导入' })).toBeInTheDocument()
        expect(await screen.findByText('将替换的全库数据')).toBeInTheDocument()
        expect(screen.getByText('来源范围不限制整库清空。')).toBeInTheDocument()
        fireEvent.keyDown(screen.getByRole('dialog', { name: '从浏览器重新导入' }), { key: 'Escape' })
        fireEvent.click(screen.getByRole('button', { name: '选择备份' }))
        expect(await screen.findByRole('dialog', { name: '从备份恢复' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '选择备份文件' })).toBeInTheDocument()
    })
})
