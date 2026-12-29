/**
 * C 包（R3 沙箱治理 + R4 动作契约闭合）执行链验收：
 * 真实 apply() 注册面 + 真实 guard 收口 + 真实 execute_behavior_action 工具执行——
 * 不是源码关键词断言（交付要求：防线改动须行为测试）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { copyRepoKnowledge } from '../../core/tests/helpers.mjs'
import { apply } from '../dist/agent-tools.js'
import {
  digestAction,
  parseObjectRef,
  registerActionConnector,
  validateActionIntent,
} from '../dist/action-executor.js'
import {
  classifyToolCapability,
  createPresetResolver,
  isDangerousGeneralTool,
  toolSandboxDecision,
  UNRESOLVED_PRESET,
} from '../dist/agent-sandbox.js'
import {
  grantGuardDecision,
  readToolContracts,
  checkGrant,
} from '../dist/agent-grants.js'
import { buildRunRecord, derivePackage, loadExperienceNote, loadRunRecord, saveRunRecord } from '@dsh-onto/core'
import { actionStoreFor } from '../dist/action-store.js'
import { businessPolicy } from '../dist/business-policy.js'
import { currentRuntimeContext, provideRuntimeContext } from '@dsh-onto/runtime'

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const AML_SRC = join(REPO, 'packages', 'aml', '1.0.0')

/**
 * 最小假 ctx（只实现 apply() 用到的面）：捕获 guard / 工具注册面，
 * 并把 aml 包放进工作区（派生重跑，过加载门禁）。
 */
function setupChain(opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-onto-chain-'))
  const versionDir = join(root, 'dsh-onto', 'workspace', 'packages', 'aml-analysis', '1.0.0')
  mkdirSync(join(versionDir, '..'), { recursive: true })
  cpSync(AML_SRC, versionDir, { recursive: true })
  copyRepoKnowledge(join(root, 'dsh-onto', 'knowledge'))
  derivePackage(versionDir)

  const services = new Map()
  services.set('profileContext', { dir: root })
  if (opts.presetForSession !== undefined) services.set('agentPresets', { presetForSession: opts.presetForSession })
  let approvalRequests = 0
  services.set('approval', {
    request: async () => {
      approvalRequests++
      // P0-3 测试钩子：批准等待窗口内执行篡改（在批准返回前）
      if (opts.onApproval !== undefined) await opts.onApproval()
      return 'allowed-once'
    },
  })
  const guards = []
  const tools = new Map()
  const ctx = {
    on: () => undefined,
    root: { get: (k) => services.get(k) },
    tools: {
      guard: (g) => {
        guards.push(g)
        return () => undefined
      },
      register: (d) => {
        tools.set(d.name, d)
      },
    },
  }
  // Existing single-host fixtures explicitly use the standalone compatibility scope.
  ctx[Symbol.for('cordis.root')] = ctx.root
  provideRuntimeContext(ctx.root, currentRuntimeContext())
  apply(ctx)
  return {
    root,
    guards,
    tools,
    services,
    approvalCount: () => approvalRequests,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  }
}

/** 走真实 guard 收口（宿主管线：guards 先于 dispatch）。 */
function chainGuard(chain, { name, args, session }) {
  const agent = session === undefined ? undefined : { session }
  for (const g of chain.guards) {
    const denial = g({ name, arguments: args, agent })
    if (denial !== undefined) return denial
  }
  return undefined
}

const SESSION = { id: 's-chain' }

/** 合法部署身份（M1-C 六元组防线注入——工具参数自称无效，只认身份提供者）。 */
const CHAIN_IDENTITY = {
  userId: 'u-chain',
  tenant: 'tenant-a',
  roles: ['analyst'],
  dataScope: { objectTypes: ['OBJ-AML-ACCOUNT', 'OBJ-AML-CUSTOMER', 'OBJ-AML-TXN'] },
}

/**
 * 按新口径种 RunRecord：act 目标的实例存在性证据 = 运行台账候选对象Ref（数据面实例）。
 * 工作区 ws.root = <chain.root>/dsh-onto/workspace。
 */
function seedChainRun(chain, runId, objectRefs) {
  const wsRoot = join(chain.root, 'dsh-onto', 'workspace')
  const result = {
    scenarioId: 'SCN-AML-FIND-CLUES',
    runId,
    startedAt: '2026-01-01T00:00:00.000Z',
    candidates: objectRefs.map((objectRef, i) => ({
      candidateId: `CAND-${String(i + 1).padStart(3, '0')}`,
      objectRef,
      riskScore: 10,
      hitRuleIds: [],
      evidenceChains: [],
      narrative: [],
      pendingChecks: [],
      pendingVerification: false,
    })),
    excluded: [],
    humanReviewRequired: true,
    reviewGate: { threshold: 60, required: true, requireReviewFor: [] },
    ruleHitLog: [],
    audit: { checks: [], forbiddenPhraseHits: [], passed: true },
  }
  saveRunRecord(wsRoot, buildRunRecord({
    package: { name: 'aml-analysis', version: '1.0.0' },
    dataset: { objects: [], relations: [], candidates: [] },
    result,
    redlines: [],
  }))
  return wsRoot
}

test('R3-1 顶层 onto 专家：定时创建/更新/删除均拒；只读查询与本体工具正常', () => {
  // 每个顶层专家 preset 各自实测（M0-A4：onto-aml / onto-tax / onto-med 实际注册链）
  for (const preset of ['onto-aml', 'onto-tax', 'onto-med']) {
    const chain = setupChain({
      presetForSession: (session) => (session === SESSION ? preset : null),
    })
    try {
      for (const name of ['schedule_create', 'schedule_update', 'schedule_delete']) {
        const denial = chainGuard(chain, { name, args: { name: 'x' }, session: SESSION })
        assert.ok(
          typeof denial === 'string' && denial.startsWith('TOOL_SANDBOX_DENIED'),
          `${preset} 会话 ${name} 应拒: ${String(denial)}`,
        )
      }
      for (const name of ['read', 'glob', 'grep', 'ask_user_question', 'run_scenario', 'list_packages']) {
        assert.equal(chainGuard(chain, { name, args: {}, session: SESSION }), undefined, `${preset} ${name} 应放行`)
      }
    } finally {
      chain.dispose()
    }
  }
})

test('R3-2 未登记能力 fail-closed：动态工具 / MCP / 别名 / 编程执行入口', () => {
  const chain = setupChain({
    presetForSession: (session) => (session === SESSION ? 'onto-aml' : null),
  })
  try {
    for (const name of ['frobnicate', 'mcp_tool_do_thing', 'ns:tool', 'v2-write', 'run_code', 'apply_patch', 'exec_command']) {
      const denial = chainGuard(chain, { name, args: {}, session: SESSION })
      assert.ok(
        typeof denial === 'string' && denial.startsWith('TOOL_SANDBOX_DENIED'),
        `未登记/危险能力 ${name} 应 fail-closed: ${String(denial)}`,
      )
    }
    assert.equal(classifyToolCapability('frobnicate'), 'unclassified')
    assert.equal(classifyToolCapability('schedule_create'), 'write')
    assert.equal(classifyToolCapability('run_scenario'), 'onto')
    assert.equal(isDangerousGeneralTool('schedule_create'), true)
    assert.equal(isDangerousGeneralTool('schedule_update'), true)
  } finally {
    chain.dispose()
  }
})

