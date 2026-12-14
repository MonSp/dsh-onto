/** 元素级认证验收（吸收清单 P0-3）：人工盖章 / 编辑即失效 / 签发门禁 / 草稿显式声明。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  assertIssueReady,
  buildQualityReport,
  certificationRegimeActive,
  certificationRollup,
  certificationStatusOf,
  certifyElement,
  derivePackage,
  elementDigest,
  loadPackage,
  packageCertificationRollup,
  packageCertificationStates,
  runScenario,
  savePackage,
  ScenarioRunError,
  PackageStoreError,
  visibleElementIdsForScope,
} from '../dist/index.js'
import { minimalPkg, mkWorkspaceWithPkg, rmWorkspace } from './helpers.mjs'

function datasetFull() {
  return {
    objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'x', a2: 'x' } }],
    relations: [],
    behaviors: [],
    candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.5 }, tags: [] }],
  }
}

test('P0-3 certifyElement：digest 绑定内容；认证人非人工拒（认定在人工）', () => {
  const rule = minimalPkg().scoreRules[0]
  const certified = certifyElement(rule, '张专家', { at: '2026-12-04T00:00:00.000Z', note: '复核通过' })
  assert.equal(certified.certification.by, '张专家')
  assert.equal(certified.certification.digest, elementDigest(rule))
  assert.equal(certificationStatusOf(certified), 'certified')
  assert.equal(certificationStatusOf(rule), 'none')
  assert.throws(() => certifyElement(rule, 'llm'), (e) => e instanceof PackageStoreError && e.code === 'CERT_BY_AGENT')
  assert.throws(() => certifyElement(rule, '  '), (e) => e instanceof PackageStoreError && e.code === 'CERT_BY_AGENT')
})

test('P0-3 编辑即失效：digest 不符 → stale（视同草稿）', () => {
  const certified = certifyElement(minimalPkg().scoreRules[0], '张专家')
  const edited = { ...certified, weight: 0.9 }
  assert.equal(certificationStatusOf(edited), 'stale')
})

test('P0-3 validate：CERT_BY_AGENT 升 error；CERT_STALE 上墙 warn', () => {
  const forged = {
    ...minimalPkg().scoreRules[0],
    certification: { by: 'agent', at: '2026-12-04T00:00:00.000Z', digest: 'x' },
  }
  const forgedReport = buildQualityReportFromPkg({
    scoreRules: [forged],
  })
  assert.ok(forgedReport.errors.some((e) => e.code === 'CERT_BY_AGENT'))
  const stale = { ...certifyElement(minimalPkg().scoreRules[0], '张专家'), weight: 0.9 }
  const staleReport = buildQualityReportFromPkg({ scoreRules: [stale] })
  assert.ok(staleReport.warnings.some((w) => w.code === 'CERT_STALE'))
  assert.ok(!staleReport.errors.some((e) => e.code === 'CERT_BY_AGENT'))
})

test('P0-3 签发门禁：认证制度启用 → 打分规则须全部认证；旧包沿用现状门槛', () => {
  // 两规则只认证一条 → ISSUE_GATE_CERT
  const twoRules = {
    scoreRules: [
      { id: 'RULE-TST-S1', name: '规则一', weight: 0.5, expression: 'min(1, f1)' },
      { id: 'RULE-TST-S2', name: '规则二', weight: 0.5, expression: 'min(1, f1)' },
    ],
    exclusionRules: [],
    skillTemplates: [
      { id: 'SKL-TST-N', name: '叙述', weights: { 'RULE-TST-S1': 0.5, 'RULE-TST-S2': 0.5 }, steps: ['候选 {candidateId}'] },
    ],
  }
  const { dir, root } = mkWorkspaceWithPkg(twoRules)
  try {
    const pkg = loadPackage(dir)
    pkg.scoreRules[0] = certifyElement(pkg.scoreRules[0], '张专家')
    savePackage(dir, pkg)
    derivePackage(dir)
    assert.equal(certificationRegimeActive(pkg), true)
    assert.throws(
      () => assertIssueReady(dir),
      (e) => e instanceof PackageStoreError && e.code === 'ISSUE_GATE_CERT',
    )
    // 全部认证 → 过闸
    pkg.scoreRules[1] = certifyElement(pkg.scoreRules[1], '张专家')
    savePackage(dir, pkg)
    derivePackage(dir)
    assert.doesNotThrow(() => assertIssueReady(dir))
  } finally {
    rmWorkspace(root)
  }
})

test('P0-3 草稿元素参与运行须显式声明（allowDraftElements），清单随结果上墙', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    // 只盖章打分规则 → 排除规则/模板/对象仍是草稿（认证制度启用，对象同口径消费）
    const pkg = loadPackage(dir)
    pkg.scoreRules[0] = certifyElement(pkg.scoreRules[0], '张专家')
    savePackage(dir, pkg)
    derivePackage(dir)
    assert.throws(
      () => runScenario(dir, 'SCN-TST-1', datasetFull()),
      (e) => e instanceof ScenarioRunError && e.code === 'DRAFT_ELEMENTS',
    )
    const result = runScenario(dir, 'SCN-TST-1', datasetFull(), { allowDraftElements: true })
    assert.equal(result.humanReviewRequired, true)
    assert.deepEqual(result.draftElements, ['OBJ-TST-A', 'OBJ-TST-B', 'RULE-TST-E1', 'SKL-TST-N'])
  } finally {
    rmWorkspace(root)
  }
})

test('P0-3 旧包（无认证位）零回归：不设声明闸、不落 draftElements', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', datasetFull())
    assert.equal(result.draftElements, undefined)
  } finally {
    rmWorkspace(root)
  }
})

test('P0-3 草稿闸与装配同口径：人审屏障跳过步的模板不参与运行，不误触 DRAFT_ELEMENTS（审查整改）', () => {
  // SKILL_RUN 落在 HUMAN_REVIEW 屏障之后 → 不参与叙述装配，也不得圈定进草稿闸
  const scenarios = [
    {
      ...minimalPkg().scenarios[0],
      pipeline: [
        { stepId: 's1', stepType: 'DATA_INGEST' },
        { stepId: 's3', stepType: 'RULE_EVALUATE', order: 'before-scoring' },
        { stepId: 's4', stepType: 'RULE_EVALUATE' },
        { stepId: 's7', stepType: 'HUMAN_REVIEW' },
        { stepId: 's5', stepType: 'SKILL_RUN', skillRefs: ['SKL-TST-N'] },
        { stepId: 's6', stepType: 'AUDIT_CHECK' },
      ],
    },
  ]
  const { dir, root } = mkWorkspaceWithPkg({ scenarios })
  try {
    // 认证制度启用：两条规则都盖章——对象仍是草稿须声明；屏障后模板 SKL-TST-N 不参与运行
    const pkg = loadPackage(dir)
    pkg.scoreRules[0] = certifyElement(pkg.scoreRules[0], '张专家')
    pkg.exclusionRules[0] = certifyElement(pkg.exclusionRules[0], '张专家')
    savePackage(dir, pkg)
    derivePackage(dir)
    const result = runScenario(dir, 'SCN-TST-1', datasetFull(), { allowDraftElements: true })
    assert.deepEqual(result.draftElements, ['OBJ-TST-A', 'OBJ-TST-B'], '对象草稿如实上墙')
    assert.ok(!result.draftElements.includes('SKL-TST-N'), '屏障跳过步的草稿模板不参与运行，不列入草稿面')
    assert.ok(!result.candidates[0].narrative.some((l) => l.includes('摘要：')), '跳过步模板未装配')
  } finally {
    rmWorkspace(root)
  }
})

/** 用覆盖件组包落盘出质量报告（不碰签发状态机）。 */
function buildQualityReportFromPkg(overrides) {
  const { dir, root } = mkWorkspaceWithPkg(overrides)
  try {
    const report = buildQualityReport(dir)
    return report
  } finally {
    rmWorkspace(root)
  }
}

