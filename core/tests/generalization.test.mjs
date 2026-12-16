/**
 * T3 泛化协议验收（generalization）：unitKeyOf 归一、exposure 暴露台账、held-out 分桶报告、CLI 冒烟。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EXPOSURE_LEDGER_LOG,
  GENERALIZATION_SHAPE_VERSION,
  buildAblationTable,
  buildGeneralizationReport,
  buildRunRecord,
  buildTaskSignature,
  derivePackage,
  goldenDigest,
  judgeRun,
  listExposures,
  listGoldenAccess,
  recordExposure,
  runScenario,
  saveGolden,
  saveRunRecord,
  unitKeyOf,
} from '../dist/index.js'
import { REPO_ROOT, minimalPkg, mkWorkspaceWithPkg, rmWorkspace } from './helpers.mjs'

const CLI = join(REPO_ROOT, 'core', 'dist', 'cli.js')

function baseSig(over = {}) {
  return {
    scenarioId: 'SCN-A',
    packageScope: 'pkg-a@1.0.0',
    goalClass: '目标 A',
    stepShape: 'DATA_INGEST>RULE_EVALUATE',
    ruleRefs: ['RULE-A1', 'RULE-A2'],
    ruleShape: ['RULE-A1:0.5:min(1, f1):0.5', 'RULE-A2:0.5:min(1, f2):0.5'],
    skillRefs: ['SKL-A'],
    inputShape: ['p:string'],
    dataBand: 'S',
    digest: 'old-digest',
    ...over,
  }
}

let judgmentSeq = 0
function judg(runId, goldenId, opts = {}) {
  const verdict = opts.verdict ?? 'answered'
  const satisfied = opts.satisfied !== undefined ? opts.satisfied : verdict === 'answered' ? true : null
  judgmentSeq++
  return {
    kind: 'judgment',
    at: `2026-01-01T00:00:${String(judgmentSeq % 60).padStart(2, '0')}.000Z`,
    runId,
    goldenId,
    goldenSha256: opts.sha ?? `sha-${goldenId}`,
    result: {
      verdict,
      satisfied,
      expectation: opts.expectation ?? 'same_record',
      reason: 'test',
      humanReviewRequired: true,
    },
  }
}

function emptySlice(qIds = []) {
  return { questions: qIds.length, answered: 0, satisfied: 0, cannotAnswer: 0, rate: null, qIds }
}

test('unitKeyOf：跨版本/ruleShape/dataBand 不变；scenarioId/ruleRefs/skillRefs/inputShape 变即不同 unit', () => {
  const base = unitKeyOf(baseSig())
  assert.match(base, /^[0-9a-f]{64}$/)
  assert.equal(unitKeyOf(baseSig({ packageScope: 'pkg-a@2.0.0' })), base, '跨版本同 unit')
  assert.equal(unitKeyOf(baseSig({ ruleShape: ['RULE-A1:0.9:min(1, f1):0.2', 'RULE-A2:0.1:x:0.9'] })), base, 'ruleShape 变（改权重/阈值）同 unit')
  assert.equal(unitKeyOf(baseSig({ dataBand: 'L' })), base, 'dataBand 变同 unit')
  assert.equal(unitKeyOf(baseSig({ digest: 'another-digest' })), base, 'digest 不入 unitKey')
  assert.notEqual(unitKeyOf(baseSig({ scenarioId: 'SCN-B' })), base, 'scenarioId 变不同 unit')
  assert.notEqual(unitKeyOf(baseSig({ ruleRefs: ['RULE-A1', 'RULE-A3'] })), base, 'ruleRefs 变不同 unit')
  assert.notEqual(unitKeyOf(baseSig({ skillRefs: ['SKL-A', 'SKL-B'] })), base, 'skillRefs 变不同 unit')
  assert.notEqual(unitKeyOf(baseSig({ inputShape: ['p:string', 'q:int'] })), base, 'inputShape 变不同 unit')
  assert.notEqual(unitKeyOf(baseSig({ stepShape: 'DATA_INGEST>RULE_EVALUATE>SKILL_RUN' })), base, 'stepShape 变不同 unit')
  assert.notEqual(unitKeyOf(baseSig({ packageScope: 'pkg-b@1.0.0' })), base, 'packageName 变不同 unit')
})

test('exposure：append-only、坏 qId/by/purpose 拒、golden 不存在 fail-loud NOT_FOUND、不触发 golden-access 审计增长', () => {
  const work = mkdtempSync(join(tmpdir(), 'nt-gen-exp-'))
  try {
    const root = join(work, 'ws')
    mkdirSync(root, { recursive: true })
    saveGolden(root, { goldenId: 'G-EXP', expectation: 'exists' })
    const accessBefore = listGoldenAccess(root).length
    assert.equal(accessBefore, 0)

    assert.throws(() => recordExposure(root, { qId: 'Q/1', goldenId: 'G-EXP', purpose: 'train', by: 't' }), (e) => e.code === 'INVALID_ARGS')
    assert.throws(() => recordExposure(root, { qId: 'Q1', goldenId: 'G-EXP', purpose: 'train', by: '  ' }), (e) => e.code === 'INVALID_ARGS')
    assert.throws(() => recordExposure(root, { qId: 'Q1', goldenId: 'G-EXP', purpose: 'bogus', by: 't' }), (e) => e.code === 'INVALID_ARGS')
    assert.throws(() => recordExposure(root, { qId: 'Q1', goldenId: 'G-NOPE', purpose: 'train', by: 't' }), (e) => e.code === 'NOT_FOUND')

    const e1 = recordExposure(root, { qId: 'Q1', goldenId: 'G-EXP', purpose: 'train', by: 'tester', packageScope: 'pkg-a@1.0.0', note: 'n1' })
    assert.equal(e1.kind, 'exposure')
    assert.equal(e1.goldenSha256, goldenDigest(root, 'G-EXP'))
    assert.match(e1.at, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(e1.purpose, 'train')
    const e2 = recordExposure(root, { qId: 'Q2', goldenId: 'G-EXP', purpose: 'repair', by: 'tester', repairId: 'RPR-abc' })
    assert.equal(e2.repairId, 'RPR-abc')
    assert.equal(e2.packageScope, undefined)

    const lines = readFileSync(join(root, 'evals', EXPOSURE_LEDGER_LOG), 'utf8').trim().split('\n')
    assert.equal(lines.length, 2, 'append-only 追加两行')
    const list = listExposures(root)
    assert.equal(list.length, 2)
    assert.deepEqual(list.map((x) => x.qId), ['Q1', 'Q2'])
    assert.equal(listGoldenAccess(root).length, 0, 'recordExposure 不得触发 golden-access 审计增长')
    assert.deepEqual(listExposures(join(work, 'nope')), [])
  } finally {
    rmWorkspace(work)
  }
})

test('buildGeneralizationReport：分桶/粘性 tainted/unknownUnit 独立分母/unattributed/unjudged/cannot_answer 不进分母', () => {
  const questions = [
    { qId: 'Q0', goldenId: 'G0', unitKey: 'u1' },
    { qId: 'Q1', goldenId: 'G1', unitKey: 'u1' },
    { qId: 'Q2', goldenId: 'G2', unitKey: 'u2' },
    { qId: 'Q2C', goldenId: 'G2C', unitKey: 'u2' },
    { qId: 'Q3', goldenId: 'G3', unitKey: null },
    { qId: 'Q4', goldenId: 'G4', unitKey: 'u1' },
    { qId: 'Q5', goldenId: 'G5', unitKey: 'u2' },
  ]
  const judgments = [
    judg('r0', 'G0', { satisfied: true }),
    judg('r1', 'G1', { satisfied: true }),
    judg('r2', 'G2', { satisfied: false }),
    judg('r2c', 'G2C', { verdict: 'cannot_answer' }),
    judg('r3', 'G3', { satisfied: true }),
    judg('r4', 'G4', { satisfied: true }), // 虽满足，但被 exposure 粘性移出全部桶
    judg('rx', 'G-UNK', { satisfied: true }), // manifest 未登记 → unattributed
  ]
  const exposures = [
    { kind: 'exposure', at: '2026-01-01T00:00:00.000Z', qId: 'Q0', goldenId: 'G0', goldenSha256: 's', purpose: 'train', by: 't' },
    { kind: 'exposure', at: '2026-01-01T00:00:01.000Z', qId: 'Q4', goldenId: 'G4', goldenSha256: 's', purpose: 'repair', by: 't' },
  ]
  const report = buildGeneralizationReport({
    questions,
    judgments,
    exposures,
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(report.shapeVersion, GENERALIZATION_SHAPE_VERSION)
  assert.equal(report.generatedAt, '2026-01-02T03:04:05.000Z')
  assert.deepEqual(report.trainUnits, ['u1'])
  assert.deepEqual(report.slices.sameUnit, { questions: 1, answered: 1, satisfied: 1, cannotAnswer: 0, rate: 1, qIds: ['Q1'] })
  assert.deepEqual(report.slices.crossUnit, { questions: 2, answered: 1, satisfied: 0, cannotAnswer: 1, rate: 0, qIds: ['Q2', 'Q2C'] })
  assert.deepEqual(report.slices.unknownUnit, { questions: 1, answered: 1, satisfied: 1, cannotAnswer: 0, rate: 1, qIds: ['Q3'] })
  assert.deepEqual(report.tainted.map((x) => x.qId), ['Q0', 'Q4'])
  assert.match(report.tainted[0].reason, /exposure/)
  assert.match(report.tainted[0].reason, /train/)
  assert.deepEqual(report.unattributed.map((x) => x.goldenId), ['G-UNK'])
  assert.equal(report.perQuestion.find((x) => x.qId === 'Q0').bucket, 'tainted')
  assert.equal(report.perQuestion.find((x) => x.qId === 'Q4').bucket, 'tainted')
  assert.equal(report.perQuestion.find((x) => x.qId === 'Q1').bucket, 'same-unit')
  assert.equal(report.perQuestion.find((x) => x.qId === 'Q2C').bucket, 'cross-unit')
  assert.equal(report.perQuestion.find((x) => x.qId === 'Q3').bucket, 'unknown-unit')
  assert.equal(report.perQuestion.find((x) => x.qId === 'Q3').unitKey, null)
  assert.equal(report.perQuestion.find((x) => x.qId === 'Q5').bucket, 'unjudged')
  assert.equal(report.perQuestion.find((x) => x.qId === 'Q5').verdict, null)
  assert.equal(report.perQuestion.find((x) => x.qId === 'Q5').runId, null)
  assert.equal(report.perQuestion.find((x) => x.qId === 'Q1').runId, 'r1', 'perQuestion.runId 记所采判定来源')
  assert.equal(report.perQuestion.find((x) => x.qId === 'Q3').runId, 'r3')
  assert.ok(report.gaps.some((g) => g.includes('exposure')), 'gaps 须如实写 exposure 口径局限')
  assert.ok(report.gaps.some((g) => g.includes('unknownUnit')), 'gaps 须如实写 unknownUnit 口径')
  assert.ok(report.gaps.some((g) => g.includes('ablation')), 'gaps 须如实写与 ablation 计数差异')

  // 无 exposures：trainUnits=[]，全部已知 unit 题落 crossUnit；缺 protocol 的题 unknownUnit；now 缺省 generatedAt=null
  const noExp = buildGeneralizationReport({
    questions: [
      { qId: 'A', goldenId: 'GA', unitKey: 'ua' },
      { qId: 'B', goldenId: 'GB' },
    ],
    judgments: [judg('ra', 'GA', { satisfied: true }), judg('rb', 'GB', { satisfied: false })],
    exposures: [],
  })
  assert.equal(noExp.generatedAt, null)
  assert.deepEqual(noExp.trainUnits, [])
  assert.deepEqual(noExp.slices.crossUnit, { questions: 1, answered: 1, satisfied: 1, cannotAnswer: 0, rate: 1, qIds: ['A'] })
  assert.deepEqual(noExp.slices.unknownUnit, { questions: 1, answered: 1, satisfied: 0, cannotAnswer: 0, rate: 0, qIds: ['B'] })
  assert.ok(noExp.gaps.some((g) => g.includes('trainUnits=[]')))
})

test('buildGeneralizationReport：按 (runId,goldenId) 取 active-sha 最新一条（不重复计数、旧 sha 不入分母）', () => {
  const report = buildGeneralizationReport({
    questions: [{ qId: 'Q1', goldenId: 'G1', unitKey: 'u' }],
    judgments: [
      judg('r1', 'G1', { sha: 'old-sha', satisfied: false }),
      judg('r1', 'G1', { sha: 'new-sha', satisfied: false }),
      judg('r1', 'G1', { sha: 'new-sha', satisfied: true }),
    ],
    exposures: [],
  })
  assert.deepEqual(report.slices.crossUnit, { questions: 1, answered: 1, satisfied: 1, cannotAnswer: 0, rate: 1, qIds: ['Q1'] })
  assert.equal(report.perQuestion[0].satisfied, true, 'active-sha 下取最新一条（最后一条）')
  assert.equal(report.perQuestion[0].runId, 'r1')
})

test('buildGeneralizationReport：多 runId 指向同一 goldenId → fail-loud（提示按条件/版本分开传）；同 run 内 --force 重判仍最新', () => {
  assert.throws(
    () => buildGeneralizationReport({
      questions: [{ qId: 'Q1', goldenId: 'G1', unitKey: 'u' }],
      judgments: [
        judg('r-gold', 'G1', { satisfied: true }),
        judg('r-noise', 'G1', { satisfied: false }),
      ],
      exposures: [],
    }),
    (e) => e.code === 'INVALID_ARGS' && /多个 runId/.test(e.message) && /分开传/.test(e.message),
  )
  // 单 run 内同 golden 的 --force 重判（多条 active-sha）仍不报错且按最新一条计
  const ok = buildGeneralizationReport({
    questions: [{ qId: 'Q1', goldenId: 'G1', unitKey: 'u' }],
    judgments: [judg('r1', 'G1', { sha: 's', satisfied: false }), judg('r1', 'G1', { sha: 's', satisfied: true })],
    exposures: [],
  })
  assert.equal(ok.slices.crossUnit.satisfied, 1)
  assert.equal(ok.perQuestion[0].runId, 'r1')
  assert.ok(ok.gaps.some((g) => g.includes('多个 runId') && g.includes('fail-loud')), 'gaps 同步多 run fail-loud 口径')
})

test('buildGeneralizationReport：无重复判定时 satisfied/answered 与 buildAblationTable(...).accuracy 逐值一致', () => {
  const mkRun = (runId) => ({
    runId,
    package: { name: 'p', version: '1.0.0' },
    scenarioId: 'SCN-A',
    startedAt: '2026-01-01T00:00:00.000Z',
    datasetDigest: 'd',
    datasetSummary: { objects: 0, relations: 0, behaviors: 0, candidates: 0 },
    redlines: [],
    result: {
      scenarioId: 'SCN-A',
      runId,
      startedAt: '2026-01-01T00:00:00.000Z',
      candidates: [],
      excluded: [],
      humanReviewRequired: true,
      reviewGate: { threshold: 0.75, required: true, requireReviewFor: [] },
      ruleHitLog: [],
      audit: { checks: [], forbiddenPhraseHits: [], passed: true },
    },
    savedAt: '2026-01-01T00:00:01.000Z',
  })
  const runs = [mkRun('rA'), mkRun('rB'), mkRun('rC')]
  const judgments = [
    judg('rA', 'GA', { satisfied: true }),
    judg('rB', 'GB', { satisfied: false }),
    judg('rC', 'GC', { verdict: 'cannot_answer' }),
  ]
  const questions = [
    { qId: 'QA', goldenId: 'GA', unitKey: 'uc' },
    { qId: 'QB', goldenId: 'GB', unitKey: 'uc' },
    { qId: 'QC', goldenId: 'GC', unitKey: 'uc' },
  ]
  const report = buildGeneralizationReport({ questions, judgments, exposures: [] })
  assert.equal(report.slices.crossUnit.questions, 3)
  assert.equal(report.slices.crossUnit.answered, 2)
  assert.equal(report.slices.crossUnit.satisfied, 1)
  assert.equal(report.slices.crossUnit.cannotAnswer, 1)
  assert.equal(report.slices.crossUnit.rate, 0.5)
  assert.equal(report.slices.sameUnit.questions, 0)
  assert.equal(report.slices.unknownUnit.questions, 0)

  const rows = buildAblationTable(runs, judgments)
  const sum = rows.reduce(
    (acc, row) => {
      if (row.accuracy !== null) {
        acc.answered += row.accuracy.answered
        acc.satisfied += row.accuracy.satisfied
        acc.cannotAnswer += row.accuracy.cannotAnswer
      }
      return acc
    },
    { answered: 0, satisfied: 0, cannotAnswer: 0 },
  )
  assert.equal(report.slices.crossUnit.answered, sum.answered)
  assert.equal(report.slices.crossUnit.satisfied, sum.satisfied)
  assert.equal(report.slices.crossUnit.cannotAnswer, sum.cannotAnswer)
})

test('CLI 冒烟：runs unit / expose / generalization（临时 workspace + 题集目录）', () => {
  const { dir, root: pkgRoot } = mkWorkspaceWithPkg()
  const work = mkdtempSync(join(tmpdir(), 'nt-gen-cli-'))
  const root = join(work, 'cli-root')
  try {
    derivePackage(dir)
    const dataset = {
      objects: [{ id: 'a1', type: 'OBJ-TST-A', attrs: { a1: 'x', a2: 'x' } }],
      relations: [],
      behaviors: [{ id: 'e1', type: 'BHV-TST-X', anchorRef: 'a1', objectRef: 'a1', occurredAt: '2026-01-01T00:00:00Z' }],
      candidates: [{ candidateId: 'c1', objectRef: 'a1', features: { f1: 0.8 }, tags: [] }],
      provenance: 'file',
    }
    const dataFile = join(work, 'data.json')
    writeFileSync(dataFile, JSON.stringify(dataset), 'utf8')

    // runs unit（幂等）
    const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
    const u1 = runCli(['runs', 'unit', '--dir', dir, '--scenario', 'SCN-TST-1', '--data', dataFile])
    assert.equal(u1.status, 0, u1.stderr)
    const unitA = JSON.parse(u1.stdout)
    const u2 = runCli(['runs', 'unit', '--dir', dir, '--scenario', 'SCN-TST-1', '--data', dataFile])
    assert.equal(u2.status, 0, u2.stderr)
    assert.deepEqual(JSON.parse(u2.stdout), unitA, 'runs unit 幂等')
    assert.equal(existsSync(join(root, 'packages')), false, 'cmdRuns 不得因构造 PackageWorkspace 建 packages 目录')

    // 未知 scenario：统一 dsh-onto 错误文案（不吐裸 Node 栈）
    const badScenario = runCli(['runs', 'unit', '--dir', dir, '--scenario', 'SCN-NOPE', '--data', dataFile])
    assert.notEqual(badScenario.status, 0)
    assert.match(badScenario.stderr, /dsh-onto: scenario not found: SCN-NOPE/)
    assert.equal(/^\s+at\s/m.test(badScenario.stderr), false, '不吐裸 Node 栈')

    // 全新 root：runs unit 不建目录；需要在 root 里读数据的只读/失败命令也不得产生目录副作用
    const freshRoot = join(work, 'fresh-root')
    const unitFresh = runCli(['runs', 'unit', '--root', freshRoot, '--dir', dir, '--scenario', 'SCN-TST-1', '--data', dataFile])
    assert.equal(unitFresh.status, 0, unitFresh.stderr)
    assert.equal(existsSync(freshRoot), false, 'runs unit 不得创建 root 目录')
    const genFresh = runCli(['runs', 'generalization', 'run-notexist01', '--root', freshRoot, '--questions', join(work, 'q-nope')])
    assert.notEqual(genFresh.status, 0)
    const repFresh = runCli(['runs', 'repair', 'propose', '--root', freshRoot, '--dir', dir, '--run', 'run-notexist01', '--golden', 'G-NOPE', '--by', 't'])
    assert.notEqual(repFresh.status, 0)
    const expFresh = runCli(['runs', 'expose', '--root', freshRoot, '--q', 'Q1', '--golden', 'G-NOPE', '--purpose', 'train', '--by', 't'])
    assert.notEqual(expFresh.status, 0)
    assert.equal(existsSync(freshRoot), false, '只读/失败路径不得在全新 root 建任何目录/文件')
    const pkg = minimalPkg()
    const sig = buildTaskSignature({
      pkg: { ...pkg, meta: { ...pkg.meta } },
      scenarioId: 'SCN-TST-1',
      datasetSummary: { objects: 1, relations: 0, behaviors: 1, candidates: 1 },
    })
    assert.equal(unitA.unitKey, unitKeyOf(sig))
    assert.equal(unitA.packageScope, 'test-pkg@1.0.0')
    assert.equal(unitA.scenarioId, 'SCN-TST-1')
    assert.match(unitA.datasetDigest, /^[0-9a-f]{64}$/)

    // Golden + 运行留痕 + 判定（供 generalization 冒烟）
    saveGolden(root, { goldenId: 'G-CLI', expectation: 'exists' })
    const result = runScenario(dir, 'SCN-TST-1', dataset)
    const rec = buildRunRecord({ package: { name: 'test-pkg', version: '1.0.0' }, dataset, result, redlines: [] })
    saveRunRecord(root, rec)
    judgeRun(root, { runId: rec.runId, goldenId: 'G-CLI', by: 'tester' })

    const qdir = join(work, 'questions')
    mkdirSync(qdir, { recursive: true })
    writeFileSync(
      join(qdir, 'manifest.json'),
      JSON.stringify([{ qId: 'Q1', goldenId: 'G-CLI', question: 'ignored' }], null, 2),
      'utf8',
    )

    // 缺 protocol → 该题 unknownUnit
    const gNoProto = runCli(['runs', 'generalization', rec.runId, '--root', root, '--questions', qdir])
    assert.equal(gNoProto.status, 0, gNoProto.stderr)
    const rep0 = JSON.parse(gNoProto.stdout)
    assert.deepEqual(rep0.slices.unknownUnit.qIds, ['Q1'])
    assert.equal(rep0.generatedAt !== null, true)

    // 写 protocol.json 且无 exposure → Q1 落 crossUnit（无训练 unit，trainUnits=[]）
    writeFileSync(
      join(qdir, 'protocol.json'),
      JSON.stringify({ version: 1, units: { Q1: { unitKey: unitA.unitKey, packageScope: unitA.packageScope, scenarioId: unitA.scenarioId, datasetDigest: unitA.datasetDigest } } }, null, 2),
      'utf8',
    )
    const gCross = runCli(['runs', 'generalization', rec.runId, '--root', root, '--questions', qdir])
    assert.equal(gCross.status, 0, gCross.stderr)
    const repCross = JSON.parse(gCross.stdout)
    assert.deepEqual(repCross.slices.crossUnit.qIds, ['Q1'])
    assert.deepEqual(repCross.trainUnits, [])
    assert.deepEqual(repCross.tainted, [])

    // runs expose（不触发 golden-access 审计增长）；随后 Q1 粘性 tainted 且其 unit 进 trainUnits
    const accessBefore = listGoldenAccess(root).length
    const ex = runCli(['runs', 'expose', '--root', root, '--q', 'Q1', '--golden', 'G-CLI', '--purpose', 'repair', '--by', 'tester'])
    assert.equal(ex.status, 0, ex.stderr)
    assert.equal(JSON.parse(ex.stdout).kind, 'exposure')
    assert.equal(listGoldenAccess(root).length, accessBefore, 'expose 不读金标内容、不增 golden-access')

    const gProc = runCli(['runs', 'generalization', rec.runId, '--root', root, '--questions', qdir])
    assert.equal(gProc.status, 0, gProc.stderr)
    const rep1 = JSON.parse(gProc.stdout)
    assert.deepEqual(rep1.tainted.map((x) => x.qId), ['Q1'])
    assert.deepEqual(rep1.slices.crossUnit.qIds, [])
    assert.deepEqual(rep1.trainUnits, [unitA.unitKey])
    assert.equal(rep1.perQuestion.find((x) => x.qId === 'Q1').runId, rec.runId, 'CLI 报告 perQuestion 带所采判定 runId')
    assert.equal(existsSync(join(root, 'packages')), false, 'runs expose/generalization 不得在 root 建 packages 目录')

    // 裸写可选值旗标 → fail-loud（不静默当未传）
    const bareNote = runCli(['runs', 'expose', '--root', root, '--q', 'Q1', '--golden', 'G-CLI', '--purpose', 'train', '--by', 'tester', '--note'])
    assert.notEqual(bareNote.status, 0)
    assert.match(bareNote.stderr, /--note 需要值/)
    const bareProto = runCli(['runs', 'generalization', rec.runId, '--root', root, '--questions', qdir, '--protocol'])
    assert.notEqual(bareProto.status, 0)
    assert.match(bareProto.stderr, /--protocol 需要路径值/)

    // 多 runId 指向同一 goldenId → fail-loud（提示按条件/版本分开传）
    const result2 = { ...result, runId: 'run-second01' }
    const rec2 = buildRunRecord({ package: { name: 'test-pkg', version: '1.0.0' }, dataset, result: result2, redlines: [] })
    saveRunRecord(root, rec2)
    judgeRun(root, { runId: rec2.runId, goldenId: 'G-CLI', by: 'tester' })
    const multi = runCli(['runs', 'generalization', rec.runId, rec2.runId, '--root', root, '--questions', qdir])
    assert.notEqual(multi.status, 0)
    assert.match(multi.stderr, /多个 runId/)
    assert.match(multi.stderr, /分开传/)

    // manifest 缺 goldenId → fail-loud 带明确报错
    const badDir = join(work, 'badq')
    mkdirSync(badDir, { recursive: true })
    writeFileSync(join(badDir, 'manifest.json'), JSON.stringify([{ qId: 'Q1' }]), 'utf8')
    const bad = runCli(['runs', 'generalization', rec.runId, '--root', root, '--questions', badDir])
    assert.notEqual(bad.status, 0)
    assert.match(bad.stderr, /goldenId/)
  } finally {
    rmWorkspace(work)
    rmWorkspace(pkgRoot)
  }
})
