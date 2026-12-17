/** 测试夹具：不经 /admin 产品面，直接在 registry 建号（D218）。 */
import { hashPassword } from '../../src/security/password'
import type { UserRole } from '../../src/db/registry'
import type { TestEnv } from '../test-env'

export async function provisionUser(
    env: TestEnv,
    username: string,
    password: string,
    role: UserRole = 'user',
): Promise<{ id: string; username: string; role: UserRole }> {
    const { hash } = await hashPassword(password)
    const user = env.registry.createUser(username, hash, null, role)
    env.userDbs.dbFor(user.id)
    return { id: user.id, username: user.username, role: user.role }
}
