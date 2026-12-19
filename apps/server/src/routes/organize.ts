/**
 * 整理：全库整理（/organize/sessions）、目录重整理（/organize/folder）、版本历史与撤销、
 * 整理任务（D92 目录范围 / D110 整库范围：创建 / 快照 / 明细 / 停止 / 继续 / 撤销）、敏感内容旁路（D43）。
 * 红线③：只移动不删除；一切自动移动可整次撤销。旧同步入口与任务共用账号级执行槽。
 */
import type { Context, Hono } from 'hono'
import { OrganizeTaskError } from '../services/organize/organize-task'
import { parseOrganizeTaskScope } from '../services/organize/organize-scope'
import { ORGANIZE_CATEGORY_COUNT_MAX, ORGANIZE_CATEGORY_COUNT_MIN } from '../services/organize/organize-task-plan'
import {
    PRIVATE_SCOPE_HINT,
    PRIVATE_SCOPE_REQUIRED,
    projectVersionDetail,
    projectVersionSummaries,
    versionHasHiddenActions,
} from '../services/organize/version-view'
import { dispatchWebhooks } from '../services/hooks'
import { privateVisible, type RouteContext } from './context'
import { countBucket } from '@mf/shared'
import { isFirstOrganizePending, markFirstOrganizeDone, recordRuleUsage } from '../services/ai-usage'
import {
    analyticsEventIdFor,
    recordServerEvent,
    trackFeatureUsed,
    trackFolderChanged,
    trackPlacements,
    trackPlacementTruncated,
    trackVersionReverted,
    trackOperationFinished,
} from '../services/analytics'

