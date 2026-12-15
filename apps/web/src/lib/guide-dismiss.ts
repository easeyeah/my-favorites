/** 空库首启引导关闭标记——按账号隔离，换号不得继承他人的「已关闭」 */
const PREFIX = 'mf-guide-dismissed-v1'

export function guideDismissKey(userId: string | null | undefined): string {
    return userId ? `${PREFIX}:${userId}` : PREFIX
}

export function isGuideDismissed(userId: string | null | undefined): boolean {
    if (typeof localStorage === 'undefined') return false
    return localStorage.getItem(guideDismissKey(userId)) === '1'
}

export function setGuideDismissed(userId: string | null | undefined, dismissed: boolean): void {
    if (typeof localStorage === 'undefined') return
    const key = guideDismissKey(userId)
    if (dismissed) localStorage.setItem(key, '1')
    else localStorage.removeItem(key)
}
