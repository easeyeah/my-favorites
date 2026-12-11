/**
 * 演示模式 mock 后端：URL 带 ?mock 进入（或 VITE_MOCK=1），?nomock 退出。
 * 在 api.ts 网络层统一拦截——页面代码与服务端数据契约完全不变，无服务端也能跑通全部界面。
 * 内存数据库挂 globalThis（HMR/路由切换不丢状态）；增删改都真实生效（移动/回滚/发布/整理会话）。
 *
 * D139：本门面只静态出口轻量判定（mock-mode）；重后端（db 种子/router/simulator/root/tasks）
 * 经 loadMockBackend() 动态 import 懒加载——生产主 bundle 不含 mock 代码，?mock 进入时才拉取。
 *
 * 按资源拆分（与服务端 routes/ 对齐，便于逐资源 parity 审查）：
 * mock/db.ts 内存库与种子 · mock/helpers.ts 派生数据 · mock/handlers/* 路由块 ·
 * mock/router.ts 分发 · mock/tasks.ts 后台任务演示（含 link-task 状态机） · mock/root.ts 免登录路由与导出 · mock/simulator.ts 门铃模拟
 */
export { isMock, MOCK_KEY, MOCK_SERVER_INFO } from './mock-mode'
export type { MockCtx } from './mock/db'

/** 懒加载 mock 重后端（仅 isMock() 为真的调用点使用） */
export async function loadMockBackend() {
    return await import('./mock/backend')
}