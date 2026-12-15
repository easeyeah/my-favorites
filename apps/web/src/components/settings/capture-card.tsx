import { Copy, Inbox } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { SectionTitle } from '@/components/settings/section-title'

/**
 * D143 捕获通道：不装扩展也能把网页收进来——
 * 书签栏按钮（bookmarklet）/ 系统分享（PWA Web Share Target）/ 安装说明与平台限制如实标注。
 * 收藏后的自动归位与标题回填由服务端链路完成（粘贴即完整）；MCP 由 AI 收藏见「MCP 接入」分区。
 */
export function CaptureCard() {
    const { cfg } = useShell()
    const origin = typeof location !== 'undefined' ? location.origin : cfg.serverUrl.replace(/\/$/, '')
    // bookmarklet：在任意页面点击 → 新标签打开管理台预填添加弹窗（与 PWA 分享共用 ?add 落地）
    const bookmarklet =
        "javascript:void(window.open('" +
        origin +
        "/#bookmarks?add='+encodeURIComponent(location.href)+(document.title?'&title='+encodeURIComponent(document.title):''),'_blank'))"
    const secure = typeof window !== 'undefined' && window.isSecureContext

    const copy = (text: string, label: string): void => {
        void navigator.clipboard
            .writeText(text)
            .then(() => toast.ok(`${label}已复制`))
            .catch(() => toast.err('复制失败'))
    }

    const shortcutRecipe = [
        '1. 快捷指令 App → 新建快捷指令，开启「在共享表单中显示」，接收类型选「URL」。',
        '2. 添加「URL 编码」动作，输入选「快捷指令输入」。',
        `3. 添加「打开 URL」动作：「${origin}/#bookmarks?add=」拼接编码结果。`,
        '4. 在任意 App 的分享面板选择该快捷指令，即可带着网址打开管理台预填。',
    ].join('\n')

    return (
        <div className="space-y-5">
            <p className="text-muted-foreground text-[13px] leading-relaxed">
                不装浏览器扩展也能收藏：粘贴、书签栏按钮、手机系统分享、AI 经 MCP 收藏。收藏后服务端会自动抓取真实标题并按内容归位——粘贴一个网址就够了。
            </p>

            <div>
                <SectionTitle>书签栏按钮（bookmarklet）</SectionTitle>
                <div className="bg-muted/60 flex flex-wrap items-center gap-3 rounded-xl px-3 py-2.5">
                    <a
                        href={bookmarklet}
                        draggable
                        onClick={e => e.preventDefault()}
                        className="bg-primary text-primary-foreground hover:bg-primary-hover inline-flex cursor-grab items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors active:cursor-grabbing"
                        title="拖到浏览器书签栏"
                    >
                        <Inbox className="size-3.5" /> 收藏到 my-favorites
                    </a>
                    <Button variant="ghost" size="sm" onClick={() => copy(bookmarklet, 'bookmarklet 代码')}>
                        <Copy className="size-3.5" /> 复制代码
                    </Button>
                </div>
                <p className="text-muted-foreground mt-1.5 text-[11px] leading-relaxed">
                    把按钮拖到书签栏；在任意网页点击它 → 打开管理台并预填网址与标题，确认一步完成收藏（比扩展多一次确认，但目录建议可见、可改）。
                    不能拖拽时点「复制代码」，在书签管理器里新建书签、网址粘贴这段代码即可。
                </p>
            </div>

            <div>
                <SectionTitle>手机 / 系统分享</SectionTitle>
                {secure ? (
                    <div className="bg-muted/60 rounded-xl px-3 py-2.5 text-[13px] leading-relaxed">
                        <p>
                            用 Chrome / Edge 打开管理台 → 地址栏或菜单「安装应用」→ 之后在任意 App 的分享面板选择
                            「my-favorites」，网址会自动带进添加弹窗。
                        </p>
                        <p className="text-muted-foreground mt-1.5 text-xs">
                            iOS Safari 不支持网页接收系统分享——按下方快捷指令配方实现；或直接复制链接粘贴到「添加书签」。
                        </p>
                    </div>
                ) : (
                    <div className="bg-muted/60 rounded-xl px-3 py-2.5 text-[13px] leading-relaxed">
                        <p>
                            当前部署是 HTTP（非 localhost），浏览器不允许安装 PWA，系统分享暂不可用——
                            <strong>书签栏按钮不受影响</strong>。
                        </p>
                        <p className="text-muted-foreground mt-1.5 text-xs">
                            需要安装与系统分享时，给服务端配 HTTPS 反向代理（支持 MF_TRUST_PROXY 环境变量）。
                        </p>
                    </div>
                )}
                <Button variant="outline" size="sm" className="mt-2.5" onClick={() => copy(shortcutRecipe, 'iOS 快捷指令配方')}>
                    <Copy className="size-3.5" /> 复制 iOS 快捷指令配方
                </Button>
            </div>

            <p className="text-muted-foreground text-[11px] leading-relaxed">
                说明：扩展仍是可选的捕获加速器（一键收藏 + 登录墙页面 + 页面快照）；不用扩展时，本页通道 + 「MCP
                接入」的 AI 收藏覆盖日常入口。
            </p>
        </div>
    )
}