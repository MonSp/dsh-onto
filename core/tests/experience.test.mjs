/** 经验闭环验收（spec experience-loop S4.1/S4.3）：任务结构签名 + 经验记录围栏存取。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import {
  buildTaskSignature,
  dataBandOf,
  saveExperienceNote,
  loadExperienceNote,
  listExperienceNotes,
  experiencesDir,
  experienceFromRun,
  retrieveSimilar,
  signatureFieldReasons,
  buildDiffTable,
  heuristicRevise,
  reviseDiff,
  requiresHumanReview,
  reviewFocusFrom,
  reviewExperienceNote,
  abstractSkillDrafts,
  abstractCounterexampleDrafts,
  compressExperiences,
  isLegacySignature,
  upgradeLegacySignature,
} from '../dist/index.js'
import { minimalPkg, mkWorkspaceWithPkg, rmWorkspace, REPO_ROOT } from './helpers.mjs'

const SUMMARY = { objects: 2, relations: 1, behaviors: 1, candidates: 10 }

function makeNote(overrides = {}) {
  const signature = buildTaskSignature({
    pkg: minimalPkg(),
    scenarioId: 'SCN-TST-1',
    datasetSummary: SUMMARY,
  })
  return {
    runId: 'run-tst-1',
    signature,
    outcome: 'success',
    skillRefsUsed: ['SKL-TST-N'],
    counterexample: false,
    savedAt: '2026-11-06T00:00:00.000Z',
    ...overrides,
  }
}

test('签名机械导出：stepShape / ruleRefs 缺省=全量 / skillRefs / inputShape / dataBand', () => {
  const sig = buildTaskSignature({ pkg: minimalPkg(), scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
  assert.equal(sig.scenarioId, 'SCN-TST-1')
  assert.equal(sig.packageScope, 'test-pkg@1.0.0')
  assert.equal(sig.goalClass, '测试')
  assert.equal(
    sig.stepShape,
    'DATA_INGEST>BEHAVIOR_CALL>RULE_EVALUATE(before-scoring)>RULE_EVALUATE>SKILL_RUN>AUDIT_CHECK>HUMAN_REVIEW',
  )
  assert.deepEqual(sig.ruleRefs, ['RULE-TST-E1', 'RULE-TST-S1'])
  assert.deepEqual(sig.skillRefs, ['SKL-TST-N'])
  assert.deepEqual(sig.inputShape, ['p1:string'])
  assert.equal(sig.dataBand, 'S')
  assert.match(sig.digest, /^[0-9a-f]{64}$/)
})

test('digest 稳定：同结构同 digest；结构变则 digest 变', () => {
  const a = buildTaskSignature({ pkg: minimalPkg(), scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
  const b = buildTaskSignature({ pkg: minimalPkg(), scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
  assert.equal(a.digest, b.digest)
  const pkg2 = minimalPkg()
  pkg2.scenarios[0].goal = '换个目标'
  const c = buildTaskSignature({ pkg: pkg2, scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
  assert.notEqual(a.digest, c.digest)
})

test('ruleShape：同 ID 改权重/表达式 → digest 变（防假同构短路）', () => {
  const base = minimalPkg()
  const a = buildTaskSignature({ pkg: base, scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
  assert.ok(Array.isArray(a.ruleShape) && a.ruleShape.length > 0, 'ruleShape 须非空')
  assert.ok(a.ruleShape.some((x) => x.startsWith('RULE-TST-S1:')), '含打分规则语义指纹')

  const changed = minimalPkg()
  const rule = changed.scoreRules.find((r) => r.id === 'RULE-TST-S1')
  rule.weight = 0.7
  const b = buildTaskSignature({ pkg: changed, scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
  assert.notEqual(a.digest, b.digest, '改权重必须改 digest')
  assert.notDeepEqual(a.ruleShape, b.ruleShape)

  const expr = minimalPkg()
  expr.scoreRules.find((r) => r.id === 'RULE-TST-S1').expression = 'min(1, f2)'
  const c = buildTaskSignature({ pkg: expr, scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
  assert.notEqual(a.digest, c.digest, '改表达式必须改 digest')
})

test('旧版签名兼容：无 ruleShape → 诚实 mustChange；annotate 升版后可同构', () => {
  const pkg = minimalPkg()
  const modern = buildTaskSignature({ pkg, scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
  assert.equal(isLegacySignature(modern), false)

  // 模拟 0.2.0 前落盘：去掉 ruleShape 并按旧公式重算 digest（core 不含 ruleShape）
  const { ruleShape: _drop, digest: _d, ...legacyCore } = modern
  const legacy = {
    ...legacyCore,
    digest: createHash('sha256').update(JSON.stringify(legacyCore)).digest('hex'),
  }
  assert.equal(isLegacySignature(legacy), true)

  const draft = buildDiffTable(modern, legacy)
  const shape = draft.mustChange.find((m) => m.item === 'ruleShape')
  assert.ok(shape, '旧签名必须进 mustChange')
  assert.match(shape.why, /旧版签名/)
  assert.match(shape.why, /无法确认/)

  const reasons = signatureFieldReasons(modern, legacy).join('\n')
  assert.match(reasons, /旧版签名/)
  assert.ok(!reasons.includes('权重/表达式有变'), '不得谎称规则已变')

  // 升版：补 ruleShape + 新 digest 公式 → 与当前包同构
  const upgraded = upgradeLegacySignature(legacy, pkg)
  assert.ok(upgraded, '同包须可升版')
  assert.equal(isLegacySignature(upgraded), false)
  assert.deepEqual(upgraded.ruleShape, modern.ruleShape)
  assert.equal(upgraded.digest, modern.digest, '升版后 digest 须与当前公式一致')

  // 跨包不升版
  const other = { ...pkg, meta: { ...pkg.meta, name: 'other-pkg' } }
  assert.equal(upgradeLegacySignature(legacy, other), null)

  // reviewExperienceNote 升级路径
  const { root } = mkWorkspaceWithPkg()
  try {
    const note = makeNote({ runId: 'run-legacy-1' })
    note.signature = legacy
    saveExperienceNote(root, note)
    const after = reviewExperienceNote(root, 'run-legacy-1', { outcome: 'partial', upgradePkg: pkg })
    assert.equal(isLegacySignature(after.signature), false)
    assert.equal(after.signature.digest, modern.digest)
    assert.equal(after.outcome, 'partial')
  } finally {
    rmWorkspace(root)
  }
})

test('isStructuralFocusToken：结构位放行、自由文本/结论拒', async () => {
  const { isStructuralFocusToken } = await import('../dist/experience.js')
  assert.equal(isStructuralFocusToken('listHitCount'), true)
  assert.equal(isStructuralFocusToken('OBJ-AML-ACCOUNT.balance'), true)
  assert.equal(isStructuralFocusToken('RULE-AML-SCORE-FANOUT'), true)
  assert.equal(isStructuralFocusToken('inboundCount'), true)
  assert.equal(isStructuralFocusToken('this is a long free text sentence about risk'), false)
  assert.equal(isStructuralFocusToken('认定洗钱'), false)
  assert.equal(isStructuralFocusToken('复核时注意那个集中转入的特征再看一下'), false)
  assert.equal(isStructuralFocusToken(''), false)
})

test('abstractSkillDrafts：reviewFocus 自由文本不进 steps，结构位保留', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    const mk = (runId, focus, savedAt) =>
      saveExperienceNote(root, {
        ...makeNote({ runId, savedAt }),
        reviewFocus: focus,
      })
    mk('run-f1', ['listHitCount', '这是一句很长的自由文本复核说明不能进方法论'], '2026-11-08T01:00:00.000Z')
    mk('run-f2', ['listHitCount', 'OBJ-TST-A.a1'], '2026-11-08T02:00:00.000Z')
    const abs = abstractSkillDrafts(root, { pkg: minimalPkg() })
    assert.equal(abs.length, 1)
    const steps = abs[0].draft.payload.steps
    assert.ok(steps.includes('listHitCount'))
    assert.ok(steps.includes('OBJ-TST-A.a1'))
    assert.ok(!steps.some((s) => String(s).includes('自由文本')), `自由文本不得进 steps: ${JSON.stringify(steps)}`)
  } finally {
    rmWorkspace(root)
  }
})

test('scoreRefs/exclusionRefs 显式圈定 → ruleRefs 只含圈内', () => {
  const pkg = minimalPkg()
  pkg.scenarios[0].scoreRefs = ['RULE-TST-S1']
  pkg.scenarios[0].exclusionRefs = []
  const sig = buildTaskSignature({ pkg, scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
  assert.deepEqual(sig.ruleRefs, ['RULE-TST-S1'])
})

test('dataBand 分档', () => {
  assert.equal(dataBandOf(49), 'S')
  assert.equal(dataBandOf(50), 'M')
  assert.equal(dataBandOf(499), 'M')
  assert.equal(dataBandOf(500), 'L')
  assert.equal(dataBandOf(501), 'L')
})

test('场景不存在 → NOT_FOUND', () => {
  assert.throws(
    () => buildTaskSignature({ pkg: minimalPkg(), scenarioId: 'SCN-NOPE', datasetSummary: SUMMARY }),
    /scenario not found/,
  )
})

test('ExperienceNote 落盘往返 + 形状校验', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    const note = makeNote({
      outcome: 'partial',
      outcomeReason: '缺特征',
      reviewFocus: ['listHitCount'],
      reusedFrom: { runId: 'run-src', diff: { reusable: [], mustChange: [], unknown: [] } },
    })
    const file = saveExperienceNote(root, note)
    assert.ok(file.includes('experiences'))
    const loaded = loadExperienceNote(root, 'run-tst-1')
    assert.equal(loaded.outcome, 'partial')
    assert.equal(loaded.signature.digest, note.signature.digest)
    assert.deepEqual(loaded.reviewFocus, ['listHitCount'])
    assert.equal(loaded.reusedFrom.runId, 'run-src')
  } finally {
    rmWorkspace(root)
  }
})

test('非法 runId → INVALID_ARGS（穿越/多级/空段）', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    for (const bad of ['../evil', 'a/b', '', '.', 'a:b']) {
      assert.throws(() => saveExperienceNote(root, makeNote({ runId: bad })), /INVALID_ARGS|invalid runId/)
      assert.throws(() => loadExperienceNote(root, bad), /INVALID_ARGS|invalid runId/)
    }
  } finally {
    rmWorkspace(root)
  }
})

test('缺失 → NOT_FOUND；损坏 JSON → PACKAGE_MALFORMED', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    assert.throws(() => loadExperienceNote(root, 'run-missing'), /NOT_FOUND|not found/)
    const dir = experiencesDir(root)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'run-bad.json'), '{not json', 'utf8')
    assert.throws(() => loadExperienceNote(root, 'run-bad'), /PACKAGE_MALFORMED|corrupt/)
  } finally {
    rmWorkspace(root)
  }
})

test('错形（outcome 非法 / 缺 signature）→ PACKAGE_MALFORMED', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    const dir = experiencesDir(root)
    mkdirSync(dir, { recursive: true })
    const bad = makeNote({ outcome: 'nope' })
    writeFileSync(join(dir, 'run-bad2.json'), JSON.stringify(bad), 'utf8')
    assert.throws(() => loadExperienceNote(root, 'run-bad2'), /PACKAGE_MALFORMED|corrupt/)
    const noSig = makeNote()
    delete noSig.signature
    writeFileSync(join(dir, 'run-bad3.json'), JSON.stringify(noSig), 'utf8')
    assert.throws(() => loadExperienceNote(root, 'run-bad3'), /PACKAGE_MALFORMED|corrupt/)
  } finally {
    rmWorkspace(root)
  }
})

test('listExperienceNotes：savedAt 降序、损坏条目跳过', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    saveExperienceNote(root, makeNote({ runId: 'run-a', savedAt: '2026-11-06T01:00:00.000Z' }))
    saveExperienceNote(root, makeNote({ runId: 'run-b', savedAt: '2026-11-06T02:00:00.000Z' }))
    const dir = experiencesDir(root)
    writeFileSync(join(dir, 'run-corrupt.json'), 'oops', 'utf8')
    const list = listExperienceNotes(root)
    assert.deepEqual(
      list.map((n) => n.runId),
      ['run-b', 'run-a'],
    )
  } finally {
    rmWorkspace(root)
  }
})

/* ── P1-3 结构检索 ── */

