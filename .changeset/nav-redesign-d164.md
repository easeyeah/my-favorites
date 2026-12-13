---
"@mf/server": minor
"@mf/web": minor
---

导航站改版（D164）：参考主流导航站的版式语法——常用行真实点击排行推广到 grid/cards、分组锚点导航条、组序/组内序配置化（缺省接 D111 自然序）、明暗三态 + 主题色 10 选 + themeColor 白名单收口、搜索框即时过滤 + 多引擎外搜 + 公开语义融合（opt-in+限速+如实降级）、公开访客点击匿名上报反哺「常用」、发布递归子目录、📸 徽章读真实快照位、DELETE 站点端点 + 管理台删除按钮与热度回显、config 新键写侧校验；迁移 v34 删 nav_site.visibility 残留列（含 user-export 同步去列）。BREAKING CHANGE: 数据库迁移 v34（nav_site 删除 visibility 列，只前进不回滚）。
