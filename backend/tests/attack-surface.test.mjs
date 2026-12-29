/**
 * 攻击面回归清单（round-13）：把 12 轮评审固化过的变体与本轮修复收进单表，
 * 防线改动必须全表重放。覆盖：收权 deny-by-default、出口契约、禁语脱敏组合、
 * 派生门禁、skills 去重确定性。末节按 tool-face-policy 不变量（I1–I5）穷举
 * 路径/禁语同族等价类——发现一类问题即整族补测，不再逐旁路点名。
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import {
  OntoRuntime,
  ReleaseStore,
  currentRuntimeContext,
  enableStrictReleaseMode,
  provideRuntimeContext,
  runAccessBinding,
  runtimeContextForHost,
} from '@dsh-onto/runtime'
import { copyRepoKnowledge, minimalPkg } from '../../core/tests/helpers.mjs'
import {
  AgentToolError,
  assertBatchContract,
  assertDiffContract,
  assertNoForbiddenPhrases,
  assertRunContract,
  asToolError,
  collectPhrases,
  enforceOutputPolicy,
  rememberPhrases,
  renderBatchText,
  renderExportText,
  renderRunDiffText,
  renderRunText,
  retreatPhraseEcho,
  toolExecute,
} from '../dist/agent-policy.js'
import {
  assertDatasetGranted,
  grantGuardDecision,
  readToolContracts,
  ONTOOL_NAMES,
} from '../dist/agent-grants.js'
import {
  browseDatasetPage,
  executeExpandEntity as executeExpandEntityImpl,
  executeProjectFeatures as executeProjectFeaturesImpl,
  exportSummaryOf,
  loadDatasetFromArgs,
  loadToolPackage as loadToolPackageImpl,
  redlinesForRuns,
  renderBrowseText,
  renderExpandText,
  renderProjectText,
  runScenarioBatch,
  validateDatasetShape,
  validateRunSeedIds,
  apply as applyTools,
  applyRun,
} from '../dist/agent-tools.js'
import { dedupeSkillNames, isCurrentWinner, pickSkillSources, renderModelingGuideBody, renderSkillBody } from '../dist/agent-skills.js'
import { actionDigest, digestDraftBatch, requestHostApproval } from '../dist/agent-approval.js'
import { businessPolicy, clipDatasetForScope, requireBizAuth } from '../dist/business-policy.js'
import {
  digestAction,
  executeBehaviorAction,
  loadActionRecord,
  registerActionConnector,
} from '../dist/action-executor.js'
import { actionStoreFor, closeActionStore } from '../dist/action-store.js'
import { createExtApiConnector } from '../dist/action-connector-ext.js'
import { createExtDataConnector } from '../dist/data-source-ext.js'
import { DataSourceRegistry } from '../dist/data-sources.js'
import {
  PackageStoreError,
  PackageWorkspace,
  buildRunRecord,
  compareRunRecords,
  deriveFeatures,
  derivePackage,
  expandEntity,
  exportAuditPackage,
  loadPackage,
  loadRunRecord,
  projectFeatures,
  runScenario,
  savePackage,
  saveRunRecord,
  validatePackageDir,
  writeSourceFile,
} from '@dsh-onto/core'

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const AML_DIR = join(REPO, 'packages', 'aml', '1.0.0')
const AML_RUN = join(REPO, 'examples', 'aml-run.json')
// datasetPath 工作目录围栏（tool-face-policy P2.1）：测试显式指定围栏根为仓库根。
const BASE = { baseDir: REPO }

/** 活动版绑定探针（M4 整族统一收口）：测试直调同参补 releases（未受管包放行）——实现面必传，防绕过单点闸。 */
const releasesFor = (ws) => new ReleaseStore({ root: join(tmpdir(), 'dsh-onto-relprobe-attack'), workspace: ws })
const executeExpandEntity = (args, deps) => executeExpandEntityImpl(args, { ...deps, releases: releasesFor(deps.ws) })
const executeProjectFeatures = (args, deps) => executeProjectFeaturesImpl(args, { ...deps, releases: releasesFor(deps.ws) })
const loadToolPackage = (ws, name, version) => loadToolPackageImpl(ws, name, version, releasesFor(ws))

function expectCode(fn, code) {
  try {
    fn()
  } catch (e) {
    assert.ok(e instanceof AgentToolError, `期望 AgentToolError，得到 ${e}`)
    assert.equal(e.code, code)
    return
  }
  assert.fail(`期望抛出 ${code}`)
}

/* ── 出口契约：非有限证据分拦截 ─────────────────────────────────────── */

test('出口契约：evidenceChains score 为 Infinity/NaN 即 INVALID_TOOL_OUTPUT', () => {
  const dataset = loadDatasetFromArgs({ datasetPath: AML_RUN }, BASE)
  const good = runScenario(AML_DIR, 'SCN-AML-FIND-CLUES', dataset)
  assert.doesNotThrow(() => assertRunContract(good))
  for (const bad of [Number.POSITIVE_INFINITY, Number.NaN]) {
    const tampered = {
      ...good,
      candidates: good.candidates.map((c, i) =>
        i === 0
          ? { ...c, evidenceChains: c.evidenceChains.map((e, j) => (j === 0 ? { ...e, score: bad } : e)) }
          : c,
      ),
    }
    expectCode(() => assertRunContract(tampered), 'INVALID_TOOL_OUTPUT')
  }
  const nullEntry = {
    ...good,
    candidates: good.candidates.map((c, i) => (i === 0 ? { ...c, evidenceChains: [null] } : c)),
  }
  expectCode(() => assertRunContract(nullEntry), 'INVALID_TOOL_OUTPUT')
})

/* ── 类型段伪托：形状校验 + 收权兜底双层 ───────────────────────────── */

test('类型段伪托：dataset 声明 type 夹冒号（object/relation/behavior）一律 INVALID_ARGS', () => {
  expectCode(
    () => validateDatasetShape({ objects: [{ id: 'g1', type: 'OBJ-AML-ACCOUNT:PWNED' }], relations: [], candidates: [] }),
    'INVALID_ARGS',
  )
  expectCode(
    () =>
      validateDatasetShape({
        objects: [],
        relations: [{ id: 'r1', type: 'REL-AML-HOLDS:X', from: 'a', to: 'b' }],
        candidates: [],
      }),
    'INVALID_ARGS',
  )
  expectCode(
    () =>
      validateDatasetShape({
        objects: [],
        relations: [],
        behaviors: [{ id: 'b1', type: 'BHV-AML-TRANSFER:Y', anchorRef: 'a', objectRef: 'a', occurredAt: 't' }],
        candidates: [],
      }),
    'INVALID_ARGS',
  )
})

test('类型段伪托兜底：绕过形状校验直调收权（声明类型夹冒号）→ OBJECT_NOT_GRANTED', () => {
  const contracts = readToolContracts(AML_DIR)
  const ds = {
    // 攻击形态：实例 g1 声明已收权类型 + 冒号尾巴；grantSubject 二次剥段会截成已收权前缀
    objects: [{ id: 'g1', type: 'OBJ-AML-ACCOUNT:PWNED' }],
    relations: [],
    candidates: [{ candidateId: 'c1', objectRef: 'g1', features: {}, tags: [] }],
  }
  expectCode(() => assertDatasetGranted(ds, contracts), 'OBJECT_NOT_GRANTED')
})

/* ── 禁语脱敏：组合路径（execute 深脱敏 → render 幂等） ──────────────── */

test('禁语组合：canonical 深走全字段 + render 不回显 + 二次脱敏幂等', () => {
  const dataset = loadDatasetFromArgs({ datasetPath: AML_RUN }, BASE)
  const base = runScenario(AML_DIR, 'SCN-AML-FIND-CLUES', dataset)
  const phrase = '确定为洗钱'
  const raw = {
    ...base,
    candidates: base.candidates.map((c, i) =>
      i === 0
        ? {
            ...c,
            narrative: [...c.narrative, `叙述${phrase}`],
            evidenceChains: [...c.evidenceChains, { ruleId: 'RULE-AML-SCORE-FANOUT', score: 0.5, evidence: `证据${phrase}` }],
            pendingChecks: [...c.pendingChecks, { note: `待核实${phrase}` }],
          }
        : c,
    ),
    audit: {
      ...base.audit,
      checks: [{ check: 'X', closed: false, detail: `明细${phrase}`, ts: 't' }],
      forbiddenPhraseHits: [{ phrase, where: 'candidates[0].narrative[0]' }],
    },
  }

  const masked = enforceOutputPolicy(raw)
  // canonical 全字段深走：结构面任何字符串面都不回显短语本体
  assert.ok(!JSON.stringify(masked).includes(phrase), 'canonical 结构面泄漏短语')
  // count/where 保留
  assert.equal(masked.audit.forbiddenPhraseHits.length, 1)
  assert.equal(masked.audit.forbiddenPhraseHits[0].where, 'candidates[0].narrative[0]')
  assert.equal(masked.humanReviewRequired, true)
  // 输入（core/wire 人审面）不被改写
  assert.ok(JSON.stringify(raw).includes(phrase), '入参不得被改写（core/wire 保留原文）')

  // render 接 execute 脱敏后的值（组合路径）：不再回显，标记在场
  const text = renderRunText(masked)
  assert.ok(!text.includes(phrase), 'render 组合路径泄漏短语')
  assert.ok(text.includes('【禁语已脱敏】'), '脱敏标记在场')
  assert.match(text, /禁语扫描: 1 命中/)

  // 幂等：二次脱敏同引用（全部命中已是标记），render 不改写标记
  assert.equal(enforceOutputPolicy(masked), masked)
  assert.equal(renderRunText(masked), text)
})

test('禁语自嵌：短语为标记子串（如「脱敏」）时换标记仍零残留', () => {
  const phrase = '脱敏'
  const raw = {
    scenarioId: 'S', runId: 'R', startedAt: 't',
    candidates: [{
      candidateId: 'C1', objectRef: 'g1', riskScore: 0.5, hitRuleIds: [],
      evidenceChains: [], pendingChecks: [{ note: `含${phrase}的备注` }],
      pendingVerification: false, narrative: [`含${phrase}的叙述`],
    }],
    excluded: [], humanReviewRequired: true,
    reviewGate: { threshold: 0.5, required: true, requireReviewFor: [] },
    ruleHitLog: [],
    audit: {
      checks: [],
      forbiddenPhraseHits: [{ phrase, where: 'candidates[0].narrative[0]' }],
      passed: false,
    },
  }
  const masked = enforceOutputPolicy(raw)
  assert.ok(!JSON.stringify(masked).includes(phrase), '标记含短语子串时必须换标记，不得自嵌残留')
  const text = renderRunText(masked)
  assert.ok(!text.includes(phrase))
  // 默认标记含「脱敏」→ 必须选中备选标记
  assert.ok(!JSON.stringify(masked).includes('【禁语已脱敏】'), '默认标记含命中短语时须退避')
})

/* ── round-13 复审修复：ID 回指面 / 嵌套幂等 / 标记短语 ─────────────────── */

const rawRun = (phrase, extra = {}) => ({
  scenarioId: 'S', runId: 'R', startedAt: 't',
  candidates: [{
    candidateId: 'C1', objectRef: 'g1', riskScore: 0.5, hitRuleIds: ['RULE-AML-001'],
    evidenceChains: [], pendingChecks: [],
    pendingVerification: false, narrative: [`叙述${phrase}`],
  }],
  excluded: [], humanReviewRequired: true,
  reviewGate: { threshold: 0.5, required: true, requireReviewFor: [] },
  ruleHitLog: [],
  audit: {
    checks: [],
    forbiddenPhraseHits: [{ phrase, where: 'candidates[0].narrative[0]' }],
    passed: false,
  },
  ...extra,
})

test('ID 回指面不改写：ruleId/objectRef/candidateId 脱敏后原样（工具层不改写命中）', () => {
  const phrase = '确定为洗钱'
  const raw = rawRun(phrase)
  const masked = enforceOutputPolicy(raw)
  assert.deepEqual(masked.candidates[0].hitRuleIds, ['RULE-AML-001'], 'hitRuleIds 不得被脱敏改写')
  assert.equal(masked.candidates[0].objectRef, 'g1', 'objectRef 不得被脱敏改写')
  assert.equal(masked.candidates[0].candidateId, 'C1', 'candidateId 不得被脱敏改写')
  assert.ok(!JSON.stringify(masked).includes(phrase), '叙述面仍须脱敏')
})

test('禁语撞入 ID 面（禁语⊂ruleId）fail-loud：拒绝产出且错误消息不回显短语', () => {
  const phrase = 'AML' // 构造形态：禁语为 ruleId 子串
  const raw = rawRun(phrase)
  let err
  try {
    enforceOutputPolicy(raw)
  } catch (e) {
    err = e
  }
  assert.ok(err instanceof AgentToolError, '不改写与零容忍不可兼得时必须受控失败')
  assert.equal(err.code, 'INVALID_TOOL_OUTPUT')
  assert.ok(!err.message.includes(phrase), `错误消息不得回显短语: ${err.message}`)
})

test('嵌套禁语：长短语对同现整字段重遮（不留「该+标记」残片），二次脱敏同引用', () => {
  const shortP = '账户涉嫌洗钱'
  const longP = '该账户涉嫌洗钱'
  const raw = rawRun(longP, {
    audit: {
      checks: [],
      forbiddenPhraseHits: [
        { phrase: shortP, where: 'a' },
        { phrase: longP, where: 'b' },
      ],
      passed: false,
    },
  })
  raw.candidates[0].narrative = [`短语 ${shortP} 与长语 ${longP} 同现`]
  const masked = enforceOutputPolicy(raw)
  const json = JSON.stringify(masked)
  assert.ok(!json.includes(shortP) && !json.includes(longP), '嵌套短语对均须清除')
  assert.ok(!json.includes('该【'), '长语优先替换，不得留「该+标记」残片')
  assert.equal(enforceOutputPolicy(masked), masked, '二次脱敏同引用（phrase 空化锚点）')
})

test('禁语恰为占位标记时仍脱敏（不因标记过滤而原样留存）', () => {
  const phrase = '【禁语已脱敏】' // 构造形态：禁语字面即默认标记
  const raw = rawRun(phrase)
  const masked = enforceOutputPolicy(raw)
  const json = JSON.stringify(masked)
  assert.ok(!json.includes(phrase), '标记字面作为禁语时必须换标记清除')
  const text = renderRunText(masked)
  assert.ok(!text.includes(phrase))
})

/* ── 派生门禁：工具面单一收口（loadToolPackage） ────────────────────── */

test('门禁：干净包加载成功；未派生/篡改源/不存在分别受控失败', () => {
  const repoWs = new PackageWorkspace(REPO)
  const pkg = loadToolPackage(repoWs, 'aml-analysis', '1.0.0')
  assert.equal(pkg.meta.name, 'aml-analysis')

  // 未派生：复制源但去掉 derived/ → DERIVED_DRIFT（missing manifest）；不存在 → NOT_FOUND
  const baseNever = mkdtempSync(join(tmpdir(), 'onto-gate-never-'))
  try {
    const ws = new PackageWorkspace(baseNever)
    const never = ws.versionDir('aml-analysis', '1.0.0')
    cpSync(AML_DIR, never, { recursive: true })
    rmSync(join(never, 'derived'), { recursive: true, force: true })
    expectCode(() => loadToolPackage(ws, 'aml-analysis', '1.0.0'), 'DERIVED_DRIFT')
    expectCode(() => loadToolPackage(ws, 'no-such-pkg', '9.9.9'), 'NOT_FOUND')
  } finally {
    rmSync(baseNever, { recursive: true, force: true })
  }

  // 篡改源（派生后改 package.yaml）→ DERIVED_DRIFT（fingerprint mismatch），不泄绝对路径
  const baseTamper = mkdtempSync(join(tmpdir(), 'onto-gate-tamper-'))
  try {
    const ws = new PackageWorkspace(baseTamper)
    const dir = ws.versionDir('aml-analysis', '1.0.0')
    cpSync(AML_DIR, dir, { recursive: true })
    // 注释不参与（package.yaml 走 YAML 规范化指纹）——改实质字段触发 mismatch
    writeFileSync(join(dir, 'package.yaml'), 'xTamper: 1\n', { flag: 'a' })
    let gateErr
    try {
      loadToolPackage(ws, 'aml-analysis', '1.0.0')
    } catch (e) {
      gateErr = e
    }
    assert.ok(gateErr instanceof AgentToolError, '篡改源应触发门禁')
    assert.equal(gateErr.code, 'DERIVED_DRIFT')
    assert.ok(!gateErr.message.includes(baseTamper), '门禁错误不得回显绝对路径')
  } finally {
    rmSync(baseTamper, { recursive: true, force: true })
  }
})

