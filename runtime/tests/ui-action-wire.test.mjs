/**
 * issue #30 WP-C — 页面动作面 wire：提案 / 两段式批准卡 / 执行 / 对账。
 * 口径：批准挑战单次 + TTL + 摘要绑定（fail-closed）；批准人宿主身份落台账；
 * 提案 ≠ 批准（仅获准候选）；对账禁自动重跑；无身份不得探测。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { copyRepoKnowledge } from '../../core/tests/helpers.mjs'
import { Context } from '@deepseek-ai/cordis'
import {
  OntoRuntime,
  actionStoreFor,
  closeActionStore,
  businessPolicy,
  runtimeContextForHost,
  issueUiApprovalChallenge,
  registerActionConnector,
  createExtApiConnector,
  createTicketSimConnector,
  digestAction,
} from '../dist/index.js'
import { buildRunRecord, derivePackage, loadRunRecord, saveRunRecord } from '@dsh-onto/core'

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const AML_SRC = join(REPO, 'packages', 'aml', '1.0.0')

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'onto-ui-action-'))
  const wsRoot = join(dir, 'dsh-onto', 'workspace')
  const versionDir = join(wsRoot, 'packages', 'aml-analysis', '1.0.0')
  mkdirSync(join(versionDir, '..'), { recursive: true })
  cpSync(AML_SRC, versionDir, { recursive: true })
  // P4：aml@1.0.0 已绑定 knowledgeRef——包拷贝须带 K（host 布局 dataDir/knowledge）
  copyRepoKnowledge(join(dir, 'dsh-onto', 'knowledge'))
  derivePackage(versionDir)
  const ctx = new Context()
  ctx.reflect.provide('profileContext', { dir })
  const service = new OntoRuntime(ctx)
  const runtime = runtimeContextForHost(ctx[Context.root])
  runtime.run(() => {
    businessPolicy.setIdentityProvider(() => ({
      userId: 'u-wpa',
      tenant: 't1',
      roles: ['analyst'],
      dataScope: { objectTypes: ['OBJ-AML-ACCOUNT', 'OBJ-AML-CUSTOMER', 'OBJ-AML-TXN'] },
    }))
  })
  return {
    dir,
    wsRoot,
    service,
    runtime,
    setIdentity(provider) {
      runtime.run(() => businessPolicy.setIdentityProvider(provider))
    },
    dispose() {
      runtime.run(() => businessPolicy.setIdentityProvider(null))
      closeActionStore(wsRoot)
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** act 目标存在性证据：运行台账候选对象Ref（数据面实例）。 */
function seedRun(wsRoot, runId = 'run-wpa000001', instance = 'ACCT-001', resultOverrides = {}, recordOpts = {}) {
  const dataset = {
    objects: [{ id: instance, type: 'OBJ-AML-ACCOUNT' }],
    relations: [],
    behaviors: [],
    candidates: [{ candidateId: 'CAND-001', objectRef: `OBJ-AML-ACCOUNT:${instance}` }],
  }
  const result = {
    scenarioId: 'SCN-AML-FIND-CLUES',
    runId,
    startedAt: '2026-11-24T00:00:00.000Z',
    candidates: [
      {
        candidateId: 'CAND-001',
        objectRef: `OBJ-AML-ACCOUNT:${instance}`,
        riskScore: 0.9,
        hitRuleIds: ['RULE-X'],
        evidenceChains: [{ ruleId: 'RULE-X', score: 0.9, evidence: 'e' }],
        narrative: [],
        pendingChecks: [],
        pendingVerification: false,
      },
    ],
    excluded: [],
    humanReviewRequired: true,
    reviewGate: { threshold: 0.5, required: true, requireReviewFor: ['high'] },
    ruleHitLog: [{ ruleId: 'RULE-X', candidateId: 'CAND-001', score: 0.9, ts: '2026-11-24T00:00:00.000Z' }],
    audit: { checks: [], forbiddenPhraseHits: [], passed: true },
    ...resultOverrides,
  }
  const rec = buildRunRecord({
    package: { name: 'aml-analysis', version: '1.0.0' },
    dataset,
    result,
    redlines: [],
    savedAt: '2026-11-24T00:00:00.000Z',
    ...recordOpts,
  })
  saveRunRecord(wsRoot, rec)
  return rec
}

