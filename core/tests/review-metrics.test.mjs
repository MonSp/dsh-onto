/**
 * 审核计量聚合验收（review-metrics 批次一）：
 * 空包 / 混合审批状态 / 认证 stale / 质量报告读取 / CLI JSON 形状断言（后续报表页同源消费）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  REVIEW_METRICS_GAPS,
  REVIEW_METRICS_SHAPE_VERSION,
  buildReviewMetrics,
  certifyElement,
  derivePackage,
  draftMetrics,
  draftMetricsByPackage,
  issueMetrics,
  loadPackage,
  packageCertificationMetrics,
  qualityMetrics,
  savePackage,
  writeQualityReport,
} from '../dist/index.js'
import { minimalPkg, mkWorkspace, mkWorkspaceWithPkg, rmWorkspace, REPO_ROOT } from './helpers.mjs'

const CLI = join(REPO_ROOT, 'core', 'dist', 'cli.js')
const NODE = process.execPath

/** 形状断言：键集合必须完全一致（字段名是后续消费方的稳定契约）。 */
function assertKeys(obj, keys, label) {
  assert.ok(obj !== null && typeof obj === 'object', `${label} 应为对象`)
  assert.deepEqual(Object.keys(obj).sort(), [...keys].sort(), `${label} 键集合`)
}

function runCli(argv) {
  return spawnSync(NODE, [CLI, ...argv], { encoding: 'utf8' })
}

const VERSION_KEYS = ['name', 'version', 'status', 'loadError', 'issue', 'certification', 'quality']
const ISSUE_KEYS = ['entries', 'versions', 'currentVersionEntries', 'firstIssuedAt', 'lastIssuedAt', 'withManifestDigest', 'issuers']
const CERT_KEYS = ['regimeActive', 'status', 'certified', 'stale', 'none', 'total']
// 7 键形状契约：键恒在、缺记录字段为 null；generatedAt 是结果里唯一时变字段（快照对比须排除）
const QUALITY_KEYS = ['status', 'score', 'passed', 'errors', 'warnings', 'info', 'generatedAt']
const DRAFT_KEYS = ['packageId', 'total', 'pending', 'approved', 'merged', 'rejected', 'decided', 'approvalRate', 'rejectionRate', 'reviewedWithTrace', 'withApprovalDigest']
const TOTAL_KEYS = ['packages', 'versions', 'issuedVersions', 'inReviewVersions', 'draftVersions', 'issueEntries', 'certification', 'drafts', 'quality']
const RESULT_KEYS = ['shapeVersion', 'generatedAt', 'versions', 'drafts', 'totals', 'summary', 'gaps']

function draft(overrides = {}) {
  return {
    id: 'DR-1',
    packageId: 'test-pkg',
    sourceId: 'SRC-1',
    layer: 'O2',
    targetKind: 'ScoreRule',
    name: '规则草案',
    payload: { name: '规则草案' },
    confidence: 0.9,
    forcedReview: false,
    conclusionLike: false,
    status: 'pending',
    createdAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  }
}

/* ── 分项纯函数 ─────────────────────────────────────────────────────────── */

test('issueMetrics：签发条目累计口径（fork 历史沿革 vs 本版本签发）', () => {
  const record = [
    { version: '1.0.0', issuedAt: '2026-11-01T00:00:00.000Z', issuedBy: '张专家', manifestDigest: 'abc' },
    { version: '1.1.0', issuedAt: '2026-12-01T00:00:00.000Z', issuedBy: '李专家' },
    { version: '1.1.0', issuedAt: '2026-12-02T00:00:00.000Z', issuedBy: '张专家', manifestDigest: '' },
  ]
  const m = issueMetrics(record, '1.1.0')
  assertKeys(m, ISSUE_KEYS, 'IssueMetrics')
  assert.equal(m.entries, 3)
  assert.deepEqual(m.versions, ['1.0.0', '1.1.0'])
  assert.equal(m.currentVersionEntries, 2, '本版本签发条目（历史沿革另计）')
  assert.equal(m.firstIssuedAt, '2026-11-01T00:00:00.000Z')
  assert.equal(m.lastIssuedAt, '2026-12-02T00:00:00.000Z')
  assert.equal(m.withManifestDigest, 1, '空串 manifestDigest 不计')
  assert.deepEqual(m.issuers, ['张专家', '李专家'])
  // 空记录 → 全零/ null（不虚构）
  const empty = issueMetrics([], '1.0.0')
  assert.equal(empty.entries, 0)
  assert.equal(empty.firstIssuedAt, null)
  assert.equal(empty.lastIssuedAt, null)
})

