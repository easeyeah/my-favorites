import { useRef, type MouseEvent as ReactMouseEvent, type RefObject } from 'react'

export function useLibraryMarquee(
    listWrapRef: RefObject<HTMLDivElement | null>,
    checked: Set<string>,
    setChecked: (next: Set<string>) => void,
) {
    const suppressRowClick = useRef(false)

    const startMarquee = (event: ReactMouseEvent) => {
        if (event.button !== 0) return
        const target = event.target as HTMLElement
        if (
            target.closest(
                '[data-marquee-skip],[data-bid],a,button,input,select,textarea,[role="checkbox"],[role="button"]',
            )
        ) return
        event.preventDefault()

        const wrap = listWrapRef.current
        if (!wrap) return
        const sx = event.clientX
        const sy = event.clientY
        const base = new Set(event.ctrlKey || event.metaKey || event.shiftKey ? checked : [])
        let moved = false
        let lastKey = ''
        const overlay = wrap.querySelector<HTMLDivElement>('[data-marquee-overlay]')
        const prevUserSelect = document.body.style.userSelect

        const onMove = (moveEvent: MouseEvent) => {
            if (!moved && Math.abs(moveEvent.clientX - sx) + Math.abs(moveEvent.clientY - sy) < 4) return
            if (!moved) {
                moved = true
                suppressRowClick.current = true
                document.body.style.userSelect = 'none'
                if (overlay) overlay.style.display = 'block'
            }
            const bounds = wrap.getBoundingClientRect()
            const x0 = Math.min(sx, moveEvent.clientX) - bounds.x
            const y0 = Math.min(sy, moveEvent.clientY) - bounds.y
            const x1 = Math.max(sx, moveEvent.clientX) - bounds.x
            const y1 = Math.max(sy, moveEvent.clientY) - bounds.y
            if (overlay) {
                overlay.style.left = `${x0}px`
                overlay.style.top = `${y0}px`
                overlay.style.width = `${x1 - x0}px`
                overlay.style.height = `${y1 - y0}px`
            }
            const hit = new Set(base)
            for (const row of wrap.querySelectorAll<HTMLElement>('[data-bid]')) {
                const rowBounds = row.getBoundingClientRect()
                if (
                    rowBounds.right > bounds.x + x0 &&
                    rowBounds.left < bounds.x + x1 &&
                    rowBounds.bottom > bounds.y + y0 &&
                    rowBounds.top < bounds.y + y1
                ) hit.add(row.dataset.bid!)
            }
            const key = [...hit].sort().join(',')
            if (key !== lastKey) {
                lastKey = key
                setChecked(new Set(hit))
            }
        }

        const onUp = () => {
            window.removeEventListener('mousemove', onMove)
            window.removeEventListener('mouseup', onUp)
            document.body.style.userSelect = prevUserSelect
            if (overlay) overlay.style.display = 'none'
            if (moved) {
                suppressRowClick.current = true
                window.setTimeout(() => {
                    suppressRowClick.current = false
                }, 80)
            }
        }

        window.addEventListener('mousemove', onMove)
        window.addEventListener('mouseup', onUp)
    }

    return { suppressRowClick, startMarquee }
}
