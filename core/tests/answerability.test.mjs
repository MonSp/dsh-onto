/** 答前可答性判定验收（吸收清单 P0-1）：coverage 三轴 + 阈值语义 + runScenario 准入闸。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkAnswerable, runScenario, ScenarioRunError, derivePackage } from '../dist/index.js'
import { minimalPkg, mkWorkspaceWithPkg, rmWorkspace } from './helpers.mjs'

function datasetWithF1(extra = {}) {
  return {
    objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'x', a2: 'x' } }],
    relations: [],
    behaviors: [],
    candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.5 }, tags: [] }],
    ...extra,
  }
}

test('checkAnswerable：输入齐 + 特征有值 → 全覆盖可答', () => {
  const pkg = minimalPkg()
  const r = checkAnswerable(pkg, 'SCN-TST-1', { dataset: datasetWithF1(), inputs: { p1: '客户甲' } })
  assert.equal(r.answerable, true)
  assert.equal(r.coverage, 1)
  assert.equal(r.checked, 2) // 必填输入 p1 + 特征 f1
  assert.equal(r.gaps.length, 0)
  assert.deepEqual(r.requiredInputs, ['p1'])
})

test('checkAnswerable：特征无声明来源且数据无值 → clarify 缺口，不可答', () => {
  const pkg = minimalPkg()
  const ds = datasetWithF1({ candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }] })
  const r = checkAnswerable(pkg, 'SCN-TST-1', { dataset: ds, inputs: { p1: 'x' } })
  assert.equal(r.answerable, false)
  assert.equal(r.gaps.length, 1)
  assert.equal(r.gaps[0].kind, 'feature')
  assert.equal(r.gaps[0].name, 'f1')
  assert.equal(r.gaps[0].suggestedAction, 'clarify')
})

test('checkAnswerable：featureSources 声明在而数据无实例 → feature+object 双缺口，query-objects', () => {
  const pkg = minimalPkg({
    scoreRules: [
      {
        id: 'RULE-TST-S1',
        name: '规则一',
        weight: 1,
        expression: 'min(1, f1)',
        threshold: 0.5,
        featureSources: { f1: 'OBJ-TST-A' },
      },
    ],
  })
  const ds = {
    objects: [{ id: 'b1', type: 'OBJ-TST-B', attrs: {} }],
    relations: [],
    behaviors: [],
    candidates: [{ candidateId: 'c1', objectRef: 'b1', features: {}, tags: [] }],
  }
  const r = checkAnswerable(pkg, 'SCN-TST-1', { dataset: ds })
  assert.equal(r.answerable, false)
  const kinds = r.gaps.map((g) => `${g.kind}:${g.name}:${g.suggestedAction}`).sort()
  assert.deepEqual(kinds, ['feature:f1:query-objects', 'object:OBJ-TST-A:query-objects'])
})

test('checkAnswerable：必填输入缺失 → input 缺口 clarify；未传 inputs 不计该轴', () => {
  const pkg = minimalPkg()
  const missing = checkAnswerable(pkg, 'SCN-TST-1', { dataset: datasetWithF1(), inputs: {} })
  assert.equal(missing.answerable, false)
  assert.deepEqual(missing.gaps.map((g) => `${g.kind}:${g.name}`), ['input:p1'])
  // 不传 inputs → 输入轴不计 coverage（只回显 requiredInputs 供反问预填）
  const noInputs = checkAnswerable(pkg, 'SCN-TST-1', { dataset: datasetWithF1() })
  assert.equal(noInputs.answerable, true)
  assert.deepEqual(noInputs.requiredInputs, ['p1'])
  assert.equal(noInputs.checked, 1)
})

test('checkAnswerable：阈值语义——coverage 达阈可答，低于阈值先反问', () => {
  const pkg = minimalPkg()
  const ds = datasetWithF1({ candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }] })
  // 输入满足 + 特征缺口 → coverage 0.5
  const r = checkAnswerable(pkg, 'SCN-TST-1', { dataset: ds, inputs: { p1: 'x' }, threshold: 0.5 })
  assert.equal(r.coverage, 0.5)
  assert.equal(r.answerable, true)
  const strict = checkAnswerable(pkg, 'SCN-TST-1', { dataset: ds, inputs: { p1: 'x' }, threshold: 0.6 })
  assert.equal(strict.answerable, false)
})

test('checkAnswerable：场景不存在 → scenario 缺口 switch-scenario', () => {
  const r = checkAnswerable(minimalPkg(), 'SCN-TST-NOPE')
  assert.equal(r.answerable, false)
  assert.deepEqual(r.gaps.map((g) => `${g.kind}:${g.suggestedAction}`), ['scenario:switch-scenario'])
})

test('checkAnswerable：featureRecipes 配方——缺 behaviors 数据 → query-objects，有则覆盖', () => {
  const pkg = minimalPkg({ featureRecipes: [{ name: 'f1', kind: 'count', source: 'behaviors' }] })
  const noBhv = checkAnswerable(pkg, 'SCN-TST-1', {
    dataset: datasetWithF1({ candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }] }),
  })
  assert.equal(noBhv.answerable, false)
  assert.equal(noBhv.gaps[0].suggestedAction, 'query-objects')
  const withBhv = checkAnswerable(pkg, 'SCN-TST-1', {
    dataset: datasetWithF1({
      candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }],
      behaviors: [{ id: 'e1', type: 'BHV-TST-X', anchorRef: 'a1', objectRef: 'a1', occurredAt: '2026-01-01T00:00:00Z' }],
    }),
  })
  assert.equal(withBhv.answerable, true)
})

test('checkAnswerable：ratio 配方递归核验分子/分母可算性（审查整改，不虚高 coverage）', () => {
  const pkg = minimalPkg({
    featureRecipes: [
      { name: 'f1', kind: 'ratio', num: 'f2', den: 'f3' },
      { name: 'f2', kind: 'count', source: 'behaviors' },
      { name: 'f3', kind: 'count', source: 'behaviors' },
    ],
  })
  // 缺 behaviors → 分子/分母不可算 → f1 缺口（此前无条件 satisfied 虚高）
  const noBhv = checkAnswerable(pkg, 'SCN-TST-1', {
    dataset: datasetWithF1({ candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }] }),
  })
  assert.equal(noBhv.answerable, false)
  assert.equal(noBhv.checked, 1, '分子/分母递归核验不另计 checked（不重复扣分）')
  assert.deepEqual(noBhv.gaps.map((g) => `${g.name}:${g.suggestedAction}`), ['f1:query-objects'])
  assert.match(noBhv.gaps[0].detail, /ratio/)
  // 有 behaviors → 分子/分母可算 → 覆盖
  const withBhv = checkAnswerable(pkg, 'SCN-TST-1', {
    dataset: datasetWithF1({
      candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }],
      behaviors: [{ id: 'e1', type: 'BHV-TST-X', anchorRef: 'a1', objectRef: 'a1', occurredAt: '2026-01-01T00:00:00Z' }],
    }),
  })
  assert.equal(withBhv.answerable, true)
  // num/den 循环依赖 → fail-closed（clarify）
  const cyclic = minimalPkg({ featureRecipes: [{ name: 'f1', kind: 'ratio', num: 'f1', den: 'f1' }] })
  const r = checkAnswerable(cyclic, 'SCN-TST-1', {
    dataset: datasetWithF1({ candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }] }),
  })
  assert.equal(r.answerable, false)
  assert.match(r.gaps[0].detail, /循环依赖/)
  assert.equal(r.gaps[0].suggestedAction, 'clarify')
})

test('checkAnswerable：scoreRefs 收窄——圈外规则引用的特征不计 coverage', () => {
  const pkg = minimalPkg({
    scoreRules: [
      { id: 'RULE-TST-S1', name: '规则一', weight: 0.5, expression: 'min(1, f1)' },
      { id: 'RULE-TST-S2', name: '规则二', weight: 0.5, expression: 'min(1, f2)' },
    ],
    scenarios: [
      { ...minimalPkg().scenarios[0], scoreRefs: ['RULE-TST-S1'] },
    ],
  })
  const r = checkAnswerable(pkg, 'SCN-TST-1', {
    dataset: datasetWithF1({ candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.5 }, tags: [] }] }),
  })
  // f1 覆盖即可——f2 在收窄圈外，不得拖累 coverage
  assert.equal(r.answerable, true)
  assert.equal(r.checked, 1)
})

test('runScenario 准入闸：opts.answerability 给出 → 缺数抛 NEEDS_CLARIFICATION，不进 pipeline', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const poor = datasetWithF1({ candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }] })
    assert.throws(
      () => runScenario(dir, 'SCN-TST-1', poor, { answerability: {} }),
      (e) => e instanceof ScenarioRunError && e.code === 'NEEDS_CLARIFICATION',
    )
    // 数据齐备 → 过闸正常执行
    const result = runScenario(dir, 'SCN-TST-1', datasetWithF1(), { answerability: {} })
    assert.equal(result.humanReviewRequired, true)
    // 缺省不判定（现状行为不变）：同一缺数数据照常跑出降级结果
    const legacy = runScenario(dir, 'SCN-TST-1', poor)
    assert.equal(legacy.humanReviewRequired, true)
  } finally {
    rmWorkspace(root)
  }
})
