// 服务端渲染的阅读页单独加载此入口，整理沿用当前实例的管理台写凭证。
import { canonicalServiceOrigin, sameServiceOrigin } from '@mf/shared'
import { loadConfig, loadPrivateVisible, tokenFor } from './lib/api/config'

const canonicalOrigin = location.protocol.startsWith('http') ? canonicalServiceOrigin(location.origin) : location.origin
const hopping = canonicalOrigin !== location.origin
if (hopping) location.replace(canonicalOrigin + location.pathname + location.search + location.hash)

const button = document.querySelector<HTMLButtonElement>('#reformat')
const status = document.querySelector<HTMLElement>('#reformat-status')
const card = document.querySelector<HTMLElement>('main.kb-card')
const POLL_INTERVAL_MS = 1200

function showImagePlaceholder(image: HTMLImageElement) {
    const placeholder = document.createElement('span')
    placeholder.className = 'kb-image-placeholder'
    placeholder.setAttribute('role', 'img')
    const description = image.alt.trim()
    const caption = image.closest('figure')?.querySelector('figcaption')?.textContent?.trim()
    const label = description && description !== '插图' ? description + '（图片暂不可用）' : '图片暂不可用'
    placeholder.setAttribute('aria-label', label)
    placeholder.textContent = caption === description ? '图片暂不可用' : label
    image.replaceWith(placeholder)
}

if (card) {
    // error 不冒泡，捕获阶段同时覆盖懒加载和重新整理后插入的正文。
    card.addEventListener('error', event => {
        const image = event.target
        if (image instanceof HTMLImageElement && image.matches('.kb-body img')) showImagePlaceholder(image)
    }, true)
    // 模块就绪前可能已收到首屏图片的失败事件。
    for (const image of card.querySelectorAll<HTMLImageElement>('.kb-body img')) {
        if (image.complete && image.naturalWidth === 0) showImagePlaceholder(image)
    }
}

function bindReformat(button: HTMLButtonElement, status: HTMLElement, card: HTMLElement) {
    const endpoint = '/api/v1/materials/' + encodeURIComponent(button.dataset.id!) + '/reformat'
    const owner = button.dataset.owner ?? ''
    async function request(method: 'GET' | 'POST') {
        const cfg = loadConfig()
        const token = sameServiceOrigin(cfg.serverUrl, location.origin) ? cfg.token : tokenFor(location.origin)
        const res = await fetch(endpoint, {
            method, cache: 'no-store', signal: AbortSignal.timeout(15000),
            headers: {
                'X-MF-Preview-Owner': owner,
                ...(token ? { Authorization: 'Bearer ' + token } : {}),
                ...(loadPrivateVisible() ? { 'X-MF-Private': '1' } : {}),
            },
        })
        if (res.status === 401) throw Error('登录已过期，请在管理台登录后回到本页重试。')
        const result = await res.json() as { state?: string; html?: string; revision?: string; reason?: string; hint?: string }
        if (!res.ok || result.state === 'failed') throw Error(result.hint || result.reason || '暂时无法整理这篇资料。')
        return result
    }

    async function reformat(start: boolean) {
        if (button.disabled) return
        button.disabled = true
        button.textContent = '正在整理…'
        status.textContent = '可继续阅读'
        try {
            if (start) await request('POST')
            for (;;) {
                const result = await request('GET')
                if (result.state === 'clean' && result.html) {
                    if (result.revision && result.revision === card.dataset.readingRevision) {
                        status.textContent = '整理完成，排版与当前阅读版一致'
                    } else {
                        const scrollTop = window.scrollY
                        card.innerHTML = result.html
                        card.dataset.readingRevision = result.revision ?? ''
                        window.scrollTo({ top: scrollTop, behavior: 'instant' })
                        status.textContent = '阅读版已更新'
                    }
                    break
                }
                if (result.state !== 'inflight') throw Error('整理已中断，请重试。')
                await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
            }
        } catch (err) {
            status.textContent = err instanceof TypeError || (err instanceof DOMException && err.name === 'TimeoutError')
                ? '连接中断，请稍后重试。' : err instanceof Error ? err.message : '整理失败，请重试。'
        } finally {
            button.textContent = '重新整理'
            button.disabled = false
        }
    }
    button.addEventListener('click', () => void reformat(true))
    if (button.dataset.pending === 'true') void reformat(false)
}

if (!hopping && button && status && card) bindReformat(button, status, card)
