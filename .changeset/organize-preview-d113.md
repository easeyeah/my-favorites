---
"@mf/server": minor
"@mf/web": minor
---

整理预览（待评估，《整理预览与准确率评估》v3，D113）：「整理此目录」「整理全部书签」新增可选「预览整理」——规划完成后任务停在待评估（review），书签零变更；书签库进入预览模式：整理后的目录树（拟新建带徽章、条数「现在 → 之后」）、逐目录点开看移入 / 保留 / 移出、逐条 👍👎、拟新建目录改名 / 不建（级联后代）、现有目录「不放进来」、转资料可整支保留为书签；随机抽检 10 条出「抽检认可率」（Wilson ±，评满 20 条才显示）；应用 = 按评估结论走既有提交阶段（不新增写路径、零模型调用），放弃零变更。评估决定即落库、随 SSE 门铃实时同步；review 不占执行槽、30 天过期转放弃。

接口与数据：迁移 v24（organize_task 增 preview/sample_seed/skip_convert/review_ok/review_wrong，status 新增 review/discarded；organize_task_item 增 verdict/verdict_at）；新增端点 `GET /organize/tasks/:id/preview`（预览树）、`GET …/preview/items`、`GET …/preview/sample`、`GET …/readiness`、`PUT …/items/:itemId/verdict`、`PATCH …/preview/node`、`PATCH …/review`、`POST …/apply`、`POST …/discard`；`POST /organize/tasks` body 增 `preview`，`GET /organize/tasks` 响应增 `review`。成组门槛判定收口为 `judgeGrouping`（规划与复算共用，复算只收缩不改道）。
