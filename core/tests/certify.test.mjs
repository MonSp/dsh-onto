/** 元素级认证验收（吸收清单 P0-3）：人工盖章 / 编辑即失效 / 签发门禁 / 草稿显式声明。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  assertIssueReady,
  buildQualityReport,
  certificationRegimeActive,
  certificationStatusOf,
  certifyElement,
  derivePackage,
  elementDigest,
  loadPackage,
  runScenario,
  savePackage,
  ScenarioRunError,
  PackageStoreError,
} from '../dist/index.js'
import { minimalPkg, mkWorkspaceWithPkg, rmWorkspace } from './helpers.mjs'

function datasetFull() {
  return {
    objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'x', a2: 'x' } }],
    relations: [],
    behaviors: [],
    candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.5 }, tags: [] }],
  }
}

test('P0-3 certifyElement：digest 绑定内容；认证人非人工拒（认定在人工）', () => {
  const rule = minimalPkg().scoreRules[0]
  const certified = certifyElement(rule, '张专家', { at: '2026-12-04T00:00:00.000Z', note: '复核通过' })
  assert.equal(certified.certification.by, '张专家')
  assert.equal(certified.certification.digest, elementDigest(rule))
  assert.equal(certificationStatusOf(certified), 'certified')
  assert.equal(certificationStatusOf(rule), 'none')
  assert.throws(() => certifyElement(rule, 'llm'), (e) => e instanceof PackageStoreError && e.code === 'CERT_BY_AGENT')
  assert.throws(() => certifyElement(rule, '  '), (e) => e instanceof PackageStoreError && e.code === 'CERT_BY_AGENT')
})

test('P0-3 编辑即失效：digest 不符 → stale（视同草稿）', () => {
  const certified = certifyElement(minimalPkg().scoreRules[0], '张专家')
  const edited = { ...certified, weight: 0.9 }
  assert.equal(certificationStatusOf(edited), 'stale')
})

test('P0-3 validate：CERT_BY_AGENT 升 error；CERT_STALE 上墙 warn', () => {
  const forged = {
    ...minimalPkg().scoreRules[0],
    certification: { by: 'agent', at: '2026-12-04T00:00:00.000Z', digest: 'x' },
  }
  const forgedReport = buildQualityReportFromPkg({
    scoreRules: [forged],
  })
  assert.ok(forgedReport.errors.some((e) => e.code === 'CERT_BY_AGENT'))
  const stale = { ...certifyElement(minimalPkg().scoreRules[0], '张专家'), weight: 0.9 }
  const staleReport = buildQualityReportFromPkg({ scoreRules: [stale] })
  assert.ok(staleReport.warnings.some((w) => w.code === 'CERT_STALE'))
  assert.ok(!staleReport.errors.some((e) => e.code === 'CERT_BY_AGENT'))
})

test('P0-3 签发门禁：认证制度启用 → 打分规则须全部认证；旧包沿用现状门槛', () => {
  // 两规则只认证一条 → ISSUE_GATE_CERT
  const twoRules = {
    scoreRules: [
      { id: 'RULE-TST-S1', name: '规则一', weight: 0.5, expression: 'min(1, f1)' },
      { id: 'RULE-TST-S2', name: '规则二', weight: 0.5, expression: 'min(1, f1)' },
    ],
    exclusionRules: [],
    skillTemplates: [
      { id: 'SKL-TST-N', name: '叙述', weights: { 'RULE-TST-S1': 0.5, 'RULE-TST-S2': 0.5 }, steps: ['候选 {candidateId}'] },
    ],
  }
  const { dir, root } = mkWorkspaceWithPkg(twoRules)
  try {
    const pkg = loadPackage(dir)
    pkg.scoreRules[0] = certifyElement(pkg.scoreRules[0], '张专家')
    savePackage(dir, pkg)
    derivePackage(dir)
    assert.equal(certificationRegimeActive(pkg), true)
    assert.throws(
      () => assertIssueReady(dir),
      (e) => e instanceof PackageStoreError && e.code === 'ISSUE_GATE_CERT',
    )
    // 全部认证 → 过闸
    pkg.scoreRules[1] = certifyElement(pkg.scoreRules[1], '张专家')
    savePackage(dir, pkg)
    derivePackage(dir)
    assert.doesNotThrow(() => assertIssueReady(dir))
  } finally {
    rmWorkspace(root)
  }
})

test('P0-3 草稿元素参与运行须显式声明（allowDraftElements），清单随结果上墙', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    // 只盖章打分规则 → 排除规则/模板/对象仍是草稿（认证制度启用，对象同口径消费）
    const pkg = loadPackage(dir)
    pkg.scoreRules[0] = certifyElement(pkg.scoreRules[0], '张专家')
    savePackage(dir, pkg)
    derivePackage(dir)
    assert.throws(
      () => runScenario(dir, 'SCN-TST-1', datasetFull()),
      (e) => e instanceof ScenarioRunError && e.code === 'DRAFT_ELEMENTS',
    )
    const result = runScenario(dir, 'SCN-TST-1', datasetFull(), { allowDraftElements: true })
    assert.equal(result.humanReviewRequired, true)
    assert.deepEqual(result.draftElements, ['OBJ-TST-A', 'OBJ-TST-B', 'RULE-TST-E1', 'SKL-TST-N'])
  } finally {
    rmWorkspace(root)
  }
})

test('P0-3 旧包（无认证位）零回归：不设声明闸、不落 draftElements', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', datasetFull())
    assert.equal(result.draftElements, undefined)
  } finally {
    rmWorkspace(root)
  }
})

test('P0-3 草稿闸与装配同口径：人审屏障跳过步的模板不参与运行，不误触 DRAFT_ELEMENTS（审查整改）', () => {
  // SKILL_RUN 落在 HUMAN_REVIEW 屏障之后 → 不参与叙述装配，也不得圈定进草稿闸
  const scenarios = [
    {
      ...minimalPkg().scenarios[0],
      pipeline: [
        { stepId: 's1', stepType: 'DATA_INGEST' },
        { stepId: 's3', stepType: 'RULE_EVALUATE', order: 'before-scoring' },
        { stepId: 's4', stepType: 'RULE_EVALUATE' },
        { stepId: 's7', stepType: 'HUMAN_REVIEW' },
        { stepId: 's5', stepType: 'SKILL_RUN', skillRefs: ['SKL-TST-N'] },
        { stepId: 's6', stepType: 'AUDIT_CHECK' },
      ],
    },
  ]
  const { dir, root } = mkWorkspaceWithPkg({ scenarios })
  try {
    // 认证制度启用：两条规则都盖章——对象仍是草稿须声明；屏障后模板 SKL-TST-N 不参与运行
    const pkg = loadPackage(dir)
    pkg.scoreRules[0] = certifyElement(pkg.scoreRules[0], '张专家')
    pkg.exclusionRules[0] = certifyElement(pkg.exclusionRules[0], '张专家')
    savePackage(dir, pkg)
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', datasetFull(), { allowDraftElements: true })
    assert.deepEqual(result.draftElements, ['OBJ-TST-A', 'OBJ-TST-B'], '对象草稿如实上墙')
    assert.ok(!result.draftElements.includes('SKL-TST-N'), '屏障跳过步的草稿模板不参与运行，不列入草稿面')
    assert.ok(!result.candidates[0].narrative.some((l) => l.includes('摘要：')), '跳过步模板未装配')
  } finally {
    rmWorkspace(root)
  }
})

/** 用覆盖件组包落盘出质量报告（不碰签发状态机）。 */
function buildQualityReportFromPkg(overrides) {
  const { dir, root } = mkWorkspaceWithPkg(overrides)
  try {
    const report = buildQualityReport(dir)
    return report
  } finally {
    rmWorkspace(root)
  }
}
