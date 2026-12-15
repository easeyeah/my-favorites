---
"@mf/server": patch
"@mf/shared": patch
"@mf/extension": patch
---

LLM 语义建议锚定本地层级（D157）：freeSuggestion 的 primary 经 matchDomainLoose 解析到本地顶级领域，subcategory 综合为其子级——长尾站点（如 yunpian.com）得到「开发/云通信」式准确两层目录，而非泛目录或原始模型词表；子目录已存在则直接落子目录。

覆盖判据防止目录增殖：仅当模型首选候选不是锚定领域本身时综合（模型首选领域目录 = 语义上领域级已足够）。popup 在高置信（≥0.8）新建建议且未落到现有目录时默认选中「确定并新建」，一键建准；LLM 回退结果 source 如实标 llm（此前误标 keyword）。