function seedDecision(wsRoot, runId, overrides = {}) {
  // P0-3 审批后再核：决定快照/规则指纹须与 RunRecord 台账一致——按已种子运行取真实值
  const rec = loadRunRecord(wsRoot, runId)
  return actionStoreFor(wsRoot).createDecision({
    runId,
    candidateIds: ['CAND-001'],
    snapshotDigest: rec.datasetDigest,
    ruleFingerprint: `${rec.package.name}@${rec.package.version}`,
    reviewer: 'host:u-wpa',
    decision: 'approved',
    reason: 'ok',
    ...overrides,
  })
}

const ACTION_ARGS = {
  name: 'aml-analysis',
  version: '1.0.0',
  behaviorId: 'BHV-AML-TRANSFER',
  objectRef: 'OBJ-AML-ACCOUNT:ACCT-001',
  payload: { amount: 1, note: 'wire-face' },
}

async function expectOrigCode(fn, origCode) {
  await assert.rejects(fn, (e) => {
    const got = e.details?.origCode ?? e.code
    assert.equal(got, origCode, `expected origCode ${origCode}, got ${got} (code=${e.code})`)
    return true
  })
}

test('createActionProposal：approved 决定 + 候选在集内 → 服务端 operationId；提案 ≠ 批准', async () => {
  const f = fixture()
  try {
    const rec = seedRun(f.wsRoot)
    const dec = seedDecision(f.wsRoot, rec.runId)
    const out = await f.service.remoteExportCreateActionProposal({
      decisionId: dec.decisionId,
      runId: rec.runId,
      candidateId: 'CAND-001',
      ...ACTION_ARGS,
    })
    assert.equal(out.decisionId, dec.decisionId)
    assert.equal(out.candidateId, 'CAND-001')
    assert.match(out.proposalId, /^PROP-/)
    assert.match(out.operationId, /^OP-/)
    assert.equal(out.humanReviewRequired, true)
    const saved = actionStoreFor(f.wsRoot).getProposal(out.proposalId)
    assert.equal(saved.status, 'pending', '提案不是执行批准：pending 待批准卡')
  } finally {
    f.dispose()
  }
})

test('createActionProposal：未获准决定 → PROPOSAL_NOT_DISPOSABLE（决定不可用）；候选越界 → REVIEW_CANDIDATE_NOT_ALLOWED', async () => {
  const f = fixture()
  try {
    const rec = seedRun(f.wsRoot, 'run-wpa000002')
    const rejected = seedDecision(f.wsRoot, rec.runId, { decision: 'rejected', reason: 'no' })
    // P0-2：提案面同源门——决定不可用（未获准）统一 PROPOSAL_NOT_DISPOSABLE（store 层 REVIEW_* 仍为直调回退）
    await expectOrigCode(
      () => f.service.remoteExportCreateActionProposal({
        decisionId: rejected.decisionId, runId: rec.runId, candidateId: 'CAND-001', ...ACTION_ARGS,
      }),
      'PROPOSAL_NOT_DISPOSABLE',
    )
    const approved = seedDecision(f.wsRoot, rec.runId)
    await expectOrigCode(
      () => f.service.remoteExportCreateActionProposal({
        decisionId: approved.decisionId, runId: rec.runId, candidateId: 'CAND-GHOST', ...ACTION_ARGS,
      }),
      'REVIEW_CANDIDATE_NOT_ALLOWED',
    )
  } finally {
    f.dispose()
  }
})

