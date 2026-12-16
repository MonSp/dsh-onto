/**
 * #9 review-metrics 消费面：core IO 下沉 collectReviewMetrics（CLI / backend wire 同源共用）。
 * 契约：只读、不 mkdir/不写盘；quality missing/unreadable/ok；坏队列 PACKAGE_MALFORMED（不含绝对路径）；
 * package 过滤；显式 dataDir 优先；now 注入。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  REVIEW_METRICS_GAPS,
  REVIEW_METRICS_SHAPE_VERSION,
  collectReviewMetrics,
  savePackage,
} from '../dist/index.js'
import { minimalPkg, mkWorkspaceWithPkg, rmWorkspace } from './helpers.mjs'

const RESULT_KEYS = ['shapeVersion', 'generatedAt', 'versions', 'drafts', 'totals', 'summary', 'gaps']
const QUALITY_KEYS = ['status', 'score', 'passed', 'errors', 'warnings', 'info', 'generatedAt']

function assertKeys(obj, keys, label) {
  assert.ok(obj !== null && typeof obj === 'object', `${label} 应为对象`)
  assert.deepEqual(Object.keys(obj).sort(), [...keys].sort(), `${label} 键集合`)
}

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

test('collectReviewMetrics：空 ws 轻桩零值形状、不 mkdir/不写盘；now 注入', () => {
  const parent = mkdtempSync(join(tmpdir(), 'nt-rm-stub-'))
  try {
    const root = join(parent, 'light-root')
    const stub = { root, listVersions: () => [] }
    const r = collectReviewMetrics(stub, { now: '2026-12-16T00:00:00.000Z' })
    assertKeys(r, RESULT_KEYS, 'collect empty')
    assert.equal(r.shapeVersion, REVIEW_METRICS_SHAPE_VERSION)
    assert.equal(r.generatedAt, '2026-12-16T00:00:00.000Z')
    assert.deepEqual(r.versions, [])
    assert.deepEqual(r.drafts, [])
    assert.equal(r.totals.versions, 0)
    assert.ok(r.summary.length > 0)
    assert.deepEqual(r.gaps, [...REVIEW_METRICS_GAPS])
    assert.equal(existsSync(root), false, 'collectReviewMetrics 不得创建 root/dataDir 目录')

    // now 缺省 → ISO 字符串（new Date().toISOString()）
    const r2 = collectReviewMetrics(stub)
    assert.equal(typeof r2.generatedAt, 'string')
    assert.equal(Number.isNaN(Date.parse(r2.generatedAt)), false)
  } finally {
    rmWorkspace(parent)
  }
})

test('collectReviewMetrics：quality missing/unreadable/ok（缺 passed/generatedAt 仍 ok、null 键在）；装载失败进 loadError 不抛', () => {
  const { ws, dir, root } = mkWorkspaceWithPkg()
  const parent = mkdtempSync(join(tmpdir(), 'nt-rm-q-'))
  try {
    // 缺 quality-report → missing
    let r = collectReviewMetrics(ws, { now: 't0' })
    assert.equal(r.versions[0].quality.status, 'missing')
    assert.equal(r.versions[0].quality.score, null)
    assert.equal(r.versions[0].quality.passed, null)
    assert.equal(existsSync(join(root, 'knowledge')), false, '只读装配不得建 knowledge')

    // 坏 JSON / 缺三数组 / score 非数 → unreadable
    const qf = join(dir, 'quality-report.json')
    for (const content of [
      '{oops',
      JSON.stringify({ score: 90, errors: [], warnings: [] }),
      JSON.stringify({ score: '90', errors: [], warnings: [], info: [] }),
    ]) {
      writeFileSync(qf, content, 'utf8')
      r = collectReviewMetrics(ws, { now: 't0' })
      assert.equal(r.versions[0].quality.status, 'unreadable')
      assert.equal(r.versions[0].quality.score, null)
    }

    // 缺 passed/generatedAt 但核心字段在 → ok；键恒在、缺字段 null
    writeFileSync(qf, JSON.stringify({ package: 'test-pkg', version: '1.0.0', errors: [], warnings: [], info: [], score: 88 }), 'utf8')
    r = collectReviewMetrics(ws, { now: 't0' })
    const q = r.versions[0].quality
    assertKeys(q, QUALITY_KEYS, 'collect partial quality')
    assert.equal(q.status, 'ok')
    assert.equal(q.score, 88)
    assert.equal(q.passed, null)
    assert.equal(q.generatedAt, null)

    // 装载失败包（坏源 YAML）→ loadError 非空、issue/certification null，不抛
    const badDir = join(parent, 'bad-pkg-dir')
    mkdirSync(join(badDir, 'o1-objects'), { recursive: true })
    writeFileSync(
      join(badDir, 'package.yaml'),
      'kind: BusinessOntologyPackage\nname: bad-pkg\nversion: 1.0.0\ndomain: TST\nstatus: DRAFT\nissueRecord: []\nexternalRefs: []\n',
      'utf8',
    )
    writeFileSync(join(badDir, 'o1-objects', 'object-types.yaml'), 'objects: [unclosed', 'utf8')
    const stub = {
      root,
      listVersions: () => [{ name: 'bad-pkg', version: '1.0.0', status: 'DRAFT', domain: 'TST', dir: badDir }],
    }
    const rb = collectReviewMetrics(stub, { now: 't0' })
    assert.equal(rb.versions.length, 1)
    assert.equal(typeof rb.versions[0].loadError, 'string')
    assert.notEqual(rb.versions[0].loadError, '')
    assert.equal(rb.versions[0].issue, null)
    assert.equal(rb.versions[0].certification, null)
    assert.equal(rb.versions[0].quality.status, 'missing')
    assert.equal(rb.totals.issueEntries, 0)
  } finally {
    rmWorkspace(root)
    rmWorkspace(parent)
  }
})

test('collectReviewMetrics：坏草案队列 fail-loud（PACKAGE_MALFORMED、含「草案队列」、不含绝对路径）', () => {
  const { ws, root } = mkWorkspaceWithPkg()
  try {
    const qdir = join(root, 'knowledge')
    mkdirSync(qdir, { recursive: true })
    const qf = join(qdir, 'queue.json')
    for (const [content, needle] of [['{oops', '草案队列不可解析'], ['{"a":1}', '草案队列非数组']]) {
      writeFileSync(qf, content, 'utf8')
      assert.throws(
        () => collectReviewMetrics(ws, { now: 't0' }),
        (e) => {
          assert.equal(e.code, 'PACKAGE_MALFORMED')
          assert.ok(e.message.includes('草案队列'), e.message)
          assert.ok(e.message.includes(needle), e.message)
          assert.equal(e.message.includes(root), false, '错误消息不得含绝对路径')
          return true
        },
      )
    }
  } finally {
    rmWorkspace(root)
  }
})

test('collectReviewMetrics：package 过滤（版本按 v.name、草案按 c.packageId）+ 显式 dataDir 优先 + 默认目录规则', () => {
  const { ws, root } = mkWorkspaceWithPkg()
  const parent = mkdtempSync(join(tmpdir(), 'nt-rm-data-'))
  try {
    const dir2 = ws.createPackage({ name: 'other-pkg', version: '1.0.0', domain: 'TST' })
    savePackage(dir2, minimalPkg({ meta: { ...minimalPkg().meta, name: 'other-pkg' } }))
    const qdir = join(root, 'knowledge')
    mkdirSync(qdir, { recursive: true })
    writeFileSync(join(qdir, 'queue.json'), JSON.stringify([
      draft({ id: 'T1', packageId: 'test-pkg', status: 'pending' }),
      draft({ id: 'O1', packageId: 'other-pkg', status: 'approved' }),
    ]), 'utf8')

    const all = collectReviewMetrics(ws, { now: 't0' })
    assert.equal(all.versions.length, 2)
    assert.deepEqual(all.drafts.map((d) => d.packageId), ['other-pkg', 'test-pkg'])
    assert.equal(all.totals.drafts.total, 2)

    const only = collectReviewMetrics(ws, { package: 'test-pkg', now: 't0' })
    assert.deepEqual(only.versions.map((v) => v.name), ['test-pkg'])
    assert.deepEqual(only.drafts.map((d) => d.packageId), ['test-pkg'])
    assert.equal(only.totals.packages, 1)
    assert.equal(only.totals.drafts.total, 1)
    // 首尾空白 trim 后匹配；仅空白/空串 → INVALID_ARGS
    const padded = collectReviewMetrics(ws, { package: '  test-pkg  ', now: 't0' })
    assert.deepEqual(padded.versions.map((v) => v.name), ['test-pkg'])
    assert.deepEqual(padded.drafts.map((d) => d.packageId), ['test-pkg'])
    for (const bad of ['', '   ']) {
      assert.throws(
        () => collectReviewMetrics(ws, { package: bad, now: 't0' }),
        (e) => e.code === 'INVALID_ARGS',
        `package=${JSON.stringify(bad)} 应 INVALID_ARGS`,
      )
    }

    // 显式 dataDir 优先于默认（默认 = root 因为目录名非 workspace）
    const custom = join(parent, 'custom-data')
    mkdirSync(join(custom, 'knowledge'), { recursive: true })
    writeFileSync(join(custom, 'knowledge', 'queue.json'), JSON.stringify([
      draft({ id: 'C1', packageId: 'custom-pkg', status: 'pending' }),
    ]), 'utf8')
    const explicit = collectReviewMetrics(ws, { dataDir: custom, now: 't0' })
    assert.deepEqual(explicit.drafts.map((d) => d.packageId), ['custom-pkg'])
    assert.equal(explicit.totals.drafts.total, 1)

    // 默认 dataDir 规则：basename(ws.root)==='workspace' → dirname(ws.root)
    const parent2 = join(parent, 'know-parent')
    const wsDir = join(parent2, 'workspace')
    mkdirSync(join(parent2, 'knowledge'), { recursive: true })
    mkdirSync(join(wsDir, 'packages'), { recursive: true })
    writeFileSync(join(parent2, 'knowledge', 'queue.json'), JSON.stringify([
      draft({ id: 'P1', packageId: 'parent-pkg', status: 'pending' }),
    ]), 'utf8')
    const parentStub = { root: wsDir, listVersions: () => [] }
    const viaParent = collectReviewMetrics(parentStub, { now: 't0' })
    assert.deepEqual(viaParent.drafts.map((d) => d.packageId), ['parent-pkg'])
  } finally {
    rmWorkspace(root)
    rmWorkspace(parent)
  }
})
