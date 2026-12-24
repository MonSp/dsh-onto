/** O5 查询 + O2 DERATE + feature-scaling（类型判定指引批 4）：存取、校验与引擎配置并入。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  loadPackage,
  savePackage,
  validatePackage,
  loadYaml,
  ruleEngineConfigOf,
  derivePackage,
  verifyDerived,
  listSourceFiles,
} from '../dist/index.js'
import { mkWorkspaceWithPkg, rmWorkspace } from './helpers.mjs'

function queryFixture(overrides = {}) {
  return {
    id: 'QUERY-TST-LIST',
    name: '候选列表',
    sourceObjects: ['OBJ-TST-A'],
    joins: [{ objectId: 'OBJ-TST-B', type: 'ONE_TO_ONE', on: 'OBJ-TST-A.a1=OBJ-TST-B.b1' }],
    parameters: [{ name: 'windowDays', type: 'int', required: false }],
    conditions: ["OBJ-TST-A.a1 == 'x'"],
    resultColumns: [{ objectRef: 'OBJ-TST-A', attr: 'a1', as: 'colA' }],
    aggregation: 'none',
    ...overrides,
  }
}

function derateFixture(overrides = {}) {
  return {
    id: 'RULE-TST-D1',
    name: '降权一',
    derateFactor: 0.8,
    condition: "tag == 'low'",
    ...overrides,
  }
}

function errLines(pkg) {
  return validatePackage(pkg).errors.map((e) => `${e.code}:${e.message}`)
}

test('O5 存取与闭合：o5-queries/ round-trip；场景 queryRefs 与 O4 QUERY 步闭合', () => {
  const { dir, root, pkg } = mkWorkspaceWithPkg()
  try {
    const card = { ...pkg.scenarios[0], queryRefs: ['QUERY-TST-LIST'] }
    const plan = {
      id: 'PLAN-TST-Q',
      name: '带查询的计划',
      sceneRef: 'SCN-TST-1',
      steps: [
        { stepId: 'p1', stepType: 'QUERY', queryRefs: ['QUERY-TST-LIST'] },
        { stepId: 'p2', stepType: 'HUMAN_REVIEW', dependsOn: ['p1'] },
      ],
    }
    savePackage(dir, { ...pkg, scenarios: [card], analysisPlans: [plan], queries: [queryFixture()] })
    assert.ok(existsSync(join(dir, 'o5-queries', 'QUERY-TST-LIST.yaml')))

    const re = loadPackage(dir)
    assert.equal(re.queries.length, 1)
    assert.equal(re.queries[0].aggregation, 'none')
    const errs = errLines(re)
    assert.deepEqual(errs.filter((e) => /QUERY|queryRefs/.test(e)), [], JSON.stringify(errs))

    const doc = loadYaml(readFileSync(join(dir, 'o5-queries', 'QUERY-TST-LIST.yaml'), 'utf8'))
    assert.equal(doc.kind, 'O5Query')
  } finally {
    rmWorkspace(root)
  }
})

test('O5 校验：id 前缀/来源与结果列闭合/关联类型白名单/一对多须显式 aggregation/aggregation 枚举', () => {
  const { root, pkg } = mkWorkspaceWithPkg()
  const withQ = (q, extra = {}) => ({ ...pkg, queries: [q], ...extra })
  try {
    // 坏 id
    let errs = errLines(withQ(queryFixture({ id: 'FOO-TST-1' })))
    assert.ok(errs.some((e) => e.startsWith('ID_INVALID')), JSON.stringify(errs))

    // sourceObjects 断引用
    errs = errLines(withQ(queryFixture({ sourceObjects: ['OBJ-GHOST'] })))
    assert.ok(errs.some((e) => e.startsWith('REF_UNCLOSED') && e.includes('OBJ-GHOST')), JSON.stringify(errs))

    // joins 关联类型不在白名单
    errs = errLines(withQ(queryFixture({ joins: [{ objectId: 'OBJ-TST-B', type: 'CARTESIAN', on: 'x=y' }] })))
    assert.ok(errs.some((e) => e.includes('joins.type')), JSON.stringify(errs))

    // 一对多未声明 aggregation
    errs = errLines(
      withQ(queryFixture({ joins: [{ objectId: 'OBJ-TST-B', type: 'ONE_TO_MANY', on: 'x=y' }], aggregation: undefined })),
    )
    assert.ok(errs.some((e) => e.includes('一对多')), JSON.stringify(errs))

    // 一对多 + 显式 aggregation → 过
    errs = errLines(
      withQ(queryFixture({ joins: [{ objectId: 'OBJ-TST-B', type: 'ONE_TO_MANY', on: 'x=y' }], aggregation: 'count' })),
    )
    assert.deepEqual(errs.filter((e) => /QUERY/.test(e)), [], JSON.stringify(errs))

    // aggregation 枚举非法
    errs = errLines(withQ(queryFixture({ aggregation: 'avg' })))
    assert.ok(errs.some((e) => e.includes('aggregation')), JSON.stringify(errs))

    // resultColumns 断引用
    errs = errLines(withQ(queryFixture({ resultColumns: [{ objectRef: 'OBJ-GHOST', attr: 'a' }] })))
    assert.ok(errs.some((e) => e.includes('resultColumns')), JSON.stringify(errs))

    // 场景 queryRefs 断链
    errs = errLines({ ...pkg, queries: [], scenarios: [{ ...pkg.scenarios[0], queryRefs: ['QUERY-NOPE'] }] })
    assert.ok(errs.some((e) => e.startsWith('REF_UNCLOSED') && e.includes('QUERY-NOPE')), JSON.stringify(errs))
  } finally {
    rmWorkspace(root)
  }
})

test('DERATE 存取与引擎并入：derate-rules.yaml round-trip；ruleEngineConfigOf 转 downweight 连乘', () => {
  const { dir, root, pkg } = mkWorkspaceWithPkg()
  try {
    savePackage(dir, { ...pkg, derateRules: [derateFixture()] })
    assert.ok(existsSync(join(dir, 'o2-behavior-rules', 'rules', 'derate-rules.yaml')))

    const re = loadPackage(dir)
    assert.equal(re.derateRules.length, 1)
    assert.equal(re.derateRules[0].derateFactor, 0.8)

    const config = ruleEngineConfigOf(re, re.scenarios[0])
    const hit = config.exclusion.find((x) => x.id === 'RULE-TST-D1')
    assert.ok(hit, JSON.stringify(config.exclusion))
    assert.equal(hit.action, 'downweight')
    assert.equal(hit.factor, 0.8)

    // 空 derate → 文件清掉、配置与存量一致（零漂移）
    savePackage(dir, { ...re, derateRules: [] })
    assert.equal(existsSync(join(dir, 'o2-behavior-rules', 'rules', 'derate-rules.yaml')), false)
    const config2 = ruleEngineConfigOf(loadPackage(dir), undefined)
    assert.equal(config2.exclusion.some((x) => x.id === 'RULE-TST-D1'), false)
  } finally {
    rmWorkspace(root)
  }
})

test('DERATE 校验：derateFactor 范围、condition 必填、O6 ruleRef 指向 derate 闭合', () => {
  const { root, pkg } = mkWorkspaceWithPkg()
  try {
    let errs = errLines({ ...pkg, derateRules: [derateFixture({ derateFactor: 1.5 })] })
    assert.ok(errs.some((e) => e.includes('derateFactor')), JSON.stringify(errs))

    errs = errLines({ ...pkg, derateRules: [derateFixture({ derateFactor: 0 })] })
    assert.ok(errs.some((e) => e.includes('derateFactor')), JSON.stringify(errs))

    errs = errLines({ ...pkg, derateRules: [derateFixture({ condition: '  ' })] })
    assert.ok(errs.some((e) => e.includes('condition')), JSON.stringify(errs))

    const o6 = {
      id: 'BEHAVIOR-TST-X',
      name: '查询补档',
      capability: 'WRITE',
      ownerEntity: 'OBJ-TST-A',
      objectEntity: 'OBJ-TST-B',
      inputObjectTypes: ['OBJ-TST-A'],
      failureSemantics: 'ABORT',
      ruleRef: 'RULE-TST-D1',
    }
    errs = errLines({ ...pkg, derateRules: [derateFixture()], o6Behaviors: [o6], scenarios: [{ ...pkg.scenarios[0], behaviorRefs: ['BEHAVIOR-TST-X'] }] })
    assert.deepEqual(errs.filter((e) => /ruleRef|BEHAVIOR/.test(e)), [], JSON.stringify(errs))

    errs = errLines({ ...pkg, derateRules: [], o6Behaviors: [{ ...o6, ruleRef: 'RULE-GHOST' }], scenarios: [{ ...pkg.scenarios[0], behaviorRefs: ['BEHAVIOR-TST-X'] }] })
    assert.ok(errs.some((e) => e.includes('ruleRef') && e.includes('RULE-GHOST')), JSON.stringify(errs))
  } finally {
    rmWorkspace(root)
  }
})

test('feature-scaling：缺失 → warn 不 error；合法过；阈值倒挂/非数 → FEATURE_SCALING_INVALID；round-trip', () => {
  const { dir, root, pkg } = mkWorkspaceWithPkg()
  try {
    const missing = validatePackage(pkg)
    assert.deepEqual(missing.errors.filter((e) => e.code === 'FEATURE_SCALING_INVALID'), [])
    assert.ok(missing.warnings.some((w) => w.code === 'FEATURE_SCALING_MISSING'))

    const good = { ...pkg, featureScaling: { disposition: { reviewThreshold: 0.6, highRiskThreshold: 0.85 } } }
    const goodRes = validatePackage(good)
    assert.deepEqual(goodRes.errors.filter((e) => e.code === 'FEATURE_SCALING_INVALID'), [])
    assert.deepEqual(goodRes.warnings.filter((w) => w.code === 'FEATURE_SCALING_MISSING'), [])

    let errs = errLines({ ...pkg, featureScaling: { disposition: { reviewThreshold: 0.9, highRiskThreshold: 0.5 } } })
    assert.ok(errs.some((e) => e.startsWith('FEATURE_SCALING_INVALID')), JSON.stringify(errs))

    errs = errLines({ ...pkg, featureScaling: { disposition: { reviewThreshold: 'x', highRiskThreshold: 0.5 } } })
    assert.ok(errs.some((e) => e.startsWith('FEATURE_SCALING_INVALID')), JSON.stringify(errs))

    errs = errLines({ ...pkg, featureScaling: {} })
    assert.ok(errs.some((e) => e.startsWith('FEATURE_SCALING_INVALID')), JSON.stringify(errs))

    savePackage(dir, good)
    const doc = loadYaml(readFileSync(join(dir, 'o2-behavior-rules', 'feature-scaling.yaml'), 'utf8'))
    assert.equal(doc.disposition.reviewThreshold, 0.6)
    const re = loadPackage(dir)
    assert.equal(re.featureScaling.disposition.highRiskThreshold, 0.85)

    savePackage(dir, { ...re, featureScaling: undefined })
    assert.equal(existsSync(join(dir, 'o2-behavior-rules', 'feature-scaling.yaml')), false)
  } finally {
    rmWorkspace(root)
  }
})

test('DERATE/feature-scaling 入派生指纹（评审 P1）：在场即进 listSourceFiles，篡改 → DERIVED_DRIFT', () => {
  const { dir, root, pkg } = mkWorkspaceWithPkg()
  try {
    savePackage(dir, {
      ...pkg,
      derateRules: [derateFixture()],
      featureScaling: { disposition: { reviewThreshold: 0.6, highRiskThreshold: 0.85 } },
    })
    derivePackage(dir)
    const rels = listSourceFiles(dir)
    assert.ok(rels.includes('o2-behavior-rules/rules/derate-rules.yaml'), 'derate-rules 须入源清单')
    assert.ok(rels.includes('o2-behavior-rules/feature-scaling.yaml'), 'feature-scaling 须入源清单')
    assert.equal(verifyDerived(dir).ok, true)

    // 篡改 derate-rules.yaml → 指纹不符拒载
    const deratePath = join(dir, 'o2-behavior-rules', 'rules', 'derate-rules.yaml')
    writeFileSync(deratePath, readFileSync(deratePath, 'utf8').replace('0.8', '0.5'), 'utf8')
    const drift1 = verifyDerived(dir)
    assert.equal(drift1.ok, false)
    assert.equal(drift1.code, 'DERIVED_DRIFT')

    // 篡改 feature-scaling.yaml → 同样拒载
    const fsPath = join(dir, 'o2-behavior-rules', 'feature-scaling.yaml')
    writeFileSync(fsPath, readFileSync(fsPath, 'utf8').replace('0.85', '0.95'), 'utf8')
    const drift2 = verifyDerived(dir)
    assert.equal(drift2.ok, false)
  } finally {
    rmWorkspace(root)
  }
})

test('DERATE 条件表达式语法闸（评审 P1）：坏语法 → EXPR_INVALID（不吞成不匹配）', () => {
  const { root, pkg } = mkWorkspaceWithPkg()
  try {
    const errs = errLines({ ...pkg, derateRules: [derateFixture({ condition: 'tag ===' })] })
    assert.ok(errs.some((e) => e.startsWith('EXPR_INVALID') && e.includes('降权')), JSON.stringify(errs))
  } finally {
    rmWorkspace(root)
  }
})