test('prepareAction → executeAction：两段式批准全链（提案消费 + approvedBy 落台账）', async () => {
  const f = fixture()
  try {
    const rec = seedRun(f.wsRoot, 'run-wpa000003')
    const dec = seedDecision(f.wsRoot, rec.runId)
    const proposal = await f.service.remoteExportCreateActionProposal({
      decisionId: dec.decisionId, runId: rec.runId, candidateId: 'CAND-001', ...ACTION_ARGS,
    })
    const prep = await f.service.remoteExportPrepareAction({ ...ACTION_ARGS, proposalId: proposal.proposalId })
    assert.match(prep.challengeId, /^uiac-/)
    assert.equal(prep.contextDigest.length, 64)
    assert.equal(prep.approvalCard.behaviorId, 'BHV-AML-TRANSFER')
    assert.equal(prep.approvalCard.operationId, proposal.operationId)
    assert.equal(prep.humanReviewRequired, true)

    const out = await f.service.remoteExportExecuteAction({
      ...ACTION_ARGS,
      proposalId: proposal.proposalId,
      approval: { challengeId: prep.challengeId, contextDigest: prep.contextDigest },
    })
    assert.equal(out.status, 'succeeded')
    assert.equal(out.replayed, false)
    assert.equal(out.humanReviewRequired, true)
    assert.equal(out.simulated, true, '演练/模拟性质显式上墙')
    assert.equal(out.approvedBy, 'host:u-wpa', '批准人宿主身份落台账')
    assert.match(out.externalRef ?? '', /^dryrun:/)

    const stored = actionStoreFor(f.wsRoot).getProposal(proposal.proposalId)
    assert.equal(stored.status, 'consumed', '提案单次消费')
    const chain = await f.service.remoteExportReviewChain({ runId: rec.runId })
    assert.equal(chain.actions.length, 1)
    assert.equal(chain.actions[0].proposalId, proposal.proposalId)
    assert.equal(chain.actions[0].approvedBy, 'host:u-wpa')
  } finally {
    f.dispose()
  }
})

test('prepareAction：提案↔意图不符 → PROPOSAL_INTENT_MISMATCH（卡面不得混搭错提案）', async () => {
  const f = fixture()
  try {
    const rec = seedRun(f.wsRoot, 'run-wpa000011')
    const dec = seedDecision(f.wsRoot, rec.runId)
    const proposal = await f.service.remoteExportCreateActionProposal({
      decisionId: dec.decisionId, runId: rec.runId, candidateId: 'CAND-001', ...ACTION_ARGS,
    })
    // 载荷被篡改：卡面若签发会显示「提案 operationId + 异意图载荷」误导批准人
    await expectOrigCode(
      () => f.service.remoteExportPrepareAction({
        ...ACTION_ARGS,
        payload: { amount: 999, note: 'tampered' },
        proposalId: proposal.proposalId,
      }),
      'PROPOSAL_INTENT_MISMATCH',
    )
    // 对象引用被替换为另一可见实例（授权过、但意图不符）：同拒
    seedRun(f.wsRoot, 'run-wpa000012', 'ACCT-002')
    await expectOrigCode(
      () => f.service.remoteExportPrepareAction({
        ...ACTION_ARGS,
        objectRef: 'OBJ-AML-ACCOUNT:ACCT-002',
        proposalId: proposal.proposalId,
      }),
      'PROPOSAL_INTENT_MISMATCH',
    )
    // 同意图可正常签发（负例对照）
    const ok = await f.service.remoteExportPrepareAction({ ...ACTION_ARGS, proposalId: proposal.proposalId })
    assert.match(ok.challengeId, /^uiac-/)
  } finally {
    f.dispose()
  }
})

