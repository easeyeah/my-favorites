# AI 用量报表（D192 / D193）

- **状态**：待刷新验收
- **日期**：2026-12-15
- **相关**：能力页 · 功能篇 19 · packages/ai LlmClient

## 目标

用户能在能力 → 用量报表看到 AI 调用次数、token 与按模型自动估价的费用（USD + 参考 CNY）；国产模型按时段（高峰 / 空闲）乘算。

## 范围

1. LlmClient / createEmbedFn 成功调用落库 token；llmFor 注入 purpose + onUsage。
2. LiteLLM 公开价目缓存（24h）+ 种子兜底；本地/mock/Ollama = $0。
3. 迁移 v39 `ai_usage_event`；GET/POST 用量 API；能力页 UI。
4. **D193**：时段规则引擎（DeepSeek 峰谷半价、百炼千问夜间约 4 折；GLM 按量无时段）；`quoteUsage` 乘算；迁移 v40 `price_band`；报表高峰/空闲徽章与脚注。
5. 保留最近 5000 条；文档与容器收尾。

## 不在范围

- 不上溯历史、不做预算告警、不对账厂商账单、不按书签归因。
- 不编造无官方文档依据的时段（如智谱按量）。

## 验收

- [x] 单测：ai-pricing-windows 6 / ai-pricing 5 / ai-usage API 3 绿。
- [x] `pnpm --filter @mf/web build`；`docker restart my-favorites-server`；各用户库 **39→40** `ai_usage_price_band`；服务 listening :3000。
- [ ] 浏览器：能力 → 用量报表可见时段说明与高峰/空闲徽章；`?mock` 有演示数据。

## 实施记录

- D192：`LlmClient.onUsage` + `createEmbedFn` 用量钩子；`ai_usage_event` v39；`ai-pricing` LiteLLM 缓存+种子；能力页用量报表。
- D193：`ai-pricing-windows`（上海时区 + DeepSeek/Qwen 规则）；`quoteUsage` × multiplier；v40 `price_band`；API `timeWindows`；UI 徽章与脚注；容器已重启并完成迁移。
