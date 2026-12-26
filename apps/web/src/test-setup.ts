/** D137③：组件测试网全局 setup（jest-dom 断言扩展 + 每用例清理） */
import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    } as unknown as typeof ResizeObserver
}

afterEach(() => {
    cleanup()
    localStorage.clear()
})