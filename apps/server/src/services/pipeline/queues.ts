/** 跨实例串行队列只保存唤醒状态；独立于 Pipeline 门面，领域模块不反向依赖装配根。 */
export const pipelineQueues = {
    scanQueue: Promise.resolve() as Promise<void>,
    scanEnqueued: new Set<string>(),
    crawlQueue: Promise.resolve() as Promise<void>,
    crawlEnqueued: new Set<string>(),
    inboxProcessQueue: Promise.resolve() as Promise<void>,
}
