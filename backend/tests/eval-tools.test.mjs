/**
 * 断链③ 评测链路会话入口验收：judge_golden / report_eval_metrics 工具面——
 * 真实 apply() 注册面 + 真实 execute 执行（行为测试，不是关键词断言）：
 * 金标判定落台账 + 幂等不灌水 + 读取审计署名取宿主身份；评测报点白名单形制 + 有效 token 口径。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyRepoKnowledge } from '../../core/tests/helpers.mjs'
import { apply } from '../dist/agent-tools.js'
import { businessPolicy } from '../dist/business-policy.js'
import { AgentToolError, renderEvalMetricsText, renderJudgeGoldenText } from '../dist/agent-policy.js'
import { grantGuardDecision } from '../dist/agent-grants.js'
import { currentRuntimeContext, provideRuntimeContext } from '@dsh-onto/runtime'
import {
  buildRunRecord,
  derivePackage,
  listEvalLedger,
  saveGolden,
  saveRunRecord,
} from '@dsh-onto/core'

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const AML_SRC = join(REPO, 'packages', 'aml', '1.0.0')

/** 最小工具注册夹具（同 action-chain 口径）：真实 apply() → tools map；aml 包入工作区。 */
function setupEvalTools() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-onto-evaltools-'))
  const versionDir = join(root, 'dsh-onto', 'workspace', 'packages', 'aml-analysis', '1.0.0')
  mkdirSync(join(versionDir, '..'), { recursive: true })
  cpSync(AML_SRC, versionDir, { recursive: true })
  copyRepoKnowledge(join(root, 'dsh-onto', 'knowledge'))
  derivePackage(versionDir)
  const services = new Map()
  services.set('profileContext', { dir: root })
  const tools = new Map()
  const ctx = {
    on: () => undefined,
    root: { get: (k) => services.get(k) },
    tools: { guard: () => () => undefined, register: (d) => tools.set(d.name, d) },
  }
  // 单宿主夹具显式走 standalone 兼容作用域（action-chain 同口径）
  ctx[Symbol.for('cordis.root')] = ctx.root
  provideRuntimeContext(ctx.root, currentRuntimeContext())
  apply(ctx)
  return {
    root,
    tools,
    wsRoot: join(root, 'dsh-onto', 'workspace'),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  }
}

/** 种一轮带候选的 RunRecord（judge 的 records 面来自候选投影）。 */
function seedRun(wsRoot, runId) {
  saveRunRecord(wsRoot, buildRunRecord({
    package: { name: 'aml-analysis', version: '1.0.0' },
    dataset: { objects: [], relations: [], candidates: [] },
    result: {
      scenarioId: 'SCN-AML-FIND-CLUES',
      runId,
      startedAt: '2026-01-01T00:00:00.000Z',
      candidates: [{
        candidateId: 'CAND-001',
        objectRef: 'OBJ-AML-ACCOUNT:ACCT-001',
        riskScore: 10,
        hitRuleIds: [],
        evidenceChains: [],
        narrative: [],
        pendingChecks: [],
        pendingVerification: false,
      }],
      excluded: [],
      humanReviewRequired: true,
      reviewGate: { threshold: 60, required: true, requireReviewFor: [] },
      ruleHitLog: [],
      audit: { checks: [], forbiddenPhraseHits: [], passed: true },
    },
    redlines: [],
  }))
}

const SESSION = { id: 's-eval' }
const EVAL_IDENTITY = { userId: 'u-eval', tenant: 't-eval', roles: ['analyst'], dataScope: {} }
const call = (tool, args) => tool.execute(args, { agent: { session: SESSION }, callId: 'c-eval' })

