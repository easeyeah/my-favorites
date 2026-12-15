/**
 * D154：分类提示词通用原则（popup 建议 / 收纳盒 LLM 归位共用，D102② 收口）。
 *
 * 缘起：juejin.cn（开发者社区）被归「阅读」——按内容呈现形式（文章流）而不是
 * 站点/页面的主体用途判断。规则表（classify-rules）负责已知域名；这段原则负责
 * 模型面对陌生站点时的同一语义，避免同类判断在多个 prompt 里各写一份、各自漂移。
 */
export const CLASSIFY_PRINCIPLE =
    '判断类目先看「这个站点/页面是做什么的、面向谁」，再看具体内容：技术社区、开发者博客的文章流仍按技术开发归类，不因为长得像文章列表就归阅读或新闻资讯；文档站、工具站、课程站按站点用途归类；只有确实以「阅读某类内容」为目的的站点才归阅读。'

/** 用户整理偏好注入（与整理任务同一来源 store.getOrganizeRules；同一偏好应在所有分类入口生效） */
export function userRulesNote(rules: string[]): string {
    return rules.length > 0 ? `\n用户整理偏好（必须遵守）：${JSON.stringify(rules)}` : ''
}