test('packageCertificationMetrics：stale（编辑即失效）计未认证，三态与 rollup 同口径', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    const pkg = loadPackage(dir)
    // 空包（四面零元素）：total 0 → pending，不虚构 certified
    const bare = { ...pkg, objects: [], relations: [], scoreRules: [], exclusionRules: [], skillTemplates: [] }
    const bareM = packageCertificationMetrics(bare)
    assertKeys(bareM, CERT_KEYS, 'CertificationMetrics')
    assert.deepEqual(
      { status: bareM.status, certified: bareM.certified, stale: bareM.stale, none: bareM.none, total: bareM.total },
      { status: 'pending', certified: 0, stale: 0, none: 0, total: 0 },
    )
    assert.equal(bareM.regimeActive, false)

    // 混合：1 盖章 + 1 盖章后编辑（stale）+ 其余 none
    const certified = certifyElement(pkg.scoreRules[0], '张专家')
    const stale = { ...certifyElement(pkg.exclusionRules[0], '李专家'), factor: 0.9 }
    const mixed = packageCertificationMetrics({ ...pkg, scoreRules: [certified], exclusionRules: [stale] })
    assert.equal(mixed.regimeActive, true)
    assert.equal(mixed.status, 'partial')
    assert.equal(mixed.certified, 1)
    assert.equal(mixed.stale, 1, '编辑即 CERT_STALE → 计未认证')
    assert.equal(mixed.none, pkg.objects.length + pkg.skillTemplates.length, '未盖章对象/模板计 none')
    assert.equal(mixed.total, mixed.certified + mixed.stale + mixed.none)
  } finally {
    rmWorkspace(root)
  }
})

test('draftMetrics：混合审批状态计数与通过率/驳回率（无决定 → null 非 0）', () => {
  const items = [
    draft({ id: 'a', status: 'pending' }),
    draft({ id: 'b', status: 'pending' }),
    draft({ id: 'c', status: 'approved', reviewedBy: 'workbench', reviewedAt: '2026-12-16T01:00:00.000Z', approvalDigest: 'd1' }),
    draft({ id: 'd', status: 'approved', reviewedBy: 'host-gate', reviewedAt: '2026-12-16T02:00:00.000Z' }),
    draft({ id: 'e', status: 'merged', reviewedBy: 'workbench', reviewedAt: '2026-12-16T03:00:00.000Z' }),
    draft({ id: 'f', status: 'rejected', reviewedBy: 'workbench', reviewedAt: '2026-12-16T04:00:00.000Z' }),
  ]
  const m = draftMetrics('test-pkg', items)
  assertKeys(m, DRAFT_KEYS, 'DraftMetrics')
  assert.deepEqual(
    { total: m.total, pending: m.pending, approved: m.approved, merged: m.merged, rejected: m.rejected, decided: m.decided },
    { total: 6, pending: 2, approved: 2, merged: 1, rejected: 1, decided: 4 },
  )
  assert.equal(m.approvalRate, 0.5, 'approved/decided = 2/4')
  assert.equal(m.rejectionRate, 0.25, 'rejected/decided = 1/4')
  assert.equal(m.reviewedWithTrace, 4, 'pending 无人审痕迹')
  assert.equal(m.withApprovalDigest, 1, '只有带批准凭证摘要的计数')
  // 无决定 → null（缺数非 0%）
  const none = draftMetrics('test-pkg', [draft(), draft({ id: 'g' })])
  assert.equal(none.decided, 0)
  assert.equal(none.approvalRate, null)
  assert.equal(none.rejectionRate, null)
  // 按包分组 + 组名排序（形状稳定）
  const groups = draftMetricsByPackage([draft(), draft({ id: 'h', packageId: 'a-pkg' })])
  assert.deepEqual(groups.map((g) => g.packageId), ['a-pkg', 'test-pkg'])
})

