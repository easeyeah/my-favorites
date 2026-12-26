---
"@mf/server": minor
"@mf/web": minor
"@mf/extension": patch
---

失效检测只保留确认打不开的书签。403、超时等不确定结果不再标成疑似失效；HTTP 521 记为源站不可用。存量疑似书签升级后，521 进入失效列表，其余恢复正常。
