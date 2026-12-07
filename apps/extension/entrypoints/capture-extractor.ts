/**
 * 正文提取器（未列出脚本，D97）：background 经 executeScript files 注入执行。
 * 结果写 data-mf-capture 属性，由 background 第二步 func 注入读取——MV3 隔离世界
 * 禁 eval，库代码无法经 func 序列化；files 注入无返回值，DOM 属性是回传通道。
 */
import { defineUnlistedScript } from 'wxt/utils/define-unlisted-script'
import { extractCapture } from '../src/lib/capture-page'

export default defineUnlistedScript(() => {
    try {
        const result = extractCapture(document)
        document.documentElement.setAttribute('data-mf-capture', JSON.stringify(result))
    } catch {
        // 任何异常：不写属性，background 走 legacy func 兜底（innerText 全页）
    }
})
