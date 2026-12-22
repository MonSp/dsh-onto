/**
 * 三层本体 P3（实例本体显式化）验收：
 * RunRecord.instanceBind（B/K/数据三层绑定）/ 审计包与经验卡的绑定声明（归层声明）/
 * 对比面 head 读绑定 / review-metrics 形状 v2 透出 knowledgeRef。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  KStore,
  REVIEW_METRICS_SHAPE_VERSION,
  buildReviewMetrics,
  buildRunRecord,
  compareRunRecords,
  datasetDigest,
  derivePackage,
  DIFF_FIELD_REFS,
  diffViewOf,
  experienceFromRun,
  exportAuditPackage,
  isDiffFieldRef,
  loadExperienceNote,
  loadPackage,
  readManifest,
  readPackageMeta,
  saveExperienceNote,
  savePackage,
  saveRunRecord,
} from '../dist/index.js'
import { mkWorkspace, mkWorkspaceWithPkg, minimalPkg, rmWorkspace } from './helpers.mjs'

const EMPTY_DATASET = { objects: [], relations: [], candidates: [] }

function fakeResult(runId) {
  return {
    scenarioId: 'SCN-TST-1',
    runId,
    startedAt: '2026-12-22T00:00:00.000Z',
    candidates: [],
    excluded: [],
    humanReviewRequired: true,
    reviewGate: { threshold: 0.75, required: true, requireReviewFor: [] },
    ruleHitLog: [],
    audit: { checks: [], forbiddenPhraseHits: [], passed: true },
  }
}

function plainRecord(versionDir, runId, extra = {}) {
  const meta = readPackageMeta(versionDir)
  return buildRunRecord({
    package: { name: meta.name, version: meta.version },
    dataset: EMPTY_DATASET,
    inputDataset: EMPTY_DATASET,
    result: fakeResult(runId),
    redlines: [],
    versionDir,
    ...extra,
  })
}

/** 造一份 K 快照（OBJ-TST-BIN）+ K 绑定业务包（kver:k-1）。 */
function mkKBoundPkg(ws) {
  const root = ws.root
  const k = new KStore(root)
  k.registerTag('TST')
  const c = k.addDraft({
    tag: 'TST',
    targetKind: 'ObjectType',
    name: '桶',
    payload: { id: 'OBJ-TST-BIN', name: '桶', attributes: [] },
    confidence: 0.9,
  })
  k.reviewCandidate(c.id, 'approve')
  const made = k.materialize([c.id])
  assert.equal(made.version.kver, 'k-1')
  const dir = ws.createPackage({
    name: 'bind-k',
    version: '1.0.0',
    domain: 'TST',
    knowledgeRef: { version: 'kver:k-1' },
  })
  const base = minimalPkg()
  savePackage(dir, { ...base, meta: readPackageMeta(dir) })
  derivePackage(dir)
  return { dir, kver: made.version.kver }
}

/* ── RunRecord.instanceBind ─────────────────────────────────────────────── */

test('P3：buildRunRecord(versionDir) 落 instanceBind（B 包@版本+派生源指纹 / K=null / 数据指纹）；无 versionDir 零回归', () => {
  const { ws, dir, root, pkg } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const rec = plainRecord(dir, 'run-bind-plain')
    assert.ok(rec.instanceBind, '提供 versionDir 须落 instanceBind')
    assert.equal(rec.instanceBind.businessOntology.package, 'test-pkg@1.0.0')
    assert.equal(rec.instanceBind.businessOntology.manifestDigest, readManifest(dir).sourceDigest)
    assert.equal(rec.instanceBind.knowledgeVersion, null, '未绑定 knowledgeRef → null')
    assert.equal(rec.instanceBind.datasetDigest, datasetDigest(EMPTY_DATASET))

    // 旧路径零回归：不传 versionDir 不落键
    const legacy = buildRunRecord({
      package: { name: pkg.meta.name, version: pkg.meta.version },
      dataset: EMPTY_DATASET,
      inputDataset: EMPTY_DATASET,
      result: fakeResult('run-bind-legacy'),
      redlines: [],
    })
    assert.equal(legacy.instanceBind, undefined)
  } finally {
    rmWorkspace(root)
  }
})

test('P3：K 绑定包的 instanceBind.knowledgeVersion = 解析到的 kver（快照绑定可查）', () => {
  const ws = mkWorkspace()
  try {
    const { dir, kver } = mkKBoundPkg(ws)
    const rec = plainRecord(dir, 'run-bind-k')
    assert.ok(rec.instanceBind)
    assert.equal(rec.instanceBind.knowledgeVersion, kver)
    assert.equal(rec.instanceBind.knowledgeVersion, 'k-1')
    assert.equal(rec.instanceBind.businessOntology.package, 'bind-k@1.0.0')
    assert.ok(rec.instanceBind.businessOntology.manifestDigest)
    // 包源带 knowledgeRef → 派生源指纹随包（跨层指纹经 package.yaml 进 sourceDigest）
    assert.ok(readManifest(dir).knowledgeRef)
    assert.equal(readManifest(dir).knowledgeRef.kver, 'k-1')
  } finally {
    rmWorkspace(ws.root)
  }
})