test('批准挑战 fail-closed：未知 / 重放 / 摘要不符 / 过期', async () => {
  const f = fixture()
  try {
    const rec = seedRun(f.wsRoot, 'run-wpa000004')
    const dec = seedDecision(f.wsRoot, rec.runId)
    // P0-1 提案强绑定：每次执行各立新提案（意图指纹随载荷）——批准失败按单次消费口径烧掉本次提案
    const mkProp = (payload) => f.service.remoteExportCreateActionProposal({
      decisionId: dec.decisionId, runId: rec.runId, candidateId: 'CAND-001', ...ACTION_ARGS, payload,
    })
    const proposal = await mkProp(ACTION_ARGS.payload)
    const prep = await f.service.remoteExportPrepareAction({ ...ACTION_ARGS, proposalId: proposal.proposalId })

    // 未知挑战（提案执行：批准失败不烧本次以外的提案）
    const propUnknown = await mkProp(ACTION_ARGS.payload)
    await expectOrigCode(
      () => f.service.remoteExportExecuteAction({
        ...ACTION_ARGS, proposalId: propUnknown.proposalId,
        approval: { challengeId: 'uiac-nope', contextDigest: prep.contextDigest },
      }),
      'UI_APPROVAL_UNKNOWN',
    )
    // 摘要不符：拿 A 的挑战去执行 B 的载荷（提案须匹配被篡改载荷的意图指纹）
    const propSwap = await mkProp({ amount: 99, note: 'swap' })
    await expectOrigCode(
      () => f.service.remoteExportExecuteAction({
        ...ACTION_ARGS, payload: { amount: 99, note: 'swap' }, proposalId: propSwap.proposalId,
        approval: { challengeId: prep.challengeId, contextDigest: prep.contextDigest },
      }),
      'UI_APPROVAL_MISMATCH',
    )
    // 正常消费一次
    await f.service.remoteExportExecuteAction({
      ...ACTION_ARGS, proposalId: proposal.proposalId,
      approval: { challengeId: prep.challengeId, contextDigest: prep.contextDigest },
    })
    // 重放：同挑战换载荷（新业务键）→ 会走到批准卡 → 挑战已消费
    const propReplay = await mkProp({ amount: 2, note: 'replay' })
    await expectOrigCode(
      () => f.service.remoteExportExecuteAction({
        ...ACTION_ARGS, payload: { amount: 2, note: 'replay' }, proposalId: propReplay.proposalId,
        approval: { challengeId: prep.challengeId, contextDigest: prep.contextDigest },
      }),
      'UI_APPROVAL_REUSED',
    )
    // 过期：直接签发负 TTL 挑战（不等 5 分钟）
    const expired = f.runtime.run(() =>
      issueUiApprovalChallenge(prep.contextDigest, -1),
    )
    const propExpired = await mkProp({ amount: 3, note: 'expired' })
    await expectOrigCode(
      () => f.service.remoteExportExecuteAction({
        ...ACTION_ARGS, payload: { amount: 3, note: 'expired' }, proposalId: propExpired.proposalId,
        approval: { challengeId: expired.challengeId, contextDigest: prep.contextDigest },
      }),
      'UI_APPROVAL_EXPIRED',
    )
  } finally {
    f.dispose()
  }
})

test('无身份 fail-closed：prepare / execute / reconcile 不得探测', async () => {
  const f = fixture()
  try {
    const rec = seedRun(f.wsRoot, 'run-wpa000005')
    const dec = seedDecision(f.wsRoot, rec.runId)
    const proposal = await f.service.remoteExportCreateActionProposal({
      decisionId: dec.decisionId, runId: rec.runId, candidateId: 'CAND-001', ...ACTION_ARGS,
    })
    f.setIdentity(null)
    await expectOrigCode(
      () => f.service.remoteExportPrepareAction({ ...ACTION_ARGS, proposalId: proposal.proposalId }),
      'OBJECT_NOT_GRANTED',
    )
    await expectOrigCode(
      () => f.service.remoteExportExecuteAction({
        ...ACTION_ARGS, proposalId: proposal.proposalId,
        approval: { challengeId: 'uiac-x', contextDigest: 'x' },
      }),
      'OBJECT_NOT_GRANTED',
    )
    await expectOrigCode(
      () => f.service.remoteExportReconcileAction({ actionId: 'act-nope' }),
      'REVIEWER_UNCONFIRMED',
    )
  } finally {
    f.dispose()
  }
})

