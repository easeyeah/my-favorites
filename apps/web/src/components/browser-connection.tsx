import { useEffect, useState } from 'react'
import { Monitor } from 'lucide-react'
import { type AdminConfig } from '@/lib/api'
import {
    AccountMismatch,
    Disconnected,
    browserAction,
    CONNECTION_CHANGED,
    pairedBefore,
    PAIR_HASH,
} from '@/lib/browser-link'
import { isMock } from '@/lib/mock'
import { Button } from '@/components/ui/button'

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
        missing: '连接浏览器',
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
            className="hover:bg-muted flex items-center gap-1.5 rounded-md px-2 py-1 text-xs"
            onClick={() => {
                location.hash = state === 'missing' || state === 'error' ? PAIR_HASH : '#settings/browser'
            }}
        >
            <span className={'size-1.5 rounded-full ' + color[state]} />
            {labels[state]}
        </button>
    )
}

export function BrowserGuide({ userId }: { userId: string }) {
    const key = 'mf-browser-guide:' + userId
    const [skip, setSkip] = useState(() => localStorage.getItem(key) === '1')
    if (skip) return null
    return (
        <section
            className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted px-4 py-3.5"
            aria-label="连接当前浏览器"
        >
            <div>
                <h2 className="flex items-center gap-2 text-sm font-semibold">
                    <Monitor className="size-4" />
                    连接当前浏览器
                </h2>
                <p className="text-muted-foreground mt-1 text-xs">
                    用当前账号一键收藏、导入浏览器书签。双向同步由你单独开启。
                </p>
            </div>
            <div className="flex flex-wrap items-center gap-1">
                <Button size="sm" onClick={() => (location.hash = PAIR_HASH)}>
                    连接浏览器
                </Button>
                <Button size="sm" variant="ghost" onClick={() => (location.hash = '#settings/browser?install=1')}>
                    安装插件
                </Button>
                <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                        localStorage.setItem(key, '1')
                        setSkip(true)
                    }}
                >
                    暂时跳过
                </Button>
            </div>
        </section>
    )
}
