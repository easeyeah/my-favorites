---
"@mf/server": patch
"@mf/extension": patch
---

菜单「收藏到资料」400 修复（D144 补记）：显式转资料的抓取窗与 D143 创建即触发的自动归位竞态——抓取期间归位 move 递增 content_revision 被 crawlOne 防脏写守卫误判 stale，整次成功抓取被丢弃。修法：事后校验只认实体身份变化（被删/URL 改/隐私收紧），revision 比对仅对候选绑定抓取保留；右键菜单补 📚 图标，content_too_thin / stale_candidate 失败文案人话化
