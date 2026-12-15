/**
 * 智能流水线：即时归位建议（F1.4）、收件箱归位（F1.5）、内容捕获与摘要（F2）
 *
 * 分类三级信号：domain_cache（命中过的域名缓存，<50ms 零成本）
 *             → 规则引擎（shared，确定性）
 *             → LLM（批量、内容级，兜底）
 * 隐私校验在任何抓取/AI 调用前强制执行（AGENTS.md 红线 2）。
 *
 * D137④：partial-class 拆分（D130 store 模式）——类壳（构造器/注入依赖/getter/扫描队列静态字段）
 * + 八域方法组 pipeline/*.ts（this: Pipeline）经 Object.assign 并入 prototype；
 * 方法签名由 OmitThisParameter<typeof 方法组> 派生合并进 Pipeline 接口（与实现自洽，免手写签名漂移）。
 */
import type { LlmClient } from '@mf/ai/llm-client'
import type { Store } from '../db/store'
import { assertLibraryWriteAllowed, libraryScopedMethods } from '../db/reimport-guard'
import type { FetchGuardConfig } from '../security/fetch-guard'
import type { ProtoHooks } from './embedding/embed-proto'
import { suggestMethods } from './pipeline/suggest'
import { captureMethods } from './pipeline/capture'
import { materialMethods } from './pipeline/material'
import { crawlMethods } from './pipeline/crawl'
import { scanMethods } from './pipeline/scan'
import { summaryMethods } from './pipeline/summary'
import { cleanMethods } from './pipeline/clean'
import { reviewMethods } from './pipeline/review'
import { inboxMethods } from './pipeline/inbox'
import { pipelineQueues } from './pipeline/queues'

export interface SuggestResult {
    emptyReason?: 'unconfigured' | 'restricted' | 'invalid_evidence' | 'uncertain' | 'no_match' | 'model_failed'
    category: string
    confidence: number
    source: 'domain_cache' | 'domain_map' | 'keyword' | 'llm' | 'none'
    folderId: string | null
    folderPath: string[]
    privacy: boolean
    candidates: Array<{
        folderId: string
        name: string
        path: string[]
        confidence: number
        source: 'domain_cache' | 'domain_map' | 'keyword' | 'folder_match' | 'llm'
        reason: string
    }>
    newCategorySuggestions: string[]
    llmCategorySuggestion: { name: string; confidence: number; tags?: string[] } | null
    /** D156：新建建议命中已有同义目录时的软提示（用户仍可坚持新建，不阻止） */
    similarExisting?: { folderId: string; name: string }
}

/** 封面抓取函数签名（fetchMaterialCover 的注入缝：测试替身用） */
export type CoverFetcher = (url: string, guard?: FetchGuardConfig) => Promise<{ buf: Buffer; mime: string } | null>

/** 补抓函数签名（crawlOne 的注入缝：测试替身用——隐私判定仍在 fetch 之前，注入不放宽红线） */
export type CrawlFetcher = (
    url: string,
    guard?: FetchGuardConfig,
) => Promise<{
    ok: boolean
    status: number
    readBody: (max: number, mode?: 'full' | 'prefix') => Promise<Buffer>
    dispose: () => void
}>

/** D89 目录资料扫描的单条结果（SSE item 事件与最终汇总共用） */
export interface MaterialScanItem {
    id: string
    title: string
    url: string
    status: 'created' | 'not_content' | 'failed'
    /** failed 时的原始原因（cache.fail_reason / crawl 错误）；not_content 时为判定依据码 */
    reason?: string
}

/** D89 目录资料扫描汇总：failed 即「建议丢弃」清单来源（只建议，不自动删除） */
export interface MaterialScanResult {
    total: number
    processed: number
    created: number
    notContent: number
    /** 隐私/私密跳过数（永不抓取，也不进丢弃清单） */
    skipped: number
    failed: Array<{ id: string; title: string; url: string; reason: string }>
    /** 本次上限之外的剩余候选条数（UI 提供「继续扫描」） */
    remaining: number
}

