---
"@mf/web": patch
---

架构债②（D139）：演示模式 mock 重后端改为动态 import 懒加载，生产主 bundle 不再包含演示代码（?mock 进入时按需加载独立 chunk）；新增 mock↔真实服务端契约 parity 测试并修复首批发现的三处漂移（/folders 计数、列表 cache、nullable 态）。
