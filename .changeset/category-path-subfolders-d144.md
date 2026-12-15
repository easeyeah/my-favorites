---
"@mf/shared": patch
"@mf/server": patch
"@mf/extension": patch
---

层级类目按分隔符建子目录（D144）：shared 新增 `splitCategoryPath` 唯一拆分口径（`/ ／ \ ＼ -> → › » >`，连字符/点号属目录名），`matchCategoryFolderGlobally` 层级复用改消费它（旧只认 `/／`）；popup 新建目录与服务端 `ensureCategoryFolder`（规则/LLM 归位）逐级解析——首级全局梯子复用已有目录（编号前缀归一，如 `娱乐` 命中 `E 娱乐`），缺哪级在其下补建（`POST /folders` 带 parentId / createFolder source=ai_created），书签落末级，不再产生「娱乐\视频」单体目录；收纳盒路径停在最深祖先改为祖先之下续建子级