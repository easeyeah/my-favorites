import { useSyncExternalStore } from 'react'
import { loadPrivateVisible } from '@/lib/api'

// 同页由 savePrivateVisible 通知，其他标签页由 storage 通知。始终读取最新值，
// 不依赖可能迟到的事件负载。恢复浏览器缓存页面时也重新核对显隐范围。
function subscribe(notify: () => void) {
    window.addEventListener('mf:private-visible-changed', notify)
    window.addEventListener('storage', notify)
    window.addEventListener('pageshow', notify)
    return () => {
        window.removeEventListener('mf:private-visible-changed', notify)
        window.removeEventListener('storage', notify)
        window.removeEventListener('pageshow', notify)
    }
}

export function usePrivateVisible() {
    return useSyncExternalStore(subscribe, loadPrivateVisible, () => false)
}
