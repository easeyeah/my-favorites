import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { isMock } from '@/lib/mock'

export function NewtabCard() {
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState(false)
    async function download() {
        setBusy(true)
        setError(false)
        try {
            const { default: Zip } = await import('jszip')
            const zip = new Zip()
            zip.file('manifest.json', JSON.stringify({
                manifest_version: 3,
                name: 'my-favorites 新标签页',
                version: '1.0.0',
                description: '打开新标签页时访问你的 my-favorites 起始页。',
                chrome_url_overrides: { newtab: 'start.html' },
            }, null, 2))
            zip.file('start.html', '<!doctype html><meta charset="utf-8"><title>my-favorites</title><script src="start.js"></script>')
            const target = new URL('/newtab.html', location.origin)
            zip.file('start.js', 'location.replace(' + JSON.stringify(target.href) + ')')
            const url = URL.createObjectURL(await zip.generateAsync({ type: 'blob' }))
            const link = document.createElement('a')
            link.href = url
            link.download = 'my-favorites-newtab.zip'
            link.click()
            setTimeout(() => URL.revokeObjectURL(url), 60_000)
        } catch {
            setError(true)
        } finally {
            setBusy(false)
        }
    }
    return (
        <section className="space-y-4 text-[13px]">
            <p>在起始页搜索书签、打开常用站点，按需添加天气、黄历和公网 IP。</p>
            <p className="text-muted-foreground">主扩展会保留你现在的新标签页。可以直接收藏预览页，也可以单独安装扩展。</p>
            <div className="flex flex-wrap gap-2">
                <Button asChild><a href={isMock() ? '/newtab.html?mock' : '/newtab.html'} target="_blank" rel="noopener">预览效果</a></Button>
                <Button variant="secondary" disabled={busy} onClick={download}>{busy ? '正在打包…' : '下载新标签页扩展'}</Button>
            </div>
            {error && <p role="alert">生成安装包失败，请刷新页面后重新下载。</p>}
            <div className="bg-muted rounded-xl p-4 leading-6">
                <h3 className="font-semibold">在 Chrome 或 Edge 中安装</h3>
                <ol className="list-decimal pl-5">
                    <li>解压下载的 ZIP 文件，保留解压后的文件夹。</li>
                    <li>打开浏览器的扩展管理页，开启「开发者模式」。</li>
                    <li>点击「加载已解压的扩展程序」，选择该文件夹，打开新标签页并确认更改。</li>
                </ol>
                <p className="text-muted-foreground mt-2 break-all">安装包指向 {location.origin}，不包含登录凭据。更换地址后需重新下载。停用或移除此扩展不影响书签管理。</p>
            </div>
        </section>
    )
}
