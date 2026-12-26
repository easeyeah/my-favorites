import { ArrowRight, Bookmark, Bot, ClipboardPaste, Copy, FolderOpen, Link2, Smartphone } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/shared'
import { useRoute, useShell } from '@/components/layout'
import { SectionTitle } from '@/components/settings/section-title'

function FlowStep({ icon, title, detail }: { icon: ReactNode; title: string; detail: string }) {
    return (
        <li className="flex min-w-0 flex-1 items-center gap-2.5">
            <span aria-hidden="true" className="bg-background text-primary inline-flex size-9 shrink-0 items-center justify-center rounded-lg shadow-sm">{icon}</span>
            <span className="min-w-0">
                <span className="block text-sm font-medium">{title}</span>
                <span className="settings-help block">{detail}</span>
            </span>
        </li>
    )
}

function CaptureMethod({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
    return (
        <section className="bg-muted/50 rounded-xl p-4 transition-colors hover:bg-muted/70 hover:shadow-sm focus-within:bg-muted/70">
            <div className="mb-3 flex items-center gap-2">
                <span aria-hidden="true" className="bg-background text-primary inline-flex size-8 shrink-0 items-center justify-center rounded-lg shadow-sm">{icon}</span>
                <h4 className="text-sm font-semibold">{title}</h4>
            </div>
            {children}
        </section>
    )
}

/** D143：不装扩展也能把网页收进来。入口与结果用流程图式布局表达。 */
export function CaptureCard() {
    const { cfg } = useShell()
    const { go } = useRoute()
    const origin = typeof location !== 'undefined' ? location.origin : cfg.serverUrl.replace(/\/$/, '')
    const bookmarklet =
        "javascript:void(window.open('" +
        origin +
        "/#bookmarks?add='+encodeURIComponent(location.href)+(document.title?'&title='+encodeURIComponent(document.title):''),'_blank'))"
    const secure = typeof window !== 'undefined' && window.isSecureContext

    const copy = async (text: string, label: string) => {
        try {
            await navigator.clipboard.writeText(text)
        } catch {
            // 自建服务经局域网 HTTP 访问时没有 Clipboard API。
            const field = document.createElement('textarea')
            field.value = text
            field.style.position = 'fixed'
            field.style.opacity = '0'
            document.body.append(field)
            const focused = document.activeElement
            field.select()
            try {
                if (!document.execCommand('copy')) {
                    toast.err('复制失败')
                    return
                }
            } catch {
                toast.err('复制失败')
                return
            } finally {
                field.remove()
                if (focused instanceof HTMLElement) focused.focus()
            }
        }
        toast.ok(`${label}已复制`)
    }

    const shortcutRecipe = [
        '1. 快捷指令 App → 新建快捷指令，开启「在共享表单中显示」，接收类型选「URL」。',
        '2. 添加「URL 编码」动作，输入选「快捷指令输入」。',
        `3. 添加「打开 URL」动作：「${origin}/#bookmarks?add=」拼接编码结果。`,
        '4. 在任意 App 的分享面板选择该快捷指令，即可带着网址打开管理台预填。',
    ].join('\n')

    return (
        <div className="settings-stack">
            <div>
                <p className="settings-help">电脑或手机没装扩展时，也能把正在看的网页存入书签库。</p>
                <ol aria-label="网页收藏流程" className="bg-muted/50 mt-3 flex flex-col gap-4 rounded-xl p-4 sm:flex-row sm:items-center">
                    <FlowStep icon={<Link2 className="size-4" />} title="发送链接" detail="书签栏或手机分享" />
                    <li aria-hidden="true" className="text-muted-foreground ml-2.5 shrink-0 sm:ml-0">
                        <ArrowRight className="size-4 rotate-90 sm:rotate-0" />
                    </li>
                    <FlowStep icon={<Bookmark className="size-4" />} title="确认收藏" detail="网址已预填" />
                    <li aria-hidden="true" className="text-muted-foreground ml-2.5 shrink-0 sm:ml-0">
                        <ArrowRight className="size-4 rotate-90 sm:rotate-0" />
                    </li>
                    <FlowStep icon={<FolderOpen className="size-4" />} title="存入书签库" detail="未选目录先到收纳盒" />
                </ol>
            </div>

            <div>
                <SectionTitle>从哪里收藏</SectionTitle>
                <div className="mt-2 grid gap-3 sm:grid-cols-2">
                    <CaptureMethod icon={<Bookmark className="size-4" />} title="电脑书签栏">
                        <p className="settings-help mb-3">把下方按钮拖到书签栏，浏览网页时点击它。</p>
                        <div className="flex flex-wrap items-center gap-2">
                            <a
                                ref={link => {
                                    // React 会重写 JSX 的 javascript: URL。拖到书签栏需要原始地址。
                                    link?.setAttribute('href', bookmarklet)
                                }}
                                href="#"
                                draggable
                                onClick={event => event.preventDefault()}
                                className="bg-primary text-primary-foreground hover:bg-primary-hover inline-flex min-h-8 cursor-grab items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:cursor-grabbing"
                                title="拖到浏览器书签栏"
                            >
                                <Bookmark className="size-3.5" /> 收藏到藏舟
                            </a>
                            <Button variant="outline" size="sm" onClick={() => void copy(bookmarklet, '书签栏按钮代码')}>
                                <Copy className="size-3.5" /> 复制代码
                            </Button>
                        </div>
                        <p className="settings-help mt-2">也可以复制代码，粘贴到新书签的网址栏。</p>
                    </CaptureMethod>

                    <CaptureMethod icon={<Smartphone className="size-4" />} title="手机系统分享">
                        {secure ? (
                            <p className="settings-help">在支持的浏览器菜单中安装管理台，再从手机分享菜单选择「藏舟」。</p>
                        ) : (
                            <p className="settings-help">当前地址使用 HTTP。通过 HTTPS 打开后，可在支持的浏览器中安装并接收分享。</p>
                        )}
                        <Button variant="outline" size="sm" className="mt-3" onClick={() => void copy(shortcutRecipe, 'iOS 快捷指令步骤')}>
                            <Copy className="size-3.5" /> 复制 iOS 快捷指令步骤
                        </Button>
                    </CaptureMethod>

                    <CaptureMethod icon={<ClipboardPaste className="size-4" />} title="手动粘贴">
                        <p className="settings-help mb-3">复制链接，直接粘贴到添加书签窗口。</p>
                        <Button variant="outline" size="sm" onClick={() => go('bookmarks', { add: '1' })}>
                            添加书签
                        </Button>
                    </CaptureMethod>

                    <CaptureMethod icon={<Bot className="size-4" />} title="AI 工具代收">
                        <p className="settings-help mb-3">接入 MCP 后，可让 Claude 或 Cursor 代为收藏链接。</p>
                        <Button variant="outline" size="sm" onClick={() => go('capabilities', undefined, 'mcp')}>
                            查看 MCP 接入
                        </Button>
                    </CaptureMethod>
                </div>
            </div>

            <p className="settings-help">一键收藏、读取登录后的正文和保存页面快照，需要连接浏览器扩展。</p>
        </div>
    )
}
