/**
 * 密码哈希（scrypt，无外部依赖）。
 * DEV-23：从 app.ts 提取为独立模块，消除 app ↔ security 的循环依赖。
 * 格式 s1:<salt>:<hash>；admin 密码与导航站密码共用。
 * D127：异步 scrypt（不阻塞事件循环）+ timingSafeEqual + 长度上限。
 */
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'

/** 密码长度上限（字节）。scrypt 输入不设上限时，超长请求会放大 CPU/内存开销。 */
export const PASSWORD_MAX_BYTES = 256

export function passwordWithinLimit(password: string): boolean {
    return Buffer.byteLength(password, 'utf8') <= PASSWORD_MAX_BYTES
}

function assertLength(password: string): void {
    if (!passwordWithinLimit(password)) throw new RangeError('password_too_long')
}

function scryptAsync(password: string, salt: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        scrypt(password, salt, 32, (err, key) => (err ? reject(err) : resolve(key)))
    })
}

export async function hashPassword(password: string): Promise<{ hash: string }> {
    assertLength(password)
    const salt = randomBytes(16).toString('hex')
    const hash = (await scryptAsync(password, salt)).toString('hex')
    return { hash: `s1:${salt}:${hash}` }
}

/** 同步版（D68 owner 账号 provisioning 用——buildApp 是同步函数，无法 await） */
export function hashPasswordSync(password: string): string {
    assertLength(password)
    const salt = randomBytes(16).toString('hex')
    const hash = scryptSync(password, salt, 32).toString('hex')
    return `s1:${salt}:${hash}`
}

export async function verifyPasswordHash(password: string, stored: string): Promise<boolean> {
    const parts = stored.split(':')
    const version = parts[0]
    const salt = parts[1]
    const hash = parts[2]
    if (version !== 's1' || !salt || !hash || !passwordWithinLimit(password)) return false
    const expected = Buffer.from(hash, 'hex')
    const actual = await scryptAsync(password, salt)
    return expected.length === actual.length && timingSafeEqual(expected, actual)
}