test('reconcileAction：效应不明保持 unknown（禁自动重跑）', async () => {
  const f = fixture()
  try {
    const rec = seedRun(f.wsRoot, 'run-wpa000006')
    const dec = seedDecision(f.wsRoot, rec.runId)
    // 泛化失败连接器（无回执）：效应不明 → unknown。须在建提案前注册——提案即绑定连接器
    f.runtime.run(() =>
      registerActionConnector(
        { execute: async () => { throw new Error('boom-effect-unknown') }, compensate: async () => {} },
        { id: 'flaky', env: 'test', kind: 'simulated' },
      ),
    )
    const proposal = await f.service.remoteExportCreateActionProposal({
      decisionId: dec.decisionId, runId: rec.runId, candidateId: 'CAND-001', ...ACTION_ARGS,
    })
    const prep = await f.service.remoteExportPrepareAction({ ...ACTION_ARGS, proposalId: proposal.proposalId })
    await expectOrigCode(
      () => f.service.remoteExportExecuteAction({
        ...ACTION_ARGS, proposalId: proposal.proposalId,
        approval: { challengeId: prep.challengeId, contextDigest: prep.contextDigest },
      }),
      'ACTION_UNKNOWN_EFFECT',
    )
    const chain = await f.service.remoteExportReviewChain({ runId: rec.runId })
    assert.equal(chain.actions[0].status, 'unknown', '效应不明落台账')
    // 对账：无 queryResult → 保持 unknown，不自动重跑
    const again = await f.service.remoteExportReconcileAction({ actionId: chain.actions[0].actionId })
    assert.equal(again.status, 'unknown')
    assert.match(again.note ?? '', /不自动重跑/)
    assert.equal(again.humanReviewRequired, true)
  } finally {
    f.dispose()
  }
})

test('executeAction 缺 proposalId → PROPOSAL_REQUIRED（P0-1 提案强绑定：零占位、批准挑战不消费）', async () => {
  const f = fixture()
  try {
    // 先注册计数连接器（批准上下文绑定连接器目标——prepare 与 execute 同一身份）
    let connectorCalls = 0
    f.runtime.run(() =>
      registerActionConnector(
        {
          async execute() {
            connectorCalls++
            return { externalRef: 'ext-wire-no-prop' }
          },
          async compensate() {},
        },
        { id: 'fake-wire', env: 'test', kind: 'simulated' },
      ),
    )
    const rec = seedRun(f.wsRoot, 'run-wpa000014')
    // 表单直达：prepareAction 不改——无提案也可签发批准卡
    const prep = await f.service.remoteExportPrepareAction({ ...ACTION_ARGS })
    // 缺 proposalId 执行 → PROPOSAL_REQUIRED（wire 同码回执）
    await expectOrigCode(
      () =>
        f.service.remoteExportExecuteAction({
          ...ACTION_ARGS,
          approval: { challengeId: prep.challengeId, contextDigest: prep.contextDigest },
        }),
      'PROPOSAL_REQUIRED',
    )
    assert.equal(connectorCalls, 0, '缺提案外部连接器调用计数为 0')
    assert.equal(actionStoreFor(f.wsRoot).listActions().length, 0, '原子占位未发生（无 claimed 台账行）')
    // 拒绝发生在批准之前：挑战未被消费——补立提案后同一挑战仍可正常执行
    const dec = seedDecision(f.wsRoot, rec.runId)
    const proposal = await f.service.remoteExportCreateActionProposal({
      decisionId: dec.decisionId, runId: rec.runId, candidateId: 'CAND-001', ...ACTION_ARGS,
    })
    const out = await f.service.remoteExportExecuteAction({
      ...ACTION_ARGS,
      proposalId: proposal.proposalId,
      approval: { challengeId: prep.challengeId, contextDigest: prep.contextDigest },
    })
    assert.equal(out.status, 'succeeded', '批准挑战未被拒绝路径消费（同一挑战补提案后可执行）')
    assert.equal(connectorCalls, 1)
  } finally {
    f.dispose()
  }
})

