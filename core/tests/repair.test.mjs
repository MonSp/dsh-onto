/**
 * T3 修复闭环验收（repair）：诊断码/机械阈值草案/validateDraftItem/addDraft forcedReview/
 * approve+materialize 到 DRAFT 副本后 runScenario 命中/CLI 冒烟。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KnowledgeStore,
  buildRepairProposal,
  buildRunRecord,
  derivePackage,
  goldenDigest,
  isConclusionLike,
  judgeAnswer,
  judgeRun,
  listEvalLedger,
  listGoldenAccess,
  loadPackage,
  runScenario,
  saveGolden,
  saveRunRecord,
  validateDraftItem,
} from '../dist/index.js'
import { REPO_ROOT, minimalPkg, mkWorkspaceWithPkg, rmWorkspace } from './helpers.mjs'

const CLI = join(REPO_ROOT, 'core', 'dist', 'cli.js')

function pkgForDiagnosis() {
  const base = minimalPkg()
  return {
    ...base,
    scoreRules: [
      { ...base.scoreRules[0], id: 'RULE-A', name: '规则A', weight: 0.5, threshold: 0.6, expression: 'min(1, f1)' },
      { ...base.scoreRules[0], id: 'RULE-B', name: '规则B', weight: 0.5, threshold: 0.5, expression: 'min(1, f2)' },
    ],
  }
}

function recOf({ candidates = [], excluded = [], gaps = [], packageVersion = '1.0.0' } = {}) {
  const result = {
    scenarioId: 'SCN-TST-1',
    runId: 'run-repair0001',
    startedAt: '2026-01-01T00:00:00.000Z',
    candidates,
    excluded,
    exclusionFeatureGaps: gaps,
    humanReviewRequired: true,
    reviewGate: { threshold: 0.75, required: true, requireReviewFor: [] },
    ruleHitLog: [],
    audit: { checks: [], forbiddenPhraseHits: [], passed: true },
  }
  return buildRunRecord({
    package: { name: 'test-pkg', version: packageVersion },
    dataset: { objects: [], relations: [], behaviors: [], candidates: [], provenance: 'file' },
    result,
    redlines: [],
  })
}

function cand(id = 'c1', over = {}) {
  return {
    candidateId: id,
    objectRef: 'a1',
    riskScore: 0.5,
    riskLevel: '中',
    hitRuleIds: [],
    evidenceChains: [],
    narrative: [],
    pendingChecks: [],
    pendingVerification: false,
    ...over,
  }
}

function goldenSame(expected, extra = {}) {
  return { goldenId: 'G-R', expectation: 'same_record', expected, ...extra }
}

function judgment(over = {}) {
  return { verdict: 'answered', satisfied: false, expectation: 'same_record', reason: 'test', humanReviewRequired: true, ...over }
}

function propose(over = {}) {
  return buildRepairProposal({
    pkg: over.pkg ?? pkgForDiagnosis(),
    record: over.record ?? recOf({
      candidates: over.candidates !== undefined ? over.candidates : [cand()],
      excluded: over.excluded ?? [],
      gaps: over.gaps ?? [],
      ...(over.packageVersion !== undefined ? { packageVersion: over.packageVersion } : {}),
    }),
    golden: over.golden ?? goldenSame({ candidateId: 'c1', hitRuleIds: ['RULE-A'] }),
    judgment: over.judgment ?? judgment(),
    goldenSha256: 'a'.repeat(64),
    ...(over.candidateId !== undefined ? { candidateId: over.candidateId } : {}),
  })
}

function codes(p) {
  return p.diagnosis.map((d) => d.code)
}

test('repair 闸门与形状：satisfied=true / 缺候选锚点 → INVALID_ARGS；repairId 确定性；humanReviewRequired 恒真', () => {
  assert.throws(() => propose({ judgment: judgment({ satisfied: true }) }), (e) => e.code === 'INVALID_ARGS')
  assert.throws(
    () => propose({ golden: { goldenId: 'G-X', expectation: 'exists' }, judgment: judgment(), candidates: [] }),
    (e) => e.code === 'INVALID_ARGS',
    '缺候选锚点（无 candidateId/expected.candidateId）→ INVALID_ARGS',
  )
  const p = propose({ golden: goldenSame({ candidateId: 'c1', hitRuleIds: ['RULE-A'] }), candidates: [cand('c1', { hitRuleIds: ['RULE-A'] })] })
  // 全部命中（满足场景由闸门拦；这里构造 satisfied=false 但字段全等 → 无诊断但形状仍完整）
  assert.equal(p.shapeVersion, 1)
  const expectedId = `RPR-${createHash('sha256').update('run-repair0001|G-R').digest('hex').slice(0, 12)}`
  assert.equal(p.repairId, expectedId)
  assert.equal(p.packageScope, 'test-pkg@1.0.0')
  assert.equal(p.scenarioId, 'SCN-TST-1')
  assert.equal(p.runId, 'run-repair0001')
  assert.equal(p.goldenId, 'G-R')
  assert.equal(p.goldenSha256, 'a'.repeat(64))
  assert.equal(p.expectation, 'same_record')
  assert.equal(p.verdict, 'answered')
  assert.deepEqual(p.anchor, { candidateId: 'c1', objectRef: 'a1' })
  assert.equal(p.humanReviewRequired, true)
  assert.equal(p.suspectGolden, false)
})

test('repair 闸门：--dir 包与运行记录包名不一致 fail-loud；同包异版本允许并在 nextSteps 显式标注版本差', () => {
  const base = pkgForDiagnosis()
  const otherPkg = { ...base, meta: { ...base.meta, name: 'other-pkg' } }
  assert.throws(
    () => propose({ pkg: otherPkg }),
    (e) => e.code === 'INVALID_ARGS' && /不一致/.test(e.message) && /other-pkg/.test(e.message) && /test-pkg/.test(e.message),
  )
  const drift = propose({
    packageVersion: '0.9.0',
    candidates: [cand('c1', {
      hitRuleIds: [],
      evidenceChains: [{ ruleId: 'RULE-A', score: 0.2, evidence: 'f1=0.4' }],
    })],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: ['RULE-A'] }),
  })
  assert.equal(drift.drafts.length, 1, '同包异版本（fork）仍按 --dir 版本出草案')
  assert.equal(drift.suspectGolden, false)
  assert.ok(
    drift.nextSteps.some((s) => s.includes('版本不同') && s.includes('test-pkg@0.9.0') && s.includes('test-pkg@1.0.0')),
    'nextSteps 显式标注 record.package 与 --dir 版本差',
  )
  assert.equal(drift.runId, 'run-repair0001')
})

test('repair 诊断：RULE_BELOW_THRESHOLD → 阈值下调草案（floor(raw*1e4)/1e4）、confidence 0.5、validateDraftItem null、非结论性', () => {
  const p = propose({
    candidates: [cand('c1', {
      hitRuleIds: [],
      evidenceChains: [{ ruleId: 'RULE-A', score: 0.2, evidence: 'f1=0.4' }],
    })],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: ['RULE-A'] }),
  })
  assert.deepEqual(codes(p), ['RULE_BELOW_THRESHOLD'])
  assert.equal(p.diagnosis[0].ruleId, 'RULE-A')
  assert.equal(p.suspectGolden, false)
  assert.equal(p.drafts.length, 1)
  const d = p.drafts[0]
  // raw = 0.2 / 0.5 = 0.4 < threshold 0.6 → floor(0.4*1e4)/1e4 = 0.4
  assert.equal(d.layer, 'O2')
  assert.equal(d.targetKind, 'ScoreRule')
  assert.equal(d.op, 'update')
  assert.equal(d.targetId, 'RULE-A')
  assert.deepEqual(d.payload, { threshold: 0.4 })
  assert.equal(d.confidence, 0.5)
  assert.equal(validateDraftItem(d), null)
  assert.equal(isConclusionLike(d), false)
  assert.ok(p.nextSteps.some((s) => s.includes('forcedReview') || s.includes('人审')))
})

test('repair 诊断：RULE_UNEXPECTED_HIT → 阈值上调草案 round4(min(1, raw+1e-4))；raw≥1 → RULE_ALWAYS_HIT 不出草案', () => {
  const p = propose({
    candidates: [cand('c1', {
      hitRuleIds: ['RULE-A'],
      evidenceChains: [{ ruleId: 'RULE-A', score: 0.3, evidence: 'f1=0.6' }],
    })],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: [] }),
  })
  assert.deepEqual(codes(p), ['RULE_UNEXPECTED_HIT'])
  assert.equal(p.suspectGolden, false)
  assert.equal(p.drafts.length, 1)
  // raw = 0.3/0.5 = 0.6 → round4(min(1, 0.6+1e-4)) = 0.6001
  assert.deepEqual(p.drafts[0].payload, { threshold: 0.6001 })
  assert.equal(validateDraftItem(p.drafts[0]), null)
  assert.equal(isConclusionLike(p.drafts[0]), false)

  const always = propose({
    candidates: [cand('c1', {
      hitRuleIds: ['RULE-A'],
      evidenceChains: [{ ruleId: 'RULE-A', score: 0.5, evidence: 'f1=1' }],
    })],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: [] }),
  })
  assert.ok(codes(always).includes('RULE_ALWAYS_HIT'))
  assert.equal(always.drafts.length, 0, 'raw≥1 恒命中：不出阈值草案（不编造）')
  assert.equal(always.suspectGolden, true)
  assert.match(always.nextSteps[0], /复核金标/)
})

test('repair 诊断：RULE_NOT_IN_PACKAGE → suspectGolden=true + nextSteps 先复核金标；缺特征/得 0 只诊断不出草案', () => {
  const notInPkg = propose({
    candidates: [cand('c1', { hitRuleIds: [] })],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: ['RULE-MISSING'] }),
  })
  assert.ok(codes(notInPkg).includes('RULE_NOT_IN_PACKAGE'))
  const d = notInPkg.diagnosis.find((x) => x.code === 'RULE_NOT_IN_PACKAGE')
  assert.equal(d.ruleId, 'RULE-MISSING')
  assert.equal(notInPkg.suspectGolden, true)
  assert.match(notInPkg.nextSteps[0], /复核金标/)
  assert.equal(notInPkg.drafts.length, 0)

  const pending = propose({
    candidates: [cand('c1', {
      hitRuleIds: [],
      pendingChecks: [{ ruleId: 'RULE-A', missing: ['f1'], note: '缺失特征 f1，待核实' }],
      pendingVerification: true,
    })],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: ['RULE-A'] }),
  })
  assert.deepEqual(codes(pending), ['RULE_PENDING_MISSING_FEATURE'])
  assert.equal(pending.drafts.length, 0)
  assert.equal(pending.suspectGolden, false)

  const zero = propose({
    candidates: [cand('c1', { hitRuleIds: [], evidenceChains: [] })],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: ['RULE-A'] }),
  })
  assert.deepEqual(codes(zero), ['RULE_SCORE_ZERO'])
  assert.equal(zero.drafts.length, 0)
})

test('repair 诊断：HIT_RULE_ORDER_MISMATCH（集合一致序不同）；分数/档位/字段不一致；候选缺席/被排除/存活', () => {
  const order = propose({
    candidates: [cand('c1', {
      hitRuleIds: ['RULE-A', 'RULE-B'],
      evidenceChains: [
        { ruleId: 'RULE-A', score: 0.4, evidence: 'a' },
        { ruleId: 'RULE-B', score: 0.3, evidence: 'b' },
      ],
    })],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: ['RULE-B', 'RULE-A'] }),
  })
  assert.deepEqual(codes(order), ['HIT_RULE_ORDER_MISMATCH'])
  assert.equal(order.drafts.length, 0)
  assert.equal(order.suspectGolden, true)
  assert.match(order.nextSteps[0], /复核金标/)

  const fields = propose({
    candidates: [cand('c1', { hitRuleIds: [], riskScore: 0.5, riskLevel: '中', objectRef: 'a1' })],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: [], riskScore: 0.9, riskLevel: '高', objectRef: 'a2', foo: 'bar' }),
  })
  const c = codes(fields)
  assert.ok(c.includes('RISK_SCORE_MISMATCH'))
  assert.ok(c.includes('RISK_LEVEL_MISMATCH'))
  assert.ok(c.filter((x) => x === 'FIELD_MISMATCH').length >= 2, 'objectRef 与未知字段各出 FIELD_MISMATCH')
  assert.equal(fields.drafts.length, 0)
  assert.equal(fields.suspectGolden, false)

  const absent = propose({
    candidates: [],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: ['RULE-A'] }),
  })
  assert.deepEqual(codes(absent), ['CANDIDATE_ABSENT'])
  assert.deepEqual(absent.anchor, { candidateId: 'c1', objectRef: null })
  assert.equal(absent.drafts.length, 0)

  const excluded = propose({
    candidates: [],
    excluded: [{ candidateId: 'c1', ruleId: 'RULE-TST-E1' }],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: ['RULE-A'] }),
  })
  assert.deepEqual(codes(excluded), ['CANDIDATE_EXCLUDED'])
  assert.equal(excluded.diagnosis[0].ruleId, 'RULE-TST-E1')
  assert.deepEqual(excluded.anchor, { candidateId: 'c1', objectRef: null })
  assert.equal(excluded.drafts.length, 0)
})

test('repair 诊断：非期望命中对称守卫（score≤0 / raw<threshold 仅诊断不出草案，不得下调阈值）', () => {
  const zero = propose({
    candidates: [cand('c1', {
      hitRuleIds: ['RULE-A'],
      evidenceChains: [{ ruleId: 'RULE-A', score: 0, evidence: 'f1=0' }],
    })],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: [] }),
  })
  assert.ok(codes(zero).includes('RULE_SCORE_ZERO'))
  assert.equal(zero.drafts.length, 0, 'score 非正不出草案')

  const below = propose({
    candidates: [cand('c1', {
      hitRuleIds: ['RULE-A'],
      evidenceChains: [{ ruleId: 'RULE-A', score: 0.2, evidence: 'f1=0.4' }],
    })],
    // RULE-A weight 0.5 → raw=0.4 < threshold 0.6，却被记录为命中（记录/配置不一致）
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: [] }),
  })
  assert.ok(codes(below).includes('FIELD_MISMATCH'))
  assert.equal(codes(below).includes('RULE_UNEXPECTED_HIT'), false)
  assert.equal(below.drafts.length, 0, 'raw < threshold 一致性冲突不出草案')
})

test('repair 诊断：not_exists 存活→UNEXPECTED_CANDIDATE_SURVIVED + EXCLUSION_FEATURE_GAP；cannot_answer→CANNOT_ANSWER_DATA_GAP；exists 分支', () => {
  const survived = propose({
    candidateId: 'c1',
    candidates: [cand('c1', { riskScore: 0.1, hitRuleIds: [] })],
    gaps: [{ candidateId: 'c1', ruleId: 'RULE-TST-E1', missing: ['tag'] }],
    golden: { goldenId: 'G-R', expectation: 'not_exists' },
    judgment: judgment({ expectation: 'not_exists' }),
  })
  assert.deepEqual(codes(survived).sort(), ['EXCLUSION_FEATURE_GAP', 'UNEXPECTED_CANDIDATE_SURVIVED'])
  assert.equal(survived.drafts.length, 0)
  assert.equal(survived.suspectGolden, false)
  assert.deepEqual(survived.anchor, { candidateId: 'c1', objectRef: 'a1' })

  const excluded = propose({
    candidateId: 'c1',
    candidates: [],
    excluded: [{ candidateId: 'c1', ruleId: 'RULE-TST-E1' }],
    golden: { goldenId: 'G-R', expectation: 'not_exists' },
    judgment: judgment({ expectation: 'not_exists' }),
  })
  assert.deepEqual(codes(excluded), ['FIELD_MISMATCH'])
  assert.equal(excluded.drafts.length, 0)

  const dataGap = propose({
    candidates: [cand('c1')],
    golden: goldenSame({ candidateId: 'c1', hitRuleIds: ['RULE-A'] }, { requiredData: ['f9'] }),
    judgment: judgment({ verdict: 'cannot_answer', satisfied: null }),
  })
  assert.deepEqual(codes(dataGap), ['CANNOT_ANSWER_DATA_GAP'])
  assert.equal(dataGap.verdict, 'cannot_answer')
  assert.equal(dataGap.drafts.length, 0)
  assert.equal(dataGap.suspectGolden, false)
  assert.deepEqual(dataGap.anchor, { candidateId: 'c1', objectRef: 'a1' })
  assert.ok(dataGap.nextSteps.some((s) => s.includes('requiredData')))

  const existsAbsent = propose({
    candidateId: 'c1',
    candidates: [],
    golden: { goldenId: 'G-R', expectation: 'exists' },
    judgment: judgment({ expectation: 'exists' }),
  })
  assert.deepEqual(codes(existsAbsent), ['CANDIDATE_ABSENT'])

  const existsSurv = propose({
    candidateId: 'c1',
    candidates: [cand('c1')],
    golden: { goldenId: 'G-R', expectation: 'exists' },
    judgment: judgment({ expectation: 'exists' }),
  })
  assert.deepEqual(codes(existsSurv), ['FIELD_MISMATCH'])
})

test('repair 闭环：草案入队 forcedReview → approve → materialize 到 DRAFT 副本 → runScenario 命中期望规则', () => {
  const base = minimalPkg()
  const { dir, root } = mkWorkspaceWithPkg({
    scoreRules: [{ ...base.scoreRules[0], threshold: 0.9 }],
  })
  try {
    derivePackage(dir)
    const dataset = {
      objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'x', a2: 'x' } }],
      relations: [],
      behaviors: [{ id: 'e1', type: 'BHV-TST-X', anchorRef: 'a1', objectRef: 'a1', occurredAt: '2026-01-01T00:00:00Z' }],
      candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.8 }, tags: [] }],
      provenance: 'file',
    }
    const before = runScenario(dir, 'SCN-TST-1', dataset)
    assert.equal(before.candidates[0].hitRuleIds.includes('RULE-TST-S1'), false, '阈值 0.9 下 0.8 未命中')
    const rec = buildRunRecord({
      package: { name: 'test-pkg', version: '1.0.0' },
      dataset,
      result: before,
      redlines: [],
    })
    const golden = {
      goldenId: 'G-E2E',
      expectation: 'same_record',
      expected: { candidateId: 'c1', hitRuleIds: ['RULE-TST-S1'] },
    }
    const j = judgeAnswer(golden, {
      records: [{ candidateId: 'c1', hitRuleIds: before.candidates[0].hitRuleIds }],
    })
    assert.equal(j.satisfied, false)

    const proposal = buildRepairProposal({
      pkg: loadPackage(dir),
      record: rec,
      golden,
      judgment: j,
      goldenSha256: 'b'.repeat(64),
    })
    assert.deepEqual(codes(proposal), ['RULE_BELOW_THRESHOLD'])
    assert.equal(proposal.drafts.length, 1)
    const draft = proposal.drafts[0]
    assert.equal(validateDraftItem(draft), null)
    assert.equal(isConclusionLike(draft), false)
    assert.equal(draft.confidence, 0.5)
    assert.deepEqual(draft.payload, { threshold: 0.8 })

    const dataDir = join(root, 'data-dir')
    const ks = new KnowledgeStore(dataDir)
    const c = ks.addDraft({
      packageId: 'test-pkg@1.0.0',
      item: draft,
      provenance: { runId: rec.runId },
    })
    assert.equal(c.status, 'pending')
    assert.equal(c.forcedReview, true, 'confidence 0.5 < 0.75 → forcedReview')
    assert.equal(c.conclusionLike, false)
    assert.equal(c.provenance.runId, rec.runId)

    ks.reviewCandidate(c.id, 'approve', { reviewedBy: 'tester' })
    const mat = ks.materialize(dir, [c.id])
    assert.deepEqual(mat.applied, [c.id])
    const updated = loadPackage(dir)
    assert.equal(updated.scoreRules.find((r) => r.id === 'RULE-TST-S1').threshold, 0.8)

    const after = runScenario(dir, 'SCN-TST-1', dataset)
    assert.ok(after.candidates[0].hitRuleIds.includes('RULE-TST-S1'), '物化新阈值后规则命中')
  } finally {
    rmWorkspace(root)
  }
})

test('CLI 冒烟：runs repair propose（无 --queue 只读除 readGolden 审计行；--out 落盘；--queue 入队）', () => {
  const base = minimalPkg()
  const { dir, root: pkgRoot } = mkWorkspaceWithPkg({
    scoreRules: [{ ...base.scoreRules[0], threshold: 0.9 }],
  })
  const work = mkdtempSync(join(tmpdir(), 'nt-repair-cli-'))
  const root = join(work, 'cli-root')
  try {
    derivePackage(dir)
    const dataset = {
      objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'x', a2: 'x' } }],
      relations: [],
      behaviors: [{ id: 'e1', type: 'BHV-TST-X', anchorRef: 'a1', objectRef: 'a1', occurredAt: '2026-01-01T00:00:00Z' }],
      candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.8 }, tags: [] }],
      provenance: 'file',
    }
    const result = runScenario(dir, 'SCN-TST-1', dataset)
    const rec = buildRunRecord({ package: { name: 'test-pkg', version: '1.0.0' }, dataset, result, redlines: [] })
    saveRunRecord(root, rec)
    saveGolden(root, {
      goldenId: 'G-CLI-R',
      expectation: 'same_record',
      expected: { candidateId: 'c1', hitRuleIds: ['RULE-TST-S1'] },
    })
    const accessBefore = listGoldenAccess(root).length
    const ledgerBefore = listEvalLedger(root).length
    const outFile = join(work, 'proposal.json')

    const r = spawnSync(
      process.execPath,
      [CLI, 'runs', 'repair', 'propose', '--root', root, '--dir', dir, '--run', rec.runId, '--golden', 'G-CLI-R', '--by', 'tester', '--out', outFile],
      { encoding: 'utf8' },
    )
    assert.equal(r.status, 0, r.stderr)
    const p = JSON.parse(r.stdout)
    assert.match(p.repairId, /^RPR-[0-9a-f]{12}$/)
    assert.equal(p.goldenSha256, goldenDigest(root, 'G-CLI-R'))
    assert.ok(p.diagnosis.some((d) => d.code === 'RULE_BELOW_THRESHOLD'))
    assert.equal(p.drafts.length, 1)
    assert.equal(p.humanReviewRequired, true)
    assert.equal(p.verdict, 'answered')
    const outJson = JSON.parse(readFileSync(outFile, 'utf8'))
    assert.equal(outJson.repairId, p.repairId)
    assert.equal(outJson.goldenSha256, p.goldenSha256)
    assert.equal(listGoldenAccess(root).length, accessBefore + 1, '仅 readGolden 审计行 +1')
    assert.equal(listEvalLedger(root).length, ledgerBefore, '不写判定台账（无 judge）')
    assert.equal(existsSync(join(root, 'knowledge')), false, '无 --queue 不写 knowledge 队列')
    assert.equal(existsSync(join(root, 'packages')), false, 'cmdRuns 不得建 packages 目录')

    // 可选值旗标裸写（boolean）→ fail-loud，且发生在 readGolden 之前（不增审计行）
    const accessAfterValid = listGoldenAccess(root).length
    for (const [extra, pattern] of [
      [['--out'], /--out 需要路径值/],
      [['--candidate'], /--candidate 需要值/],
      [['--data-dir'], /--data-dir 需要值/],
      [['--data'], /--data 需要路径值/],
    ]) {
      const rr = spawnSync(
        process.execPath,
        [CLI, 'runs', 'repair', 'propose', '--root', root, '--dir', dir, '--run', rec.runId, '--golden', 'G-CLI-R', '--by', 'tester', ...extra],
        { encoding: 'utf8' },
      )
      assert.notEqual(rr.status, 0, `裸写 ${extra[0]} 应 fail-loud`)
      assert.match(rr.stderr, pattern)
    }
    assert.equal(listGoldenAccess(root).length, accessAfterValid, '旗标类型错误不得先读金标')

    // 坏 --data 路径 / 坏 JSON：fail-loud 且不得留下 golden-access 审计行（--data 校验先于 readGolden）
    const badDataJson = join(work, 'bad-data.json')
    writeFileSync(badDataJson, '{oops', 'utf8')
    for (const [badPath, pattern] of [
      [join(work, 'no-such-dataset.json'), /dataset file not found/],
      [badDataJson, /dataset file is not valid JSON/],
    ]) {
      const rr = spawnSync(
        process.execPath,
        [CLI, 'runs', 'repair', 'propose', '--root', root, '--dir', dir, '--run', rec.runId, '--golden', 'G-CLI-R', '--by', 'tester', '--data', badPath],
        { encoding: 'utf8' },
      )
      assert.notEqual(rr.status, 0, `坏 --data 应 fail-loud: ${badPath}`)
      assert.match(rr.stderr, pattern)
    }
    assert.equal(listGoldenAccess(root).length, accessAfterValid, '坏 --data 不得留下 golden-access 审计行')

    // 全新 root：repair propose 失败路径不得创建任何目录/文件
    const freshRoot = join(work, 'fresh-repair-root')
    const fresh = spawnSync(
      process.execPath,
      [CLI, 'runs', 'repair', 'propose', '--root', freshRoot, '--dir', dir, '--run', rec.runId, '--golden', 'G-CLI-R', '--by', 'tester'],
      { encoding: 'utf8' },
    )
    assert.notEqual(fresh.status, 0)
    assert.equal(existsSync(freshRoot), false, '全新 root 上失败路径不得建目录')

    const dataDir = join(work, 'data')
    const r2 = spawnSync(
      process.execPath,
      [CLI, 'runs', 'repair', 'propose', '--root', root, '--dir', dir, '--run', rec.runId, '--golden', 'G-CLI-R', '--by', 'tester', '--queue', '--data-dir', dataDir],
      { encoding: 'utf8' },
    )
    assert.equal(r2.status, 0, r2.stderr)
    const p2 = JSON.parse(r2.stdout)
    assert.equal(p2.queued.length, 1)
    assert.equal(p2.queued[0].forcedReview, true)
    assert.equal(p2.queued[0].confidence, 0.5)
    const ks = new KnowledgeStore(dataDir)
    const q = ks.listCandidates({ packageId: 'test-pkg' })
    assert.equal(q.length, 1)
    assert.equal(q[0].status, 'pending')
    assert.equal(q[0].provenance.runId, rec.runId)
  } finally {
    rmWorkspace(work)
    rmWorkspace(pkgRoot)
  }
})

test('CLI 冒烟：runs repair propose 缺数 run → CANNOT_ANSWER_DATA_GAP（judgeRun 同口径 / 台账判定 / --data）；正常 satisfied 仍拒绝', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  const work = mkdtempSync(join(tmpdir(), 'nt-repair-data-'))
  try {
    derivePackage(dir)
    const obj = [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'x', a2: 'x' } }]
    const beh = [{ id: 'e1', type: 'BHV-TST-X', anchorRef: 'a1', objectRef: 'a1', occurredAt: '2026-01-01T00:00:00Z' }]
    const runOnce = (features) => {
      const ds = {
        objects: obj,
        relations: [],
        behaviors: beh,
        candidates: [{ candidateId: 'c1', objectRef: 'a1', features, tags: [] }],
        provenance: 'file',
      }
      const result = runScenario(dir, 'SCN-TST-1', ds)
      const rec = buildRunRecord({ package: { name: 'test-pkg', version: '1.0.0' }, dataset: ds, result, redlines: [] })
      saveRunRecord(root, rec)
      return { ds, result, rec }
    }
    const cli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })

    // ① Q3 类：缺特征 → record.pendingChecks 留痕 f1；未判定也无 --data，按 judgeRun 同口径 runTraceGaps → cannot_answer
    const missing = runOnce({})
    assert.ok(missing.result.candidates[0].pendingChecks.some((p) => (p.missing ?? []).includes('f1')))
    saveGolden(root, { goldenId: 'G-DATA', expectation: 'exists', requiredData: ['f1'] })
    const r1 = cli(['runs', 'repair', 'propose', '--root', root, '--dir', dir, '--run', missing.rec.runId, '--golden', 'G-DATA', '--by', 'tester', '--candidate', 'c1'])
    assert.equal(r1.status, 0, '缺数 run 不得报 satisfied=true: ' + r1.stderr)
    const p1 = JSON.parse(r1.stdout)
    assert.equal(p1.verdict, 'cannot_answer')
    assert.equal(p1.diagnosis[0].code, 'CANNOT_ANSWER_DATA_GAP')
    assert.equal(p1.drafts.length, 0)
    assert.deepEqual(p1.anchor, { candidateId: 'c1', objectRef: 'a1' })

    // ② Q4 类：requiredData 不在 pendingChecks（数据面无 OBJ），正常 data
    const normal = runOnce({ f1: 0.8 })
    const dataFile = join(work, 'dataset.json')
    writeFileSync(dataFile, JSON.stringify(normal.ds), 'utf8')
    saveGolden(root, { goldenId: 'G-OBJ', expectation: 'exists', requiredData: ['OBJ-TST-MERCHANT'] })
    // 未判定且无 --data：judgeRun 同口径（runTraceGaps 无交集）→ satisfied=true → 正常拒绝
    const refused = cli(['runs', 'repair', 'propose', '--root', root, '--dir', dir, '--run', normal.rec.runId, '--golden', 'G-OBJ', '--by', 'tester', '--candidate', 'c1'])
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /satisfied=true/, '正常 satisfied 仍拒绝')
    assert.match(refused.stderr, /若为缺数场景请传 --data <dataset\.json> 复算/, 'requiredData 场景回退拒绝附可操作提示')
    // 带 --data（judgeRun 同口径 dataset 观察面）：requiredDataGaps 推导缺口 → cannot_answer
    const withData = cli(['runs', 'repair', 'propose', '--root', root, '--dir', dir, '--run', normal.rec.runId, '--golden', 'G-OBJ', '--by', 'tester', '--candidate', 'c1', '--data', dataFile])
    assert.equal(withData.status, 0, withData.stderr)
    const p2 = JSON.parse(withData.stdout)
    assert.equal(p2.verdict, 'cannot_answer')
    assert.ok(p2.diagnosis.some((d) => d.code === 'CANNOT_ANSWER_DATA_GAP'))
    assert.equal(p2.drafts.length, 0)
    // 台账复用：先按 runs judge 口径（observed.dataset）judge → cannot_answer 落台账；随后不带 --data 也一致
    const judged = judgeRun(root, {
      runId: normal.rec.runId,
      goldenId: 'G-OBJ',
      by: 'tester',
      observed: { dataset: normal.ds, records: [{ candidateId: 'c1', hitRuleIds: [] }] },
    })
    assert.equal(judged.result.verdict, 'cannot_answer')
    const viaLedger = cli(['runs', 'repair', 'propose', '--root', root, '--dir', dir, '--run', normal.rec.runId, '--golden', 'G-OBJ', '--by', 'tester', '--candidate', 'c1'])
    assert.equal(viaLedger.status, 0, viaLedger.stderr)
    const p3 = JSON.parse(viaLedger.stdout)
    assert.equal(p3.verdict, 'cannot_answer')
    assert.ok(p3.diagnosis.some((d) => d.code === 'CANNOT_ANSWER_DATA_GAP'))
    assert.equal(p3.drafts.length, 0)

    // ③ 正常 satisfied 仍拒绝（同 run+golden 满足）
    saveGolden(root, { goldenId: 'G-SAT', expectation: 'same_record', expected: { candidateId: 'c1', hitRuleIds: ['RULE-TST-S1'] } })
    const sat = cli(['runs', 'repair', 'propose', '--root', root, '--dir', dir, '--run', normal.rec.runId, '--golden', 'G-SAT', '--by', 'tester'])
    assert.notEqual(sat.status, 0)
    assert.match(sat.stderr, /satisfied=true/)
    assert.doesNotMatch(sat.stderr, /若为缺数场景请传 --data/, '非 requiredData 的 satisfied=true 文案不变')
  } finally {
    rmWorkspace(work)
    rmWorkspace(root)
  }
})
