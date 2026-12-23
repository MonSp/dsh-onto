/** RunDiffView 投影（report-export-compare S2.2）：缺席侧 null 不补 0、delta 语义、引用表。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DIFF_FIELD_REFS,
  buildRunDiffView,
  buildRunRecord,
  diffViewOf,
  diffHeadlineOf,
  diffCandidatePresence,
  isDiffFieldRef,
} from '../dist/index.js'

function resultOf(runId, candidates, extra = {}) {
  return {
    scenarioId: 'SCN-TST-1',
    runId,
    startedAt: '2026-11-22T00:00:00.000Z',
    candidates,
    excluded: extra.excluded ?? [],
    humanReviewRequired: true,
    reviewGate: { threshold: 0.75, required: true, requireReviewFor: [] },
    ruleHitLog: [],
    audit: { checks: [], forbiddenPhraseHits: [], passed: extra.auditPassed ?? true },
  }
}

function cand(id, score, rules = []) {
  return {
    candidateId: id,
    objectRef: `OBJ:${id}`,
    riskScore: score,
    hitRuleIds: rules,
    evidenceChains: rules.map((r) => ({ ruleId: r, score: score / rules.length, evidence: `${r} 证据` })),
    narrative: [],
    pendingChecks: [],
    pendingVerification: false,
  }
}

function recordOf(runId, candidates, extra) {
  return buildRunRecord({
    package: { name: 'test-pkg', version: '1.0.0' },
    dataset: { objects: [], relations: [], behaviors: [], candidates: [] },
    result: resultOf(runId, candidates, extra),
    redlines: [],
  })
}

test('buildRunDiffView：并集 delta、缺席侧 null 不补 0、增删与摘要', () => {
  const a = recordOf('run-aaa', [cand('C1', 0.5, ['R1']), cand('C2', 0.3, ['R2'])], {
    excluded: [{ candidateId: 'X1', ruleId: 'RX' }],
    auditPassed: true,
  })
  const b = recordOf('run-bbb', [cand('C1', 0.7, ['R1', 'R3']), cand('C3', 0.2, [])], {
    excluded: [],
    auditPassed: false,
  })
  const view = buildRunDiffView(a, b)

  assert.equal(view.head.runIdA, 'run-aaa')
  assert.equal(view.head.runIdB, 'run-bbb')
  assert.equal(view.head.auditPassedA, true)
  assert.equal(view.head.auditPassedB, false)

  const byId = Object.fromEntries(view.deltas.map((d) => [d.candidateId, d]))
  // 双侧齐：delta = B − A
  assert.equal(byId.C1.riskScoreA, 0.5)
  assert.equal(byId.C1.riskScoreB, 0.7)
  assert.ok(Math.abs((byId.C1.riskScoreDelta ?? 0) - 0.2) < 1e-9)
  assert.deepEqual(byId.C1.hitRuleIdsAdded, ['R3'])
  // 单侧缺席：score/delta 全 null（不补 0）
  assert.equal(byId.C2.riskScoreA, 0.3)
  assert.equal(byId.C2.riskScoreB, null)
  assert.equal(byId.C2.riskScoreDelta, null)
  assert.deepEqual(byId.C2.hitRuleIdsRemoved, ['R2'])
  assert.equal(byId.C3.riskScoreA, null)
  assert.equal(byId.C3.riskScoreDelta, null)

  assert.deepEqual(view.excludedRemoved, [{ candidateId: 'X1', ruleId: 'RX' }])
  assert.equal(view.summary.deltaCount, 1)
  assert.equal(view.summary.addedCount, 1)
  assert.equal(view.summary.removedCount, 1)
  assert.ok(Math.abs((view.summary.maxAbsDelta ?? 0) - 0.2) < 1e-9)
  assert.equal(view.summary.humanReviewRequired, true)
  const hl = diffHeadlineOf(view)
  assert.deepEqual(
    { a: hl.candidatesA, b: hl.candidatesB, both: hl.both, onlyA: hl.onlyA, onlyB: hl.onlyB },
    { a: 2, b: 2, both: 1, onlyA: 1, onlyB: 1 },
  )
  assert.equal(diffCandidatePresence(byId.C2), 'onlyA')
  assert.equal(diffCandidatePresence(byId.C3), 'onlyB')
  assert.equal(hl.maxDelta?.candidateId, 'C1')
})

test('diffViewOf：全单侧时 maxAbsDelta 为 null（不展示为 0）', () => {
  const view = diffViewOf({
    runIdA: 'run-a',
    runIdB: 'run-b',
    scenarioA: 'SCN-TST-1',
    scenarioB: 'SCN-TST-1',
    packageA: { name: 'test-pkg', version: '1.0.0' },
    packageB: { name: 'test-pkg', version: '1.0.0' },
    sameDataset: true,
    candidates: [
      {
        candidateId: 'C1',
        riskScoreA: 0.5,
        riskScoreB: null,
        riskScoreDelta: null,
        hitRuleIdsAdded: [],
        hitRuleIdsRemoved: [],
        pendingChecksAdded: [],
        pendingChecksRemoved: [],
        evidenceStatesA: null,
        evidenceStatesB: null,
      },
    ],
    excludedAdded: [],
    excludedRemoved: [],
    auditPassedA: true,
    auditPassedB: true,
    evalA: { steps: null, tokens: null, evalMetaDigest: null, accuracy: null, source: null },
    evalB: { steps: null, tokens: null, evalMetaDigest: null, accuracy: null, source: null },
    humanReviewRequired: true,
  })
  assert.equal(view.summary.maxAbsDelta, null)
  assert.equal(view.summary.deltaCount, 0)
})

test('断链④ 对比面透出：评测槽（accuracy/steps/token/digest）+ 六证据态（缺席侧不落键）', () => {
  // 证据链带证据态的候选（computed/modeled）；A 侧 C2 单侧缺席
  const a = recordOf('run-eval-a', [
    { ...cand('C1', 0.5, ['R1']), evidenceChains: [{ ruleId: 'R1', score: 0.5, evidence: 'e', evidenceState: 'computed' }] },
    cand('C2', 0.3, []),
  ], {})
  const b = recordOf('run-eval-b', [
    {
      ...cand('C1', 0.7, ['R1']),
      evidenceChains: [
        { ruleId: 'R1', score: 0.4, evidence: 'e', evidenceState: 'computed' },
        { ruleId: 'R2', score: 0.3, evidence: 'e', evidenceState: 'modeled' },
      ],
    },
  ], {})
  // 台账后报（评测编排/judgeRun 落账同构）：A 有 steps/token + 判定；B 全缺
  const ledger = [
    { kind: 'metrics', at: '2026-12-10T00:00:00.000Z', runId: 'run-eval-a', metrics: { steps: 3, promptTokens: 100, cachedTokens: 20, completionTokens: 10 } },
    {
      kind: 'judgment',
      at: '2026-12-10T00:00:00.000Z',
      runId: 'run-eval-a',
      goldenId: 'g-1',
      goldenSha256: 'f'.repeat(64),
      result: { verdict: 'answered', satisfied: true, expectation: 'exists', reason: '', humanReviewRequired: true },
    },
  ]
  const view = buildRunDiffView(a, b, ledger)
  // 评测槽：A 出真数（token = (prompt − cached) + completion = 90；accuracy 聚合），B 缺席 null 不补 0
  assert.deepEqual(view.head.evalA, {
    steps: 3,
    tokens: 90,
    evalMetaDigest: null,
    accuracy: { answered: 1, satisfied: 1, cannotAnswer: 0, rate: 1 },
    source: 'self-reported',
  })
  assert.deepEqual(view.head.evalB, { steps: null, tokens: null, evalMetaDigest: null, accuracy: null, source: null })
  const byId = Object.fromEntries(view.deltas.map((d) => [d.candidateId, d]))
  // 六证据态：链序透出；缺标注如实空数组；候选缺席侧不落键（null=缺省）
  assert.deepEqual(byId.C1.evidenceStatesA, ['computed'])
  assert.deepEqual(byId.C1.evidenceStatesB, ['computed', 'modeled'])
  assert.deepEqual(byId.C2.evidenceStatesA, [])
  assert.ok(!('evidenceStatesB' in byId.C2), '缺席侧不落键（report 投影同口径）')
  // 引用表覆盖新槽位（绑定面可用）
  for (const ref of [
    'head.evalA.steps', 'head.evalA.tokens', 'head.evalA.evalMetaDigest', 'head.evalA.accuracy', 'head.evalA.source',
    'head.evalB.steps', 'deltas[].evidenceStatesA[]', 'deltas[].evidenceStatesB[]',
  ]) {
    assert.ok(isDiffFieldRef(ref), ref)
  }
})

test('buildRunDiffView：双侧空候选 run 对比——不崩溃，摘要全零、maxAbsDelta 为 null', () => {
  const a = recordOf('run-empty-a', [], { auditPassed: true })
  const b = recordOf('run-empty-b', [], { auditPassed: true })
  const view = buildRunDiffView(a, b)
  assert.equal(view.deltas.length, 0)
  assert.equal(view.summary.deltaCount, 0)
  assert.equal(view.summary.addedCount, 0)
  assert.equal(view.summary.removedCount, 0)
  assert.equal(view.summary.maxAbsDelta, null)
  assert.equal(view.head.sameDataset, true)
})

test('DIFF_FIELD_REFS 引用表：折叠与校验', () => {
  assert.ok(isDiffFieldRef('deltas[].riskScoreDelta'))
  assert.ok(isDiffFieldRef('deltas[2].riskScoreDelta'))
  assert.ok(isDiffFieldRef('head.runIdA'))
  assert.ok(!isDiffFieldRef('deltas[].secret'))
  assert.ok(!isDiffFieldRef(''))
  // 闭包：每条引用折叠后都在表内
  for (const ref of DIFF_FIELD_REFS) {
    assert.ok(isDiffFieldRef(ref), ref)
  }
})
