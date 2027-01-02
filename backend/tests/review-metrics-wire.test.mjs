/**
 * #9 review-metrics 消费面：backend wire `ontoWorkspace.reviewMetrics` 与 CLI 同源深比对；
 * 入参校验 / 坏队列同源（onto/bad-request + 「草案队列」）/ 装载失败不抛 / workbench 源断言。
 * 临时 profileContext（同 version-diff.test.mjs 范式），不起 dsh host。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { runtimeContextForHost } from '@dsh-onto/runtime'
import { OntoWorkspace } from '../dist/services.js'
import { copyRepoKnowledge } from '../../core/tests/helpers.mjs'

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const CLI = join(REPO, 'core', 'dist', 'cli.js')

function draft(over = {}) {
  return {
    id: 'DR-1',
    packageId: 'aml-analysis',
    sourceId: '',
    layer: 'O2',
    targetKind: 'ScoreRule',
    name: '规则草案',
    payload: { name: '规则草案' },
    confidence: 0.9,
    forcedReview: false,
    conclusionLike: false,
    status: 'pending',
    createdAt: '2026-12-16T00:00:00.000Z',
    ...over,
  }
}

function mkFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'onto-rmwire-'))
  const dataDir = join(dir, 'dsh-onto') // resolveDataDir(ctx) = <profileDir>/dsh-onto
  const workspace = join(dataDir, 'workspace')
  mkdirSync(join(workspace, 'packages'), { recursive: true })
  cpSync(join(REPO, 'packages', 'aml', '1.0.0'), join(workspace, 'packages', 'aml-analysis', '1.0.0'), { recursive: true })
  cpSync(join(REPO, 'packages', 'ebike-charging', '1.1.0'), join(workspace, 'packages', 'ebike-charging', '1.1.0'), { recursive: true })
  copyRepoKnowledge(join(dataDir, 'knowledge'))
  mkdirSync(join(dataDir, 'knowledge'), { recursive: true })
  writeFileSync(
    join(dataDir, 'knowledge', 'queue.json'),
    `${JSON.stringify([
      draft({ id: 'DR-A1', packageId: 'aml-analysis', status: 'approved', reviewedBy: 'workbench', reviewedAt: '2026-12-16T01:00:00.000Z', approvalDigest: 'dg1' }),
      draft({ id: 'DR-A2', packageId: 'aml-analysis', status: 'pending' }),
      draft({ id: 'DR-E1', packageId: 'ebike-charging', status: 'merged', reviewedBy: 'workbench', reviewedAt: '2026-12-16T02:00:00.000Z' }),
      draft({ id: 'DR-E2', packageId: 'ebike-charging', status: 'rejected', reviewedBy: 'host-gate', reviewedAt: '2026-12-16T03:00:00.000Z' }),
    ])}\n`,
    'utf8',
  )
  const ctx = new Context()
  ctx.reflect.provide('profileContext', { dir })
  const runtime = runtimeContextForHost(ctx[Context.root])
  const service = new OntoWorkspace(ctx)
  return {
    dir,
    dataDir,
    workspace,
    service,
    dispose() {
      runtime.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function runCli(argv) {
  return spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8' })
}

function stripGeneratedAt(result) {
  const { generatedAt, ...rest } = result
  return rest
}

test('reviewMetrics wire ↔ CLI 深比对：去 generatedAt 后逐字段相等（{} 与 {package} 同口径；merged 计入）', async () => {
  const f = mkFixture()
  try {
    const wire = await f.service.remoteExportReviewMetrics({})
    assert.equal(wire.shapeVersion, 2)
    assert.equal(typeof wire.generatedAt, 'string')
    assert.equal(Number.isNaN(Date.parse(wire.generatedAt)), false, 'generatedAt 可解析 ISO')
    const cliRun = runCli(['review-metrics', '--root', f.workspace])
    assert.equal(cliRun.status, 0, cliRun.stderr)
    const cliOut = JSON.parse(cliRun.stdout)
    assert.deepEqual(stripGeneratedAt(wire), stripGeneratedAt(cliOut), 'wire 与 CLI 去 generatedAt 后深等')

    // 不筛选：两包两版本、两包草案（含 merged）
    assert.deepEqual(wire.versions.map((v) => v.name).sort(), ['aml-analysis', 'ebike-charging'])
    assert.deepEqual(wire.drafts.map((d) => d.packageId), ['aml-analysis', 'ebike-charging'])
    assert.equal(wire.totals.drafts.merged, 1)
    assert.equal(wire.totals.drafts.total, 4)

    // package 过滤：wire 与 CLI --package 深等
    const wirePkg = await f.service.remoteExportReviewMetrics({ package: 'aml-analysis' })
    const cliPkg = runCli(['review-metrics', '--root', f.workspace, '--package', 'aml-analysis'])
    assert.equal(cliPkg.status, 0, cliPkg.stderr)
    assert.deepEqual(stripGeneratedAt(wirePkg), stripGeneratedAt(JSON.parse(cliPkg.stdout)))
    assert.deepEqual(wirePkg.versions.map((v) => v.name), ['aml-analysis'])
    assert.deepEqual(wirePkg.drafts.map((d) => d.packageId), ['aml-analysis'])
    // trim 后校验与过滤一致：' aml-analysis ' 与 'aml-analysis' 结果一致
    const wirePadded = await f.service.remoteExportReviewMetrics({ package: '  aml-analysis  ' })
    assert.deepEqual(stripGeneratedAt(wirePadded), stripGeneratedAt(wirePkg))

    // request 缺省（不传）同样可用
    const noArg = await f.service.remoteExportReviewMetrics()
    assert.deepEqual(stripGeneratedAt(noArg), stripGeneratedAt(wire))
  } finally {
    f.dispose()
  }
})

test('reviewMetrics wire 入参校验：{package:\'\'}/{package:123}/{package:\'  \'} → onto/bad-request', async () => {
  const f = mkFixture()
  try {
    for (const bad of ['', '  ', 123, null, {}]) {
      await assert.rejects(
        () => f.service.remoteExportReviewMetrics({ package: bad }),
        (e) => e.code === 'onto/bad-request',
        `package=${JSON.stringify(bad)} 应 onto/bad-request`,
      )
    }
  } finally {
    f.dispose()
  }
})

test('reviewMetrics 坏队列同源：wire → onto/bad-request（/草案队列/、无绝对路径）；CLI exit 1 + stdout 空 + /草案队列/', async () => {
  const f = mkFixture()
  try {
    const qf = join(f.dataDir, 'knowledge', 'queue.json')
    for (const content of ['{oops', '{"a":1}']) {
      writeFileSync(qf, content, 'utf8')
      let wireErr = null
      await assert.rejects(
        () => f.service.remoteExportReviewMetrics({}),
        (e) => {
          wireErr = e
          return e.code === 'onto/bad-request' && /草案队列/.test(e.message)
        },
      )
      assert.equal(wireErr.message.includes(f.dir), false, 'wire 错误消息不得含绝对路径')
      const cliRun = runCli(['review-metrics', '--root', f.workspace])
      assert.equal(cliRun.status, 1, `CLI 应 exit 1（实际 ${cliRun.status}）：${cliRun.stderr}`)
      assert.equal(cliRun.stdout, '', 'CLI 坏队列 stdout 0 字节')
      assert.ok(cliRun.stderr.includes('草案队列'), `CLI stderr 应含「草案队列」：${cliRun.stderr}`)
    }
  } finally {
    f.dispose()
  }
})

test('reviewMetrics 装载失败包不抛：versions[].loadError 非空、issue/certification null（不拿 0 冒充）', async () => {
  const f = mkFixture()
  try {
    const badDir = join(f.workspace, 'packages', 'bad-pkg', '1.0.0')
    mkdirSync(join(badDir, 'o1-objects'), { recursive: true })
    writeFileSync(
      join(badDir, 'package.yaml'),
      'kind: BusinessOntologyPackage\nname: bad-pkg\nversion: 1.0.0\ndomain: TST\nstatus: DRAFT\nissueRecord: []\nexternalRefs: []\n',
      'utf8',
    )
    writeFileSync(join(badDir, 'o1-objects', 'object-types.yaml'), 'objects: [unclosed', 'utf8')

    const wire = await f.service.remoteExportReviewMetrics({})
    const bad = wire.versions.find((v) => v.name === 'bad-pkg')
    assert.ok(bad, '坏包仍列于 versions（listVersions 读 meta 成功）')
    assert.equal(typeof bad.loadError, 'string')
    assert.notEqual(bad.loadError, '')
    assert.equal(bad.issue, null, '装载失败 → issue null（不拿 0 冒充）')
    assert.equal(bad.certification, null)
    assert.equal(bad.quality.status, 'missing')
    // 其他包不受影响
    assert.ok(wire.versions.find((v) => v.name === 'aml-analysis').loadError === null)
  } finally {
    f.dispose()
  }
})

function workbenchSources() {
  const root = join(REPO, 'workbench', 'src')
  const map = new Map()
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const fp = join(dir, name)
      if (statSync(fp).isDirectory()) walk(fp)
      else if (name.endsWith('.ts')) map.set(fp.slice(root.length + 1).replaceAll('\\', '/'), readFileSync(fp, 'utf8'))
    }
  }
  walk(root)
  return map
}

test('workbench 消费面源断言：metrics tab + shapeVersion 不兼容闸（不渲染指标）+ 双语齐备 + 调 reviewMetrics/ontoWorkspace', () => {
  const files = workbenchSources()
  const metrics = files.get('client/panels/metrics.ts')
  assert.ok(metrics, '缺 workbench/src/client/panels/metrics.ts')
  const app = files.get('client/app.ts') ?? ''
  const locale = files.get('client/locale.ts') ?? ''

  assert.match(metrics, /reviewMetrics\(/, '面板须调 reviewMetrics(')
  assert.match(metrics, /ontoWorkspace/, '面板须走 remote ontoWorkspace')
  assert.match(metrics, /shapeVersion !== 2/, 'shapeVersion 不兼容闸')
  assert.match(metrics, /metricsIncompatible/, '不兼容文案 key')
  const gateIdx = metrics.indexOf('shapeVersion !== 2')
  const summaryIdx = metrics.indexOf('metricsSummary')
  assert.ok(gateIdx >= 0 && summaryIdx > gateIdx, '不兼容闸须在指标渲染之前（不兼容不渲染任何指标）')
  assert.match(metrics, /metricsEmpty/, '空态提示')
  assert.match(metrics, /passed === null/, 'passed=null 须显示 —（不得显示 false）')

  assert.match(app, /MetricsPanel/, 'app.ts 须注册 MetricsPanel')
  assert.match(app, /tabMetrics/, 'app.ts nav 须含 tabMetrics')
  assert.match(app, /tab === 'metrics'/, 'app.ts 渲染链须接 metrics tab')

  // zh/en 双语字典切分：两段都含 tabMetrics / metricsIncompatible，且覆盖面板用到的全部 t(key)
  const enIdx = locale.indexOf('export const en')
  assert.ok(enIdx > 0, 'locale.ts 须含 export const en')
  const parts = [['zh', locale.slice(0, enIdx)], ['en', locale.slice(enIdx)]]
  for (const [label, part] of parts) {
    assert.match(part, /\btabMetrics:/, `${label} 缺 tabMetrics`)
    assert.match(part, /\bmetricsIncompatible:/, `${label} 缺 metricsIncompatible`)
  }
  const keys = [...new Set([...metrics.matchAll(/\bt\('([A-Za-z0-9_]+)'\)/g)].map((m) => m[1]))]
  assert.ok(keys.length > 10, '应使用面板文案 key')
  for (const key of keys) {
    for (const [label, part] of parts) {
      assert.ok(part.includes(`${key}:`), `${label} 字典缺 key：${key}`)
    }
  }
})
