---
"@mf/server": minor
"@mf/extension": minor
"@mf/ai": patch
---

popup 自动分类（D133）：/bookmarks/suggest 规则优先、置信不足回退一次 LLM（只给候选、不落库、不改偏好，失败降级规则）；候选带理由与匹配度，不再补无关目录；popup 候选选择 + LLM 新目录建议 / 语义新分类（一键新建后收藏）+ 手输兜底，主按钮「确定…」口径、收藏成功自动关窗；background 统一建议请求 + 本地缓存（TTL 10min / 上限 120 / 在途去重 / 12s 超时 stale 回退）；llm-mock 补 suggest 形态确定性响应。