test('M4 不变量：活动版绑定单点收口——取包必先认活动版，调用点不得绕过单点闸', () => {
  const src = readFileSync(join(REPO, 'runtime', 'src', 'agent-tools.ts'), 'utf8')
  // 单点闸：loadToolPackage 体必须先 assertReleaseActive 再 loadPackage（凡按名@版取包先认活动版）
  const fnStart = src.indexOf('export function loadToolPackage')
  assert.ok(fnStart > 0, 'loadToolPackage 须存在')
  const fnEnd = src.indexOf('\nexport ', fnStart + 1)
  const fnBody = src.slice(fnStart, fnEnd > 0 ? fnEnd : src.length)
  const gateIdx = fnBody.indexOf('assertReleaseActive(releases')
  const loadIdx = fnBody.indexOf('loadPackage(')
  assert.ok(gateIdx > 0 && loadIdx > gateIdx, 'loadToolPackage 须先 assertReleaseActive 再 loadPackage')
  // 不载包的执行体（expand）同样按名@版认活动版（contracts 定位同口径）
  const expandBody = src.slice(
    src.indexOf('export function executeExpandEntity'),
    src.indexOf('export function executeProjectFeatures'),
  )
  assert.ok(expandBody.includes('assertReleaseActive(deps.releases'), 'executeExpandEntity 须过活动版绑定')
  // 全部 loadToolPackage 调用点必带 releases（第 4 参）——排开声明行（换行形参），单行调用一个不漏
  for (const m of src.matchAll(/loadToolPackage\((?!\n)[^)]*\)/g)) {
    assert.ok(m[0].includes('releases'), `loadToolPackage 调用点必须带 releases: ${m[0]}`)
  }
})

/* ── 收权 deny-by-default 变体矩阵（12 轮固化） ─────────────────────── */

test('收权矩阵：objectId/objectRef 变体（空/非串/未收权/实例段/多级段）', () => {
  const contracts = readToolContracts(AML_DIR)
  const reader = () => contracts
  const granted = 'OBJ-AML-ACCOUNT'
  const args = (extra) => ({ name: 'aml-analysis', version: '1.0.0', ...extra })

  const denied = [
    ['', '空 objectId'],
    [':x', '空类型段'],
    ['OBJ-NOPE', '未收权裸类型'],
    ['OBJ-NOPE:x', '未收权类型实例段'],
    ['OBJ-NOPE:a:b', '未收权多级段'],
    ['obj-aml-account', '大小写变体（精确匹配，不折叠）'],
    [' OBJ-AML-ACCOUNT', '前导空白'],
    ['OBJ-AML-ACCOUNT ', '尾随空白'],
  ]
  for (const [value, desc] of denied) {
    assert.match(
      String(grantGuardDecision('list_tool_contracts', args({ objectId: value }), reader)),
      /OBJECT_NOT_GRANTED/,
      `${desc} 应拒绝: ${value}`,
    )
  }
  const allowed = [
    [granted, '裸已收权类型'],
    [`${granted}:x`, '已收权类型实例段'],
    [`${granted}:a:b`, '已收权多级实例段'],
  ]
  for (const [value, desc] of allowed) {
    assert.equal(
      grantGuardDecision('list_tool_contracts', args({ objectId: value }), reader),
      undefined,
      `${desc} 应放行: ${value}`,
    )
  }
  // 双字段：任一未收权即拒
  assert.match(
    String(grantGuardDecision('list_tool_contracts', args({ objectId: granted, objectRef: 'OBJ-NOPE' }), reader)),
    /OBJECT_NOT_GRANTED/,
  )
  // 缺 name/version 无法核对清单 → 拒
  assert.match(
    String(grantGuardDecision('list_tool_contracts', { objectId: granted }, reader)),
    /OBJECT_NOT_GRANTED/,
  )
  // 非字符串/空串 → 受控拒绝（不静默跳过）；null 视为未提供（与 guard 口径一致）
  assert.equal(
    grantGuardDecision('list_tool_contracts', { objectId: null, name: 'aml-analysis', version: '1.0.0' }, reader),
    undefined,
  )
  for (const bad of [123, {}, []]) {
    assert.match(
      String(grantGuardDecision('list_tool_contracts', { objectId: bad, name: 'aml-analysis', version: '1.0.0' }, reader)),
      /OBJECT_NOT_GRANTED/,
      `非法 objectId 应拒绝: ${String(bad)}`,
    )
  }
})

/* ── skills：去重确定性与胜出者复核 ────────────────────────────────── */

test('skills 去重：等价版本/撞名平局与输入序无关（readdir 序不得泄漏）', () => {
  const tpl = (id) => ({ id, name: id, weights: {} })
  const src = (id, versionDir, version, status) => ({
    versionDir,
    status,
    version,
    template: tpl(id),
  })

  // 等价版本（build 元数据被 semver 忽略）→ 按版本原始串收口，双序同胜者
  const a = src('SKL-TSP-N', '/d/a', '1.0.0+a', 'DRAFT')
  const b = src('SKL-TSP-N', '/d/b', '1.0.0+b', 'DRAFT')
  const pick1 = pickSkillSources([a, b]).get('SKL-TSP-N')
  const pick2 = pickSkillSources([b, a]).get('SKL-TSP-N')
  assert.equal(pick1.versionDir, pick2.versionDir, '等价版本平局必须与输入序无关')

  // 跨 id 撞名（SKL-TSP_X ↔ SKL-TSP-X）→ 按模板 id 收口，双序同胜者
  const x = src('SKL-TSP_X', '/d/x', '1.0.0', 'ISSUED')
  const y = src('SKL-TSP-X', '/d/y', '1.0.0', 'ISSUED')
  const d1 = dedupeSkillNames([x, y]).get('skl-tsp-x')
  const d2 = dedupeSkillNames([y, x]).get('skl-tsp-x')
  assert.ok(d1 && d2)
  assert.equal(d1.versionDir, d2.versionDir, '撞名平局必须与输入序无关')
  assert.equal(d1.template.id, d2.template.id)

  // 同 versionDir+同模板 id 但模板内容不同（round-13 nit：JSON 判别收口）→ 双序同胜者
  const t1 = { versionDir: '/d/t', status: 'DRAFT', version: '1.0.0', template: { id: 'SKL-TSP-T', name: '甲', weights: {} } }
  const t2 = { versionDir: '/d/t', status: 'DRAFT', version: '1.0.0', template: { id: 'SKL-TSP-T', name: '乙', weights: {} } }
  const w1 = pickSkillSources([t1, t2]).get('SKL-TSP-T')
  const w2 = pickSkillSources([t2, t1]).get('SKL-TSP-T')
  assert.equal(w1.template.name, w2.template.name, '同目录同 id 撞名平局必须与输入序无关')

  // 四源乱序 → 同一胜者（全序稳定）
  const pool = [a, b, x, y]
  const orders = [pool, [...pool].reverse(), [pool[1], pool[3], pool[0], pool[2]]]
  const winners = orders.map((o) => dedupeSkillNames(o).get('skl-tsp-x'))
  assert.equal(winners[0].template.id, winners[1].template.id)
  assert.equal(winners[1].template.id, winners[2].template.id)
})

test('skills 胜出者复核：stale/落选/异名 locator 一律拒载', () => {
  const tpl = (id) => ({ id, name: id, weights: {} })
  const src = (id, versionDir, version, status) => ({ versionDir, status, version, template: tpl(id) })
  const winners = dedupeSkillNames([src('SKL-TSP-N', '/d/new', '1.1.0', 'ISSUED')])
  assert.equal(isCurrentWinner(winners, 'skl-tsp-n', '/d/new', 'SKL-TSP-N'), true)
  // 旧版 locator（目录存在但已落选）
  assert.equal(isCurrentWinner(winners, 'skl-tsp-n', '/d/old', 'SKL-TSP-N'), false)
  // 伪造 sklId
  assert.equal(isCurrentWinner(winners, 'skl-tsp-n', '/d/new', 'SKL-TSP-EVIL'), false)
  // 名字不在当前快照
  assert.equal(isCurrentWinner(winners, 'skl-tsp-gone', '/d/new', 'SKL-TSP-N'), false)
  // 空快照
  assert.equal(isCurrentWinner(new Map(), 'skl-tsp-n', '/d/new', 'SKL-TSP-N'), false)
})

/* ── tool-face-policy 不变量（I1–I5）：路径与禁语同族穷举 ────────────────── */