test('qualityMetrics：ok / missing / unreadable 三态（不现场重算冒充已记录值）', () => {
  const report = {
    package: 'p',
    version: '1.0.0',
    generatedAt: '2026-12-16T00:00:00.000Z',
    errors: [{ level: 'error', code: 'X', message: 'm', where: 'w' }],
    warnings: [],
    info: [],
    score: 90,
    passed: false,
  }
  const ok = qualityMetrics({ status: 'ok', report })
  assertKeys(ok, QUALITY_KEYS, 'QualityMetrics')
  assert.deepEqual(
    { status: ok.status, score: ok.score, passed: ok.passed, errors: ok.errors, warnings: ok.warnings, info: ok.info },
    { status: 'ok', score: 90, passed: false, errors: 1, warnings: 0, info: 0 },
  )
  const missing = qualityMetrics({ status: 'missing' })
  assert.equal(missing.status, 'missing')
  assert.equal(missing.score, null)
  assert.equal(missing.passed, null)
  assert.equal(qualityMetrics({ status: 'unreadable' }).status, 'unreadable')
})

/* ── 聚合形状 ───────────────────────────────────────────────────────────── */

test('buildReviewMetrics：顶层与 totals 形状稳定；空输入零值不虚构', () => {
  const r = buildReviewMetrics({ versions: [], drafts: [], now: '2026-12-16T00:00:00.000Z' })
  assertKeys(r, RESULT_KEYS, 'ReviewMetricsResult')
  assert.equal(r.shapeVersion, REVIEW_METRICS_SHAPE_VERSION)
  assert.equal(r.generatedAt, '2026-12-16T00:00:00.000Z')
  assert.deepEqual(r.versions, [])
  assert.deepEqual(r.drafts, [])
  assertKeys(r.totals, TOTAL_KEYS, 'totals')
  assert.deepEqual(
    {
      packages: r.totals.packages,
      versions: r.totals.versions,
      issuedVersions: r.totals.issuedVersions,
      issueEntries: r.totals.issueEntries,
      certification: r.totals.certification,
      drafts: { ...r.totals.drafts, approvalRate: r.totals.drafts.approvalRate },
      quality: { reports: r.totals.quality.reports, min: r.totals.quality.min, avg: r.totals.quality.avg },
    },
    {
      packages: 0,
      versions: 0,
      issuedVersions: 0,
      issueEntries: 0,
      certification: { certified: 0, stale: 0, none: 0, total: 0 },
      drafts: { total: 0, pending: 0, approved: 0, merged: 0, rejected: 0, decided: 0, approvalRate: null, rejectionRate: null },
      quality: { reports: 0, min: null, avg: null },
    },
  )
  assert.ok(Array.isArray(r.summary) && r.summary.every((s) => typeof s === 'string' && s !== ''), 'summary 为可读行')
  assert.deepEqual(r.gaps, [...REVIEW_METRICS_GAPS], '口径缺口如实上墙')
})

test('buildReviewMetrics：装载失败（pkg=null）→ issue/certification 为 null，不拿 0 冒充', () => {
  const r = buildReviewMetrics({
    versions: [{ name: 'p', version: '1.0.0', status: 'DRAFT', pkg: null, loadError: 'boom', quality: { status: 'missing' } }],
  })
  assert.equal(r.versions[0].loadError, 'boom')
  assert.equal(r.versions[0].issue, null)
  assert.equal(r.versions[0].certification, null)
  assert.equal(r.versions[0].quality.status, 'missing')
  assert.equal(r.totals.issueEntries, 0, '不可装载包不计入合计')
})

/* ── CLI 端到端 ─────────────────────────────────────────────────────────── */

