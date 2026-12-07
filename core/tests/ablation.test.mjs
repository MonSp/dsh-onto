/** 消融评测验收（吸收清单 P0-2）：三轴内存消融 + RunRecord ablation 留痕 + 对比/出表透出。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildAblationTable,
  buildRunRecord,
  compareRunRecords,
  derivePackage,
  diffViewOf,
  isDiffFieldRef,
  runScenario,
} from '../dist/index.js'
import { minimalPkg, mkWorkspaceWithPkg, rmWorkspace } from './helpers.mjs'

function datasetFull(extra = {}) {
  return {
    objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'x', a2: 'x' } }],
    relations: [],
    behaviors: [
      { id: 'e1', type: 'BHV-TST-X', anchorRef: 'a1', objectRef: 'a1', occurredAt: '2026-01-01T00:00:00Z' },
    ],
    candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.5 }, tags: [] }],
    ...extra,
  }
}

test('P0-2 消融 skillRefs：空数组 = 无模板（叙述只剩证据链兜底），缺省 = 包内模板', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const base = runScenario(dir, 'SCN-TST-1', datasetFull())
    assert.ok(base.candidates[0].narrative.some((l) => l.includes('摘要：')), '基线叙述含模板行')
    const noSkills = runScenario(dir, 'SCN-TST-1', datasetFull(), { skillRefs: [] })
    assert.ok(!noSkills.candidates[0].narrative.some((l) => l.includes('摘要：')), '无模板消融不含模板行')
    assert.ok(!noSkills.candidates[0].narrative.some((l) => l.includes('候选 c1')), '无模板消融不含 steps 行')
    assert.ok(noSkills.candidates[0].narrative.some((l) => l.includes('f1')), '证据链兜底仍在')
    // 分数不受模板影响（模板只动叙述）
    assert.equal(noSkills.candidates[0].riskScore, base.candidates[0].riskScore)
  } finally {
    rmWorkspace(root)
  }
})

test('P0-2 消融 features/featureRecipes：false = 无投影派生；空配方 = 无窗口聚合', () => {
  const pkg = minimalPkg({
    featureRecipes: [{ name: 'f2', kind: 'count', source: 'behaviors' }],
    scenarios: [{ ...minimalPkg().scenarios[0], prep: { features: true } }],
  })
  const { dir, root } = mkWorkspaceWithPkg({
    featureRecipes: pkg.featureRecipes,
    scenarios: pkg.scenarios,
  })
  try {
    derivePackage(dir)
    // 基线：prep.features=true → 配方派生 f2
    const base = runScenario(dir, 'SCN-TST-1', datasetFull())
    assert.ok((base.prep?.derived ?? []).includes('f2'), '基线派生 f2')
    // 无特征窗口聚合：配方覆盖为空 → 不派生
    const noRecipes = runScenario(dir, 'SCN-TST-1', datasetFull(), { featureRecipes: [] })
    assert.ok(!(noRecipes.prep?.derived ?? []).includes('f2'), '空配方不派生')
    // 无特征：整个 prep 特征段不跑
    const noFeatures = runScenario(dir, 'SCN-TST-1', datasetFull(), { features: false })
    assert.equal(noFeatures.prep, undefined, 'features:false 不落 prep 摘要')
  } finally {
    rmWorkspace(root)
  }
})

test('P0-2 消融 ruleConfig：空规则面 = 无命中零分（不写包、不绕签发）', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const base = runScenario(dir, 'SCN-TST-1', datasetFull())
    assert.ok(base.candidates[0].hitRuleIds.includes('RULE-TST-S1'))
    const noRules = runScenario(dir, 'SCN-TST-1', datasetFull(), {
      ruleConfig: { scoring: [], exclusion: [] },
    })
    assert.equal(noRules.candidates[0].hitRuleIds.length, 0)
    assert.equal(noRules.candidates[0].riskScore, 0)
    assert.equal(noRules.humanReviewRequired, true)
  } finally {
    rmWorkspace(root)
  }
})

test('P0-2 RunRecord.ablation 留痕 + compareRunRecords/diffView 透出 + 字段引用表', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', datasetFull())
    const rec = (ablation) => buildRunRecord({
      package: { name: 'test-pkg', version: '1.0.0' },
      dataset: datasetFull(),
      result: { ...result, runId: ablation === undefined ? 'run-base00001' : `run-${ablation.variant.slice(0, 7).padEnd(8, '0')}` },
      redlines: [],
      ...(ablation === undefined ? {} : { ablation }),
    })
    const baseline = rec(undefined)
    const variant = rec({ axis: 'skills', variant: 'no-skills' })
    assert.equal(baseline.ablation, undefined, '基线不落键')
    assert.deepEqual(variant.ablation, { axis: 'skills', variant: 'no-skills' })
    // 对比透出（缺省侧不落键 = 基线）
    const diff = compareRunRecords(baseline, variant)
    assert.equal(diff.ablationA, undefined)
    assert.deepEqual(diff.ablationB, { axis: 'skills', variant: 'no-skills' })
    const view = diffViewOf(diff)
    assert.equal(view.head.ablationA, undefined)
    assert.deepEqual(view.head.ablationB, { axis: 'skills', variant: 'no-skills' })
    assert.ok(isDiffFieldRef('head.ablationA.axis'))
    assert.ok(isDiffFieldRef('head.ablationB.variant'))
    // 消融表（多 run 投影）：run 派生指标按传入顺序出表
    const table = buildAblationTable([baseline, variant])
    assert.equal(table.length, 2)
    assert.deepEqual(
      { axis: table[0].axis, variant: table[0].variant },
      { axis: 'baseline', variant: 'baseline' },
    )
    assert.deepEqual(
      { axis: table[1].axis, variant: table[1].variant },
      { axis: 'skills', variant: 'no-skills' },
    )
    assert.equal(table[0].candidateCount, 1)
    assert.equal(table[0].hitRuleCount, 1)
    assert.equal(table[0].auditPassed, true)
  } finally {
    rmWorkspace(root)
  }
})
