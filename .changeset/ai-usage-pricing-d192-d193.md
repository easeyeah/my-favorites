---
"@mf/server": minor
"@mf/ai": patch
"@mf/web": patch
---

AI 用量报表与按模型自动估价（D192）：成功调用落库 token，LiteLLM 价目缓存加种子兜底，能力页展示次数/token/费用。

国产模型时段价（D193）：DeepSeek 峰谷与百炼千问夜间折扣按时段乘算，报表标高峰/空闲；迁移 v39 `ai_usage_event`、v40 `price_band`。