function variantNote(i, sigOverrides = {}, noteOverrides = {}) {
  const n = makeNote({ runId: `run-v${i}`, savedAt: `2026-11-06T0${i}:00:00.000Z`, ...noteOverrides })
  n.signature = { ...n.signature, ...sigOverrides, digest: `digest-v${i}` }
  return n
}

test('检索：digest 同构短路', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    const note = makeNote({ runId: 'run-d1' })
    saveExperienceNote(root, note)
    const r = retrieveSimilar(root, { signature: note.signature })
    assert.equal(r.coldStart, false)
    assert.equal(r.digestMatch.runId, 'run-d1')
    assert.equal(r.hits[0].score, 1)
    // P4-5：digest 命中也带字段级对照（全字段「同」）
    assert.ok(r.hits[0].reasons.some((x) => x.includes('digest 同构')))
    assert.ok(r.hits[0].reasons.some((x) => x.includes('ruleRefs 共有')))
    assert.ok(r.hits[0].reasons.some((x) => x.includes('scenarioId 同')))
  } finally {
    rmWorkspace(root)
  }
})

test('P4-5：signatureFieldReasons 字段级新旧对照（不止 Jaccard）', () => {
  const q = buildTaskSignature({ pkg: minimalPkg(), scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
  const s = buildTaskSignature({ pkg: minimalPkg(), scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
  // 同构：全字段「同」
  const same = signatureFieldReasons(q, s)
  assert.ok(same.some((r) => r.startsWith('scenarioId 同')))
  assert.ok(same.some((r) => r.startsWith('dataBand 同')))
  assert.ok(same.some((r) => r.startsWith('ruleRefs 共有')))
  assert.ok(same.some((r) => r.startsWith('skillRefs 共有')))
  assert.ok(same.some((r) => r.startsWith('inputShape 同')))
  assert.ok(same.every((r) => r.includes('同') || r.includes('共有')), `应全为结构位对照: ${same}`)

  // 变更：源→新 与集合增删
  const q2 = { ...q, scenarioId: 'SCN-OTHER', dataBand: 'L', ruleRefs: [...q.ruleRefs, 'RULE-NEW'] }
  const diff = signatureFieldReasons(q2, s)
  assert.ok(diff.some((r) => r.includes('scenarioId 源=SCN-TST-1 → 新=SCN-OTHER')))
  assert.ok(diff.some((r) => r.includes('dataBand 源=S → 新=L') || r.includes('dataBand 源=')))
  assert.ok(diff.some((r) => r.includes('新独有') && r.includes('RULE-NEW')))
  // 不得出现自由流程词
  assert.ok(!diff.some((r) => /执行流程|步骤图|自由/.test(r)))
})

test('检索：同构全中 → score=1.0 命中；reasons 含字段级对照', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    for (let i = 1; i <= 4; i++) saveExperienceNote(root, variantNote(i))
    const q = buildTaskSignature({ pkg: minimalPkg(), scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
    q.digest = 'digest-query' // 走打分路径，不短路
    const r = retrieveSimilar(root, { signature: q })
    assert.equal(r.coldStart, false)
    assert.equal(r.hits.length, 3)
    assert.ok(r.hits.every((h) => h.score === 1))
    for (const h of r.hits) {
      assert.ok(h.reasons.some((x) => x.includes('ruleRefs 共有')), `缺字段级 ruleRefs: ${h.reasons}`)
      assert.ok(h.reasons.some((x) => x.includes('scenarioId 同')), `缺字段级 scenarioId: ${h.reasons}`)
      assert.ok(h.reasons.some((x) => x.includes('Jaccard')), `打分理由仍应在场: ${h.reasons}`)
    }
  } finally {
    rmWorkspace(root)
  }
})

test('检索：结构全不同 → 冷启动（不硬迁）', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    saveExperienceNote(
      root,
      variantNote(1, {
        scenarioId: 'SCN-OTHER',
        stepShape: 'DATA_INGEST',
        ruleRefs: ['RULE-X'],
        skillRefs: [],
        inputShape: ['z:string'],
        dataBand: 'L',
      }),
    )
    const q = buildTaskSignature({ pkg: minimalPkg(), scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
    q.digest = 'digest-query'
    const r = retrieveSimilar(root, { signature: q })
    assert.equal(r.coldStart, true)
    assert.equal(r.hits.length, 0)
  } finally {
    rmWorkspace(root)
  }
})

test('检索：反例与已判误迁移不参赛', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    saveExperienceNote(root, variantNote(1, {}, { counterexample: true }))
    saveExperienceNote(root, variantNote(2, {}, { misTransfer: { judged: true, by: '张三', note: '误' } }))
    const q = buildTaskSignature({ pkg: minimalPkg(), scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
    q.digest = 'digest-query'
    const r = retrieveSimilar(root, { signature: q })
    assert.equal(r.coldStart, true)
  } finally {
    rmWorkspace(root)
  }
})

test('检索：跨包须 externalRefs 声明，命中降权', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    saveExperienceNote(root, variantNote(1, { packageScope: 'other-pkg@1.0.0' }))
    const q = buildTaskSignature({ pkg: minimalPkg(), scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
    q.digest = 'digest-query'
    assert.equal(retrieveSimilar(root, { signature: q }).coldStart, true)
    const r = retrieveSimilar(root, { signature: q, externalRefs: ['other-pkg'] })
    assert.equal(r.coldStart, false)
    assert.ok(Math.abs(r.hits[0].score - 0.5) < 1e-9, `score=${r.hits[0].score}`)
    // L4：name@version 全量声明形态同样命中（原 startsWith(d+'@') 死分支）
    const r2 = retrieveSimilar(root, { signature: q, externalRefs: ['other-pkg@1.0.0'] })
    assert.equal(r2.coldStart, false)
    assert.ok(Math.abs(r2.hits[0].score - 0.5) < 1e-9, `score=${r2.hits[0].score}`)
  } finally {
    rmWorkspace(root)
  }
})

/* ── P1-4 DiffTable 机械生成 + 差异修正双路 ── */

function sigVariant(overrides = {}) {
  const s = buildTaskSignature({ pkg: minimalPkg(), scenarioId: 'SCN-TST-1', datasetSummary: SUMMARY })
  return { ...s, ...overrides, digest: `digest-${JSON.stringify(overrides).length}-${Math.random()}` }
}

test('机械差异：同构 → reusable 全中、mustChange 空、unknown 空', () => {
  const q = sigVariant()
  const s = sigVariant()
  const d = buildDiffTable(q, s)
  assert.equal(d.mustChange.length, 0)
  assert.equal(d.unknown.length, 0)
  assert.ok(d.reusable.some((r) => r.item === 'stepShape'))
  assert.ok(d.reusable.some((r) => r.item === 'dataBand'))
})

test('机械差异：场景/规模档/规则增删 → mustChange 正确', () => {
  const q = sigVariant({ scenarioId: 'SCN-NEW', dataBand: 'L', ruleRefs: ['RULE-A', 'RULE-B'] })
  const s = sigVariant({ ruleRefs: ['RULE-B', 'RULE-C'] })
  const d = buildDiffTable(q, s)
  assert.ok(d.mustChange.some((m) => m.item === 'scenarioId'))
  assert.ok(d.mustChange.some((m) => m.item === 'dataBand'))
  const ruleChanges = d.mustChange.filter((m) => m.item === 'ruleRefs')
  assert.ok(ruleChanges.length >= 2, 'ruleRefs 新增/源有差异应分列')
  assert.ok(ruleChanges.some((m) => m.why.includes('RULE-A')))
  assert.ok(ruleChanges.some((m) => m.why.includes('RULE-C')))
})

test('启发式修正：reusable 空、mustChange 保留、unknown=原 reusable、confidence 0.5 → 强制转人工', () => {
  const d = buildDiffTable(sigVariant(), sigVariant({ dataBand: 'L' }))
  const rev = heuristicRevise(d)
  assert.equal(rev.engine, 'heuristic')
  assert.equal(rev.confidence, 0.5)
  assert.equal(rev.diff.reusable.length, 0)
  assert.equal(rev.diff.mustChange.length, d.mustChange.length)
  assert.equal(rev.diff.unknown.length, d.reusable.length)
  assert.ok(requiresHumanReview(rev))
  assert.deepEqual(reviewFocusFrom(rev), rev.diff.unknown.map((u) => u.item))
})

test('差异修正双路：LLM 成功 → engine=llm；失败/非法输出 → 回落启发式', async () => {
  const draft = buildDiffTable(sigVariant(), sigVariant({ dataBand: 'L' }))
  const input = { query: sigVariant(), source: sigVariant({ dataBand: 'L' }), draft }

  const okLlm = {
    complete: async () =>
      JSON.stringify({
        reusable: [{ item: 'stepShape', note: '同构' }],
        mustChange: draft.mustChange,
        unknown: [],
        confidence: 0.9,
      }),
  }
  const ok = await reviseDiff(okLlm, input)
  assert.equal(ok.engine, 'llm')
  assert.equal(ok.confidence, 0.9)
  assert.equal(ok.diff.unknown.length, 0)
  assert.equal(requiresHumanReview(ok), false)

  const badLlm = { complete: async () => 'not json at all' }
  const bad = await reviseDiff(badLlm, input)
  assert.equal(bad.engine, 'heuristic')
  assert.ok(requiresHumanReview(bad))

  const nullLlm = await reviseDiff(null, input)
  assert.equal(nullLlm.engine, 'heuristic')
})

/* ── P2-1 人审回填 ── */

test('人审回填：改判 outcome + 写 misTransfer + reviewFocus', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    saveExperienceNote(root, makeNote({ runId: 'run-rv1', outcome: 'pending-human' }))
    const updated = reviewExperienceNote(root, 'run-rv1', {
      outcome: 'success',
      outcomeReason: '人工复核通过',
      misTransfer: { judged: true, by: '张三', note: '误迁到新域' },
      reviewFocus: ['listHitCount'],
    })
    assert.equal(updated.outcome, 'success')
    assert.equal(updated.outcomeReason, '人工复核通过')
    assert.equal(updated.misTransfer.judged, true)
    assert.equal(updated.misTransfer.by, '张三')
    assert.deepEqual(updated.reviewFocus, ['listHitCount'])
    // signature 不可被 patch 改动
    assert.equal(updated.signature.digest, makeNote({ runId: 'run-rv1', outcome: 'pending-human' }).signature.digest)
    const reloaded = loadExperienceNote(root, 'run-rv1')
    assert.equal(reloaded.outcome, 'success')
    assert.equal(reloaded.misTransfer.by, '张三')
  } finally {
    rmWorkspace(root)
  }
})

test('人审回填闸门：misTransfer.by 空 → INVALID_ARGS；非法 outcome → INVALID_ARGS', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    saveExperienceNote(root, makeNote({ runId: 'run-rv2' }))
    assert.throws(
      () => reviewExperienceNote(root, 'run-rv2', { misTransfer: { judged: true, by: '  ', note: 'x' } }),
      /INVALID_ARGS|human identity/,
    )
    assert.throws(
      () => reviewExperienceNote(root, 'run-rv2', { outcome: 'nope' }),
      /INVALID_ARGS|invalid outcome/,
    )
    assert.throws(
      () => reviewExperienceNote(root, 'run-rv2', { misTransfer: { judged: 'yes', by: '张三' } }),
      /INVALID_ARGS|boolean/,
    )
  } finally {
    rmWorkspace(root)
  }
})

