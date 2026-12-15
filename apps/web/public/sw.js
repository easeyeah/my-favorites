/* D143 最小 Service Worker：只满足 PWA 可安装性（fetch 处理器），零缓存——
 * 管理台部署后资产永远最新（D82 实时口径优先），不做离线壳，离线不可用如实标注。 */
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', () => {})