/**
 * 业务动作执行器（T4.1 + R1 可靠幂等 + R6 幂等作用域）与全工具沙箱（T4.2）测试：
 * 业务幂等键 / 批准上下文 / 原子占位互斥 / 崩溃恢复对账 / 效应三分补偿 / 旧台账 fail-closed。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ActionExecuteError,
  ActionNoEffectError,
  adjudicateClaimedOrphanAction,
  approvalContextDigest,
  businessKeyOf,
  connectorNature,
  currentConnectorIdentity,
  digestAction,
  dryRunConnector,
  executeBehaviorAction,
  isFormalActionEnabled,
  loadActionRecord,
  legacyRecordPath,
  ORPHAN_CLAIM_THRESHOLD_MS,
  parseObjectRef,
  reconcileActionRecord,
  registerActionConnector,
  resolveOrphanThreshold,
  setFormalActionEnabled,
  validateActionIntent,
} from '../dist/action-executor.js'
import { actionStoreFor, closeActionStore } from '../dist/action-store.js'
import { buildRunRecord, saveRunRecord } from '@dsh-onto/core'
import { isDangerousGeneralTool, isOntoPreset, toolSandboxDecision } from '../dist/agent-sandbox.js'

const INTENT = { behaviorId: 'BHV-TST-X', objectRef: 'OBJ-TST-A:inst1', payload: { amount: 1 } }
const GRANT = { approvalDigest: 'ap-digest', approvedAt: '2026-11-15T00:00:00.000Z' }
const PKG = { name: 'test-pkg', version: '1.0.0' }
const BEHAVIOR = { id: 'BHV-TST-X', anchor: 'OBJ-TST-A', name: '行为X' }

function mkRoot() {
  return mkdtempSync(join(tmpdir(), 'dsh-onto-actions-'))
}

function input(root, extra = {}) {
  return {
    root,
    intent: INTENT,
    pkg: PKG,
    behavior: BEHAVIOR,
    // P0-3：真实批准面（工具面 approve / wire 挑战）的 approvalDigest = 批准上下文摘要——夹具如实回显
    requestGrant: async (digest) => ({ ...GRANT, approvalDigest: digest }),
    inFlightWaitMs: 0,
    ...extra,
  }
}

/* ── P0-3 审批后再核夹具：对齐的 RunRecord 台账（决定快照/规则指纹须与 RunRecord 一致；formal 运行带模式） ── */
let alignedRunSeq = 0
function seedAlignedRun(root, opts = {}) {
  const runId = opts.runId ?? `run-fix${String(++alignedRunSeq).padStart(5, '0')}`
  const formal = opts.formal === true
  const result = {
    scenarioId: 'SCN-TST-1',
    runId,
    startedAt: '2026-01-01T00:00:00.000Z',
    candidates: [
      {
        candidateId: 'CAND-001',
        objectRef: INTENT.objectRef,
        riskScore: 0.5,
        hitRuleIds: [],
        evidenceChains: [],
        narrative: [],
        pendingChecks: [],
        pendingVerification: false,
      },
    ],
    excluded: [],
    humanReviewRequired: true,
    reviewGate: { threshold: 0.5, required: true, requireReviewFor: [] },
    ruleHitLog: [],
    audit: { checks: [], forbiddenPhraseHits: [], passed: true },
    ...(formal ? { dataStatus: 'verified' } : {}),
  }
  const rec = buildRunRecord({
    package: PKG,
    dataset: { objects: [], relations: [], candidates: [] },
    result,
    redlines: [],
    ...(formal ? { analysisMode: 'formal' } : {}),
  })
  saveRunRecord(root, rec)
  return rec
}

/* ── P0-1 提案强绑定夹具：按（root × 连接器身份 × 意图指纹）复用同一提案 ──
 * 同提案回放（业务键含服务端 operationId）；异意图/异连接器自动新提案；
 * 「同载荷新业务操作」用例传 { fresh: true } 强制新提案（新 operationId = 新业务键）。 */
const proposalMemo = new Map()
function withProposal(baseInput, opts = {}) {
  const identity = currentConnectorIdentity()
  const intent = baseInput.intent
  const memoKey = JSON.stringify([
    baseInput.root, identity.id, identity.env, identity.kind ?? '', digestAction(intent), baseInput.tenant ?? '',
  ])
  if (opts.fresh !== true && proposalMemo.has(memoKey)) {
    return { ...baseInput, proposalId: proposalMemo.get(memoKey) }
  }
  const store = actionStoreFor(baseInput.root)
  // P0-3：审批后再核第 3 项要求决定快照/规则指纹与 RunRecord 台账一致——夹具种子真实对齐台账
  const rec = seedAlignedRun(baseInput.root, { formal: identity.kind === 'formal' })
  const dec = store.createDecision({
    runId: rec.runId,
    candidateIds: ['CAND-001'],
    snapshotDigest: rec.datasetDigest,
    ruleFingerprint: `${PKG.name}@${PKG.version}`,
    reviewer: 'host:fixture',
    decision: 'approved',
  })
  const proposal = store.createProposal({
    decisionId: dec.decisionId,
    runId: rec.runId,
    candidateId: 'CAND-001',
    behaviorId: intent.behaviorId,
    objectRef: intent.objectRef,
    payload: intent.payload,
    intentDigest: digestAction(intent),
    connectorId: identity.id,
    connectorEnv: identity.env,
    ...(identity.kind !== undefined ? { connectorKind: identity.kind } : {}),
  })
  proposalMemo.set(memoKey, proposal.proposalId)
  return { ...baseInput, proposalId: proposal.proposalId }
}

