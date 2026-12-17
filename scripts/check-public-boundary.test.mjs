import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { publicViolation } from './check-public-boundary.mjs'

test('共享契约、模拟器和云端策略允许公开，运营实现和私有依赖拒绝', () => {
    for (const path of ['scripts/ops-mock.mjs', 'packages/shared/src/domains/deployment/index.ts',
        'apps/server/src/deployment/ops-client.ts', '.env.example']) assert.equal(publicViolation(path), undefined)
    for (const path of ['apps/ops-api/package.json', 'private/file.ts', 'my-favorites-ops/a',
        'docker/docker-compose.cloud.yml', 'apps/web/.env.local', 'secrets/key', 'test.db-wal'])
        assert.ok(publicViolation(path))
    assert.ok(publicViolation('package.json', '{"deps":{"ops":"file:../my-favorites-ops"}}'))
    assert.ok(publicViolation('apps/server/src/x.ts', "import x from '" + "@mf-ops/internal'"))
    assert.ok(publicViolation('.github/workflows/release.yml', 'token: secrets.MF_OPS_SERVICE_TOKEN'))
    assert.ok(publicViolation('config.json', JSON.stringify({ MF_SECRET_KEY: 'x'.repeat(32) })))
    assert.ok(publicViolation('README.md', 'export MF_OPS_SERVICE_TOKEN=' + 'x'.repeat(32)))
    assert.ok(publicViolation('.env.example', 'MF_SECRET_KEY=' + 'x'.repeat(32)))
})

test('检查待提交快照，未暂存的安全版本不能掩盖索引中的私有依赖', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'mf-public-'))
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
    const git = (...args) => execFileSync('git', args, { cwd, env })
    const check = () => spawnSync(process.execPath, [
        fileURLToPath(new URL('./check-public-boundary.mjs', import.meta.url)), '--index',
    ], { cwd, env })
    try {
        git('init', '-q')
        writeFileSync(join(cwd, 'package.json'), '{"dependencies":{"x":"file:../my-favorites-ops"}}')
        git('add', 'package.json')
        writeFileSync(join(cwd, 'package.json'), '{}')
        assert.equal(check().status, 1)
        git('add', 'package.json')
        assert.equal(check().status, 0)
    } finally {
        rmSync(cwd, { recursive: true, force: true })
    }
})