test('人审回填：counterexample 可改判——机械置位可清除、可重置（认定在人工）', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    saveExperienceNote(root, makeNote({ runId: 'run-rv3', counterexample: true }))
    // 机械反例（experienceFromRun 置位）可由人审清除
    const cleared = reviewExperienceNote(root, 'run-rv3', { counterexample: false })
    assert.equal(cleared.counterexample, false)
    // 可再置回 true
    const reset = reviewExperienceNote(root, 'run-rv3', { counterexample: true })
    assert.equal(reset.counterexample, true)
    // 不传则保留原值（patch 语义）
    const kept = reviewExperienceNote(root, 'run-rv3', { outcomeReason: '仅改理由' })
    assert.equal(kept.counterexample, true)
    assert.throws(
      () => reviewExperienceNote(root, 'run-rv3', { counterexample: 'yes' }),
      /INVALID_ARGS|counterexample/,
    )
  } finally {
    rmWorkspace(root)
  }
})

/* ── P3-1 自动技能抽象 ── */

test('abstractSkillDrafts：成功同构聚簇 ≥2 → SkillTemplate 草案；反例/误迁移不参聚', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    const pkg = minimalPkg()
    // 两条成功同构
    saveExperienceNote(root, makeNote({ runId: 'run-s1', savedAt: '2026-11-07T01:00:00.000Z', reviewFocus: ['f1'] }))
    saveExperienceNote(root, makeNote({ runId: 'run-s2', savedAt: '2026-11-07T02:00:00.000Z' }))
    // 反例与误迁移不参聚
    saveExperienceNote(root, makeNote({ runId: 'run-x1', counterexample: true }))
    saveExperienceNote(root, makeNote({ runId: 'run-m1', misTransfer: { judged: true, by: '张三', note: '' } }))
    const abs = abstractSkillDrafts(root, { pkg })
    assert.equal(abs.length, 1)
    const a = abs[0]
    assert.equal(a.memberRunIds.length, 2)
    assert.ok(a.memberRunIds.includes('run-s1') && a.memberRunIds.includes('run-s2'))
    assert.equal(a.draft.targetKind, 'SkillTemplate')
    assert.equal(a.draft.layer, 'O2')
    assert.equal(a.draft.payload.id, 'SKL-TST-EXP-1')
    assert.equal(a.draft.payload.scenarioId, 'SCN-TST-1', 'E1-3：草案须带 scenarioId 供物化接线')
    assert.deepEqual(a.draft.payload.weights, { 'RULE-TST-S1': 1 })
    assert.ok(a.draft.payload.steps.includes('候选 {candidateId}'))
    assert.ok(a.draft.payload.steps.includes('f1'))
    assert.equal(a.draft.confidence, 0.8)
  } finally {
    rmWorkspace(root)
  }
})

