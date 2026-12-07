import { defineConfig } from 'vitest/config'

export default defineConfig({
    test: {
        // 集成测试会起整套 app / 迁移 / 临时库；5s 默认值在 CI 与并发下会产生假红（D127）。
        testTimeout: 30_000,
        hookTimeout: 30_000,
        env: { MF_SKIP_SERVE: '1', MF_FORM: 'self-hosted' },
    },
})