test('二轮深比：认证三态聚合——certified/partial/pending（stale 计未认证）', () => {
  const mk = (certifyCount) => {
    const els = [{ id: 'a' }, { id: 'b' }, { id: 'c' }].map((e, i) =>
      i < certifyCount ? certifyElement(e, '张专家') : e,
    )
    return els
  }
  assert.equal(certificationRollup([]).status, 'pending', '空集合零认证 → pending')
  assert.equal(certificationRollup(mk(0)).status, 'pending')
  assert.equal(certificationRollup(mk(2)).status, 'partial')
  const full = certificationRollup(mk(3))
  assert.equal(full.status, 'certified')
  assert.deepEqual({ certified: full.certified, total: full.total }, { certified: 3, total: 3 })
  // stale（编辑即失效）计作未认证 → 回落 partial
  const stale = mk(3).map((e, i) => (i === 0 ? { ...e, name: '改过' } : e))
  const staleRollup = certificationRollup(stale)
  assert.equal(staleRollup.status, 'partial')
  assert.equal(staleRollup.certified, 2)
})

test('二轮深比：可见性感知徽章——未授权元素不计入他人所见认证进度', () => {
  const els = [
    certifyElement({ id: 'a', visibility: 'public' }, '张专家'),
    certifyElement({ id: 'b', visibility: 'secret' }, '张专家'),
    { id: 'c', visibility: 'secret' },
  ]
  // 全见：2/3 certified → partial
  assert.equal(certificationRollup(els).status, 'partial')
  // 只见 public：1/1 certified → certified（徽章不含无权看见的元素）
  const scoped = certificationRollup(els, { visible: (el) => el.visibility === 'public' })
  assert.equal(scoped.status, 'certified')
  assert.equal(scoped.total, 1)
  // 只见 secret：1 认证 + 1 草稿 → partial
  const secretOnly = certificationRollup(els, { visible: (el) => el.visibility === 'secret' })
  assert.equal(secretOnly.status, 'partial')
  assert.deepEqual({ certified: secretOnly.certified, total: secretOnly.total }, { certified: 1, total: 2 })
  // 可见面全未认证 → pending
  const draftOnly = certificationRollup(els, { visible: (el) => el.visibility === 'secret' && el.certification === undefined })
  assert.equal(draftOnly.status, 'pending')
})