test('CLI review-metrics：空工作区 → 纯 JSON 形状 + 零值 + stderr 人读摘要', () => {
  const ws = mkWorkspace()
  try {
    const run = runCli(['review-metrics', '--root', ws.root])
    assert.equal(run.status, 0, `exit 0，实际 ${run.status}：${run.stderr}`)
    const out = JSON.parse(run.stdout) // stdout 必须是纯 JSON（机器可解析）
    assertKeys(out, RESULT_KEYS, 'CLI ReviewMetricsResult')
    assert.equal(out.shapeVersion, REVIEW_METRICS_SHAPE_VERSION)
    assert.equal(out.totals.versions, 0)
    assert.equal(typeof out.generatedAt, 'string')
    assert.ok(out.summary.length > 0)
    assert.ok(
      out.summary.every((line) => run.stderr.includes(line)),
      '人读摘要回显 stderr（与 summary 字段同源）',
    )
  } finally {
    rmWorkspace(ws.root)
  }
})

test('CLI review-metrics：真实包出数（签发 + 认证 stale + 质量报告 + 草案混合状态 + 缺报告包）', () => {
  const { ws, dir, root } = mkWorkspaceWithPkg()
  try {
    // 1) 元素盖章：1 certified、1 盖章后编辑（stale）、其余 none
    const pkg = loadPackage(dir)
    pkg.scoreRules[0] = certifyElement(pkg.scoreRules[0], '张专家')
    pkg.exclusionRules[0] = { ...certifyElement(pkg.exclusionRules[0], '李专家'), factor: 0.25 }
    savePackage(dir, pkg)
    derivePackage(dir)
    // 2) 签发状态机走满（IN_REVIEW → ISSUED，issuedBy 仅人工）
    ws.transition('test-pkg', '1.0.0', 'IN_REVIEW')
    ws.transition('test-pkg', '1.0.0', 'ISSUED', '张专家', '首批签发')
    // 3) 落质量报告（第二个包不落 → missing）
    writeQualityReport(dir)
    const other = ws.createPackage({ name: 'empty-pkg', version: '1.0.0', domain: 'TST' })
    assert.ok(other.endsWith(join('empty-pkg', '1.0.0')))
    // 4) 草案队列（包级口径；数据目录 = workspace 上级，同 CLI 推断）
    const queueDir = join(root, 'knowledge')
    mkdirSync(queueDir, { recursive: true })
    writeFileSync(join(queueDir, 'queue.json'), `${JSON.stringify([
      draft({ id: 'DR-1', status: 'approved', reviewedBy: 'workbench', reviewedAt: '2026-12-16T01:00:00.000Z', approvalDigest: 'dg1' }),
      draft({ id: 'DR-2', status: 'pending' }),
      draft({ id: 'DR-3', status: 'rejected', reviewedBy: 'host-gate', reviewedAt: '2026-12-16T02:00:00.000Z' }),
      draft({ id: 'DR-4', packageId: 'empty-pkg', status: 'pending' }),
    ])}\n`, 'utf8')

    const run = runCli(['review-metrics', '--root', root])
    assert.equal(run.status, 0, `exit 0，实际 ${run.status}：${run.stderr}`)
    const out = JSON.parse(run.stdout)
    assertKeys(out, RESULT_KEYS, 'CLI ReviewMetricsResult')
    assert.equal(out.totals.versions, 2)
    assert.equal(out.totals.packages, 2)
    assert.equal(out.totals.issuedVersions, 1)
    assert.equal(out.totals.draftVersions, 1)

    const issued = out.versions.find((v) => v.name === 'test-pkg')
    assertKeys(issued, VERSION_KEYS, 'VersionReviewMetrics')
    assert.equal(issued.status, 'ISSUED')
    assert.equal(issued.loadError, null)
    assertKeys(issued.issue, ISSUE_KEYS, 'CLI IssueMetrics')
    assert.equal(issued.issue.entries, 1)
    assert.equal(issued.issue.currentVersionEntries, 1)
    assert.deepEqual(issued.issue.issuers, ['张专家'], '签发仅人工')
    assert.equal(issued.issue.withManifestDigest, 0)
    assertKeys(issued.certification, CERT_KEYS, 'CLI CertificationMetrics')
    assert.equal(issued.certification.regimeActive, true)
    assert.equal(issued.certification.certified, 1)
    assert.equal(issued.certification.stale, 1, '编辑即失效如实计 stale')
    assert.equal(issued.certification.status, 'partial')
    assertKeys(issued.quality, QUALITY_KEYS, 'CLI QualityMetrics')
    assert.equal(issued.quality.status, 'ok')
    assert.equal(typeof issued.quality.score, 'number')
    assert.equal(issued.quality.passed, true)

    const empty = out.versions.find((v) => v.name === 'empty-pkg')
    assert.equal(empty.quality.status, 'missing', '未跑 validate 的包如实报 missing')
    assert.equal(empty.quality.score, null)
    assert.equal(empty.certification.total, 0, '空包零元素')
    assert.equal(empty.certification.status, 'pending')

    // 草案：按包分组，test-pkg 混合状态 + empty-pkg 待审
    assert.deepEqual(out.drafts.map((d) => d.packageId), ['empty-pkg', 'test-pkg'])
    const testPkgDrafts = out.drafts.find((d) => d.packageId === 'test-pkg')
    assertKeys(testPkgDrafts, DRAFT_KEYS, 'CLI DraftMetrics')
    assert.deepEqual(
      { total: testPkgDrafts.total, approved: testPkgDrafts.approved, pending: testPkgDrafts.pending, rejected: testPkgDrafts.rejected, decided: testPkgDrafts.decided },
      { total: 3, approved: 1, pending: 1, rejected: 1, decided: 2 },
    )
    assert.equal(testPkgDrafts.approvalRate, 0.5)
    assert.equal(testPkgDrafts.rejectionRate, 0.5)
    assert.equal(testPkgDrafts.withApprovalDigest, 1)
    assert.equal(out.drafts.find((d) => d.packageId === 'empty-pkg').pending, 1)

    // totals 一致性
    assert.equal(out.totals.issueEntries, 1)
    assert.equal(out.totals.certification.stale, 1)
    assert.equal(out.totals.drafts.total, 4)
    assert.equal(out.totals.quality.reports, 1)
    assert.equal(out.totals.quality.missing, 1)
    assert.deepEqual(out.totals.quality.scores, [issued.quality.score])
    assert.deepEqual(out.gaps, [...REVIEW_METRICS_GAPS])

    // --package 过滤：只出 test-pkg（包名口径同样过滤草案）
    const filtered = JSON.parse(runCli(['review-metrics', '--root', root, '--package', 'test-pkg']).stdout)
    assert.equal(filtered.versions.length, 1)
    assert.deepEqual(filtered.drafts.map((d) => d.packageId), ['test-pkg'])
    assert.equal(filtered.totals.packages, 1)
  } finally {
    rmWorkspace(root)
  }
})

