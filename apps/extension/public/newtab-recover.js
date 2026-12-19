/* D235：D208 升级后，浏览器可能仍按旧清单打开本页。
 * 当前主扩展清单不再声明 chrome_url_overrides，本页只保留旧路径，避免 ERR_FILE_NOT_FOUND。
 * 先尝试重载扩展；若配置仍保留旧接管，页面会提示移除后重新加载。 */
;(function recoverDefaultNewTab() {
    const FLAG = 'mf-ntp-recover-at'
    const RETRY_MS = 4000
    try {
        const last = Number(sessionStorage.getItem(FLAG) || '0')
        if (last && Date.now() - last < RETRY_MS) return
        sessionStorage.setItem(FLAG, String(Date.now()))
        chrome.runtime.reload()
    } catch (err) {
        console.warn('恢复默认新标签页失败', err)
    }
})()
