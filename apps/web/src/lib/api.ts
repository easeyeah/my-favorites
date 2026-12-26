/**
 * 兼容出口：保留原有 `@/lib/api` 导入，内部实现按配置、传输、认证与资源拆分。
 * 演示模式（?mock / VITE_MOCK=1）的网络分支统一由 api/client.ts 与 mock.ts 处理。
 */
export * from './api/types'
export {
    defaultServerUrl,
    loadConfig,
    saveServerUrl,
    loadServerList,
    saveServerList,
    tokenFor,
    rememberTokenFor,
    storeToken,
    loadPrivateVisible,
    savePrivateVisible,
    clientId,
    clientHeaders,
} from './api/config'
export {
    ApiError,
    api,
    apiUrl,
    apiDownload,
    apiPreviewHtml,
    apiRawText,
    privateHeaders,
} from './api/client'
export { auth, probeAuthorized, probeHealth } from './api/auth'
export { fetchers } from './api/resources'

import { api, apiDownload, apiRawText } from './api/client'

export const apiCall = api
export const apiDownloadBlob = apiDownload
export const apiPostHtml = apiRawText