/* ── 对比面读绑定 ───────────────────────────────────────────────────────── */

test('P3：对比面读绑定——compareRunRecords 透出 instanceBindA/B，diffview head.sameKnowledgeVersion（一致/不一致/缺省 null）', () => {
  const ws = mkWorkspace()
  try {
    const plain = mkWorkspaceWithPkg()
    derivePackage(plain.dir)
    const recA = plainRecord(plain.dir, 'run-diff-a')
    const { dir: dirK } = mkKBoundPkg(ws)
    const recB = plainRecord(dirK, 'run-diff-b')
    try {
      const diff = compareRunRecords(recA, recB)
      assert.deepEqual(diff.instanceBindA, recA.instanceBind)
      assert.deepEqual(diff.instanceBindB, recB.instanceBind)
      const view = diffViewOf(diff)
      assert.deepEqual(view.head.instanceBindA, recA.instanceBind)
      assert.equal(view.head.sameKnowledgeVersion, false, 'null vs k-1 → 不一致')

      // 一致：两侧同绑定
      const recB2 = { ...recB, runId: 'run-diff-b2', instanceBind: structuredClone(recB.instanceBind) }
      assert.equal(diffViewOf(compareRunRecords(recB, recB2)).head.sameKnowledgeVersion, true)

      // 任一侧缺绑定 → null（不虚构 true）
      const noBind = { ...recB }
      delete noBind.instanceBind
      assert.equal(diffViewOf(compareRunRecords(recA, noBind)).head.sameKnowledgeVersion, null)

      // 引用表覆盖绑定字段（Compare 面可指认）
      for (const ref of [
        'head.instanceBindA.businessOntology.package',
        'head.instanceBindA.businessOntology.manifestDigest',
        'head.instanceBindA.knowledgeVersion',
        'head.instanceBindA.datasetDigest',
        'head.instanceBindB.knowledgeVersion',
        'head.sameKnowledgeVersion',
      ]) {
        assert.ok(DIFF_FIELD_REFS.includes(ref), ref)
        assert.ok(isDiffFieldRef(ref), ref)
      }
    } finally {
      rmWorkspace(plain.root)
    }
  } finally {
    rmWorkspace(ws.root)
  }
})

/* ── audit/experience 归层声明 ──────────────────────────────────────────── */

test('P3：审计包 manifest 与经验卡携带 instanceBind（audit/experience 归层声明）；旧记录不落键', () => {
  const { ws, dir, root, pkg } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const rec = plainRecord(dir, 'run-bind-audit')
    saveRunRecord(root, rec)

    // 审计包：manifest 与归档本体都声明三层绑定
    const out = exportAuditPackage(root, rec.runId)
    assert.deepEqual(out.manifest.instanceBind, rec.instanceBind)
    assert.deepEqual(out.archive.instanceBind, rec.instanceBind)

    // 经验卡：随 RunRecord 携带绑定；落盘往返保留
    const note = experienceFromRun(rec, pkg)
    assert.deepEqual(note.instanceBind, rec.instanceBind)
    saveExperienceNote(root, note)
    assert.deepEqual(loadExperienceNote(root, rec.runId).instanceBind, rec.instanceBind)

    // 旧记录（无 versionDir → 无绑定）：审计包/经验卡均不落键
    const legacy = buildRunRecord({
      package: { name: pkg.meta.name, version: pkg.meta.version },
      dataset: EMPTY_DATASET,
      inputDataset: EMPTY_DATASET,
      result: fakeResult('run-bind-legacy2'),
      redlines: [],
    })
    saveRunRecord(root, legacy)
    const out2 = exportAuditPackage(root, legacy.runId)
    assert.equal(out2.manifest.instanceBind, undefined)
    assert.equal(out2.archive.instanceBind, undefined)
    assert.equal(experienceFromRun(legacy, pkg).instanceBind, undefined)
  } finally {
    rmWorkspace(root)
  }
})

/* ── review-metrics 形状 v2 ────────────────────────────────────────────── */

test('P3：review-metrics 形状 v2——versions[].knowledgeRef 透出 K 绑定（未绑定包无键）', () => {
  const ws = mkWorkspace()
  try {
    const { dir: dirK } = mkKBoundPkg(ws)
    const boundPkg = loadPackage(dirK)
    const plainPkg = minimalPkg()
    const r = buildReviewMetrics({
      versions: [
        { name: 'bind-k', version: '1.0.0', status: 'DRAFT', pkg: boundPkg, quality: { status: 'missing' } },
        { name: 'plain', version: '1.0.0', status: 'DRAFT', pkg: plainPkg, quality: { status: 'missing' } },
      ],
      drafts: [],
      now: '2026-12-22T00:00:00.000Z',
    })
    assert.equal(REVIEW_METRICS_SHAPE_VERSION, 2, 'P3 增字段后形状版本须递增')
    assert.equal(r.shapeVersion, REVIEW_METRICS_SHAPE_VERSION)
    assert.deepEqual(r.versions[0].knowledgeRef, { version: 'kver:k-1' })
    assert.equal('knowledgeRef' in r.versions[1], false, '未绑定包无 knowledgeRef 键')
  } finally {
    rmWorkspace(ws.root)
  }
})
