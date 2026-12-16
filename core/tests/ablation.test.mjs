/** 消融评测验收（吸收清单 P0-2）：三轴内存消融 + RunRecord ablation 留痕 + 对比/出表透出。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  buildAblationTable,
  buildRunRecord,
  compareRunRecords,
  derivePackage,
  diffViewOf,
  goldenDigest,
  isDiffFieldRef,
  judgeAnswer,
  judgeRun,
  listEvalLedger,
  listGoldenAccess,
  loadRunRecord,
  readGolden,
  reportEvalMetrics,
  runScenario,
  saveGolden,
  saveRunRecord,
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

test('二轮深比：消融表步数/token/评测元数据 digest 列（BKN 口径）——缺省 null 不补 0', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', datasetFull())
    // 非评测运行：三列 null（缺席侧不补 0）
    const base = buildRunRecord({ package: { name: 'test-pkg', version: '1.0.0' }, dataset: datasetFull(), result, redlines: [] })
    const [baseRow] = buildAblationTable([base])
    assert.equal(baseRow.steps, null)
    assert.equal(baseRow.tokens, null)
    assert.equal(baseRow.evalMetaDigest, null)
    // 评测运行：steps + token 计法 (prompt − cached) + completion + meta digest
    const evaluated = buildRunRecord({
      package: { name: 'test-pkg', version: '1.0.0' },
      dataset: datasetFull(),
      result,
      redlines: [],
      eval: {
        metrics: { steps: 3, promptTokens: 1000, cachedTokens: 400, completionTokens: 250 },
        meta: { model: 'm1', environment: 'test', datasetSha256: 'abc', evaluatorVersion: '1.6.10' },
      },
    })
    const [evalRow] = buildAblationTable([evaluated])
    assert.equal(evalRow.steps, 3)
    assert.equal(evalRow.tokens, 850, 'token 计法 (1000 − 400) + 250')
    assert.equal(typeof evalRow.evalMetaDigest, 'string')
    assert.equal(evalRow.evalMetaDigest.length, 64)
    // 零回归：无 eval 的旧 RunRecord 形制不变（eval 键不落）
    assert.equal('eval' in base, false)
  } finally {
    rmWorkspace(root)
  }
})

test('二轮深比：answer-judge 判定词 exists/not_exists/same_record——缺数非错答（cannot_answer 不记错）', () => {
  // exists：有记录 → answered+satisfied；无记录 → answered+unsatisfied
  const gExists = { goldenId: 'g1', expectation: 'exists' }
  assert.equal(judgeAnswer(gExists, { records: [{ id: 'r1' }] }).satisfied, true)
  const missExists = judgeAnswer(gExists, { records: [] })
  assert.equal(missExists.verdict, 'answered')
  assert.equal(missExists.satisfied, false)
  // not_exists
  const gNot = { goldenId: 'g2', expectation: 'not_exists' }
  assert.equal(judgeAnswer(gNot, { records: [] }).satisfied, true)
  assert.equal(judgeAnswer(gNot, { records: [{ id: 'r1' }] }).satisfied, false)
  // same_record：逐键 canonicalJson 全等
  const gSame = { goldenId: 'g3', expectation: 'same_record', expected: { candidateId: 'c1', ruleId: 'RULE-TST-S1' } }
  assert.equal(judgeAnswer(gSame, { records: [{ candidateId: 'c1', ruleId: 'RULE-TST-S1', extra: 1 }] }).satisfied, true)
  assert.equal(judgeAnswer(gSame, { records: [{ candidateId: 'c1', ruleId: 'OTHER' }] }).satisfied, false)
  // 缺数非错答：missing 非空 → cannot_answer + satisfied=null（不记错答）
  const cant = judgeAnswer(gExists, { records: [], missing: ['OBJ-TST-A.b1'] })
  assert.equal(cant.verdict, 'cannot_answer')
  assert.equal(cant.satisfied, null)
  assert.match(cant.reason, /缺数非错答/)
  assert.equal(cant.humanReviewRequired, true)
})

test('二轮深比修复：same_record 缺键 ≠ null（canonicalJson 归一陷阱）+ 空 expected fail-loud', () => {
  // 缺键记录不得命中 expected 值为 null 的键（canonicalJson 把 undefined/null 都归一 'null'，
  // 只比序列化值会把缺键误配成命中——缺数冒充命中）
  const gNull = { goldenId: 'g4', expectation: 'same_record', expected: { k: null } }
  assert.equal(judgeAnswer(gNull, { records: [{ other: 1 }] }).satisfied, false, '缺 k 键的记录不得误判命中')
  assert.equal(judgeAnswer(gNull, { records: [{ k: null }] }).satisfied, true, '键在且值为 null 才算命中')
  assert.equal(judgeAnswer(gNull, { records: [{ k: undefined }] }).satisfied, false, '显式 undefined 同为缺键')
  // 空 expected 不可判定 → INVALID_ARGS fail-loud（不静默记 unsatisfied 冒充判分）
  assert.throws(
    () => judgeAnswer({ goldenId: 'g5', expectation: 'same_record' }, { records: [] }),
    (e) => e.code === 'INVALID_ARGS',
  )
  assert.throws(
    () => judgeAnswer({ goldenId: 'g6', expectation: 'same_record', expected: {} }, { records: [] }),
    (e) => e.code === 'INVALID_ARGS',
  )
  // 词表外 expectation 判端 fail-loud：不得静默直通 switch 产出 satisfied=undefined 的非法判定
  assert.throws(
    () => judgeAnswer({ goldenId: 'g7', expectation: 'bogus' }, { records: [] }),
    (e) => e.code === 'INVALID_ARGS',
  )
})

test('二轮深比：金标带外 + 读取留痕（gold_access_audit 最小版）', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'dsh-golden-'))
  try {
    const golden = { goldenId: 'g-aml-1', expectation: 'same_record', expected: { candidateId: 'c1' } }
    const locator = saveGolden(root, golden)
    assert.equal(locator, 'evals/golden/g-aml-1.json')
    // 读取即留痕：两次读 → 两条访问记录（append-only）
    const first = readGolden(root, 'g-aml-1', { by: '张专家', purpose: '评测基线' })
    assert.equal(first.golden.expectation, 'same_record')
    assert.equal(first.access.by, '张专家')
    assert.equal(first.access.sha256.length, 64)
    readGolden(root, 'g-aml-1', { by: '李专家' })
    const log = listGoldenAccess(root)
    assert.equal(log.length, 2)
    assert.deepEqual(log.map((l) => l.by), ['张专家', '李专家'])
    // 审计时间戳系统生成（不接受调用方回填——可回填的 at 使读取审计可被伪造）
    for (const l of log) {
      assert.ok(Math.abs(Date.parse(l.at) - Date.now()) < 60000, `at 须为系统生成的当前时间: ${l.at}`)
    }
    // 不存在的金标 → NOT_FOUND；非法 ID 拒收
    assert.throws(() => readGolden(root, 'nope', { by: 'x' }), (e) => e.code === 'NOT_FOUND')
    assert.throws(() => saveGolden(root, { goldenId: '../evil', expectation: 'exists' }), (e) => e.code === 'INVALID_ARGS')
    // 写边界校验：判定词表外拒收；same_record 空 expected 拒收（不可判定不得入库）
    assert.throws(() => saveGolden(root, { goldenId: 'g-bad', expectation: 'bogus' }), (e) => e.code === 'INVALID_ARGS')
    assert.throws(() => saveGolden(root, { goldenId: 'g-bad', expectation: 'same_record' }), (e) => e.code === 'INVALID_ARGS')
    assert.throws(() => saveGolden(root, { goldenId: 'g-bad', expectation: 'same_record', expected: {} }), (e) => e.code === 'INVALID_ARGS')
    // 读边界同校验（双端 fail-loud）：手改出词表外金标 → readGolden 拒收，不得带病进 judge
    writeFileSync(join(root, 'evals', 'golden', 'g-hand.json'), JSON.stringify({ goldenId: 'g-hand', expectation: 'bogus' }), 'utf8')
    assert.throws(() => readGolden(root, 'g-hand', { by: 'x' }), (e) => e.code === 'INVALID_ARGS')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('数字链路：reportEvalMetrics 后报台账 → 消融表 steps/token 出真数（字段级合并；in-band 优先）', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', datasetFull())
    const recOf = (runId, evalAtt) => buildRunRecord({
      package: { name: 'test-pkg', version: '1.0.0' },
      dataset: datasetFull(),
      result: { ...result, runId },
      redlines: [],
      ...(evalAtt === undefined ? {} : { eval: evalAtt }),
    })
    saveRunRecord(root, recOf('run-eval00001'))
    // 未自报：三列 null（不补 0 不虚构）
    const before = buildAblationTable([loadRunRecord(root, 'run-eval00001')], listEvalLedger(root))
    assert.equal(before[0].steps, null)
    assert.equal(before[0].tokens, null)
    assert.equal(before[0].accuracy, null)
    // 后报：token 与步数分两次报 → 字段级合并，不互相抹掉
    reportEvalMetrics(root, 'run-eval00001', { promptTokens: 1000, cachedTokens: 400, completionTokens: 250 }, { model: 'm1' })
    reportEvalMetrics(root, 'run-eval00001', { steps: 3 })
    const table = buildAblationTable([loadRunRecord(root, 'run-eval00001')], listEvalLedger(root))
    assert.equal(table[0].steps, 3)
    assert.equal(table[0].tokens, 850, '(1000 − 400) + 250')
    assert.equal(typeof table[0].evalMetaDigest, 'string')
    // in-band（RunRecord.eval）优先于台账后报
    saveRunRecord(root, recOf('run-eval00002', { metrics: { steps: 9 } }))
    reportEvalMetrics(root, 'run-eval00002', { steps: 100 })
    const t2 = buildAblationTable([loadRunRecord(root, 'run-eval00002')], listEvalLedger(root))
    assert.equal(t2[0].steps, 9, 'RunRecord.eval 优先')
    // 形制 fail-loud：悬空 runId / 空指标 / 负数拒收
    assert.throws(() => reportEvalMetrics(root, 'run-ghost0001', { steps: 1 }), (e) => e.code === 'NOT_FOUND')
    assert.throws(() => reportEvalMetrics(root, 'run-eval00001', {}), (e) => e.code === 'INVALID_ARGS')
    assert.throws(() => reportEvalMetrics(root, 'run-eval00001', { steps: -1 }), (e) => e.code === 'INVALID_ARGS')
    assert.throws(() => reportEvalMetrics(root, '../evil', { steps: 1 }), (e) => e.code === 'INVALID_ARGS')
    // 键白名单 + 值形制双端收口：表外键/非字符串 meta 值拒收
    assert.throws(() => reportEvalMetrics(root, 'run-eval00001', { bogus: 1 }), (e) => e.code === 'INVALID_ARGS')
    assert.throws(
      () => reportEvalMetrics(root, 'run-eval00001', { steps: 1 }, { model: '' }),
      (e) => e.code === 'INVALID_ARGS',
    )
    assert.throws(
      () => reportEvalMetrics(root, 'run-eval00001', { steps: 1 }, { bogus: 'x' }),
      (e) => e.code === 'INVALID_ARGS',
    )
    assert.throws(
      () => reportEvalMetrics(root, 'run-eval00001', { steps: 1 }, { model: 123 }),
      (e) => e.code === 'INVALID_ARGS',
    )
  } finally {
    rmWorkspace(root)
  }
})

test('防虚报对账：measured 不被自报覆盖；evalSource 出处随表透出；source 词表外拒收', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', datasetFull())
    saveRunRecord(root, buildRunRecord({
      package: { name: 'test-pkg', version: '1.0.0' },
      dataset: datasetFull(),
      result: { ...result, runId: 'run-eval00001' },
      redlines: [],
    }))
    // 实测先报、自报后报虚数——实测不被覆盖（同源后报覆盖；跨源低优先不覆盖）
    reportEvalMetrics(root, 'run-eval00001', { steps: 5 }, undefined, { source: 'measured' })
    reportEvalMetrics(root, 'run-eval00001', { steps: 999 })
    let table = buildAblationTable([loadRunRecord(root, 'run-eval00001')], listEvalLedger(root))
    assert.equal(table[0].steps, 5, '自报虚数不得覆盖实测值')
    assert.equal(table[0].evalSource, 'measured')
    // 高优先后到仍胜：实测报点晚于自报也照胜
    reportEvalMetrics(root, 'run-eval00001', { promptTokens: 100 })
    reportEvalMetrics(root, 'run-eval00001', { promptTokens: 500, cachedTokens: 100 }, undefined, { source: 'measured' })
    table = buildAblationTable([loadRunRecord(root, 'run-eval00001')], listEvalLedger(root))
    assert.equal(table[0].tokens, 400, '实测 (500 − 100) + 0 胜出自报 100')
    // 字段混合出处如实标 mixed（steps/promptTokens=实测、completionTokens=自报）
    reportEvalMetrics(root, 'run-eval00001', { completionTokens: 7 })
    table = buildAblationTable([loadRunRecord(root, 'run-eval00001')], listEvalLedger(root))
    assert.equal(table[0].evalSource, 'mixed')
    // source 词表外拒收
    assert.throws(
      () => reportEvalMetrics(root, 'run-eval00001', { steps: 1 }, undefined, { source: 'measured-x' }),
      (e) => e.code === 'INVALID_ARGS',
    )
  } finally {
    rmWorkspace(root)
  }
})

test('数字链路：judgeRun 金标判定留痕 → 消融表 accuracy 聚合（缺数非错答不进分母）', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', datasetFull())
    for (const runId of ['run-judge0001', 'run-judge0002']) {
      saveRunRecord(root, buildRunRecord({
        package: { name: 'test-pkg', version: '1.0.0' },
        dataset: datasetFull(),
        result: { ...result, runId },
        redlines: [],
      }))
    }
    saveGolden(root, { goldenId: 'g-exists', expectation: 'exists' })
    // run1 两判定：一中一不中 → answered=2 satisfied=1 rate=0.5
    const hit = judgeRun(root, { runId: 'run-judge0001', goldenId: 'g-exists', by: '评测员', observed: { records: [{ a: 1 }] } })
    assert.equal(hit.result.satisfied, true)
    judgeRun(root, { runId: 'run-judge0001', goldenId: 'g-exists', by: '评测员', observed: { records: [] } })
    // run2 缺数判定 → cannot_answer 不进分母
    const miss = judgeRun(root, { runId: 'run-judge0002', goldenId: 'g-exists', by: '评测员', observed: { records: [], missing: ['f1'] } })
    assert.equal(miss.result.verdict, 'cannot_answer')
    assert.equal(miss.result.satisfied, null)
    const table = buildAblationTable(
      [loadRunRecord(root, 'run-judge0001'), loadRunRecord(root, 'run-judge0002')],
      listEvalLedger(root),
    )
    assert.deepEqual(table[0].accuracy, { answered: 2, satisfied: 1, cannotAnswer: 0, rate: 0.5 })
    assert.deepEqual(table[1].accuracy, { answered: 0, satisfied: 0, cannotAnswer: 1, rate: null })
    // 判定留痕锚定金标版本 + 读取审计随行
    const judgments = listEvalLedger(root).filter((e) => e.kind === 'judgment')
    assert.equal(judgments.length, 3)
    assert.equal(judgments[0].goldenSha256.length, 64)
    assert.equal(judgments[0].result.humanReviewRequired, true)
    assert.equal(listGoldenAccess(root).length, 3)
  } finally {
    rmWorkspace(root)
  }
})

test('数字链路：金标改版重判不双计（accuracy 按现行版本聚合；旧版判定留痕在台账不进分母）', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', datasetFull())
    saveRunRecord(root, buildRunRecord({
      package: { name: 'test-pkg', version: '1.0.0' },
      dataset: datasetFull(),
      result: { ...result, runId: 'run-rev000001' },
      redlines: [],
    }))
    saveGolden(root, { goldenId: 'g-rev', expectation: 'exists' })
    judgeRun(root, { runId: 'run-rev000001', goldenId: 'g-rev', by: '评测员' })
    // 金标改版（同 id 新内容）→ 重判：v1 satisfied 旧版行不得与 v2 双计进同一 rate
    saveGolden(root, { goldenId: 'g-rev', expectation: 'not_exists' })
    judgeRun(root, { runId: 'run-rev000001', goldenId: 'g-rev', by: '评测员' })
    const table = buildAblationTable([loadRunRecord(root, 'run-rev000001')], listEvalLedger(root))
    assert.deepEqual(table[0].accuracy, { answered: 1, satisfied: 0, cannotAnswer: 0, rate: 0 })
    assert.equal(listEvalLedger(root).filter((e) => e.kind === 'judgment').length, 2, '改版两行判定留痕都在台账（审计可见）')
  } finally {
    rmWorkspace(root)
  }
})

test('数字链路：judgeRun requiredData 缺口推导（缺数非错答）+ 缺省记录投影 + fail-loud 边界', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', datasetFull())
    saveRunRecord(root, buildRunRecord({
      package: { name: 'test-pkg', version: '1.0.0' },
      dataset: datasetFull(),
      result: { ...result, runId: 'run-req000001' },
      redlines: [],
    }))
    saveGolden(root, { goldenId: 'g-req', expectation: 'exists', requiredData: ['f1', 'ghost-attr'] })
    // requiredData × 数据面推导：f1 在特征键面、ghost-attr 缺 → 缺数非错答
    const out = judgeRun(root, {
      runId: 'run-req000001',
      goldenId: 'g-req',
      by: '评测员',
      observed: { dataset: datasetFull() },
    })
    assert.equal(out.result.verdict, 'cannot_answer')
    // 缺省 records = 候选稳定字段投影：run 有候选 c1 → exists 命中
    saveGolden(root, { goldenId: 'g-exists2', expectation: 'exists' })
    const auto = judgeRun(root, { runId: 'run-req000001', goldenId: 'g-exists2', by: '评测员' })
    assert.equal(auto.result.satisfied, true)
    // fail-loud：非法/悬空 runId、未知金标
    assert.throws(() => judgeRun(root, { runId: '../evil', goldenId: 'g-exists2', by: 'x' }), (e) => e.code === 'INVALID_ARGS')
    assert.throws(() => judgeRun(root, { runId: 'run-ghost0001', goldenId: 'g-exists2', by: 'x' }), (e) => e.code === 'NOT_FOUND')
    assert.throws(() => judgeRun(root, { runId: 'run-req000001', goldenId: 'nope', by: 'x' }), (e) => e.code === 'NOT_FOUND')
  } finally {
    rmWorkspace(root)
  }
})

test('断链⑫：judgeRun 缺数推导接 run 真实缺数（留痕 × requiredData 相交，含已 drop 候选；无关缺数不误伤，显式 missing 优先）', () => {
  const { dir, root } = mkWorkspaceWithPkg({
    scoreRules: [
      {
        id: 'RULE-TST-S1',
        name: '规则一',
        weight: 1,
        expression: 'min(1, f1 + f2)',
        threshold: 0.5,
        evidenceTemplate: '特征 f1 = {f1}',
        featureSources: { f1: 'OBJ-TST-A', f2: 'OBJ-TST-B' },
      },
    ],
    exclusionRules: [
      { id: 'RULE-TST-E1', name: '排除缺口', action: 'downweight', factor: 0.5, condition: "zone2 == 'x'", featureSources: { zone2: 'OBJ-TST-A' } },
      { id: 'RULE-TST-E2', name: '排除剔除', action: 'drop', condition: "tag == 't'" },
    ],
  })
  try {
    derivePackage(dir)
    // C1 缺 f2（打分待核实）且自带 zone2；C2 缺 zone2 且被 drop——其缺口只活在 exclusionFeatureGaps
    const ds = {
      objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: {} }, { id: 'a2', type: 'OBJ-TST-A', attrs: {} }],
      relations: [],
      candidates: [
        { candidateId: 'C1', objectRef: 'a1', features: { f1: 0.2, zone2: 'x' }, tags: [] },
        { candidateId: 'C2', objectRef: 'a2', features: { f1: 0.9 }, tags: ['t'] },
      ],
    }
    const result = runScenario(dir, 'SCN-TST-1', ds)
    assert.deepEqual(result.excluded.map((e) => e.candidateId), ['C2'], '前置：C2 被 drop')
    assert.ok(result.candidates[0].pendingChecks.some((p) => (p.missing ?? []).includes('f2')), '前置：run 留痕含 f2')
    assert.ok(
      result.exclusionFeatureGaps.some((g) => g.candidateId === 'C2' && g.missing.includes('zone2')),
      '前置：已 drop 候选缺口含 zone2',
    )
    saveRunRecord(root, buildRunRecord({
      package: { name: 'test-pkg', version: '1.0.0' },
      dataset: ds,
      result: { ...result, runId: 'run-gap000001' },
      redlines: [],
    }))
    // 金标查 f2/zone2（这轮真缺）→ 缺数非错答
    saveGolden(root, { goldenId: 'g-gap', expectation: 'exists', requiredData: ['f1', 'f2', 'zone2'] })
    const gap = judgeRun(root, { runId: 'run-gap000001', goldenId: 'g-gap', by: '评测员' })
    assert.equal(gap.result.verdict, 'cannot_answer')
    assert.equal(gap.result.satisfied, null)
    // 已 drop 候选缺口单独上墙：金标只查 zone2（C1 自带 zone2，缺口只能来自 C2 留痕）→ 仍缺数非错答
    saveGolden(root, { goldenId: 'g-drop', expectation: 'exists', requiredData: ['zone2'] })
    const drop = judgeRun(root, { runId: 'run-gap000001', goldenId: 'g-drop', by: '评测员' })
    assert.equal(drop.result.verdict, 'cannot_answer')
    // 无关缺数不误伤：金标只查 f1（run 缺的是 f2/zone2）→ 正常判定命中
    saveGolden(root, { goldenId: 'g-nogap', expectation: 'exists', requiredData: ['f1'] })
    const clean = judgeRun(root, { runId: 'run-gap000001', goldenId: 'g-nogap', by: '评测员' })
    assert.equal(clean.result.verdict, 'answered')
    assert.equal(clean.result.satisfied, true)
    // 显式 missing 优先口径不变：显式 [] 不被留痕回流污染；显式非空照旧缺数非错答
    const explicit = judgeRun(root, { runId: 'run-gap000001', goldenId: 'g-gap', by: '评测员', observed: { missing: [] } })
    assert.equal(explicit.result.verdict, 'answered')
    const explicitGap = judgeRun(root, { runId: 'run-gap000001', goldenId: 'g-nogap', by: '评测员', observed: { missing: ['other'] } })
    assert.equal(explicitGap.result.verdict, 'cannot_answer')
  } finally {
    rmWorkspace(root)
  }
})

test('数字链路：CLI runs judge 编排幂等——同金标同版本跳过（--force 重判），金标改版自动重判', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', datasetFull())
    saveRunRecord(root, buildRunRecord({
      package: { name: 'test-pkg', version: '1.0.0' },
      dataset: datasetFull(),
      result: { ...result, runId: 'run-idem00001' },
      redlines: [],
    }))
    saveGolden(root, { goldenId: 'g-idem', expectation: 'exists' })
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
    const judge = (extra = []) => JSON.parse(execFileSync(
      process.execPath,
      [cli, 'runs', 'judge', 'run-idem00001', 'g-idem', '--by', '评测员', '--root', root, ...extra],
      { encoding: 'utf8' },
    ))
    const first = judge()
    assert.equal(first.satisfied, true)
    // 编排重跑不灌水 accuracy：同 runId+goldenId 同版本跳过
    const second = judge()
    assert.match(second.skipped ?? '', /already-judged/)
    assert.equal(listEvalLedger(root).filter((e) => e.kind === 'judgment').length, 1, '跳过不重复留痕')
    // --force 显式重判照常留痕（判定逐条计数语义不变）
    const forced = judge(['--force'])
    assert.equal(forced.satisfied, true)
    assert.equal(listEvalLedger(root).filter((e) => e.kind === 'judgment').length, 2)
    // 金标改版（同 id 新内容）→ 指纹变，重判照常
    saveGolden(root, { goldenId: 'g-idem', expectation: 'not_exists' })
    const revised = judge()
    assert.equal(revised.satisfied, false)
    const judgments = listEvalLedger(root).filter((e) => e.kind === 'judgment')
    assert.equal(judgments.length, 3)
    // goldenDigest 免审计指纹与判定留痕锚定同 sha；未知金标 undefined
    assert.equal(goldenDigest(root, 'g-idem'), judgments[2].goldenSha256)
    assert.equal(goldenDigest(root, 'nope'), undefined)
  } finally {
    rmWorkspace(root)
  }
})
