/**
 * D81 §3-D-1（评审 §3-D）：浏览器写入统一执行器。
 *
 * 同步开启的设备由一个执行器负责浏览器写入——同步引擎 tick/align 与镜像 ops 执行
 * 共享同一串行锁，杜绝两套机制并发搬动同一节点（回环/竞态病灶）。
 * 收纳盒保留独立业务流程（服务端映射/归位），但其浏览器执行动作（runMirrorOps）
 * 统一排队进本执行器。仅写服务端的显式收藏不占此锁；本机投递口的直接修改同样排队（D151）。
 */
import { assertBrowserWritesAllowed } from './browser-write-pause'

let chain: Promise<unknown> = Promise.resolve()

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn)
    chain = run.catch(() => undefined)
    return run
}

/** 串行执行浏览器写入任务；前序失败不阻塞后续（隔离），并发调用按到达顺序排队 */
export async function withBrowserExecutor<T>(fn: () => Promise<T>): Promise<T> {
    await assertBrowserWritesAllowed()
    return enqueue(async () => {
        // D151：在真正出队时读持久闸；入队后才开始的重导也能拒绝此任务，不能空跑后记成功。
        await assertBrowserWritesAllowed()
        return fn()
    })
}

/** 停稳屏障本身不写浏览器，必须能越过暂停闸；此前已开始的任务完成/失败后才返回。 */
export function drainBrowserExecutor(): Promise<void> {
    return enqueue(async () => undefined)
}
