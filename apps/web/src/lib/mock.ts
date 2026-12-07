/**
 * 演示模式 mock 后端：URL 带 ?mock 进入（或 VITE_MOCK=1），?nomock 退出。
 * 在 api.ts 网络层统一拦截——页面代码与服务端数据契约完全不变，无服务端也能跑通全部界面。
 * 内存数据库挂 globalThis（HMR/路由切换不丢状态）；增删改都真实生效（移动/回滚/发布/整理会话）。
 *
 * 按资源拆分（与服务端 routes/ 对齐，便于逐资源 parity 审查）：
 * mock/db.ts 内存库与种子 · mock/helpers.ts 派生数据 · mock/handlers/* 路由块 ·
 * mock/router.ts 分发 · mock/tasks.ts 后台任务演示（含 link-task 状态机） · mock/root.ts 免登录路由与导出 · mock/simulator.ts 门铃模拟
 */
export { isMock, type MockCtx } from './mock/db'
export { mockRequest } from './mock/router'
export { mockRequestAsync, installMockSimulator } from './mock/simulator'
export { mockRootPost, mockBlob, MOCK_SERVER_INFO } from './mock/root'
export { mockMaterialScanStream } from './mock/tasks'