test('abstractSkillDrafts：簇员 < minCluster 不出草案', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    saveExperienceNote(root, makeNote({ runId: 'run-lonely' }))
    const abs = abstractSkillDrafts(root, { pkg: minimalPkg() })
    assert.equal(abs.length, 0)
    const abs2 = abstractSkillDrafts(root, { pkg: minimalPkg(), minCluster: 1 })
    assert.equal(abs2.length, 1)
  } finally {
    rmWorkspace(root)
  }
})

test('abstractCounterexampleDrafts：结论性反例 → RedLine；否则 → ExclusionRule', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    const pkg = minimalPkg()
    // 结论性反例 ×2 → RedLine
    saveExperienceNote(root, makeNote({ runId: 'run-c1', counterexample: true, outcomeReason: '误判为认定洗钱', savedAt: '2026-11-07T01:00:00.000Z' }))
    saveExperienceNote(root, makeNote({ runId: 'run-c2', counterexample: true, outcomeReason: '输出含确定为', savedAt: '2026-11-07T02:00:00.000Z' }))
    const rl = abstractCounterexampleDrafts(root, { pkg })
    assert.equal(rl.length, 1)
    assert.equal(rl[0].draft.targetKind, 'RedLine')
    assert.equal(rl[0].draft.layer, 'O3')
    assert.ok(rl[0].draft.payload.phrases.includes('认定洗钱'))
    assert.equal(rl[0].draft.confidence, 0.7)

    // 非结论性反例 ×2 → ExclusionRule（清空旧反例再测）
    rmSync(join(root, 'experiences'), { recursive: true, force: true })
    saveExperienceNote(root, makeNote({ runId: 'run-c3', counterexample: true, outcomeReason: '特征缺失导致误报', reviewFocus: ['listHitCount'], savedAt: '2026-11-07T03:00:00.000Z' }))
    saveExperienceNote(root, makeNote({ runId: 'run-c4', counterexample: true, outcomeReason: '数据漂移', savedAt: '2026-11-07T04:00:00.000Z' }))
    const ex = abstractCounterexampleDrafts(root, { pkg })
    assert.equal(ex.length, 1)
    assert.equal(ex[0].draft.targetKind, 'ExclusionRule')
    assert.equal(ex[0].draft.payload.action, 'downweight')
    assert.equal(ex[0].draft.payload.condition, "tag == 'listHitCount'")
    assert.equal(ex[0].draft.confidence, 0.7)
  } finally {
    rmWorkspace(root)
  }
})