test('P0-2 提案门（wire）：不可处置运行的旧批准 → PROPOSAL_NOT_DISPOSABLE；分析模式×连接器性质矩阵', async () => {
  const f = fixture()
  let calls = 0
  const fake = {
    async execute() {
      calls++
      return { externalRef: 'x' }
    },
    async compensate() {},
  }
  try {
    // 全程挂计数连接器（提案面不得触达外部效应）
    f.runtime.run(() => registerActionConnector(fake, { id: 'sim-conn', env: 'test', kind: 'simulated' }))
    const store = actionStoreFor(f.wsRoot)
    const before = store.listProposals().length
    const mkProp = (rec, dec) => f.service.remoteExportCreateActionProposal({
      decisionId: dec.decisionId, runId: rec.runId, candidateId: 'CAND-001', ...ACTION_ARGS,
    })

    // ① 可处置门：insufficient / non-conformant 运行上的旧批准（绕过校验直接构造）→ 拒
    const insuf = seedRun(f.wsRoot, 'run-wpa000021', 'ACCT-001', { dataStatus: 'insufficient' })
    const decInsuf = seedDecision(f.wsRoot, insuf.runId)
    await expectOrigCode(() => mkProp(insuf, decInsuf), 'PROPOSAL_NOT_DISPOSABLE')
    const nonconf = seedRun(f.wsRoot, 'run-wpa000022', 'ACCT-001', { contractStatus: 'non-conformant' })
    const decNonconf = seedDecision(f.wsRoot, nonconf.runId)
    await expectOrigCode(() => mkProp(nonconf, decNonconf), 'PROPOSAL_NOT_DISPOSABLE')

    // ② 模式×性质：旧记录（缺 analysisMode）+ formal 连接器 → fail-closed 拒
    const legacy = seedRun(f.wsRoot, 'run-wpa000023')
    const decLegacy = seedDecision(f.wsRoot, legacy.runId)
    f.runtime.run(() => registerActionConnector(fake, { id: 'formal-conn', env: 'prod', kind: 'formal' }))
    await expectOrigCode(() => mkProp(legacy, decLegacy), 'PROPOSAL_NOT_DISPOSABLE')

    // ③ conditional（探索条件性分数）+ formal 连接器 → 拒（只能 simulated/dryrun）
    const cond = seedRun(f.wsRoot, 'run-wpa000024', 'ACCT-001', { dataStatus: 'conditional' }, { analysisMode: 'explore' })
    const decCond = seedDecision(f.wsRoot, cond.runId)
    await expectOrigCode(() => mkProp(cond, decCond), 'PROPOSAL_NOT_DISPOSABLE')

    // ④ formal 模式 + formal 连接器 → 放行（verified 依据）
    const formalRun = seedRun(f.wsRoot, 'run-wpa000025', 'ACCT-001', { dataStatus: 'verified' }, { analysisMode: 'formal' })
    const decFormal = seedDecision(f.wsRoot, formalRun.runId)
    const okFormal = await mkProp(formalRun, decFormal)
    assert.match(okFormal.proposalId, /^PROP-/, 'formal 模式 + formal 连接器放行')

    // ⑤ explore 模式 + simulated 连接器 → 放行（既有口径不收紧）
    f.runtime.run(() => registerActionConnector(fake, { id: 'sim-conn', env: 'test', kind: 'simulated' }))
    const okSim = await mkProp(cond, decCond)
    assert.match(okSim.proposalId, /^PROP-/, 'explore + simulated 放行')

    assert.equal(store.listProposals().length, before + 2, '仅两次放行落提案，拒绝零写入')
    assert.equal(calls, 0, '提案面全程零外部效应')
  } finally {
    f.runtime.run(() => registerActionConnector(null))
    f.dispose()
  }
})

test('P0-3 审批后再核（wire）：precheck 抛错 → DISPATCH_RECHECK_FAILED（零外部效应、台账留拒绝码）', async () => {
  const f = fixture()
  let calls = 0
  let prechecks = 0
  try {
    f.runtime.run(() =>
      registerActionConnector(
        {
          async precheck() {
            prechecks++
            throw new Error('外部实例状态已变化（precheck 拒）')
          },
          async execute() {
            calls++
            return { externalRef: 'ext-should-not-happen' }
          },
          async compensate() {},
        },
        { id: 'pre-conn', env: 'test', kind: 'simulated' },
      ),
    )
    const rec = seedRun(f.wsRoot, 'run-wpa000031')
    const dec = seedDecision(f.wsRoot, rec.runId)
    const proposal = await f.service.remoteExportCreateActionProposal({
      decisionId: dec.decisionId, runId: rec.runId, candidateId: 'CAND-001', ...ACTION_ARGS,
    })
    const prep = await f.service.remoteExportPrepareAction({ ...ACTION_ARGS, proposalId: proposal.proposalId })
    // 批准挑战被消费（requestGrant）后进入审批后再核——precheck 抛错 → 拒
    await expectOrigCode(
      () =>
        f.service.remoteExportExecuteAction({
          ...ACTION_ARGS,
          proposalId: proposal.proposalId,
          approval: { challengeId: prep.challengeId, contextDigest: prep.contextDigest },
        }),
      'DISPATCH_RECHECK_FAILED',
    )
    assert.equal(prechecks, 1, 'wire 面执行同样经过审批后再核（precheck 调用一次）')
    assert.equal(calls, 0, 'precheck 拒绝 → 零外部效应')
    const rows = actionStoreFor(f.wsRoot).listActions()
    assert.equal(rows.length, 1, '占位如实保留（不静默删除）')
    assert.equal(rows[0].status, 'failed', '零外部效应 → failed')
    assert.match(rows[0].error ?? '', /DISPATCH_RECHECK_FAILED/, '台账如实留拒绝码')
    assert.equal(actionStoreFor(f.wsRoot).getProposal(proposal.proposalId).status, 'consumed', '提案已消费')
  } finally {
    f.runtime.run(() => registerActionConnector(null))
    f.dispose()
  }
})

