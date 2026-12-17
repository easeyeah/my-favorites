import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'wxt'

export default defineConfig({
    modules: ['@wxt-dev/module-react'],
    vite: () => ({ plugins: [tailwindcss()] }),
    manifest: {
        // 自建服务地址由用户指定。admin-link 复核当前 origin、根页、顶层标签与单次授权。
        externally_connectable: { matches: ['http://*/*', 'https://*/*'] },
        name: 'my-favorites',
        description: '收藏、整理、搜索和同步书签，支持 AI 辅助分类',
        // 品牌图标：透明底 + 图形撑满（母版 assets/brand/svg/icon-extension-transparent.svg，2026-11-20 用户反馈改造：白底方块不融合、图形小一圈）
        icons: {
            '16': '/icon/16.png',
            '32': '/icon/32.png',
            '48': '/icon/48.png',
            '128': '/icon/128.png',
        },
        permissions: [
            'bookmarks',
            'activeTab',
            'contextMenus',
            'storage',
            'unlimitedStorage',
            'scripting',
            'tabs',
            'pageCapture',
            'alarms',
        ],
        // 快速收藏快捷键（原型 02：Ctrl+Shift+S）
        commands: {
            'quick-save': {
                suggested_key: { default: 'Ctrl+Shift+S', mac: 'Command+Shift+S' },
                description: '快速收藏当前页（AI 即时建议归位）',
            },
        },
        // M1：本地自建服务端固定放行；云端/NAS 自定义 origin 走 optional_host_permissions（M2）
        host_permissions: [
            'http://localhost:3000/*',
            'http://127.0.0.1:3000/*',
            'http://localhost:3007/*',
            'http://127.0.0.1:3007/*',
        ],
    },
})