/* ── P3-3 压缩/遗忘 ── */

test('compressExperiences：分层保留 + 陈旧未引用归档 + 压缩比', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    // 日期相对当前时间取值：固定日期会随运行日期越过 retainDays 边界（30 天前的「新鲜」变陈旧）
    const old = new Date(Date.now() - 90 * 24 * 36e5).toISOString()
    const fresh = new Date(Date.now() - 24 * 36e5).toISOString()
    // 陈旧未引用成功 → 归档候选
    saveExperienceNote(root, makeNote({ runId: 'run-stale', savedAt: old }))
    // 反例留警示
    saveExperienceNote(root, makeNote({ runId: 'run-counter', counterexample: true, savedAt: old }))
    // 被复用过 → 高价值留
    saveExperienceNote(root, makeNote({ runId: 'run-reused', savedAt: old }))
    saveExperienceNote(root, makeNote({ runId: 'run-child', reusedFrom: { runId: 'run-reused', diff: { reusable: [], mustChange: [], unknown: [] } }, savedAt: fresh }))
    // 自身有 reusedFrom → 复用证据留
    saveExperienceNote(root, makeNote({ runId: 'run-evidence', reusedFrom: { runId: 'run-x', diff: { reusable: [], mustChange: [], unknown: [] } }, savedAt: old }))
    // 新鲜未引用 → 留
    saveExperienceNote(root, makeNote({ runId: 'run-fresh', savedAt: fresh }))

    // dryRun：只报告不移动
    const dry = compressExperiences(root, { retainDays: 30 })
    assert.equal(dry.total, 6)
    assert.equal(dry.archived, 1)
    assert.deepEqual(dry.archivedRunIds, ['run-stale'])
    assert.equal(dry.kept, 5)
    assert.ok(Math.abs(dry.compressionRatio - 1 / 6) < 1e-9)
    assert.equal(dry.tiers.counter, 1)
    assert.equal(dry.tiers.referenced, 1)
    assert.equal(dry.tiers.reuseEvidence, 2)
    assert.equal(dry.tiers.fresh, 1)
    assert.equal(dry.tiers.stale, 1)
    assert.ok(existsSync(join(root, 'experiences', 'run-stale.json')), 'dryRun 不应移动文件')

    // apply：归档落位
    const applied = compressExperiences(root, { retainDays: 30, apply: true })
    assert.equal(applied.archived, 1)
    assert.ok(!existsSync(join(root, 'experiences', 'run-stale.json')))
    assert.ok(existsSync(join(root, 'experiences', 'archive', 'run-stale.json')))
    // 归档后 list 不再返回
    const after = listExperienceNotes(root)
    assert.equal(after.length, 5)
    assert.ok(!after.some((n) => n.runId === 'run-stale'))
  } finally {
    rmWorkspace(root)
  }
})

