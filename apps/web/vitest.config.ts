import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

export default defineConfig({
    resolve: {
        alias: {
            '@': fileURLToPath(new URL('./src', import.meta.url)),
        },
    },
    test: {
        // D137③：组件测试网（jsdom + testing-library）；纯函数测试同环境兼容
        environment: 'jsdom',
        environmentOptions: {
            jsdom: { url: 'http://localhost/?mock' },
        },
        include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
        setupFiles: ['src/test-setup.ts'],
    },
})