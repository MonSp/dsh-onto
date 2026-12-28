/** O6 行为模型（类型判定指引批 3）：o6-behaviors/ 存取、校验闭合与失败语义/联动约束。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  loadPackage,
  savePackage,
  validatePackage,
  loadYaml,
  derivePackage,
  runScenario,
  buildModelGraph,
  checkAnswerable,
} from '../dist/index.js'
import { mkWorkspaceWithPkg, minimalPkg, rmWorkspace } from './helpers.mjs'

function o6Fixture(overrides = {}) {
  return {
    id: 'BEHAVIOR-TST-MERGE',
    name: '合并建档',
    capability: 'WRITE',
    ownerEntity: 'OBJ-TST-A',
    objectEntity: 'OBJ-TST-B',
    inputObjectTypes: ['OBJ-TST-A', 'OBJ-TST-B'],
    failureSemantics: 'COMPENSATE',
    compensateBehaviorRef: 'BEHAVIOR-TST-UNDO',
    preconditions: ['身份核验通过'],
    postconditions: ['档案已合并'],
    ...overrides,
  }
}

function o6Undo(overrides = {}) {
  return {
    id: 'BEHAVIOR-TST-UNDO',
    name: '撤销合并',
    capability: 'WRITE',
    ownerEntity: 'OBJ-TST-A',
    objectEntity: 'OBJ-TST-B',
    inputObjectTypes: ['OBJ-TST-B'],
    failureSemantics: 'ABORT',
    ...overrides,
  }
}

function errLines(pkg) {
  return validatePackage(pkg).errors.map((e) => `${e.code}:${e.message}`)
}

test('O6 存取：o6-behaviors/ 每行为一文件 round-trip；场景 behaviorRefs 指向 BEHAVIOR-* 闭合', () => {
  const { dir, root, pkg } = mkWorkspaceWithPkg()
  try {
    const card = { ...pkg.scenarios[0], behaviorRefs: ['BEHAVIOR-TST-MERGE', 'BEHAVIOR-TST-UNDO'] }
    savePackage(dir, {
      ...pkg,
      scenarios: [card],
      o6Behaviors: [o6Fixture(), o6Undo()],
    })
    assert.ok(existsSync(join(dir, 'o6-behaviors', 'BEHAVIOR-TST-MERGE.yaml')))

    const re = loadPackage(dir)
    assert.equal(re.o6Behaviors.length, 2)
    assert.equal(re.o6Behaviors[0].failureSemantics, 'COMPENSATE')
    assert.deepEqual(re.scenarios[0].behaviorRefs, ['BEHAVIOR-TST-MERGE', 'BEHAVIOR-TST-UNDO'])

    const errs = errLines(re)
    assert.deepEqual(errs.filter((e) => /BEHAVIOR|behaviorRefs/.test(e)), [], JSON.stringify(errs))

    const doc = loadYaml(readFileSync(join(dir, 'o6-behaviors', 'BEHAVIOR-TST-MERGE.yaml'), 'utf8'))
    assert.equal(doc.kind, 'O6Behavior')
    assert.equal(doc.behavior.toolActionCode, undefined)
  } finally {
    rmWorkspace(root)
  }
})

test('O6 校验：capability/failureSemantics 枚举、COMPENSATE 补偿引用、跨对象联动、补偿禁上链、引用闭合', () => {
  const { root, pkg } = mkWorkspaceWithPkg()
  const base = { ...pkg, o6Behaviors: [o6Fixture(), o6Undo()] }

  try {
    // 合法（场景接线后无 ORPHAN 之外的问题；orphan 是 warn 不进 errors）
    let errs = errLines({ ...base, scenarios: [{ ...pkg.scenarios[0], behaviorRefs: ['BEHAVIOR-TST-MERGE', 'BEHAVIOR-TST-UNDO'] }] })
    assert.deepEqual(errs.filter((e) => /BEHAVIOR/.test(e)), [], JSON.stringify(errs))

    // capability 非法
    errs = errLines({ ...base, o6Behaviors: [o6Fixture({ capability: 'EXEC' }), o6Undo()] })
    assert.ok(errs.some((e) => e.includes('capability')), JSON.stringify(errs))

    // COMPENSATE 缺 compensateBehaviorRef
    errs = errLines({ ...base, o6Behaviors: [o6Fixture({ compensateBehaviorRef: undefined }), o6Undo()] })
    assert.ok(errs.some((e) => e.includes('compensateBehaviorRef')), JSON.stringify(errs))

    // compensate 指向不存在行为
    errs = errLines({ ...base, o6Behaviors: [o6Fixture({ compensateBehaviorRef: 'BEHAVIOR-TST-GHOST' }), o6Undo()] })
    assert.ok(errs.some((e) => e.startsWith('REF_UNCLOSED') && e.includes('BEHAVIOR-TST-GHOST')), JSON.stringify(errs))

    // 联动下游作用于同一对象（跨对象约束）
    errs = errLines({
      ...base,
      o6Behaviors: [
        o6Fixture({ syncTriggers: [{ behaviorRef: 'BEHAVIOR-TST-UNDO' }] }),
        o6Undo({ objectEntity: 'OBJ-TST-B' }),
      ],
    })
    assert.ok(errs.some((e) => e.includes('其他对象')), JSON.stringify(errs))

    // 补偿行为出现在 syncTriggers 链上
    errs = errLines({
      ...base,
      o6Behaviors: [
        o6Fixture({ syncTriggers: [{ behaviorRef: 'BEHAVIOR-TST-UNDO' }] }),
        o6Undo({ objectEntity: 'OBJ-TST-A' }),
      ],
    })
    assert.ok(errs.some((e) => e.includes('补偿行为') && e.includes('syncTriggers')), JSON.stringify(errs))

    // ownerEntity 断引用
    errs = errLines({ ...base, o6Behaviors: [o6Fixture({ ownerEntity: 'OBJ-GHOST' }), o6Undo()] })
    assert.ok(errs.some((e) => e.startsWith('REF_UNCLOSED') && e.includes('OBJ-GHOST')), JSON.stringify(errs))

    // inputObjectTypes 断引用
    errs = errLines({ ...base, o6Behaviors: [o6Fixture({ inputObjectTypes: ['OBJ-GHOST'] }), o6Undo()] })
    assert.ok(errs.some((e) => e.includes('inputObjectTypes')), JSON.stringify(errs))

    // syncTriggers 指向不存在行为
    errs = errLines({ ...base, o6Behaviors: [o6Fixture({ syncTriggers: [{ behaviorRef: 'BEHAVIOR-TST-GHOST' }] }), o6Undo()] })
    assert.ok(errs.some((e) => e.startsWith('REF_UNCLOSED') && e.includes('syncTriggers')), JSON.stringify(errs))

    // 坏 id 前缀
    errs = errLines({ ...base, o6Behaviors: [o6Fixture({ id: 'BHV-TST-OLD' }), o6Undo()] })
    assert.ok(errs.some((e) => e.startsWith('ID_INVALID')), JSON.stringify(errs))
  } finally {
    rmWorkspace(root)
  }
})

test('评审 P2-1：补偿行为作 syncTriggers 链头（自身发起联动）同拒；被指向位维持拒绝；无联动的补偿行为放行', () => {
  const { root, pkg } = mkWorkspaceWithPkg()
  const base = { ...pkg, o6Behaviors: [o6Fixture(), o6Undo()] }
  try {
    // 1) 链头位：UNDO 是 MERGE 的补偿目标（compensateTargets），自身又声明 syncTriggers → 拒
    //    （指引 §五「补偿行为禁止出现在任何 syncTriggers 链上」是字面全位禁令，链头不算例外）
    let errs = errLines({
      ...base,
      o6Behaviors: [
        o6Fixture({ syncTriggers: undefined }),
        o6Undo({ objectEntity: 'OBJ-TST-A', syncTriggers: [{ behaviorRef: 'BEHAVIOR-TST-MERGE' }] }),
      ],
    })
    assert.ok(
      errs.some((e) => e.startsWith('BEHAVIOR_INVALID') && e.includes('补偿行为') && e.includes('链头')),
      JSON.stringify(errs),
    )

    // 2) 被指向位维持拒绝（既有口径不回退）：MERGE 发起联动指向补偿目标 UNDO
    errs = errLines({
      ...base,
      o6Behaviors: [
        o6Fixture({ syncTriggers: [{ behaviorRef: 'BEHAVIOR-TST-UNDO' }] }),
        o6Undo({ objectEntity: 'OBJ-TST-A' }),
      ],
    })
    assert.ok(errs.some((e) => e.includes('补偿行为') && e.includes('syncTriggers')), JSON.stringify(errs))

    // 3) 普通补偿行为（被指向为补偿目标、无自身联动）→ 不因本条被拒
    errs = errLines(base)
    assert.deepEqual(errs.filter((e) => /BEHAVIOR/.test(e)), [], JSON.stringify(errs))
  } finally {
    rmWorkspace(root)
  }
})

test('O6 孤儿：无场景承载（显式 behaviorRefs 均不含它）→ ORPHAN_BEHAVIOR warn；缺省=全部语义不算孤儿', () => {
  const { root, pkg } = mkWorkspaceWithPkg()
  try {
    // 场景未声明 behaviorRefs（缺省=全部）→ 与旧行为口径一致，不报孤儿
    const covered = validatePackage({ ...pkg, o6Behaviors: [o6Fixture(), o6Undo()] })
    assert.equal(covered.warnings.filter((w) => w.code === 'ORPHAN_BEHAVIOR').length, 0)
    // 场景显式圈定且不含 O6 行为 → 孤儿 warn（不上 error）
    const res = validatePackage({
      ...pkg,
      scenarios: [{ ...pkg.scenarios[0], behaviorRefs: ['BHV-TST-X'] }],
      o6Behaviors: [o6Fixture(), o6Undo()],
    })
    const orphans = res.warnings.filter((w) => w.code === 'ORPHAN_BEHAVIOR')
    assert.equal(orphans.length, 2, JSON.stringify(orphans))
    assert.deepEqual(res.errors.filter((e) => e.code === 'ORPHAN_BEHAVIOR'), [])
  } finally {
    rmWorkspace(root)
  }
})

test('O6 消费面闭合（评审 P1-1）：O6 行为实例审计 O2_CLOSED=true；graph/answerability 可见', () => {
  const { dir, root, pkg } = mkWorkspaceWithPkg()
  try {
    // 1) 审计 O2 闭合：数据集行为实例 type = O6 BEHAVIOR-* 须可回指（不再报「不在 O2」）
    savePackage(dir, {
      ...pkg,
      o6Behaviors: [o6Fixture(), o6Undo()],
      scenarios: [{ ...pkg.scenarios[0], behaviorRefs: ['BEHAVIOR-TST-MERGE'] }],
    })
    derivePackage(dir)
    const ds = {
      objects: [{ id: 'A1', type: 'OBJ-TST-A', attrs: { a1: 'x' } }],
      relations: [],
      behaviors: [
        { id: 'b1', type: 'BEHAVIOR-TST-MERGE', anchorRef: 'A1', objectRef: 'A1', occurredAt: '2026-01-01T00:00:00Z' },
      ],
      candidates: [{ candidateId: 'C1', objectRef: 'A1', features: { f1: 0.5 }, tags: [] }],
    }
    const result = runScenario(dir, 'SCN-TST-1', ds)
    const o2 = result.audit.checks.find((c) => c.check === 'O2_CLOSED')
    assert.ok(o2 !== undefined, JSON.stringify(result.audit.checks))
    assert.equal(o2.closed, true, o2.detail)
    assert.ok(!o2.detail.includes('不在 O2'), o2.detail)
    assert.match(o2.detail, /行为实例 1 条/)

    // 2) graph：O6 行为成节点、引用边入图；场景缺省 behaviorRefs 亦连到 O6 行为
    const loaded = loadPackage(dir)
    const g = buildModelGraph({ pkg: loaded })
    assert.ok(g.nodes.some((n) => n.id === 'BEHAVIOR-TST-MERGE' && n.kind === 'behavior'), JSON.stringify(g.nodes.map((n) => n.id)))
    assert.ok(g.nodes.some((n) => n.id === 'BEHAVIOR-TST-UNDO' && n.kind === 'behavior'))
    assert.ok(g.edges.some((e) => e.from === 'BEHAVIOR-TST-MERGE' && e.to === 'OBJ-TST-A' && e.kind === 'anchor'))
    assert.ok(g.edges.some((e) => e.from === 'BEHAVIOR-TST-MERGE' && e.to === 'OBJ-TST-B' && e.kind === 'ref'))
    assert.ok(g.edges.some((e) => e.from === 'BEHAVIOR-TST-MERGE' && e.to === 'BEHAVIOR-TST-UNDO' && e.kind === 'ref'))
    assert.ok(g.edges.some((e) => e.from === 'SCN-TST-1' && e.to === 'BEHAVIOR-TST-MERGE' && e.kind === 'behavior-ref'))
    const gAll = buildModelGraph({ pkg: minimalPkg({ o6Behaviors: [o6Fixture(), o6Undo()] }) })
    assert.ok(
      gAll.edges.some((e) => e.from === 'SCN-TST-1' && e.to === 'BEHAVIOR-TST-MERGE' && e.kind === 'behavior-ref'),
      '缺省 behaviorRefs = 全部行为（含 O6）',
    )

    // 3) answerability：O6 行为进入类型池/概念池/候选回显池
    const base = minimalPkg()
    const pkgA = minimalPkg({
      o6Behaviors: [o6Fixture(), o6Undo()],
      scoreRules: [{ ...base.scoreRules[0], featureSources: { f1: 'BEHAVIOR-TST-MERGE' } }],
    })
    const ans = checkAnswerable(pkgA, 'SCN-TST-1', { dataset: ds, entities: ['合并建档'] })
    assert.equal(ans.answerable, true, JSON.stringify(ans.gaps))
    assert.equal(ans.coverage, 1)
    const byId = checkAnswerable(pkgA, 'SCN-TST-1', { dataset: ds, entities: ['BEHAVIOR-TST-MERGE'] })
    assert.equal(byId.answerable, true, JSON.stringify(byId.gaps))
    const miss = checkAnswerable(pkgA, 'SCN-TST-1', { dataset: ds, entities: ['合并建'] })
    assert.equal(miss.answerable, false)
    const entGap = miss.gaps.find((x) => x.kind === 'entity')
    assert.ok(entGap !== undefined, JSON.stringify(miss.gaps))
    assert.ok(
      (entGap.candidates ?? []).includes('合并建档')
        || (entGap.candidates ?? []).includes('BEHAVIOR-TST-MERGE'),
      JSON.stringify(entGap),
    )
  } finally {
    rmWorkspace(root)
  }
})