/* ── S5.4.2 运行回写映射：RunRecord → ExperienceNote 初稿 ── */

/** 构造 RunRecord 形状（experienceFromRun 只读 runId/scenarioId/datasetSummary/result）。 */
function makeRec({ auditPassed = true, pendingChecks = [], runId = 'run-map00001' } = {}) {
  return {
    runId,
    package: { name: 'test-pkg', version: '1.0.0' },
    scenarioId: 'SCN-TST-1',
    startedAt: '2026-11-19T00:00:00.000Z',
    datasetDigest: 'd'.repeat(64),
    datasetSummary: SUMMARY,
    redlines: [],
    result: {
      scenarioId: 'SCN-TST-1',
      runId,
      startedAt: '2026-11-19T00:00:00.000Z',
      candidates: [
        {
          candidateId: 'CAND-001',
          objectRef: 'OBJ-TST-A:1',
          riskScore: 0.9,
          hitRuleIds: ['RULE-TST-S1'],
          evidenceChains: [],
          narrative: [],
          pendingChecks,
          pendingVerification: pendingChecks.length > 0,
        },
      ],
      excluded: [],
      humanReviewRequired: true,
      reviewGate: { threshold: 0.5, required: true, requireReviewFor: ['high'] },
      ruleHitLog: [],
      audit: { checks: [], forbiddenPhraseHits: [], passed: auditPassed },
    },
    savedAt: '2026-11-19T00:00:00.000Z',
  }
}

test('experienceFromRun：全闭合 → success；签名机械导出', () => {
  const note = experienceFromRun(makeRec(), minimalPkg())
  assert.equal(note.outcome, 'success')
  assert.equal(note.counterexample, false)
  assert.equal(note.runId, 'run-map00001')
  assert.equal(note.signature.scenarioId, 'SCN-TST-1')
  assert.deepEqual(note.skillRefsUsed, ['SKL-TST-N'])
  assert.match(note.signature.digest, /^[0-9a-f]{64}$/)
  assert.ok(note.savedAt)
})

