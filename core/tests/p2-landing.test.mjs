/** P2 可落地项验收（二轮深比）：六证据态口径 / 经验裁决 / 版本 diff 配对 / 运行契约三栏 / 变更影响面。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  adjudicateExperiences,
  buildRunRecord,
  buildRunReport,
  changeImpact,
  derivePackage,
  EVIDENCE_STATES,
  pairVersionElements,
  runScenario,
  tagEvidenceState,
} from '../dist/index.js'
import { mkWorkspaceWithPkg, rmWorkspace } from './helpers.mjs'

test('P2 六证据态口径：词表六态齐 + 标注优先级（committed>observed>computed>predicted>recommended>modeled）', () => {
  assert.deepEqual(
    EVIDENCE_STATES.map((e) => e.state),
    ['observed', 'computed', 'modeled', 'predicted', 'recommended', 'committed'],
  )
  assert.equal(tagEvidenceState('x', { committed: true }), 'committed')
  assert.equal(tagEvidenceState('x', { hasRecordEvidence: true }), 'observed')
  assert.equal(tagEvidenceState('x', { computedByEngine: true }), 'computed')
  assert.equal(tagEvidenceState('x', { predicted: true }), 'predicted')
  assert.equal(tagEvidenceState('建议进一步核查'), 'recommended')
  assert.equal(tagEvidenceState('某客户可能涉及风险'), 'modeled', '说不清 → 最弱假设 modeled')
  assert.equal(tagEvidenceState('该商品价格便宜、适宜采购'), 'modeled', "普通陈述含『便宜/适宜』不得抬成 recommended（'宜' 单字误命中）")
})

test('P2 经验裁决：supersedes/contradicts/refines/unrelated 四态（contradicts 恒人审）', () => {
  const sig = {
    scenarioId: 'SCN-TST-1',
    packageScope: 'test-pkg@1.0.0',
    goalClass: '测试',
    stepShape: 'DATA_INGEST>RULE_EVALUATE',
    ruleRefs: ['RULE-1'],
    ruleShape: ['RULE-1:1:min(1, f1)'],
    skillRefs: ['SKL-1'],
    inputShape: ['p1:string'],
    dataBand: 'S',
    digest: 'd1',
  }
  const base = { signature: sig, reviewFocus: [] }
  // 不同构（规则引用面不同）→ unrelated（裁决存档）
  const unrel = adjudicateExperiences(
    { ...base, outcome: 'success', signature: { ...sig, ruleRefs: ['RULE-2'], digest: 'd2' } },
    { ...base, outcome: 'failure' },
  )
  assert.equal(unrel.verdict, 'unrelated')
  // success ↔ failure 互斥 → contradicts + needsHuman
  const contra = adjudicateExperiences({ ...base, outcome: 'success' }, { ...base, outcome: 'failure' })
  assert.equal(contra.verdict, 'contradicts')
  assert.equal(contra.needsHuman, true, '互斥不得自动取舍')
  // partial → success → supersedes
  const sup = adjudicateExperiences({ ...base, outcome: 'success' }, { ...base, outcome: 'partial' })
  assert.equal(sup.verdict, 'supersedes')
  // 同态 → refines（并存）
  const ref = adjudicateExperiences({ ...base, outcome: 'partial' }, { ...base, outcome: 'partial' })
  assert.equal(ref.verdict, 'refines')
  assert.equal(ref.needsHuman, false, '同向细化不挂人审')
  // 结论降级（新轮更差）：并存但恒人审，理由如实标"降级"（不冒充细化/回填）
  const down = adjudicateExperiences({ ...base, outcome: 'failure' }, { ...base, outcome: 'partial' })
  assert.equal(down.verdict, 'refines')
  assert.equal(down.needsHuman, true, '结论降级恒人审（认定在人工）')
  assert.match(down.reason, /降级/, '理由如实标注降级')
  // 未决（pending-human）不是定论：涉未决裁决恒人审——未决不得无人审自动取代已定结论
  const pendNew = adjudicateExperiences({ ...base, outcome: 'pending-human' }, { ...base, outcome: 'failure' })
  assert.equal(pendNew.verdict, 'supersedes')
  assert.equal(pendNew.needsHuman, true, '未决经验取代旧结论恒人审（取代待人工确认）')
  assert.match(pendNew.reason, /pending-human/, '理由如实标注涉未决')
  const pendOld = adjudicateExperiences({ ...base, outcome: 'success' }, { ...base, outcome: 'pending-human' })
  assert.equal(pendOld.verdict, 'supersedes')
  assert.equal(pendOld.needsHuman, true, '取代未决旧轮恒人审')
  const pendBoth = adjudicateExperiences({ ...base, outcome: 'pending-human' }, { ...base, outcome: 'pending-human' })
  assert.equal(pendBoth.needsHuman, true, '两轮均未决并存亦恒人审')
  // 确定性：同输入同裁决
  assert.deepEqual(
    adjudicateExperiences({ ...base, outcome: 'success' }, { ...base, outcome: 'failure' }),
    contra,
  )
})

test('P2 版本 diff 配对：id 精确 → lineage 显式声明 → 按名 fallback；未配对单侧挂载', () => {
  const a = [
    { id: 'OBJ-TST-A', name: '甲' },
    { id: 'OBJ-TST-B', name: '乙' },
    { id: 'OBJ-TST-C', name: '丙' },
    { id: 'OBJ-TST-D', name: '丁' },
  ]
  const b = [
    { id: 'OBJ-TST-A', name: '甲' }, // id 配对
    { id: 'OBJ-TST-B2', name: '乙改', lineageOf: 'OBJ-TST-B' }, // lineage 显式声明（改名留痕）
    { id: 'OBJ-OTH-X', name: '丙' }, // 按名 fallback
    { id: 'OBJ-OTH-Y', name: '戊' }, // B 侧独有
  ]
  const pairs = pairVersionElements(a, b)
  const byVia = (id) => pairs.find((p) => p.a?.id === id || p.b?.id === id)
  assert.equal(byVia('OBJ-TST-A').via, 'id')
  assert.equal(byVia('OBJ-TST-B').via, 'lineage')
  assert.equal(byVia('OBJ-TST-C').via, 'name', 'id/lineage 不中 → 按名 fallback')
  assert.equal(byVia('OBJ-TST-D').b, null, '未配对 A 侧单挂')
  assert.equal(byVia('OBJ-TST-D').via, 'unpaired', '未配对不得标 id 冒充配对关系')
  assert.equal(byVia('OBJ-OTH-Y').a, null, '未配对 B 侧单挂')
  assert.equal(byVia('OBJ-OTH-Y').via, 'unpaired', '未配对不得标 id 冒充配对关系')
  // 确定性：两次一致
  assert.deepEqual(pairVersionElements(a, b), pairs)
})

test('P2 版本 diff 配对：删+增不得冒充同源改名——无声明不猜（TYPE-TAG 同构非同源证据）', () => {
  // 同包同 TYPE-TAG：A 删 RULE-TST-OLD、B 增 RULE-TST-NEW——前缀同构不构成同源证据
  const a = [{ id: 'RULE-TST-OLD', name: '旧规则' }]
  const b = [{ id: 'RULE-TST-NEW', name: '新规则' }]
  const pairs = pairVersionElements(a, b)
  assert.ok(pairs.every((p) => p.via === 'unpaired'), `删+增两侧各自单挂，不得标 lineage: ${JSON.stringify(pairs)}`)
  assert.equal(pairs.find((p) => p.a)?.b, null)
  assert.equal(pairs.find((p) => p.b)?.a, null)
  // 显式声明同源 → 改名配对成立
  const declared = pairVersionElements(a, [{ id: 'RULE-TST-NEW', name: '新规则', lineageOf: 'RULE-TST-OLD' }])
  assert.equal(declared.find((p) => p.via === 'lineage')?.a?.id, 'RULE-TST-OLD')
  // 反向声明（A 声明来源）同判
  const backDeclared = pairVersionElements(
    [{ id: 'RULE-TST-OLD', name: '旧规则', lineageOf: 'RULE-TST-NEW' }],
    b,
  )
  assert.equal(backDeclared.find((p) => p.via === 'lineage')?.b?.id, 'RULE-TST-NEW')
  // 声明歧义（两个 B 都声明同一 A）→ 不静默错配，全部单挂
  const ambiguous = pairVersionElements(
    a,
    [
      { id: 'RULE-TST-N1', name: '甲', lineageOf: 'RULE-TST-OLD' },
      { id: 'RULE-TST-N2', name: '乙', lineageOf: 'RULE-TST-OLD' },
    ],
  )
  assert.ok(ambiguous.every((p) => p.via === 'unpaired'), '声明歧义不猜，宁可漏配不可错配')
})

test('断链① lineage 声明未兑现显式化：悬空/歧义/被其他轮配走 → lineageUnfulfilled，不得静默降级', () => {
  // 悬空：声明目标在对方版本不存在 → 未配对且显式标注声明目标
  const dangling = pairVersionElements(
    [{ id: 'RULE-TST-A', name: '甲', lineageOf: 'RULE-TST-GONE' }],
    [{ id: 'RULE-OTH-B', name: '乙' }],
  )
  assert.deepEqual(dangling.find((p) => p.a?.id === 'RULE-TST-A')?.lineageUnfulfilled, ['RULE-TST-GONE'])
  // 歧义：两 B 争一 A → 不配对，未兑现声明随单侧项可见
  const ambiguous = pairVersionElements(
    [{ id: 'RULE-TST-A', name: '甲' }],
    [
      { id: 'RULE-N1', name: '乙', lineageOf: 'RULE-TST-A' },
      { id: 'RULE-N2', name: '丙', lineageOf: 'RULE-TST-A' },
    ],
  )
  assert.ok(ambiguous.some((p) => (p.lineageUnfulfilled ?? []).includes('RULE-TST-A')), '歧义声明必须显式标注，不得静默丢弃')
  // 兑现：lineage 唯一互指配上 → 无标注
  const fulfilled = pairVersionElements(
    [{ id: 'RULE-TST-A', name: '甲' }],
    [{ id: 'RULE-N1', name: '甲改', lineageOf: 'RULE-TST-A' }],
  )
  assert.equal(fulfilled.find((p) => p.via === 'lineage')?.lineageUnfulfilled, undefined)
  // 声明被其他轮配走（同 id 直配但声明指向别处）→ 同源意图失真，同样显式标注
  const overridden = pairVersionElements(
    [{ id: 'RULE-TST-A', name: '甲', lineageOf: 'RULE-TST-OLD' }],
    [{ id: 'RULE-TST-A', name: '甲' }],
  )
  assert.equal(overridden[0].via, 'id')
  assert.deepEqual(overridden[0].lineageUnfulfilled, ['RULE-TST-OLD'])
  // 双侧未兑现：同 id 配上但双方 lineageOf 都指向别处 → 两侧声明都列（不静默丢一侧）
  const bothSides = pairVersionElements(
    [{ id: 'RULE-TST-A', name: '甲', lineageOf: 'RULE-TST-GONE-A' }],
    [{ id: 'RULE-TST-A', name: '甲改', lineageOf: 'RULE-TST-GONE-B' }],
  )
  assert.deepEqual(bothSides[0].lineageUnfulfilled, ['RULE-TST-GONE-A', 'RULE-TST-GONE-B'], '双侧未兑现两侧声明都透出')
})

test('P2 变更影响面：featureSources 反向索引 → 引用规则 + 已签发/未签发包分流', () => {
  const mk = (name, version, status, scoreRules, exclusionRules) => ({
    meta: { name, version, status },
    scoreRules,
    exclusionRules,
  })
  const pkgs = [
    mk(
      'aml-analysis',
      '1.0.0',
      'ISSUED',
      [
        {
          id: 'RULE-AML-TXN',
          expression: 'txnAmount * riskWeight',
          featureSources: { txnAmount: 'OBJ-AML-TXN', riskWeight: 'OBJ-AML-CUSTOMER' },
        },
        {
          id: 'RULE-AML-OTHER',
          expression: 'unrelatedScore',
          featureSources: { unrelatedScore: 'OBJ-AML-OTHER' },
        },
      ],
      [{ id: 'RULE-AML-EXCL', action: 'drop', condition: 'txnAmount > 100', featureSources: { txnAmount: 'OBJ-AML-TXN' } }],
    ),
    mk(
      'med-safety',
      '1.0.0',
      'DRAFT',
      [{ id: 'RULE-MED-1', expression: 'doseRatio', featureSources: { doseRatio: 'OBJ-MED-DRUG' } }],
      [],
    ),
  ]
  // ① 特征名命中：txnAmount 被 RULE-AML-TXN（expression+featureSources）与 RULE-AML-EXCL（condition+featureSources）引用
  const byFeature = changeImpact('txnAmount', pkgs)
  assert.deepEqual(byFeature.rules.map((r) => r.ruleId).sort(), ['RULE-AML-EXCL', 'RULE-AML-TXN'])
  const txn = byFeature.rules.find((r) => r.ruleId === 'RULE-AML-TXN')
  assert.deepEqual(txn.via, ['expression', 'featureSources'], '表达式 + featureSources 两位面')
  assert.equal(txn.ruleKind, 'score')
  assert.equal(byFeature.rules.find((r) => r.ruleId === 'RULE-AML-EXCL').ruleKind, 'exclusion')
  assert.deepEqual(byFeature.issuedPackages, ['aml-analysis@1.0.0'], '含引用规则且 ISSUED → 须 fork 新版本')
  assert.deepEqual(byFeature.draftPackages, [], '无未签发包引用')

  // ② 元素 ID 命中：OBJ-AML-TXN 是 featureSources 值 → 两条规则受影响
  const byElement = changeImpact('OBJ-AML-TXN', pkgs)
  assert.deepEqual(byElement.rules.map((r) => r.ruleId).sort(), ['RULE-AML-EXCL', 'RULE-AML-TXN'])
  assert.deepEqual(byElement.issuedPackages, ['aml-analysis@1.0.0'])

  // ③ 无引用 → 空面
  const none = changeImpact('不存在的特征', pkgs)
  assert.deepEqual(none.rules, [])
  assert.deepEqual(none.issuedPackages, [])
  assert.deepEqual(none.draftPackages, [])

  // ④ 未签发包引用 → 进 draftPackages（可直接改，不必 fork）
  const byMed = changeImpact('doseRatio', pkgs)
  assert.deepEqual(byMed.issuedPackages, [])
  assert.deepEqual(byMed.draftPackages, ['med-safety@1.0.0'])

  // ⑤ 确定性：两次一致
  assert.deepEqual(changeImpact('txnAmount', pkgs), byFeature)

  // ⑥ 空 target 显式拒绝（空串正则会误命中全部含运算符表达式——不做"空查询=查全部"）
  assert.throws(() => changeImpact('', pkgs), (e) => e.code === 'INVALID_ARGS')
  assert.throws(() => changeImpact('   ', pkgs), (e) => e.code === 'INVALID_ARGS')
})

test('接线③ 六证据态：runScenario 输出逐条标注 + report 投影透传（模板行=建模/建议，证据链=计算）', () => {
  const { dir, root } = mkWorkspaceWithPkg({
    skillTemplates: [
      {
        id: 'SKL-TST-N',
        name: '叙述',
        weights: { 'RULE-TST-S1': 1 },
        steps: ['建议进一步核查', '候选 {candidateId}'],
        outputTemplate: '摘要：{riskScore}',
      },
    ],
  })
  try {
    derivePackage(dir)
    const dataset = {
      objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'x', a2: 'x' } }],
      relations: [],
      behaviors: [],
      candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.5 }, tags: [] }],
    }
    const result = runScenario(dir, 'SCN-TST-1', dataset)
    const c = result.candidates[0]
    // 证据链 = 规则引擎产出（计算）
    assert.ok(c.evidenceChains.length > 0)
    for (const e of c.evidenceChains) assert.equal(e.evidenceState, 'computed')
    // narrativeStates 与 narrative 同序同长，逐条标注（说不清标 modeled）
    assert.equal(c.narrativeStates.length, c.narrative.length)
    const stateOf = (text) => c.narrativeStates[c.narrative.indexOf(text)]
    assert.equal(stateOf('建议进一步核查'), 'recommended', '推荐措辞=建议')
    assert.equal(stateOf('候选 c1'), 'modeled', '模板行=建模')
    assert.equal(stateOf(c.evidenceChains[0].evidence), 'computed', '证据链兜底行=计算')
    // report 投影透传（固定页/对话报表共用同一投影）
    const rec = buildRunRecord({
      package: { name: 'test-pkg', version: '1.0.0' },
      dataset: result.effectiveDataset ?? dataset,
      inputDataset: dataset,
      result,
      redlines: [],
    })
    const report = buildRunReport(rec)
    assert.deepEqual(report.candidates[0].narrativeStates, c.narrativeStates)
    assert.equal(report.candidates[0].evidenceChains[0].evidenceState, 'computed')
  } finally {
    rmWorkspace(root)
  }
})