/* ── 审查整改（F1 + 边界用例固化） ──────────────────────────────────────── */

test('CLI review-metrics：queue.json 坏 JSON/非数组 → fail-loud（exit 1、stdout 0 字节）', () => {
  const ws = mkWorkspace()
  try {
    const queueFile = join(ws.root, 'knowledge', 'queue.json')
    mkdirSync(join(ws.root, 'knowledge'), { recursive: true })
    const cases = [['坏 JSON', '{oops'], ['非数组', '{"a":1}']]
    for (const [label, content] of cases) {
      writeFileSync(queueFile, content, 'utf8')
      const run = runCli(['review-metrics', '--root', ws.root])
      assert.equal(run.status, 1, `${label} 应 exit 1（实际 ${run.status}）：${run.stderr}`)
      assert.equal(run.stdout, '', `${label} 应 stdout 0 字节（fail-loud 不得半输出 JSON）`)
      assert.ok(
        run.stderr.includes('草案队列'),
        `${label} 应报队列错误（实际 stderr：${run.stderr}）`,
      )
    }
  } finally {
    rmWorkspace(ws.root)
  }
})

test('CLI review-metrics：--data-dir 显式指定生效（默认目录无队列 → 显式目录才出草案）', () => {
  const ws = mkWorkspace()
  try {
    const custom = join(ws.root, 'custom-data')
    mkdirSync(join(custom, 'knowledge'), { recursive: true })
    writeFileSync(
      join(custom, 'knowledge', 'queue.json'),
      `${JSON.stringify([draft({ id: 'DR-DATA-DIR' })])}\n`,
      'utf8',
    )
    const explicit = JSON.parse(runCli(['review-metrics', '--root', ws.root, '--data-dir', custom]).stdout)
    assert.equal(explicit.drafts.length, 1, '显式 --data-dir 读到队列')
    assert.equal(explicit.drafts[0].packageId, 'test-pkg')
    assert.equal(explicit.totals.drafts.total, 1)
    // 缺省数据目录（<root>/knowledge 不存在）→ 空：证明上面的数确实来自 --data-dir
    const byDefault = JSON.parse(runCli(['review-metrics', '--root', ws.root]).stdout)
    assert.deepEqual(byDefault.drafts, [], '默认数据目录无队列 → 空草案面')
    assert.equal(byDefault.totals.drafts.total, 0)
  } finally {
    rmWorkspace(ws.root)
  }
})

