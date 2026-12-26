import { useEffect, useState } from 'react'
import { Monitor } from 'lucide-react'
import { type AdminConfig } from '@/lib/api'
import {
    AccountMismatch,
    Disconnected,
    browserAction,
    CONNECTION_CHANGED,
    pairedBefore,
} from '@/lib/browser-link'
import { isMock } from '@/lib/mock'

type State = 'checking' | 'connected' | 'missing' | 'mismatch' | 'error'
export function useBrowserConnection(cfg: AdminConfig) {
    const [state, setState] = useState<State>('checking')
    useEffect(() => {
        let run = 0
        const check = async () => {
            const id = ++run
            if (isMock()) return setState('connected')
            if (!cfg.token || !pairedBefore()) return setState('missing')
            try {
                await browserAction(cfg, 'status')
                if (id === run) setState('connected')
            } catch (e) {
                if (id === run)
                    setState(
                        e instanceof AccountMismatch ? 'mismatch' : e instanceof Disconnected ? 'missing' : 'error',
                    )
            }
        }
        void check()
        window.addEventListener('focus', check)
        window.addEventListener('storage', checkStorage)
        function checkStorage(e: StorageEvent) {
            if (e.key === 'mf-browser-id') void check()
        }
        window.addEventListener(CONNECTION_CHANGED, check)
        return () => {
            run++
            window.removeEventListener('focus', check)
            window.removeEventListener('storage', checkStorage)
            window.removeEventListener(CONNECTION_CHANGED, check)
        }
    }, [cfg])
    return state
}

export function BrowserBadge({ state }: { state: State }) {
    const labels = {
        checking: '检查浏览器…',
        connected: '浏览器已连接',
        missing: '浏览器未连接',
        mismatch: '账号不一致',
        error: '连接异常',
    }
    const color = {
        checking: 'bg-muted-foreground',
        connected: 'bg-green-600',
        missing: 'bg-muted-foreground',
        mismatch: 'bg-amber-500',
        error: 'bg-red-500',
    }
    return (
        <button
            aria-label={labels[state]}
            title={labels[state]}
            className="hover:bg-muted flex items-center gap-1.5 rounded-md px-2 py-1 text-xs"
            onClick={() => {
                location.hash = '#settings/browser'
            }}
        >
            <span className={'size-1.5 rounded-full ' + color[state]} />
            <span className="hidden min-[400px]:inline">{labels[state]}</span>
            <Monitor aria-hidden="true" className="size-3.5 min-[400px]:hidden" />
        </button>
    )
}
