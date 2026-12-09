/** 答前可答性判定验收（吸收清单 P0-1）：coverage 三轴 + 阈值语义 + runScenario 准入闸。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkAnswerable, checkReadiness, runScenario, ScenarioRunError, PackageStoreError, derivePackage } from '../dist/index.js'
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

test('checkAnswerable：同名特征跨圈声明——圈外规则声明不混入（收窄整改回归）', () => {
  // 圈内 S1 声明 f1:OBJ-TST-A，圈外 S2 为同名 f1 再声明 f1:OBJ-TST-B——收窄语义下圈外声明不得参与判定
  const pkg = minimalPkg({
    scoreRules: [
      { id: 'RULE-TST-S1', name: '规则一', weight: 0.5, expression: 'min(1, f1)', featureSources: { f1: 'OBJ-TST-A' } },
      { id: 'RULE-TST-S2', name: '规则二', weight: 0.5, expression: 'min(1, f1)', featureSources: { f1: 'OBJ-TST-B' } },
    ],
    scenarios: [{ ...minimalPkg().scenarios[0], scoreRefs: ['RULE-TST-S1'] }],
  })
  const ds = {
    objects: [{ id: 'b1', type: 'OBJ-TST-B', attrs: {} }],
    relations: [],
    behaviors: [],
    candidates: [{ candidateId: 'c1', objectRef: 'b1', features: {}, tags: [] }],
  }
  const r = checkAnswerable(pkg, 'SCN-TST-1', { dataset: ds })
  // feature 轴不得因圈外 OBJ-TST-B 有实例虚高；object 轴不得混入圈外目标（checked 只计 f1 + OBJ-TST-A）
  assert.equal(r.answerable, false)
  assert.equal(r.checked, 2)
  assert.deepEqual(
    r.gaps.map((g) => `${g.kind}:${g.name}:${g.suggestedAction}`).sort(),
    ['feature:f1:query-objects', 'object:OBJ-TST-A:query-objects'],
  )
})

test('checkAnswerable：count/sum/since 可算性对齐 deriveFeatures SKIP 条件（审查整改，不虚高）', () => {
  // 形制面：count 缺 source / sum 缺 attr / since 缺 attr → derive 侧 SKIP，有数据也不得虚高
  const shape = minimalPkg({
    scoreRules: [
      { id: 'RULE-TST-S1', name: '规则一', weight: 0.4, expression: 'min(1, f1)' },
      { id: 'RULE-TST-S2', name: '规则二', weight: 0.3, expression: 'min(1, f2)' },
      { id: 'RULE-TST-S3', name: '规则三', weight: 0.3, expression: 'min(1, f3)' },
    ],
    featureRecipes: [
      { name: 'f1', kind: 'count' },
      { name: 'f2', kind: 'sum', source: 'behaviors' },
      { name: 'f3', kind: 'since' },
    ],
  })
  const withBhv = datasetWithF1({
    candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }],
    behaviors: [{ id: 'e1', type: 'BHV-TST-X', anchorRef: 'a1', objectRef: 'a1', occurredAt: '2026-01-01T00:00:00Z' }],
  })
  const shapeR = checkAnswerable(shape, 'SCN-TST-1', { dataset: withBhv })
  assert.equal(shapeR.answerable, false)
  assert.deepEqual(
    shapeR.gaps.map((g) => `${g.name}:${g.suggestedAction}`).sort(),
    ['f1:clarify', 'f2:clarify', 'f3:clarify'],
  )
  // 数据面：sum 的 attr 在匹配行为事件上缺失/非数值 → query-objects（derive 侧 fail-closed SKIP）
  const sumPkg = minimalPkg({
    scoreRules: [{ id: 'RULE-TST-S1', name: '规则一', weight: 1, expression: 'min(1, f1)' }],
    featureRecipes: [{ name: 'f1', kind: 'sum', source: 'behaviors', attr: 'amt' }],
  })
  const sumDs = (amt) => datasetWithF1({
    candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }],
    behaviors: [{ id: 'e1', type: 'BHV-TST-X', anchorRef: 'a1', objectRef: 'a1', occurredAt: '2026-01-01T00:00:00Z', attrs: { amt } }],
  })
  const badSum = checkAnswerable(sumPkg, 'SCN-TST-1', { dataset: sumDs('x') })
  assert.equal(badSum.answerable, false)
  assert.deepEqual(badSum.gaps.map((g) => `${g.name}:${g.suggestedAction}`), ['f1:query-objects'])
  assert.match(badSum.gaps[0].detail, /amt/)
  assert.equal(checkAnswerable(sumPkg, 'SCN-TST-1', { dataset: sumDs(3) }).answerable, true)
  // 数据面：since 的 attr 不可解析日期 → query-objects（derive 侧坏日期 SKIP）
  const sincePkg = minimalPkg({
    scoreRules: [{ id: 'RULE-TST-S1', name: '规则一', weight: 1, expression: 'min(1, f1)' }],
    featureRecipes: [{ name: 'f1', kind: 'since', attr: 'lastAt' }],
  })
  const sinceDs = (v) => datasetWithF1({
    candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }],
    objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'x', a2: 'x', lastAt: v } }],
  })
  const badDate = checkAnswerable(sincePkg, 'SCN-TST-1', { dataset: sinceDs('not-a-date') })
  assert.deepEqual(badDate.gaps.map((g) => `${g.name}:${g.suggestedAction}`), ['f1:query-objects'])
  assert.match(badDate.gaps[0].detail, /不可解析/)
  assert.equal(checkAnswerable(sincePkg, 'SCN-TST-1', { dataset: sinceDs('2026-01-01T00:00:00Z') }).answerable, true)
})

test('checkAnswerable：threshold 形制收 [0,1]（审查整改）——越界拒收不谎报可答', () => {
  const pkg = minimalPkg()
  for (const threshold of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => checkAnswerable(pkg, 'SCN-TST-1', { dataset: datasetWithF1(), threshold }),
      (e) => e instanceof PackageStoreError && e.code === 'INVALID_ARGS',
    )
  }
  // 边界 0/1 合法（阈值语义由调用方自选，不越界）
  assert.equal(checkAnswerable(pkg, 'SCN-TST-1', { dataset: datasetWithF1(), threshold: 0 }).answerable, true)
  assert.equal(checkAnswerable(pkg, 'SCN-TST-1', { dataset: datasetWithF1(), threshold: 1 }).answerable, true)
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

test('二轮深比：值级覆盖——具名常量 = 实例属性值/实例 ID 归一全等即覆盖（equality-only）', () => {
  const pkg = minimalPkg()
  const ds = {
    objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'Acme 仓库', a2: 'x' } }],
    relations: [],
    behaviors: [],
    candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.5 }, tags: [] }],
  }
  // 值级覆盖：大小写/空白归一后全等
  const hit = checkAnswerable(pkg, 'SCN-TST-1', {
    dataset: ds,
    inputs: { p1: '客户甲' },
    entities: ['acme  仓库', 'A1'],
  })
  assert.equal(hit.answerable, true, '属性值与实例 ID 都算值级覆盖')
  assert.equal(hit.uncoveredEntities, undefined, '全覆盖不落 uncoveredEntities')
  // 概念覆盖：类型名/ID 也是覆盖
  const concept = checkAnswerable(pkg, 'SCN-TST-1', {
    dataset: ds,
    inputs: { p1: '客户甲' },
    entities: ['OBJ-TST-A', '甲', 'f1'],
  })
  assert.equal(concept.answerable, true)
  // 未覆盖：既非概念也非值 → entity 缺口 + uncoveredEntities + 候选回显
  const miss = checkAnswerable(pkg, 'SCN-TST-1', {
    dataset: ds,
    inputs: { p1: '客户甲' },
    entities: ['Acme 仓库', '不存在实体'],
  })
  assert.equal(miss.answerable, false)
  assert.deepEqual(miss.uncoveredEntities, ['不存在实体'])
  const entityGap = miss.gaps.find((g) => g.kind === 'entity')
  assert.equal(entityGap.name, '不存在实体')
  assert.equal(entityGap.suggestedAction, 'clarify')
})

test('接线①：runScenario 准入闸实体轴——entities 值级覆盖计入 coverage，未覆盖实体拦下反问', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const ds = datasetWithF1({
      objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'Acme 仓库', a2: 'x' } }],
    })
    // 具名常量命中数据值/实例 ID（归一全等）→ 实体轴覆盖，过闸执行
    const result = runScenario(dir, 'SCN-TST-1', ds, { answerability: { entities: ['acme  仓库', 'A1'] } })
    assert.equal(result.humanReviewRequired, true)
    // 未覆盖实体 → NEEDS_CLARIFICATION 不进 pipeline（问题里的名字经工具/wire 到得了判定）
    assert.throws(
      () => runScenario(dir, 'SCN-TST-1', ds, { answerability: { entities: ['acme 仓库', '不存在实体'] } }),
      (e) => e instanceof ScenarioRunError && e.code === 'NEEDS_CLARIFICATION' && e.message.includes('不存在实体'),
    )
  } finally {
    rmWorkspace(root)
  }
})

test('二轮深比：候选清单回显——缺口带同维度近邻（bigram dice 降序、确定性）', () => {
  const pkg = minimalPkg()
  // 特征缺口：池内有 f1 近邻 → candidates 回显
  const r = checkAnswerable(pkg, 'SCN-TST-1', {
    dataset: datasetWithF1({ candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }] }),
  })
  const featGap = r.gaps.find((g) => g.kind === 'feature')
  assert.ok(featGap, '特征缺口在')
  assert.ok(featGap.candidates === undefined || Array.isArray(featGap.candidates))
  // 对象缺口候选：包内类型近邻
  const src = minimalPkg({
    scoreRules: [{ id: 'RULE-TST-S1', name: '规则一', weight: 1, expression: 'min(1, f1)', featureSources: { f1: 'OBJ-TST-AX' } }],
  })
  const r2 = checkAnswerable(src, 'SCN-TST-1', {
    dataset: datasetWithF1({ candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.5 }, tags: [] }] }),
  })
  const objGap = r2.gaps.find((g) => g.kind === 'object' && g.name === 'OBJ-TST-AX')
  assert.ok(objGap.candidates?.includes('OBJ-TST-A'), '未定义类型 OBJ-TST-AX 的近邻 OBJ-TST-A 回显')
  // 确定性：两次运行 candidates 一致
  const r3 = checkAnswerable(src, 'SCN-TST-1', {
    dataset: datasetWithF1({ candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.5 }, tags: [] }] }),
  })
  assert.deepEqual(r2.gaps, r3.gaps)
})

test('二轮深比：checkReadiness 三探针折叠——blockers 与 unverified 分列，unverified 不翻转 ready', () => {
  // 全 ok → ready
  const ok = checkReadiness({})
  assert.equal(ok.ready, true)
  assert.equal(ok.blockers.length, 0)
  assert.equal(ok.unverified.length, 0)
  // missing → blocker，不 ready
  const blocked = checkReadiness({ connector: 'missing', details: { connector: '连接器不可达' } })
  assert.equal(blocked.ready, false)
  assert.deepEqual(blocked.blockers.map((b) => b.name), ['connector'])
  assert.equal(blocked.blockers[0].detail, '连接器不可达')
  // unverified（权限不可见）→ 不拦、单列上墙
  const unver = checkReadiness({ data: 'unverified' })
  assert.equal(unver.ready, true, 'unverified 不翻转 ready（"带 unverified 仍可提问"）')
  assert.deepEqual(unver.unverified.map((u) => u.name), ['data'])
  // 混合：missing 拦、unverified 不拦
  const mixed = checkReadiness({ connector: 'missing', derive: 'unverified' })
  assert.equal(mixed.ready, false)
  assert.deepEqual(mixed.blockers.map((b) => b.name), ['connector'])
  assert.deepEqual(mixed.unverified.map((u) => u.name), ['derive'])
})
