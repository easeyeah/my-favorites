---
"@mf/server": patch
---

架构债④（D140）：Pipeline 1825 行 god class 按 D130 partial-class 模式拆为 136 行类壳 + 八域方法组（suggest/capture/material/crawl/scan/summary/review/inbox），方法签名由 OmitThisParameter<typeof 方法组> 派生合并（与实现自洽零漂移）；注入依赖公开只读、扫描队列静态字段公开供方法组访问。调用方零改动，554 测试零行为变更。
