import { useEffect, useState } from 'react'
import { fetchers, type AdminConfig, type EntitlementView } from './api'

export function useCloudSubscription(cfg: AdminConfig, userId: string | undefined) {
    const [result, setResult] = useState<{
        cfg: AdminConfig
        userId: string
        view: EntitlementView | null
        error: boolean
    }>()
    useEffect(() => {
        if (!userId) return
        let active = true
        let pending = false
        let expiryTimer: number | undefined
        const refresh = async () => {
            if (!active || pending) return
            pending = true
            window.clearTimeout(expiryTimer)
            try {
                const view = await fetchers.entitlement(cfg)
                if (!active) return
                setResult({ cfg, userId, view, error: false })
                const expiresAt = view.subscription?.hostingExpiresAt
                if (expiresAt && !view.subscription?.readOnly) {
                    const remaining = Date.parse(expiresAt) - Date.now()
                    if (remaining > 0 && remaining <= 2_147_483_647)
                        expiryTimer = window.setTimeout(() => void refresh(), remaining + 100)
                }
            } catch {
                if (active) setResult({ cfg, userId, view: null, error: true })
            } finally {
                pending = false
            }
        }
        void refresh()
        const onFocus = () => void refresh()
        window.addEventListener('focus', onFocus)
        return () => {
            active = false
            window.clearTimeout(expiryTimer)
            window.removeEventListener('focus', onFocus)
        }
    }, [cfg, userId])

    return result?.cfg === cfg && result.userId === userId ? result : undefined
}