test('experienceFromRun：审计过但有 pendingChecks → partial；结构位沉淀 reviewFocus', () => {
  const note = experienceFromRun(
    makeRec({
      pendingChecks: [
        { ruleId: 'RULE-TST-S1', missing: ['txCount24h'], note: '证据不足：缺 txCount24h 特征依据' },
        { ruleId: 'RULE-TST-E1', missing: [], note: '排除依据待核实' },
      ],
    }),
    minimalPkg(),
  )
  assert.equal(note.outcome, 'partial')
  assert.equal(note.counterexample, false)
  // 只收结构位（ruleId / missing 特征名）；自由文本 note 不进正文
  assert.deepEqual([...note.reviewFocus].sort(), ['RULE-TST-E1', 'RULE-TST-S1', 'txCount24h'])
})

test('experienceFromRun：审计失败 → failure + counterexample=true', () => {
  const note = experienceFromRun(makeRec({ auditPassed: false }), minimalPkg())
  assert.equal(note.outcome, 'failure')
  assert.equal(note.counterexample, true)
})

test('experienceFromRun：reviewFocus 只收结构位（结论性/中文句被过滤）', () => {
  const note = experienceFromRun(
    makeRec({
      auditPassed: false,
      pendingChecks: [
        { note: '已构成认定洗钱' },
        { missing: ['确定为高风险'], note: '缺依据' },
        { ruleId: 'RULE-TST-S1', missing: ['listHitCount'], note: '缺特征' },
      ],
    }),
    minimalPkg(),
  )
  assert.deepEqual(note.reviewFocus, ['RULE-TST-S1', 'listHitCount'])
})

/* ── 断链 B：ISSUED 生产经验跨版本抽象（includePriorVersions） ── */

test('abstractSkillDrafts：默认精确 scope——1.0.0 经验不参赛 1.1.0（死锁复现）', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    // 生产运行经验绑定 pkg@1.0.0（ISSUED）；fork 出的 1.1.0 默认匹配不到
    saveExperienceNote(root, makeNote({ runId: 'run-p1', savedAt: '2026-11-08T01:00:00.000Z' }))
    saveExperienceNote(root, makeNote({ runId: 'run-p2', savedAt: '2026-11-08T02:00:00.000Z' }))
    const draft = minimalPkg()
    draft.meta.version = '1.1.0'
    assert.equal(abstractSkillDrafts(root, { pkg: draft }).length, 0)
    assert.equal(abstractCounterexampleDrafts(root, { pkg: draft }).length, 0)
  } finally {
    rmWorkspace(root)
  }
})

test('abstractSkillDrafts：includePriorVersions——同名历史版本经验聚簇入当前 DRAFT 版本', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    saveExperienceNote(root, makeNote({ runId: 'run-p1', savedAt: '2026-11-08T01:00:00.000Z' }))
    saveExperienceNote(root, makeNote({ runId: 'run-p2', savedAt: '2026-11-08T02:00:00.000Z' }))
    // 异包经验不参赛（只放行同 meta.name）
    const other = makeNote({ runId: 'run-o1' })
    other.signature.packageScope = 'other-pkg@1.0.0'
    saveExperienceNote(root, other)
    const draft = minimalPkg()
    draft.meta.version = '1.1.0'
    const abs = abstractSkillDrafts(root, { pkg: draft, includePriorVersions: true })
    assert.equal(abs.length, 1)
    assert.deepEqual([...abs[0].memberRunIds].sort(), ['run-p1', 'run-p2'])
    // 草案物化语境 = 当前 DRAFT 版本：weights 对齐当前包规则
    assert.deepEqual(abs[0].draft.payload.weights, { 'RULE-TST-S1': 1 })
    // 历史轨迹只作证据：签名不重写（仍指 1.0.0）
    assert.equal(abs[0].signature.packageScope, 'test-pkg@1.0.0')
  } finally {
    rmWorkspace(root)
  }
})

test('abstractCounterexampleDrafts：includePriorVersions——历史反例经验参赛当前 DRAFT', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    saveExperienceNote(root, makeNote({ runId: 'run-pc1', counterexample: true, outcomeReason: '特征缺失导致误报', reviewFocus: ['listHitCount'], savedAt: '2026-11-08T01:00:00.000Z' }))
    saveExperienceNote(root, makeNote({ runId: 'run-pc2', counterexample: true, outcomeReason: '数据漂移', savedAt: '2026-11-08T02:00:00.000Z' }))
    const draft = minimalPkg()
    draft.meta.version = '1.1.0'
    const ex = abstractCounterexampleDrafts(root, { pkg: draft, includePriorVersions: true })
    assert.equal(ex.length, 1)
    assert.deepEqual([...ex[0].memberRunIds].sort(), ['run-pc1', 'run-pc2'])
    assert.equal(ex[0].draft.targetKind, 'ExclusionRule')
  } finally {
    rmWorkspace(root)
  }
})

/* ── 审阅遗留修复回归（PR#32 review：验形 / 空跑 / prior 语义 / 悬空 scenarioId / reviewedBy） ── */

test('experienceFromRun：零候选空跑 → partial（不机械定性 success，空跑不进技能聚簇）', () => {
  const empty = makeRec()
  empty.result.candidates = []
  const note = experienceFromRun(empty, minimalPkg())
  assert.equal(note.outcome, 'partial')
  assert.equal(note.counterexample, false)
})

