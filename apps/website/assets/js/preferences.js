// Run before styles load so a saved theme is applied on the first paint.
const root = document.documentElement
const systemTheme = matchMedia('(prefers-color-scheme: dark)')
function preference(key, value) {
    try {
        if (value) localStorage.setItem('favark.' + key, value)
        return localStorage.getItem('favark.' + key)
    } catch (error) {
        console.warn('Favark preferences unavailable', error)
    }
}
root.lang = preference('language') || (navigator.language.startsWith('en') ? 'en' : 'zh-CN')
root.dataset.theme = preference('theme') || (systemTheme.matches ? 'dark' : 'light')
