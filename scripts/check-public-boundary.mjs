/** D215 检查 Git 索引中的实际内容，避免未暂存修改掩盖待提交的文件。 */
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function publicViolation(path, source = '') {
    if (/(^|\/)(my-favorites-ops|ops|private|secrets|backups)(\/|$)/i.test(path) ||
        /^(apps|packages)\/ops-|^docker\/docker-compose\.cloud|^deploy\/core\.compose/i.test(path))
        return '私有目录或正式部署配置'
    if (/(^|\/)\.env($|\.)/i.test(path) && !path.endsWith('.env.example') ||
        /\.(pem|key|p12|pfx|db|sqlite3?)(-(wal|shm|journal))?$/i.test(path))
        return '敏感文件或本地数据'
    if (/(^|\/)(package\.json|pnpm-(lock|workspace)\.yaml)$/.test(path) &&
        /my-favorites-ops|@mf\/ops(?:[-/"']|$)|@mf-ops\/|@mf\/private[-/]/i.test(source))
        return '公开依赖引用了私有仓'
    if (/^\.github\/workflows\//.test(path) &&
        /REAL_OPS_CONTRACT_URL|secrets\s*(?:\.|\[\s*['"])\s*(?:MF_OPS|MF_SECRET_KEY|MF_CONTRACT|MF_INSTANCE_ID)|secrets:\s*inherit/i.test(source))
        return '公开流水线引用了私有联调配置'
    if (/\.[cm]?[jt]sx?$/.test(path) &&
        /(?:from\s*|import\s*(?:\(\s*)?|require\(\s*)['"][^'"\n]*(?:my-favorites-ops|@mf-ops\/|@mf\/ops\b)/.test(source))
        return '源码跨仓引用'
    if (/-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/.test(source)) return '疑似明文私钥'
    if (path === 'docker/docker-compose.full.yml')
        source = source.replace(/^ +# MF_SECRET_KEY[: ]+ "base64-encoded-32-byte-key" *$/gm, '')
    const fixtures = {
        'apps/e2e/tests/nav-settings-save.spec.ts': ['e2e-nav-settings-secret-key'],
        'apps/e2e/tests/provider-first-assign.spec.ts': ['e2e-provider-assign-secret-key'],
        'apps/server/test/deployment/config-identity.test.ts': ['service-token-123456'],
        'apps/server/test/security/security-a4.test.ts': ['test-secret-key-16bytes!', 'another-secret-key-16b'],
        'apps/server/test/app/hook-secret-encryption.test.ts': ['test-secret-key-16bytes!'],
    }
    const assignment = /\b(?:MF_OPS_SERVICE_TOKEN|MF_SECRET_KEY)\b["']?\s*[:=]\s*["']?([\w.+/!=\-]{16,})/g
    for (const [, value] of source.matchAll(assignment)) {
        if (!fixtures[path]?.includes(value)) return '疑似明文密钥'
    }
}

function check(index) {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    process.chdir(git('rev-parse', '--show-toplevel').trim())
    const files = new Map()
    for (const record of git('ls-files', '--stage', '-z').split('\0').filter(Boolean)) {
        const tab = record.indexOf('\t')
        files.set(record.slice(tab + 1), record.slice(0, 6))
    }
    if (!index) {
        for (const path of git('ls-files', '-oz', '--exclude-standard').split('\0').filter(Boolean)) files.set(path, '')
        for (const path of ['my-favorites-ops', 'ops', 'private', 'apps/ops', 'packages/ops', 'docker/docker-compose.cloud.yml']) {
            if (existsSync(path)) files.set(path, '')
        }
    }
    const inspect = /(?:\.(?:[cm]?[jt]sx?|ya?ml|json|toml|sh|md|env|example|ini|conf)|Dockerfile|\.npmrc)$/i
    // git grep 在索引上一次过滤候选，避免每个源码文件启动一个 git 进程。
    let candidates
    if (index) {
        try {
            candidates = new Set(git('grep', '--cached', '-Ilz', '-iE',
                'my-favorites-ops|@mf-ops/|@mf/(ops|private)|secrets|REAL_OPS_CONTRACT_URL|PRIVATE KEY|MF_OPS_SERVICE_TOKEN|MF_SECRET_KEY',
                '--').split('\0'))
        } catch (error) {
            if (error.status !== 1) throw error
            candidates = new Set()
        }
    }
    for (const [path, mode] of files) {
        if (!index && !existsSync(path) && mode !== '120000') continue
        let reason = publicViolation(path)
        if (mode === '160000' || mode === '120000' || (!index && lstatSync(path).isSymbolicLink()))
            reason = '请勿通过子模块或符号链接引入外部代码'
        if (!reason && inspect.test(path) && (!index || candidates.has(path))) {
            reason = publicViolation(path, index ? git('show', ':' + path) : readFileSync(path, 'utf8'))
        }
        if (reason) {
            console.error('[公开仓检查]', JSON.stringify(path), reason)
            process.exitCode = 1
        }
    }
    if (!process.exitCode) console.log('公开仓检查通过', index ? 'Git 索引' : '工作树', files.size, '项')
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) check(process.argv.includes('--index'))