test('R6-1 同环境、同业务操作、同上下文：正常重放回读，无二次动作', async () => {
  const root = mkRoot()
  let calls = 0
  let grants = 0
  registerActionConnector({
    async execute(_i, _a, key) {
      calls++
      return { externalRef: `ext-${key.slice(0, 6)}` }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    const first = await executeBehaviorAction(withProposal(input(root, {
      requestGrant: async (digest) => {
        grants++
        return { ...GRANT, approvalDigest: digest }
      },
    })))
    assert.equal(first.replayed, false)
    assert.equal(first.record.status, 'succeeded')
    assert.ok(first.record.externalRef?.startsWith('ext-'))
    assert.equal(first.record.approvalDigest, first.record.approvalContext, '台账留批准凭证摘要（= 批准上下文摘要）')
    assert.ok(existsSync(join(root, 'actions', 'ledger.db')), '台账落盘 actions/（SQLite 事务台账）')
    assert.equal(loadActionRecord(root, first.record.businessKey)?.actionId, first.record.actionId, '台账可回读')
    const again = await executeBehaviorAction(withProposal(input(root, {
      requestGrant: async (digest) => {
        grants++
        return { ...GRANT, approvalDigest: digest }
      },
    })))
    assert.equal(again.replayed, true)
    assert.equal(again.record.actionId, first.record.actionId, '同业务键同动作')
    assert.match(
      again.note ?? '',
      new RegExp(`回读业务操作 ${again.record.operationId}`),
      'replayed 须说明回读的是哪次业务操作和哪种环境',
    )
    assert.match(again.note ?? '', /环境 test/)
    assert.equal(calls, 1, '幂等重放不二次执行')
    assert.equal(grants, 1, '幂等重放不二次批准')
    // 改载荷 = 新业务内容（新键 → 新执行；意图指纹变化 → 新提案）
    const other = await executeBehaviorAction(withProposal(input(root, { intent: { ...INTENT, payload: { amount: 2 } } })))
    assert.equal(other.replayed, false)
    assert.equal(calls, 2)
  } finally {
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R6-2 演练到真实环境：不回读演练回执，真实动作仍须新批准', async () => {
  const root = mkRoot()
  let realCalls = 0
  let grants = 0
  try {
    // 演练（dryrun 环境）
    const dry = await executeBehaviorAction(withProposal(input(root)))
    assert.equal(dry.record.status, 'succeeded')
    assert.ok(dry.record.externalRef.startsWith('dryrun:'))
    assert.deepEqual(dry.record.connector, { id: 'dryrun', env: 'dryrun', kind: 'dryrun' })
    // 真实连接器（prod 环境，formal 性质——须显式开启正式动作总开关）：业务幂等键不同 → 不回读演练回执、新批准、真实执行
    setFormalActionEnabled(true)
    registerActionConnector({
      async precheck() {},
      async execute() {
        realCalls++
        return { externalRef: 'ext-real-1' }
      },
      async compensate() {},
    }, { id: 'billing', env: 'prod', kind: 'formal' })
    const real = await executeBehaviorAction(withProposal(input(root, {
      requestGrant: async (digest) => {
        grants++
        return { ...GRANT, approvalDigest: digest }
      },
    })))
    assert.equal(real.replayed, false, '不得回读演练回执')
    assert.equal(real.record.externalRef, 'ext-real-1')
    assert.equal(realCalls, 1)
    assert.equal(grants, 1, '真实动作仍须新批准')
  } finally {
    setFormalActionEnabled(false)
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R6-3 包版本/行为契约改变：显式上下文冲突，不静默回读或再次执行', async () => {
  const root = mkRoot()
  let calls = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'ext-1' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    await executeBehaviorAction(withProposal(input(root)))
    // 同业务键（同载荷同连接器），但包版本变化 → ACTION_CONTEXT_CHANGED
    await assert.rejects(
      () => executeBehaviorAction(withProposal(input(root, { pkg: { name: 'test-pkg', version: '2.0.0' } }))),
      (e) => e.code === 'ACTION_CONTEXT_CHANGED',
    )
    // 行为契约（锚点）变化 → 同样显式冲突
    await assert.rejects(
      () => executeBehaviorAction(withProposal(input(root, { behavior: { id: 'BHV-TST-X', anchor: 'OBJ-TST-B' } }))),
      (e) => e.code === 'ACTION_CONTEXT_CHANGED',
    )
    assert.equal(calls, 1, '上下文冲突不得再执行')
  } finally {
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

/* ── M0-A 反例2（在途/抢占回读缺批准上下文校验）────────────────────────────
 * 同业务键（同载荷同连接器）但包版本不同：A 在途执行期间 B 等待回读，
 * 不得把 A 的旧批准结果当 B 的回读成功（跨版本请求可能回读旧结果）。
 */
test('反例2（M0-A）：跨版本在途等待不得回读旧批准结果——ACTION_CONTEXT_CHANGED', async () => {
  const root = mkRoot()
  let calls = 0
  let release = () => {}
  const gate = new Promise((resolve) => {
    release = resolve
  })
  registerActionConnector({
    async execute() {
      calls++
      await gate
      return { externalRef: 'ext-old-ctx' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    // A（包 1.0.0）占位并派发（连接器挂起）
    const pA = executeBehaviorAction(withProposal(input(root, {
      pkg: { name: 'test-pkg', version: '1.0.0' },
      inFlightWaitMs: 1000,
      requestGrant: async (digest) => ({ ...GRANT, approvalDigest: digest }),
    })))
    await new Promise((r) => setTimeout(r, 20))
    // B（包 2.0.0，同业务键）在途等待——A 随后完成，B 不得回读 A 的 succeeded
    const pB = executeBehaviorAction(withProposal(input(root, {
      pkg: { name: 'test-pkg', version: '2.0.0' },
      inFlightWaitMs: 800,
      requestGrant: async (digest) => ({ ...GRANT, approvalDigest: digest }),
    })))
    const guard = pB.catch((e) => e)
    release()
    const a = await pA
    assert.equal(a.record.status, 'succeeded')
    const b = await guard
    assert.equal(b instanceof Error, true, '跨版本在途等待必须显式拒绝，不得回读旧批准结果')
    assert.equal(b.code, 'ACTION_CONTEXT_CHANGED', `跨版本回读旧结果即为缺陷: ${String(b)}`)
    assert.equal(calls, 1, '连接器只执行一次（A 的执行不因 B 重复）')
  } finally {
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('反例2b（M0-A）：抢占失败回读路径同口径——跨上下文显式冲突、不触发对账', async () => {
  const root = mkRoot()
  let calls = 0
  let queries = 0
  let release = () => {}
  const gate = new Promise((resolve) => {
    release = resolve
  })
  registerActionConnector({
    async execute() {
      calls++
      await gate
      return { externalRef: 'ext-race' }
    },
    async compensate() {},
    async queryResult() {
      queries++
      return { state: 'unknown' }
    },
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    const pA = executeBehaviorAction(withProposal(input(root, {
      pkg: { name: 'test-pkg', version: '1.0.0' },
      inFlightWaitMs: 60,
      requestGrant: async (digest) => ({ ...GRANT, approvalDigest: digest }),
    })))
    await new Promise((r) => setTimeout(r, 15))
    // B 同刻并发同键跨版本：占位失败/在途回读路径都要给 ACTION_CONTEXT_CHANGED
    const pB = executeBehaviorAction(withProposal(input(root, {
      pkg: { name: 'test-pkg', version: '2.0.0' },
      inFlightWaitMs: 60,
      requestGrant: async (digest) => ({ ...GRANT, approvalDigest: digest }),
    })))
    const guard = pB.catch((e) => e)
    release()
    await pA
    const b = await guard
    assert.equal(b instanceof Error, true)
    assert.equal(b.code, 'ACTION_CONTEXT_CHANGED', `抢占/在途回读缺上下文校验即为缺陷: ${String(b)}`)
    assert.equal(queries, 0, '上下文校验先于对账——跨上下文请求不触发 queryResult')
    assert.equal(calls, 1)
  } finally {
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R6-4 不同业务操作但同载荷：独立批准后可分别执行', async () => {
  const root = mkRoot()
  let calls = 0
  let grants = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: `ext-${calls}` }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  const requestGrant = async (digest) => {
    grants++
    return { ...GRANT, approvalDigest: digest }
  }
  try {
    // P0-1：业务操作标识以提案为准——同载荷两次执行经两个新提案（不同 operationId = 不同业务键）
    const a = await executeBehaviorAction(withProposal(input(root, { requestGrant })))
    const b = await executeBehaviorAction(withProposal(input(root, { requestGrant }), { fresh: true }))
    assert.equal(a.replayed, false)
    assert.equal(b.replayed, false)
    assert.notEqual(a.record.businessKey, b.record.businessKey, '不同业务操作 = 不同幂等键')
    assert.equal(calls, 2, '同载荷不同业务操作各执行一次')
    assert.equal(grants, 2, '各自独立批准')
  } finally {
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R6-5 不同连接器目标/租户环境不串台', async () => {
  const root = mkRoot()
  let calls = 0
  try {
    registerActionConnector({
      async execute() {
        calls++
        return { externalRef: `ext-${calls}` }
      },
      async compensate() {},
    }, { id: 'billing', env: 'tenant-a', kind: 'simulated' })
    await executeBehaviorAction(withProposal(input(root)))
    registerActionConnector({
      async execute() {
        calls++
        return { externalRef: `ext-${calls}` }
      },
      async compensate() {},
    }, { id: 'billing', env: 'tenant-b', kind: 'simulated' })
    const other = await executeBehaviorAction(withProposal(input(root)))
    assert.equal(other.replayed, false, '不同租户/环境不得串台回读')
    assert.equal(calls, 2)
  } finally {
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R6-6 旧格式台账保留且 fail-closed，不被删除或当作「未执行」', async () => {
  const root = mkRoot()
  let calls = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'ext-1' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    // 注入旧格式记录（旧摘要命名、无上下文字段）
    mkdirSync(join(root, 'actions'), { recursive: true })
    const legacyPath = legacyRecordPath(root, INTENT)
    writeFileSync(legacyPath, JSON.stringify({
      actionId: 'act-legacy',
      digest: digestAction(INTENT),
      behaviorId: INTENT.behaviorId,
      objectRef: INTENT.objectRef,
      payload: INTENT.payload,
      status: 'succeeded',
      externalRef: 'dryrun:legacy',
      approvalDigest: 'x',
      approvedAt: 't',
      executedAt: 't',
    }, null, 2), 'utf8')
    await assert.rejects(
      () => executeBehaviorAction(input(root)),
      (e) => e.code === 'ACTION_LEDGER_LEGACY' && /人工核对/.test(e.message),
    )
    assert.ok(existsSync(legacyPath), '旧台账只读保留、不删除')
    assert.equal(calls, 0, '不得当作未执行重跑')
    // 新提案（新业务操作）可以越过旧台账（新操作、新批准）
    const fresh = await executeBehaviorAction(withProposal(input(root)))
    assert.equal(fresh.replayed, false)
    assert.equal(calls, 1)
  } finally {
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R1-1/R1-2 并发同键：连接器只执行一次，另一路等待或回读，不重复批准或执行', async () => {
  const root = mkRoot()
  let calls = 0
  let grantsB = 0
  let release = () => {}
  const gate = new Promise((resolve) => {
    release = resolve
  })
  registerActionConnector({
    async execute() {
      calls++
      await gate
      return { externalRef: 'ext-1' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    // A 先占位并派发（连接器挂起）
    const pA = executeBehaviorAction(withProposal(input(root, {
      requestGrant: async (digest) => ({ ...GRANT, approvalDigest: digest }),
      inFlightWaitMs: 50,
    })))
    await new Promise((r) => setTimeout(r, 10))
    // B 同键并发：不重复批准、不重复执行
    await assert.rejects(
      () =>
        executeBehaviorAction(withProposal(input(root, {
          requestGrant: async (digest) => {
            grantsB++
            return { ...GRANT, approvalDigest: digest }
          },
          inFlightWaitMs: 30,
        }))),
      (e) => e.code === 'ACTION_IN_FLIGHT',
    )
    assert.equal(grantsB, 0, '另一路不得重复批准')
    assert.equal(calls, 1, '连接器只执行一次')
    release()
    const a = await pA
    assert.equal(a.record.status, 'succeeded')
    assert.equal(calls, 1)
  } finally {
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R1-3 注入「外部成功、写终态前中断」：重启后查询并恢复原回执，不重跑', async () => {
  const root = mkRoot()
  let calls = 0
  let queries = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'ext-should-not-happen' }
    },
    async compensate() {},
    async queryResult() {
      queries++
      return { state: 'succeeded', externalRef: 'ext-recovered' }
    },
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    // 注入崩溃现场：executing + dispatched 相位（外部已成功、终态未落盘）
    mkdirSync(join(root, 'actions'), { recursive: true })
    const key = businessKeyOf(INTENT, { id: 'billing', env: 'test' })
    writeFileSync(join(root, 'actions', `${key}.json`), JSON.stringify({
      actionId: `act-${key.slice(0, 12)}`,
      businessKey: key,
      approvalContext: approvalContextDigest(INTENT, { id: 'billing', env: 'test', kind: 'simulated' }, PKG, BEHAVIOR),
      connector: { id: 'billing', env: 'test', kind: 'simulated' },
      behaviorId: INTENT.behaviorId,
      objectRef: INTENT.objectRef,
      payload: INTENT.payload,
      status: 'executing',
      phase: 'dispatched',
      approvalDigest: 'ap-digest',
      approvedAt: '2026-11-15T00:00:00.000Z',
      executedAt: '2026-11-15T00:00:01.000Z',
    }, null, 2), 'utf8')
    const res = await executeBehaviorAction(input(root))
    assert.equal(res.record.status, 'succeeded')
    assert.equal(res.record.externalRef, 'ext-recovered', '恢复原回执')
    assert.equal(calls, 0, '不重跑')
    assert.ok(queries >= 1, '先查外部结果')
    assert.match(res.note ?? '', /崩溃恢复/)
  } finally {
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R1-4 台账截断/非法 JSON/摘要不符：明确拒绝，连接器调用数为零', async () => {
  const root = mkRoot()
  let calls = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'x' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    mkdirSync(join(root, 'actions'), { recursive: true })
    const key = businessKeyOf(INTENT, { id: 'billing', env: 'test' })
    const file = join(root, 'actions', `${key}.json`)
    // 非法 JSON（截断）
    writeFileSync(file, '{ "businessKey": "trunc', 'utf8')
    await assert.rejects(() => executeBehaviorAction(input(root)), (e) => e.code === 'ACTION_LEDGER_CORRUPT')
    // 摘要不符（记录键 ≠ 文件键）
    writeFileSync(file, JSON.stringify({
      businessKey: 'another-key',
      approvalContext: 'ctx',
      connector: { id: 'billing', env: 'test' },
      status: 'succeeded',
    }), 'utf8')
    await assert.rejects(() => executeBehaviorAction(input(root)), (e) => e.code === 'ACTION_LEDGER_CORRUPT')
    // 载荷指纹不符（摘要不符补全）：键/上下文都在但 payload 被篡改 → intentDigest 重算不符 → fail-closed
    writeFileSync(file, JSON.stringify({
      actionId: 'act-x',
      businessKey: key,
      approvalContext: 'ctx',
      connector: { id: 'billing', env: 'test' },
      behaviorId: INTENT.behaviorId,
      objectRef: INTENT.objectRef,
      payload: { amount: 999 },
      intentDigest: digestAction(INTENT),
      status: 'succeeded',
    }), 'utf8')
    await assert.rejects(
      () => executeBehaviorAction(input(root)),
      (e) => e.code === 'ACTION_LEDGER_CORRUPT' && /指纹|摘要/.test(e.message),
      'payload 与 intentDigest 不符 = 摘要不符，不得只验字段存在',
    )
    assert.equal(calls, 0, '台账损坏不得当作未执行重跑')
  } finally {
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R1-5 连接器超时但已受理：效应待核实态，不自动重试', async () => {
  const root = mkRoot()
  let calls = 0
  registerActionConnector({
    async execute() {
      calls++
      throw new Error('ETIMEDOUT: request timed out after acceptance')
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    const exec1 = withProposal(input(root))
    await assert.rejects(
      () => executeBehaviorAction(exec1),
      (e) => e.code === 'ACTION_UNKNOWN_EFFECT' && /对账/.test(e.message),
    )
    const key = businessKeyOf(
      INTENT,
      { id: 'billing', env: 'test' },
      actionStoreFor(root).getProposal(exec1.proposalId).operationId,
    )
    const record = loadActionRecord(root, key)
    assert.equal(record.status, 'unknown', '超时 ≠ 无副作用——进入效应待核实')
    assert.equal(record.compensationError, undefined, '无回执不补偿')
    // 再次调用：同提案回读待核实态，不自动重试
    const again = await executeBehaviorAction(exec1)
    assert.equal(again.record.status, 'unknown')
    assert.equal(calls, 1, '不自动重试')
  } finally {
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R1-6 执行/补偿/补偿失败及补偿错误详情均可回查', async () => {
  const root = mkRoot()
  // 效应已产生（带单号失败）→ 补偿 compensated
  registerActionConnector({
    async execute() {
      throw new ActionExecuteError('外部系统拒绝（已出单号）', 'ext-9')
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    const exec1 = withProposal(input(root))
    await assert.rejects(
      () => executeBehaviorAction(exec1),
      (e) => e.code === 'ACTION_FAILED' && /compensated/.test(e.message),
    )
    const key1 = businessKeyOf(
      INTENT,
      { id: 'billing', env: 'test' },
      actionStoreFor(root).getProposal(exec1.proposalId).operationId,
    )
    const record = loadActionRecord(root, key1)
    assert.equal(record.status, 'compensated')
    assert.equal(record.externalRef, 'ext-9')
    assert.match(record.error, /外部系统拒绝/)
    assert.ok(record.compensatedAt, '补偿时间可回查')
    assert.equal(record.compensationError, undefined)
  } finally {
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
  // 补偿再失败 → compensation-failed + 补偿错误详情
  const root2 = mkRoot()
  registerActionConnector({
    async execute() {
      throw new ActionExecuteError('boom', 'ext-x')
    },
    async compensate() {
      throw new Error('补偿也失败：外部拒绝回滚')
    },
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    const exec2 = withProposal(input(root2))
    await assert.rejects(
      () => executeBehaviorAction(exec2),
      (e) => e.code === 'ACTION_FAILED' && /compensation-failed/.test(e.message),
    )
    const record = loadActionRecord(root2, businessKeyOf(
      INTENT,
      { id: 'billing', env: 'test' },
      actionStoreFor(root2).getProposal(exec2.proposalId).operationId,
    ))
    assert.equal(record.status, 'compensation-failed')
    assert.match(record.compensationError, /外部拒绝回滚/, '补偿错误详情可回查')
  } finally {
    registerActionConnector(null)
    rmSync(root2, { recursive: true, force: true })
  }
  // 显式无效应 → failed（不补偿）；效应不明 → unknown（对账）
  const root3 = mkRoot()
  let compensated = 0
  registerActionConnector({
    async execute() {
      throw new ActionNoEffectError('连接器启动失败（确认未受理）')
    },
    async compensate() {
      compensated++
    },
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    const exec3 = withProposal(input(root3))
    await assert.rejects(
      () => executeBehaviorAction(exec3),
      (e) => e.code === 'ACTION_FAILED' && /failed/.test(e.message),
    )
    const record = loadActionRecord(root3, businessKeyOf(
      INTENT,
      { id: 'billing', env: 'test' },
      actionStoreFor(root3).getProposal(exec3.proposalId).operationId,
    ))
    assert.equal(record.status, 'failed')
    assert.equal(compensated, 0, '无效应不补偿')
  } finally {
    registerActionConnector(null)
    rmSync(root3, { recursive: true, force: true })
  }
})

test('R1-7 换连接器不得翻 unknown：回执只认台账记录的连接器（不一致保持 unknown）', async () => {
  const root = mkRoot()
  const identityA = { id: 'conn-a', env: 'test', kind: 'simulated' }
  const store = actionStoreFor(root)
  const base = {
    actionId: 'act-swap',
    businessKey: 'bk-swap',
    approvalContext: 'ctx',
    connector: identityA,
    behaviorId: INTENT.behaviorId,
    objectRef: INTENT.objectRef,
    payload: INTENT.payload,
    status: 'unknown',
    error: '中断——效应不明',
    approvalDigest: 'ap',
    approvedAt: 't',
    executedAt: 't',
    intentDigest: digestAction(INTENT),
  }
  store.claim(base)
  // 换连接器注册（B）：其 queryResult 声称「未执行」——若被采信会把 unknown 误翻 failed（人工重发 → 重复外部效应）
  const connB = {
    async execute() {
      throw new Error('no')
    },
    async compensate() {},
    async queryResult() {
      return { state: 'not-executed' }
    },
  }
  const connA = {
    async execute() {
      throw new Error('no')
    },
    async compensate() {},
    async queryResult() {
      return { state: 'not-executed' }
    },
  }
  registerActionConnector(connB, { id: 'conn-b', env: 'test', kind: 'simulated' })
  try {
    const r1 = await reconcileActionRecord(root, 'bk-swap')
    assert.equal(r1.record.status, 'unknown', '换连接器后不得把 unknown 翻成错误终态')
    assert.match(r1.note ?? '', /连接器身份/, 'note 说明保持待核实的原因')
    // 换回台账记录的连接器（A）：外部明确回执才允许定终态
    registerActionConnector(connA, identityA)
    const r2 = await reconcileActionRecord(root, 'bk-swap')
    assert.equal(r2.record.status, 'failed', '原连接器明确回执（not-executed）→ 定终态')
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R1-8 执行成功后 settle CAS 输给并发恢复方：重读台账如实返回，不报 ACTION_LEDGER_CONFLICT', async () => {
  const root = mkRoot()
  registerActionConnector({
    async execute(_i, _a, key) {
      // 确定性模拟并发恢复方：连接器执行期间抢先把台账推进到成功终态（CAS 版本领先）
      const store = actionStoreFor(root)
      const cur = store.load(key)
      store.settle(key, cur.version, { ...cur, status: 'succeeded', externalRef: 'ext-concurrent' })
      return { externalRef: 'ext-winner' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    const res = await executeBehaviorAction(withProposal(input(root)))
    assert.equal(res.record.status, 'succeeded', '外部已成功——不得报成冲突/unknown')
    assert.equal(res.record.externalRef, 'ext-concurrent', '按并发恢复方落的台账如实返回')
    assert.equal(res.replayed, true)
    assert.match(res.note ?? '', /并发恢复方/)
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R6-7 提案重载验证：错连接器（connectorId/env 不符）不可套用', async () => {
  const root = mkRoot()
  const store = actionStoreFor(root)
  // P0-3：放行分支须过审批后再核——决定绑定对齐的 RunRecord 台账
  const rec = seedAlignedRun(root)
  const dec = store.createDecision({
    runId: rec.runId,
    candidateIds: ['CAND-001'],
    snapshotDigest: rec.datasetDigest,
    ruleFingerprint: `${PKG.name}@${PKG.version}`,
    reviewer: 'host:u1',
    decision: 'approved',
  })
  const proposal = store.createProposal({
    decisionId: dec.decisionId,
    runId: rec.runId,
    candidateId: 'CAND-001',
    behaviorId: INTENT.behaviorId,
    objectRef: INTENT.objectRef,
    payload: INTENT.payload,
    intentDigest: digestAction(INTENT),
    connectorId: 'sim-conn',
    connectorEnv: 'local-sim',
  })
  let calls = 0
  // 错连接器（formal 接管后拿 simulated 提案套用——须被拒）
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'x' }
    },
    async compensate() {},
  }, { id: 'formal-conn', env: 'prod', kind: 'simulated' })
  try {
    await assert.rejects(
      () => executeBehaviorAction(input(root, { proposalId: proposal.proposalId })),
      (e) => e.code === 'PROPOSAL_CONNECTOR_MISMATCH',
      '提案绑定的连接器与执行连接器不一致须拒绝',
    )
    assert.equal(calls, 0, '错连接器零派发')
    assert.equal(store.getProposal(proposal.proposalId).status, 'pending', '拒绝不得消费提案')
    // 连接器一致放行
    registerActionConnector({
      async execute() {
        calls++
        return { externalRef: 'ext-ok' }
      },
      async compensate() {},
    }, { id: 'sim-conn', env: 'local-sim', kind: 'simulated' })
    const res = await executeBehaviorAction(input(root, { proposalId: proposal.proposalId }))
    assert.equal(res.record.status, 'succeeded')
    assert.equal(calls, 1)
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('R6-8 提案绑定连接器性质：同 id/env 跨性质换注册（simulated→formal）不可套用', async () => {
  const root = mkRoot()
  const store = actionStoreFor(root)
  const dec = store.createDecision({
    runId: 'run-x',
    candidateIds: ['CAND-001'],
    snapshotDigest: 'snap',
    ruleFingerprint: 'rule',
    reviewer: 'host:u1',
    decision: 'approved',
  })
  const proposal = store.createProposal({
    decisionId: dec.decisionId,
    runId: 'run-x',
    candidateId: 'CAND-001',
    behaviorId: INTENT.behaviorId,
    objectRef: INTENT.objectRef,
    payload: INTENT.payload,
    intentDigest: digestAction(INTENT),
    connectorId: 'conn-1',
    connectorEnv: 'env-1',
    connectorKind: 'simulated',
  })
  assert.equal(store.getProposal(proposal.proposalId).connectorKind, 'simulated', 'kind 随提案落台账')
  let calls = 0
  // 同 id/env 但性质换注册（formal）——kind 绑定须拦（id/env 相同也套不进）
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'x' }
    },
    async compensate() {},
  }, { id: 'conn-1', env: 'env-1', kind: 'formal' })
  try {
    await assert.rejects(
      () => executeBehaviorAction(input(root, { proposalId: proposal.proposalId })),
      (e) => e.code === 'PROPOSAL_CONNECTOR_MISMATCH',
      'kind 不符须拒绝（同 id/env 跨性质不可套用）',
    )
    assert.equal(calls, 0, '错性质零派发')
    assert.equal(store.getProposal(proposal.proposalId).status, 'pending', '拒绝不得消费提案')
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('M0-A5 正式动作总开关缺省关闭：formal 连接器零派发；演练/模拟不受限但显式标注非真实成功', async () => {
  const root = mkRoot()
  let calls = 0
  assert.equal(isFormalActionEnabled(), false, '总开关缺省关闭')
  try {
    // 演练连接器不受总开关限制，且显式标 simulated（非真实业务成功）
    const dry = await executeBehaviorAction(withProposal(input(root)))
    assert.equal(dry.record.status, 'succeeded')
    assert.equal(dry.record.externalRef.startsWith('dryrun:'), true)
    assert.equal(connectorNature(dry.record.connector).simulated, true, '演练执行须标 simulated（非真实业务成功）')
    // 模拟（本地测试闭环）连接器同口径
    registerActionConnector({
      async execute() {
        calls++
        return { externalRef: 'ext-sim-1' }
      },
      async compensate() {},
    }, { id: 'mock-svc', env: 'test', kind: 'simulated' })
    const sim = await executeBehaviorAction(withProposal(input(root)))
    assert.equal(sim.record.externalRef, 'ext-sim-1')
    assert.equal(connectorNature(sim.record.connector).simulated, true, '模拟执行同样标 simulated')
    // formal：总开关关闭 → 零派发
    registerActionConnector({
      async precheck() {},
      async execute() {
        calls++
        return { externalRef: 'ext-prod-1' }
      },
      async compensate() {},
    }, { id: 'billing', env: 'prod', kind: 'formal' })
    await assert.rejects(
      () => executeBehaviorAction(withProposal(input(root))),
      (e) => e.code === 'FORMAL_ACTION_DISABLED' && /总开关/.test(e.message),
    )
    assert.equal(calls, 1, 'formal 被拒时模拟连接器调用数不增')
    // 开关开启后 formal 才可派发（仍经批准卡）
    setFormalActionEnabled(true)
    try {
      const real = await executeBehaviorAction(withProposal(input(root)))
      assert.equal(real.record.externalRef, 'ext-prod-1')
      assert.equal(calls, 2)
      assert.equal(connectorNature(real.record.connector).simulated, false, 'formal 不标 simulated')
    } finally {
      setFormalActionEnabled(false)
    }
    assert.equal(isFormalActionEnabled(), false, '用后复位')
  } finally {
    setFormalActionEnabled(false)
    registerActionConnector(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('M0-A6 连接器注册 fail-closed：kind 未声明/伪称 dryrun 一律拒绝', () => {
  const conn = {
    async execute() {
      return { externalRef: 'x' }
    },
    async compensate() {},
  }
  assert.throws(
    () => registerActionConnector(conn, { id: 'billing', env: 'prod' }),
    (e) => e.code === 'INVALID_ARGS' && /kind/.test(e.message),
  )
  assert.throws(
    () => registerActionConnector(conn),
    (e) => e.code === 'INVALID_ARGS',
  )
  assert.throws(
    () => registerActionConnector(conn, { id: 'billing', env: 'prod', kind: 'dryrun' }),
    (e) => e.code === 'INVALID_ARGS',
    '真实连接器不得自称 dryrun',
  )
})

test('T4.1-3 行为闭合：未声明行为拒绝；演练连接器默认不触达外部', async () => {
  assert.throws(
    () =>
      validateActionIntent([{ id: 'BHV-TST-X', anchor: 'OBJ-TST-A' }], { ...INTENT, behaviorId: 'BHV-NOPE' }),
    (e) => e.code === 'INVALID_ARGS' && /O2 闭合/.test(e.message),
  )
  assert.throws(() => validateActionIntent([], INTENT), (e) => e.code === 'INVALID_ARGS')
  const root = mkRoot()
  try {
    const res = await executeBehaviorAction(withProposal(input(root)))
    assert.equal(res.record.externalRef, `dryrun:${res.record.businessKey}`)
    assert.equal(dryRunConnector.execute !== undefined, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('T4.2-1 沙箱判定：onto 专家会话的写入/执行类通用工具一律拒绝；本体工具/只读/交互放行', () => {
  assert.equal(isOntoPreset('onto-aml'), true)
  assert.equal(isOntoPreset('standard'), false)
  assert.equal(isOntoPreset(null), false)
  // 危险能力分类
  for (const name of ['bash', 'pwsh', 'write', 'edit', 'str_replace_editor', 'run_code', 'apply_patch', 'delete_file', 'exec_command', 'schedule_create', 'schedule_update']) {
    assert.equal(isDangerousGeneralTool(name), true, `${name} 须判危险`)
  }
  for (const name of ['read', 'glob', 'grep', 'ask_user_question', 'list_packages', 'read_image']) {
    assert.equal(isDangerousGeneralTool(name), false, `${name} 须判安全`)
  }
  // 沙箱判定
  assert.match(toolSandboxDecision('bash', 'onto-aml') ?? '', /^TOOL_SANDBOX_DENIED/)
  assert.match(toolSandboxDecision('write', 'onto-tax') ?? '', /^TOOL_SANDBOX_DENIED/)
  assert.match(toolSandboxDecision('schedule_create', 'onto-aml') ?? '', /^TOOL_SANDBOX_DENIED/)
  assert.equal(toolSandboxDecision('read', 'onto-aml'), undefined, '只读放行')
  assert.equal(toolSandboxDecision('ask_user_question', 'onto-aml'), undefined, '人审交互放行')
  assert.equal(toolSandboxDecision('run_scenario', 'onto-aml'), undefined, '本体工具走对象收权')
  assert.equal(toolSandboxDecision('bash', 'standard'), undefined, '标准会话不受沙箱约束')
  assert.equal(toolSandboxDecision('bash', null), undefined, '无 preset 不受约束')
})

test('T4.2-2 沙箱拒绝语引导受控替代路径（不静默、不说半截话）', () => {
  const denial = toolSandboxDecision('pwsh', 'onto-med')
  assert.ok(denial.includes('apply_draft') && denial.includes('run_scenario'), '拒绝语指明受控出口')
  assert.ok(denial.includes('标准会话'), '拒绝语给出放行通道')
})

test('R4 补充：parseObjectRef 完整实例引用语法', () => {
  assert.deepEqual(parseObjectRef('OBJ-AML-ACCOUNT:ACCT-001'), { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' })
  assert.equal(parseObjectRef('OBJ-AML-ACCOUNT'), null)
  assert.equal(parseObjectRef('OBJ-AML-ACCOUNT:'), null)
  assert.equal(parseObjectRef('OBJ-AML-ACCOUNT:a:b'), null)
})


/* ── M1-C 动作契约消费（validateActionIntent 过 ActionContract） ───────── */

const CONTRACT = {
  fields: [
    { name: 'amount', type: 'float', required: true, range: { min: 0, max: 1000000 } },
    { name: 'note', type: 'string', required: false },
    { name: 'related', type: 'ref', required: false, refTypes: ['OBJ-TST-B'] },
  ],
  requiredRoles: ['analyst'],
  connector: { capability: 'create-review-ticket', contractVersion: '1' },
  scenarioBinding: { scenarioId: 'SCN-TST-1', decisionKind: 'both' },
}

test('C3-1 载荷契约：白名单外字段拒绝；必填缺失拒绝', () => {
  const behaviors = [{ id: 'BHV-TST-X', anchor: 'OBJ-TST-A', actionContract: CONTRACT }]
  // 白名单外字段
  assert.throws(
    () => validateActionIntent(behaviors, { ...INTENT, payload: { amount: 1, evil: 'x' } }),
    (e) => e.code === 'INVALID_ARGS' && /不在动作契约字段白名单/.test(e.message),
  )
  // 必填缺失
  assert.throws(
    () => validateActionIntent(behaviors, { ...INTENT, payload: { note: 'hi' } }),
    (e) => e.code === 'INVALID_ARGS' && /必填/.test(e.message),
  )
})

test('C3-2 载荷契约：类型/范围/refTypes 校验', () => {
  const behaviors = [{ id: 'BHV-TST-X', anchor: 'OBJ-TST-A', actionContract: CONTRACT }]
  // 类型错
  assert.throws(
    () => validateActionIntent(behaviors, { ...INTENT, payload: { amount: 'lots' } }),
    (e) => /须为有限数值/.test(e.message),
  )
  // 数值超范围（金额越界拒绝）
  assert.throws(
    () => validateActionIntent(behaviors, { ...INTENT, payload: { amount: 2000000 } }),
    (e) => /超出契约范围/.test(e.message),
  )
  assert.throws(
    () => validateActionIntent(behaviors, { ...INTENT, payload: { amount: -1 } }),
    (e) => /超出契约范围/.test(e.message),
  )
  // ref 类型不在允许列表
  assert.throws(
    () => validateActionIntent(behaviors, { ...INTENT, payload: { amount: 1, related: 'OBJ-NOPE:x' } }),
    (e) => /不在契约允许类型/.test(e.message),
  )
  // 合法载荷过
  validateActionIntent(behaviors, { ...INTENT, payload: { amount: 5, note: 'ok', related: 'OBJ-TST-B:b1' } })
})

/* ── P0-1 提案强绑定（PROPOSAL_REQUIRED）────────────────────────── */

test('P0-1 新执行缺 proposalId：原子占位之前拒 PROPOSAL_REQUIRED（零外部效应、无占位台账行）', async () => {
  const root = mkRoot()
  let calls = 0
  let grants = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'ext-should-not-happen' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    await assert.rejects(
      () => executeBehaviorAction(input(root, {
        requestGrant: async () => {
          grants++
          return GRANT
        },
      })),
      (e) => e.code === 'PROPOSAL_REQUIRED',
    )
    assert.equal(calls, 0, '缺提案外部连接器调用计数为 0')
    assert.equal(grants, 0, '缺提案不进批准卡')
    assert.equal(actionStoreFor(root).listActions().length, 0, '原子占位未发生（无 claimed 台账行）')
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('P0-1 兼容：旧台账行（无 proposalId）只读保留、提案-less 回放正常、不自动补', async () => {
  const root = mkRoot()
  let calls = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'ext-new' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    // 历史无提案执行的旧台账行（auto 业务键、行内无 proposalId 字段）
    mkdirSync(join(root, 'actions'), { recursive: true })
    const key = businessKeyOf(INTENT, { id: 'billing', env: 'test' })
    writeFileSync(join(root, 'actions', `${key}.json`), JSON.stringify({
      actionId: `act-${key.slice(0, 12)}`,
      businessKey: key,
      approvalContext: approvalContextDigest(INTENT, { id: 'billing', env: 'test', kind: 'simulated' }, PKG, BEHAVIOR),
      connector: { id: 'billing', env: 'test', kind: 'simulated' },
      behaviorId: INTENT.behaviorId,
      objectRef: INTENT.objectRef,
      payload: INTENT.payload,
      status: 'succeeded',
      externalRef: 'ext-legacy-no-prop',
      approvalDigest: 'ap-legacy',
      approvedAt: '2026-11-15T00:00:00.000Z',
      executedAt: '2026-11-15T00:00:00.000Z',
    }, null, 2), 'utf8')
    const replay = await executeBehaviorAction(input(root))
    assert.equal(replay.replayed, true, '旧台账行提案-less 回放正常')
    assert.equal(replay.record.externalRef, 'ext-legacy-no-prop')
    assert.equal(replay.record.proposalId, undefined, '不自动补提案')
    assert.equal(calls, 0, '回读零外部效应')
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

/* ── P0-3 审批后再核（TOCTOU 防换窗）：DISPATCH_RECHECK_FAILED ── */

/** 批准窗口篡改夹具：requestGrant 被调用的瞬间（批准返回前）执行 tamper，再如实回显摘要。 */
function tamperLedger(root, sql, ...params) {
  const db = new DatabaseSync(join(root, 'actions', 'ledger.db'))
  try {
    db.prepare(sql).run(...params)
  } finally {
    db.close()
  }
}

test('P0-3 审批后再核：批准后逐项篡改（撤销决定/换候选/换 ruleFingerprint/换 snapshotDigest/取消提案/换连接器注册）→ DISPATCH_RECHECK_FAILED，零外部效应，台账留拒绝码', async () => {
  const cases = [
    {
      name: '撤销决定（改判 rejected）',
      tamper: (root, ctx) =>
        tamperLedger(root, "update decisions set decision = 'rejected' where decision_id = ?", ctx.decisionId),
    },
    {
      name: '换候选（决定候选集剔除本提案候选）',
      tamper: (root, ctx) =>
        tamperLedger(root, `update decisions set candidate_ids_json = '["CAND-999"]' where decision_id = ?`, ctx.decisionId),
    },
    {
      name: '换 ruleFingerprint（改 RunRecord 台账包版本）',
      tamper: (root, ctx) => {
        const file = join(root, 'runs', `${ctx.runId}.json`)
        const rec = JSON.parse(readFileSync(file, 'utf8'))
        rec.package.version = '9.9.9'
        writeFileSync(file, JSON.stringify(rec, null, 2), 'utf8')
      },
    },
    {
      name: '换 snapshotDigest（改 RunRecord 台账数据快照摘要）',
      tamper: (root, ctx) => {
        const file = join(root, 'runs', `${ctx.runId}.json`)
        const rec = JSON.parse(readFileSync(file, 'utf8'))
        rec.datasetDigest = 'tampered-snapshot-digest'
        writeFileSync(file, JSON.stringify(rec, null, 2), 'utf8')
      },
    },
    {
      name: '取消提案（提案行被置 canceled）',
      tamper: (root, ctx) =>
        tamperLedger(root, "update proposals set status = 'canceled' where proposal_id = ?", ctx.proposalId),
    },
    {
      name: '换可处置判据（RunRecord 改 dataStatus=insufficient）',
      tamper: (root, ctx) => {
        const file = join(root, 'runs', `${ctx.runId}.json`)
        const rec = JSON.parse(readFileSync(file, 'utf8'))
        rec.result.dataStatus = 'insufficient'
        writeFileSync(file, JSON.stringify(rec, null, 2), 'utf8')
      },
    },
    {
      name: '换连接器注册（批准窗口内换身份重新注册）',
      tamper: () => {
        registerActionConnector({
          async execute() {
            tamperCalls++
            return { externalRef: 'x' }
          },
          async compensate() {},
        }, { id: 'other-conn', env: 'prod', kind: 'simulated' })
      },
    },
  ]
  for (const c of cases) {
    const root = mkRoot()
    let calls = 0
    let tamperCalls = 0
    let grants = 0
    registerActionConnector({
      async execute() {
        calls++
        return { externalRef: 'ext-should-not-happen' }
      },
      async compensate() {},
    }, { id: 'billing', env: 'test', kind: 'simulated' })
    try {
      const exec1 = withProposal(input(root, {
        requestGrant: async (digest) => {
          grants++
          const store = actionStoreFor(root)
          const p = store.getProposal(exec1.proposalId)
          c.tamper(root, { decisionId: p.decisionId, proposalId: p.proposalId, runId: p.runId })
          return { ...GRANT, approvalDigest: digest }
        },
      }))
      await assert.rejects(
        () => executeBehaviorAction(exec1),
        (e) => e.code === 'DISPATCH_RECHECK_FAILED',
        `${c.name} 须拒 DISPATCH_RECHECK_FAILED`,
      )
      assert.equal(grants, 1, `${c.name}：批准已发生（篡改发生在批准窗口内）`)
      assert.equal(calls, 0, `${c.name}：原连接器零派发`)
      assert.equal(tamperCalls, 0, `${c.name}：换注册的新连接器亦零派发`)
      const rows = actionStoreFor(root).listActions()
      assert.equal(rows.length, 1, `${c.name}：占位如实保留（不静默删除）`)
      assert.equal(rows[0].status, 'failed', `${c.name}：零外部效应 → failed`)
      assert.match(rows[0].error ?? '', /DISPATCH_RECHECK_FAILED/, `${c.name}：台账如实留拒绝码`)
      assert.equal(
        actionStoreFor(root).getProposal(exec1.proposalId).status,
        c.name.includes('取消提案') ? 'canceled' : 'consumed',
        `${c.name}：提案已被消费/篡改——重试须新提案并重新批准`,
      )
    } finally {
      registerActionConnector(null)
      closeActionStore(root)
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('P0-3 审批后再核第 7 项：approvalDigest 与批准上下文不符 → DISPATCH_RECHECK_FAILED（显式化）', async () => {
  const root = mkRoot()
  let calls = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'x' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    const exec1 = withProposal(input(root, {
      requestGrant: async () => ({ ...GRANT, approvalDigest: 'not-the-context-digest' }),
    }))
    await assert.rejects(
      () => executeBehaviorAction(exec1),
      (e) => e.code === 'DISPATCH_RECHECK_FAILED' && /approvalDigest|回执摘要/.test(e.message),
    )
    assert.equal(calls, 0, '回执摘要不符零外部效应')
    const rows = actionStoreFor(root).listActions()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'failed')
    assert.match(rows[0].error ?? '', /DISPATCH_RECHECK_FAILED/)
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('P0-3 precheck 钩子：抛错 fail-closed；formal 缺 precheck 拒；formal 带 precheck 放行；simulated 缺 precheck 放行', async () => {
  // ① precheck 抛错（simulated）→ 拒、零外部效应、台账留码
  {
    const root = mkRoot()
    let calls = 0
    let prechecks = 0
    let seen = null
    registerActionConnector({
      async precheck(intent, context) {
        prechecks++
        seen = { intent, context }
        throw new Error('外部实例状态已变化（precheck 拒绝）')
      },
      async execute() {
        calls++
        return { externalRef: 'x' }
      },
      async compensate() {},
    }, { id: 'billing', env: 'test', kind: 'simulated' })
    try {
      const exec1 = withProposal(input(root))
      await assert.rejects(
        () => executeBehaviorAction(exec1),
        (e) => e.code === 'DISPATCH_RECHECK_FAILED' && /precheck/.test(e.message),
      )
      assert.equal(prechecks, 1, 'precheck 被调用一次')
      assert.equal(calls, 0, 'precheck 拒绝 → 零外部效应')
      assert.equal(seen.intent.behaviorId, INTENT.behaviorId, 'precheck 收到本次动作意图')
      assert.equal(typeof seen.context.businessKey, 'string')
      assert.ok(seen.context.businessKey.length > 0, 'precheck 收到业务幂等键上下文')
      assert.equal(seen.context.approvalDigest.length, 64, 'precheck 上下文含批准摘要（= 上下文摘要）')
      const rows = actionStoreFor(root).listActions()
      assert.equal(rows.length, 1)
      assert.equal(rows[0].status, 'failed')
      assert.match(rows[0].error ?? '', /DISPATCH_RECHECK_FAILED/)
    } finally {
      registerActionConnector(null)
      closeActionStore(root)
      rmSync(root, { recursive: true, force: true })
    }
  }
  // ② formal 连接器缺 precheck → fail-closed
  {
    const root = mkRoot()
    let calls = 0
    setFormalActionEnabled(true)
    registerActionConnector({
      async execute() {
        calls++
        return { externalRef: 'x' }
      },
      async compensate() {},
    }, { id: 'billing', env: 'prod', kind: 'formal' })
    try {
      const exec1 = withProposal(input(root))
      await assert.rejects(
        () => executeBehaviorAction(exec1),
        (e) => e.code === 'DISPATCH_RECHECK_FAILED' && /precheck/.test(e.message),
      )
      assert.equal(calls, 0, 'formal 缺 precheck → 零外部效应')
      const rows = actionStoreFor(root).listActions()
      assert.equal(rows.length, 1)
      assert.equal(rows[0].status, 'failed')
      assert.match(rows[0].error ?? '', /DISPATCH_RECHECK_FAILED/)
    } finally {
      setFormalActionEnabled(false)
      registerActionConnector(null)
      closeActionStore(root)
      rmSync(root, { recursive: true, force: true })
    }
  }
  // ③ formal 连接器带 precheck（通过）→ 放行
  {
    const root = mkRoot()
    let calls = 0
    let prechecks = 0
    setFormalActionEnabled(true)
    registerActionConnector({
      async precheck() {
        prechecks++
      },
      async execute() {
        calls++
        return { externalRef: 'ext-formal-ok' }
      },
      async compensate() {},
    }, { id: 'billing', env: 'prod', kind: 'formal' })
    try {
      const res = await executeBehaviorAction(withProposal(input(root)))
      assert.equal(res.record.status, 'succeeded', 'formal 带 precheck（通过）放行')
      assert.equal(calls, 1)
      assert.equal(prechecks, 1, '派发前 precheck 调用一次')
    } finally {
      setFormalActionEnabled(false)
      registerActionConnector(null)
      closeActionStore(root)
      rmSync(root, { recursive: true, force: true })
    }
  }
  // ④ simulated 缺 precheck → 放行（既有假连接器口径不收紧）
  {
    const root = mkRoot()
    let calls = 0
    registerActionConnector({
      async execute() {
        calls++
        return { externalRef: 'ext-sim-ok' }
      },
      async compensate() {},
    }, { id: 'billing', env: 'test', kind: 'simulated' })
    try {
      const res = await executeBehaviorAction(withProposal(input(root)))
      assert.equal(res.record.status, 'succeeded', 'simulated 缺 precheck 放行')
      assert.equal(calls, 1)
    } finally {
      registerActionConnector(null)
      closeActionStore(root)
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('P0-3 派发成功后同上下文重放仍幂等：precheck 不重入、连接器不二次调用、不重复批准', async () => {
  const root = mkRoot()
  let calls = 0
  let prechecks = 0
  let grants = 0
  registerActionConnector({
    async precheck() {
      prechecks++
    },
    async execute() {
      calls++
      return { externalRef: 'ext-ok' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    const requestGrant = async (digest) => {
      grants++
      return { ...GRANT, approvalDigest: digest }
    }
    const first = await executeBehaviorAction(withProposal(input(root, { requestGrant })))
    assert.equal(first.replayed, false)
    assert.equal(first.record.status, 'succeeded')
    const again = await executeBehaviorAction(withProposal(input(root, { requestGrant })))
    assert.equal(again.replayed, true)
    assert.equal(again.record.externalRef, 'ext-ok')
    assert.equal(again.record.actionId, first.record.actionId)
    assert.equal(calls, 1, '重放不重复执行')
    assert.equal(prechecks, 1, '重放不重入 precheck（回放分支先于审批后再核）')
    assert.equal(grants, 1, '重放不重复批准')
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('P0-3 审批后再核第 4 项：旧 formal-kind 提案绑非 formal 运行（批准窗口内清 analysisMode）→ DISPATCH_RECHECK_FAILED（模式门先于 precheck）', async () => {
  const root = mkRoot()
  let calls = 0
  let prechecks = 0
  setFormalActionEnabled(true)
  registerActionConnector({
    async precheck() {
      prechecks++
    },
    async execute() {
      calls++
      return { externalRef: 'x' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'prod', kind: 'formal' })
  try {
    const exec1 = withProposal(input(root, {
      requestGrant: async (digest) => {
        // 批准窗口内把运行台账的分析模式清掉（等价于「旧 formal-kind 提案绑非 formal 运行」）
        const p = actionStoreFor(root).getProposal(exec1.proposalId)
        const file = join(root, 'runs', `${p.runId}.json`)
        const rec = JSON.parse(readFileSync(file, 'utf8'))
        delete rec.analysisMode
        writeFileSync(file, JSON.stringify(rec, null, 2), 'utf8')
        return { ...GRANT, approvalDigest: digest }
      },
    }))
    await assert.rejects(
      () => executeBehaviorAction(exec1),
      (e) => e.code === 'DISPATCH_RECHECK_FAILED' && /分析模式|formal/.test(e.message),
    )
    assert.equal(calls, 0, '模式门不再满足 → 零外部效应')
    assert.equal(prechecks, 0, '可处置/模式门（第 4 项）先于 precheck（第 6 项）——不触达连接器')
    const rows = actionStoreFor(root).listActions()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'failed')
    assert.match(rows[0].error ?? '', /DISPATCH_RECHECK_FAILED/)
  } finally {
    setFormalActionEnabled(false)
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

/* ── P1 台账残余：SQLite 读回复算 + claimed 孤儿人工裁定 ── */

/** 直读/直改 SQLite actions 行（测试篡改面）。 */
function actionRows(root) {
  const db = new DatabaseSync(join(root, 'actions', 'ledger.db'))
  try {
    return db.prepare('select * from actions').all()
  } finally {
    db.close()
  }
}

/** 造 claimed 孤儿行（占位后无批准摘要且未派发——模拟「占位+消费后、批准前进程崩溃」）。 */
function claimOrphanRow(root, businessKey, extra = {}) {
  const identity = { id: 'billing', env: 'test', kind: 'simulated' }
  const store = actionStoreFor(root)
  store.claim({
    actionId: `act-${businessKey.slice(0, 12)}`,
    businessKey,
    approvalContext: 'ctx-orphan',
    connector: identity,
    behaviorId: INTENT.behaviorId,
    objectRef: INTENT.objectRef,
    payload: INTENT.payload,
    intentDigest: digestAction(INTENT),
    status: 'executing',
    phase: 'claimed',
    approvalDigest: '',
    approvedAt: '',
    executedAt: '',
    ...extra,
  })
  return store
}

/** 把行 created_at 改旧（模拟超阈值占位）。 */
function ageActionRow(root, businessKey, createdAt = '2020-01-01T00:00:00.000Z') {
  tamperLedger(root, 'update actions set created_at = ? where business_key = ?', createdAt, businessKey)
}

test('P1 读回复算：SQLite 主路径手改 intent_digest / payload_json / 必填结构 → 读回 ACTION_LEDGER_CORRUPT；不覆盖不自动修；legacy 哨兵不误伤', async () => {
  const root = mkRoot()
  let calls = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'ext-ok' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    const res = await executeBehaviorAction(withProposal(input(root)))
    const key = res.record.businessKey
    assert.equal(loadActionRecord(root, key)?.status, 'succeeded', '原始行通过复算')

    // ① 手改行 intent_digest → 读回 fail-closed（不覆盖不自动修）
    tamperLedger(root, "update actions set intent_digest = 'tampered-digest' where business_key = ?", key)
    assert.throws(() => loadActionRecord(root, key), (e) => e.code === 'ACTION_LEDGER_CORRUPT')
    const row1 = actionRows(root).find((r) => r.business_key === key)
    assert.equal(row1.intent_digest, 'tampered-digest', '不覆盖不自动修（行值保持原样）')
    // 同业务键执行同样 fail-closed（不得当作未执行重跑）
    await assert.rejects(
      () => executeBehaviorAction(withProposal(input(root))),
      (e) => e.code === 'ACTION_LEDGER_CORRUPT',
    )
    assert.equal(calls, 1, '读回 fail-closed 不得再派发')
    assert.throws(() => loadActionRecord(root, key), (e) => e.code === 'ACTION_LEDGER_CORRUPT', '再次读仍拒（未自动修复）')

    // ② 改 payload_json（合法 JSON 但与指纹不符）→ 复算不符拒
    tamperLedger(root, "update actions set intent_digest = ?, payload_json = '{\"amount\":999}' where business_key = ?", digestAction(INTENT), key)
    assert.throws(() => loadActionRecord(root, key), (e) => e.code === 'ACTION_LEDGER_CORRUPT' && /指纹|摘要/.test(e.message))

    // ③ 改必填结构：behavior_id 置空 → 结构缺失拒（即便哨兵跳过复算也不放行）
    tamperLedger(root, "update actions set intent_digest = 'legacy', behavior_id = '' where business_key = ?", key)
    assert.throws(() => loadActionRecord(root, key), (e) => e.code === 'ACTION_LEDGER_CORRUPT')

    // ④ payload_json 改为数组（非对象）→ 结构非法拒
    tamperLedger(root, "update actions set behavior_id = ?, payload_json = '[]' where business_key = ?", INTENT.behaviorId, key)
    assert.throws(() => loadActionRecord(root, key), (e) => e.code === 'ACTION_LEDGER_CORRUPT')

    // ⑤ 'legacy' 哨兵跳过复算（旧行不误伤）：恢复合法结构 + legacy 哨兵 → 正常读回
    tamperLedger(root, "update actions set payload_json = '{\"amount\":1}', intent_digest = 'legacy' where business_key = ?", key)
    const legacyRow = loadActionRecord(root, key)
    assert.equal(legacyRow?.status, 'succeeded', "'legacy' 哨兵跳过复算——旧行不误伤")
    assert.equal(legacyRow?.intentDigest, 'legacy')
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('P1 读回复算：P0-3 failed 行与各类 status 行均正常通过复算（不误伤）', async () => {
  const root = mkRoot()
  registerActionConnector({
    async execute() {
      throw new ActionNoEffectError('连接器启动失败（确认未受理）')
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    // failed 行（无效应失败）
    await assert.rejects(
      () => executeBehaviorAction(withProposal(input(root))),
      (e) => e.code === 'ACTION_FAILED',
    )
    const failedKey = actionStoreFor(root).listActions()[0].businessKey
    assert.equal(loadActionRecord(root, failedKey)?.status, 'failed', 'failed 行复算正常通过')
    // P0-3 审批后再核失败结算的 failed 行（phase claimed、error 载拒绝码）
    const root2 = mkRoot()
    let calls2 = 0
    registerActionConnector({
      async execute() {
        calls2++
        return { externalRef: 'x' }
      },
      async compensate() {},
    }, { id: 'billing', env: 'test', kind: 'simulated' })
    try {
      const exec2 = withProposal(input(root2, {
        requestGrant: async () => ({ ...GRANT, approvalDigest: 'wrong-digest' }),
      }))
      await assert.rejects(() => executeBehaviorAction(exec2), (e) => e.code === 'DISPATCH_RECHECK_FAILED')
      const row = actionStoreFor(root2).listActions()[0]
      assert.equal(loadActionRecord(root2, row.businessKey)?.status, 'failed', 'P0-3 failed 行复算正常通过')
      assert.match(loadActionRecord(root2, row.businessKey)?.error ?? '', /DISPATCH_RECHECK_FAILED/)
      assert.equal(calls2, 0)
    } finally {
      registerActionConnector(null)
      closeActionStore(root2)
      rmSync(root2, { recursive: true, force: true })
    }
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('P1 claimed 孤儿裁定：aborted 留裁定人+时间；旧占位不自动复活；同业务键新操作须新提案重新批准', async () => {
  const root = mkRoot()
  let calls = 0
  let grants = 0
  const requestGrant = async (digest) => {
    grants++
    return { ...GRANT, approvalDigest: digest }
  }
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: `ext-${calls}` }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    const exec1 = withProposal(input(root, { requestGrant }))
    const store = actionStoreFor(root)
    const p = store.getProposal(exec1.proposalId)
    const identity = { id: 'billing', env: 'test', kind: 'simulated' }
    const key = businessKeyOf(INTENT, identity, p.operationId)
    claimOrphanRow(root, key, {
      approvalContext: approvalContextDigest(INTENT, identity, PKG, BEHAVIOR),
      operationId: p.operationId,
      decisionId: p.decisionId,
      proposalId: p.proposalId,
    })
    store.consumeProposal(p.proposalId)

    // 未超阈值（默认 1h）→ 不合资格拒
    await assert.rejects(
      () => adjudicateClaimedOrphanAction(root, key, { verdict: 'aborted', adjudicatedBy: 'host:u-orphan' }),
      (e) => e.code === 'ACTION_NOT_ORPHAN',
      '未超阈值不得裁定',
    )

    // 占位时间超阈值 → 裁定 aborted（回收占位）
    ageActionRow(root, key)
    const out = await adjudicateClaimedOrphanAction(root, key, { verdict: 'aborted', adjudicatedBy: 'host:u-orphan' })
    assert.equal(out.replayed, false)
    assert.equal(out.record.status, 'aborted')
    assert.equal(out.record.adjudication, 'aborted')
    assert.equal(out.record.adjudicatedBy, 'host:u-orphan')
    assert.match(out.record.adjudicatedAt ?? '', /^\d{4}-\d{2}-\d{2}T/, '裁定时间落台账')
    assert.equal(out.record.phase, 'claimed', '未派发相位不变')
    // 台账落盘可回读（裁定人/时间/标识留痕）
    const back = loadActionRecord(root, key)
    assert.equal(back?.adjudication, 'aborted')
    assert.equal(back?.adjudicatedBy, 'host:u-orphan')
    // 再裁定 → 已裁定终态不得重回未决
    await assert.rejects(
      () => adjudicateClaimedOrphanAction(root, key, { verdict: 'unknown', adjudicatedBy: 'host:u-orphan' }),
      (e) => e.code === 'ACTION_NOT_ORPHAN',
      '已裁定终态不得二次裁定',
    )

    // 旧占位不自动复活：同提案同上下文再执行 → 回读已裁定终态，不派发
    const replay = await executeBehaviorAction(exec1)
    assert.equal(replay.replayed, true)
    assert.equal(replay.record.status, 'aborted', '旧占位保持 aborted 终态，不自动复活/不重跑')
    assert.equal(calls, 0, 'aborted 占位零外部效应')
    assert.equal(grants, 0, 'aborted 占位不触发批准卡')

    // 同业务键新操作须新提案重新批准（新 operationId = 新业务键）
    const fresh = await executeBehaviorAction(withProposal(input(root, { requestGrant }), { fresh: true }))
    assert.equal(fresh.replayed, false)
    assert.equal(fresh.record.status, 'succeeded')
    assert.equal(calls, 1, '新提案经重新批准后正常派发')
    assert.equal(grants, 1, '新提案重新批准')
    assert.notEqual(fresh.record.businessKey, key)
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('P1 claimed 孤儿裁定 unknown → 转既有 unknown 对账链；不合资格各情形 ACTION_NOT_ORPHAN；阈值参数化', async () => {
  const root = mkRoot()
  registerActionConnector({
    async execute() {
      throw new Error('对账不得二次执行')
    },
    async compensate() {},
    async queryResult() {
      return { state: 'succeeded', externalRef: 'ext-recon-orphan' }
    },
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    const store = actionStoreFor(root)
    const identity = { id: 'billing', env: 'test', kind: 'simulated' }
    const keyOf = (op) => businessKeyOf(INTENT, identity, op)

    // ① 合资格孤儿 → 裁定 unknown（转对账）
    const kUnknown = keyOf('op-orphan-unknown')
    claimOrphanRow(root, kUnknown, { operationId: 'op-orphan-unknown' })
    ageActionRow(root, kUnknown)
    const adj = await adjudicateClaimedOrphanAction(root, kUnknown, { verdict: 'unknown', adjudicatedBy: 'host:u-orphan' })
    assert.equal(adj.record.status, 'unknown')
    assert.equal(adj.record.adjudication, 'unknown')
    assert.equal(adj.record.adjudicatedBy, 'host:u-orphan')
    assert.match(adj.record.adjudicatedAt ?? '', /^\d{4}-\d{2}-\d{2}T/)
    // 进入既有 unknown 对账链：按外部回执定终态
    const rec = await reconcileActionRecord(root, kUnknown)
    assert.equal(rec.record.status, 'succeeded', 'unknown 裁定后交由既有对账链按外部回执定终态')
    assert.equal(rec.record.externalRef, 'ext-recon-orphan')

    // ② 不合资格各情形（time 已置旧，除「未超阈值」外只让目标条件失格）
    const base = { operationId: 'op-inelig' }
    // 非 claimed（已派发）
    const kDisp = keyOf('op-inelig-disp')
    claimOrphanRow(root, kDisp, { ...base, operationId: 'op-inelig-disp', phase: 'dispatched', approvalDigest: 'ap', approvedAt: 't' })
    ageActionRow(root, kDisp)
    await assert.rejects(
      () => adjudicateClaimedOrphanAction(root, kDisp, { verdict: 'aborted', adjudicatedBy: 'host:u' }),
      (e) => e.code === 'ACTION_NOT_ORPHAN' && /claimed|派发/.test(e.message),
    )
    // 已有批准摘要（claimed 但已过批准卡）
    const kApproved = keyOf('op-inelig-appr')
    claimOrphanRow(root, kApproved, { operationId: 'op-inelig-appr', approvalDigest: 'ap', approvedAt: 't' })
    ageActionRow(root, kApproved)
    await assert.rejects(
      () => adjudicateClaimedOrphanAction(root, kApproved, { verdict: 'aborted', adjudicatedBy: 'host:u' }),
      (e) => e.code === 'ACTION_NOT_ORPHAN' && /批准摘要/.test(e.message),
    )
    // 已有终态结论（failed）
    const kFailed = keyOf('op-inelig-fail')
    claimOrphanRow(root, kFailed, { operationId: 'op-inelig-fail' })
    store.settle(kFailed, 1, { status: 'failed', error: 'DISPATCH_RECHECK_FAILED' })
    ageActionRow(root, kFailed)
    await assert.rejects(
      () => adjudicateClaimedOrphanAction(root, kFailed, { verdict: 'aborted', adjudicatedBy: 'host:u' }),
      (e) => e.code === 'ACTION_NOT_ORPHAN' && /终态/.test(e.message),
    )
    // 未超阈值（fresh created_at）
    const kFresh = keyOf('op-inelig-fresh')
    claimOrphanRow(root, kFresh, { operationId: 'op-inelig-fresh' })
    await assert.rejects(
      () => adjudicateClaimedOrphanAction(root, kFresh, { verdict: 'aborted', adjudicatedBy: 'host:u' }),
      (e) => e.code === 'ACTION_NOT_ORPHAN' && /阈值/.test(e.message),
    )
    // 不存在的台账 → 既有 ACTION_LEDGER_CORRUPT fail-closed
    await assert.rejects(
      () => adjudicateClaimedOrphanAction(root, 'no-such-key', { verdict: 'aborted', adjudicatedBy: 'host:u' }),
      (e) => e.code === 'ACTION_LEDGER_CORRUPT',
    )

    // ③ 阈值参数化：nowMs/orphanThresholdMs 注入（默认 1h）
    const created = actionRows(root).find((r) => r.business_key === kFresh).created_at
    const nowMs = Date.parse(created) + 1000
    await assert.rejects(
      () => adjudicateClaimedOrphanAction(root, kFresh, { verdict: 'aborted', adjudicatedBy: 'host:u', orphanThresholdMs: 1001, nowMs }),
      (e) => e.code === 'ACTION_NOT_ORPHAN',
      '1000ms 占位 < 1001ms 阈值 → 拒',
    )
    const ok = await adjudicateClaimedOrphanAction(root, kFresh, { verdict: 'aborted', adjudicatedBy: 'host:u', orphanThresholdMs: 1000, nowMs })
    assert.equal(ok.record.status, 'aborted', '1000ms 占位 ≥ 1000ms 阈值 → 可裁')
    assert.equal(ok.record.adjudicatedAt, new Date(nowMs).toISOString(), '裁定时间取注入时刻')
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('P2-3 孤儿阈值配置面：环境变量覆盖阈值生效（ACTION_NOT_ORPHAN 阈值秒数随之变化）；非法环境值 fail-loud', async () => {
  const root = mkRoot()
  registerActionConnector({
    async execute() {
      throw new Error('裁定路径不得执行外部动作')
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  const prev = process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS
  try {
    const identity = { id: 'billing', env: 'test', kind: 'simulated' }
    const key = businessKeyOf(INTENT, identity, 'op-env-threshold')
    claimOrphanRow(root, key, { operationId: 'op-env-threshold' })
    ageActionRow(root, key) // 占位时间 → 2020（远超 1h 默认）

    // ① 环境变量把阈值抬到 4e11ms（400000000s）→ 同一行不再合资格，消息里的阈值秒数随之变化
    process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS = '400000000000'
    await assert.rejects(
      () => adjudicateClaimedOrphanAction(root, key, { verdict: 'aborted', adjudicatedBy: 'host:u-env' }),
      (e) => e.code === 'ACTION_NOT_ORPHAN' && /未超过阈值 400000000s/.test(e.message),
      '阈值秒数取自环境变量',
    )

    // ② 非法环境值 fail-loud（安全窗不容忍坏配置：宁可拒跑，不静默回落 1h）
    process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS = 'not-a-number'
    await assert.rejects(
      () => adjudicateClaimedOrphanAction(root, key, { verdict: 'aborted', adjudicatedBy: 'host:u-env' }),
      (e) => e.code === 'INVALID_ARGS' && e.message.includes('DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS'),
      '非法值抛 INVALID_ARGS 且点名环境变量',
    )
    process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS = '0'
    await assert.rejects(
      () => adjudicateClaimedOrphanAction(root, key, { verdict: 'aborted', adjudicatedBy: 'host:u-env' }),
      (e) => e.code === 'INVALID_ARGS' && e.message.includes('DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS'),
      '0（非正）同样 fail-loud',
    )

    // ③ 合法小阈值 → 恢复合资格并裁定成功：证明阈值确由环境变量驱动（非默认 1h 恰好放行）
    process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS = '1'
    const adj = await adjudicateClaimedOrphanAction(root, key, { verdict: 'aborted', adjudicatedBy: 'host:u-env' })
    assert.equal(adj.record.status, 'aborted')
    assert.equal(adj.record.adjudicatedBy, 'host:u-env')
  } finally {
    if (prev === undefined) delete process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS
    else process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS = prev
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test('P2-3 阈值解析优先级：显式入参 > 环境变量 > 默认 1h 常量；不传参默认行为不变', () => {
  const prev = process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS
  try {
    // 不传参 + 无环境变量 → 默认常量（既有行为逐字节不变；小阈值参数化用例不改仍绿）
    delete process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS
    assert.equal(resolveOrphanThreshold(), ORPHAN_CLAIM_THRESHOLD_MS)
    assert.equal(resolveOrphanThreshold(undefined), 3_600_000)

    // 环境变量生效
    process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS = '1000'
    assert.equal(resolveOrphanThreshold(), 1000)

    // 显式入参优先于环境变量（含既有 `??` 语义的 0——显式值不校验，行为不变）
    assert.equal(resolveOrphanThreshold(7_200_000), 7_200_000)
    assert.equal(resolveOrphanThreshold(0), 0)

    // 非法环境值 fail-loud（仅在环境变量被读取时——显式入参在先不读环境）
    for (const bad of ['abc', '', '-5', 'Infinity']) {
      process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS = bad
      assert.throws(
        () => resolveOrphanThreshold(),
        (e) => e.code === 'INVALID_ARGS' && e.message.includes('DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS'),
        `非法值 ${JSON.stringify(bad)} 应 fail-loud`,
      )
    }
    assert.equal(resolveOrphanThreshold(1000), 1000, '显式入参在先：环境值非法也不影响（不读环境）')
  } finally {
    if (prev === undefined) delete process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS
    else process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS = prev
  }
})

test('P2-3 F2 回归：explicit=null 视同未传 → 回落默认 1h（不得穿透成阈值 0 / fail-open）', () => {
  const prev = process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS
  try {
    // 无环境变量：null 回落默认常量（旧 `null ?? 常量` 语义逐字节一致）
    delete process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS
    assert.equal(resolveOrphanThreshold(null), ORPHAN_CLAIM_THRESHOLD_MS)
    assert.equal(resolveOrphanThreshold(null), 3_600_000)

    // null 视同「未传显式值」→ 环境变量照常生效（不是把 null 当阈值）
    process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS = '1000'
    assert.equal(resolveOrphanThreshold(null), 1000)

    // 非法环境值在「未传显式值（null）」时仍 fail-loud（null 不绕过安全窗校验）
    process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS = 'abc'
    assert.throws(
      () => resolveOrphanThreshold(null),
      (e) => e.code === 'INVALID_ARGS' && e.message.includes('DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS'),
    )
  } finally {
    if (prev === undefined) delete process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS
    else process.env.DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS = prev
  }
})

test('P0-3 返工（审查 minor-2）：批准窗口内孤儿被裁定 aborted → 审批后再核拒 DISPATCH_RECHECK_FAILED（非 CAS 冲突），precheck 不触达、已裁定行不被覆盖', async () => {
  const root = mkRoot()
  let calls = 0
  let prechecks = 0
  registerActionConnector({
    async precheck() {
      prechecks++
    },
    async execute() {
      calls++
      return { externalRef: 'x' }
    },
    async compensate() {},
  }, { id: 'billing', env: 'test', kind: 'simulated' })
  try {
    let orphanKey = ''
    const exec1 = withProposal(input(root, {
      requestGrant: async (digest) => {
        // 批准等待窗口内：claimed 占位被人工裁定 aborted（阈值 0 注入使 fresh 占位可裁）
        const p = actionStoreFor(root).getProposal(exec1.proposalId)
        orphanKey = businessKeyOf(INTENT, { id: 'billing', env: 'test', kind: 'simulated' }, p.operationId)
        await adjudicateClaimedOrphanAction(root, orphanKey, { verdict: 'aborted', adjudicatedBy: 'host:admin', orphanThresholdMs: 0 })
        return { ...GRANT, approvalDigest: digest }
      },
    }))
    await assert.rejects(
      () => executeBehaviorAction(exec1),
      (e) => e.code === 'DISPATCH_RECHECK_FAILED',
      '占位已被裁定 → 审批后再核拒（先于 precheck），不得报 CAS 冲突',
    )
    assert.equal(prechecks, 0, '台账占位状态核对先于 precheck——不触达连接器')
    assert.equal(calls, 0, '零外部效应')
    const row = loadActionRecord(root, orphanKey)
    assert.equal(row?.status, 'aborted', '已裁定行保持 aborted，不被覆盖')
    assert.equal(row?.adjudicatedBy, 'host:admin')
    assert.equal(row?.adjudication, 'aborted')
    assert.match(row?.error ?? '', /人工裁定 aborted|回收占位/)
  } finally {
    registerActionConnector(null)
    closeActionStore(root)
    rmSync(root, { recursive: true, force: true })
  }
})
