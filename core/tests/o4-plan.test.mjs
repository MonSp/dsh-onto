/** O4 分析计划（类型判定指引批 2）：load 期解析 / 保存不回写 pipeline / 校验闭合与 DAG。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadPackage, savePackage, validatePackage, loadYaml, derivePackage, runScenario } from '../dist/index.js'
import { mkWorkspaceWithPkg, rmWorkspace } from './helpers.mjs'

function planFixture(overrides = {}) {
  return {
    id: 'PLAN-TST-1',
    name: '分析计划',
    sceneRef: 'SCN-TST-1',
    steps: [
      { stepId: 'p1', stepType: 'DATA_INGEST' },
      { stepId: 'p2', stepType: 'AUDIT_CHECK' },
      { stepId: 'p3', stepType: 'RULE_EVALUATE', dependsOn: ['p1'] },
      { stepId: 'p4', stepType: 'HUMAN_REVIEW', dependsOn: ['p2', 'p3'] },
    ],
    ...overrides,
  }
}

function errLines(pkg) {
  return validatePackage(pkg).errors.map((e) => `${e.code}:${e.message}`)
}

test('O4：flowRefs 场景 load 解析为计划步骤；卡不回写 pipeline、计划落 o4-analysis-plans/；round-trip 稳定', () => {
  const { dir, root, pkg } = mkWorkspaceWithPkg()
  try {
    const card = { ...pkg.scenarios[0], flowRefs: ['PLAN-TST-1'], pipeline: [] }
    savePackage(dir, { ...pkg, scenarios: [card], analysisPlans: [planFixture()] })

    const re = loadPackage(dir)
    assert.equal(re.analysisPlans.length, 1)
    assert.deepEqual(
      re.scenarios[0].pipeline.map((s) => s.stepId),
      ['p1', 'p2', 'p3', 'p4'],
      'load 期用命中计划的步骤覆盖 pipeline（消费点/ wire 统一读 pipeline）',
    )

    const cardDoc = loadYaml(readFileSync(join(dir, 'o3-scenarios', 'SCN-TST-1.yaml'), 'utf8'))
    assert.equal(cardDoc.scenario.pipeline, undefined, '场景卡源文件不内嵌流程步骤')
    assert.deepEqual(cardDoc.scenario.flowRefs, ['PLAN-TST-1'])
    assert.ok(existsSync(join(dir, 'o4-analysis-plans', 'PLAN-TST-1.yaml')), '计划源文件落 o4-analysis-plans/')

    // load → save 往返：步骤不丢、卡仍无 pipeline
    savePackage(dir, re)
    const re2 = loadPackage(dir)
    assert.deepEqual(re2.scenarios[0].pipeline.map((s) => s.stepId), ['p1', 'p2', 'p3', 'p4'])
    const card2 = loadYaml(readFileSync(join(dir, 'o3-scenarios', 'SCN-TST-1.yaml'), 'utf8'))
    assert.equal(card2.scenario.pipeline, undefined)
    const planDoc = loadYaml(readFileSync(join(dir, 'o4-analysis-plans', 'PLAN-TST-1.yaml'), 'utf8'))
    assert.equal(planDoc.kind, 'O4AnalysisPlan')
    assert.equal(planDoc.plan.sceneRef, 'SCN-TST-1')
  } finally {
    rmWorkspace(root)
  }
})

test('O4 零回归：无 flowRefs 场景 pipeline 原样回写、analysisPlans 空', () => {
  const { dir, root, pkg } = mkWorkspaceWithPkg()
  try {
    const re = loadPackage(dir)
    assert.equal(re.analysisPlans.length, 0)
    assert.equal(re.scenarios[0].pipeline.length, 7, '存量场景 pipeline 不受影响')
    savePackage(dir, re)
    const doc = loadYaml(readFileSync(join(dir, 'o3-scenarios', 'SCN-TST-1.yaml'), 'utf8'))
    assert.equal(doc.scenario.pipeline.length, 7)
    assert.equal(existsSync(join(dir, 'o4-analysis-plans')), false, '无计划不建目录')
  } finally {
    rmWorkspace(root)
  }
})

test('O4 校验：flowRefs 断链/sceneRef 不一致与重复绑定/环/超 20 步/坏 stepType/坏计划 id', () => {
  const { root, pkg } = mkWorkspaceWithPkg()
  try {
    // flowRefs 断链
    let errs = errLines({
      ...pkg,
      analysisPlans: [],
      scenarios: [{ ...pkg.scenarios[0], flowRefs: ['PLAN-NOPE'] }],
    })
    assert.ok(errs.some((e) => e.startsWith('REF_UNCLOSED') && e.includes('PLAN-NOPE')), JSON.stringify(errs))

    // 计划 sceneRef 指向不存在场景
    errs = errLines({
      ...pkg,
      analysisPlans: [planFixture({ sceneRef: 'SCN-GHOST' })],
      scenarios: [{ ...pkg.scenarios[0], flowRefs: ['PLAN-TST-1'] }],
    })
    assert.ok(errs.some((e) => e.startsWith('REF_UNCLOSED') && e.includes('SCN-GHOST')), JSON.stringify(errs))

    // flowRefs 命中但 sceneRef 与本卡不一致
    errs = errLines({
      ...pkg,
      analysisPlans: [planFixture({ sceneRef: 'SCN-OTHER' })],
      scenarios: [{ ...pkg.scenarios[0], flowRefs: ['PLAN-TST-1'] }],
    })
    assert.ok(errs.some((e) => e.includes('sceneRef') && e.includes('SCN-OTHER')), JSON.stringify(errs))

    // 合法绑定：无 PLAN/flowRefs 相关 error
    errs = errLines({
      ...pkg,
      analysisPlans: [planFixture()],
      scenarios: [{ ...pkg.scenarios[0], flowRefs: ['PLAN-TST-1'] }],
    })
    assert.deepEqual(errs.filter((e) => /PLAN|flowRefs/.test(e)), [], JSON.stringify(errs))

    // dependsOn 成环
    errs = errLines({
      ...pkg,
      analysisPlans: [
        planFixture({
          steps: [
            { stepId: 'p1', stepType: 'DATA_INGEST', dependsOn: ['p2'] },
            { stepId: 'p2', stepType: 'RULE_EVALUATE', dependsOn: ['p1'] },
          ],
        }),
      ],
      scenarios: [pkg.scenarios[0]],
    })
    assert.ok(errs.some((e) => e.includes('环')), JSON.stringify(errs))

    // 超 20 步
    const many = Array.from({ length: 21 }, (_, i) => ({ stepId: `p${i}`, stepType: 'DATA_INGEST' }))
    errs = errLines({ ...pkg, analysisPlans: [planFixture({ steps: many })], scenarios: [pkg.scenarios[0]] })
    assert.ok(errs.some((e) => e.includes('上限 20')), JSON.stringify(errs))

    // 坏 stepType
    errs = errLines({
      ...pkg,
      analysisPlans: [planFixture({ steps: [{ stepId: 'p1', stepType: 'MAGIC' }] })],
      scenarios: [pkg.scenarios[0]],
    })
    assert.ok(errs.some((e) => e.includes('stepType 非法')), JSON.stringify(errs))

    // QUERY 步缺 queryRefs → PLAN_INVALID（评审 P2）
    errs = errLines({
      ...pkg,
      analysisPlans: [planFixture({ steps: [{ stepId: 'q1', stepType: 'QUERY' }] })],
      scenarios: [pkg.scenarios[0]],
    })
    assert.ok(errs.some((e) => e.includes('QUERY 步须声明')), JSON.stringify(errs))

    // 坏计划 id（非 PLAN- 前缀）
    errs = errLines({ ...pkg, analysisPlans: [planFixture({ id: 'FOO-TST-1' })], scenarios: [pkg.scenarios[0]] })
    assert.ok(errs.some((e) => e.startsWith('ID_INVALID')), JSON.stringify(errs))

    // 一场景重复绑定两计划
    errs = errLines({
      ...pkg,
      analysisPlans: [planFixture(), planFixture({ id: 'PLAN-TST-2' })],
      scenarios: [pkg.scenarios[0]],
    })
    assert.ok(errs.some((e) => e.includes('重复绑定')), JSON.stringify(errs))
  } finally {
    rmWorkspace(root)
  }
})

test('O4 步骤引用闭合（评审 P2）：behaviorRefs→O6/旧BHV、ruleRefs→O2 三类规则', () => {
  const { root, pkg } = mkWorkspaceWithPkg()
  try {
    // 合法：引用旧 BHV 行为与打分规则
    let errs = errLines({
      ...pkg,
      analysisPlans: [
        planFixture({
          steps: [
            { stepId: 'p1', stepType: 'BEHAVIOR_CALL', behaviorRefs: ['BHV-TST-X'] },
            { stepId: 'p2', stepType: 'RULE_EVALUATE', ruleRefs: ['RULE-TST-S1'], dependsOn: ['p1'] },
          ],
        }),
      ],
      scenarios: [pkg.scenarios[0]],
    })
    assert.deepEqual(errs.filter((e) => /步骤|behaviorRefs|ruleRefs/.test(e)), [], JSON.stringify(errs))

    // 断链：行为/规则引用不存在
    errs = errLines({
      ...pkg,
      analysisPlans: [
        planFixture({
          steps: [
            { stepId: 'p1', stepType: 'BEHAVIOR_CALL', behaviorRefs: ['BEHAVIOR-GHOST'] },
            { stepId: 'p2', stepType: 'RULE_EVALUATE', ruleRefs: ['RULE-GHOST'] },
          ],
        }),
      ],
      scenarios: [pkg.scenarios[0]],
    })
    assert.ok(errs.some((e) => e.startsWith('REF_UNCLOSED') && e.includes('BEHAVIOR-GHOST')), JSON.stringify(errs))
    assert.ok(errs.some((e) => e.startsWith('REF_UNCLOSED') && e.includes('RULE-GHOST')), JSON.stringify(errs))
  } finally {
    rmWorkspace(root)
  }
})

test('评审 P1：bound 场景 pipeline 被替换（wire 往返/update）后保存→回写计划 steps，编辑不丢', () => {
  const { dir, root, pkg } = mkWorkspaceWithPkg()
  try {
    const card = { ...pkg.scenarios[0], flowRefs: ['PLAN-TST-1'], pipeline: [] }
    savePackage(dir, { ...pkg, scenarios: [card], analysisPlans: [planFixture()] })
    const re = loadPackage(dir)
    re.scenarios[0].pipeline = [...re.scenarios[0].pipeline, { stepId: 'p5', stepType: 'AUDIT_CHECK' }]
    savePackage(dir, re)
    const re2 = loadPackage(dir)
    assert.deepEqual(re2.analysisPlans[0].steps.map((s) => s.stepId), ['p1', 'p2', 'p3', 'p4', 'p5'])
    assert.deepEqual(re2.scenarios[0].pipeline.map((s) => s.stepId), ['p1', 'p2', 'p3', 'p4', 'p5'])
    const cardDoc = loadYaml(readFileSync(join(dir, 'o3-scenarios', 'SCN-TST-1.yaml'), 'utf8'))
    assert.equal(cardDoc.scenario.pipeline, undefined, '卡仍不内嵌 pipeline')
  } finally {
    rmWorkspace(root)
  }
})

test('评审 P1：未绑定 K 的包挂元素 knowledgeRef → REF_UNCLOSED（不静默放行）', () => {
  const { root, pkg } = mkWorkspaceWithPkg()
  try {
    const errs = errLines({
      ...pkg,
      objects: pkg.objects.map((o, i) => (i === 0 ? { ...o, knowledgeRef: 'KOBJ-TST-A' } : o)),
    })
    assert.ok(errs.some((e) => e.startsWith('REF_UNCLOSED') && e.includes('knowledgeRef')), JSON.stringify(errs))
  } finally {
    rmWorkspace(root)
  }
})

test('评审 P1-2：O4 计划含 QUERY 步（带 queryRefs）→ runScenario 不抛 UNKNOWN_STEP_TYPE，输出显式 skippedSteps', () => {
  const { dir, root, pkg } = mkWorkspaceWithPkg()
  try {
    const card = { ...pkg.scenarios[0], flowRefs: ['PLAN-TST-Q'], pipeline: [] }
    const plan = {
      id: 'PLAN-TST-Q',
      name: '带查询步的分析计划',
      sceneRef: 'SCN-TST-1',
      steps: [
        { stepId: 'q1', stepType: 'QUERY', queryRefs: ['QUERY-TST-LIST'] },
        { stepId: 'p1', stepType: 'DATA_INGEST', dependsOn: ['q1'] },
        { stepId: 'p2', stepType: 'BEHAVIOR_CALL', dependsOn: ['p1'] },
        { stepId: 'p3', stepType: 'RULE_EVALUATE', order: 'before-scoring', dependsOn: ['p2'] },
        { stepId: 'p4', stepType: 'RULE_EVALUATE', dependsOn: ['p3'] },
        { stepId: 'p5', stepType: 'AUDIT_CHECK', dependsOn: ['p4'] },
        { stepId: 'p6', stepType: 'HUMAN_REVIEW', dependsOn: ['p5'] },
      ],
    }
    const query = {
      id: 'QUERY-TST-LIST',
      name: '候选列表',
      sourceObjects: ['OBJ-TST-A'],
      resultColumns: [{ objectRef: 'OBJ-TST-A', attr: 'a1', as: 'colA' }],
      aggregation: 'none',
    }
    savePackage(dir, { ...pkg, scenarios: [card], analysisPlans: [plan], queries: [query] })

    const loaded = loadPackage(dir)
    assert.deepEqual(
      loaded.scenarios[0].pipeline.map((s) => s.stepId),
      ['q1', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6'],
      'load 期以计划步骤覆盖 pipeline（卡不内嵌 pipeline）',
    )
    assert.deepEqual(
      errLines(loaded).filter((e) => /QUERY|PLAN|queryRefs/.test(e)),
      [],
      '合法 QUERY 步计划校验无错（缺 queryRefs 仍由 validate 拒收，见上一条用例）',
    )

    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', {
      objects: [{ id: 'A1', type: 'OBJ-TST-A', attrs: { a1: 'x' } }],
      relations: [],
      behaviors: [],
      candidates: [{ candidateId: 'C1', objectRef: 'A1', features: { f1: 0.5 }, tags: [] }],
    })
    assert.deepEqual(result.skippedSteps, ['q1'], 'QUERY 步显式留痕未执行（stepId 数组）')
    assert.equal(result.reviewBarrier, undefined, '末步 HUMAN_REVIEW 无后续步 → 无人审屏障')
    assert.equal(result.candidates.length, 1)
    assert.equal(result.audit.passed, true, JSON.stringify(result.audit.checks))
  } finally {
    rmWorkspace(root)
  }
})