test('R3-3 标准及无 preset 会话不受本体沙箱误伤', () => {
  const chain = setupChain({
    presetForSession: (session) => (session === SESSION ? 'onto-aml' : null),
  })
  try {
    // 注入合法会话（服务确认无 preset）：会话在场且经 preset 服务核对才是「已确认的标准/无 preset」
    const other = { id: 's-std' }
    const noPreset = { id: 's-nopreset' }
    for (const session of [other, noPreset]) {
      for (const name of ['schedule_create', 'bash', 'write', 'frobnicate']) {
        assert.equal(
          chainGuard(chain, { name, args: {}, session }),
          undefined,
          `标准/无 preset 会话 ${String(session?.id)} 的 ${name} 不受沙箱约束`,
        )
      }
    }
  } finally {
    chain.dispose()
  }
})

test('R3-3b 会话缺失 fail-closed：无 session 不得当标准会话放行受控工具面', () => {
  const chain = setupChain({
    presetForSession: (session) => (session === SESSION ? 'onto-aml' : null),
  })
  try {
    // 会话缺失（agent 无 session / agent 缺席）→ 身份不可确认，受控面一律拒；只读/交互放行
    for (const session of [undefined, null]) {
      for (const name of ['schedule_create', 'bash', 'write', 'frobnicate', 'run_scenario']) {
        const denial = chainGuard(chain, { name, args: {}, session })
        assert.ok(
          typeof denial === 'string' && denial.startsWith('TOOL_SANDBOX_DENIED'),
          `会话缺失 ${String(session)} 的 ${name} 须 fail-closed 拒: ${String(denial)}`,
        )
      }
      assert.equal(chainGuard(chain, { name: 'read', args: {}, session }), undefined, '只读照常')
      assert.equal(chainGuard(chain, { name: 'ask_user_question', args: {}, session }), undefined, '人审交互照常')
    }
  } finally {
    chain.dispose()
  }
})

test('R3-4 子专家继承限制：子 agent 会话持 onto-* preset 即同口径收口', () => {
  const child = { id: 's-child' }
  const chain = setupChain({
    // 子 agent 以专家 preset 起（expert_agent allowedAgentPresets 只放 onto-*；无参继承父 preset）
    presetForSession: (session) => {
      if (session === SESSION || session === child) return 'onto-med'
      return null
    },
  })
  try {
    for (const session of [SESSION, child]) {
      const denial = chainGuard(chain, { name: 'schedule_create', args: {}, session })
      assert.ok(typeof denial === 'string' && denial.startsWith('TOOL_SANDBOX_DENIED'), '子专家同样拒定时创建')
      assert.equal(chainGuard(chain, { name: 'run_scenario', args: {}, session }), undefined, '子专家本体工具照常')
    }
  } finally {
    chain.dispose()
  }
})

test('R3-5 preset 读取异常：已知受控身份不丢失（不退化为标准会话）', () => {
  let calls = 0
  const chain = setupChain({
    presetForSession: (session) => {
      calls++
      if (calls > 1) throw new Error('preset service exploded')
      return session === SESSION ? 'onto-aml' : null
    },
  })
  try {
    // 首次解析成功（缓存身份）；之后服务抛错 → 仍按 onto-aml 收口
    const first = chainGuard(chain, { name: 'schedule_create', args: {}, session: SESSION })
    assert.ok(typeof first === 'string' && first.startsWith('TOOL_SANDBOX_DENIED'))
    const second = chainGuard(chain, { name: 'bash', args: {}, session: SESSION })
    assert.ok(
      typeof second === 'string' && second.startsWith('TOOL_SANDBOX_DENIED'),
      `preset 服务异常不得放行受控专家: ${String(second)}`,
    )
  } finally {
    chain.dispose()
  }
  // 纯函数面：服务异常回退缓存；未确认身份 fail-closed（未知身份不漏拦，
  // 不把「无 preset 标准会话」边界偷偷扩大给身份不可确认的会话）
  const session = { id: 's1' }
  let boom = false
  const resolve = createPresetResolver(() => {
    if (boom) throw new Error('boom')
    return { presetForSession: (s) => (s === session ? 'onto-aml' : null) }
  })
  assert.equal(resolve({ session }), 'onto-aml')
  boom = true
  assert.equal(resolve({ session }), 'onto-aml', '缓存命中照常收口')
  assert.equal(resolve({ session: { id: 's2' } }), UNRESOLVED_PRESET, '身份不可确认 → fail-closed 哨兵（不误当标准会话）')
  // 已确认标准/无 preset 会话照旧不受沙箱约束（标准会话边界不被偷偷扩大/误伤）
  assert.equal(toolSandboxDecision('bash', null), undefined)
  assert.equal(toolSandboxDecision('bash', 'standard'), undefined)
  // 未知身份：受控业务/危险/未登记能力拒；只读/交互放行
  assert.match(toolSandboxDecision('run_scenario', UNRESOLVED_PRESET) ?? '', /^TOOL_SANDBOX_DENIED/)
  assert.match(toolSandboxDecision('bash', UNRESOLVED_PRESET) ?? '', /^TOOL_SANDBOX_DENIED/)
  assert.match(toolSandboxDecision('frobnicate', UNRESOLVED_PRESET) ?? '', /^TOOL_SANDBOX_DENIED/)
  assert.equal(toolSandboxDecision('read', UNRESOLVED_PRESET), undefined, '只读放行')
  assert.equal(toolSandboxDecision('ask_user_question', UNRESOLVED_PRESET), undefined, '人审交互放行')
})

/* ── M0-A 反例1（专家身份 receiver 丢失）────────────────────────────────
 * 宿主 AgentPresetRegistry.presetForSession 是依赖 this 的原型方法。
 * 裸取方法后调用丢 receiver → 解析抛错被吞 → onto 专家误判「无 preset」→ pwsh 放行。
 * 本反例用真实宿主方法形态（非箭头函数替身）经 apply()+guard 全链验证。
 */
