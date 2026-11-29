---
"@mf/server": minor
"@mf/extension": minor
---

智能分类分级路由第一阶段（D97）+ 扩展正文提取改造：收纳盒归位在规则未命中后新增 embedding 原型层——margin（top1-top2）不低于 0.05 直接归位（organize_version 可撤销），其余条目把原型 top-3 候选注入既有 LLM prompt 缩圈；目录整理任务 triage 同步注入候选提示。

服务端升级到只前进迁移 v20：bookmark_embedding（sha256 输入指纹，标题/正文变更自动失效重算）+ folder_prototype（成员质心，moveBookmark 置脏 + 涓流重算）。嵌入走独立 EMBED_BASE_URL/EMBED_MODEL/EMBED_API_KEY（OpenAI 兼容；未配置则整层静默跳过，行为与现状完全一致）。隐私按「调模型」动作前后双校验，私密/隐私域不产生嵌入。校准脚本 scripts/calibrate-prototypes.mjs 进仓库（真实库复现验证数字）。

扩展：新增 @mozilla/readability 正文主干提取（未列出脚本 files 注入，DOM 属性回传）——旧 innerText 整页口径降为兜底，主干不足/抛错/受限页面自动回退；无新增权限。
