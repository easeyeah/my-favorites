/** D186 同一份模板标识用于管理台选择、预览、发布和配置更新。 */
export const navTemplates = [
    { id: 'grid', name: '经典宫格', note: '山湖搜索，左侧目录与分区宫格' },
    { id: 'list', name: '极简清单', note: '编号清单，分组折叠查看域名' },
    { id: 'cards', name: '书签速查', note: '一行一类，小图标和站名紧凑排列' },
    { id: 'home', name: '个人主页', note: '田野时钟，切换分类快速打开站点' },
    { id: 'coast', name: '海岸灯塔', note: '全宽海景，横滑浏览各组站点' },
    { id: 'journal', name: '纸上杂志', note: '双栏选读，突出每组首个站点' },
    { id: 'board', name: '效率看板', note: '多列并排，按需展开单组' },
    { id: 'orbit', name: '星轨桌面', note: '左侧筛选，右侧图标翻页' },
] as const

export type NavTemplate = (typeof navTemplates)[number]['id']
