import { iconPaths } from '@mf/shared'

export const msg = (el: HTMLElement, text: string, ok = true) => {
    el.textContent = text
    if (text) {
        const ns = 'http://www.w3.org/2000/svg'
        const svg = document.createElementNS(ns, 'svg')
        const path = document.createElementNS(ns, 'path')
        path.setAttribute('d', ok ? iconPaths.done : iconPaths.alert)
        svg.append(path)
        for (const [attr, value] of Object.entries({
            viewBox: '0 0 24 24',
            width: '15',
            height: '15',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.8',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            'aria-hidden': 'true',
        }))
            svg.setAttribute(attr, value)
        svg.style.verticalAlign = '-.18em'
        el.prepend(svg, ' ')
    }
    el.classList.toggle('ok', ok)
    el.classList.toggle('err', !ok)
}

export const hostOf = (u: string): string => {
    try {
        return new URL(u).host
    } catch {
        return u
    }
}
