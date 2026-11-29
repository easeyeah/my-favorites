---
"@mf/extension": patch
---

修复 popup 即时归位建议 404（产品.md §10①，活 bug）：popup 调用的 `/pipeline/suggest` 服务端从未注册（实际是 `/bookmarks/suggest`），失败被静默吞掉，导致真实环境下「✓ 收藏到「X」」缓存命中态从未出现、主按钮恒为「交给 AI 归位」。改为正确路径，并新增源码契约回归锁（D40 同坑第二次防护）。
