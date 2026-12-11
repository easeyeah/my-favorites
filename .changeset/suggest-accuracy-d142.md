---
"@mf/server": patch
"@mf/extension": patch
---

归类精准增强（D142）：修复陌生域名 popup 自动分类误判（实测 qwmkv.com 被塞「其他 90%」且默认选中）。① 服务端 suggest 内容增强：规则未命中/低置信时隐私门控有界抓取页面 snippet（标题/描述/正文前 1200 字）喂 LLM（crawlBudget suggest 档 300KB/6s，LLM 8s 预算），敏感内容不抓不送模型，抓取失败降级元数据；② 兜底目录置信闸：「其他/待整理/未分类/杂项/未归类」候选置信强制 ≤0.5（CATCH_ALL_CONFIDENCE_CAP），不建议新建兜底目录，cap 后按置信重排首选；③ popup 默认选中门槛 SUGGEST_DEFAULT_CONFIDENCE=0.6：低置信不默认选中，候选区明示「拿不准，请你选」，主按钮退回「确定收藏到收纳盒」。真实 DeepSeek 验证 qwmkv.com 4/4 稳定归「J05 影音」0.95。