test('F1 回归：部分损坏 quality-report（缺 passed / 缺 generatedAt）→ 仍 ok、7 键全在、缺字段 null', () => {
  const { ws, dir, root } = mkWorkspaceWithPkg()
  try {
    // 缺 passed：合法 JSON、errors/warnings/info/score 齐 —— 仍归 ok，已记录 score/计数不丢
    const base = {
      package: 'test-pkg',
      version: '1.0.0',
      generatedAt: '2026-12-16T00:00:00.000Z',
      errors: [],
      warnings: [{ level: 'warn', code: 'ID_UNREFERENCED', where: 'REL-X', message: 'm' }],
      info: [],
      score: 96,
      passed: true,
    }
    const { passed: _omitPassed, ...noPassed } = base
    writeFileSync(join(dir, 'quality-report.json'), `${JSON.stringify(noPassed)}\n`, 'utf8')
    // 缺 generatedAt：第二个包
    const dir2 = ws.createPackage({ name: 'no-gen-pkg', version: '1.0.0', domain: 'TST' })
    const { generatedAt: _omitGen, ...noGeneratedAt } = { ...base, package: 'no-gen-pkg', score: 88, passed: false }
    writeFileSync(join(dir2, 'quality-report.json'), `${JSON.stringify(noGeneratedAt)}\n`, 'utf8')

    const run = runCli(['review-metrics', '--root', root])
    assert.equal(run.status, 0, `exit 0：${run.stderr}`)
    const out = JSON.parse(run.stdout)

    const q1 = out.versions.find((v) => v.name === 'test-pkg').quality
    assertKeys(q1, QUALITY_KEYS, '缺 passed 的 quality（7 键契约）')
    assert.equal(q1.status, 'ok', '部分损坏仍归 ok（不归 unreadable，不丢已记录字段）')
    assert.equal(q1.passed, null, '缺 passed → null 如实表缺数')
    assert.equal(q1.score, 96, '已记录 score 不丢')
    assert.equal(q1.warnings, 1, '已记录计数不丢')
    assert.equal(q1.generatedAt, '2026-12-16T00:00:00.000Z')

    const q2 = out.versions.find((v) => v.name === 'no-gen-pkg').quality
    assertKeys(q2, QUALITY_KEYS, '缺 generatedAt 的 quality（7 键契约）')
    assert.equal(q2.status, 'ok')
    assert.equal(q2.generatedAt, null, '缺 generatedAt → null')
    assert.equal(q2.passed, false, '已记录 passed 不丢')
    assert.equal(q2.score, 88)
    // 摘要与 totals 不再自相矛盾：两份报告都计入 ok 侧
    assert.equal(out.totals.quality.reports, 2)
    assert.equal(out.totals.quality.missing, 0)
  } finally {
    rmWorkspace(root)
  }
})
