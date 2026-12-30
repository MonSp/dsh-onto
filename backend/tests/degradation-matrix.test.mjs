/**
 * 降级行为矩阵（吸收清单 P1-6 + 二轮深比）：「依赖缺失 × 行为」逐格写死降级行为与
 * 用户可见状态，全表重放（对齐 attack-surface 不变量表纪律）。
 * 矩阵格：
 *  1. LLM 解析失败/空结果 → 词面启发回落（不清空结果），engine=heuristic 显式；
 *  2. 特征数据缺失（derive）→ SKIP 不落 0（fail-closed），候选挂 pendingChecks + refill；
 *  3. 取数不完整/超时效 → dataStatus=insufficient（不可处置）；
 *  4. 连接器 fetch 抛错 → FETCH_FAILED 显式错误（不裸冒泡、不以空数据集冒充成功）；
 *  5. readiness：missing 拦（blockers）、unverified 不翻转 ready 但上墙；
 *  6. 降级不清空结果（BKN rerank 降级语义）：任一步降级不得把已有结果降成空。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkAnswerable,
  checkReadiness,
  derivePackage,
  deriveFeatures,
  parseWithFallback,
  runScenario,
} from '../../core/dist/index.js'
import { minimalPkg, mkWorkspaceWithPkg, rmWorkspace } from '../../core/tests/helpers.mjs'
import { AgentToolError } from '../dist/agent-policy.js'
import { DataSourceRegistry } from '../dist/data-sources.js'

function datasetWithF1() {
  return {
    objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'x', a2: 'x' } }],
    relations: [],
    behaviors: [],
    candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.5 }, tags: [] }],
  }
}

test('矩阵格1：LLM 失败/空结果 → 词面启发回落（结果不清空），engine 显式 heuristic', async () => {
  const request = {
    sourceType: 'SCHEMA_API',
    name: '源',
    content: 'account: string\namount: float',
    packageName: 'test-pkg',
  }
  // LLM 抛错 → 回落
  const failing = { parseSource: async () => { throw new Error('llm down') } }
  const r1 = await parseWithFallback(failing, request)
  assert.equal(r1.engine, 'heuristic')
  assert.ok(r1.items.length > 0, '降级不清空结果：回落词面启发仍产出候选')
  // LLM 空结果 → 同样回落
  const emptying = { parseSource: async () => ({ items: [] }) }
  const r2 = await parseWithFallback(emptying, request)
  assert.equal(r2.engine, 'heuristic')
  assert.ok(r2.items.length > 0, '空结果不得当成功——回落词面启发')
  // A2：engine 由端口自报（宿主 harness LLM 适配标 deepseek），不再按实现类 instanceof 判定
  const hosted = {
    engine: 'deepseek',
    parseSource: async () => ({
      items: [{ layer: 'O1', targetKind: 'ObjectType', name: 'HostedObj', payload: {}, confidence: 0.9, rationale: '宿主 LLM' }],
    }),
  }
  const r3 = await parseWithFallback(hosted, request)
  assert.equal(r3.engine, 'deepseek')
  assert.equal(r3.items[0].name, 'HostedObj')
})

test('矩阵格2：特征数据缺失 → derive SKIP 不落 0（fail-closed），缺口挂 pendingChecks', () => {
  // since 配方缺 now/坏日期 → SKIP：该特征不落 0 值
  const skipped = deriveFeatures(
    [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }],
    { objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { lastAt: 'not-a-date' } }], relations: [], candidates: [] },
    [{ name: 'f-since', kind: 'since', attr: 'lastAt' }],
  )
  const cand = skipped.candidates[0]
  assert.equal(cand.features['f-since'], undefined, 'SKIP 不落 0——特征缺席而非零值')
  // runScenario 面：规则引用特征缺失 → pendingChecks 显式（不静默、不硬判）
  const { dir, root } = mkWorkspaceWithPkg({
    scoreRules: [{ id: 'RULE-TST-S1', name: '规则一', weight: 1, expression: 'min(1, f1)', threshold: 0.5 }],
  })
  try {
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', {
      ...datasetWithF1(),
      candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }],
    })
    // f1 无配方无值 → 缺失特征 → pendingChecks 显式（不静默）
    const checks = result.candidates[0].pendingChecks ?? []
    assert.ok(
      checks.some((c) => (c.missing ?? []).includes('f1') || c.note.includes('f1')),
      `pendingChecks 应含 f1 缺口: ${JSON.stringify(checks)}`,
    )
  } finally {
    rmWorkspace(root)
  }
})

test('矩阵格3：取数不完整/超时效 → dataStatus=insufficient（显式不可处置）', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    // formal 模式：不完整 + 超时效 → insufficient（结果不可处置，逐候选待补数上墙）
    const result = runScenario(dir, 'SCN-TST-1', datasetWithF1(), {
      analysisMode: 'formal',
      dataBasis: { nature: 'business-source', snapshotId: 'snap-12345678', sourceId: 'SRC-TST-1', complete: false, fresh: false },
    })
    assert.equal(result.dataStatus, 'insufficient', '不完整 + 超时效 → insufficient（不是 verified 也不是静默）')
    assert.ok(result.candidates[0].pendingVerification === true, '不可处置语义：pendingVerification 显式')
    // 非 formal：同样依据不足 → conditional（显式降级，不冒充 verified）
    const nonFormal = runScenario(dir, 'SCN-TST-1', datasetWithF1(), {
      dataBasis: { nature: 'business-source', snapshotId: 'snap-12345678', sourceId: 'SRC-TST-1', complete: false, fresh: false },
    })
    assert.equal(nonFormal.dataStatus, 'conditional')
  } finally {
    rmWorkspace(root)
  }
})

test('矩阵格4：连接器 fetch 抛错 → FETCH_FAILED 显式错误（不裸冒泡、不以空数据集冒充成功）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-degrade-'))
  const reg = new DataSourceRegistry()
  reg.register('SRC-BOOM', {
    version: 'boom-1.0',
    nature: 'business-source',
    fetch: async () => { throw new Error('upstream 502') },
  })
  try {
    await assert.rejects(
      reg.fetch({ sourceId: 'SRC-BOOM', query: { objectTypes: ['OBJ-TST-A'] }, tenant: 't', root }),
      (e) => {
        assert.equal(e.code, 'FETCH_FAILED', '显式错误码（非裸 Error）')
        assert.match(e.message, /结果未取回/, '明示未取回——不以空数据集冒充成功')
        return true
      },
    )
    // 语义码不改写：连接器自抛 AgentToolError（确定性拒绝）原样透出——不被 FETCH_FAILED
    // 改写、不挂"请重试"（确定性错误重试无用，误导重试循环）
    reg.register('SRC-SEMANTIC', {
      version: 'sem-1.0',
      nature: 'simulated',
      fetch: async () => { throw new AgentToolError('INVALID_ARGS', '确定性拒绝：不支持的查询面') },
    })
    await assert.rejects(
      reg.fetch({ sourceId: 'SRC-SEMANTIC', query: { instanceIds: ['x'] }, tenant: 't', root }),
      (e) => {
        assert.equal(e.code, 'INVALID_ARGS', '语义码原样透出（不改写成 FETCH_FAILED）')
        assert.ok(!/请重试/.test(e.message), '确定性错误不得挂"请重试"')
        return true
      },
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('矩阵格5：readiness——missing 拦（blockers）、unverified 不翻转 ready 但上墙', () => {
  const blocked = checkReadiness({ connector: 'missing' })
  assert.equal(blocked.ready, false)
  assert.deepEqual(blocked.blockers.map((b) => b.name), ['connector'])
  const unver = checkReadiness({ data: 'unverified', derive: 'unverified' })
  assert.equal(unver.ready, true, 'unverified（权限不可见/未核验）不翻转 ready')
  assert.deepEqual(unver.unverified.map((u) => u.name).sort(), ['data', 'derive'], '但须上墙（单列）')
})

test('矩阵格6：降级不清空结果——缺数路径仍产出完整候选面（不是空结果）', () => {
  // 特征缺口场景（格2 同夹具）：降级态下结果仍含候选/证据链/人审面，只是 pendingChecks 显式
  const pkg = minimalPkg({
    scoreRules: [{ id: 'RULE-TST-S1', name: '规则一', weight: 1, expression: 'min(1, f1)', threshold: 0.5 }],
    featureRecipes: [{ name: 'f1', kind: 'count', source: 'behaviors' }],
    scenarios: [{ ...minimalPkg().scenarios[0], prep: { features: true } }],
  })
  const { dir, root } = mkWorkspaceWithPkg({ featureRecipes: pkg.featureRecipes, scenarios: pkg.scenarios, scoreRules: pkg.scoreRules })
  try {
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', {
      ...datasetWithF1(),
      candidates: [{ candidateId: 'c1', objectRef: 'a1', features: {}, tags: [] }],
    })
    assert.ok(result.candidates.length > 0, '降级不清空：候选面不因特征缺口变空')
    assert.equal(result.humanReviewRequired, true)
    assert.ok(result.audit.checks.length > 0, '审计面不降级为空')
  } finally {
    rmWorkspace(root)
  }
})

test('矩阵格6b：checkAnswerable 降级不清空——不可答时报告仍给全量缺口与建议动作', () => {
  const r = checkAnswerable(minimalPkg(), 'SCN-TST-NOPE')
  assert.equal(r.answerable, false)
  assert.ok(r.gaps.length > 0, '不可答 ≠ 空报告：缺口与建议动作照给')
  assert.equal(r.gaps[0].suggestedAction, 'switch-scenario')
})