test('saveExperienceNote 落盘验形（sink 闸）：坏值拒于门外、不落毒丸', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    assert.throws(
      () => saveExperienceNote(root, makeNote({ runId: 'run-v1', outcome: 'nope' })),
      /INVALID_ARGS|invalid experience note/,
    )
    assert.throws(
      () =>
        saveExperienceNote(
          root,
          makeNote({ runId: 'run-v2', misTransfer: { judged: true, by: '  ', note: '' } }),
        ),
      /INVALID_ARGS|invalid experience note/,
    )
    assert.throws(
      () => saveExperienceNote(root, makeNote({ runId: 'run-v3', reviewFocus: ['ok', 42] })),
      /INVALID_ARGS|invalid experience note/,
    )
    const badScope = makeNote({ runId: 'run-v4' })
    badScope.signature.packageScope = 'no-at-sign'
    assert.throws(() => saveExperienceNote(root, badScope), /INVALID_ARGS|invalid experience note/)
    // 坏值落不了盘——run-v1 不存在
    assert.throws(() => loadExperienceNote(root, 'run-v1'), /NOT_FOUND|not found/)
  } finally {
    rmWorkspace(root)
  }
})

test('includePriorVersions：只放行历史版（≤ 当前版）——未来版经验不参赛', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    const at = (scope, runId, savedAt) => {
      const n = makeNote({ runId, savedAt })
      n.signature = { ...n.signature, packageScope: scope }
      return n
    }
    saveExperienceNote(root, at('test-pkg@1.0.0', 'run-now1', '2026-11-08T03:00:00.000Z'))
    saveExperienceNote(root, at('test-pkg@0.9.0', 'run-old1', '2026-11-08T01:00:00.000Z'))
    saveExperienceNote(root, at('test-pkg@2.0.0', 'run-fut1', '2026-11-08T02:00:00.000Z'))
    const draft = minimalPkg()
    draft.meta.version = '1.0.0'
    // 三条同名版本经验若全参赛 → minCluster 3 成簇；future 排除后只剩 2 条 → 不成簇
    assert.equal(abstractSkillDrafts(root, { pkg: draft, includePriorVersions: true, minCluster: 3 }).length, 0)
    // 历史版 + 当前版成簇（2 条）
    const abs = abstractSkillDrafts(root, { pkg: draft, includePriorVersions: true, minCluster: 2 })
    assert.equal(abs.length, 1)
    assert.deepEqual([...abs[0].memberRunIds].sort(), ['run-now1', 'run-old1'])
  } finally {
    rmWorkspace(root)
  }
})

test('抽象聚簇：跨版本代表 scenarioId 不悬空；证据语境带成员 packageScope', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    // 最新一条来自旧版（scenarioId 在当前包已不存在）——不得进 draft.payload
    const old = makeNote({ runId: 'run-old1', savedAt: '2026-11-08T02:00:00.000Z' })
    old.signature = { ...old.signature, scenarioId: 'SCN-OLD-GONE', packageScope: 'test-pkg@0.9.0' }
    saveExperienceNote(root, old)
    saveExperienceNote(root, makeNote({ runId: 'run-now1', savedAt: '2026-11-08T01:00:00.000Z' }))
    const draft = minimalPkg()
    draft.meta.version = '1.1.0'
    const abs = abstractSkillDrafts(root, { pkg: draft, includePriorVersions: true })
    assert.equal(abs.length, 1)
    assert.equal(abs[0].draft.payload.scenarioId, 'SCN-TST-1', '代表 scenarioId 须落在当前包场景集内')
    assert.match(abs[0].draft.rationale, /run-old1\(test-pkg@0\.9\.0\)/)
    assert.match(abs[0].draft.rationale, /run-now1\(test-pkg@1\.0\.0\)/)
  } finally {
    rmWorkspace(root)
  }
})

test('reviewExperienceNote：reviewedBy 落档——机器初稿无、人审回填后有', () => {
  const { root } = mkWorkspaceWithPkg()
  try {
    saveExperienceNote(root, makeNote({ runId: 'run-rb1' }))
    assert.equal(loadExperienceNote(root, 'run-rb1').reviewedBy, undefined, '机器初稿不带 reviewedBy')
    const updated = reviewExperienceNote(root, 'run-rb1', {
      outcome: 'partial',
      reviewedBy: 'host:u-1',
    })
    assert.equal(updated.reviewedBy, 'host:u-1')
    assert.equal(loadExperienceNote(root, 'run-rb1').reviewedBy, 'host:u-1')
    assert.throws(
      () => reviewExperienceNote(root, 'run-rb1', { reviewedBy: '  ' }),
      /INVALID_ARGS|invalid reviewedBy/,
    )
  } finally {
    rmWorkspace(root)
  }
})

test('exp abstract（CLI）：--dir 指向已签发版本拒绝——ISSUED 只读，不出死端草案', () => {
  const { ws, dir, root } = mkWorkspaceWithPkg()
  try {
    saveExperienceNote(root, makeNote({ runId: 'run-cli1' }))
    saveExperienceNote(root, makeNote({ runId: 'run-cli2', savedAt: '2026-11-08T02:00:00.000Z' }))
    ws.transition('test-pkg', '1.0.0', 'IN_REVIEW')
    ws.transition('test-pkg', '1.0.0', 'ISSUED', '授权部署人（人工）')
    const cli = join(REPO_ROOT, 'core', 'dist', 'cli.js')
    let err = null
    try {
      execFileSync(process.execPath, [cli, 'exp', 'abstract', '--dir', dir, '--root', root], {
        encoding: 'utf8',
      })
    } catch (e) {
      err = e
    }
    assert.ok(err !== null, 'ISSUED 目标须拒绝')
    assert.match(String(err.stderr), /已签发/)
  } finally {
    rmWorkspace(root)
  }
})
