#!/usr/bin/env node
/**
 * 一键串行验证矩阵（P3 批五 并发构建防护 + CI 共用）。
 *
 * 按 AGENTS.md「验证阶梯」顺序串行执行（core → runtime → backend → workbench →
 * apps（ebc/ucr/wst/aml/tax）→ mock-services → sync --check → lint → format-check），
 * 全程持有 `.build-lock` 互斥锁（见 scripts/build-guard.mjs），避免两个构建进程
 * 同时 tsc 互踩 dist。锁含持有者信息，陈旧锁需人工核验后手动删除，不自动清理。
 *
 * 用法：
 *   node scripts/verify-serial.mjs                 # 全矩阵（串行构建/测试/静态门禁）
 *   node scripts/verify-serial.mjs --install       # 先逐包 pnpm install --frozen-lockfile（CI 自托管）
 *   node scripts/verify-serial.mjs --only core     # 只跑名称前缀匹配的步骤（逗号分隔，如 core,lint）
 *   node scripts/verify-serial.mjs --list          # 列出步骤名（不执行、不拿锁）
 *
 * --only 按步骤名前缀匹配：每个包都有 `<pkg>:build` / `<pkg>:test`，带 --install 时另有
 * `<pkg>:install`（因此 `--install --only core` 同时含 core 的安装/构建/测试步）。
 * --only 空值（`--only` / `--only=`）或存在未匹配 token 均显式报错退出 2，不静默回退全矩阵。
 *
 * 退出码 0 = 全过；1 = 有失败（fail-fast）；2 = 参数错误。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PACKAGE_DIRS, acquireBuildLock, releaseBuildLock } from './build-guard.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)

function argValue(flag) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === flag) {
      const next = argv[i + 1]
      return next !== undefined && !next.startsWith('--') ? next : ''
    }
    if (a.startsWith(flag + '=')) return a.slice(flag.length + 1)
  }
  return null
}

const listOnly = argv.includes('--list')
const withInstall = argv.includes('--install')
const only = argValue('--only')
const onlyTokens =
  only === null
    ? null
    : only
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
if (only !== null && (onlyTokens.length === 0 || only.trim() === '')) {
  console.error(
    `[verify-serial] --only 需要非空步骤名（如 --only core 或 --only core,lint；--list 查看全部步骤名）`,
  )
  process.exit(2)
}

function pkgDir(key) {
  return join(ROOT, PACKAGE_DIRS[key])
}

function pnpmStep(key, script) {
  return {
    name: `${key}:${script}`,
    cwd: pkgDir(key),
    cmdLine: `pnpm run ${script}`,
    label: `${key} pnpm run ${script}`,
  }
}

function nodeStep(name, cwd, args, label) {
  return { name, cwd, cmd: process.execPath, args, label }
}

function testStep(key) {
  const dir = pkgDir(key)
  const testDir = join(dir, 'tests')
  const files = existsSync(testDir)
    ? readdirSync(testDir)
        .filter((f) => f.endsWith('.test.mjs'))
        .sort()
    : []
  if (files.length === 0) throw new Error(`${key}: tests/*.test.mjs 为空`)
  return nodeStep(
    `${key}:test`,
    dir,
    ['--test', ...files.map((f) => 'tests/' + f)],
    `${key} node --test (${files.length} 文件)`,
  )
}

const steps = []

if (withInstall) {
  for (const key of Object.keys(PACKAGE_DIRS)) {
    steps.push({
      name: `${key}:install`,
      cwd: pkgDir(key),
      cmdLine: 'pnpm install --frozen-lockfile',
      label: `${key} pnpm install --frozen-lockfile`,
    })
  }
}

// core:test 的 scaffold 用例把 @dsh-onto/runtime junction 进生成插件后跑 tsc --noEmit，
// runtime exports 指向 gitignored 的 dist/，因此 runtime:build 必须先于 core:test（全新检出/CI --install）。
steps.push(pnpmStep('core', 'build'))
steps.push(pnpmStep('runtime', 'build'))
steps.push(testStep('core'))
steps.push(testStep('runtime'))
steps.push(pnpmStep('backend', 'build'))
steps.push(testStep('backend'))

steps.push(pnpmStep('workbench', 'build'))
steps.push(
  nodeStep('workbench:check-index', pkgDir('workbench'), ['--check', 'dist/index.js'], 'workbench node --check dist/index.js'),
)
steps.push(
  nodeStep('workbench:check-client', pkgDir('workbench'), ['--check', 'dist/client.js'], 'workbench node --check dist/client.js'),
)

for (const key of ['ebc', 'ucr', 'wst', 'aml', 'tax']) {
  steps.push(pnpmStep(key, 'build'))
  steps.push(testStep(key))
}

for (const [name, file] of [
  ['wst-api', 'mock-services/wst-api/wst-api.test.mjs'],
  ['tax-api', 'mock-services/tax-api/tax-api.test.mjs'],
  ['ticket-sim', 'mock-services/ticket-sim/ticket-sim.test.mjs'],
]) {
  steps.push(nodeStep(`mock:${name}`, ROOT, ['--test', file], `mock ${name} node --test`))
}

steps.push(
  nodeStep(
    'sync:check',
    ROOT,
    ['scripts/sync-plugin-template.mjs', '--check'],
    'sync-plugin-template --check',
  ),
)
steps.push(nodeStep('lint:static', ROOT, ['scripts/lint.mjs'], 'lint static'))
steps.push(
  nodeStep(
    'lint:typecheck',
    ROOT,
    ['scripts/lint.mjs', '--typecheck'],
    'lint --typecheck（9 包 tsc --noEmit 串行）',
  ),
)
steps.push(nodeStep('format:check', ROOT, ['scripts/format-check.mjs'], 'format-check'))

let selected = steps
if (onlyTokens) {
  const matches = (name, token) => name === token || name.startsWith(token + ':')
  const unmatched = onlyTokens.filter((t) => !steps.some((s) => matches(s.name, t)))
  if (unmatched.length > 0) {
    console.error(
      `[verify-serial] --only 含未匹配的步骤名: ${unmatched.join(', ')}（--list 查看全部步骤名` +
        (withInstall ? '）' : '；未带 --install 时无 *:install 步骤）'),
    )
    process.exit(2)
  }
  selected = steps.filter((s) => onlyTokens.some((t) => matches(s.name, t)))
  if (selected.length === 0) {
    console.error(`[verify-serial] --only=${only} 未匹配任何步骤`)
    process.exit(2)
  }
}

if (listOnly) {
  for (const s of selected) console.log(s.name)
  process.exit(0)
}

let lock
try {
  lock = acquireBuildLock(`verify-serial ${argv.join(' ')}`.trim())
} catch (err) {
  console.error(err.message)
  process.exit(1)
}
const release = () => {
  if (lock) {
    releaseBuildLock(lock)
    lock = null
  }
}
process.on('exit', release)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    release()
    process.exit(130)
  })
}

const startedAll = Date.now()
console.log(
  `[verify-serial] 串行验证 ${selected.length} 步${withInstall ? '（含逐包 install）' : ''}；已持有 .build-lock`,
)

let failed = null
for (let i = 0; i < selected.length; i++) {
  const s = selected[i]
  const t0 = Date.now()
  console.log(`\n[verify-serial] (${i + 1}/${selected.length}) ${s.name} — ${s.label}`)
  const res = s.cmdLine
    ? spawnSync(s.cmdLine, { cwd: s.cwd, stdio: 'inherit', shell: true })
    : spawnSync(s.cmd, s.args, { cwd: s.cwd, stdio: 'inherit' })
  const sec = ((Date.now() - t0) / 1000).toFixed(1)
  if (res.error || res.status !== 0) {
    failed = {
      name: s.name,
      status: res.status,
      signal: res.signal,
      error: res.error?.message,
    }
    console.error(
      `[verify-serial] FAIL ${s.name} (${sec}s) status=${res.status}` +
        (res.signal ? ` signal=${res.signal}` : '') +
        (res.error ? ` error=${res.error.message}` : ''),
    )
    break
  }
  console.log(`[verify-serial] ok   ${s.name} (${sec}s)`)
}

release()

if (failed) {
  console.error(`[verify-serial] FAILED at ${failed.name}（已停止后续步骤，锁已释放）`)
  process.exit(1)
}
console.log(
  `[verify-serial] PASS ${selected.length}/${selected.length} steps in ${((Date.now() - startedAll) / 1000).toFixed(1)}s`,
)
