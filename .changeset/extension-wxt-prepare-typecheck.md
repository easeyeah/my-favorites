---
"@mf/extension": patch
---

扩展 typecheck / postinstall 先跑 `wxt prepare` 生成 `.wxt` 类型，避免 CI 裸机缺 `defineBackground` 与 `runtime.getURL` 类型定义。