test('P0-3 审批后再核（wire）：批准前换连接器注册（身份变化）→ 执行前即拒 PROPOSAL_CONNECTOR_MISMATCH（对照：非批准窗口篡改）', async () => {
  // 对照负例：批准窗口之外的换注册由执行前既有连接器核对拦截（P0-3 覆盖的窗口内换注册见 executor 矩阵）
  const f = fixture()
  try {
    f.runtime.run(() =>
      registerActionConnector(
        { async execute() { throw new Error('no') }, async compensate() {} },
        { id: 'pre-conn', env: 'test', kind: 'simulated' },
      ),
    )
    const rec = seedRun(f.wsRoot, 'run-wpa000032')
    const dec = seedDecision(f.wsRoot, rec.runId)
    const proposal = await f.service.remoteExportCreateActionProposal({
      decisionId: dec.decisionId, runId: rec.runId, candidateId: 'CAND-001', ...ACTION_ARGS,
    })
    const prep = await f.service.remoteExportPrepareAction({ ...ACTION_ARGS, proposalId: proposal.proposalId })
    f.runtime.run(() =>
      registerActionConnector(
        { async execute() { return { externalRef: 'x' } }, async compensate() {} },
        { id: 'other-conn', env: 'prod', kind: 'simulated' },
      ),
    )
    await expectOrigCode(
      () =>
        f.service.remoteExportExecuteAction({
          ...ACTION_ARGS,
          proposalId: proposal.proposalId,
          approval: { challengeId: prep.challengeId, contextDigest: prep.contextDigest },
        }),
      'PROPOSAL_CONNECTOR_MISMATCH',
    )
    assert.equal(actionStoreFor(f.wsRoot).listActions().length, 0, '执行前拦截：占位未发生')
  } finally {
    f.runtime.run(() => registerActionConnector(null))
    f.dispose()
  }
})

test('P0-3 真实连接器 precheck：外部已存在同幂等键已受理操作 → 拒绝重复派发；查无/未执行 → 放行', async () => {
  const json = (body) => new Response(JSON.stringify(body), { status: 200 })
  const ctx = { businessKey: 'key-precheck-1' }
  const intent = { behaviorId: 'BHV-X', objectRef: 'OBJ-X:1', payload: {} }
  // ext 连接器（formal 可用）：外部回执 succeeded → 拒；not-executed → 放行
  const extSucceeded = createExtApiConnector({
    baseUrl: 'http://x', token: 't',
    fetchImpl: async () => json({ state: 'succeeded', externalRef: 'EXT-TKT-1' }),
  })
  await assert.rejects(() => extSucceeded.precheck(intent, ctx), /已受理|重复派发/)
  const extClean = createExtApiConnector({
    baseUrl: 'http://x', token: 't',
    fetchImpl: async () => json({ state: 'not-executed' }),
  })
  await extClean.precheck(intent, ctx)
  // ticket-sim 连接器：同口径
  const simSucceeded = createTicketSimConnector({
    baseUrl: 'http://x',
    fetchImpl: async () => json({ state: 'succeeded', externalRef: 'SIM-TKT-000001' }),
  })
  await assert.rejects(() => simSucceeded.precheck(intent, ctx), /已受理|重复派发/)
  const simClean = createTicketSimConnector({
    baseUrl: 'http://x',
    fetchImpl: async () => json({ state: 'not-executed' }),
  })
  await simClean.precheck(intent, ctx)
  // 查询失败不误判为已受理（放行，派发结果仍由外部回执与台账对账定终态）
  const flaky = createExtApiConnector({
    baseUrl: 'http://x', token: 't',
    fetchImpl: async () => { throw new Error('net down') },
  })
  await flaky.precheck(intent, ctx)
})

