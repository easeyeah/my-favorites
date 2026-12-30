import { normalizeFolderName } from '@mf/shared'

// 目录末级限定具体能力时，要求独立用途能支持它。只看用途名和动作，
// 不让操作对象、候选别名或原文中提到的外部服务单独证明能力。
const capabilities: Array<[RegExp, RegExp]> = [
    [/^(?:(?:代码|源码|仓库|项目|git)托管(?:平台|服务)?|(?:代码|源码|git)仓库|版本控制)$/, /(?:代码|源码|仓库|项目|git)托管|版本控制|代码仓库|仓库管理|git服务|^托管$/],
    [/^(?:平面|平面设计|海报设计)$/, /平面|海报|视觉设计|排版/],
    [/^(?:修图|图片编辑|图像处理)$/, /修图|图片编辑|图像处理|照片修复|图像修复|图片处理/],
    [/^(?:图表|制图)$/, /图表|导图|脑图|流程图|绘图|作图|制图|可视化/],
    [/^(?:在线)?(?:表单|问卷|数据采集)$/, /表单|问卷|数据采集|数据收集|收集数据/],
    [/^(?:软件|资源|应用|文件)下载$/, /下载|安装包/],
]

export function supportsPurpose(p: { label: string; action?: string }, folder: string): boolean {
    const name = normalizeFolderName(folder)
    const label = normalizeFolderName(p.label)
    const action = normalizeFolderName(p.action ?? '')
    const capability = capabilities.find(([target]) => target.test(name))
    if (!capability) return true // 未知自定义名称保留语义匹配
    // 即使模型给出了完全同名的类目，也不能把明确的间接动作当成操作能力。
    if (/^(?:发现|浏览|分享|交流|推荐|讨论|学习|介绍|和|与|、)+$/.test(action)) return false
    if (label === name) return true
    if (/社区|论坛|交流|导航|教程|资讯|评测|推荐|发现|分享/.test(label)) return false
    // 下载目录只认用途名。产品下载页的动作常是安装，不能据此把「跨设备传输」送进资源下载。
    if (/^(?:软件|资源|应用|文件)下载$/.test(name)) return capability[1].test(label)
    return capability[1].test(label) || capability[1].test(action)
}
