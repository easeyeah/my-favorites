---
"@mf/server": patch
"@mf/shared": patch
"@mf/web": patch
"@mf/extension": patch
---

安全批（D134）：全新生产实例首账号注册需部署引导凭据（与 setup 同等保护，抢注面收口）+ 注册人数闸（MF_MAX_USERS 默认 100）；孤儿封面清理跨全部用户库判定（不再误删他人封面）；死链 DNS 失败分流（域名过期 ENOTFOUND 判 dead、暂态保守 suspect）；导航站收纳盒服务端拒发布、自定义卡/公开渲染/JSON 导入 http(s) 白名单、公开页专属 CSP、反代 Secure cookie；hook.secret 与 Provider Key 同一加密层（存量明文兼容）。