test('反例1（M0-A）：真实宿主原型方法保留 receiver——onto 专家不得退化为无 preset', () => {
  class FakePresetRegistry {
    #map
    constructor(map) {
      this.#map = map
    }

    // 与 harness AgentPresetRegistry.presetForSession 同构：原型方法 + 依赖 this
    presetForSession(session) {
      return this.#map.get(session) ?? null
    }
  }
  const registry = new FakePresetRegistry(new Map([[SESSION, 'onto-aml']]))
  const chain = setupChain()
  chain.services.set('agentPresets', registry) // Cordis 读取路径：ctx[Context.root].get('agentPresets') 返回服务实例
  try {
    const denial = chainGuard(chain, { name: 'pwsh', args: {}, session: SESSION })
    assert.ok(
      typeof denial === 'string' && denial.startsWith('TOOL_SANDBOX_DENIED'),
      `真实宿主方法解析出的 onto-aml 专家必须拒 pwsh（丢 receiver 会退化为无 preset）: ${String(denial)}`,
    )
    assert.equal(chainGuard(chain, { name: 'read', args: {}, session: SESSION }), undefined, '只读照常')
  } finally {
    chain.dispose()
  }
})

test('反例1b（M0-A）：服务临时缺席——已知受控身份不退化为标准会话', () => {
  const chain = setupChain({
    presetForSession: (session) => (session === SESSION ? 'onto-aml' : null),
  })
  try {
    const first = chainGuard(chain, { name: 'bash', args: {}, session: SESSION })
    assert.ok(typeof first === 'string' && first.startsWith('TOOL_SANDBOX_DENIED'))
    chain.services.delete('agentPresets') // 临时缺席（可晚注册）
    const second = chainGuard(chain, { name: 'pwsh', args: {}, session: SESSION })
    assert.ok(
      typeof second === 'string' && second.startsWith('TOOL_SANDBOX_DENIED'),
      `服务缺席不得把已知受控专家退化为标准会话: ${String(second)}`,
    )
  } finally {
    chain.dispose()
  }
})

test('R3-6 沙箱拒绝语引导受控替代路径（不静默、不说半截话）', () => {
  const denial = toolSandboxDecision('schedule_update', 'onto-med')
  assert.ok(denial.includes('apply_draft') && denial.includes('run_scenario'), '拒绝语指明受控出口')
  assert.ok(denial.includes('标准会话'), '拒绝语给出放行通道')
  const unknown = toolSandboxDecision('frobnicate', 'onto-med')
  assert.ok(unknown.includes('fail-closed'), '未登记能力显式说明 fail-closed')
})

/* ── R4 动作契约闭合（锚点/引用/载荷） ─────────────────────────────── */

const BEHAVIORS = [{ id: 'BHV-AML-TRANSFER', anchor: 'OBJ-AML-ACCOUNT' }]

test('R4-1 锚点类型闭合：已收权但错误锚点类型拒绝（不弹批准卡、连接器零调用）', () => {
  assert.throws(
    () => validateActionIntent(BEHAVIORS, {
      behaviorId: 'BHV-AML-TRANSFER',
      objectRef: 'OBJ-AML-CUSTOMER:CUST-001', // 已收权类型，但不是该行为的锚点
      payload: { amount: 1 },
    }),
    (e) => e.code === 'INVALID_ARGS' && /锚点/.test(e.message),
  )
  assert.throws(
    () => validateActionIntent(BEHAVIORS, {
      behaviorId: 'BHV-NOPE',
      objectRef: 'OBJ-AML-ACCOUNT:ACCT-001',
      payload: {},
    }),
    (e) => e.code === 'INVALID_ARGS' && /O2 闭合/.test(e.message),
  )
})

