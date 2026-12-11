/**
 * D139：mock 重后端聚合出口——只经动态 import 加载（lib/mock.ts loadMockBackend / 各调用点 import()）。
 * 生产主 bundle 不含本模块及其依赖（db 种子/router/simulator/root/tasks）；?mock 进入时按需加载。
 */
export { type MockCtx } from './db'
export { mockRequest } from './router'
export { mockRequestAsync, installMockSimulator } from './simulator'
export { mockRootPost, mockBlob } from './root'
export { mockMaterialScanStream } from './tasks'