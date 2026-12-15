import { expect, it } from 'vitest'
import { inboxLabel } from './library-view'
import { versionFolderLabel } from './organize-version-copy'

it('系统收纳盒的文字与 SVG 分开，历史记录保留自定义名称', () => {
    expect(inboxLabel('📥 📥 收纳盒')).toBe('收纳盒')
    expect(versionFolderLabel('📥 收纳盒')).toBe('收纳盒')
    expect(versionFolderLabel('📥 工作')).toBe('📥 工作')
})
