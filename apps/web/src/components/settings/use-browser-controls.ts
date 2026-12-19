import { useCallback, useEffect, useRef, useState } from 'react'
import type { BrowserAction, BrowserStatus } from '@mf/shared'
import type { AdminConfig } from '@/lib/api'
import { browserAction, CONNECTION_CHANGED } from '@/lib/browser-link'

export function useBrowserControls(cfg: AdminConfig, refreshInterval?: number) {
    const [status, setStatus] = useState<BrowserStatus>()
    const [statusError, setStatusError] = useState<Error>()
    const [actionError, setActionError] = useState('')
    const [pendingAction, setPendingAction] = useState<BrowserAction>()
    const active = useRef(false)
    const generation = useRef(0)
    const refresh = useCallback(async () => {
        const run = ++generation.current
        try {
            const next = await browserAction(cfg, 'status')
            if (run === generation.current) {
                setStatus(next)
                setStatusError(undefined)
            }
        } catch (e) {
            if (run === generation.current) {
                setStatus(undefined)
                setStatusError(e instanceof Error ? e : new Error('请重新连接插件'))
            }
        }
    }, [cfg])
    useEffect(() => {
        const check = () => {
            if (!active.current && !document.hidden) void refresh()
        }
        void refresh()
        window.addEventListener(CONNECTION_CHANGED, check)
        window.addEventListener('focus', check)
        const timer = refreshInterval ? window.setInterval(check, refreshInterval) : undefined
        return () => {
            generation.current++
            window.clearInterval(timer)
            window.removeEventListener(CONNECTION_CHANGED, check)
            window.removeEventListener('focus', check)
        }
    }, [refresh, refreshInterval])

    async function execute(action: BrowserAction) {
        if (active.current) return false
        active.current = true
        ++generation.current
        setPendingAction(action)
        setActionError('')
        if (action === 'enable' || action === 'disable')
            setStatus(prev => prev && { ...prev, on: action === 'enable', info: undefined })
        try {
            await browserAction(cfg, action)
            return true
        } catch (e) {
            setActionError(e instanceof Error ? e.message : '操作未完成，请检查插件连接后重试。')
            return false
        } finally {
            await refresh()
            active.current = false
            setPendingAction(undefined)
        }
    }

    return { status, statusError, actionError, pendingAction, busy: !!pendingAction, refresh, execute }
}