test('P1 wire reconcileAction 孤儿裁定：aborted/unknown 留痕；不合资格 ACTION_NOT_ORPHAN；无身份 REVIEWER_UNCONFIRMED', async () => {
  const f = fixture()
  try {
    const store = actionStoreFor(f.wsRoot)
    const intent = { behaviorId: 'BHV-AML-TRANSFER', objectRef: 'OBJ-AML-ACCOUNT:ACCT-001', payload: { amount: 1 } }
    const identity = { id: 'dryrun', env: 'dryrun', kind: 'dryrun' }
    const mkOrphan = (actionId, businessKey) =>
      store.claim({
        actionId,
        businessKey,
        approvalContext: 'ctx-orphan',
        connector: identity,
        behaviorId: intent.behaviorId,
        objectRef: intent.objectRef,
        payload: intent.payload,
        intentDigest: digestAction(intent),
        status: 'executing',
        phase: 'claimed',
        approvalDigest: '',
        approvedAt: '',
        executedAt: '',
      })
    mkOrphan('act-wpa-orph1', 'bk-wpa-orph1')
    mkOrphan('act-wpa-orph2', 'bk-wpa-orph2')
    mkOrphan('act-wpa-fresh', 'bk-wpa-fresh')
    const db = new DatabaseSync(join(f.wsRoot, 'actions', 'ledger.db'))
    try {
      db.prepare("update actions set created_at = '2020-01-01T00:00:00.000Z' where business_key in ('bk-wpa-orph1', 'bk-wpa-orph2')").run()
    } finally {
      db.close()
    }

    // 不合资格（未超阈值）→ ACTION_NOT_ORPHAN（origCode）
    await expectOrigCode(
      () => f.service.remoteExportReconcileAction({ actionId: 'act-wpa-fresh', verdict: 'aborted' }),
      'ACTION_NOT_ORPHAN',
    )

    // 合法裁定 aborted：留裁定人（宿主身份）+ 时间 + 裁定标识
    const out = await f.service.remoteExportReconcileAction({ actionId: 'act-wpa-orph1', verdict: 'aborted' })
    assert.equal(out.status, 'aborted')
    assert.equal(out.adjudication, 'aborted')
    assert.equal(out.adjudicatedBy, 'host:u-wpa', '裁定人绑定宿主身份')
    assert.match(String(out.adjudicatedAt), /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(out.humanReviewRequired, true)
    const back = store.load('bk-wpa-orph1')
    assert.equal(back?.status, 'aborted')
    assert.equal(back?.adjudicatedBy, 'host:u-wpa')

    // 裁定 unknown → 进入既有 unknown 对账链（无 verdict 对账走既有路径保持 unknown）
    const unk = await f.service.remoteExportReconcileAction({ actionId: 'act-wpa-orph2', verdict: 'unknown' })
    assert.equal(unk.status, 'unknown')
    assert.equal(unk.adjudication, 'unknown')
    assert.equal(unk.adjudicatedBy, 'host:u-wpa')
    const rec = await f.service.remoteExportReconcileAction({ actionId: 'act-wpa-orph2' })
    assert.equal(rec.status, 'unknown', 'unknown 裁定后既有对账链（dryrun 无确定回执）保持 unknown')
    assert.match(rec.note ?? '', /不自动重跑/)

    // 非法 verdict → INVALID_ARGS
    await expectOrigCode(
      () => f.service.remoteExportReconcileAction({ actionId: 'act-wpa-fresh', verdict: 'nope' }),
      'INVALID_ARGS',
    )

    // 无身份 fail-closed（不可探测）
    f.setIdentity(null)
    await expectOrigCode(
      () => f.service.remoteExportReconcileAction({ actionId: 'act-wpa-fresh', verdict: 'aborted' }),
      'REVIEWER_UNCONFIRMED',
    )
  } finally {
    f.dispose()
  }
})