test('R4-2 完整实例引用：裸类型 / 空实例段 / 歧义 / 伪造形态均有明确结果', () => {
  const bad = [
    'OBJ-AML-ACCOUNT', // 裸类型
    'OBJ-AML-ACCOUNT:', // 空实例段
    'OBJ-AML-ACCOUNT:a:b', // 歧义引用
    ':x', // 空类型段
    'obj-aml-account:x', // 伪造（大小写伪托）
    'OBJ-AML-ACCOUNT :x', // 伪造（空白）
  ]
  for (const objectRef of bad) {
    assert.equal(parseObjectRef(objectRef), null, `${objectRef} 不是完整实例引用`)
    assert.throws(
      () => validateActionIntent(BEHAVIORS, { behaviorId: 'BHV-AML-TRANSFER', objectRef, payload: {} }),
      (e) => e.code === 'INVALID_ARGS' && /完整实例引用/.test(e.message),
      `${objectRef} 应拒绝`,
    )
  }
  assert.deepEqual(parseObjectRef('OBJ-AML-ACCOUNT:ACCT-001'), { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' })
})

test('R4-3 正确锚点但未收权：拒绝且不执行（对象授权独立闸）', () => {
  const contracts = readToolContracts(join(AML_SRC))
  // 正确锚点形态，但收权清单为空 → OBJECT_NOT_GRANTED（deny-by-default）
  assert.equal(checkGrant([], 'OBJ-AML-ACCOUNT:ACCT-001'), 'OBJECT_NOT_GRANTED: OBJ-AML-ACCOUNT:ACCT-001')
  const denial = grantGuardDecision(
    'execute_behavior_action',
    { name: 'aml-analysis', version: '1.0.0', objectRef: 'OBJ-AML-ACCOUNT:ACCT-001' },
    () => [],
  )
  assert.match(String(denial), /OBJECT_NOT_GRANTED/)
  // 已收权对照
  assert.equal(checkGrant(contracts, 'OBJ-AML-ACCOUNT:ACCT-001'), undefined)
})

test('R4-4 载荷显式 schema：类型错误 / 深度 / 原型键 / 未授权对象引用拒绝', () => {
  const ok = { behaviorId: 'BHV-AML-TRANSFER', objectRef: 'OBJ-AML-ACCOUNT:ACCT-001', payload: { amount: 1, note: 'a', nested: { a: [1, 2] } } }
  validateActionIntent(BEHAVIORS, ok)
  assert.throws(
    () => validateActionIntent(BEHAVIORS, { ...ok, payload: [1, 2] }),
    (e) => e.code === 'INVALID_ARGS',
    'payload 非对象',
  )
  assert.throws(
    () => validateActionIntent(BEHAVIORS, { ...ok, payload: { n: Number.NaN } }),
    (e) => e.code === 'INVALID_ARGS' && /有限值/.test(e.message),
  )
  let deep = 1
  for (let i = 0; i < 6; i++) deep = { d: deep }
  assert.throws(
    () => validateActionIntent(BEHAVIORS, { ...ok, payload: deep }),
    (e) => e.code === 'INVALID_ARGS' && /嵌套过深/.test(e.message),
  )
  assert.throws(
    () => validateActionIntent(BEHAVIORS, { ...ok, payload: JSON.parse('{"__proto__": {"x": 1}}') }),
    (e) => e.code === 'INVALID_ARGS',
  )
  // 额外业务对象引用：未收权拒绝（不能只检查顶层锚点）
  assert.throws(
    () =>
      validateActionIntent(BEHAVIORS, { ...ok, payload: { related: 'OBJ-NOPE:inst' } }, { isGranted: () => false }),
    (e) => e.code === 'OBJECT_NOT_GRANTED' && /OBJ-NOPE:inst/.test(e.message),
  )
  validateActionIntent(BEHAVIORS, { ...ok, payload: { related: 'OBJ-AML-CUSTOMER:C1' } }, { isGranted: () => true })
})

test('R4-5 执行链：合法动作正常批准、执行、留痕；错误锚点在批准卡前拒绝', async () => {
  const chain = setupChain({
    presetForSession: (session) => (session === SESSION ? 'onto-aml' : null),
  })
  // M1-C 六元组防线生效（注入合法身份 + 数据面实例）：act 无身份一律拒——夹具按新口径种 RunRecord
  businessPolicy.setIdentityProvider(() => CHAIN_IDENTITY)
  seedChainRun(chain, 'run-chain0001', ['OBJ-AML-ACCOUNT:ACCT-001'])
  let connectorCalls = 0
  registerActionConnector({
    async execute() {
      connectorCalls++
      return { externalRef: 'ext-chain-1' }
    },
    async compensate() {},
  }, { id: 'chain-mock', env: 'test', kind: 'simulated' })
  try {
    const tool = chain.tools.get('execute_behavior_action')
    assert.ok(tool, 'execute_behavior_action 须经真实注册面在场')
    // P0-1 提案强绑定：schema 必填 + 执行经服务端提案（提案即绑定 chain-mock 连接器）
    // P0-3 审批后再核：决定快照/规则指纹须与 RunRecord 台账一致——按已种子运行取真实值
    const chainStore = actionStoreFor(join(chain.root, 'dsh-onto', 'workspace'))
    const chainRun = loadRunRecord(join(chain.root, 'dsh-onto', 'workspace'), 'run-chain0001')
    const dec = chainStore.createDecision({
      runId: 'run-chain0001',
      candidateIds: ['CAND-001'],
      snapshotDigest: chainRun.datasetDigest,
      ruleFingerprint: 'aml-analysis@1.0.0',
      reviewer: 'host:chain',
      decision: 'approved',
    })
    const intent = {
      behaviorId: 'BHV-AML-TRANSFER',
      objectRef: 'OBJ-AML-ACCOUNT:ACCT-001',
      payload: { amount: 1 },
    }
    const proposal = chainStore.createProposal({
      decisionId: dec.decisionId,
      runId: 'run-chain0001',
      candidateId: 'CAND-001',
      behaviorId: intent.behaviorId,
      objectRef: intent.objectRef,
      payload: intent.payload,
      intentDigest: digestAction(intent),
      connectorId: 'chain-mock',
      connectorEnv: 'test',
      connectorKind: 'simulated',
    })
    const args = {
      name: 'aml-analysis',
      version: '1.0.0',
      behaviorId: 'BHV-AML-TRANSFER',
      objectRef: 'OBJ-AML-ACCOUNT:ACCT-001',
      payload: { amount: 1 },
      proposalId: proposal.proposalId,
      humanApproved: true,
    }
    // 1) 错误锚点（已收权类型）：guard 放行（收权在清单内），工具体在批准卡前拒绝
    const wrongAnchor = { ...args, objectRef: 'OBJ-AML-CUSTOMER:CUST-001' }
    assert.equal(chainGuard(chain, { name: 'execute_behavior_action', args: wrongAnchor, session: SESSION }), undefined)
    await assert.rejects(
      () => tool.execute(wrongAnchor, { agent: { session: SESSION }, callId: 'c1' }),
      (e) => /锚点/.test(e.message),
    )
    assert.equal(chain.approvalCount(), 0, '错误锚点不得弹批准卡')
    assert.equal(connectorCalls, 0, '连接器调用数为零')

    // 2) 未收权对象：guard 直接拒（不进工具体）
    const ungranted = { ...args, objectRef: 'OBJ-NOPE:x' }
    const denial = chainGuard(chain, { name: 'execute_behavior_action', args: ungranted, session: SESSION })
    assert.match(String(denial), /OBJECT_NOT_GRANTED/)
    assert.equal(connectorCalls, 0)

    // 3) 合法动作：批准 → 执行 → 留痕（经提案链）
    assert.equal(chainGuard(chain, { name: 'execute_behavior_action', args, session: SESSION }), undefined)
    const out = await tool.execute(args, { agent: { session: SESSION }, callId: 'c2' })
    const text = JSON.stringify(out)
    assert.ok(text.includes('ext-chain-1'), `执行回执须上墙: ${text}`)
    assert.equal(chain.approvalCount(), 1, '合法动作弹一次批准卡')
    assert.equal(connectorCalls, 1)
  } finally {
    businessPolicy.setIdentityProvider(null)
    registerActionConnector(null)
    chain.dispose()
  }
})


/* ── M1-B 正式取数通道 × run_scenario（同一入口策略，真实注册链） ────────── */

test('B2-7 run_scenario sourceId 通道：服务端取数 + dataStatus；与 dataset 内联互斥', async () => {
  const chain = setupChain()
  // M1-C 六元组防线生效：formal read 无身份一律拒——注入合法身份（防线生效证据）
  businessPolicy.setIdentityProvider(() => CHAIN_IDENTITY)
  const { registerDataSourceForTest, clearDataSourcesForTest } = await import('../dist/data-sources.js')
  const example = JSON.parse(readFileSync(join(REPO, 'examples', 'aml-run.json'), 'utf8'))
  let fetchCalls = 0
  registerDataSourceForTest('SRC-AML-1', {
    version: 'mock-1.0',
    nature: 'simulated',
    async fetch() {
      fetchCalls++
      return {
        dataset: example,
        complete: true,
        businessWindow: { from: '2026-11-01T00:00:00Z', to: new Date(Date.now() - 3600_000).toISOString() },
      }
    },
  })
  try {
    const tool = chain.tools.get('run_scenario')
    assert.ok(tool, 'run_scenario 须经真实注册面在场')
    const base = { name: 'aml-analysis', version: '1.0.0', scenarioId: 'SCN-AML-FIND-CLUES' }
    // 正式通道：sourceId 取数 → 运行 → dataStatus 回填。
    // aml 示例特征为调用方预置值（无事实依据）→ formal 严格口径 = insufficient（待补数，
    // 「缺特征 0 分」不得当低风险处置——正是 M1-B 要的可信语义）
    const out = await tool.execute(
      { ...base, sourceId: 'SRC-AML-1', analysisMode: 'formal', query: { objectTypes: ['OBJ-AML-ACCOUNT'] } },
      { agent: { session: SESSION }, callId: 'b2a' },
    )
    assert.equal(fetchCalls, 1, '经服务端连接器取数')
    assert.equal(out.dataStatus, 'insufficient', 'formal + 特征缺依据 → insufficient: ' + out.dataStatus)
    assert.ok(out.candidates.every((c) => c.pendingVerification === true), 'formal 缺依据逐候选待补数')
    assert.equal(out.contractStatus, 'conformant')
    assert.equal(out.dataTrust.provenance, 'connector')
    // P0-2：实际生效的分析模式随 RunRecord 落库（可处置门/模式门判据）
    assert.equal(
      loadRunRecord(join(chain.root, 'dsh-onto', 'workspace'), out.runId).analysisMode,
      'formal',
      'formal 生效模式须落库',
    )
    // 探索通道同数据 → conditional（来源可信但特征缺依据 = 条件性分数）
    const explored = await tool.execute(
      { ...base, sourceId: 'SRC-AML-1' },
      { agent: { session: SESSION }, callId: 'b2a2' },
    )
    assert.equal(explored.dataStatus, 'conditional', 'explore + 部分缺口 → conditional: ' + explored.dataStatus)
    assert.equal(
      loadRunRecord(join(chain.root, 'dsh-onto', 'workspace'), explored.runId).analysisMode,
      'explore',
      'explore 生效模式须落库（P0-2）',
    )
    assert.equal(fetchCalls, 2)
    // 三通道互斥：sourceId + dataset 同给拒绝
    await assert.rejects(
      () => tool.execute({ ...base, sourceId: 'SRC-AML-1', dataset: example }, { agent: { session: SESSION }, callId: 'b2b' }),
      (e) => /互斥/.test(e.message),
    )
    // 未登记源拒绝
    await assert.rejects(
      () => tool.execute({ ...base, sourceId: 'SRC-NOPE' }, { agent: { session: SESSION }, callId: 'b2c' }),
      (e) => /未登记/.test(e.message),
    )
  } finally {
    businessPolicy.setIdentityProvider(null)
    clearDataSourcesForTest()
    chain.dispose()
  }
})

/* ── D 包：record_review_decision 与 RunRecord 台账核对 + 复核人口径（item 7） ── */

test('D-7 record_review_decision：runId/snapshotDigest/ruleFingerprint 台账核对，不匹配拒绝；reviewer=宿主用户 id', async () => {
  const chain = setupChain({
    presetForSession: (session) => (session === SESSION ? 'onto-aml' : null),
  })
  // 注入合法身份（宿主用户 id → reviewer 绑定；这是防线生效前提）
  businessPolicy.setIdentityProvider(() => ({
    userId: 'u-host-1',
    tenant: 'tenant-a',
    roles: ['analyst'],
    dataScope: { objectTypes: ['OBJ-AML-ACCOUNT', 'OBJ-AML-CUSTOMER'] },
  }))
  try {
    // 种 RunRecord（数据面/规则面锚点）：ws.root = <chain.root>/dsh-onto/workspace
    const wsRoot = join(chain.root, 'dsh-onto', 'workspace')
    const result = {
      scenarioId: 'SCN-AML-FIND-CLUES',
      runId: 'run-dec00001',
      startedAt: '2026-01-01T00:00:00.000Z',
      candidates: [],
      excluded: [],
      humanReviewRequired: true,
      reviewGate: { threshold: 60, required: true, requireReviewFor: [] },
      ruleHitLog: [{ ruleId: 'RULE-AML-01', candidateId: 'CAND-001', score: 10, ts: '2026-01-01T00:00:01.000Z' }],
      audit: { checks: [], forbiddenPhraseHits: [], passed: true },
    }
    const rec = buildRunRecord({
      package: { name: 'aml-analysis', version: '1.0.0' },
      dataset: { objects: [], relations: [], candidates: [] },
      result,
      redlines: [],
    })
    saveRunRecord(wsRoot, rec)
    const tool = chain.tools.get('record_review_decision')
    assert.ok(tool, 'record_review_decision 须经真实注册面在场')
    const okArgs = {
      runId: 'run-dec00001',
      candidateIds: ['CAND-001'],
      snapshotDigest: rec.datasetDigest,
      ruleFingerprint: 'aml-analysis@1.0.0',
      decision: 'approved',
      humanApproved: true,
    }
    // 1) 不存在的 runId → 拒（旧口径自报可立决定）
    await assert.rejects(
      () => tool.execute({ ...okArgs, runId: 'run-nope' }, { agent: { session: SESSION }, callId: 'd7a' }),
      (e) => e.code === 'REVIEW_RUN_NOT_FOUND',
    )
    // 2) snapshotDigest 与运行数据面不符 → 拒
    await assert.rejects(
      () => tool.execute({ ...okArgs, snapshotDigest: 'deadbeef1234' }, { agent: { session: SESSION }, callId: 'd7b' }),
      (e) => e.code === 'REVIEW_SNAPSHOT_MISMATCH',
    )
    // 3) ruleFingerprint 与运行规则面不符 → 拒
    await assert.rejects(
      () => tool.execute({ ...okArgs, ruleFingerprint: 'other@9.9.9' }, { agent: { session: SESSION }, callId: 'd7c' }),
      (e) => e.code === 'REVIEW_RULE_MISMATCH',
    )
    // 4) 合法三元组 → 立决定；reviewer = 宿主用户 id（不是批准摘要 12 位）
    const out = await tool.execute(okArgs, { agent: { session: SESSION }, callId: 'd7d' })
    assert.equal(out.reviewer, 'host:u-host-1', 'reviewer 绑定宿主用户 id（不拿批准摘要冒充）')
    assert.equal(out.decision, 'approved')
    const dec = actionStoreFor(wsRoot).getDecision(out.decisionId)
    assert.equal(dec.reviewer, 'host:u-host-1')
    assert.equal(dec.runId, 'run-dec00001')
    // 缺口3回归：工具面复核决定与 wire 同源桥接经验卡（认定回执进 outcomeReason）
    assert.ok(out.experience, '复核决定落库须附经验桥接回执')
    assert.equal(out.experience.skipped, undefined, `桥接不应 skipped: ${JSON.stringify(out.experience)}`)
    assert.equal(out.experience.runId, 'run-dec00001')
    const note = loadExperienceNote(wsRoot, 'run-dec00001')
    assert.ok(note.outcomeReason.includes('复核决定 approved'), '认定回执须追加进 outcomeReason')
    assert.equal(note.reviewedBy, 'host:u-host-1', '经验卡定性留痕绑定决定复核人')
    // 5) 复核人身份不可确认 → fail-closed 拒（不落决定）
    businessPolicy.setIdentityProvider(null)
    await assert.rejects(
      () => tool.execute({ ...okArgs, runId: 'run-dec00001' }, { agent: { session: SESSION }, callId: 'd7e' }),
      (e) => e.code === 'REVIEWER_UNCONFIRMED',
    )
  } finally {
    businessPolicy.setIdentityProvider(null)
    chain.dispose()
  }
})

/* ── P0-2 动作可处置门（工具面）：REVIEW_NOT_DISPOSABLE / PROPOSAL_NOT_DISPOSABLE + 模式门 ── */

/** 造带可处置判据的 RunRecord（dataStatus/contractStatus/analysisMode 按 P0-2 语义注入）。 */
function seedDisposableRun(chain, runId, resultOverrides = {}, recordOpts = {}) {
  const wsRoot = join(chain.root, 'dsh-onto', 'workspace')
  const result = {
    scenarioId: 'SCN-AML-FIND-CLUES',
    runId,
    startedAt: '2026-01-01T00:00:00.000Z',
    candidates: [
      {
        candidateId: 'CAND-001',
        objectRef: 'OBJ-AML-ACCOUNT:ACCT-001',
        riskScore: 0.9,
        hitRuleIds: ['RULE-AML-01'],
        evidenceChains: [{ ruleId: 'RULE-AML-01', score: 0.9, evidence: 'e' }],
        narrative: [],
        pendingChecks: [],
        pendingVerification: false,
      },
    ],
    excluded: [],
    humanReviewRequired: true,
    reviewGate: { threshold: 0.5, required: true, requireReviewFor: ['high'] },
    ruleHitLog: [{ ruleId: 'RULE-AML-01', candidateId: 'CAND-001', score: 0.9, ts: '2026-01-01T00:00:01.000Z' }],
    audit: { checks: [], forbiddenPhraseHits: [], passed: true },
    ...resultOverrides,
  }
  const rec = buildRunRecord({
    package: { name: 'aml-analysis', version: '1.0.0' },
    dataset: { objects: [], relations: [], candidates: [] },
    result,
    redlines: [],
    ...recordOpts,
  })
  saveRunRecord(wsRoot, rec)
  return rec
}

function proposalArgs(dec, run) {
  return {
    decisionId: dec.decisionId,
    runId: run.runId,
    candidateId: 'CAND-001',
    name: 'aml-analysis',
    version: '1.0.0',
    behaviorId: 'BHV-AML-TRANSFER',
    objectRef: 'OBJ-AML-ACCOUNT:ACCT-001',
    payload: { amount: 1 },
    humanApproved: true,
  }
}

test('P0-2 可处置门（工具面）：insufficient 运行批准 → REVIEW_NOT_DISPOSABLE（零写入、不弹卡）；旧批准立提案 → PROPOSAL_NOT_DISPOSABLE', async () => {
  const chain = setupChain({
    presetForSession: (session) => (session === SESSION ? 'onto-aml' : null),
  })
  businessPolicy.setIdentityProvider(() => CHAIN_IDENTITY)
  try {
    const wsRoot = join(chain.root, 'dsh-onto', 'workspace')
    const store = actionStoreFor(wsRoot)
    const rec = seedDisposableRun(chain, 'run-p2insuff01', { dataStatus: 'insufficient' })
    const decBefore = store.listDecisions().length
    const propBefore = store.listProposals().length

    const reviewTool = chain.tools.get('record_review_decision')
    await assert.rejects(
      () =>
        reviewTool.execute(
          {
            runId: rec.runId,
            candidateIds: ['CAND-001'],
            snapshotDigest: rec.datasetDigest,
            ruleFingerprint: 'aml-analysis@1.0.0',
            decision: 'approved',
            humanApproved: true,
          },
          { agent: { session: SESSION }, callId: 'p2a' },
        ),
      (e) => e.code === 'REVIEW_NOT_DISPOSABLE',
    )
    assert.equal(store.listDecisions().length, decBefore, '不可处置批准零写入')
    assert.equal(chain.approvalCount(), 0, '可处置门先于批准卡——不弹卡')

    // 旧批准（绕过 validateReviewDecision 直接构造）→ 立提案同门拒
    const dec = store.createDecision({
      runId: rec.runId,
      candidateIds: ['CAND-001'],
      snapshotDigest: 'snap-legacy',
      ruleFingerprint: 'rule-legacy',
      reviewer: 'host:legacy',
      decision: 'approved',
    })
    const propTool = chain.tools.get('create_action_proposal')
    await assert.rejects(
      () => propTool.execute(proposalArgs(dec, rec), { agent: { session: SESSION }, callId: 'p2b' }),
      (e) => e.code === 'PROPOSAL_NOT_DISPOSABLE',
    )
    assert.equal(store.listProposals().length, propBefore, '不可处置立提案零写入')

    // 契约未通过同口径
    const rec2 = seedDisposableRun(chain, 'run-p2nonconf1', { contractStatus: 'non-conformant' })
    const dec2 = store.createDecision({
      runId: rec2.runId,
      candidateIds: ['CAND-001'],
      snapshotDigest: 'snap-nc',
      ruleFingerprint: 'rule-nc',
      reviewer: 'host:legacy',
      decision: 'approved',
    })
    await assert.rejects(
      () => propTool.execute(proposalArgs(dec2, rec2), { agent: { session: SESSION }, callId: 'p2c' }),
      (e) => e.code === 'PROPOSAL_NOT_DISPOSABLE',
    )
    assert.equal(store.listProposals().length, propBefore, '契约未通过立提案零写入')
  } finally {
    businessPolicy.setIdentityProvider(null)
    chain.dispose()
  }
})

test('P0-2 模式门（工具面）：formal 连接器仅限 formal 分析运行；explore/缺记录只放行 simulated/dryrun', async () => {
  const chain = setupChain({
    presetForSession: (session) => (session === SESSION ? 'onto-aml' : null),
  })
  businessPolicy.setIdentityProvider(() => CHAIN_IDENTITY)
  let external = 0
  const fake = {
    async execute() {
      external++
      return { externalRef: 'x' }
    },
    async compensate() {},
  }
  try {
    const wsRoot = join(chain.root, 'dsh-onto', 'workspace')
    const store = actionStoreFor(wsRoot)
    const recExplore = seedDisposableRun(chain, 'run-p2explore1', {}, {})
    const recFormal = seedDisposableRun(chain, 'run-p2formal01', { dataStatus: 'verified' }, { analysisMode: 'formal' })
    const decExplore = store.createDecision({
      runId: recExplore.runId, candidateIds: ['CAND-001'],
      snapshotDigest: 's1', ruleFingerprint: 'r1', reviewer: 'host:t', decision: 'approved',
    })
    const decFormal = store.createDecision({
      runId: recFormal.runId, candidateIds: ['CAND-001'],
      snapshotDigest: 's2', ruleFingerprint: 'r2', reviewer: 'host:t', decision: 'approved',
    })
    const propTool = chain.tools.get('create_action_proposal')

    // formal 连接器 + 旧记录（缺 analysisMode）→ fail-closed 拒
    registerActionConnector(fake, { id: 'formal-chain', env: 'prod', kind: 'formal' })
    await assert.rejects(
      () => propTool.execute(proposalArgs(decExplore, recExplore), { agent: { session: SESSION }, callId: 'p2m1' }),
      (e) => e.code === 'PROPOSAL_NOT_DISPOSABLE',
    )
    // formal 连接器 + conditional（探索条件性分数）→ 拒
    const recCond = seedDisposableRun(chain, 'run-p2cond0001', { dataStatus: 'conditional' }, { analysisMode: 'explore' })
    const decCond = store.createDecision({
      runId: recCond.runId, candidateIds: ['CAND-001'],
      snapshotDigest: 's3', ruleFingerprint: 'r3', reviewer: 'host:t', decision: 'approved',
    })
    await assert.rejects(
      () => propTool.execute(proposalArgs(decCond, recCond), { agent: { session: SESSION }, callId: 'p2m2' }),
      (e) => e.code === 'PROPOSAL_NOT_DISPOSABLE',
    )
    // formal 连接器 + formal 分析运行 → 放行
    const outFormal = await propTool.execute(
      proposalArgs(decFormal, recFormal), { agent: { session: SESSION }, callId: 'p2m3' },
    )
    assert.match(outFormal.proposalId, /^PROP-/, 'formal 模式 + formal 连接器放行')

    // simulated 连接器 + explore 运行 → 放行（既有口径不收紧）
    registerActionConnector(fake, { id: 'sim-chain', env: 'test', kind: 'simulated' })
    const outSim = await propTool.execute(
      proposalArgs(decExplore, recExplore), { agent: { session: SESSION }, callId: 'p2m4' },
    )
    assert.match(outSim.proposalId, /^PROP-/, 'explore + simulated 放行')
    assert.equal(external, 0, '提案面零外部效应')
  } finally {
    registerActionConnector(null)
    businessPolicy.setIdentityProvider(null)
    chain.dispose()
  }
})

/* ── M1-C 六元组行为测试（经工具层：三查/角色/dataScope/身份 null 口径） ── */

test('C6-1 三查各拒一次 + 角色不足 + dataScope 越界（经工具层，防线生效证据）', async () => {
  const chain = setupChain({
    presetForSession: (session) => (session === SESSION ? 'onto-aml' : null),
  })
  seedChainRun(chain, 'run-auth00001', ['OBJ-AML-ACCOUNT:ACCT-001'])
  try {
    const run = chain.tools.get('run_scenario')
    const act = chain.tools.get('execute_behavior_action')
    const baseRun = { name: 'aml-analysis', version: '1.0.0', scenarioId: 'SCN-AML-FIND-CLUES' }
    const actArgs = {
      name: 'aml-analysis',
      version: '1.0.0',
      behaviorId: 'BHV-AML-TRANSFER',
      objectRef: 'OBJ-AML-ACCOUNT:ACCT-001',
      payload: { amount: 1 },
      // P0-1：schema 必填；本组断言全部止于收权/三查（批准卡与执行器之前），提案不被消费
      proposalId: 'PROP-auth-fixture',
      humanApproved: true,
    }
    businessPolicy.setIdentityProvider(() => CHAIN_IDENTITY)
    // 检查一（类型存在）：dataset 对象类型不在包对象表 → 拒
    await assert.rejects(
      () => run.execute(
        { ...baseRun, dataset: { objects: [{ id: 'X1', type: 'OBJ-GHOST', attrs: {} }], relations: [], candidates: [] } },
        { agent: { session: SESSION }, callId: 'c6a' },
      ),
      (e) => e.code === 'OBJECT_NOT_GRANTED' && /类型不存在/.test(e.message),
    )
    // 检查二（实例存在）：目标实例不在数据面（运行台账候选）→ 拒
    await assert.rejects(
      () => act.execute({ ...actArgs, objectRef: 'OBJ-AML-ACCOUNT:GHOST-1' }, { agent: { session: SESSION }, callId: 'c6b' }),
      (e) => e.code === 'OBJECT_NOT_GRANTED' && /实例不存在/.test(e.message),
    )
    // 检查三（有权操作）：act 需 analyst，viewer 拒
    businessPolicy.setIdentityProvider(() => ({ ...CHAIN_IDENTITY, roles: ['viewer'] }))
    await assert.rejects(
      () => act.execute(actArgs, { agent: { session: SESSION }, callId: 'c6c' }),
      (e) => e.code === 'OBJECT_NOT_GRANTED' && /需要角色/.test(e.message),
    )
    // dataScope 越界：目标类型不在数据范围 → 拒
    businessPolicy.setIdentityProvider(() => ({ ...CHAIN_IDENTITY, dataScope: { objectTypes: ['OBJ-AML-TXN'] } }))
    await assert.rejects(
      () => act.execute(actArgs, { agent: { session: SESSION }, callId: 'c6d' }),
      (e) => e.code === 'OBJECT_NOT_GRANTED' && /不在数据范围/.test(e.message),
    )
  } finally {
    businessPolicy.setIdentityProvider(null)
    chain.dispose()
  }
})

test('C6-2 身份不可解析口径：act 拒、explore read 放行、formal read 拒', async () => {
  const chain = setupChain({
    presetForSession: (session) => (session === SESSION ? 'onto-aml' : null),
  })
  seedChainRun(chain, 'run-auth00002', ['OBJ-AML-ACCOUNT:ACCT-001'])
  const example = JSON.parse(readFileSync(join(REPO, 'examples', 'aml-run.json'), 'utf8'))
  try {
    businessPolicy.setIdentityProvider(null) // 身份不可解析（可信宿主/认证服务缺席）
    const run = chain.tools.get('run_scenario')
    const act = chain.tools.get('execute_behavior_action')
    const baseRun = { name: 'aml-analysis', version: '1.0.0', scenarioId: 'SCN-AML-FIND-CLUES' }
    // act 一律拒（正式模式保持关闭）
    await assert.rejects(
      () => act.execute({
        name: 'aml-analysis',
        version: '1.0.0',
        behaviorId: 'BHV-AML-TRANSFER',
        objectRef: 'OBJ-AML-ACCOUNT:ACCT-001',
        payload: { amount: 1 },
        proposalId: 'PROP-auth-fixture',
        humanApproved: true,
      }, { agent: { session: SESSION }, callId: 'c6e' }),
      (e) => e.code === 'OBJECT_NOT_GRANTED' && /身份不可确认/.test(e.message),
    )
    // explore read 放行（结果已有未核验降级轴）
    const out = await run.execute({ ...baseRun, dataset: example }, { agent: { session: SESSION }, callId: 'c6f' })
    assert.ok(out.candidates, 'explore read 无身份放行（未核验降级轴）')
    // formal read 拒（正式模式保持关闭）
    await assert.rejects(
      () => run.execute({ ...baseRun, dataset: example, analysisMode: 'formal' }, { agent: { session: SESSION }, callId: 'c6g' }),
      (e) => e.code === 'OBJECT_NOT_GRANTED' && /身份不可确认/.test(e.message),
    )
  } finally {
    businessPolicy.setIdentityProvider(null)
    chain.dispose()
  }
})

test('P0-3 审批后再核（工具面）：批准卡返回后运行台账被改 → DISPATCH_RECHECK_FAILED（零外部效应、台账留拒绝码）', async () => {
  let chainRef
  const chain = setupChain({
    presetForSession: (session) => (session === SESSION ? 'onto-aml' : null),
    onApproval: () => {
      // 批准等待窗口内篡改 RunRecord 台账（改数据快照摘要）——批准返回后 reverify 须拦
      const file = join(chainRef.root, 'dsh-onto', 'workspace', 'runs', 'run-p3tool001.json')
      const rec = JSON.parse(readFileSync(file, 'utf8'))
      rec.datasetDigest = 'tampered-during-approval'
      writeFileSync(file, JSON.stringify(rec, null, 2), 'utf8')
    },
  })
  chainRef = chain
  businessPolicy.setIdentityProvider(() => CHAIN_IDENTITY)
  let calls = 0
  registerActionConnector({
    async execute() {
      calls++
      return { externalRef: 'ext-should-not-happen' }
    },
    async compensate() {},
  }, { id: 'chain-mock', env: 'test', kind: 'simulated' })
  try {
    const wsRoot = join(chain.root, 'dsh-onto', 'workspace')
    const store = actionStoreFor(wsRoot)
    const rec = seedDisposableRun(chain, 'run-p3tool001', {}, {})
    const dec = store.createDecision({
      runId: rec.runId,
      candidateIds: ['CAND-001'],
      snapshotDigest: rec.datasetDigest,
      ruleFingerprint: 'aml-analysis@1.0.0',
      reviewer: 'host:chain',
      decision: 'approved',
    })
    const proposal = store.createProposal({
      decisionId: dec.decisionId,
      runId: rec.runId,
      candidateId: 'CAND-001',
      behaviorId: 'BHV-AML-TRANSFER',
      objectRef: 'OBJ-AML-ACCOUNT:ACCT-001',
      payload: { amount: 1 },
      intentDigest: digestAction({ behaviorId: 'BHV-AML-TRANSFER', objectRef: 'OBJ-AML-ACCOUNT:ACCT-001', payload: { amount: 1 } }),
      connectorId: 'chain-mock',
      connectorEnv: 'test',
      connectorKind: 'simulated',
    })
    const tool = chain.tools.get('execute_behavior_action')
    await assert.rejects(
      () => tool.execute({
        name: 'aml-analysis', version: '1.0.0', behaviorId: 'BHV-AML-TRANSFER',
        objectRef: 'OBJ-AML-ACCOUNT:ACCT-001', payload: { amount: 1 },
        proposalId: proposal.proposalId, humanApproved: true,
      }, { agent: { session: SESSION }, callId: 'p3tool' }),
      (e) => e.code === 'DISPATCH_RECHECK_FAILED',
    )
    assert.equal(chain.approvalCount(), 1, '批准卡已弹并允许（篡改发生在批准窗口内）')
    assert.equal(calls, 0, '审批后再核失败零外部效应')
    const rows = store.listActions()
    assert.equal(rows.length, 1, '占位如实保留（不静默删除）')
    assert.equal(rows[0].status, 'failed')
    assert.match(rows[0].error ?? '', /DISPATCH_RECHECK_FAILED/)
  } finally {
    registerActionConnector(null)
    businessPolicy.setIdentityProvider(null)
    chain.dispose()
  }
})

test('P1 工具面 reconcile_action 孤儿裁定：无身份 fail-closed；非法 verdict 拒；aborted 留痕；不合资格 ACTION_NOT_ORPHAN', async () => {
  const chain = setupChain({
    presetForSession: (session) => (session === SESSION ? 'onto-aml' : null),
  })
  businessPolicy.setIdentityProvider(() => CHAIN_IDENTITY)
  try {
    const wsRoot = join(chain.root, 'dsh-onto', 'workspace')
    const store = actionStoreFor(wsRoot)
    const identity = { id: 'chain-mock', env: 'test', kind: 'simulated' }
    const INTENT = { behaviorId: 'BHV-AML-TRANSFER', objectRef: 'OBJ-AML-ACCOUNT:ACCT-001', payload: { amount: 1 } }
    const mkOrphan = (actionId, businessKey) =>
      store.claim({
        actionId,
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
      })
    mkOrphan('act-p1tool-old1', 'bk-p1tool-old1')
    mkOrphan('act-p1tool-new1', 'bk-p1tool-new1')
    const db = new DatabaseSync(join(wsRoot, 'actions', 'ledger.db'))
    try {
      db.prepare("update actions set created_at = '2020-01-01T00:00:00.000Z' where business_key = 'bk-p1tool-old1'").run()
    } finally {
      db.close()
    }
    const tool = chain.tools.get('reconcile_action')
    assert.ok(tool, 'reconcile_action 须经真实注册面在场')

    // 无身份：裁定路径身份先行 fail-closed（不可探测）
    businessPolicy.setIdentityProvider(null)
    await assert.rejects(
      () => tool.execute({ actionId: 'act-p1tool-old1', verdict: 'aborted', humanApproved: true }, { agent: { session: SESSION }, callId: 'p1a' }),
      (e) => e.code === 'REVIEWER_UNCONFIRMED',
    )
    businessPolicy.setIdentityProvider(() => CHAIN_IDENTITY)

    // 非法 verdict → INVALID_ARGS（不弹批准卡）
    await assert.rejects(
      () => tool.execute({ actionId: 'act-p1tool-old1', verdict: 'nope', humanApproved: true }, { agent: { session: SESSION }, callId: 'p1b' }),
      (e) => e.code === 'INVALID_ARGS',
    )
    assert.equal(chain.approvalCount(), 0, '非法 verdict 在批准卡之前拒绝')

    // 不合资格（未超阈值）→ 批准卡后拒 ACTION_NOT_ORPHAN
    await assert.rejects(
      () => tool.execute({ actionId: 'act-p1tool-new1', verdict: 'aborted', humanApproved: true }, { agent: { session: SESSION }, callId: 'p1c' }),
      (e) => e.code === 'ACTION_NOT_ORPHAN',
    )
    assert.equal(chain.approvalCount(), 1, '不合资格裁定经批准卡后拒')

    // 合法裁定 aborted：留裁定人（宿主身份）+ 时间 + 裁定标识
    const out = await tool.execute(
      { actionId: 'act-p1tool-old1', verdict: 'aborted', humanApproved: true },
      { agent: { session: SESSION }, callId: 'p1d' },
    )
    assert.equal(out.status, 'aborted')
    assert.equal(out.adjudication, 'aborted')
    assert.equal(out.adjudicatedBy, 'host:u-chain', '裁定人绑定宿主用户身份')
    assert.match(String(out.adjudicatedAt), /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(out.humanReviewRequired, true)
    assert.equal(chain.approvalCount(), 2)
    const row = store.load('bk-p1tool-old1')
    assert.equal(row?.status, 'aborted')
    assert.equal(row?.adjudicatedBy, 'host:u-chain')
    assert.equal(row?.adjudication, 'aborted')

    // 无 verdict 路径兼容：已裁定终态行按既有行为返回「无需对账」note（不误判为孤儿）
    const plain = await tool.execute(
      { actionId: 'act-p1tool-old1', humanApproved: true },
      { agent: { session: SESSION }, callId: 'p1e' },
    )
    assert.equal(plain.status, 'aborted')
    assert.match(String(plain.note ?? ''), /无需对账/)
  } finally {
    registerActionConnector(null)
    businessPolicy.setIdentityProvider(null)
    chain.dispose()
  }
})