export class Pipeline {
    constructor(
        // D137④：注入依赖公开只读，领域方法组经 this 访问（D130 store 模式）
        public readonly store: Store,
        public readonly llmFor: (purpose: 'organize' | 'summarize' | 'embedding') => LlmClient | null,
        public readonly opts: {
            syncAi?: boolean
            /** D97 原型分类钩子（未配置 EMBED_* 时为 null，整层跳过） */
            proto?: ProtoHooks
            dataDir?: string
            guardConfig?: FetchGuardConfig
            /** 测试缝：默认真实出站 fetchMaterialCover（loopback 属内置隐私域，集成测试注入替身） */
            coverFetcher?: CoverFetcher
            /** 测试缝：默认真实出站 guardedFetch（crawlOne 用；隐私判定前置不因注入放宽） */
            crawlFetcher?: CrawlFetcher
            /** 测试缝：D143 创建触发（收纳盒自动归位/元数据补抓）——makeEnv 缺省传 false（存量测试显式驱动
             *  /inbox/process）；生产 buildApp 不传 = 开启。 */
            autoCaptureTriggers?: boolean
        } = {},
    ) {}

    /** 测试确定性开关：MF_SYNC_AI=1 时异步链路（摘要/资料库物化）在请求内等待完成 */
    get syncMode(): boolean {
        return this.opts.syncAi === true
    }

    /** D97 二阶段：整理任务 rule_only / 规划层可用的原型分类钩子 */
    get protoClassifier(): ProtoHooks | null {
        return this.opts.proto ?? null
    }

    /** D91：跨 Pipeline / 跨用户共用串行闸；数据库候选才是任务真相，内存队列仅唤醒（scan 域方法组访问） */
    static get scanQueue(): Promise<void> { return pipelineQueues.scanQueue }
    static set scanQueue(value: Promise<void>) { pipelineQueues.scanQueue = value }
    static readonly scanEnqueued = pipelineQueues.scanEnqueued
    /** D143：创建触发的串行闸（服务端无扩展捕获路径）——元数据回填补抓 / 收纳盒归位排队执行，
     *  与 scanQueue 同模式：触发即返回（D62①），全局单队列限流（D62②），失败留 cache/inbox_state 痕迹（D62③） */
    static get crawlQueue(): Promise<void> { return pipelineQueues.crawlQueue }
    static set crawlQueue(value: Promise<void>) { pipelineQueues.crawlQueue = value }
    static readonly crawlEnqueued = pipelineQueues.crawlEnqueued
    static get inboxProcessQueue(): Promise<void> { return pipelineQueues.inboxProcessQueue }
    static set inboxProcessQueue(value: Promise<void>) { pipelineQueues.inboxProcessQueue = value }
}

/** 领域方法组并入 Pipeline 类型（去 this 参数后合并；签名直接源自实现，零漂移） */
type PipelineMethods = OmitThisParameter<typeof suggestMethods> &
    OmitThisParameter<typeof captureMethods> &
    OmitThisParameter<typeof materialMethods> &
    OmitThisParameter<typeof crawlMethods> &
    OmitThisParameter<typeof scanMethods> &
    OmitThisParameter<typeof summaryMethods> &
    OmitThisParameter<typeof cleanMethods> &
    OmitThisParameter<typeof reviewMethods> &
    OmitThisParameter<typeof inboxMethods>
export interface Pipeline extends PipelineMethods {}

const scopedMethods = <T extends object>(methods: T): T =>
    libraryScopedMethods(methods, owner => assertLibraryWriteAllowed((owner as Pipeline).store.db))

Object.assign(
    Pipeline.prototype,
    scopedMethods(suggestMethods),
    scopedMethods(captureMethods),
    scopedMethods(materialMethods),
    scopedMethods(crawlMethods),
    scopedMethods(scanMethods),
    scopedMethods(summaryMethods),
    scopedMethods(cleanMethods),
    scopedMethods(reviewMethods),
    scopedMethods(inboxMethods),
)