test('断链⑧ 元素认证状态面：四面逐元素三态（certified/stale/none，stale 带原认证人回溯）', () => {
  const base = minimalPkg()
  const pkg = {
    ...base,
    objects: [certifyElement({ id: 'OBJ-A', name: 'a' }, '张专家', { note: '复核通过' })],
    scoreRules: [{ ...certifyElement({ id: 'RULE-B', name: 'b' }, '李专家'), weight: 0.9 }],
    exclusionRules: [{ id: 'EXC-C', name: 'c' }],
    skillTemplates: [],
  }
  const states = packageCertificationStates(pkg)
  assert.deepEqual(states.map((s) => [s.id, s.status]), [
    ['OBJ-A', 'certified'],
    ['RULE-B', 'stale'],
    ['EXC-C', 'none'],
  ])
  assert.equal(states[0].by, '张专家')
  assert.equal(states[0].note, '复核通过')
  assert.equal(states[1].by, '李专家', 'stale 带原认证人（编辑即失效不抹掉是谁审的）')
  assert.equal(states[2].by, undefined)
  // 可见性过滤与 rollup 同口径（可见性感知徽章）
  const scoped = packageCertificationStates(pkg, { visible: (el) => el.id !== 'RULE-B' })
  assert.deepEqual(scoped.map((s) => s.id), ['OBJ-A', 'EXC-C'])
})