test('断链③ judge_golden：判定落台账 + humanReviewRequired 恒真 + 同金标同版本幂等不灌水', async () => {
  const f = setupEvalTools()
  businessPolicy.setIdentityProvider(() => EVAL_IDENTITY)
  try {
    seedRun(f.wsRoot, 'run-eval00001')
    saveGolden(f.wsRoot, { goldenId: 'golden-e2e', expectation: 'exists', note: 'e2e 夹具金标' })
    const tool = f.tools.get('judge_golden')
    assert.ok(tool, 'judge_golden 已注册')
    const first = await call(tool, { runId: 'run-eval00001', goldenId: 'golden-e2e' })
    assert.equal(first.verdict, 'answered', '候选非空 → exists 判定 answered')
    assert.equal(first.satisfied, true)
    assert.equal(first.expectation, 'exists')
    assert.match(first.goldenSha256, /^[0-9a-f]{64}$/, '金标指纹锚定判的是哪一版')
    assert.equal(first.humanReviewRequired, true, '判定不作认定')
    // 读取即审计 + 判定逐条留痕
    const judgments = () => listEvalLedger(f.wsRoot).filter((e) => e.kind === 'judgment')
    assert.equal(judgments().length, 1)
    assert.equal(judgments()[0].goldenId, 'golden-e2e')
    // 同 runId+goldenId+同金标指纹 → 幂等跳过（不灌水 accuracy）
    const second = await call(tool, { runId: 'run-eval00001', goldenId: 'golden-e2e' })
    assert.match(second.skipped, /already-judged/)
    assert.equal(second.humanReviewRequired, true)
    assert.equal(judgments().length, 1, '幂等跳过不追加判定行')
  } finally {
    businessPolicy.setIdentityProvider(null)
    f.dispose()
  }
})

test('断链③ judge_golden：未知金标 fail-loud；无宿主身份 fail-closed（不收自称署名）', async () => {
  const f = setupEvalTools()
  try {
    seedRun(f.wsRoot, 'run-eval00002')
    const tool = f.tools.get('judge_golden')
    businessPolicy.setIdentityProvider(() => EVAL_IDENTITY)
    await assert.rejects(
      () => call(tool, { runId: 'run-eval00002', goldenId: 'golden-nope' }),
      (e) => /golden not found|NOT_FOUND/.test(`${e.message} ${String(e.code ?? '')}`),
    )
    // 无身份：history 面一律拒（读取审计署名须绑定宿主用户 id，不收工具参数自称）
    businessPolicy.setIdentityProvider(null)
    await assert.rejects(
      () => call(tool, { runId: 'run-eval00002', goldenId: 'golden-nope' }),
      (e) => /身份不可确认|OBJECT_NOT_GRANTED/.test(`${e.message} ${String(e.code ?? '')}`),
    )
  } finally {
    businessPolicy.setIdentityProvider(null)
    f.dispose()
  }
})

test('断链③ report_eval_metrics：指标落台账 + 有效 token 口径；白名单形制与悬空 runId 拒收', async () => {
  const f = setupEvalTools()
  businessPolicy.setIdentityProvider(() => EVAL_IDENTITY)
  try {
    seedRun(f.wsRoot, 'run-eval00003')
    const tool = f.tools.get('report_eval_metrics')
    assert.ok(tool, 'report_eval_metrics 已注册')
    const out = await call(tool, {
      runId: 'run-eval00003',
      metrics: { steps: 3, promptTokens: 150, cachedTokens: 40, completionTokens: 25 },
      meta: { model: 'test-model', environment: 'ci' },
    })
    assert.equal(out.reported, true)
    assert.equal(out.effectiveTokens, 135, 'token 口径 (prompt − cached) + completion')
    assert.equal(out.humanReviewRequired, true)
    assert.equal(out.metrics.steps, 3)
    const entries = listEvalLedger(f.wsRoot).filter((e) => e.kind === 'metrics')
    assert.equal(entries.length, 1)
    assert.equal(entries[0].runId, 'run-eval00003')
    assert.equal(entries[0].meta.model, 'test-model')
    assert.equal(entries[0].source, 'self-reported', 'agent 工具恒自报（实测来源仅评测编排，防虚报对账）')
    // 白名单外字段一律拒收（M1-C 同口径：不透传任意键）
    await assert.rejects(
      () => call(tool, { runId: 'run-eval00003', metrics: { steps: 1, bogus: 2 } }),
      (e) => /白名单|INVALID_ARGS/.test(`${e.message} ${String(e.code ?? '')}`),
    )
    // 数值形制（core 双端）：非负有限数、至少一项
    await assert.rejects(
      () => call(tool, { runId: 'run-eval00003', metrics: { steps: -1 } }),
      (e) => /非负有限数|INVALID_ARGS/.test(`${e.message} ${String(e.code ?? '')}`),
    )
    await assert.rejects(
      () => call(tool, { runId: 'run-eval00003', metrics: {} }),
      (e) => /至少一项|INVALID_ARGS/.test(`${e.message} ${String(e.code ?? '')}`),
    )
    // 元数据形制：非空字符串、白名单内
    await assert.rejects(
      () => call(tool, { runId: 'run-eval00003', metrics: { steps: 1 }, meta: { model: 42 } }),
      (e) => /非空字符串|INVALID_ARGS/.test(`${e.message} ${String(e.code ?? '')}`),
    )
    await assert.rejects(
      () => call(tool, { runId: 'run-eval00003', metrics: { steps: 1 }, meta: { rogue: 'x' } }),
      (e) => /白名单|INVALID_ARGS/.test(`${e.message} ${String(e.code ?? '')}`),
    )
    // 悬空 runId：指标行会污染消融表，拒收；消息不回显服务端根
    await assert.rejects(
      () => call(tool, { runId: 'run-none000', metrics: { steps: 1 } }),
      (e) => {
        assert.ok(/not found|NOT_FOUND/.test(`${e.message} ${String(e.code ?? '')}`), e.message)
        assert.ok(!e.message.includes(f.root), '不回显服务端根')
        return true
      },
    )
    assert.equal(listEvalLedger(f.wsRoot).filter((e) => e.kind === 'metrics').length, 1, '拒收路径零落账')
  } finally {
    businessPolicy.setIdentityProvider(null)
    f.dispose()
  }
})