test('I3 datasetPath 围栏：越界/穿越/ADS/junction 逃逸一律拒（I2：错误只回显原文）', () => {
  const base = mkdtempSync(join(tmpdir(), 'onto-fence-'))
  const outside = mkdtempSync(join(tmpdir(), 'onto-fence-out-'))
  try {
    const ds = JSON.stringify({ objects: [], relations: [], candidates: [] })
    writeFileSync(join(base, 'ok.json'), ds)
    writeFileSync(join(outside, 'secret.json'), ds)
    // 合法：围栏内
    assert.equal(loadDatasetFromArgs({ datasetPath: join(base, 'ok.json') }, { baseDir: base }).candidates.length, 0)
    // 越界：围栏外绝对路径
    expectCode(() => loadDatasetFromArgs({ datasetPath: join(outside, 'secret.json') }, { baseDir: base }), 'INVALID_ARGS')
    // 穿越：`..` 逃出
    expectCode(() => loadDatasetFromArgs({ datasetPath: join(base, '..', 'x.json') }, { baseDir: base }), 'INVALID_ARGS')
    // ADS 冒号段（NTFS 隐藏流）
    expectCode(() => loadDatasetFromArgs({ datasetPath: join(base, 'a:b.json') }, { baseDir: base }), 'INVALID_ARGS')
    // junction 逃逸：围栏内链接指向围栏外
    const link = join(base, 'link')
    symlinkSync(outside, link, 'junction')
    expectCode(() => loadDatasetFromArgs({ datasetPath: join(link, 'secret.json') }, { baseDir: base }), 'INVALID_ARGS')
    // I2：围栏拒绝回显调用方原文，不回显 resolve 后绝对路径
    const raw = 'no-such-relative.json'
    try {
      loadDatasetFromArgs({ datasetPath: raw }, { baseDir: base })
      assert.fail('期望 INVALID_ARGS')
    } catch (e) {
      assert.ok(e instanceof AgentToolError && e.code === 'INVALID_ARGS')
      assert.ok(e.message.includes(raw), `应回显调用方原文: ${e.message}`)
      assert.ok(!e.message.includes(resolve(raw)), `不得回显 resolve 后绝对路径: ${e.message}`)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('I3 写源围栏：writeSourceFile 本体拒绝穿越/ADS/绝对路径/junction 写穿（与 importVersion 同口径）', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'onto-wsrc-'))
  const outside = mkdtempSync(join(tmpdir(), 'onto-wsrc-out-'))
  try {
    const dir = join(tmp, 'pkg', '1.0.0')
    mkdirSync(dir, { recursive: true })
    const bad = (rel) => {
      try {
        writeSourceFile(dir, rel, 'x')
        assert.fail(`期望拒绝: ${rel}`)
      } catch (e) {
        assert.ok(e instanceof PackageStoreError, `期望 PackageStoreError，得到 ${e}`)
        assert.equal(e.code, 'PACKAGE_MALFORMED')
      }
    }
    bad('../escape.yaml')
    bad('a:b.yaml')
    bad('sub/../../up.yaml')
    bad('C:\\abs.yaml')
    // junction 写穿：子目录指外也不得落盘
    symlinkSync(outside, join(dir, 'sub'), 'junction')
    bad('sub/evil.yaml')
    assert.ok(!existsSync(join(outside, 'evil.yaml')), 'junction 指外不得写穿')
    // 合法写入
    writeSourceFile(dir, 'o1-objects/x.yaml', 'ok: true')
    assert.ok(existsSync(join(dir, 'o1-objects', 'x.yaml')))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('I1 断言闸门：模型面残留短语即受控失败（错误不回显短语）', () => {
  const phrase = '确定为洗钱'
  assert.doesNotThrow(() => assertNoForbiddenPhrases({ narrative: ['clean'] }, [phrase]))
  expectCode(() => assertNoForbiddenPhrases({ narrative: [`x${phrase}`] }, [phrase]), 'INVALID_TOOL_OUTPUT')
  try {
    assertNoForbiddenPhrases({ nested: [{ deep: phrase }] }, [phrase])
    assert.fail('期望 INVALID_TOOL_OUTPUT')
  } catch (e) {
    assert.ok(e instanceof AgentToolError && e.code === 'INVALID_TOOL_OUTPUT')
    assert.ok(!e.message.includes(phrase), `错误消息不得回显短语: ${e.message}`)
  }
})

/* ── 第十四轮挂点病同族补测：render 闸可达性（I1）+ 错误信封（I2）+ 验形（I5） ── */

const cleanRun = (runId, extra = {}) => ({
  scenarioId: 'S', runId, startedAt: 't',
  candidates: [{
    candidateId: 'C1', objectRef: 'g1', riskScore: 0.5, hitRuleIds: ['RULE-AML-001'],
    evidenceChains: [], pendingChecks: [],
    pendingVerification: false, narrative: ['干净叙述'],
  }],
  excluded: [], humanReviewRequired: true,
  reviewGate: { threshold: 0.5, required: true, requireReviewFor: [] },
  ruleHitLog: [],
  audit: { checks: [], forbiddenPhraseHits: [], passed: true },
  ...extra,
})

test('I1 模板字面碰撞（红线双源）：命中为空、短语仅存场景红线 → 渲染模板碰撞仍整段兜底', () => {
  const phrase = '命中' // 构造形态：红线短语 ⊂ render 模板固定字面（「命中规则」「N 命中」）
  const raw = cleanRun('R-tpl')
  const phrases = collectPhrases(raw, [phrase])
  assert.deepEqual(phrases, [phrase], '清单双源：命中为空时场景红线补入')
  // 生产路径：注册 → value 闸 → render 闸（经 runId 注册表取回清单）
  rememberPhrases(raw.runId, phrases)
  const masked = enforceOutputPolicy(raw, phrases)
  const text = renderRunText(masked)
  assert.ok(!text.includes(phrase), `模板碰撞不得泄漏: ${text}`)
  assert.match(text, /^【.+】$/, '拼接后检出短语 → 整段渲染文本替换为标记')
  // 反证挂点病：清单丢失（旧实现从空化 value 反推）→ 兜底失效、模板字面原样泄漏
  const blind = renderRunText(masked, [])
  assert.ok(blind.includes(phrase), '空清单失去兜底——清单必须由 execute 传递，不得从 value 反推')
})

test('I1 跨分隔符重组：短语横跨 ID 面字段与模板分隔符 → 整段退避为标记', () => {
  const phrase = 'C1（g1' // candidateId=C1 + 分隔符（ + objectRef=g1 拼成
  const raw = cleanRun('R-x')
  const phrases = collectPhrases(raw, [phrase])
  const masked = enforceOutputPolicy(raw, phrases)
  // 单字段均不含短语（ID 面直通）：value 闸放行且不改写 ID
  assert.equal(masked.candidates[0].candidateId, 'C1')
  assert.equal(masked.candidates[0].objectRef, 'g1')
  const text = renderRunText(masked, phrases)
  assert.ok(!text.includes(phrase), `跨段重组不得泄漏: ${text}`)
  assert.match(text, /^【.+】$/, '拼接后检出短语 → 整段渲染文本替换为标记')
})

test('I1 幂等（copy-on-write）：带清单二次执行同引用，不依赖空化短路', () => {
  const phrase = '确定为洗钱'
  const raw = rawRun(phrase)
  const phrases = collectPhrases(raw, [phrase])
  const masked = enforceOutputPolicy(raw, phrases)
  assert.equal(enforceOutputPolicy(masked, phrases), masked, '带清单二次执行必须同引用')
  assert.equal(enforceOutputPolicy(masked), masked, '清单缺省（命中已空化）同样同引用')
})

test('I2 错误信封：原生 fs 错误只留机器码；受控错误保留语义并剥服务端目录', () => {
  // 原生 fs（errno/syscall 或 errno 词形码）：原文含绝对路径，只留机器码
  const fsErr = Object.assign(
    new Error(`ENOENT: no such file or directory, open 'D:\\data\\knowledge\\sources\\x.json'`),
    { code: 'ENOENT', errno: -4058, syscall: 'open', path: 'D:\\data\\knowledge\\sources\\x.json' },
  )
  const wrapped = asToolError(fsErr)
  assert.equal(wrapped.code, 'ENOENT')
  assert.ok(!wrapped.message.includes('D:\\data'), `fs 原文不得回显绝对路径: ${wrapped.message}`)
  assert.ok(!wrapped.message.includes('no such file'), `fs 错误原文不得回显: ${wrapped.message}`)
  // errno 词形码（无 errno 属性的同形错误）同样只留码
  const word = asToolError(Object.assign(new Error('EACCES: permission denied, open \'C:\\x\''), { code: 'EACCES' }))
  assert.equal(word.code, 'EACCES')
  assert.ok(!word.message.includes('C:\\x'))
  // 受控业务错误：语义保留、服务端目录剥除
  const dir = 'D:\\secret\\workspace\\aml\\1.0.0'
  const biz = Object.assign(new Error(`missing package.yaml meta in ${dir}`), { code: 'PACKAGE_MALFORMED' })
  const kept = asToolError(biz, [dir])
  assert.equal(kept.code, 'PACKAGE_MALFORMED')
  assert.ok(kept.message.includes('<pkg>'), '业务语义保留（目录占位）')
  assert.ok(!kept.message.includes('D:\\secret'), '服务端目录不得回显')
  // 非 Error → RUN_FAILED 受控
  assert.equal(asToolError('boom').code, 'RUN_FAILED')
})

test('I1 错误面：入参回显含红线短语 → 整段退避且保留机器码（toolExecute/asToolError）', async () => {
  const phrase = '确定为洗钱'
  // asToolError 直传清单
  const raw = new AgentToolError('OBJECT_NOT_GRANTED', `objectRef ${phrase} 不在收权清单`)
  const retreated = asToolError(raw, [], [phrase])
  assert.equal(retreated.code, 'OBJECT_NOT_GRANTED', '机器码必须保留')
  assert.ok(!retreated.message.includes(phrase), `错误面不得回显短语: ${retreated.message}`)
  assert.ok(retreated.message.includes('已整段脱敏'), retreated.message)
  // 无短语命中时业务语义原样保留
  const plain = asToolError(new AgentToolError('NOT_FOUND', '包不存在: no-pkg@1.0.0'), [], [phrase])
  assert.equal(plain.message, '包不存在: no-pkg@1.0.0')
  // toolExecute 惰性 getter：仅 catch 时求值
  const exec = toolExecute(
    () => {
      throw new AgentToolError('INVALID_ARGS', `candidate ${phrase} 缺少 features 对象`)
    },
    [],
    () => [phrase],
  )
  await assert.rejects(
    () => exec({}),
    (e) => {
      assert.ok(e instanceof AgentToolError)
      assert.equal(e.code, 'INVALID_ARGS')
      assert.ok(!e.message.includes(phrase), e.message)
      return true
    },
  )
  // 无清单时退化为原语义（与修复前等价，不误伤）
  assert.equal(retreatPhraseEcho(`x ${phrase} y`, []), `x ${phrase} y`)
  assert.equal(retreatPhraseEcho('safe', [phrase]), 'safe')
})

test('I5 契约验形：evidence/missing/hits 错型落 INVALID_TOOL_OUTPUT，render 不再可能裸抛', () => {
  const dataset = loadDatasetFromArgs({ datasetPath: AML_RUN }, BASE)
  const good = runScenario(AML_DIR, 'SCN-AML-FIND-CLUES', dataset)
  const first = (mut) => ({
    ...good,
    candidates: good.candidates.map((c, i) => (i === 0 ? mut(c) : c)),
  })
  const cases = [
    first((c) => ({ ...c, evidenceChains: [{ ruleId: 123, evidence: 'x', score: 0.5 }] })),
    first((c) => ({ ...c, evidenceChains: [{ ruleId: 'R', evidence: null, score: 0.5 }] })),
    first((c) => ({ ...c, pendingChecks: [{ note: 'n', missing: 'not-an-array' }] })),
    first((c) => ({ ...c, pendingChecks: [{ note: 'n', missing: [1, 2] }] })),
    first((c) => ({ ...c, pendingChecks: [{ missing: [] }] })),
    first((c) => ({ ...c, hitRuleIds: [42] })),
    first((c) => ({ ...c, narrative: [null] })),
    {
      ...good,
      audit: { ...good.audit, forbiddenPhraseHits: [{ phrase: 'x' }] },
    },
  ]
  for (const bad of cases) {
    expectCode(() => assertRunContract(bad), 'INVALID_TOOL_OUTPUT')
  }
})

/* ── run-insight 新出口同族穷举（I1–I5）：compare_runs / run_scenarios / export_audit ── */

const PHRASE = '认定洗钱' // aml 场景红线实词

const diffBase = () => ({
  runIdA: 'run-aaaaaaaa',
  runIdB: 'run-bbbbbbbb',
  scenarioA: 'SCN-A',
  scenarioB: 'SCN-B',
  packageA: { name: 'p', version: '1.0.0' },
  packageB: { name: 'p', version: '1.1.0' },
  sameDataset: true,
  candidates: [{
    candidateId: 'C1', riskScoreA: 0.4, riskScoreB: 0.7, riskScoreDelta: 0.3,
    hitRuleIdsAdded: ['R2'], hitRuleIdsRemoved: [],
    pendingChecksAdded: [`疑似${PHRASE}待核实`], pendingChecksRemoved: [],
    evidenceStatesA: ['computed'], evidenceStatesB: null,
  }],
  excludedAdded: [], excludedRemoved: [],
  auditPassedA: true, auditPassedB: true,
  evalA: { steps: null, tokens: null, evalMetaDigest: null, accuracy: null, source: null },
  evalB: { steps: null, tokens: null, evalMetaDigest: null, accuracy: null, source: null },
  humanReviewRequired: true,
})

test('I1 compare 出口：value/render 双闸整值重遮；ID 面撞短语 fail-loud；模板拼接碰撞整段兜底', () => {
  const diff = diffBase()
  const masked = enforceOutputPolicy(diff, [PHRASE])
  assert.equal(masked.candidates[0].pendingChecksAdded[0], '【禁语已脱敏】')
  assert.equal(masked.candidates[0].candidateId, 'C1', 'ID 面不改写')
  const text = renderRunDiffText(masked, [PHRASE])
  assert.ok(!text.includes(PHRASE), `compare render 不得泄漏短语: ${text}`)
  // ID 面（runIdA）撞短语：fail-loud，拒绝产出，错误不回显短语
  const bad = { ...diff, runIdA: `run-${PHRASE}` }
  try {
    enforceOutputPolicy(bad, [PHRASE])
    assert.fail('期望 INVALID_TOOL_OUTPUT')
  } catch (e) {
    assert.ok(e instanceof AgentToolError && e.code === 'INVALID_TOOL_OUTPUT')
    assert.ok(!e.message.includes(PHRASE), e.message)
  }
  // 模板拼接碰撞（同族：短语由 render 分隔符拼接成句，单字段均不含）→ 拼接后整段兜底
  // （渲染口径 = 分数 3 位小数——碰撞样例须跟渲染形态，不变量本身不动）
  const collide = '0.400 → 0.700'
  const recombined = renderRunDiffText(diff, [collide])
  assert.ok(!recombined.includes(collide), `拼接成句不得泄漏: ${recombined}`)
  assert.match(recombined, /^【.+】$/, '拼接后检出短语 → 整段渲染文本替换为标记')
})

test('I1 batch 出口：假场景 ID 回显撞红线 → 错误面整段退避；ID 面 fail-loud 拒产出', () => {
  const root = mkdtempSync(join(tmpdir(), 'onto-as-batch-'))
  try {
    const ws = new PackageWorkspace(root)
    const dir = ws.versionDir('aml-analysis', '1.0.0')
    cpSync(AML_DIR, dir, { recursive: true })
    derivePackage(dir)
    const pkg = loadPackage(dir)
    const dataset = loadDatasetFromArgs({ datasetPath: AML_RUN }, BASE)
    const out = runScenarioBatch({ ws, pkg, versionDir: dir, dataset, ids: ['SCN-AML-FIND-CLUES', `X-${PHRASE}`] })
    const [good, bad] = out.results
    assert.equal(good.status, 'ok')
    assert.equal(bad.status, 'error')
    assert.equal(bad.error.code, 'NOT_FOUND')
    // 错误面：message 整段退避（机器码保留）
    assert.ok(!bad.error.message.includes(PHRASE), `error.message 须整段退避: ${bad.error.message}`)
    // 工具出口闸：scenarioId 撞红线（ID 面）→ fail-loud 拒绝产出，不回显短语（S2.3 口径）
    try {
      enforceOutputPolicy(out, [PHRASE])
      assert.fail('期望 INVALID_TOOL_OUTPUT')
    } catch (e) {
      assert.ok(e instanceof AgentToolError && e.code === 'INVALID_TOOL_OUTPUT')
      assert.ok(!e.message.includes(PHRASE), e.message)
    }
    // 干净场景 ID（含真不存在项）：出口经 value 闸后零短语
    const cleanOut = runScenarioBatch({ ws, pkg, versionDir: dir, dataset, ids: ['SCN-AML-FIND-CLUES', 'SCN-NOPE'] })
    assert.equal(cleanOut.results[1].error.code, 'NOT_FOUND')
    const masked = enforceOutputPolicy(cleanOut, [PHRASE])
    assert.ok(!JSON.stringify(masked).includes(PHRASE), '出口零短语')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('I1 export 出口：摘要零短语；runId 撞红线（ID 面）fail-loud，locator 不回显绝对路径', () => {
  const rec = buildRunRecord({
    package: { name: 'p', version: '1.0.0' },
    dataset: { objects: [], relations: [], candidates: [] },
    result: {
      ...cleanRun(`run-${PHRASE}`),
      audit: {
        checks: [],
        forbiddenPhraseHits: [{ phrase: PHRASE, where: '$.x' }],
        passed: true,
      },
    },
    redlines: [PHRASE],
  })
  const summary = exportSummaryOf({
    locator: `runs/exports/${rec.runId}.json`,
    manifestLocator: `runs/exports/${rec.runId}-manifest.json`,
    reportLocator: `runs/exports/${rec.runId}-report.json`,
    archive: { ...rec, archivedAt: 't' },
  })
  try {
    enforceOutputPolicy(summary, [PHRASE])
    assert.fail('期望 INVALID_TOOL_OUTPUT')
  } catch (e) {
    assert.ok(e instanceof AgentToolError && e.code === 'INVALID_TOOL_OUTPUT')
    assert.ok(!e.message.includes(PHRASE), e.message)
  }
  const clean = exportSummaryOf({
    locator: 'runs/exports/run-abc12345.json',
    manifestLocator: 'runs/exports/run-abc12345-manifest.json',
    reportLocator: 'runs/exports/run-abc12345-report.json',
    archive: { ...rec, runId: 'run-abc12345', archivedAt: 't' },
  })
  const masked = enforceOutputPolicy(clean, [PHRASE])
  assert.ok(!JSON.stringify(masked).includes(PHRASE))
  assert.ok(!masked.locator.includes(':\\') && !masked.locator.startsWith('/'), 'locator 恒 workspace 相对')
})

test('I2/I3 runstore 围栏：新记录面非法 runId/穿越全拒，消息零绝对路径', () => {
  const root = mkdtempSync(join(tmpdir(), 'onto-as-rec-'))
  try {
    for (const evil of ['../evil', 'a\\b', 'a:b', '..', 'C:\\x', '/abs']) {
      assert.throws(
        () => loadRunRecord(root, evil),
        (e) => {
          assert.ok(e instanceof PackageStoreError)
          assert.equal(e.code, 'INVALID_ARGS')
          assert.ok(!e.message.includes(root), `不得回显服务端根: ${e.message}`)
          return true
        },
      )
    }
    // NOT_FOUND 只回显调用方 runId，不回显 resolve 后路径
    try {
      loadRunRecord(root, 'run-none000')
      assert.fail('期望 NOT_FOUND')
    } catch (e) {
      assert.ok(e instanceof PackageStoreError && e.code === 'NOT_FOUND')
      assert.ok(e.message.includes('run-none000'))
      assert.ok(!e.message.includes(root) && !e.message.includes('\\runs\\'), e.message)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('I4 收权：新工具面 objectId/objectRef 入参同过 guard，未命中即拒（deny-by-default 不旁路）', () => {
  // 新工具未带对象面：guard 空过
  assert.equal(grantGuardDecision('compare_runs', { runIdA: 'run-a', runIdB: 'run-b' }, () => []), undefined)
  assert.equal(grantGuardDecision('export_audit', { runId: 'run-a' }, () => []), undefined)
  assert.equal(grantGuardDecision('show_run_diff', { runIdA: 'run-a', runIdB: 'run-b' }, () => []), undefined)
  // 注入 objectId：同 guard 收口，未收权即拒
  for (const tool of ['compare_runs', 'run_scenarios', 'export_audit', 'show_run_diff', 'publish_business', 'activate_business', 'rollback_business', 'recall_experience', 'annotate_experience', 'abstract_experience']) {
    const denial = grantGuardDecision(tool, { runId: 'run-a', objectId: 'OBJ-NOPE' }, () => [])
    assert.ok(typeof denial === 'string' && denial.includes('OBJECT_NOT_GRANTED'), `${tool} 应拒: ${String(denial)}`)
  }
})

test('I5 新出口契约验形：diff/batch 畸形落 INVALID_TOOL_OUTPUT（不裸抛 TypeError）', () => {
  const badDiff = [
    { ...diffBase(), candidates: 'not-array' },
    { ...diffBase(), candidates: [{ candidateId: 'C', riskScoreA: NaN, riskScoreB: 1, riskScoreDelta: null, hitRuleIdsAdded: [], hitRuleIdsRemoved: [], pendingChecksAdded: [], pendingChecksRemoved: [] }] },
    { ...diffBase(), humanReviewRequired: false },
    { ...diffBase(), excludedAdded: [{ candidateId: 1, ruleId: 'R' }] },
    // packageA/packageB 漏验会让 renderRunDiffText 裸抛 TypeError——I5 须兜住
    { ...diffBase(), packageA: null },
    { ...diffBase(), packageB: { name: 1, version: '1.0.0' } },
  ]
  for (const d of badDiff) {
    assert.throws(() => assertDiffContract(d), (e) => {
      assert.ok(e instanceof AgentToolError, `不得裸抛: ${e}`)
      assert.equal(e.code, 'INVALID_TOOL_OUTPUT')
      return true
    })
  }
  const badBatch = [
    { results: 'not-array', humanReviewRequired: true },
    { results: [{ scenarioId: 'S', status: 'ok', runId: 'run-a', summary: { candidateCount: 1, hitRuleCount: 1, excludedCount: 0, auditPassed: true, forbiddenPhraseHitCount: 0, humanReviewRequired: true } }], humanReviewRequired: true },
    { results: [{ scenarioId: 'S', status: 'ok', runId: 'run-a', summary: { candidateCount: 1, hitRuleCount: 1, excludedCount: 0, auditPassed: true, forbiddenPhraseHitCount: 0, humanReviewRequired: false } }], humanReviewRequired: true },
    { results: [], humanReviewRequired: 'yes' },
  ]
  // 第二个是合法形（control）；其余拒
  assertBatchContract(badBatch[1])
  for (const b of [badBatch[0], badBatch[2], badBatch[3]]) {
    assert.throws(() => assertBatchContract(b), (e) => {
      assert.ok(e instanceof AgentToolError, `不得裸抛: ${e}`)
      assert.equal(e.code, 'INVALID_TOOL_OUTPUT')
      return true
    })
  }
  // render 不因错型裸抛（已验形后仍防）
  assert.doesNotThrow(() => renderBatchText(badBatch[1]))
  assert.doesNotThrow(() => renderRunDiffText(diffBase(), []))
})

/* ── 评审收敛同族补测：三新出口 render 闸 + 错误面退避完整性（I1） ── */

const exportBase = () => ({
  exported: true,
  runId: 'run-abc12345',
  locator: 'runs/exports/run-abc12345.json',
  auditPassed: true,
  candidateCount: 3,
  hitRuleCount: 4,
  excludedCount: 1,
  forbiddenPhraseHitCount: 0,
  humanReviewRequired: true,
})

test('I1 export render 闸：模板固定字面碰撞整段兜底；locator 重遮；runId 撞短语 fail-loud', () => {
  // 模板碰撞：红线短语 ⊂ render 固定字面（「审计导出」「归档」）
  const collide = '审计导出'
  const text = renderExportText(exportBase(), [collide])
  assert.ok(!text.includes(collide), `模板碰撞不得泄漏: ${text}`)
  assert.match(text, /^【.+】$/, '拼接后检出短语 → 整段渲染文本替换为标记')
  // locator 自由段重遮
  const ph = '认定洗钱'
  const poisonedLoc = renderExportText({ ...exportBase(), locator: `runs/exports/认定洗钱.json` }, [ph])
  assert.ok(!poisonedLoc.includes(ph), 'locator 含短语须重遮')
  assert.ok(poisonedLoc.includes('humanReviewRequired=true'))
  // runId（ID 面）撞短语 → fail-loud 且不回显
  try {
    renderExportText({ ...exportBase(), runId: `run-${ph}` }, [ph])
    assert.fail('期望 INVALID_TOOL_OUTPUT')
  } catch (e) {
    assert.ok(e instanceof AgentToolError && e.code === 'INVALID_TOOL_OUTPUT')
    assert.ok(!e.message.includes(ph), e.message)
  }
})

test('I1 batch render 清单 = 显式（包级全红线）∪ recall：失败/未跑场景红线也可兜底', () => {
  const ph = '批量运行' // render 固定字面（标题）
  const out = {
    results: [{ scenarioId: 'SCN-A', status: 'error', error: { code: 'NOT_FOUND', message: '场景 SCN-A 不存在' } }],
    humanReviewRequired: true,
  }
  // 仅 recall（无 ok 项 → 空）：失去兜底——反证清单必须显式带包级红线
  const blind = renderBatchText(out, [])
  assert.ok(blind.includes(ph), '空清单失去兜底——挂点病同族')
  // 显式包级红线：模板碰撞整段兜底
  const gated = renderBatchText(out, [ph])
  assert.ok(!gated.includes(ph), `模板碰撞不得泄漏: ${gated}`)
  assert.match(gated, /^【.+】$/)
  // recall 与显式合并：ok 项 recall 补充命中短语（同样可撞模板「候选=」）
  rememberPhrases('run-rc111111', ['候选='])
  const merged = renderBatchText(
    {
      results: [
        { scenarioId: 'SCN-A', status: 'ok', runId: 'run-rc111111', summary: { candidateCount: 1, hitRuleCount: 1, excludedCount: 0, auditPassed: true, forbiddenPhraseHitCount: 0, humanReviewRequired: true } },
      ],
      humanReviewRequired: true,
    },
    [],
  )
  assert.ok(!merged.includes('候选='), 'recall 源并入遮蔽')
  assert.match(merged, /^【.+】$/, '拼接后检出 → 整段退避')
})

test('I1 compare/export 错误面：runId 撞红线且记录不存在 → 工作区全红线退避（不漏出）', () => {
  const root = mkdtempSync(join(tmpdir(), 'onto-as-fallback-'))
  try {
    const ws = new PackageWorkspace(root)
    const dir = ws.versionDir('aml-analysis', '1.0.0')
    cpSync(AML_DIR, dir, { recursive: true })
    // 目标记录不存在：per-run 清单取不到，退避源必须是工作区全场景红线
    const list = redlinesForRuns(ws, { runId: `run-${PHRASE}` })
    assert.ok(list.includes(PHRASE), `退避清单须含工作区红线: ${JSON.stringify(list)}`)
    // NOT_FOUND 回显撞红线的 runId → 整段退避且保留机器码
    const err = asToolError(new AgentToolError('NOT_FOUND', `run run-${PHRASE} not found`), [], list)
    assert.equal(err.code, 'NOT_FOUND')
    assert.ok(!err.message.includes(PHRASE), `错误面不得泄漏短语: ${err.message}`)
    assert.ok(err.message.includes('已整段脱敏'), err.message)
    // 无短语时不误伤
    const clean = asToolError(new AgentToolError('NOT_FOUND', 'run run-none000 not found'), [], list)
    assert.ok(clean.message.includes('run-none000'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/* ── subgraph-expansion 攻击面表（S5 A-1…A-7 全表重放） ────────────────── */

test('A-1 expand/project 输入 dataset 必须过收权（未收权 objectRef → OBJECT_NOT_GRANTED）', () => {
  const ws = new PackageWorkspace(REPO)
  const ungranted = {
    objects: [{ id: 'g1', type: 'OBJ-NOPE', attrs: {} }],
    relations: [],
    candidates: [{ candidateId: 'c1', objectRef: 'g1', features: {}, tags: [] }],
  }
  expectCode(
    () => executeExpandEntity({ name: 'aml-analysis', version: '1.0.0', seedIds: ['g1'], dataset: ungranted }, { ws }),
    'OBJECT_NOT_GRANTED',
  )
  expectCode(
    () => executeProjectFeatures({ name: 'aml-analysis', version: '1.0.0', dataset: ungranted, recipes: [] }, { ws }),
    'OBJECT_NOT_GRANTED',
  )
  // 收权通过的 happy path + A-3：输出子 dataset 恒无悬空边
  const granted = loadDatasetFromArgs({ datasetPath: AML_RUN }, BASE)
  const ok = executeExpandEntity(
    { name: 'aml-analysis', version: '1.0.0', seedIds: ['ACCT-001'], dataset: granted },
    { ws },
  )
  const ids = new Set(ok.dataset.objects.map((o) => o.id))
  assert.ok(ids.has('ACCT-001'))
  for (const rel of ok.dataset.relations) {
    assert.ok(ids.has(rel.from) && ids.has(rel.to), `悬空边: ${rel.id}`)
  }
  // I5/A-1：新工具必须登记 ONTOOL_NAMES（否则 guard 静默跳过）
  assert.ok(ONTOOL_NAMES.has('expand_entity'), 'expand_entity 须入 ONTOOL_NAMES')
  assert.ok(ONTOOL_NAMES.has('project_features'), 'project_features 须入 ONTOOL_NAMES')
  assert.ok(ONTOOL_NAMES.has('browse_objects'), 'browse_objects 须入 ONTOOL_NAMES（issue #33 缺口2）')
  assert.ok(ONTOOL_NAMES.has('show_run_report'), 'show_run_report 须入 ONTOOL_NAMES')
  assert.ok(ONTOOL_NAMES.has('show_run_diff'), 'show_run_diff 须入 ONTOOL_NAMES')
  assert.ok(ONTOOL_NAMES.has('save_report_page'), 'save_report_page 须入 ONTOOL_NAMES')
  assert.ok(ONTOOL_NAMES.has('list_report_pages'), 'list_report_pages 须入 ONTOOL_NAMES')
  assert.ok(ONTOOL_NAMES.has('publish_business'), 'publish_business 须入 ONTOOL_NAMES')
  assert.ok(ONTOOL_NAMES.has('activate_business'), 'activate_business 须入 ONTOOL_NAMES')
  assert.ok(ONTOOL_NAMES.has('rollback_business'), 'rollback_business 须入 ONTOOL_NAMES')
})

test('A-2 参数校验：hops 超界、seedIds 空/超限/错型、坏 direction、recipes 超限 → INVALID_ARGS', () => {
  const ws = new PackageWorkspace(REPO)
  const ds = { objects: [], relations: [], candidates: [] }
  const base = { name: 'aml-analysis', version: '1.0.0', dataset: ds }
  for (const hops of [4, -1, 1.5, Number.NaN]) {
    expectCode(() => executeExpandEntity({ ...base, seedIds: ['x'], hops }, { ws }), 'INVALID_ARGS')
  }
  expectCode(() => executeExpandEntity({ ...base, seedIds: [] }, { ws }), 'INVALID_ARGS')
  expectCode(() => executeExpandEntity({ ...base, seedIds: Array(33).fill('x') }, { ws }), 'INVALID_ARGS')
  expectCode(() => executeExpandEntity({ ...base, seedIds: [42] }, { ws }), 'INVALID_ARGS')
  expectCode(() => executeExpandEntity({ ...base, seedIds: ['x'], direction: 'sideways' }, { ws }), 'INVALID_ARGS')
  expectCode(
    () => executeExpandEntity({ ...base, seedIds: ['x'], relationTypes: [1] }, { ws }),
    'INVALID_ARGS',
  )
  // 全部种子不存在 → 空邻域不静默通过，工具面转 INVALID_ARGS
  expectCode(() => executeExpandEntity({ ...base, seedIds: ['NOPE-1', 'NOPE-2'] }, { ws }), 'INVALID_ARGS')
  // recipes 同族上限（A-2 参数校验面）
  expectCode(
    () => executeProjectFeatures({ ...base, recipes: Array(33).fill({ name: 'n', kind: 'count', source: 'behaviors' }) }, { ws }),
    'INVALID_ARGS',
  )
  expectCode(
    () => executeProjectFeatures({ ...base, recipes: [{ name: 'n', kind: 'count', source: 'filesystem' }] }, { ws }),
    'INVALID_ARGS',
  )
  expectCode(
    () => executeProjectFeatures({ ...base, recipes: [{ name: '', kind: 'since', attr: 't', now: 't' }] }, { ws }),
    'INVALID_ARGS',
  )
})

test('A-4 recipes 是数据不是代码：kind/source 白名单外一律拒绝（不执行表达式）', () => {
  const ws = new PackageWorkspace(REPO)
  const ds = { objects: [], relations: [], candidates: [] }
  const base = { name: 'aml-analysis', version: '1.0.0', dataset: ds }
  for (const kind of ['eval', 'function', 'expr', 'code']) {
    expectCode(
      () => executeProjectFeatures({ ...base, recipes: [{ name: 'x', kind }] }, { ws }),
      'INVALID_ARGS',
    )
  }
  // since 缺 attr / ratio 缺 num·den 同样受控拒绝（结构校验，不猜语义）
  expectCode(
    () => executeProjectFeatures({ ...base, recipes: [{ name: 'x', kind: 'since', now: 't' }] }, { ws }),
    'INVALID_ARGS',
  )
  expectCode(
    () => executeProjectFeatures({ ...base, recipes: [{ name: 'x', kind: 'ratio', num: 'a' }] }, { ws }),
    'INVALID_ARGS',
  )
  // relations 源拒收（统计挂行为事件红线）：count/sum 传 relations 一律拒
  expectCode(
    () => executeProjectFeatures({ ...base, recipes: [{ name: 'x', kind: 'count', source: 'relations' }] }, { ws }),
    'INVALID_ARGS',
  )
  expectCode(
    () => executeProjectFeatures({ ...base, recipes: [{ name: 'x', kind: 'sum', source: 'relations', attr: 'amount' }] }, { ws }),
    'INVALID_ARGS',
  )
  // sum 参数结构校验：缺 attr / 坏 windowHours（null 同拒）/ 坏 timeField / timeField 无窗
  expectCode(
    () => executeProjectFeatures({ ...base, recipes: [{ name: 'x', kind: 'sum', source: 'behaviors' }] }, { ws }),
    'INVALID_ARGS',
  )
  expectCode(
    () => executeProjectFeatures({ ...base, recipes: [{ name: 'x', kind: 'sum', source: 'behaviors', attr: 'a', windowHours: 0 }] }, { ws }),
    'INVALID_ARGS',
  )
  expectCode(
    () => executeProjectFeatures({ ...base, recipes: [{ name: 'x', kind: 'sum', source: 'behaviors', attr: 'a', windowHours: null }] }, { ws }),
    'INVALID_ARGS',
  )
  expectCode(
    () => executeProjectFeatures({ ...base, recipes: [{ name: 'x', kind: 'sum', source: 'behaviors', attr: 'a', timeField: 'at' }] }, { ws }),
    'INVALID_ARGS',
  )
  expectCode(
    () => executeProjectFeatures({ ...base, recipes: [{ name: 'x', kind: 'sum', source: 'behaviors', attr: 'a', windowHours: 48, timeField: '' }] }, { ws }),
    'INVALID_ARGS',
  )
  // kind:'sum' 在白名单内（正例——收窄不得误伤新枚举）
  const okSum = executeProjectFeatures(
    {
      ...base,
      recipes: [{ name: 'x', kind: 'sum', source: 'behaviors', attr: 'amount', windowHours: 48, timeField: 'occurredAt' }],
    },
    { ws },
  )
  assert.ok(Array.isArray(okSum.derived), 'sum 配方应通过 kind/source 白名单')
})

test('A-5 expand render 摘要级：零 attrs 正文、零绝对路径；ID 撞红线 fail-loud；跨 ID 拼接整段兜底', () => {
  const ws = new PackageWorkspace(REPO)
  const dataset = loadDatasetFromArgs({ datasetPath: AML_RUN }, BASE)
  const result = executeExpandEntity(
    { name: 'aml-analysis', version: '1.0.0', seedIds: ['ACCT-001'], dataset },
    { ws },
  )
  const text = renderExpandText(result, [])
  assert.ok(!text.includes('acctNo'), 'attrs 字段名不得进 render')
  assert.ok(!text.includes('6222001'), 'attrs 值不得进 render')
  assert.ok(!text.includes('D:\\') && !text.includes('D:/'), 'render 不回显绝对路径')
  assert.ok(text.includes('ACCT-001'), '对象 ID 清单在场')
  assert.ok(text.includes('truncated='), 'truncated 上墙（超限不静默）')
  // ID 面撞红线 → fail-loud（错误不回显短语）
  const ph = '认定洗钱'
  const poisoned = {
    ...result,
    dataset: {
      ...result.dataset,
      objects: [{ id: `OBJ-${ph}`, type: 'OBJ-AML-ACCOUNT', attrs: {} }, ...result.dataset.objects],
    },
  }
  expectCode(() => renderExpandText(poisoned, [ph]), 'INVALID_TOOL_OUTPUT')
  // 跨 ID 拼接重组（短语横跨两个对象 ID 与分隔符）→ 拼接后整段退避为标记
  const span = '认定, 洗钱'
  const spanned = {
    ...result,
    dataset: {
      ...result.dataset,
      objects: [{ id: 'a认定', type: 'OBJ-AML-ACCOUNT', attrs: {} }, { id: '洗钱b', type: 'OBJ-AML-ACCOUNT', attrs: {} }],
    },
  }
  const spanText = renderExpandText(spanned, [span])
  assert.ok(!spanText.includes(span), `跨段拼接不得泄漏: ${spanText}`)
  assert.match(spanText, /^【.+】$/)
  // project render 同为摘要级（计数/键名，无 attrs 值）
  const pj = executeProjectFeatures(
    { name: 'aml-analysis', version: '1.0.0', dataset, recipes: [{ name: 'n', kind: 'count', source: 'behaviors' }] },
    { ws },
  )
  const pt = renderProjectText(pj, [])
  assert.ok(!pt.includes('acctNo') && !pt.includes('6222001'), 'project render 零 attrs 正文')
  assert.ok(pt.includes('n'), '派生配方名在场')
})

test('缺口2 browse_objects：分页纯函数 + 摘要级渲染零 attrs + 输入校验 fail-loud', () => {
  const dataset = {
    objects: [
      { id: 'a1', type: 'OBJ-AML-ACCOUNT', attrs: { acctNo: '6222001' } },
      { id: 'a2', type: 'OBJ-AML-ACCOUNT', attrs: {} },
      { id: 'c1', type: 'OBJ-AML-CUSTOMER', attrs: {} },
    ],
    relations: [],
    candidates: [],
  }
  const page = browseDatasetPage(dataset, { typeFilter: 'OBJ-AML-ACCOUNT', offset: 1, limit: 50 })
  assert.equal(page.total, 2)
  assert.equal(page.objects.length, 1)
  assert.equal(page.objects[0].id, 'a2')
  assert.deepEqual(page.types, [
    { type: 'OBJ-AML-ACCOUNT', count: 2 },
    { type: 'OBJ-AML-CUSTOMER', count: 1 },
  ])
  // 入参校验 fail-loud；limit 硬上限 200（wire 同口径）
  expectCode(() => browseDatasetPage(dataset, { typeFilter: 42 }), 'INVALID_ARGS')
  expectCode(() => browseDatasetPage(dataset, { offset: 'x' }), 'INVALID_ARGS')
  expectCode(() => browseDatasetPage(dataset, { limit: Number.NaN }), 'INVALID_ARGS')
  assert.equal(browseDatasetPage(dataset, { limit: 999 }).limit, 200)
  // A-5 摘要级：零 attrs 正文；ID 面撞红线 fail-loud
  const out = {
    objects: page.objects.map((o) => ({ id: o.id, type: o.type })),
    types: page.types,
    total: page.total,
    offset: page.offset,
    limit: page.limit,
  }
  const text = renderBrowseText(out, [])
  assert.ok(!text.includes('acctNo') && !text.includes('6222001'), 'browse render 零 attrs 正文')
  assert.ok(text.includes('OBJ-AML-ACCOUNT:a2'), '对象 ID 清单在场')
  const ph = '认定洗钱'
  expectCode(
    () => renderBrowseText({ ...out, objects: [{ id: `x-${ph}`, type: 'T' }] }, [ph]),
    'INVALID_TOOL_OUTPUT',
  )
})

test('A-3/A-6/A-7 core 面重放：诱导子图 / 事实优先覆盖 / now 注入确定性', () => {
  // A-3：各跳数扩展结果恒无悬空边
  const ds = loadDatasetFromArgs({ datasetPath: AML_RUN }, BASE)
  for (const hops of [0, 1, 2, 3]) {
    const r = expandEntity(ds, ['ACCT-001', 'CUST-001'], { hops })
    const ids = new Set(r.dataset.objects.map((o) => o.id))
    for (const rel of r.dataset.relations) {
      assert.ok(ids.has(rel.from) && ids.has(rel.to), `hops=${hops} 悬空边 ${rel.id}`)
    }
  }
  // A-6（可信取数 T1.1 改口径）：对象事实覆盖调用方预置特征，冲突留痕——调用方不得经预置值改写打分
  const proj = projectFeatures(
    { scoreRules: [{ id: 'r', name: 'r', weight: 1, expression: '1', featureSources: { f1: 'OBJ-TST-A' } }], exclusionRules: [] },
    { objects: [{ id: 'i1', type: 'OBJ-TST-A', attrs: { f1: 1 } }], relations: [], candidates: [] },
    [{ candidateId: 'c', objectRef: 'i1', features: { f1: 9 }, tags: [] }],
  )
  assert.equal(proj.candidates[0].features.f1, 1, 'A-6 事实优先：attrs 覆盖预置特征')
  assert.deepEqual(proj.overrides, [{ candidateId: 'c', key: 'f1', caller: 9, fact: 1 }])
  // A-7：now 注入 → 两次逐字节一致；缺 now → 确定性跳过（不 new Date()）
  const cand = [{ candidateId: 'c', objectRef: 'i1', features: {}, tags: [] }]
  const dsm = {
    objects: [{ id: 'i1', type: 'OBJ-TST-A', attrs: { t: '2026-01-01T00:00:00Z' } }],
    relations: [],
    candidates: cand,
  }
  const recipe = [{ name: 'h', kind: 'since', attr: 't', now: '2026-01-01T01:00:00Z' }]
  const a = deriveFeatures(cand, dsm, recipe)
  const b = deriveFeatures(cand, dsm, recipe)
  assert.equal(JSON.stringify(a), JSON.stringify(b), '同输入两次派生逐字节一致')
  assert.equal(a.candidates[0].features.h, 1)
  const noNow = deriveFeatures(cand, dsm, [{ name: 'h', kind: 'since', attr: 't' }])
  assert.ok(!('h' in noNow.candidates[0].features), '缺 now 不得回退 new Date()')
})

/* ── scenario-prep 攻击面表（S2.5 A-8…A-10 全表重放） ──────────────────── */

test('A-8 run_scenario seedIds：上限 32、错型拒绝；未声明 prep.expand → INVALID_ARGS', () => {
  assert.equal(validateRunSeedIds(undefined), undefined)
  assert.equal(validateRunSeedIds(null), undefined)
  expectCode(() => validateRunSeedIds([]), 'INVALID_ARGS')
  expectCode(() => validateRunSeedIds(Array(33).fill('x')), 'INVALID_ARGS')
  expectCode(() => validateRunSeedIds([42]), 'INVALID_ARGS')
  expectCode(() => validateRunSeedIds(['', 'a']), 'INVALID_ARGS')
  expectCode(() => validateRunSeedIds('not-array'), 'INVALID_ARGS')
  assert.deepEqual(validateRunSeedIds(['ACCT-001']), ['ACCT-001'])

  // 场景未声明 prep.expand 而传 seedIds → 批量该项 error（文案指明 prep.expand）
  const ws = new PackageWorkspace(REPO)
  try {
    const pkg = loadPackage(AML_DIR)
    const dataset = loadDatasetFromArgs({ datasetPath: AML_RUN }, BASE)
    const out = runScenarioBatch({
      ws, pkg, versionDir: AML_DIR, dataset, ids: ['SCN-AML-FIND-CLUES'], seedIds: ['ACCT-001'],
    })
    assert.equal(out.results[0].status, 'error')
    assert.equal(out.results[0].error.code, 'INVALID_ARGS')
    assert.match(out.results[0].error.message, /prep\.expand/)
  } finally {
    rmSync(join(ws.root, 'runs'), { recursive: true, force: true })
  }
})

test('A-9 无 prep 路径 RunRecord 与现状逐字节一致（无 inputDigest/prep 键）', () => {
  const ws = new PackageWorkspace(REPO)
  try {
    const pkg = loadPackage(AML_DIR)
    const dataset = loadDatasetFromArgs({ datasetPath: AML_RUN }, BASE)
    const out = runScenarioBatch({
      ws, pkg, versionDir: AML_DIR, dataset, ids: ['SCN-AML-FIND-CLUES'],
    })
    assert.equal(out.results[0].status, 'ok')
    const rec = loadRunRecord(ws.root, out.results[0].runId)
    assert.equal('inputDigest' in rec, false, '无 prep 不得有 inputDigest')
    assert.equal('prep' in rec, false, '无 prep 不得有 prep')
    assert.equal(typeof rec.datasetDigest, 'string')
    // P1a 增补：provenance=file 落 mappingReceipt（诚实证据态，mappingApplied:false）；
    // inputDigest/prep 两键仍不得出现（A-9 原防线不动）。
    assert.equal(rec.mappingReceipt?.provenance, 'file')
    assert.equal(rec.mappingReceipt?.mappingApplied, false)
    const keys = Object.keys(rec).sort()
    // P3 增补：instanceBind 三层实例绑定（版本目录可读时随 RunRecord 落库）；
    // inputDigest/prep 两键仍不得出现（A-9 原防线不动）。
    assert.deepEqual(keys, [
      'datasetDigest', 'datasetSummary', 'instanceBind', 'mappingReceipt', 'package', 'redlines', 'result', 'runId', 'savedAt', 'scenarioId', 'startedAt',
    ])
    assert.ok(rec.instanceBind, '提供 versionDir 的运行须落 instanceBind')
    assert.equal(rec.instanceBind.datasetDigest, rec.datasetDigest)
    assert.equal(rec.instanceBind.knowledgeVersion, 'k-2', 'aml@1.0.0 已绑定 knowledgeRef → k-2（批 5 迁移）')
    assert.ok(rec.instanceBind.businessOntology.manifestDigest)
  } finally {
    rmSync(join(ws.root, 'runs'), { recursive: true, force: true })
  }
})

test('A-10 包级配方 validate 拒 now；deriveFeatures 注入后回放逐字节一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-onto-a10-'))
  try {
    cpSync(AML_DIR, dir, { recursive: true })
    const pkg = loadPackage(dir)
    pkg.featureRecipes = [{ name: 'x', kind: 'count', source: 'behaviors', now: '2026-01-01T00:00:00Z' }]
    savePackage(dir, pkg)
    const rep = validatePackageDir(dir)
    assert.ok(
      rep.errors.some((e) => e.code === 'FEATURE_RECIPE_INVALID' && /now/.test(e.message)),
      '包级配方含 now 须 FEATURE_RECIPE_INVALID',
    )
    // 执行层注入路径：同注入 now 两次派生逐字节一致（A-10 回放）
    const ds = loadDatasetFromArgs({ datasetPath: AML_RUN }, BASE)
    const cand = ds.candidates.map((c) => ({ ...c, features: { ...c.features } }))
    const recipes = [{ name: 'h', kind: 'since', attr: 'openedAt', now: '2026-11-01T00:00:00Z' }]
    const a = deriveFeatures(cand, ds, recipes)
    const b = deriveFeatures(cand, ds, recipes)
    assert.equal(JSON.stringify(a), JSON.stringify(b))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('skill 指引：开展场景 = 单次 run_scenario(seedIds)，旧两连调降级为探索性', () => {
  const body = renderModelingGuideBody()
  assert.ok(body.includes('单次 `run_scenario(seedIds?)`'), '须引导单次 run_scenario')
  assert.ok(body.includes('两连调'), '须显式提及两连调已降级')
  assert.ok(body.includes('探索性扩图'), '旧链路保留探索性定位')
})

/* ── 可信人审攻击面表（T2.1 系统批准卡 / 摘要绑定 / fail-closed 全表） ── */

const approveStub = (outcome = 'allowed-once', capture = []) => ({
  approval: {
    async request(req) {
      capture.push(req)
      return outcome
    },
  },
})

const ASK = { toolName: 'apply_draft', action: '批准物化 2 条草案', digest: 'd'.repeat(64), summary: '包 x@1.0.0，草案 dc-a, dc-b' }

test('T2.1-1 批准卡：allowed-once 放行并回传摘要；拒单/取消/无应答一律 APPROVAL_DENIED', async () => {
  const cap = []
  const grant = await requestHostApproval(approveStub('allowed-once', cap), { agent: { session: {} }, callId: 'c1' }, ASK)
  assert.equal(grant.approvalDigest, ASK.digest, '回执绑定批次摘要')
  assert.ok(grant.approvedAt, '回执带批准时刻')
  assert.equal(cap.length, 1, '恰好一次审批请求')
  assert.equal(cap[0].toolName, 'apply_draft')
  assert.equal(cap[0].callId, 'c1', 'callId 回指具体工具调用')
  assert.ok(cap[0].reason.includes(ASK.digest.slice(0, 12)), '批准卡 reason 须带批次摘要前缀')
  assert.ok(cap[0].reason.includes('dc-a') && cap[0].reason.includes('dc-b'), '批准卡 reason 须带草案清单')
  for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
    await assert.rejects(
      () => requestHostApproval(approveStub(outcome), { agent: {} }, ASK),
      (e) => e instanceof AgentToolError && e.code === 'APPROVAL_DENIED',
      `outcome=${outcome} 须 APPROVAL_DENIED`,
    )
  }
})

test('T2.1-2 fail-closed：无审批面 / 无会话 agent / 服务抛错 → APPROVAL_UNAVAILABLE，绝不放行', async () => {
  await assert.rejects(() => requestHostApproval({}, { agent: {} }, ASK), (e) => e.code === 'APPROVAL_UNAVAILABLE')
  await assert.rejects(() => requestHostApproval({ approval: null }, { agent: {} }, ASK), (e) => e.code === 'APPROVAL_UNAVAILABLE')
  await assert.rejects(() => requestHostApproval(approveStub(), undefined, ASK), (e) => e.code === 'APPROVAL_UNAVAILABLE')
  await assert.rejects(() => requestHostApproval(approveStub(), { agent: null }, ASK), (e) => e.code === 'APPROVAL_UNAVAILABLE')
  await assert.rejects(
    () => requestHostApproval({ approval: { async request() { throw new Error('boom') } } }, { agent: {} }, ASK),
    (e) => e.code === 'APPROVAL_UNAVAILABLE',
  )
})

test('T2.1-3 摘要绑定：指纹键序/ID 序无关；载荷/版本一变指纹即变（旧凭证跨内容作废）', () => {
  const rows = (payload) => [
    { id: 'dc-b', layer: 'O2', targetKind: 'ScoreRule', name: 'r', payload },
    { id: 'dc-a', layer: 'O1', targetKind: 'ObjectType', targetId: 'OBJ-X', op: 'update', name: 'x', payload: {} },
  ]
  const d1 = digestDraftBatch('pkg', '1.0.0', rows({ w: 1 }))
  const d2 = digestDraftBatch('pkg', '1.0.0', [...rows({ w: 1 })].reverse())
  assert.equal(d1, d2, 'ID 顺序不影响指纹')
  assert.notEqual(d1, digestDraftBatch('pkg', '1.0.0', rows({ w: 2 })), '载荷变化指纹必须变')
  assert.notEqual(d1, digestDraftBatch('pkg', '1.0.1', rows({ w: 1 })), '目标版本变化指纹必须变')
  assert.equal(actionDigest({ a: 1, b: 2 }), actionDigest({ b: 2, a: 1 }), '键序无关')
  assert.notEqual(actionDigest({ a: 1 }), actionDigest({ a: 2 }))
})

test('T2.1-4 源断言：人审写工具同族（建模六工具 + 发布业务三工具）闭包先过批准卡才落动作；批准摘要绑定载荷，发布/物化族另锚批准后复核（APPROVAL_STALE）+ 凭证留痕（approvalDigest）', () => {
  const src = readFileSync(join(REPO, 'runtime', 'src', 'agent-tools.ts'), 'utf8')
  for (const tool of ['apply_draft', 'reject_draft', 'create_package', 'save_skeleton', 'annotate_experience', 'abstract_experience', 'publish_business', 'activate_business', 'rollback_business']) {
    const head = src.indexOf(`name: '${tool}'`)
    assert.ok(head > 0, `${tool} 登记应在场`)
    const next = src.indexOf("name: '", head + 10)
    const slice = src.slice(head, next > 0 ? next : src.length)
    const approveAt = slice.indexOf('await approve(exec')
    assert.ok(approveAt > 0, `${tool} 闭包须过批准卡（T2.1）`)
    // 批准摘要必须绑定载荷指纹（内联 digest: actionDigest(…) 或先算 const digest = …）
    assert.ok(
      /digest:\s*actionDigest\(|const digest = (?:actionDigest|digestDraftBatch)\(/.test(slice),
      `${tool} 批准摘要须绑定载荷指纹（T2.1）`,
    )
  }
  // 发布/物化族的「批准后复核 + 凭证留痕」逐闭包锚定（不再靠全局 includes 蒙混）：
  // apply_draft 批后复核草案漂移（APPROVAL_STALE）+ review 留痕 approvalDigest
  const applySlice = src.slice(src.indexOf("name: 'apply_draft'"), src.indexOf("name: 'reject_draft'"))
  assert.ok(applySlice.includes('APPROVAL_STALE'), 'apply_draft 批准后草案漂移须作废凭证（APPROVAL_STALE）')
  assert.ok(applySlice.includes('approvalDigest'), 'apply_draft review 留痕须绑批次摘要')
  // publish_business 批后复核包内容漂移 + approvalDigest 入发布台账 history
  const pubSlice = src.slice(src.indexOf("name: 'publish_business'"), src.indexOf("name: 'activate_business'"))
  assert.ok(pubSlice.includes('APPROVAL_STALE'), 'publish_business 批准后包内容漂移须作废凭证（APPROVAL_STALE）')
  assert.ok(pubSlice.includes('approvalDigest'), 'publish_business 留痕 approvalDigest 入发布台账')
  // activate/rollback 为指针动作（无内容漂移面），但凭证摘要必须入 history 留痕
  const actSlice = src.slice(src.indexOf("name: 'activate_business'"), src.indexOf("name: 'rollback_business'"))
  const rbSlice = src.slice(src.indexOf("name: 'rollback_business'"), src.indexOf("name: 'create_package'"))
  assert.ok(actSlice.includes('approvalDigest'), 'activate_business 留痕 approvalDigest 入发布台账')
  assert.ok(rbSlice.includes('approvalDigest'), 'rollback_business 留痕 approvalDigest 入发布台账')
  // humanApproved 布尔不再是凭证：凭证只认服务回执（批准闸代码不得读 humanApproved）
  const apSrc = readFileSync(join(REPO, 'runtime', 'src', 'agent-approval.ts'), 'utf8')
  const apCode = apSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  assert.ok(!/humanApproved/.test(apCode), '批准闸代码不得读 humanApproved 布尔')
  assert.ok(apCode.includes("'allowed-once'"), '仅 allowed-once 放行')
})
test('T2.2-3 源断言：HUMAN_REVIEW 是硬停点——自动执行不过人审点（reviewBarrier + HUMAN_REVIEW_PENDING）', () => {
  const src = readFileSync(join(REPO, 'core', 'src', 'scenario.ts'), 'utf8')
  assert.ok(src.includes('reviewBarrier'), '人审屏障留痕字段应在场')
  assert.ok(src.includes('HUMAN_REVIEW_PENDING'), '屏障拦打分段须显式报停点待放行')
  const caseIdx = src.indexOf("case 'HUMAN_REVIEW'")
  const caseSlice = src.slice(caseIdx, caseIdx + 400)
  assert.ok(caseSlice.includes('reviewBarrier = {'), 'HUMAN_REVIEW 案例须立屏障')
  // 屏障后的步骤不得进叙述装配（skipped SKILL_RUN 过滤）
  assert.ok(src.includes('!skippedSteps.has(s.stepId)'), '叙述装配须过滤屏障后步骤')
})
test('T3-1 源断言：最终回答守卫挂上 llm/stream 出口——禁语/数字核正/无运行支撑降级在场', () => {
  const toolsSrc = readFileSync(join(REPO, 'runtime', 'src', 'agent-tools.ts'), 'utf8')
  assert.ok(toolsSrc.includes("ctx.on('llm/stream'"), '回答守卫须挂在 llm/stream 瀑布')
  assert.ok(toolsSrc.includes('createAnswerGuard'), '回答守卫注册在场')
  const guardSrc = readFileSync(join(REPO, 'runtime', 'src', 'agent-answer-guard.ts'), 'utf8')
  assert.ok(guardSrc.includes('UNGROUNDED_FOOTER'), '无运行支撑降级页脚在场')
  assert.ok(guardSrc.includes('processAnswerText(source'), 'block-end 汇编文本须全量处理覆写（权威内容）')
  assert.ok(guardSrc.includes('chunk.block.text'), '权威内容取汇编块文本')
  assert.ok(guardSrc.includes("RUN_TOOL_NAMES.has(name)"), '运行证据只认 run_* / invoke_expert 工具结果')
  assert.ok(!guardSrc.includes("case 'reasoning-delta'"), '思考块不过闸（无专门分支）')
})
test('T4-1/T4-2 源断言：动作执行器闭环 + 全工具沙箱收口在场', () => {
  const grantsSrc = readFileSync(join(REPO, 'runtime', 'src', 'agent-grants.ts'), 'utf8')
  assert.ok(grantsSrc.includes("'execute_behavior_action'"), '动作工具须进 ONTOOL_NAMES（objectRef 过对象收权）')
  const execSrc = readFileSync(join(REPO, 'runtime', 'src', 'action-executor.ts'), 'utf8')
  assert.ok(execSrc.includes('conn.compensate'), '失败补偿（saga 反向动作）在场')
  assert.ok(execSrc.includes('ActionExecuteError'), '部分效应（带单号失败）触发补偿在场')
  assert.ok(execSrc.includes('replayed: true'), '幂等重放在场')
  assert.ok(execSrc.includes('actions'), '台账落 actions/ 目录')
  // R1/R6：损坏 fail-closed / 原子占位互斥 / 批准上下文绑定 / 效应不明不写无效应失败
  assert.ok(execSrc.includes('ACTION_LEDGER_CORRUPT'), '台账损坏 fail-closed 在场')
  // M2/D：占位互斥由 SQLite 唯一约束 + 短事务承载（原 JSON wx 原子创建）
  assert.ok(execSrc.includes('ACTION_EXISTS'), '原子占位（跨会话互斥）在场——占位冲突显式码')
  const storeSrc = readFileSync(join(REPO, 'runtime', 'src', 'action-store.ts'), 'utf8')
  assert.ok(storeSrc.includes('primary key'), '业务键唯一约束在场（单派发者）')
  assert.ok(storeSrc.includes('begin immediate'), '占位短事务在场（批准/网络等待不持事务）')
  assert.ok(storeSrc.includes('ACTION_CONFLICT'), '同键不同载荷显式冲突在场')
  assert.ok(execSrc.includes('approvalContext'), '批准上下文绑定在场')
  assert.ok(execSrc.includes('ACTION_UNKNOWN_EFFECT'), '效应不明走对账、不写无效应失败在场')
  const sandboxSrc = readFileSync(join(REPO, 'runtime', 'src', 'agent-sandbox.ts'), 'utf8')
  assert.ok(sandboxSrc.includes('TOOL_SANDBOX_DENIED'), '沙箱拒绝码在场')
  assert.ok(sandboxSrc.includes("startsWith(ONTO_PRESET_PREFIX)"), '沙箱仅约束 onto 专家会话')
  const toolsSrc2 = readFileSync(join(REPO, 'runtime', 'src', 'agent-tools.ts'), 'utf8')
  assert.ok(toolsSrc2.includes('toolSandboxDecision('), 'guard 须收口沙箱判定')
  assert.ok(toolsSrc2.includes('await approve(exec'), '动作执行须过系统批准卡')
})

/* ── PR#20 复审修复不变量表：1/2/3 三面行为断言 + item5/6 行为（全表重放） ── */

test('INV-1 六元组入口门行为（item1）：身份 null → act/history/export/formal-read 拒、explore 读放行；三查/角色/dataScope 各拒', () => {
  const CHECKS = {
    typeExists: (t) => t === 'OBJ-AML-ACCOUNT',
    instanceExists: (t, i) => t === 'OBJ-AML-ACCOUNT' && i === 'ACCT-001',
  }
  const TARGET = { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' }
  businessPolicy.setIdentityProvider(null)
  try {
    // 身份不可解析（正式模式保持关闭）：act / history / export / formal-read 一律拒
    expectCode(() => requireBizAuth('act', TARGET, CHECKS), 'OBJECT_NOT_GRANTED')
    expectCode(() => requireBizAuth('history', null, CHECKS), 'OBJECT_NOT_GRANTED')
    expectCode(() => requireBizAuth('export', null, CHECKS), 'OBJECT_NOT_GRANTED')
    expectCode(() => requireBizAuth('read', TARGET, CHECKS, { analysisMode: 'formal' }), 'OBJECT_NOT_GRANTED')
    // explore 读面放行（未核验降级轴）
    assert.equal(requireBizAuth('read', TARGET, CHECKS, { analysisMode: 'explore' }), undefined)
    assert.equal(requireBizAuth('expand', TARGET, CHECKS, { analysisMode: 'explore' }), undefined)
    assert.equal(requireBizAuth('related-read', TARGET, CHECKS), undefined)
    // 可解析身份 → 全量 authorize：三查各拒一次 + 角色不足 + dataScope 越界
    businessPolicy.setIdentityProvider(() => ({
      userId: 'u-1',
      tenant: 't-1',
      roles: ['analyst'],
      dataScope: { objectTypes: ['OBJ-AML-ACCOUNT'] },
    }))
    expectCode(
      () => requireBizAuth('read', { type: 'OBJ-GHOST', instance: 'x' }, CHECKS),
      'OBJECT_NOT_GRANTED', // 检查一：类型不存在
    )
    expectCode(
      () => requireBizAuth('read', { type: 'OBJ-AML-ACCOUNT', instance: 'GHOST' }, CHECKS),
      'OBJECT_NOT_GRANTED', // 检查二：实例不存在
    )
    businessPolicy.setIdentityProvider(() => ({
      userId: 'u-1',
      tenant: 't-1',
      roles: ['viewer'],
      dataScope: { objectTypes: ['OBJ-AML-ACCOUNT'] },
    }))
    expectCode(() => requireBizAuth('act', TARGET, CHECKS), 'OBJECT_NOT_GRANTED') // 检查三：角色不足
    businessPolicy.setIdentityProvider(() => ({
      userId: 'u-1',
      tenant: 't-1',
      roles: ['analyst'],
      dataScope: { objectTypes: ['OBJ-AML-TXN'] },
    }))
    expectCode(() => requireBizAuth('act', TARGET, CHECKS), 'OBJECT_NOT_GRANTED') // dataScope 越界
  } finally {
    businessPolicy.setIdentityProvider(null)
  }
})

test('INV-2 提案错连接器行为（item2）：simulated 提案不得经换名/换环境连接器执行（零派发、不消费）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-onto-inv2-'))
  const store = actionStoreFor(root)
  const INTENT = { behaviorId: 'BHV-TST-X', objectRef: 'OBJ-TST-A:inst1', payload: { amount: 1 } }
  const dec = store.createDecision({
    runId: 'run-inv2',
    candidateIds: ['CAND-001'],
    snapshotDigest: 'snap',
    ruleFingerprint: 'rule',
    reviewer: 'host:u-1',
    decision: 'approved',
  })
  const proposal = store.createProposal({
    decisionId: dec.decisionId,
    runId: 'run-inv2',
    candidateId: 'CAND-001',
    behaviorId: INTENT.behaviorId,
    objectRef: INTENT.objectRef,
    payload: INTENT.payload,
    intentDigest: digestAction(INTENT),
    connectorId: 'sim-conn',
    connectorEnv: 'local-sim',
  })
  let calls = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'x' }
    },
    async compensate() {},
  }, { id: 'formal-conn', env: 'prod', kind: 'simulated' })
  try {
    await assert.rejects(
      () =>
        executeBehaviorAction({
          root,
          intent: INTENT,
          pkg: { name: 'p', version: '1.0.0' },
          behavior: { id: INTENT.behaviorId },
          proposalId: proposal.proposalId,
          requestGrant: async () => ({ approvalDigest: 'ap', approvedAt: 't' }),
          inFlightWaitMs: 0,
        }),
      (e) => e.code === 'PROPOSAL_CONNECTOR_MISMATCH',
    )
    assert.equal(calls, 0, '错连接器零派发')
    assert.equal(store.getProposal(proposal.proposalId).status, 'pending', '拒绝不得消费提案')
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('INV-7 提案强绑定（P0-1）：缺 proposalId 执行 → PROPOSAL_REQUIRED（零外部效应、占位不发生）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-onto-inv7-'))
  const INTENT = { behaviorId: 'BHV-TST-X', objectRef: 'OBJ-TST-A:inst1', payload: { amount: 1 } }
  let calls = 0
  let grants = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'x' }
    },
    async compensate() {},
  }, { id: 'sim-conn', env: 'local-sim', kind: 'simulated' })
  try {
    await assert.rejects(
      () =>
        executeBehaviorAction({
          root,
          intent: INTENT,
          pkg: { name: 'p', version: '1.0.0' },
          behavior: { id: INTENT.behaviorId },
          requestGrant: async () => {
            grants++
            return { approvalDigest: 'ap', approvedAt: 't' }
          },
          inFlightWaitMs: 0,
        }),
      (e) => e.code === 'PROPOSAL_REQUIRED',
      '缺提案执行须拒 PROPOSAL_REQUIRED',
    )
    assert.equal(calls, 0, '缺提案外部效应为零')
    assert.equal(grants, 0, '缺提案不进批准卡')
    assert.equal(actionStoreFor(root).listActions().length, 0, '原子占位未发生（无 claimed 台账行）')
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('INV-3 query-miss 不翻态行为（item3）：查无/截断窗口保持 unknown，仅外部明确回执定终态', async () => {
  const INTENT = { behaviorId: 'BHV-TST-X', objectRef: 'OBJ-TST-A:inst1', payload: {} }
  // 查无（外部回 unknown）→ 保持 unknown（不得收窄成 not-executed）
  const miss = createExtApiConnector({
    baseUrl: 'http://x',
    token: 't',
    fetchImpl: async () => new Response(JSON.stringify({ state: 'unknown' }), { status: 200 }),
  })
  assert.equal((await miss.queryResult(INTENT, 'key-miss')).state, 'unknown')
  // 截断审计窗口（200 条不含本键）→ 同样保持 unknown（人工重发会重复外部效应）
  const items = Array.from({ length: 200 }, (_, i) => ({ idempotencyKey: `other-${i}` }))
  const truncated = createExtApiConnector({
    baseUrl: 'http://x',
    token: 't',
    fetchImpl: async (url) =>
      String(url).includes('audit')
        ? new Response(JSON.stringify({ items }), { status: 200 })
        : new Response(JSON.stringify({ state: 'unknown' }), { status: 200 }),
  })
  assert.equal((await truncated.queryResult(INTENT, 'key-buried')).state, 'unknown')
  // 仅外部明确回执可定终态
  const explicit = createExtApiConnector({
    baseUrl: 'http://x',
    token: 't',
    fetchImpl: async () => new Response(JSON.stringify({ state: 'not-executed' }), { status: 200 }),
  })
  assert.equal((await explicit.queryResult(INTENT, 'key-none')).state, 'not-executed')
})

test('INV-5/6 连接器性质按 kind 标注 + businessWindow 按记录时间（fresh 门 fail-closed）', async () => {
  const jsonRes = (body) => new Response(JSON.stringify(body), { status: 200 })
  // item5：nature 按 kind 标注——测试 API 不得自称 business-source
  const stub = async () => jsonRes({ items: [], nextCursor: null, complete: true, fetchedAt: 'T0' })
  assert.equal(createExtDataConnector({ baseUrl: 'http://x', token: 't', fetchImpl: stub }).nature, 'simulated', '缺省 simulated')
  assert.equal(createExtDataConnector({ baseUrl: 'http://x', token: 't', fetchImpl: stub, kind: 'simulated' }).nature, 'simulated')
  assert.equal(createExtDataConnector({ baseUrl: 'http://x', token: 't', fetchImpl: stub, kind: 'formal' }).nature, 'business-source')
  // item6：businessWindow 按记录时间——窗外记录剔除，窗口=存活记录 [min,max]
  const rows = {
    items: [
      { custNo: 'C1', custType: 'personal', createdAt: '2026-11-10T00:00:00Z' },
      { custNo: 'C2', custType: 'personal', createdAt: '2026-11-20T00:00:00Z' },
    ],
    nextCursor: null,
    complete: true,
    fetchedAt: 'T0',
  }
  const conn = createExtDataConnector({
    baseUrl: 'http://x',
    token: 't',
    fetchImpl: async () => jsonRes(rows),
  })
  const out = await conn.fetch(
    { objectTypes: ['OBJ-AML-CUSTOMER'], timeWindow: { from: '2026-11-01T00:00:00Z', to: '2026-11-15T00:00:00Z' } },
    { tenant: 't', objectTypes: ['OBJ-AML-CUSTOMER'] },
  )
  assert.deepEqual(out.dataset.objects.map((o) => o.id), ['C1'], '窗外记录按记录时间剔除（C2 2026-11-20 在窗外）')
  assert.equal(out.businessWindow.from, '2026-11-10T00:00:00.000Z')
  assert.equal(out.businessWindow.to, '2026-11-10T00:00:00.000Z', '窗口 = 存活记录的记录时间 [min,max]')
  // 无记录时间 → to 留空（fresh 门 fail-closed：不得以取数时刻冒充记录时间使 fresh 恒真）
  const noTime = createExtDataConnector({
    baseUrl: 'http://x',
    token: 't',
    fetchImpl: async () => jsonRes({ items: [{ custNo: 'C3', custType: 'x' }], nextCursor: null, complete: true, fetchedAt: 'T0' }),
  })
  const out2 = await noTime.fetch(
    { objectTypes: ['OBJ-AML-CUSTOMER'] },
    { tenant: 't', objectTypes: ['OBJ-AML-CUSTOMER'] },
  )
  assert.equal(out2.businessWindow.to, '', '无记录时间不得声称时效')
  // fresh 门生效：to 非法 → dataBasis.fresh=false（registry 判定）
  const root = mkdtempSync(join(tmpdir(), 'dsh-onto-inv6-'))
  const reg = new DataSourceRegistry()
  reg.register('SRC-INV-6', noTime)
  try {
    const res = await reg.fetch({
      sourceId: 'SRC-INV-6',
      query: {},
      tenant: 't',
      root,
      now: () => new Date('2026-11-16T00:00:00Z'),
    })
    assert.equal(res.dataBasis.fresh, false, 'businessWindow.to 空 → fresh=false（时效不可证）')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/* ── G8 wire 端点不变量表（PR#32 复审）：人审写操作同族 6 端点 + 审计包导入/复核面 2 端点（全表重放） ────
 * 口径参照 reviewExperience/recordReviewDecision 人审写操作条目：
 * 无身份 → REVIEWER_UNCONFIRMED（fail-closed 先行，防探测）；写操作 humanReviewRequired 恒 true；
 * 输出过禁语断言（N10a）。listReleases 为只读台账面，仅身份不变量。
 * importAuditPackage/reviewAuditPackage（raas 信号②复核面）：strict 归属隔离——
 * 无身份 OBJECT_NOT_GRANTED、跨 accessBinding 覆盖/复核拒、同绑定放行。 */

const WIRE_PHRASES = ['认定违规'] // minimalPkg 场景红线

async function expectWireCode(fn, origCode) {
  await assert.rejects(fn, (e) => {
    const got = e.details?.origCode ?? e.code
    assert.equal(got, origCode, `expected origCode ${origCode}, got ${got} (code=${e.code})`)
    return true
  })
}

function wireFixture(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-onto-g8-'))
  const wsRoot = join(dir, 'dsh-onto', 'workspace')
  mkdirSync(wsRoot, { recursive: true })
  const ws = new PackageWorkspace(wsRoot)
  const issuePkg = (name, version) => {
    const vdir = ws.createPackage({ name, version, domain: 'TST' })
    const pkg = minimalPkg({
      meta: {
        kind: 'BusinessOntologyPackage',
        name,
        version,
        domain: 'TST',
        metaFrameworkVersion: '1.0',
        status: 'DRAFT',
        issueRecord: [],
        externalRefs: [],
      },
    })
    savePackage(vdir, pkg)
    ws.transition(name, version, 'IN_REVIEW')
    ws.transition(name, version, 'ISSUED', '授权人（人工）')
    derivePackage(vdir)
    return vdir
  }
  const dir100 = issuePkg('test-pkg', '1.0.0')
  const ctx = new Context()
  ctx.reflect.provide('profileContext', { dir })
  const runtime = runtimeContextForHost(ctx[Context.root])
  // strict 形态可选：服务构造时读 strict 旗（须先 enable 再 new）
  if (opts.strict === true) runtime.run(() => enableStrictReleaseMode())
  const service = new OntoRuntime(ctx)
  const setIdentity = (provider) => {
    runtime.run(() => businessPolicy.setIdentityProvider(provider))
  }
  setIdentity(() => ({
    userId: 'u-g8',
    tenant: 't1',
    roles: ['analyst'],
    dataScope: {},
  }))
  return {
    dir,
    ws,
    wsRoot,
    service,
    runtime,
    dir100,
    issuePkg,
    setIdentity,
    dispose() {
      runtime.run(() => businessPolicy.setIdentityProvider(null))
      closeActionStore(wsRoot)
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** 最小运行留痕（供 annotateExperience 有卡面）：直接走 core runScenario + RunRecord。 */
function seedWireRun(wsRoot, dir, runId) {
  const dataset = {
    objects: [{ id: 'INST-1', type: 'OBJ-TST-A' }],
    relations: [],
    behaviors: [],
    candidates: [{ candidateId: 'CAND-1', objectRef: 'OBJ-TST-A:INST-1', features: {} }],
  }
  const result = runScenario(dir, 'SCN-TST-1', dataset)
  const rec = buildRunRecord({
    package: { name: 'test-pkg', version: '1.0.0' },
    dataset,
    result,
    redlines: [],
  })
  saveRunRecord(wsRoot, rec)
  return rec
}

test('G8-IAP/RAV 审计包导入/复核：strict 归属隔离（无身份拒、跨绑定拒、同绑定放行）+ 禁语零命中', async () => {
  const f = wireFixture({ strict: true })
  try {
    const rec = seedWireRun(f.wsRoot, f.dir100, 'run-g8iap0001')
    exportAuditPackage(f.wsRoot, rec.runId, { chain: { decisions: [], proposals: [], actions: [] } })
    const expDir = join(f.wsRoot, 'runs', 'exports')
    const pkgFiles = readdirSync(expDir).map((name) => ({ name, content: readFileSync(join(expDir, name), 'utf8') }))
    const identityA = () => ({ userId: 'u-g8', tenant: 't1', roles: ['analyst'], dataScope: {} })
    const identityB = () => ({ userId: 'u-g8b', tenant: 't1', roles: ['analyst'], dataScope: {} })
    assert.notEqual(runAccessBinding(identityA()), runAccessBinding(identityB()), 'A/B 绑定须不同（隔离前提）')

    // 无身份 → OBJECT_NOT_GRANTED（fail-closed 先行，防探测）
    f.setIdentity(null)
    await expectWireCode(() => f.service.remoteExportImportAuditPackage({ files: pkgFiles }), 'OBJECT_NOT_GRANTED')
    await expectWireCode(() => f.service.remoteExportReviewAuditPackage({ runId: rec.runId }), 'OBJECT_NOT_GRANTED')

    // 归属方 A：导入 + 复核放行；输出过禁语
    f.setIdentity(identityA)
    const out = await f.service.remoteExportImportAuditPackage({ files: pkgFiles })
    assert.equal(out.runId, rec.runId)
    const { view } = await f.service.remoteExportReviewAuditPackage({ runId: rec.runId })
    assert.equal(view.runId, rec.runId)
    assertNoForbiddenPhrases(view, WIRE_PHRASES)

    // 跨绑定 B：不得覆盖他人导入的证据、不得复核他人导入（不泄内容）
    f.setIdentity(identityB)
    await expectWireCode(() => f.service.remoteExportImportAuditPackage({ files: pkgFiles }), 'OBJECT_NOT_GRANTED')
    await expectWireCode(() => f.service.remoteExportReviewAuditPackage({ runId: rec.runId }), 'OBJECT_NOT_GRANTED')

    // A 回归：同绑定覆盖放行
    f.setIdentity(identityA)
    await f.service.remoteExportImportAuditPackage({ files: pkgFiles })
  } finally {
    f.dispose()
  }
})

test('G8-EXA annotateExperience：无身份 REVIEWER_UNCONFIRMED；humanReviewRequired 恒 true + 禁语零命中', async () => {
  const f = wireFixture()
  try {
    const rec = seedWireRun(f.wsRoot, f.dir100, 'run-g8exa00001')
    f.setIdentity(null)
    await expectWireCode(
      () => f.service.remoteExportAnnotateExperience({ runId: rec.runId, outcome: 'success' }),
      'REVIEWER_UNCONFIRMED',
    )
    f.setIdentity(() => ({ userId: 'u-g8', tenant: 't1', roles: ['analyst'], dataScope: {} }))
    const out = await f.service.remoteExportAnnotateExperience({ runId: rec.runId, outcome: 'success' })
    assert.equal(out.humanReviewRequired, true)
    assert.equal(out.created, true)
    assertNoForbiddenPhrases(out, WIRE_PHRASES)
  } finally {
    f.dispose()
  }
})

test('G8-EXB abstractExperiences：无身份 REVIEWER_UNCONFIRMED；humanReviewRequired 恒 true + 禁语零命中', async () => {
  const f = wireFixture()
  try {
    f.setIdentity(null)
    await expectWireCode(
      () => f.service.remoteExportAbstractExperiences({ packageId: 'test-pkg@1.0.0' }),
      'REVIEWER_UNCONFIRMED',
    )
    f.setIdentity(() => ({ userId: 'u-g8', tenant: 't1', roles: ['analyst'], dataScope: {} }))
    // 发现面（扫全库）：空库也回 humanReviewRequired 恒 true（物化必经人审）
    const out = await f.service.remoteExportAbstractExperiences({})
    assert.equal(out.humanReviewRequired, true)
    assertNoForbiddenPhrases(out, WIRE_PHRASES)
  } finally {
    f.dispose()
  }
})

test('G8-RLS listReleases：无身份 REVIEWER_UNCONFIRMED（只读台账面同 fail-closed）', async () => {
  const f = wireFixture()
  try {
    f.setIdentity(null)
    await expectWireCode(() => f.service.remoteExportListReleases(), 'REVIEWER_UNCONFIRMED')
    f.setIdentity(() => ({ userId: 'u-g8', tenant: 't1', roles: ['analyst'], dataScope: {} }))
    const out = await f.service.remoteExportListReleases()
    assert.ok(Array.isArray(out.packages))
    assert.ok(Array.isArray(out.history))
    assert.ok(out.packages.some((p) => p.name === 'test-pkg'))
    assertNoForbiddenPhrases(out, WIRE_PHRASES)
  } finally {
    f.dispose()
  }
})

test('G8-RPS publishRelease：无身份 REVIEWER_UNCONFIRMED；humanReviewRequired 恒 true + 禁语零命中', async () => {
  const f = wireFixture()
  try {
    f.setIdentity(null)
    await expectWireCode(
      () => f.service.remoteExportPublishRelease({ name: 'test-pkg', version: '1.0.0' }),
      'REVIEWER_UNCONFIRMED',
    )
    f.setIdentity(() => ({ userId: 'u-g8', tenant: 't1', roles: ['analyst'], dataScope: {} }))
    const out = await f.service.remoteExportPublishRelease({ name: 'test-pkg', version: '1.0.0' })
    assert.equal(out.humanReviewRequired, true)
    assert.equal(out.activated, false, '发布不激活——激活是独立人工动作')
    assertNoForbiddenPhrases(out, WIRE_PHRASES)
  } finally {
    f.dispose()
  }
})

test('G8-RAC activateRelease：无身份 REVIEWER_UNCONFIRMED；humanReviewRequired 恒 true + 禁语零命中', async () => {
  const f = wireFixture()
  try {
    f.setIdentity(null)
    await expectWireCode(
      () => f.service.remoteExportActivateRelease({ name: 'test-pkg', version: '1.0.0' }),
      'REVIEWER_UNCONFIRMED',
    )
    f.setIdentity(() => ({ userId: 'u-g8', tenant: 't1', roles: ['analyst'], dataScope: {} }))
    await f.service.remoteExportPublishRelease({ name: 'test-pkg', version: '1.0.0' })
    const out = await f.service.remoteExportActivateRelease({ name: 'test-pkg', version: '1.0.0' })
    assert.equal(out.humanReviewRequired, true)
    assert.equal(out.previous, null)
    assertNoForbiddenPhrases(out, WIRE_PHRASES)
  } finally {
    f.dispose()
  }
})

test('G8-RBR rollbackRelease：无身份 REVIEWER_UNCONFIRMED；humanReviewRequired 恒 true + 禁语零命中', async () => {
  const f = wireFixture()
  try {
    f.setIdentity(null)
    await expectWireCode(() => f.service.remoteExportRollbackRelease({ name: 'test-pkg' }), 'REVIEWER_UNCONFIRMED')
    f.setIdentity(() => ({ userId: 'u-g8', tenant: 't1', roles: ['analyst'], dataScope: {} }))
    // 双版本激活后回滚（成功面）
    await f.service.remoteExportPublishRelease({ name: 'test-pkg', version: '1.0.0' })
    await f.service.remoteExportActivateRelease({ name: 'test-pkg', version: '1.0.0' })
    f.issuePkg('test-pkg', '1.1.0')
    await f.service.remoteExportPublishRelease({ name: 'test-pkg', version: '1.1.0' })
    await f.service.remoteExportActivateRelease({ name: 'test-pkg', version: '1.1.0' })
    const out = await f.service.remoteExportRollbackRelease({ name: 'test-pkg' })
    assert.equal(out.humanReviewRequired, true)
    assert.equal(out.rolledBackTo, '1.0.0')
    assertNoForbiddenPhrases(out, WIRE_PHRASES)
  } finally {
    f.dispose()
  }
})

/* ── P0-2 动作可处置门（G8 wire 面）：REVIEW_NOT_DISPOSABLE / PROPOSAL_NOT_DISPOSABLE（全表重放） ──── */

/** 造带可处置判据的 RunRecord（dataStatus/contractStatus/analysisMode 按 P0-2 语义注入）。 */
function seedDisposableWireRun(f, runId, resultOverrides = {}, recordOpts = {}) {
  const dataset = {
    objects: [{ id: 'INST-1', type: 'OBJ-TST-A' }],
    relations: [],
    behaviors: [],
    candidates: [{ candidateId: 'CAND-1', objectRef: 'OBJ-TST-A:INST-1', features: {} }],
  }
  const result = {
    scenarioId: 'SCN-TST-1',
    runId,
    startedAt: '2026-12-15T00:00:00.000Z',
    candidates: [
      {
        candidateId: 'CAND-1',
        objectRef: 'OBJ-TST-A:INST-1',
        riskScore: 0.9,
        hitRuleIds: ['RULE-TST-S1'],
        evidenceChains: [{ ruleId: 'RULE-TST-S1', score: 0.9, evidence: 'e' }],
        narrative: [],
        pendingChecks: [],
        pendingVerification: false,
      },
    ],
    excluded: [],
    humanReviewRequired: true,
    reviewGate: { threshold: 0.5, required: true, requireReviewFor: ['high'] },
    ruleHitLog: [{ ruleId: 'RULE-TST-S1', candidateId: 'CAND-1', score: 0.9, ts: '2026-12-15T00:00:01.000Z' }],
    audit: { checks: [], forbiddenPhraseHits: [], passed: true },
    ...resultOverrides,
  }
  const rec = buildRunRecord({
    package: { name: 'test-pkg', version: '1.0.0' },
    dataset,
    result,
    redlines: [],
    ...recordOpts,
  })
  saveRunRecord(f.wsRoot, rec)
  return rec
}

test('G8-RVD recordReviewDecision：dataStatus=insufficient → REVIEW_NOT_DISPOSABLE（零写入、不进桥接）', async () => {
  const f = wireFixture()
  try {
    const rec = seedDisposableWireRun(f, 'run-g8rvd0001', { dataStatus: 'insufficient' })
    const store = actionStoreFor(f.wsRoot)
    const before = store.listDecisions().length
    await expectWireCode(
      () => f.service.remoteExportRecordReviewDecision({
        runId: rec.runId,
        candidateIds: ['CAND-1'],
        snapshotDigest: rec.datasetDigest,
        ruleFingerprint: 'test-pkg@1.0.0',
        decision: 'approved',
      }),
      'REVIEW_NOT_DISPOSABLE',
    )
    assert.equal(store.listDecisions().length, before, '不可处置批准零写入')
    // 驳回路径不受可处置门限制（门只拦 approved）
    const rejected = await f.service.remoteExportRecordReviewDecision({
      runId: rec.runId,
      candidateIds: ['CAND-1'],
      snapshotDigest: rec.datasetDigest,
      ruleFingerprint: 'test-pkg@1.0.0',
      decision: 'rejected',
    })
    assert.equal(rejected.decision, 'rejected')
  } finally {
    f.dispose()
  }
})

test('G8-CPD createActionProposal：不可处置运行的旧批准 → PROPOSAL_NOT_DISPOSABLE（零提案、零外部效应）；formal 连接器 × 非 formal 运行同拒', async () => {
  const f = wireFixture()
  let calls = 0
  const fake = {
    async execute() {
      calls++
      return { externalRef: 'x' }
    },
    async compensate() {},
  }
  try {
    const store = actionStoreFor(f.wsRoot)
    const before = store.listProposals().length
    const mkArgs = (dec, rec) => ({
      decisionId: dec.decisionId,
      runId: rec.runId,
      candidateId: 'CAND-1',
      name: 'test-pkg',
      version: '1.0.0',
      behaviorId: 'BHV-TST-X',
      objectRef: 'OBJ-TST-A:INST-1',
      payload: { note: 'x' },
    })

    // ① insufficient 运行上的旧批准（store 直造，绕过复核校验）→ 拒
    const insuf = seedDisposableWireRun(f, 'run-g8cpd0001', { dataStatus: 'insufficient' })
    const decInsuf = store.createDecision({
      runId: insuf.runId, candidateIds: ['CAND-1'],
      snapshotDigest: 's-insuf', ruleFingerprint: 'r-insuf', reviewer: 'host:g8', decision: 'approved',
    })
    await expectWireCode(() => f.service.remoteExportCreateActionProposal(mkArgs(decInsuf, insuf)), 'PROPOSAL_NOT_DISPOSABLE')

    // ② formal 连接器 × 旧记录（缺 analysisMode）→ fail-closed 拒
    // （连接器注册在 fixture 的 runtime 上下文内——wire 方法经 runtime.bind 执行，读该上下文的连接器状态）
    const legacy = seedDisposableWireRun(f, 'run-g8cpd0002')
    const decLegacy = store.createDecision({
      runId: legacy.runId, candidateIds: ['CAND-1'],
      snapshotDigest: 's-legacy', ruleFingerprint: 'r-legacy', reviewer: 'host:g8', decision: 'approved',
    })
    f.runtime.run(() => registerActionConnector(fake, { id: 'g8-formal', env: 'prod', kind: 'formal' }))
    await expectWireCode(() => f.service.remoteExportCreateActionProposal(mkArgs(decLegacy, legacy)), 'PROPOSAL_NOT_DISPOSABLE')

    assert.equal(store.listProposals().length, before, '拒绝零提案')
    assert.equal(calls, 0, '提案面零外部效应')
  } finally {
    f.runtime.run(() => registerActionConnector(null))
    f.dispose()
  }
})

/* ── 裁剪面不变量表（信任链边界决策记录 §5 口径三件套，全表重放） ──────────────
 * 口径：不可见=不存在 / 留痕全量·出口裁剪 / 拒 vs 扣留；五通道 = 工具返回值 /
 * render 产物 / 错误消息 / 技能正文 / 导出·生成物。防线改动必须全表重放。 */

const CLP_DIALECT = ['weight', 'expression', 'threshold', 'evidenceTemplate', 'condition', 'factor']
const CLP_GRANT = ['grantScope', 'idRule', '"inputs"', '"outputs"']
const EXEC = { agent: { session: { id: 's-clp' } }, callId: 'c-clp' }

/** 面注册夹具：run-only（业务插件 applyRun）或双面（治理宿主 apply），AML 包进工作区。 */
function setupFaces(faces) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-onto-clp-'))
  const ws = new PackageWorkspace(join(root, 'dsh-onto', 'workspace'))
  cpSync(AML_DIR, ws.versionDir('aml-analysis', '1.0.0'), { recursive: true })
  // P4：aml@1.0.0 已绑定 knowledgeRef——包拷贝须带 K（host 布局 dataDir/knowledge），否则门禁按绑定拒载
  copyRepoKnowledge(join(root, 'dsh-onto', 'knowledge'))
  const services = new Map()
  services.set('profileContext', { dir: root })
  const tools = new Map()
  const ctx = {
    on: () => undefined,
    root: { get: (k) => services.get(k) },
    tools: {
      guard: () => () => undefined,
      register: (d) => {
        tools.set(d.name, d)
      },
    },
  }
  ctx[Symbol.for('cordis.root')] = ctx.root
  provideRuntimeContext(ctx.root, currentRuntimeContext())
  if (faces === 'run') applyRun(ctx)
  else applyTools(ctx)
  return {
    root,
    ws,
    tools,
    dispose() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test('CLP-1 不可见=不存在：run 面只见摘要（无判定依据/无全量收权口径），dev 面在场才全量', async () => {
  // run-only 宿主（AML/TAX/WST 等业务插件 applyRun）：规则黑盒化（判断二）
  const run = setupFaces('run')
  try {
    const args = { name: 'aml-analysis', version: '1.0.0' }
    const pkgOut = await run.tools.get('get_package').execute(args, EXEC)
    assert.equal('ruleIds' in pkgOut, false, 'run 面 get_package 不得带规则清单')
    assert.ok(pkgOut.counts.scoreRules > 0, 'counts 保留「有无规则」')
    const ruleOut = await run.tools.get('get_rule').execute(args, EXEC)
    const ruleRaw = JSON.stringify(ruleOut)
    for (const key of CLP_DIALECT) {
      assert.ok(!ruleRaw.includes(`"${key}"`), `run 面 get_rule 不得含判定依据字段 ${key}`)
    }
    assert.ok(ruleOut.rules.length > 0, '有无规则 + ruleId 引用仍可见')
    const conOut = await run.tools.get('list_tool_contracts').execute(args, EXEC)
    const conRaw = JSON.stringify(conOut)
    for (const key of CLP_GRANT) {
      assert.ok(!conRaw.includes(key), `run 面 list_tool_contracts 不得含收权口径 ${key}`)
    }
    assert.ok(Array.isArray(conOut.objectIds) && conOut.objectIds.length > 0, '可引用 ID 有无仍可见')
    // 五通道⑤ 描述面：run 面不得邀约全量口径（规则外带提示收口）
    assert.ok(!run.tools.get('get_rule').description.includes('全量口径清单'))
  } finally {
    run.dispose()
  }

  // 双面治理宿主（backend apply，dev 面=建模/治理角色）：全量口径可见
  const dev = setupFaces('both')
  try {
    const args = { name: 'aml-analysis', version: '1.0.0' }
    const ruleOut = await dev.tools.get('get_rule').execute(args, EXEC)
    assert.ok('weight' in ruleOut.scoreRules[0], 'dev 面全量口径在场')
    const pkgOut = await dev.tools.get('get_package').execute(args, EXEC)
    assert.ok(pkgOut.ruleIds.length > 0, 'dev 面规则清单在场')
    const conOut = await dev.tools.get('list_tool_contracts').execute(args, EXEC)
    assert.ok('grantScope' in conOut.contracts[0], 'dev 面收权口径在场')
  } finally {
    dev.dispose()
  }
})

test('CLP-2 留痕全量·出口裁剪：归档/留痕保全量，run 面出口（工具返回值/技能正文）裁掉判定依据', async () => {
  const run = setupFaces('run')
  try {
    const args = { name: 'aml-analysis', version: '1.0.0' }
    // 留痕全量：包归档（exportVersion，人审/留痕面）保留规则源全量（权重在场）
    const archive = run.ws.exportVersion('aml-analysis', '1.0.0')
    const ruleFiles = Object.entries(archive.files).filter(([p]) => p.includes('o2-behavior-rules'))
    assert.ok(ruleFiles.length > 0, '归档含 O2 源（留痕全量）')
    assert.ok(ruleFiles.some(([, c]) => /weight:/.test(c)), '规则源含权重（留痕面不裁剪判定依据）')
    // 出口裁剪①工具返回值：run 面 get_rule 摘要无判定依据
    const out = await run.tools.get('get_rule').execute(args, EXEC)
    const raw = JSON.stringify(out)
    for (const key of CLP_DIALECT) assert.ok(!raw.includes(`"${key}"`), `出口不得含 ${key}`)
    // 出口裁剪④技能正文：权重值不进 LLM 面，只留 ruleId 引用
    const body = renderSkillBody(
      { id: 'SKL-TST-N', name: 'n', weights: { 'RULE-TST-X': 0.25 }, steps: [], outputTemplate: 't' },
      { name: 'aml-analysis', version: '1.0.0', domain: 'AML' },
    )
    assert.match(body, /RULE-TST-X/)
    assert.doesNotMatch(body, /0\.25/, '技能正文不得携带权重值')
    // 出口裁剪②render 产物：与返回值同口径
    const rendered = run.tools.get('get_rule').output.render(args, out)
    for (const key of CLP_DIALECT) assert.ok(!String(rendered).includes(`"${key}"`), `render 不得含 ${key}`)
    // ③错误消息面由 I1/I2 穷举覆盖；⑤导出/生成物属人审/留痕面（全量，见上归档断言）
  } finally {
    run.dispose()
  }
})

test('CLP-3 拒 vs 扣留：拒=OBJECT_NOT_GRANTED 码回执；扣留=计数上墙不伪造缺席；悬空引用≠越权', () => {
  // 拒（deny，访问控制语义）：未收权 objectId 明确拒绝并带机器码回执
  const contracts = readToolContracts(AML_DIR)
  assert.match(
    String(grantGuardDecision('list_tool_contracts', { name: 'aml-analysis', version: '1.0.0', objectId: 'OBJ-NOPE' }, () => contracts)),
    /OBJECT_NOT_GRANTED/,
    '拒必须显式（码 + 回执），不是静默裁掉',
  )
  // 扣留（withheld，数据面语义）：进上下文当刻扣留 + 计数上墙
  const identity = {
    userId: 'u-clp',
    tenant: 't1',
    roles: ['analyst'],
    dataScope: { objectTypes: ['OBJ-AML-ACCOUNT'] },
  }
  const dataset = {
    objects: [
      { id: 'ACCT-1', type: 'OBJ-AML-ACCOUNT' },
      { id: 'TXN-1', type: 'OBJ-AML-TXN' },
    ],
    relations: [{ id: 'R1', from: 'ACCT-1', to: 'TXN-1' }],
    behaviors: [],
    candidates: [
      { candidateId: 'C1', objectRef: 'ACCT-1', features: {} },
      { candidateId: 'C2', objectRef: 'TXN-1', features: {} },
    ],
  }
  const { dataset: clipped, withheld } = clipDatasetForScope(identity, dataset)
  assert.equal(withheld.objects, 1)
  assert.equal(withheld.relations, 1, '触碰越权端点的关系整条扣留')
  assert.equal(withheld.candidates, 1)
  assert.equal(clipped.objects.length, 1, '扣留是移出上下文，计数上墙（不静默缩小、不伪造缺席）')
  // 两态防混淆：悬空引用（端点不在数据集）≠ 越权——不扣留不计数
  const dangling = {
    objects: [{ id: 'ACCT-1', type: 'OBJ-AML-ACCOUNT' }],
    relations: [{ id: 'R2', from: 'ACCT-1', to: 'GHOST' }],
    behaviors: [],
    candidates: [],
  }
  const out2 = clipDatasetForScope(identity, dangling)
  assert.equal(out2.withheld.relations, 0, '缺席 ≠ 越权')
  assert.equal(out2.dataset.relations.length, 1)
})
test('INV-8 审批后再核（P0-3）：批准窗口内撤销决定 → DISPATCH_RECHECK_FAILED（零外部效应、占位留码不删）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-onto-inv8-'))
  const INTENT = { behaviorId: 'BHV-TST-X', objectRef: 'OBJ-TST-A:inst1', payload: { amount: 1 } }
  const store = actionStoreFor(root)
  const runRec = buildRunRecord({
    package: { name: 'p', version: '1.0.0' },
    dataset: { objects: [], relations: [], candidates: [] },
    result: {
      scenarioId: 'SCN-TST-1',
      runId: 'run-inv8-001',
      startedAt: '2026-12-15T00:00:00.000Z',
      candidates: [],
      excluded: [],
      humanReviewRequired: true,
      reviewGate: { threshold: 0.5, required: true, requireReviewFor: [] },
      ruleHitLog: [],
      audit: { checks: [], forbiddenPhraseHits: [], passed: true },
    },
    redlines: [],
  })
  saveRunRecord(root, runRec)
  const dec = store.createDecision({
    runId: runRec.runId,
    candidateIds: ['CAND-001'],
    snapshotDigest: runRec.datasetDigest,
    ruleFingerprint: 'p@1.0.0',
    reviewer: 'host:u-1',
    decision: 'approved',
  })
  const proposal = store.createProposal({
    decisionId: dec.decisionId,
    runId: runRec.runId,
    candidateId: 'CAND-001',
    behaviorId: INTENT.behaviorId,
    objectRef: INTENT.objectRef,
    payload: INTENT.payload,
    intentDigest: digestAction(INTENT),
    connectorId: 'sim-conn',
    connectorEnv: 'local-sim',
    connectorKind: 'simulated',
  })
  let calls = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'x' }
    },
    async compensate() {},
  }, { id: 'sim-conn', env: 'local-sim', kind: 'simulated' })
  try {
    await assert.rejects(
      () =>
        executeBehaviorAction({
          root,
          intent: INTENT,
          pkg: { name: 'p', version: '1.0.0' },
          behavior: { id: INTENT.behaviorId },
          proposalId: proposal.proposalId,
          requestGrant: async (digest) => {
            // 批准窗口内撤销决定（直接改台账，模拟第二路/人为篡改）
            const db = new DatabaseSync(join(root, 'actions', 'ledger.db'))
            try {
              db.prepare("update decisions set decision = 'rejected' where decision_id = ?").run(dec.decisionId)
            } finally {
              db.close()
            }
            return { approvalDigest: digest, approvedAt: 't' }
          },
          inFlightWaitMs: 0,
        }),
      (e) => e.code === 'DISPATCH_RECHECK_FAILED',
      '批准窗口内撤销决定须拒 DISPATCH_RECHECK_FAILED',
    )
    assert.equal(calls, 0, '审批后再核失败零外部效应')
    const rows = store.listActions()
    assert.equal(rows.length, 1, '占位如实保留（不静默删除）')
    assert.equal(rows[0].status, 'failed')
    assert.match(rows[0].error ?? '', /DISPATCH_RECHECK_FAILED/)
    assert.equal(store.getProposal(proposal.proposalId).status, 'consumed', '提案单次消费——重试须新提案并重新批准')
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

/* ── P1 台账残余不变量（G8/INV 表追加，全表重放） ─────────────────────────────── */

test('INV-9 台账读回复算（P1）：手改 SQLite 行 intent_digest → 读回 ACTION_LEDGER_CORRUPT（不覆盖不自动修）', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-onto-inv9-'))
  const INTENT = { behaviorId: 'BHV-TST-X', objectRef: 'OBJ-TST-A:inst1', payload: { amount: 1 } }
  const store = actionStoreFor(root)
  const key = 'bk-inv9-tamper'
  store.claim({
    actionId: 'act-inv9-1',
    businessKey: key,
    approvalContext: 'ctx',
    connector: { id: 'sim-conn', env: 'local-sim', kind: 'simulated' },
    behaviorId: INTENT.behaviorId,
    objectRef: INTENT.objectRef,
    payload: INTENT.payload,
    intentDigest: digestAction(INTENT),
    status: 'succeeded',
    phase: 'dispatched',
    approvalDigest: 'ap',
    approvedAt: 't',
    executedAt: 't',
  })
  try {
    assert.equal(loadActionRecord(root, key)?.status, 'succeeded', '原始行通过读回复算')
    const db = new DatabaseSync(join(root, 'actions', 'ledger.db'))
    try {
      db.prepare("update actions set intent_digest = 'tampered-digest' where business_key = ?").run(key)
    } finally {
      db.close()
    }
    assert.throws(
      () => loadActionRecord(root, key),
      (e) => e.code === 'ACTION_LEDGER_CORRUPT',
      '手改 intent_digest 读回即 ACTION_LEDGER_CORRUPT（fail-closed）',
    )
    assert.throws(() => loadActionRecord(root, key), (e) => e.code === 'ACTION_LEDGER_CORRUPT', '不自动修——再次读仍拒')
    const db2 = new DatabaseSync(join(root, 'actions', 'ledger.db'))
    try {
      const row = db2.prepare('select intent_digest from actions where business_key = ?').get(key)
      assert.equal(row.intent_digest, 'tampered-digest', '不覆盖——行值保持只读留存待人工核对')
    } finally {
      db2.close()
    }
  } finally {
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('G8-RCA reconcileAction 孤儿裁定（P1）：不合资格 ACTION_NOT_ORPHAN；裁定 aborted 留痕 + humanReviewRequired 恒 true；无身份 REVIEWER_UNCONFIRMED', async () => {
  const f = wireFixture()
  try {
    const store = actionStoreFor(f.wsRoot)
    const INTENT = { behaviorId: 'BHV-TST-X', objectRef: 'OBJ-TST-A:INST-1', payload: {} }
    const mkOrphan = (actionId, businessKey) =>
      store.claim({
        actionId,
        businessKey,
        approvalContext: 'ctx',
        connector: { id: 'dryrun', env: 'dryrun', kind: 'dryrun' },
        behaviorId: INTENT.behaviorId,
        objectRef: INTENT.objectRef,
        payload: INTENT.payload,
        intentDigest: digestAction(INTENT),
        status: 'executing',
        phase: 'claimed',
        approvalDigest: '',
        approvedAt: '',
        executedAt: '',
      })
    mkOrphan('act-g8rca-fresh', 'bk-g8rca-fresh')
    mkOrphan('act-g8rca-old', 'bk-g8rca-old')
    const db = new DatabaseSync(join(f.wsRoot, 'actions', 'ledger.db'))
    try {
      db.prepare("update actions set created_at = '2020-01-01T00:00:00.000Z' where business_key = 'bk-g8rca-old'").run()
    } finally {
      db.close()
    }
    // 不合资格（未超阈值）→ ACTION_NOT_ORPHAN（origCode）
    await expectWireCode(
      () => f.service.remoteExportReconcileAction({ actionId: 'act-g8rca-fresh', verdict: 'aborted' }),
      'ACTION_NOT_ORPHAN',
    )
    // 合规裁定 aborted → 裁定人/时间/标识落台账 + humanReviewRequired 恒 true + 禁语零命中
    const out = await f.service.remoteExportReconcileAction({ actionId: 'act-g8rca-old', verdict: 'aborted' })
    assert.equal(out.status, 'aborted')
    assert.equal(out.adjudication, 'aborted')
    assert.equal(out.adjudicatedBy, 'host:u-g8')
    assert.ok(typeof out.adjudicatedAt === 'string' && out.adjudicatedAt.length > 0, '裁定时间落台账')
    assert.equal(out.humanReviewRequired, true)
    assertNoForbiddenPhrases(out, WIRE_PHRASES)
    // 无身份 fail-closed（先行，不可探测）
    f.setIdentity(null)
    await expectWireCode(
      () => f.service.remoteExportReconcileAction({ actionId: 'act-g8rca-fresh', verdict: 'aborted' }),
      'REVIEWER_UNCONFIRMED',
    )
  } finally {
    f.dispose()
  }
})