test('断链⑨ 可见元素面推导（P1-4 身份切片，Auto Ontology all-or-nothing 同判）', () => {
  const pkg = {
    ...minimalPkg(),
    relations: [{ id: 'REL-R', name: 'r', from: 'OBJ-A', to: 'OBJ-B' }],
    objects: [{ id: 'OBJ-A', name: 'a' }, { id: 'OBJ-B', name: 'b' }],
    scoreRules: [
      { id: 'RULE-A', name: 'ra', weight: 0.4, expression: 'x', featureSources: { x: 'OBJ-A' } },
      { id: 'RULE-AB', name: 'rab', weight: 0.3, expression: 'y', featureSources: { y: 'REL-R' } },
      { id: 'RULE-G', name: 'rg', weight: 0.3, expression: 'z' },
    ],
    exclusionRules: [
      { id: 'EXC-B', name: 'eb', action: 'drop', condition: 'x>1', featureSources: { x: 'OBJ-B' } },
    ],
    skillTemplates: [
      { id: 'SKL-A', name: 'sa', weights: { 'RULE-A': 0.4, 'RULE-G': 0.3 } },
      { id: 'SKL-AB', name: 'sab', weights: { 'RULE-AB': 0.3 } },
    ],
  }
  // 不限域 = null（全见，现状行为不变）
  assert.equal(visibleElementIdsForScope(pkg, undefined), null)
  // 白名单 [] = 拒一切（两态防混淆）
  assert.deepEqual([...visibleElementIdsForScope(pkg, [])], [])
  // 白名单 [OBJ-A]：对象按 id；规则按引用类型 all-or-nothing（REL-* 按触碰边两端展开）；
  // 全局规则（不触类型）随非空白名单可见；模板按 weights → 规则传递闭包同判
  assert.deepEqual([...visibleElementIdsForScope(pkg, ['OBJ-A'])].sort(), [
    'OBJ-A', 'RULE-A', 'RULE-G', 'SKL-A',
  ])
  // 白名单收全类型 = 四面全见（2 对象 + 3 规则 + 1 排除 + 2 模板）
  assert.equal(visibleElementIdsForScope(pkg, ['OBJ-A', 'OBJ-B']).size, 8)
})

test('断链⑨ 外部引用 fail-closed：external REL/悬空规则键不可判 → 不放行可见（授权切片宁拒不放）', () => {
  const base = minimalPkg()
  const pkg = {
    ...base,
    meta: { ...base.meta, externalRefs: ['REL-EXT-EXT'] },
    objects: [{ id: 'OBJ-A', name: 'a' }],
    relations: [],
    scoreRules: [
      { id: 'RULE-EXT', name: 're', weight: 1, expression: 'x', featureSources: { x: 'REL-EXT-EXT' } },
    ],
    exclusionRules: [],
    skillTemplates: [{ id: 'SKL-EXT', name: 'se', weights: { 'RULE-EXT': 1 } }],
  }
  // 外部 REL-* 触碰边不可展开 → 以自身 id 入面 → 不可见（不得回退空面冒充「不触类型」全局规则）
  const visible = visibleElementIdsForScope(pkg, ['OBJ-A'])
  assert.ok(visible.has('OBJ-A'))
  assert.ok(!visible.has('RULE-EXT'), '外部 REL 规则不得 fail-open 可见')
  assert.ok(!visible.has('SKL-EXT'), '同面模板不得 fail-open 可见')
  // 悬空 weights 键（外部/缺失规则）→ 类型面不可判 → 模板不可见
  const danglingTpl = {
    ...base,
    objects: [{ id: 'OBJ-A', name: 'a' }],
    relations: [],
    scoreRules: [],
    exclusionRules: [],
    skillTemplates: [{ id: 'SKL-D', name: 'sd', weights: { 'RULE-GONE': 1 } }],
  }
  assert.ok(!visibleElementIdsForScope(danglingTpl, ['OBJ-A']).has('SKL-D'))
})

test('二轮深比：packageCertificationRollup 四面聚合（对象/打分/排除/模板）', () => {
  const pkg = minimalPkg()
  assert.equal(packageCertificationRollup(pkg).status, 'pending', '无认证位旧包 → pending')
  const partial = {
    ...pkg,
    scoreRules: [certifyElement(pkg.scoreRules[0], '张专家')],
  }
  const r = packageCertificationRollup(partial)
  assert.equal(r.status, 'partial')
  assert.equal(r.certified, 1)
  assert.equal(r.total, pkg.objects.length + pkg.scoreRules.length + pkg.exclusionRules.length + pkg.skillTemplates.length)
})