test('断链③ 收权面：judge_golden/report_eval_metrics 无对象面空过 guard；注入 objectRef 同过 deny-by-default', () => {
  assert.equal(grantGuardDecision('judge_golden', { runId: 'run-a', goldenId: 'g-1' }, () => []), undefined)
  assert.equal(grantGuardDecision('report_eval_metrics', { runId: 'run-a', metrics: { steps: 1 } }, () => []), undefined)
  for (const tool of ['judge_golden', 'report_eval_metrics']) {
    const denial = grantGuardDecision(tool, { runId: 'run-a', objectRef: 'OBJ-NOPE:x' }, () => [])
    assert.ok(typeof denial === 'string' && denial.includes('OBJECT_NOT_GRANTED'), `${tool} 应拒: ${String(denial)}`)
  }
})

test('断链③ 渲染闸：人审口径恒上墙；短语整段兜底；ID 回指面撞短语 fail-loud 不改写', () => {
  const clean = renderJudgeGoldenText({
    runId: 'run-abc12345',
    goldenId: 'golden-1',
    goldenSha256: 'a'.repeat(64),
    verdict: 'answered',
    satisfied: true,
    expectation: 'exists',
    reason: '数据含 1 条匹配记录（期望 exists）',
  })
  assert.ok(clean.includes('humanReviewRequired=true'), '判定不作认定恒上墙')
  assert.ok(clean.includes('run-abc12345') && clean.includes('golden-1'))
  // 短语命中 reason → 整段/片段兜底，零残留
  const masked = renderJudgeGoldenText({
    runId: 'run-abc12345',
    goldenId: 'golden-1',
    goldenSha256: 'b'.repeat(64),
    verdict: 'answered',
    expectation: 'exists',
    reason: '命中已认定字样',
  }, ['已认定'])
  assert.ok(!masked.includes('已认定'), masked)
  // ID 回指面撞短语：fail-loud（ID 不得被改写/遮蔽）
  assert.throws(
    () => renderJudgeGoldenText({
      runId: 'run-已认定',
      goldenId: 'golden-1',
      goldenSha256: 'c'.repeat(64),
      verdict: 'answered',
      expectation: 'exists',
      reason: 'x',
    }, ['已认定']),
    (e) => e instanceof AgentToolError && e.code === 'INVALID_TOOL_OUTPUT',
  )
  const metricsText = renderEvalMetricsText({
    runId: 'run-abc12345',
    at: '2026-01-01T00:00:00.000Z',
    metrics: { steps: 3, promptTokens: 150, cachedTokens: 40, completionTokens: 25 },
    effectiveTokens: 135,
  })
  assert.ok(metricsText.includes('有效 token'), metricsText)
  assert.ok(metricsText.includes('humanReviewRequired=true'))
})
