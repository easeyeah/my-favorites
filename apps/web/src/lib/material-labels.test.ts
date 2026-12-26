import { describe, expect, it } from 'vitest'
import { convertFailText, scanReasonLabel } from './material-labels'

describe('资料失败原因文案', () => {
    it('扫描原因有专属文案，未知原因不返回空串', () => {
        expect(scanReasonLabel('privacy_domain')).toContain('隐私')
        expect(scanReasonLabel('unknown_x')).toContain('unknown_x')
    })

    it('转换失败优先精确原因，回退通用文案', () => {
        expect(convertFailText('privacy_domain')).toContain('隐私')
        expect(convertFailText('home_entry')).toContain('首页')
        expect(convertFailText('never_seen_reason')).toContain('never_seen_reason')
    })
})