export function mountOrganize(api: Hono, ctx: RouteContext): void {
    const { store, organize, organizeTasks } = ctx

    // ---------- F3 整理（D27 act + undo：一次调用直接生效，安全网 = 版本撤销） ----------
    // D92 账号级准入：旧同步整理入口与目录整理任务共用同一执行槽——已有进行中的任务/撤销时明确拒绝，
    // 不能因为保留旧响应形态而绕过互斥（两套写者同时搬同一批书签会互相覆盖基线）。
    const organizeBusy = (c: Context): Response | null => {
        const active = store.activeOrganizeTask()
        return active
            ? c.json(
                  {
                      error: 'organize_task_active',
                      taskId: active.id,
                      hint: '已有进行中的整理，等它结束或先停止后再试',
                  },
                  409,
              )
            : null
    }

    // 有效方案为空时不会创建版本。用会话键去重，避免把普通问答也计作整理。
    function recordNoMoves(sessionId: string, started: number, llm: boolean, trigger: 'manual' | 'folder') {
        const durationMs = Math.min(86_400_000, Date.now() - started)
        recordServerEvent(store, 'organize_completed', {
            trigger, ok: true, durationMs, applied: '0', moved: '0', source: llm ? 'model' : 'rule',
        }, { eventId: analyticsEventIdFor('org', sessionId) })
        trackOperationFinished(store, 'organize', durationMs, true)
    }

    api.post('/organize/sessions', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { message?: string }
        if (!body.message) return c.json({ error: 'message_required' }, 400)
        const busy = organizeBusy(c)
        if (busy) return busy
        const started = Date.now()
        const llm = (() => {
            try {
                return ctx.llmFor('organize') !== null
            } catch {
                return false
            }
        })()
        try {
            const result = await organize.handleMessage(body.message)
            // F3.8 偏好记忆：只统计实际生效（applied 的 move）；冲突/跳过不计入偏好
            for (const a of result.appliedActions ?? []) {
                if (a.type === 'move' && a.toFolderName) store.recordCategoryAdoption(a.toFolderName)
                if (a.type === 'move' && a.bookmarkId && a.toFolderId) {
                    store.recordLearningSignal({
                        bookmarkId: a.bookmarkId,
                        fromFolderId: a.fromFolderId,
                        toFolderId: a.toFolderId,
                        kind: 'apply',
                        source: 'organize',
                    })
                }
            }
            // D33 出站 Hook：整理完成事件（聚合，不含单条内容）
            if (result.status === 'applied') {
                dispatchWebhooks(store, 'bookmark.organized', {
                    versionId: result.versionId,
                    applied: result.applied ?? 0,
                })
                const source = llm ? 'model' : 'rule'
                const placements = (result.appliedActions ?? [])
                    .filter(a => a.type === 'move' && a.bookmarkId && a.toFolderId)
                    .map(a => ({
                        bookmarkId: a.bookmarkId!,
                        fromFolderId: a.fromFolderId ?? null,
                        toFolderId: a.toFolderId!,
                        versionId: result.versionId ?? null,
                        taskKind: 'organize' as const,
                        source,
                    }))
                const movedCount = placements.length
                trackPlacements(store, result.versionId ?? null, placements)
                if (result.versionId && movedCount === 0) {
                    recordServerEvent(
                        store,
                        'organize_completed',
                        {
                            trigger: 'manual',
                            ok: true,
                            durationMs: Math.min(86_400_000, Date.now() - started),
                            applied: countBucket(result.applied ?? 0),
                            moved: '0',
                            source,
                        },
                        { eventId: analyticsEventIdFor('org', result.versionId) },
                    )
                }
                trackFeatureUsed(store, 'reorganize', 'manual')
                trackOperationFinished(store, 'organize', Date.now() - started, true)
                if (!llm) {
                    recordRuleUsage(store, {
                        purpose: 'organize',
                        taskKey: result.versionId ?? `rule_${Date.now()}`,
                        itemKeys: (result.appliedActions ?? []).map(a => a.bookmarkId).filter(Boolean) as string[],
                        firstOrganize: isFirstOrganizePending(store),
                    })
                }
                markFirstOrganizeDone(store)
            } else if (result.actions?.length === 0) {
                recordNoMoves(result.sessionId, started, llm, 'manual')
            }
            return c.json(result, 201)
        } catch (err) {
            trackOperationFinished(store, 'organize', Date.now() - started, false, { errorCode: 'other' })
            return c.json({ error: String(err) }, 500)
        }
    })

    // D89 目录级重新整理：范围=目录子树，目标限定子树内、可在该目录下新建子目录；
    // 与全库整理共用版本/撤销内核（红线③：只移动，不删除/不归档）
    api.post('/organize/folder', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            folderId?: string
            includeSubfolders?: boolean
        }
        if (!body.folderId) return c.json({ error: 'folderId_required' }, 400)
        const busy = organizeBusy(c)
        if (busy) return busy
        const started = Date.now()
        const llm = (() => {
            try {
                return ctx.llmFor('organize') !== null
            } catch {
                return false
            }
        })()
        try {
            const result = await organize.reclassifyFolder(body.folderId, {
                includeSubfolders: body.includeSubfolders !== false,
            })
            for (const a of result.appliedActions ?? []) {
                if (a.type === 'move' && a.toFolderName) store.recordCategoryAdoption(a.toFolderName)
                if (a.type === 'move' && a.bookmarkId && a.toFolderId) {
                    store.recordLearningSignal({
                        bookmarkId: a.bookmarkId,
                        fromFolderId: a.fromFolderId,
                        toFolderId: a.toFolderId,
                        kind: 'apply',
                        source: 'organize',
                    })
                }
            }
            if (result.status === 'applied') {
                dispatchWebhooks(store, 'bookmark.organized', {
                    versionId: result.versionId,
                    applied: result.applied ?? 0,
                })
                const source = llm ? 'model' : 'rule'
                const placements = (result.appliedActions ?? [])
                    .filter(a => a.type === 'move' && a.bookmarkId && a.toFolderId)
                    .map(a => ({
                        bookmarkId: a.bookmarkId!,
                        fromFolderId: a.fromFolderId ?? null,
                        toFolderId: a.toFolderId!,
                        versionId: result.versionId ?? null,
                        taskKind: 'organize' as const,
                        source,
                    }))
                trackPlacements(store, result.versionId ?? null, placements)
                if (result.versionId && placements.length === 0) {
                    recordServerEvent(
                        store,
                        'organize_completed',
                        {
                            trigger: 'folder',
                            ok: true,
                            durationMs: Math.min(86_400_000, Date.now() - started),
                            applied: countBucket(result.applied ?? 0),
                            moved: '0',
                            source,
                        },
                        { eventId: analyticsEventIdFor('org', result.versionId) },
                    )
                }
                trackFeatureUsed(store, 'reorganize', 'manual')
                trackOperationFinished(store, 'organize', Date.now() - started, true)
                if (!llm) {
                    recordRuleUsage(store, {
                        purpose: 'organize',
                        taskKey: result.versionId ?? `rule_${Date.now()}`,
                        itemKeys: (result.appliedActions ?? []).map(a => a.bookmarkId).filter(Boolean) as string[],
                        firstOrganize: isFirstOrganizePending(store),
                    })
                }
                markFirstOrganizeDone(store)
            } else if (result.actions?.length === 0) {
                recordNoMoves(result.sessionId, started, llm, 'folder')
            }
            return c.json(result, 201)
        } catch (err) {
            trackOperationFinished(store, 'organize', Date.now() - started, false, { errorCode: 'other' })
            if (String(err).includes('folder_not_found')) {
                return c.json({ error: 'folder_not_found' }, 404)
            }
            return c.json({ error: String(err) }, 500)
        }
    })

    // DEV-08/14：历史版本列表（通知卡 / 只读明细 / 版本时间线三处撤销入口的兜底一环）
    // D173：附带可见摘要（headline / sample / visibleActionCount），私密随 X-MF-Private；不下发 actions 原文
    // 列表跨版本一次批量预载书签，消除 N+1
    api.get('/organize/versions', c => {
        const limit = Math.min(200, Math.max(1, Math.trunc(Number(c.req.query('limit')) || 50)))
        const offset = Math.min(1_000_000_000, Math.max(0, Math.trunc(Number(c.req.query('offset')) || 0)))
        const includePrivate = privateVisible(c)
        const rows = store.listVersions(limit, offset)
        const versions = projectVersionSummaries(store, rows, includePrivate)
        return c.json({ versions, total: store.countVersions() })
    })

    // D173：版本详情分页（首页与版本历史共用）；静态段须先于本路由注册
    api.get('/organize/versions/:id', c => {
        const id = c.req.param('id')
        const version = store.getVersion(id)
        if (!version) return c.json({ error: 'version_not_found' }, 404)
        const limit = Math.min(50, Math.max(1, Math.trunc(Number(c.req.query('limit')) || 10)))
        const offset = Math.min(1_000_000_000, Math.max(0, Math.trunc(Number(c.req.query('offset')) || 0)))
        return c.json(
            projectVersionDetail(store, version, {
                includePrivate: privateVisible(c),
                limit,
                offset,
                createdAt: version.created_at,
            }),
        )
    })

    api.post('/organize/rollback/:versionId', async c => {
        const versionId = c.req.param('versionId')
        try {
            const version = store.getVersion(versionId)
            if (!version) return c.json({ error: 'version_not_found' }, 400)
            // D173 返工：可见范围与撤销范围统一——默认隐藏私密/未知动作时禁止整批撤销；
            // 拒绝必须在任何学习信号回退 / 任务锁 / 事务之前，零库副作用
            if (!version.task_id && !privateVisible(c) && versionHasHiddenActions(store, version.actions)) {
                return c.json({ error: PRIVATE_SCOPE_REQUIRED, hint: PRIVATE_SCOPE_HINT }, 403)
            }
            // D92：目录整理任务的关联版本走任务协调器——先停止并锁定旧任务再逆放，不能绕过任务锁直接回滚
            if (version.task_id) {
                const task = store.getOrganizeTask(version.task_id)
                if (!task) return c.json({ error: 'task_not_found' }, 404)
                const before = task.undo_restored
                organizeTasks.requestUndo(version.task_id, versionId, privateVisible(c))
                if (['queued', 'running', 'stopping'].includes(task.status)) {
                    return c.json({ reversed: 0, skipped: [], undoVersionId: null, pending: true, taskId: task.id })
                }
                await organizeTasks.idle()
                const after = store.getOrganizeTask(version.task_id)!
                if (after.undo_status === 'failed') {
                    return c.json({ error: 'undo_failed', hint: '撤销未完成，请刷新版本历史并重新核对所选批次' }, 409)
                }
                trackVersionReverted(store, {
                    originalVersionId: versionId,
                    originalCreatedAt: version.created_at,
                    undoVersionId: `task_${task.id}_${versionId}`,
                    kind: version.actions.some(a => typeof (a as { meta?: string }).meta === 'string' && (a as { meta?: string }).meta!.startsWith('inbox_')) ? 'inbox' : 'organize',
                })
                for (const action of version.actions) {
                    const a = action as { bookmarkId?: string }
                    if (a.bookmarkId) trackPlacementTruncated(store, a.bookmarkId, 'version_reverted')
                }
                trackFeatureUsed(store, 'undo', 'manual')
                return c.json({
                    reversed: after.undo_restored - before,
                    skipped: [],
                    undoVersionId: null,
                    taskId: task.id,
                    undoStatus: after.undo_status,
                })
            }
            const r = organize.rollback(versionId)
            for (const action of version.actions) {
                const a = action as { bookmarkId?: string }
                if (a.bookmarkId) {
                    store.revertLearningSignal(a.bookmarkId)
                    trackPlacementTruncated(store, a.bookmarkId, 'version_reverted')
                }
            }
            trackVersionReverted(store, {
                originalVersionId: versionId,
                originalCreatedAt: version.created_at,
                undoVersionId: r.undoVersionId,
                kind: version.actions.some(a => typeof (a as { meta?: string }).meta === 'string' && (a as { meta?: string }).meta!.startsWith('inbox_')) ? 'inbox' : 'organize',
            })
            if (r.removedFolders > 0) trackFolderChanged(store, 'deleted', 'auto', r.removedFolders)
            trackFeatureUsed(store, 'undo', 'manual')
            return c.json(r)
        } catch (err) {
            if (err instanceof OrganizeTaskError) return c.json({ error: err.code, hint: err.message }, err.status)
            return c.json({ error: String(err) }, 400)
        }
    })

    // ---------- D92 目录整理任务（《书签目录自动整理重设计》§7.2） ----------
    // 任务列表 / 目录·分类变化：默认 10、上限 50；终态明细一次拉全量（管理台区内滚动），上限单独放宽
    const TASK_ITEMS_LIMIT_MAX = 10_000
    const taskPaging = (c: Context, max = 50): { limit: number; offset: number } => ({
        limit: Math.min(max, Math.max(1, Math.trunc(Number(c.req.query('limit')) || 10))),
        offset: Math.min(1_000_000_000, Math.max(0, Math.trunc(Number(c.req.query('offset')) || 0))),
    })
    const taskFailure = (c: Context, err: unknown): Response => {
        if (err instanceof OrganizeTaskError) return c.json({ error: err.code, hint: err.message }, err.status)
        // D62 规范③：失败可观测——非预期异常落日志，不静默成一句 500
        console.error('[organize-task] route failed:', String(err).slice(0, 240))
        return c.json({ error: String(err) }, 500)
    }

    // 创建即持久接受（202）；同幂等键回同一任务，已有活动任务回它而不并行。
    // 范围（D110）：scope=folder（缺省）整理所选目录及全部后代，必须带 folderId；scope=library 整理全部书签，不需要目录。
    // 整理预览（《整理预览与准确率评估》v3）：preview=true 规划完成后停在待评估——只出方案、不改动书签；
    // 同范围已有待评估预览被新预览取代（服务端处理，旧预览转 discarded）。
    api.post('/organize/tasks', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            folderId?: string
            scope?: string
            requestId?: string
            preview?: boolean
            categoryCount?: number
            bookmarkIds?: unknown
        }
        try {
            const scope = parseOrganizeTaskScope(body.scope)
            if (!scope) {
                return c.json(
                    {
                        error: 'invalid_scope',
                        hint: 'scope 只能是 folder（整理所选目录）、library（整理全部书签）或 selection（重新归类所选书签）',
                    },
                    400,
                )
            }
            let categoryCount: number | undefined
            if (body.categoryCount !== undefined) {
                categoryCount = Math.trunc(Number(body.categoryCount))
                if (
                    !Number.isFinite(categoryCount) ||
                    categoryCount < ORGANIZE_CATEGORY_COUNT_MIN ||
                    categoryCount > ORGANIZE_CATEGORY_COUNT_MAX
                ) {
                    return c.json(
                        {
                            error: 'invalid_category_count',
                            hint: `大类数量应为 ${ORGANIZE_CATEGORY_COUNT_MIN}–${ORGANIZE_CATEGORY_COUNT_MAX} 之间的整数`,
                        },
                        400,
                    )
                }
            }
            const r = organizeTasks.create(
                {
                    folderId: body.folderId,
                    scope,
                    bookmarkIds: Array.isArray(body.bookmarkIds) ? body.bookmarkIds.map(id => String(id)) : undefined,
                },
                String(body.requestId ?? ''),
                {
                    preview: body.preview === true,
                    ...(categoryCount !== undefined ? { categoryCount } : {}),
                },
            )
            return c.json(
                { task: organizeTasks.view(r.task), created: r.created, existing: r.existing },
                r.created ? 202 : 200,
            )
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    api.get('/organize/tasks', c => {
        const { limit, offset } = taskPaging(c)
        const active = store.activeOrganizeTask()
        const review = organizeTasks.latestReview()
        return c.json({
            tasks: store.listOrganizeTasks(limit, offset).map(t => organizeTasks.view(t)),
            total: store.countOrganizeTasks(),
            active: active ? { id: active.id } : null,
            // 最近一份待评估预览（树底状态行 / 入口按钮用；review 不占执行槽，不同范围可并存，其余从整理记录进入）
            review: review ? { id: review.id } : null,
        })
    })

    api.get('/organize/tasks/:id', c => {
        try {
            return c.json({ task: organizeTasks.view(organizeTasks.get(c.req.param('id'))) })
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    // 任务明细：受保护条目不落明细也不返回，只以 protectedCount 聚合；管理台终态一次拉全量（上限 TASK_ITEMS_LIMIT_MAX）
    api.get('/organize/tasks/:id/items', c => {
        try {
            const task = organizeTasks.get(c.req.param('id'))
            const result = String(c.req.query('result') ?? '')
            const decisionMap: Record<string, string[]> = {
                moved: ['moved'],
                converted: ['converted'],
                unchanged: ['keep'],
                skipped: ['skip'],
                failed: ['fail'],
                // 运行中的「最近完成」：已落库的归位 + 转资料
                changed: ['moved', 'converted'],
            }
            const decisions = decisionMap[result]
            const { limit, offset } = taskPaging(c, TASK_ITEMS_LIMIT_MAX)
            const items = store.listOrganizeTaskItems(task.id, { decisions, limit, offset })
            return c.json({
                items: items.map(it => organizeTasks.itemView(it)),
                total: store.countOrganizeTaskItems(task.id, decisions),
                protectedCount: organizeTasks.protectedCount(task, decisions ?? []),
            })
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    api.get('/organize/tasks/:id/folders', c => {
        try {
            const { limit, offset } = taskPaging(c)
            const rows = organizeTasks.folderChanges(organizeTasks.get(c.req.param('id')))
            return c.json({ folders: rows.slice(offset, offset + limit), total: rows.length })
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    api.get('/organize/tasks/:id/material-categories', c => {
        try {
            const { limit, offset } = taskPaging(c)
            const rows = organizeTasks.categoryChanges(organizeTasks.get(c.req.param('id')))
            return c.json({ categories: rows.slice(offset, offset + limit), total: rows.length })
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    // 停止：持久记录请求；「已停止」由任务状态确认（提交屏障排空后才终态）
    api.post('/organize/tasks/:id/stop', c => {
        try {
            const task = organizeTasks.requestStop(c.req.param('id'))
            return c.json({ task: organizeTasks.view(task) })
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    api.post('/organize/tasks/:id/continue', async c => {
        try {
            const body = (await c.req.json().catch(() => ({}))) as { mode?: string }
            const mode = (body.mode ?? c.req.query('mode')) === 'failed' ? 'failed' : 'remaining'
            const r = organizeTasks.continueTask(c.req.param('id'), mode)
            return c.json({ task: organizeTasks.view(r.task), reopened: r.reopened })
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    // 撤销本次整理：先停止并排空在途提交，再按批次逆序逆放；返回可查询的撤销状态
    // D173：整次任务撤销与单批同口径——默认范围含隐藏动作时 403，零副作用
    api.post('/organize/tasks/:id/undo', c => {
        try {
            const taskId = c.req.param('id')
            const r = organizeTasks.requestUndo(taskId, undefined, privateVisible(c))
            return c.json({ task: organizeTasks.view(r.task), pending: r.pending })
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    // ---------- 整理预览（待评估，《整理预览与准确率评估》v3 §6.3） ----------
    // 节点 key 含 "/"（s:主题/子题、c:分类路径）与模型自拟字符，一律走 query 参数 ?node=<key>，不走路径段。

    api.get('/organize/tasks/:id/preview', c => {
        try {
            return c.json(organizeTasks.previewTree(c.req.param('id')))
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    api.get('/organize/tasks/:id/preview/items', c => {
        try {
            const node = c.req.query('node') ?? ''
            if (!node) return c.json({ error: 'node_required', hint: '缺少节点 key（?node=<key>）' }, 400)
            const viewRaw = c.req.query('view') ?? 'in'
            const view = viewRaw === 'keep' || viewRaw === 'out' ? viewRaw : 'in'
            const { limit, offset } = taskPaging(c)
            return c.json(organizeTasks.previewItems(c.req.param('id'), node, view, limit, offset))
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    api.get('/organize/tasks/:id/preview/sample', c => {
        try {
            const limit = Math.min(50, Math.max(1, Math.trunc(Number(c.req.query('limit')) || 10)))
            return c.json(organizeTasks.previewSampleItems(c.req.param('id'), limit))
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    api.get('/organize/tasks/:id/readiness', c => {
        try {
            return c.json(organizeTasks.readiness(c.req.param('id')))
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    api.get('/organize/tasks/:id/reclassify', c => {
        try {
            const { limit, offset } = taskPaging(c)
            return c.json(organizeTasks.reclassifyItems(c.req.param('id'), limit, offset))
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    api.patch('/organize/tasks/:id/items/:itemId/target', async c => {
        try {
            const body = (await c.req.json().catch(() => ({}))) as { folderId?: string | null }
            const folderId = body.folderId === undefined || body.folderId === null || body.folderId === ''
                ? null
                : String(body.folderId)
            return c.json(organizeTasks.retargetItem(c.req.param('id'), c.req.param('itemId'), folderId))
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    api.put('/organize/tasks/:id/items/:itemId/verdict', async c => {
        try {
            const body = (await c.req.json().catch(() => ({}))) as { verdict?: string | null }
            const raw = body.verdict ?? null
            const verdict = raw === 'ok' ? 'ok' : raw === 'wrong' ? 'wrong' : null
            return c.json(organizeTasks.setVerdict(c.req.param('id'), c.req.param('itemId'), verdict))
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    api.patch('/organize/tasks/:id/preview/node', async c => {
        try {
            const node = c.req.query('node') ?? ''
            if (!node) return c.json({ error: 'node_required', hint: '缺少节点 key（?node=<key>）' }, 400)
            const body = (await c.req.json().catch(() => ({}))) as { name?: string; rejected?: boolean }
            const patch: { name?: string; rejected?: boolean } = {}
            if (body.name !== undefined) patch.name = String(body.name)
            if (body.rejected !== undefined) patch.rejected = body.rejected === true
            return c.json(organizeTasks.patchPreviewNode(c.req.param('id'), node, patch))
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    api.patch('/organize/tasks/:id/review', async c => {
        try {
            const body = (await c.req.json().catch(() => ({}))) as { skipConverts?: boolean }
            return c.json(organizeTasks.setSkipConverts(c.req.param('id'), body.skipConverts === true))
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    // 应用：无参数——按已落库评估改写方案后重新入槽，走既有提交阶段（不新增写路径）；202 回任务快照
    api.post('/organize/tasks/:id/apply', c => {
        try {
            const result = organizeTasks.applyReview(c.req.param('id'))
            markFirstOrganizeDone(store)
            return c.json(result, 202)
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    // 放弃预览：零变更的终态，方案不再保留
    api.post('/organize/tasks/:id/discard', c => {
        try {
            return c.json(organizeTasks.discardReview(c.req.param('id')))
        } catch (err) {
            return taskFailure(c, err)
        }
    })

    // D43 敏感内容旁路（tidy 功能点，点了就跑）：全库命中项标私密 + 移入「私人收藏」，单事务、可撤销
    api.post('/tidy/sensitive', c => {
        try {
            const result = organize.sweepSensitive()
            // D33 出站 Hook：整理完成事件（聚合计数，不含单条内容）
            if (result.marked > 0) {
                dispatchWebhooks(store, 'bookmark.organized', {
                    versionId: result.versionId,
                    applied: result.marked,
                })
            }
            return c.json(result)
        } catch (err) {
            return c.json({ error: String(err) }, 500)
        }
    })
}
