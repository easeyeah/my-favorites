/**
 * 新标签页会话世代（返工 F1/F2）。
 * 身份变更与查询变更必须立刻作废在途读与打开，禁止旧响应/旧 hits 覆盖新状态。
 */

/** 单调世代：next 取票，仅当前票可写 UI / 打开目标 */
export class Generation {
    private seq = 0
    next(): number {
        this.seq += 1
        return this.seq
    }
    isCurrent(token: number): boolean {
        return token === this.seq
    }
    /** 作废全部在途票（切账号、改词、Esc） */
    invalidate(): void {
        this.seq += 1
    }
    get current(): number {
        return this.seq
    }
}

/**
 * 库内结果是否允许激活：必须绑定当前查询全文，且世代未作废。
 * 防抖窗口内旧 hits 会被 clear，本函数是第二道闸（键盘/鼠标/异步复核）。
 */
export function canActivateBoundResult(opts: {
    engine: string
    query: string
    boundQuery: string | null
    generation: Generation
    token: number
}): boolean {
    if (opts.engine !== 'bookmarks') return false
    if (opts.boundQuery === null) return false
    if (opts.query.trim() !== opts.boundQuery.trim()) return false
    return opts.generation.isCurrent(opts.token)
}
