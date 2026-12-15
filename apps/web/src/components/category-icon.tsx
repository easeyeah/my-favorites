import {
    BookOpen, BriefcaseBusiness, ChartColumn, Cloud, CodeXml, Cpu, Database, Film, Folder,
    House, LockKeyhole, Newspaper, NotebookPen, Palette, Server, Tag, Wrench, type LucideIcon,
} from 'lucide-react'

// 仅影响展示，未知类目保留文件夹语义，无需为每个名字随机指定图案。
const symbols: [RegExp, LucideIcon][] = [
    [/安全|加密|隐私/, LockKeyhole],
    [/数据库/, Database],
    [/容器|运维|服务器|后端|部署|docker|kubernetes|k8s/i, Server],
    [/模型|智能|\b(?:ai|llm)\b/i, Cpu],
    [/云|网络|api/i, Cloud],
    [/统计|分析|可视化/, ChartColumn],
    [/开发|编程|代码|算法|前端|react|vue|rust|python|javascript|typescript/i, CodeXml],
    [/商业|财经|创业|增长/, BriefcaseBusiness],
    [/生活|居家/, House],
    [/学习|教育|课程|教程|指南|读书|手册/, BookOpen],
    [/设计|创意|配色|灵感|css|tailwind/i, Palette],
    [/娱乐|影视|视频|电影|影音|媒体/, Film],
    [/工具|资源|效率|软件|自动化/, Wrench],
    [/笔记|写作|文档|卡片/, NotebookPen],
    [/周刊|资讯|新闻|日报|博客/, Newspaper],
]

export function CategoryIcon({ name, tag = false, size = 15 }: { name: string; tag?: boolean; size?: number }) {
    const label = tag ? name : name.split('/')[0]!
    const Glyph = symbols.find(([pattern]) => pattern.test(label))?.[1] ?? (tag ? Tag : Folder)
    return <Glyph aria-hidden size={size} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" />
}
