/**
 * 业务动作执行器（可信执行 T4.1 / R1 可靠幂等 / R6 幂等作用域）—— 批准 / 幂等 / 失败补偿闭环。
 *
 * 威胁面（评估结论 §5 + R1/R6 复核）：O2 行为定义描述的业务动作此前只用来筛选
 * 输入行为记录（BEHAVIOR_CALL），从不执行；接入执行闭环后仍存在——
 * - 台账损坏/执行后崩溃/跨会话并发可重复调用连接器（R1）；
 * - 演练与旧执行上下文的台账被新上下文错误重放（R6）。
 *
 * 闭环口径（R1/R6 修订）：
 * - **本体治理**：动作必须是包内声明的 O2BehaviorType（behaviorId 闭合），目标对象过收权清单，
 *   锚点类型与载荷 schema 见 validateActionIntent（R4）；
 * - **批准**：每次执行经宿主系统批准卡；批准上下文摘要绑定包名/版本 + 行为契约指纹 +
 *   对象 + 载荷 + 连接器目标（R6）——上下文变化不得静默沿用旧批准；
 * - **业务幂等键（R6）**：业务操作标识（显式 operationId；缺省=同载荷即同操作）+ 行为/对象/载荷
 *   + 连接器身份与环境。演练（dryrun 环境）与真实环境天然隔离；重复同载荷业务动作 =
 *   新的显式 operationId，而不是绕过旧台账；
 * - **持久意图与互斥（R1）**：批准前原子占位（wx 创建 executing 记录）= 跨会话/跨进程互斥；
 *   连接器调用前持久化已批准意图 + `dispatched` 相位；终态原子替换落盘；
 * - **故障恢复（R1）**：台账读失败/非法 JSON/摘要不符一律 fail-closed（ACTION_LEDGER_CORRUPT），
 *   不得当作「未执行」重跑；重启遇到 `executing` 先查外部回执（connector.queryResult），
 *   有回执恢复原结果、无确定回执进 `unknown`（禁止自动二次执行）；
 *   超时 ≠ 无副作用：效应不明进 `unknown` 对账，不得直接写「无效应失败」；
 * - **失败补偿**：仅在外部回执证明已产生效应（ActionExecuteError 带单号）且可反向时触发
 *   saga 补偿；补偿失败显式留痕（compensationError 可回查）；
 * - **旧台账（R6）**：旧格式记录（无上下文字段）只读保留——同业务操作命中旧台账 fail-closed
 *   （ACTION_LEDGER_LEGACY），不删除、不当作未执行；
 * - **连接器**：`ActionConnector` 是唯一副作用出口；execute 接收完整稳定幂等键（不是 8 位
 *   展示用 actionId）；可选 queryResult 供对账；执行期间固定连接器实例。
 *
 * 设计说明（vs BEHAVIOR_CALL）：场景 pipeline 的 BEHAVIOR_CALL 仍是行为记录物化（分析口径）；
 * 业务动作**不随分析自动触发**——分析可重放、动作有真实副作用，自动触发违反「认定在人工」。
 * @module @dsh-onto/runtime/action-executor
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadRunRecord, type ActionContract, type JsonValue } from '@dsh-onto/core'
import { actionDigest, type ApprovalGrant } from './agent-approval.js'
import { AgentToolError, isRecord } from './agent-policy.js'
import { actionStoreFor, type ActionProposal, type ReviewDecision } from './action-store.js'
import { currentRuntimeContext, runtimeState } from './context.js'
import {
  proposalGateBlockReason,
  ruleFingerprintMatches,
  snapshotDigestMatches,
} from './review-decision.js'

/** 动作意图：行为 ID + 锚点对象 + 载荷（业务动作的最小受治理面）。 */
export interface ActionIntent {
  behaviorId: string
  objectRef: string
  payload: Record<string, JsonValue>
}

/** 动作台账状态。`executing` 为在途；`unknown` 为效应待核实（对账，禁止自动重跑）。 */
export type ActionStatus =
  | 'executing'
  | 'succeeded'
  | 'failed'
  | 'compensated'
  | 'compensation-failed'
  | 'unknown'
  /** P1 claimed 孤儿人工裁定 aborted（回收占位）：无批准摘要、超阈值未派发——终态，不自动复活。 */
  | 'aborted'

/** 连接器身份与环境（R6：业务幂等键组成——演练与真实环境隔离，不依赖「当前 connector」隐含上下文）。 */
export interface ConnectorIdentity {
  id: string
  env: string
  /**
   * 连接器性质（M0-A）：`dryrun` 演练 / `simulated` 模拟（F1 本地闭环，须显式标注 simulated）/
   * `formal` 正式业务。注册时必须显式声明，不默认放行正式动作。
   */
  kind?: ConnectorKind
}

/** 连接器性质（M0-A）：演练/模拟不产生真实业务效应；正式动作受服务端总开关约束。 */
export type ConnectorKind = 'dryrun' | 'simulated' | 'formal'

/**
 * 正式动作总开关（M0-A，服务端）：缺省**关闭**——`formal` 连接器动作在开启前一律拒绝
 * （FORMAL_ACTION_DISABLED，零外部效应）；演练/模拟连接器不受限但结果明确标注非真实业务成功。
 * M3 验收通过且用户明确启用前保持关闭。
 */
const actionStateKey = Symbol('actionState')

function actionState(): {
  formalActionEnabled: boolean
  connector: ActionConnector
  connectorIdentity: ConnectorIdentity
} {
  return runtimeState(actionStateKey, () => {
    const state = {
      formalActionEnabled: false,
      connector: dryRunConnector,
      connectorIdentity: { id: 'dryrun', env: 'dryrun', kind: 'dryrun' } as ConnectorIdentity,
    }
    currentRuntimeContext().onStop(() => { state.formalActionEnabled = false })
    return state
  })
}

/** 开关状态（只读查询；翻转走 {@link setFormalActionEnabled}——须服务端/用户明确决定）。 */
export function isFormalActionEnabled(): boolean {
  return actionState().formalActionEnabled
}

/** 翻转正式动作总开关（服务端管理面；AI/工具面不得代用户开启）。 */
export function setFormalActionEnabled(enabled: boolean): void {
  currentRuntimeContext().assertActive()
  actionState().formalActionEnabled = enabled
}

/** 台账记录：业务幂等键 + 批准上下文 + 执行/补偿终态（全程可回查）。 */
export interface ActionRecord {
  actionId: string
  /** 业务幂等键（台账文件名）：操作标识 + 行为/对象/载荷 + 连接器身份环境。 */
  businessKey: string
  /** 批准上下文摘要（R6）：包名/版本 + 行为契约指纹 + 对象 + 载荷 + 连接器目标。 */
  approvalContext: string
  /** 连接器身份（注册时登记；执行期间固定实例）。 */
  connector: ConnectorIdentity
  /** 显式业务操作标识（缺省 = 同载荷即同操作）。 */
  operationId?: string
  behaviorId: string
  objectRef: string
  payload: Record<string, JsonValue>
  status: ActionStatus
  /** executing 相位：claimed=已占位未派发；dispatched=已派发连接器（回执不明时对账）。 */
  phase?: 'claimed' | 'dispatched'
  /** 连接器回执（外部单号 / 演练单号）。 */
  externalRef?: string
  error?: string
  /** 补偿失败详情（可回查）。 */
  compensationError?: string
  approvalDigest: string
  approvedAt: string
  /** 批准人宿主身份（页面批准卡面；宿主批准卡面可缺省）。 */
  approvedBy?: string
  executedAt: string
  compensatedAt?: string
  /** D 包链条：业务复核决定 / 动作提案（decision → proposal → approval → externalRef 可串联）。 */
  decisionId?: string
  proposalId?: string
  /** 业务租户（业务键组成；缺省空串=单租户试点）。 */
  tenant?: string
  /** 载荷指纹（显式 operationId 下同键不同载荷 → ACTION_CONFLICT 的判据）。 */
  intentDigest?: string
  /** CAS 版本号（SQLite 台账；JSON 回退记录无版本）。 */
  version?: number
  /** P1 claimed 孤儿人工裁定：裁定结论（aborted=回收占位 / unknown=转对账）。 */
  adjudication?: 'aborted' | 'unknown'
  /** 裁定人宿主身份（host:userId——可信身份解析，不收自称）。 */
  adjudicatedBy?: string
  /** 裁定时间（ISO）。 */
  adjudicatedAt?: string
}

/** 审批后再核上下文（P0-3 `precheck` 入参）：服务端已确认的操作事实（不由调用方伪造）。 */
export interface ActionPrecheckContext {
  /** 台账展示 ID（act-…；8 位摘要段）。 */
  actionId: string
  /** 完整稳定业务幂等键（= 连接器 execute 的 idempotencyKey）。 */
  businessKey: string
  operationId?: string
  /** 批准回执摘要（= 批准上下文摘要；已过与 contextDigest 一致性核对）。 */
  approvalDigest: string
  approvedAt: string
  /** 当前连接器身份（与提案绑定一致）。 */
  connector: ConnectorIdentity
  /** D 包链（提案执行时在场）。 */
  proposalId?: string
  decisionId?: string
  runId?: string
  candidateId?: string
}

/**
 * 动作连接器（唯一副作用出口）：
 * - `execute(intent, actionId, idempotencyKey)`：产生外部效应；`idempotencyKey` 是完整稳定
 *   幂等键（连接器按它去重；8 位 actionId 只用于展示）；
 * - `compensate(intent, externalRef)`：反向动作（仅在回执证明已产生效应时触发）；
 * - `queryResult?(intent, idempotencyKey)`：查询前次执行结果（故障恢复对账）——
 *   `succeeded` 带回执 / `not-executed` 确认未执行 / `unknown` 效应不明；
 * - `precheck?(intent, context)`（P0-3 审批后再核钩子）：批准之后、派发之前由连接器核验
 *   真实实例状态——抛错 = 不通过（fail-closed → DISPATCH_RECHECK_FAILED）。**formal 连接器
 *   必须实现**（缺失即拒）；simulated/dryrun 可缺省。外部写入仍靠连接器侧版本条件/原子
 *   条件防竞争窗口（本层不承诺恰好一次）。
 * execute 可抛 {@link ActionExecuteError}（携带 externalRef）表示**部分效应**；
 * 可抛 {@link ActionNoEffectError} 明确**无外部效应**；其余异常一律按效应不明处理（对账）。
 */
export interface ActionConnector {
  execute(intent: ActionIntent, actionId: string, idempotencyKey: string): Promise<{ externalRef: string }>
  compensate(intent: ActionIntent, externalRef: string): Promise<void>
  queryResult?(
    intent: ActionIntent,
    idempotencyKey: string,
  ): Promise<{ state: 'succeeded'; externalRef: string } | { state: 'not-executed' } | { state: 'unknown' }>
  precheck?(intent: ActionIntent, context: ActionPrecheckContext): void | Promise<void>
}

/** 连接器部分效应失败：已产生 externalRef 但动作未成——执行器据此触发补偿回滚。 */
export class ActionExecuteError extends Error {
  readonly externalRef: string

  constructor(message: string, externalRef: string) {
    super(message)
    this.name = 'ActionExecuteError'
    this.externalRef = externalRef
  }
}

/** 连接器确认无外部效应（已受理前拒绝/校验失败等）——按无效应失败留痕，不触发补偿。 */
export class ActionNoEffectError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ActionNoEffectError'
  }
}

/** 演练连接器：不触达外部系统；单号 dryrun:<幂等键>；补偿留痕不报错。 */
export const dryRunConnector: ActionConnector = {
  async execute(_intent, _actionId, idempotencyKey) {
    return { externalRef: `dryrun:${idempotencyKey}` }
  },
  async compensate() {
    /* 演练补偿：无外部效应可回滚，留痕即可 */
  },
  async queryResult() {
    return { state: 'unknown' }
  },
}

/** 当前连接器身份（入台账、进业务幂等键；不依赖隐含上下文）。 */
export function currentConnectorIdentity(): ConnectorIdentity {
  return { ...actionState().connectorIdentity }
}

/**
 * 注册真实连接器（apiSources 接入点）；传 null 复位为演练连接器。
 * `identity` 须为稳定的连接器身份与环境（业务幂等键据此隔离演练/真实、租户/环境），
 * 且必须显式声明 `kind`（M0-A）：`simulated`（本地/测试闭环，不产生真实业务效应）或
 * `formal`（正式业务，受服务端总开关约束，缺省关闭）。
 * `dryrun` 仅授予内置演练连接器（传 null 复位）——真实连接器不得自称 dryrun 绕过总开关；
 * 性质未声明一律拒绝注册（fail-closed）。
 */
export function registerActionConnector(next: ActionConnector | null, identity?: ConnectorIdentity): void {
  currentRuntimeContext().assertActive()
  const state = actionState()
  if (next === null) {
    state.connector = dryRunConnector
    state.connectorIdentity = { id: 'dryrun', env: 'dryrun', kind: 'dryrun' }
    return
  }
  const kind = identity?.kind
  if (identity === undefined || (kind !== 'simulated' && kind !== 'formal')) {
    throw new AgentToolError(
      'INVALID_ARGS',
      'registerActionConnector 必须携带 identity 并显式声明 kind（simulated 本地测试闭环 / formal 正式业务）——'
        + '性质未声明不放行（fail-closed）；dryrun 仅属内置演练连接器，真实连接器不得自称 dryrun 绕过正式动作总开关',
    )
  }
  state.connector = next
  state.connectorIdentity = { id: identity.id, env: identity.env, kind }
}

/** actions/ 目录（workspace 根之下，同 runs/ 惯例）。 */
function actionsDir(root: string): string {
  return join(root, 'actions')
}

function recordPath(root: string, businessKey: string): string {
  return join(actionsDir(root), `${businessKey}.json`)
}

/** 旧格式台账路径（R6 只读保留：无上下文字段的记录，按旧摘要命名）。 */
export function legacyRecordPath(root: string, intent: ActionIntent): string {
  return join(actionsDir(root), `${digestAction(intent)}.json`)
}

/**
 * 台账记录一致性核对（R1 + P1，SQLite 主路径与 JSON 回退路径同源）：
 * 必填结构（businessKey/approvalContext/connector/behaviorId/objectRef/payload）+ 载荷指纹复算
 * （intentDigest 在场且非 ''/'legacy' 哨兵时须等于行为/对象/载荷重算值）——不符/缺失
 * → ACTION_LEDGER_CORRUPT（fail-closed，只读留待人工核对，不覆盖不自动修）。
 */
function assertLedgerRecordConsistent(record: ActionRecord, businessKey: string): void {
  if (
    record.businessKey !== businessKey
    || typeof record.approvalContext !== 'string' || record.approvalContext === ''
    || !isRecord(record.connector)
    || typeof record.connector.id !== 'string' || typeof record.connector.env !== 'string'
    || typeof record.behaviorId !== 'string' || record.behaviorId === ''
    || typeof record.objectRef !== 'string' || record.objectRef === ''
    || !isRecord(record.payload)
  ) {
    throw new AgentToolError('ACTION_LEDGER_CORRUPT', `动作台账 ${businessKey} 摘要/上下文不符——fail-closed，请人工核对（不自动重跑）`)
  }
  // 载荷指纹核对（摘要不符 fail-closed）：intentDigest 在场时必须等于行为/对象/载荷的重算指纹
  // （''/'legacy' 为历史哨兵——旧行不误伤，跳过复算）
  if (typeof record.intentDigest === 'string' && record.intentDigest !== '' && record.intentDigest !== 'legacy') {
    const recomputed = digestAction({
      behaviorId: record.behaviorId,
      objectRef: record.objectRef,
      payload: record.payload,
    })
    if (recomputed !== record.intentDigest) {
      throw new AgentToolError('ACTION_LEDGER_CORRUPT', `动作台账 ${businessKey} 载荷指纹不符（摘要不符）——fail-closed，请人工核对（不自动重跑）`)
    }
  }
}

/**
 * 读台账（R1 fail-closed）：SQLite 事务台账优先（M2/D）；未迁移的 JSON 记录只读回退。
 * 无记录 → null；损坏/非法 JSON/摘要不符 → ACTION_LEDGER_CORRUPT，**不得**当作「未执行」自动重跑。
 * P1：SQLite 主路径与 JSON 回退路径同源复算（{@link assertLedgerRecordConsistent}）——手改行值
 * （intentDigest/必填结构/payload）读回即拒，不覆盖不自动修，行只读留存待人工核对。
 */
export function loadActionRecord(root: string, businessKey: string): ActionRecord | null {
  const stored = actionStoreFor(root).load(businessKey)
  if (stored !== null) {
    assertLedgerRecordConsistent(stored, businessKey)
    return stored
  }
  const file = recordPath(root, businessKey)
  if (!existsSync(file)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new AgentToolError('ACTION_LEDGER_CORRUPT', `动作台账 ${businessKey} 无法解析——fail-closed，请人工核对（不自动重跑）`)
  }
  if (!isRecord(parsed)) {
    throw new AgentToolError('ACTION_LEDGER_CORRUPT', `动作台账 ${businessKey} 结构非法——fail-closed，请人工核对（不自动重跑）`)
  }
  const record = parsed as unknown as ActionRecord
  // 摘要/上下文核对（与 SQLite 主路径同源）：结构面 + 载荷指纹重算比对——
  // 内容被篡改/半损坏（payload 与指纹不符）与键不符同判 ACTION_LEDGER_CORRUPT，fail-closed 不自动重跑
  assertLedgerRecordConsistent(record, businessKey)
  return record
}

/** 旧格式台账探测（R6）：命中即存在需人工核对的历史动作（只读保留，不删除）。 */
export function loadLegacyActionRecord(root: string, intent: ActionIntent): Record<string, unknown> | null {
  const file = legacyRecordPath(root, intent)
  if (!existsSync(file)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return isRecord(parsed) ? parsed : { raw: true }
  } catch {
    return { raw: true }
  }
}

/**
 * 台账落盘（M2/D）：主路径 SQLite claim/settle（唯一约束 + CAS 版本号）；
 * 未迁移的 JSON 记录仍按原文件原子更新（只读保留口径内的延续写，迁移后只留核对）。
 */
function saveActionRecord(root: string, record: ActionRecord, opts?: { createNew: boolean }): ActionRecord {
  const store = actionStoreFor(root)
  const intentDigest = record.intentDigest ?? digestAction({
    behaviorId: record.behaviorId,
    objectRef: record.objectRef,
    payload: record.payload,
  })
  if (opts?.createNew === true) {
    const res = store.claim({ ...record, intentDigest })
    if (!res.created) {
      throw new AgentToolError('ACTION_EXISTS', `业务操作 ${record.businessKey.slice(0, 12)} 占位已存在（并发方抢先）`)
    }
    return res.record
  }
  const existing = store.load(record.businessKey)
  if (existing !== null) {
    return store.settle(record.businessKey, record.version ?? existing.version, { ...record, intentDigest })
  }
  // JSON 回退：未迁移旧记录仍写原文件（临时文件 + rename 原子替换）
  mkdirSync(actionsDir(root), { recursive: true })
  const file = recordPath(root, record.businessKey)
  const text = `${JSON.stringify(record, null, 2)}\n`
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
  return record
}

/** 释放占位（批准被拒时回收；仅 claimed 相位，无外部效应，不构成动作历史）。 */
function releaseClaim(root: string, businessKey: string): void {
  actionStoreFor(root).releaseClaim(businessKey)
}

/** 旧口径动作摘要（R6 旧台账探测沿用；新业务幂等键见 businessKeyOf）。 */
export function digestAction(intent: ActionIntent): string {
  return actionDigest({
    action: 'execute_behavior_action',
    behaviorId: intent.behaviorId,
    objectRef: intent.objectRef,
    payload: intent.payload,
  })
}

/**
 * 业务幂等键（R6 + M2/D）：
 * - 显式 operationId：键 = 租户 + 连接器/环境 + operationId（方案 §7 口径），载荷指纹
 *   （intentDigest）另存——同键不同载荷/批准上下文一律 ACTION_CONFLICT，不悄悄生成新业务操作；
 * - 缺省（auto）= 同载荷即同操作：键含行为/对象/载荷，重放回读。
 * 演练与真实环境天然隔离；不同租户不串台。
 */
export function businessKeyOf(
  intent: ActionIntent,
  identity: ConnectorIdentity,
  operationId?: string,
  tenant?: string,
): string {
  if (operationId !== undefined) {
    return actionDigest({
      action: 'business-op-v2',
      tenant: tenant ?? '',
      operationId,
      connectorId: identity.id,
      env: identity.env,
    })
  }
  return actionDigest({
    action: 'business-op',
    operationId: 'auto',
    behaviorId: intent.behaviorId,
    objectRef: intent.objectRef,
    payload: intent.payload,
    connectorId: identity.id,
    env: identity.env,
  })
}

/**
 * 批准上下文摘要（R6 + M0-A）：包名/版本 + 行为契约指纹 + 对象 + 载荷 + 连接器目标（含性质）——
 * 上下文变化（新版本/行为契约改变/演练升正式）→ ACTION_CONTEXT_CHANGED，不静默沿用旧批准、
 * 不把演练回执当真实业务成功（性质进上下文后跨性质回读一律显式冲突）。
 */
export function approvalContextDigest(
  intent: ActionIntent,
  identity: ConnectorIdentity,
  pkg: { name: string; version: string },
  behavior: { id: string; anchor?: string; name?: string; relations?: string[]; states?: string[] },
): string {
  return actionDigest({
    action: 'execute_behavior_action',
    package: { name: pkg.name, version: pkg.version },
    behaviorContract: {
      id: behavior.id,
      anchor: behavior.anchor ?? '',
      name: behavior.name ?? '',
      relations: [...(behavior.relations ?? [])].sort(),
      states: [...(behavior.states ?? [])].sort(),
    },
    objectRef: intent.objectRef,
    payload: intent.payload,
    connectorTarget: { id: identity.id, env: identity.env, kind: identity.kind ?? 'unspecified' },
  })
}

/**
 * 运行时对象引用（R4 契约闭合）：`TYPE:instance` 完整实例引用——
 * 类型段须为本体 ID 语法、实例段非空且不含分隔符（空实例段/裸类型/歧义引用 → null）。
 */
export function parseObjectRef(ref: string): { type: string; instance: string } | null {
  const i = ref.indexOf(':')
  if (i <= 0) return null
  const type = ref.slice(0, i)
  const instance = ref.slice(i + 1)
  if (!/^[A-Z]+-[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(type)) return null
  if (instance === '' || /[\s:]/.test(instance)) return null
  return { type, instance }
}

/** 载荷内「业务对象引用」值形态（R4：额外对象引用须纳入授权校验）。 */
const PAYLOAD_REF_RE = /^[A-Z]+-[A-Z0-9]+(?:-[A-Z0-9]+)*:[^\s:]+$/

/** 动作载荷显式 schema（R4：连接器可校验的结构契约——不把任意 JSON 直接解释成业务指令）。 */
function validatePayloadEnvelope(payload: Record<string, unknown>, isGranted?: (objectRef: string) => boolean): void {
  const MAX_DEPTH = 4
  let serialized: string
  try {
    serialized = JSON.stringify(payload)
  } catch {
    throw new AgentToolError('INVALID_ARGS', 'payload 不是可序列化的 JSON 值')
  }
  if (serialized.length > 8192) {
    throw new AgentToolError('INVALID_ARGS', 'payload 超出动作载荷上限（8KB）')
  }
  const walk = (v: unknown, depth: number, path: string): void => {
    if (depth > MAX_DEPTH) {
      throw new AgentToolError('INVALID_ARGS', `payload.${path} 嵌套过深（≤${MAX_DEPTH} 层）`)
    }
    if (v === null) return
    switch (typeof v) {
      case 'boolean':
        return
      case 'number':
        if (!Number.isFinite(v)) throw new AgentToolError('INVALID_ARGS', `payload.${path} 数字须为有限值`)
        return
      case 'string': {
        // 额外业务对象引用（TYPE:instance）纳入授权校验，不能只检查顶层锚点
        if (PAYLOAD_REF_RE.test(v) && isGranted !== undefined && !isGranted(v)) {
          throw new AgentToolError('OBJECT_NOT_GRANTED', `payload.${path} 引用对象 ${v} 未收权（deny-by-default）`)
        }
        return
      }
      case 'object': {
        if (Array.isArray(v)) {
          v.forEach((item, i) => walk(item, depth + 1, `${path}[${i}]`))
          return
        }
        const proto = Object.getPrototypeOf(v)
        if (proto !== Object.prototype && proto !== null) {
          throw new AgentToolError('INVALID_ARGS', `payload.${path} 须为纯 JSON 对象`)
        }
        for (const [k, item] of Object.entries(v)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
            throw new AgentToolError('INVALID_ARGS', `payload.${path} 含非法键 ${k}`)
          }
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
            throw new AgentToolError('INVALID_ARGS', `payload.${path} 含非法键名 ${k}`)
          }
          walk(item, depth + 1, path === '' ? k : `${path}.${k}`)
        }
        return
      }
      default:
        throw new AgentToolError('INVALID_ARGS', `payload.${path} 含非 JSON 值（${typeof v}）`)
    }
  }
  walk(payload, 0, '')
}

/**
 * 执行前校验（R4 行为与锚点的契约闭合）：
 * - 行为必须包内声明（O2 闭合）；
 * - 目标对象须为完整实例引用（`TYPE:instance`），且类型与 `behavior.anchor` 一致
 *   （已收权但锚点类型不符 = 契约缺口，拒绝且不弹批准卡）；
 * - 载荷过显式 schema（纯 JSON 树 + 键名/深度/规模），其中的业务对象引用须逐个收权。
 * 行为 ID、锚点类型及对象授权全部通过后才轮到批准卡（调用方顺序保证）。
 */
export function validateActionIntent(
  behaviors: ReadonlyArray<{ id: string; anchor?: string; actionContract?: ActionContract }>,
  intent: ActionIntent,
  opts?: { isGranted?: (objectRef: string) => boolean },
): void {
  const decl = behaviors.find((b) => b.id === intent.behaviorId)
  if (decl === undefined) {
    throw new AgentToolError('INVALID_ARGS', `行为 ${intent.behaviorId} 未在包内声明（O2 闭合）——动作必须是本体治理的行为`)
  }
  const target = parseObjectRef(intent.objectRef)
  if (target === null) {
    throw new AgentToolError(
      'INVALID_ARGS',
      `对象 ${intent.objectRef} 不是完整实例引用（须为 TYPE:instance）——类型本身/空实例段/歧义引用不得作为动作目标`,
    )
  }
  if (decl.anchor !== undefined && target.type !== decl.anchor) {
    throw new AgentToolError(
      'INVALID_ARGS',
      `行为 ${intent.behaviorId} 锚点为 ${decl.anchor}，目标对象类型 ${target.type} 与锚点不符——该行为不适用于此对象`,
    )
  }
  if (!isRecord(intent.payload)) {
    throw new AgentToolError('INVALID_ARGS', 'payload 必须是 JSON 对象')
  }
  validatePayloadEnvelope(intent.payload, opts?.isGranted)
  // M1-C：动作契约消费（载荷字段白名单/必填/类型/范围/refTypes）——不在表内字段一律拒绝
  const ac = decl.actionContract
  if (ac !== undefined) validatePayloadContract(ac, intent.payload)
}

/**
 * 载荷契约校验（M1-C，方案 §6）：字段白名单、必填、类型、数值范围、ref 字段允许类型。
 * 不在白名单的字段一律拒绝（不透传任意键）；范围外数值拒绝。
 */
export function validatePayloadContract(contract: ActionContract, payload: Record<string, unknown>): void {
  const byName = new Map(contract.fields.map((f) => [f.name, f]))
  for (const key of Object.keys(payload)) {
    const spec = byName.get(key)
    if (spec === undefined) {
      throw new AgentToolError('INVALID_ARGS', `payload.${key} 不在动作契约字段白名单（${contract.fields.map((f) => f.name).join('、')}）`)
    }
    const v = payload[key]
    if (v === null || v === undefined) {
      if (spec.required) {
        throw new AgentToolError('INVALID_ARGS', `payload.${key} 必填（动作契约）`)
      }
      continue
    }
    switch (spec.type) {
      case 'string':
      case 'date':
        if (typeof v !== 'string') {
          throw new AgentToolError('INVALID_ARGS', `payload.${key} 须为字符串（契约类型 ${spec.type}）`)
        }
        break
      case 'bool':
        if (typeof v !== 'boolean') {
          throw new AgentToolError('INVALID_ARGS', `payload.${key} 须为布尔（契约类型 bool）`)
        }
        break
      case 'int':
      case 'float': {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new AgentToolError('INVALID_ARGS', `payload.${key} 须为有限数值（契约类型 ${spec.type}）`)
        }
        if (spec.type === 'int' && !Number.isInteger(v)) {
          throw new AgentToolError('INVALID_ARGS', `payload.${key} 须为整数（契约类型 int）`)
        }
        const r = spec.range
        if (r !== undefined) {
          if (r.min !== undefined && v < r.min) {
            throw new AgentToolError('INVALID_ARGS', `payload.${key} 超出契约范围（< ${r.min}）`)
          }
          if (r.max !== undefined && v > r.max) {
            throw new AgentToolError('INVALID_ARGS', `payload.${key} 超出契约范围（> ${r.max}）`)
          }
        }
        break
      }
      case 'ref': {
        if (typeof v !== 'string') {
          throw new AgentToolError('INVALID_ARGS', `payload.${key} 须为对象引用字符串（契约类型 ref）`)
        }
        const target = parseObjectRef(v)
        if (target === null) {
          throw new AgentToolError('INVALID_ARGS', `payload.${key} 不是完整实例引用（TYPE:instance）`)
        }
        const allowed = spec.refTypes ?? []
        if (allowed.length > 0 && !allowed.includes(target.type)) {
          throw new AgentToolError(
            'INVALID_ARGS',
            `payload.${key} 引用类型 ${target.type} 不在契约允许类型（${allowed.join('、')}）`,
          )
        }
        break
      }
      default:
        break
    }
  }
  for (const spec of contract.fields) {
    if (spec.required && (payload[spec.name] === undefined || payload[spec.name] === null)) {
      throw new AgentToolError('INVALID_ARGS', `payload.${spec.name} 必填（动作契约）`)
    }
  }
}

export interface ExecuteActionInput {
  root: string
  intent: ActionIntent
  /** 批准上下文绑定面（R6）：包名/版本 + 行为契约指纹进上下文摘要。 */
  pkg: { name: string; version: string }
  behavior: { id: string; anchor?: string; name?: string; relations?: string[]; states?: string[] }
  /** 显式业务操作标识（R6）：重复同载荷业务动作 = 新 operationId（新批准、新台账）。 */
  operationId?: string
  /**
   * D 包：动作提案（服务端保存；执行器重新加载验证 + 单次消费）。
   * P0-1 提案强绑定：新执行（占位→批准→派发）必填——缺失在原子占位之前拒
   * `PROPOSAL_REQUIRED`（零外部效应）。兼容：既有台账回放/在途恢复与旧台账 fail-closed
   * 分支不要求提案（回读/对账不产生外部效应），这些路径以缺省调用时运行时放行回读。
   */
  proposalId: string
  /** 业务租户（业务键组成；缺省空串=单租户试点）。 */
  tenant?: string
  /**
   * 批准回调（占位成功后调用——同键并发第二路不重复弹卡）。
   * 入参是批准上下文摘要（绑定包/契约/对象/载荷/连接器目标）。
   */
  requestGrant: (contextDigest: string) => Promise<ApprovalGrant>
  /** 同键在途等待（ms）：第二路等待回读；0 = 立即 ACTION_IN_FLIGHT。缺省 2000。 */
  inFlightWaitMs?: number
}

export interface ExecuteActionResult {
  record: ActionRecord
  /** true = 本次未执行、回读既有记录（note 说明回读的是哪次业务操作与环境）。 */
  replayed: boolean
  note?: string
}

function replayNote(record: ActionRecord): string {
  const op = record.operationId ?? 'auto'
  return `回读业务操作 ${op}（连接器 ${record.connector.id}，环境 ${record.connector.env}）`
}

/** 在途记录处置（R1 并发互斥 + M0-A 统一上下文校验）：有界等待回读；超时后 dispatched 相位按外部回执对账恢复。 */
async function handleInFlight(
  root: string,
  businessKey: string,
  conn: ActionConnector,
  waitMs: number,
  contextDigest: string,
): Promise<ExecuteActionResult> {
  const deadline = Date.now() + waitMs
  for (;;) {
    const record = loadActionRecord(root, businessKey)
    if (record === null) {
      throw new AgentToolError(
        'ACTION_IN_FLIGHT',
        `业务操作 ${businessKey.slice(0, 12)} 的占位已被回收——稍后重试（不重复批准/执行）`,
      )
    }
    // M0-A：统一动作上下文校验——每次回读（含在途等待、抢占失败回读）都先核对批准上下文，
    // 校验先于回读成功与触发对账；跨版本/跨契约请求不得把旧批准结果当自己的回读。
    if (record.approvalContext !== contextDigest) {
      throw contextChangedError(businessKey)
    }
    if (record.status !== 'executing') {
      return { record, replayed: true, note: replayNote(record) }
    }
    if (Date.now() >= deadline) {
      // 超时：dispatched 相位先查外部回执（崩溃恢复/效应对账）；其余（含批准在途）不打扰
      if (record.phase === 'dispatched' && conn.queryResult !== undefined) {
        return recoverInFlight(root, record, conn)
      }
      throw new AgentToolError(
        'ACTION_IN_FLIGHT',
        `业务操作 ${businessKey.slice(0, 12)} 正在执行中（跨会话互斥占位）——不重复批准/执行；稍后回读台账确认结果`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(25, Math.max(5, waitMs))))
  }
}

/** 批准上下文变化（M0-A 同口径复用）：不静默回读旧结果、不直接再执行。 */
function contextChangedError(businessKey: string): AgentToolError {
  return new AgentToolError(
    'ACTION_CONTEXT_CHANGED',
    `业务操作 ${businessKey.slice(0, 12)} 的批准上下文已变化（包版本/行为契约/连接器目标）——`
      + '不静默回读旧结果、不直接再执行；请人工检查并外部对账后以新的业务操作标识发起',
  )
}

/** 恢复在途记录（R1）：查外部回执 → 恢复/对账；禁止自动二次执行。 */
async function recoverInFlight(root: string, record: ActionRecord, conn: ActionConnector): Promise<ExecuteActionResult> {
  // 换连接器不翻态（M2/D 对账面）：外部回执只能由台账记录的连接器（record.connector）回答——
  // 当前注册与台账不一致时不得用新连接器的「查无/回执」定旧账终态（误翻 unknown → 人工重发 → 重复外部效应）。
  const current = currentConnectorIdentity()
  if (current.id !== record.connector.id || current.env !== record.connector.env) {
    const kept = record.status === 'unknown'
      ? record
      : saveActionRecord(root, {
        ...record,
        status: 'unknown',
        error: `连接器已更换（台账 ${record.connector.id}/${record.connector.env} → 当前 ${current.id}/${current.env}）`
          + '——不以新连接器回执定旧账终态，效应待核实（请在原连接器下人工对账）',
      })
    return {
      record: kept,
      replayed: true,
      note: `${replayNote(kept)}——连接器身份与台账不一致，保持效应待核实（不翻态）`,
    }
  }
  const intent: ActionIntent = {
    behaviorId: record.behaviorId,
    objectRef: record.objectRef,
    payload: record.payload,
  }
  let outcome: Awaited<ReturnType<NonNullable<ActionConnector['queryResult']>>> | undefined
  try {
    outcome = await conn.queryResult?.(intent, record.businessKey)
  } catch {
    outcome = undefined
  }
  if (outcome !== undefined) {
    if (outcome.state === 'succeeded') {
      const settled = saveActionRecord(root, {
        ...record,
        status: 'succeeded',
        externalRef: outcome.externalRef,
        executedAt: record.executedAt || new Date().toISOString(),
      })
      return { record: settled, replayed: true, note: `${replayNote(settled)}——崩溃恢复：按外部回执 ${outcome.externalRef} 恢复，不重跑` }
    }
    if (outcome?.state === 'not-executed') {
      const settled = saveActionRecord(root, {
        ...record,
        status: 'failed',
        error: '外部确认未执行（对账通过）：无业务效应',
        executedAt: record.executedAt || new Date().toISOString(),
      })
      return { record: settled, replayed: true, note: `${replayNote(settled)}——外部确认无效应，按失败留痕（不自动重跑）` }
    }
  }
  // 无确定回执 → 效应待核实（对账）：禁止自动二次执行
  const unknown = saveActionRecord(root, {
    ...record,
    status: 'unknown',
    error: record.error ?? '执行中断且无确定外部回执——效应待核实（人工对账后处置）',
  })
  return { record: unknown, replayed: true, note: `${replayNote(unknown)}——效应待核实，不自动重跑` }
}

/**
 * 人工对账（M2/D）：对 `unknown`（或 dispatched 在途）记录按外部回执处置——
 * succeeded 带回执 → 恢复成功；not-executed → 外部确认无效应按失败留痕；无确定回执保持 unknown。
 * 仅人工触发（工具面 humanApproved + 批准卡）；不自动重跑、不自动调用。
 */
export async function reconcileActionRecord(
  root: string,
  businessKey: string,
  conn?: ActionConnector,
): Promise<ExecuteActionResult> {
  const record = loadActionRecord(root, businessKey)
  if (record === null) {
    throw new AgentToolError('ACTION_LEDGER_CORRUPT', `动作台账 ${businessKey.slice(0, 12)} 不存在——fail-closed`)
  }
  const reconcilable =
    record.status === 'unknown' || (record.status === 'executing' && record.phase === 'dispatched')
  if (!reconcilable) {
    return { record, replayed: true, note: `台账已终态（${record.status}）——无需对账` }
  }
  return recoverInFlight(root, record, conn ?? pinConnector())
}

/** 默认 claimed 孤儿阈值（P1）：占位后 1 小时仍无批准摘要且未派发 → 允许人工裁定。 */
export const ORPHAN_CLAIM_THRESHOLD_MS = 3_600_000

/** 环境变量配置面（P2-3）：显式入参 > `DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS` > 默认常量。 */
export const ORPHAN_THRESHOLD_ENV = 'DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS'

/**
 * claimed 孤儿阈值解析（P2-3 配置面）：
 * - 显式入参优先（含0 等既有 `??` 语义合法值，不校验——默认行为逐字节不变；`null` 视同未传，
 *   回落环境变量/默认；与旧 `??` 语义一致仅指 null 不穿透成阈值——有 env 时 null 读 env 是有意
 *   演进（null 视同未传），不是旧语义）；
 * - 无显式入参时读环境变量 `DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS`（正有限毫秒数）；
 * - 未设置 → 默认 `ORPHAN_CLAIM_THRESHOLD_MS`（1h）；
 * - 环境值**非法 fail-loud**（`INVALID_ARGS`）：安全窗参数不容忍坏配置——坏值宁可拒跑，
 *   不静默回落默认（否则调用方以为收紧了窗、实际仍是 1h，等于配置被无声忽略）。
 */
export function resolveOrphanThreshold(explicit?: number): number {
  // explicit=null 视同未传（审查 F2：旧 `null ?? 常量` 回落常量；`!= null` 同义收口，
  // 不得让 null 穿透成阈值——那会把 ageMs < null 恒假，等于阈值被静默改成 0/fail-open）
  if (explicit !== undefined && explicit !== null) return explicit
  const raw = process.env[ORPHAN_THRESHOLD_ENV]
  if (raw === undefined) return ORPHAN_CLAIM_THRESHOLD_MS
  const n = Number(raw.trim())
  if (!Number.isFinite(n) || n <= 0) {
    throw new AgentToolError(
      'INVALID_ARGS',
      `环境变量 ${ORPHAN_THRESHOLD_ENV} 非法：${JSON.stringify(raw)}（须为正有限毫秒数）——安全窗配置 fail-loud`,
    )
  }
  return n
}

/** claimed 孤儿人工裁定入参（P1）。 */
export interface OrphanAdjudicationInput {
  /** aborted=确认未派发回收占位（终态）；unknown=转既有 unknown 对账链。 */
  verdict: 'aborted' | 'unknown'
  /** 裁定人宿主身份（host:userId——工具面/wire 面由可信身份解析，不收自称）。 */
  adjudicatedBy: string
  /** 孤儿阈值（ms）：缺省 1h；测试可传小阈值。 */
  orphanThresholdMs?: number
  /** 当前时刻（ms；测试注入确定性）：缺省 Date.now()。 */
  nowMs?: number
}

/**
 * claimed 孤儿人工裁定（P1，人工触发出口；不自动重跑/不自动修复/不产生外部效应）：
 * 仅「占位后无 approvalDigest、未派发（phase=claimed）、无终态结论（status=executing）、
 * 且占位时间超过阈值（缺省 1h）」的孤儿行可裁定——
 * - verdict='aborted'：结算为终态 `aborted`（回收占位：占位保留可回查、旧占位不自动复活；
 *   同业务键新操作须新提案重新批准——新 operationId = 新业务键）；
 * - verdict='unknown'：结算为 `unknown`，交既有 unknown 对账链（按外部回执定终态）。
 * 台账行留裁定人（宿主身份）/裁定时间/裁定标识。不合资格 → `ACTION_NOT_ORPHAN`（message 区分原因）。
 * 注意：P0-3 审批后再核失败的 `failed` 行（phase 仍 claimed）已有终态结论，不是孤儿，不得裁定。
 */
export async function adjudicateClaimedOrphanAction(
  root: string,
  businessKey: string,
  input: OrphanAdjudicationInput,
): Promise<ExecuteActionResult> {
  if (input.verdict !== 'aborted' && input.verdict !== 'unknown') {
    throw new AgentToolError('INVALID_ARGS', '裁定 verdict 必须是 aborted / unknown')
  }
  if (typeof input.adjudicatedBy !== 'string' || input.adjudicatedBy === '') {
    throw new AgentToolError('REVIEWER_UNCONFIRMED', '裁定人宿主身份不可确认——fail-closed')
  }
  const record = loadActionRecord(root, businessKey)
  if (record === null) {
    throw new AgentToolError('ACTION_LEDGER_CORRUPT', `动作台账 ${businessKey.slice(0, 12)} 不存在——fail-closed`)
  }
  const threshold = resolveOrphanThreshold(input.orphanThresholdMs)
  const notOrphan = (reason: string): never => {
    throw new AgentToolError(
      'ACTION_NOT_ORPHAN',
      `动作台账 ${record.actionId} 不是可裁定的 claimed 孤儿（${reason}）——`
        + '仅「占位后无批准摘要、未进入终态且超过阈值」的 claimed 行可人工裁定 aborted/unknown；其余请走既有对账',
    )
  }
  if (record.status !== 'executing') notOrphan(`当前已非在途（status=${record.status}）——已有终态结论`)
  if (record.phase !== 'claimed') notOrphan(`当前相位 ${record.phase ?? '未记录'}（非 claimed）——已派发在途请走既有对账`)
  if (record.approvalDigest !== '') {
    notOrphan(
      typeof record.approvalDigest !== 'string'
        ? '记录缺批准摘要字段（历史/异常行）——无法证明为未批准占位'
        : '已存在批准摘要（已过批准卡）——不属于未批准占位',
    )
  }
  const createdAt = actionStoreFor(root).actionCreatedAt(businessKey)
  const createdAtMs = createdAt === null ? Number.NaN : Date.parse(createdAt)
  if (!Number.isFinite(createdAtMs)) notOrphan('占位时间不可核对（created_at 缺失/非法）')
  const nowMs = input.nowMs ?? Date.now()
  const ageMs = nowMs - createdAtMs
  if (ageMs < threshold) {
    notOrphan(`占位仅 ${Math.max(0, Math.round(ageMs / 1000))}s，未超过阈值 ${Math.round(threshold / 1000)}s`)
  }
  const at = new Date(nowMs).toISOString()
  const base = {
    ...record,
    adjudication: input.verdict,
    adjudicatedBy: input.adjudicatedBy,
    adjudicatedAt: at,
  }
  if (input.verdict === 'aborted') {
    const settled = saveActionRecord(root, {
      ...base,
      status: 'aborted',
      error: 'claimed 孤儿人工裁定 aborted（回收占位）：占位后无批准摘要且超过阈值，确认未派发；'
        + '同业务键新操作须新提案重新批准（旧占位不自动复活）',
    })
    return {
      record: settled,
      replayed: false,
      note: `人工裁定 ${settled.actionId} → aborted（裁定人 ${input.adjudicatedBy}，${at}；旧占位回收、不自动复活）`,
    }
  }
  const settled = saveActionRecord(root, {
    ...base,
    status: 'unknown',
    error: 'claimed 孤儿人工裁定 unknown：转人工对账（无外部回执前保持效应待核实，不自动重跑）',
  })
  return {
    record: settled,
    replayed: false,
    note: `人工裁定 ${settled.actionId} → unknown（裁定人 ${input.adjudicatedBy}，${at}；转既有 unknown 对账链）`,
  }
}

/**
 * CAS 输方重读定状态（M2/D 并发恢复）：settle 撞版本（并发恢复方已推进）时重读台账——
 * 读到已定状态则交还调用方如实返回；不得把外部已成功的动作报成 ACTION_LEDGER_CONFLICT
 * （旧口径：输方拿旧 version 二次 settle 'unknown' 再失败 → 抛冲突，与事实不符）。
 */
function settledAfterCasLoss(root: string, businessKey: string, e: unknown): ActionRecord | null {
  if (!(e instanceof AgentToolError) || e.code !== 'ACTION_LEDGER_CONFLICT') return null
  const settled = loadActionRecord(root, businessKey)
  return settled !== null && settled.status !== 'executing' ? settled : null
}

/**
 * 审批后再核（P0-3 TOCTOU 防换窗）：批准回执返回之后、持久 dispatched 相位之前逐项再核，
 * 任一失败 → `DISPATCH_RECHECK_FAILED`（零外部效应；调用方把占位结算为 failed 并留拒绝码）：
 *
 * 1. 提案状态一致：重新从存储读取——仍存在、未被取消、处于本次占位消费后的 consumed 状态、
 *    operationId 与本次操作一致、意图指纹与本次执行意图一致（防提案行被篡改/第二路消费）；
 *    同时重读动作台账行确认仍为本次未派发占位（executing/claimed/无批准摘要/同提案/版本未推进）——
 *    批准等待窗口内被人工裁定/回收/派发即拒（先于 precheck，不覆盖已裁定行）；
 * 2. 关联 ReviewDecision 仍 approved 且候选集含本提案候选（重新读取，防撤销/改判）；
 * 3. 运行指纹不变：决定绑定的 snapshotDigest / ruleFingerprint 与 RunRecord 台账仍对齐
 *    （复用 review-decision.ts 同源核对 `snapshotDigestMatches` / `ruleFingerprintMatches`）；
 * 4. 可处置门仍过：`disposalBlockReason` + 分析模式×连接器性质门（复用 P0-2 同源
 *    `proposalGateBlockReason`；旧 formal-kind 提案绑非 formal 运行在此被拦）；
 * 5. 连接器身份未变：`currentConnectorIdentity()` 与提案绑定的 connectorId/env/kind 一致
 *    （覆盖批准等待窗口内换注册）；
 * 6. 连接器前置再验钩子 `ActionConnector.precheck(intent, context)`：真实实例状态由连接器
 *    核验；抛错 → 拒；`formal` 连接器缺失 precheck → fail-closed；simulated/dryrun 可缺省；
 * 7. 批准回执摘要核对：`grant.approvalDigest === contextDigest`（现状隐式，显式化）。
 *
 * 外部写入仍靠连接器侧版本条件/原子条件防竞争窗口（本层不承诺恰好一次）。
 */
async function reverifyBeforeDispatch(args: {
  root: string
  proposal: ActionProposal
  intent: ActionIntent
  operationId: string | undefined
  contextDigest: string
  grant: ApprovalGrant
  connector: ActionConnector
  actionId: string
  businessKey: string
  /** 占位时的台账版本（claim 返回）；重读行版本被并发推进即拒（审查返工 minor-2）。 */
  ledgerVersion?: number
}): Promise<void> {
  const { root, proposal, intent, contextDigest, grant, connector, actionId, businessKey } = args
  const recheckError = (detail: string): AgentToolError => new AgentToolError(
    'DISPATCH_RECHECK_FAILED',
    `审批后再核失败（DISPATCH_RECHECK_FAILED）：${detail}——零外部效应，占位已如实留拒绝码；`
      + '须重新复核并立新提案、重新批准后执行',
  )

  // 7) 批准回执摘要核对（显式化）：approvalDigest 须等于批准上下文摘要
  if (grant.approvalDigest !== contextDigest) {
    throw recheckError('批准回执摘要（approvalDigest）与批准上下文摘要（contextDigest）不符')
  }

  // 1) 提案状态与消费归属一致（重新读存储，不用旧内存对象）
  const store = actionStoreFor(root)
  const fresh = store.getProposal(proposal.proposalId)
  if (fresh === null) throw recheckError(`动作提案 ${proposal.proposalId} 已不存在`)
  if (fresh.status === 'canceled') throw recheckError(`动作提案 ${proposal.proposalId} 已被取消`)
  if (fresh.status !== 'consumed') {
    throw recheckError(`动作提案 ${proposal.proposalId} 状态异常（${fresh.status}）——须为本次占位消费后的 consumed`)
  }
  if (fresh.operationId !== proposal.operationId || (args.operationId !== undefined && fresh.operationId !== args.operationId)) {
    throw recheckError(`动作提案 ${proposal.proposalId} 的操作标识与本次操作不一致`)
  }
  const intentDigest = digestAction({ behaviorId: intent.behaviorId, objectRef: intent.objectRef, payload: intent.payload })
  if (
    fresh.behaviorId !== intent.behaviorId
    || fresh.objectRef !== intent.objectRef
    || fresh.intentDigest !== intentDigest
  ) {
    throw recheckError(`动作提案 ${proposal.proposalId} 的意图指纹与本次执行意图不符`)
  }

  // 1b) 台账占位状态一致（审查返工 minor-2）：重读 actions 行——仍存在、仍为本次未派发占位
  //（status=executing、phase=claimed、无批准摘要、proposalId 与本次提案一致）、版本未被并发推进；
  // 不一致（如批准等待窗口内被人工裁定 aborted/unknown、已被回收/派发）→ 拒（先于 precheck），
  // 不覆盖已裁定行——报 DISPATCH_RECHECK_FAILED 而非事后 CAS 冲突，且不触达连接器 precheck。
  let ledgerRow: ActionRecord | null
  try {
    ledgerRow = loadActionRecord(root, businessKey)
  } catch {
    throw recheckError('动作台账行不可读（损坏/被改）——无法确认占位状态')
  }
  if (ledgerRow === null) throw recheckError('动作台账占位已不存在（已被回收/删除）')
  if (ledgerRow.status !== 'executing' || ledgerRow.phase !== 'claimed' || ledgerRow.approvalDigest !== '') {
    throw recheckError(
      `动作台账占位状态已变化（status=${ledgerRow.status}，phase=${ledgerRow.phase ?? '—'}）——不再可派发`,
    )
  }
  if (ledgerRow.proposalId !== fresh.proposalId) {
    throw recheckError(`动作台账占位绑定的提案（${ledgerRow.proposalId ?? '无'}）与本次提案不一致`)
  }
  if (
    args.ledgerVersion !== undefined
    && ledgerRow.version !== undefined
    && ledgerRow.version !== args.ledgerVersion
  ) {
    throw recheckError(`动作台账占位版本已推进（期望 v${args.ledgerVersion}，实为 v${ledgerRow.version}）`)
  }

  // 2) 关联复核决定仍获准且候选集含本提案候选（重新读取）
  const dec = store.getDecision(fresh.decisionId)
  if (dec === null || dec.decision !== 'approved' || !dec.candidateIds.includes(fresh.candidateId)) {
    throw recheckError(`提案 ${proposal.proposalId} 的复核决定已失效（缺失/撤销改判/候选越界）——动作不得脱离获准复核`)
  }

  // 3) 运行指纹不变：决定绑定的快照/规则指纹与 RunRecord 台账仍对齐（同源核对）
  let runRec: ReturnType<typeof loadRunRecord>
  try {
    runRec = loadRunRecord(root, fresh.runId)
  } catch {
    throw recheckError(`运行 ${fresh.runId} 台账不可读——无法核对运行指纹`)
  }
  if (!snapshotDigestMatches(runRec, dec.snapshotDigest)) {
    throw recheckError(`运行 ${fresh.runId} 的数据快照摘要与复核决定绑定不符（snapshotDigest 已变化）`)
  }
  if (!ruleFingerprintMatches(runRec, dec.ruleFingerprint)) {
    throw recheckError(`运行 ${fresh.runId} 的规则指纹与复核决定绑定不符（ruleFingerprint 已变化）`)
  }

  // 4) 可处置门 + 模式门重跑（与 P0-2 提案面同源判据）
  const current = currentConnectorIdentity()
  const currentKind = current.kind ?? (current.id === 'dryrun' ? 'dryrun' : 'simulated')
  const block = proposalGateBlockReason(runRec, currentKind)
  if (block === 'insufficient') {
    throw recheckError(`运行 ${fresh.runId} 依据不足待补数（dataStatus=insufficient）——可处置门不再满足`)
  }
  if (block === 'contract') {
    throw recheckError(`运行 ${fresh.runId} 契约未通过（contractStatus=${String(runRec.result.contractStatus)}）——可处置门不再满足`)
  }
  if (block === 'mode-analysis') {
    throw recheckError(`运行 ${fresh.runId} 分析模式为 ${runRec.analysisMode ?? '未记录（旧记录）'}——formal 连接器仅限 formal 分析运行`)
  }
  if (block === 'mode-conditional') {
    throw recheckError(`运行 ${fresh.runId} 为条件性分数（dataStatus=conditional）——仅允许 simulated/dryrun 连接器`)
  }

  // 5) 连接器身份未变（批准等待窗口内换注册 → 拒）
  const proposalKind = fresh.connectorKind ?? null
  if (
    current.id !== fresh.connectorId
    || current.env !== fresh.connectorEnv
    || (proposalKind !== null && proposalKind !== currentKind)
  ) {
    throw recheckError(
      `连接器注册已变化（当前 ${current.id}/${current.env}/${currentKind}，提案绑定 `
        + `${fresh.connectorId}/${fresh.connectorEnv}/${proposalKind ?? '(未绑定 kind)'}）`,
    )
  }

  // 6) 连接器前置再验钩子：formal 必须实现；抛错/缺失 fail-closed（simulated/dryrun 可缺省）
  const precheck = connector.precheck
  if (typeof precheck !== 'function') {
    if (currentKind === 'formal') {
      throw recheckError('formal 连接器未实现 precheck 钩子——真实实例状态无法再验，fail-closed 拒绝派发')
    }
    return
  }
  try {
    await precheck.call(connector, intent, {
      actionId,
      businessKey,
      ...(args.operationId !== undefined ? { operationId: args.operationId } : {}),
      approvalDigest: grant.approvalDigest,
      approvedAt: grant.approvedAt,
      connector: current,
      proposalId: fresh.proposalId,
      decisionId: fresh.decisionId,
      runId: fresh.runId,
      candidateId: fresh.candidateId,
    })
  } catch (e) {
    throw recheckError(`连接器 precheck 未通过：${e instanceof Error ? e.message : String(e)}`)
  }
}

/**
 * 执行闭环（R1/R6）：
 * 旧台账 fail-closed → 既有记录核对（重放/上下文冲突/在途恢复）→ 原子占位（互斥）
 * → 系统批准卡 → 持久已批意图 → 连接器执行（固定实例 + 完整幂等键）
 * → 失败按效应面补偿/对账 → 终态原子落盘。
 */
export async function executeBehaviorAction(
  input: ExecuteActionInput,
): Promise<ExecuteActionResult> {
  const { root, intent, pkg, behavior, requestGrant } = input
  const conn = pinConnector() // 执行期间固定连接器实例（执行/补偿不换注册）
  const identity = currentConnectorIdentity()

  // D 包：提案重新加载验证（错 run/候选/载荷不可套用；服务端 operationId 固定）
  let proposal: ActionProposal | null = null
  let operationId = input.operationId
  // P0-1：类型面 proposalId 必填；运行时按可缺省解析——缺省仅放行「既有台账回读/旧台账对账」
  // 路径（见下方 PROPOSAL_REQUIRED 门，位于原子占位之前），新执行一律要求提案。
  const proposalId: string | undefined = input.proposalId
  if (proposalId !== undefined && proposalId !== '') {
    const store = actionStoreFor(root)
    proposal = store.getProposal(proposalId)
    if (proposal === null) {
      throw new AgentToolError('PROPOSAL_NOT_FOUND', `动作提案 ${proposalId} 不存在——执行须引用服务端保存的提案`)
    }
    if (proposal.status === 'canceled') {
      throw new AgentToolError('PROPOSAL_NOT_PENDING', `动作提案 ${proposal.proposalId} 已取消——不得执行`)
    }
    const intentDigest = digestAction({ behaviorId: intent.behaviorId, objectRef: intent.objectRef, payload: intent.payload })
    if (
      proposal.behaviorId !== intent.behaviorId
      || proposal.objectRef !== intent.objectRef
      || proposal.intentDigest !== intentDigest
    ) {
      throw new AgentToolError(
        'PROPOSAL_INTENT_MISMATCH',
        `执行意图与提案 ${proposal.proposalId} 不符（行为/对象/载荷指纹）——错提案不可套用，须新提案并重新批准`,
      )
    }
    // 错连接器不可套用（M2/D）：提案创建时绑定 connectorId/connectorEnv/kind（currentConnectorIdentity 存入），
    // 执行时必须与当前连接器一致——simulated 提案不得在 formal 开关开启后经 formal 连接器执行。
    // kind 同核（同 id/env 跨性质换注册也不可套用）；旧库提案行无 kind 时仅 id/env 核对（新提案必带）。
    const proposalKind = proposal.connectorKind ?? null
    const currentKind = identity.kind ?? (identity.id === 'dryrun' ? 'dryrun' : 'simulated')
    if (
      proposal.connectorId !== identity.id
      || proposal.connectorEnv !== identity.env
      || (proposalKind !== null && proposalKind !== currentKind)
    ) {
      throw new AgentToolError(
        'PROPOSAL_CONNECTOR_MISMATCH',
        `执行连接器 ${identity.id}/${identity.env}/${currentKind} 与提案 ${proposal.proposalId} 绑定的连接器 `
          + `${proposal.connectorId}/${proposal.connectorEnv}/${proposalKind ?? '(未绑定 kind)'} 不符——错连接器不可套用，须新提案并重新批准`,
      )
    }
    const dec: ReviewDecision | null = store.getDecision(proposal.decisionId)
    if (dec === null || dec.decision !== 'approved' || !dec.candidateIds.includes(proposal.candidateId)) {
      throw new AgentToolError(
        'REVIEW_NOT_APPROVED',
        `提案 ${proposal.proposalId} 的复核决定不可用（缺失/未获准/候选越界）——动作不得脱离获准复核`,
      )
    }
    if (operationId !== undefined && operationId !== proposal.operationId) {
      throw new AgentToolError(
        'PROPOSAL_OPERATION_MISMATCH',
        `入参 operationId 与提案 ${proposal.proposalId} 的服务端操作标识不符——操作标识以提案为准`,
      )
    }
    operationId = proposal.operationId
  }

  const businessKey = businessKeyOf(intent, identity, operationId, input.tenant)
  const contextDigest = approvalContextDigest(intent, identity, pkg, behavior)
  const waitMs = input.inFlightWaitMs ?? 2000

  // R6：旧格式台账只读保留 + fail-closed——不删除、不当作「未执行」重跑
  if (operationId === undefined) {
    const legacy = loadLegacyActionRecord(root, intent)
    if (legacy !== null) {
      throw new AgentToolError(
        'ACTION_LEDGER_LEGACY',
        `动作 ${intent.behaviorId} ${intent.objectRef} 命中旧格式台账（无上下文字段）——只读保留待人工核对，`
          + '不自动重放也不自动重跑；确需重复同载荷业务动作时请用显式 operationId 发起新业务操作',
      )
    }
  }

  const existing = loadActionRecord(root, businessKey)
  if (existing !== null) {
    // M0-A：统一动作上下文校验——首次读台账先核对（校验先于回读成功与触发对账）
    if (existing.approvalContext !== contextDigest) {
      throw contextChangedError(businessKey)
    }
    if (existing.status === 'executing') {
      return handleInFlight(root, businessKey, conn, waitMs, contextDigest)
    }
    return { record: existing, replayed: true, note: replayNote(existing) }
  }

  // P0-1 提案强绑定：新执行（将产生外部效应）必须引用服务端保存的提案——缺失在原子占位之前
  // fail-closed 拒绝（零外部效应、无占位台账行）。上方既有台账回放/在途恢复与旧台账分支不受影响
  // （回读/对账不产生外部效应；旧台账行 proposalId 缺失只读保留、不自动补、不阻断对账）。
  if (proposal === null) {
    throw new AgentToolError(
      'PROPOSAL_REQUIRED',
      '执行业务动作必须引用服务端保存的动作提案（proposalId 缺失）——无提案不得产生外部效应；'
        + '请先对获准的复核决定创建动作提案（create_action_proposal / createActionProposal），再以该提案执行',
    )
  }

  // M0-A 正式动作总开关（缺省关闭）：formal 连接器派发前检查；回读/对账不受限（停用保留读取与对账能力）。
  // 演练/模拟连接器不受限，但结果须显式标注非真实业务成功（见 connectorNature / 工具渲染）。
  currentRuntimeContext().assertActive()
  if (identity.kind === 'formal' && !isFormalActionEnabled()) {
    throw new AgentToolError(
      'FORMAL_ACTION_DISABLED',
      '正式业务动作总开关未开启（缺省关闭）——formal 连接器动作一律拒绝（零外部效应）。'
        + 'M3 验收通过并经用户明确启用前保持关闭；演练/模拟连接器不受此限。',
    )
  }

  // 原子占位（跨会话/跨进程互斥）：SQLite 唯一约束 = 单派发者
  const actionId = `act-${businessKey.slice(0, 12)}`
  const intentDigest = digestAction({ behaviorId: intent.behaviorId, objectRef: intent.objectRef, payload: intent.payload })
  const base = {
    actionId,
    businessKey,
    approvalContext: contextDigest,
    connector: identity,
    ...(operationId !== undefined ? { operationId } : {}),
    behaviorId: intent.behaviorId,
    objectRef: intent.objectRef,
    payload: intent.payload,
    intentDigest,
    tenant: input.tenant ?? '',
    ...(proposal !== null ? { decisionId: proposal.decisionId, proposalId: proposal.proposalId } : {}),
  }
  const claim: ActionRecord = {
    ...base,
    status: 'executing',
    phase: 'claimed',
    approvalDigest: '',
    approvedAt: '',
    executedAt: '',
  }
  let current: ActionRecord
  try {
    current = saveActionRecord(root, claim, { createNew: true })
  } catch (e) {
    // 仅「占位已被并发方抢到」进入在途回读；同键不同载荷（ACTION_CONFLICT）与台账损坏等一律显式抛出
    if (e instanceof AgentToolError && e.code === 'ACTION_EXISTS') {
      return handleInFlight(root, businessKey, conn, waitMs, contextDigest)
    }
    throw e
  }

  // D 包：提案单次消费（占位成功即业务操作已开工；批准被拒也须新提案重新批准）
  if (proposal !== null) {
    try {
      actionStoreFor(root).consumeProposal(proposal.proposalId)
    } catch (e) {
      releaseClaim(root, businessKey)
      throw e
    }
  }

  // 批准卡（占位后）：同键并发第二路不会走到这里
  let grant: ApprovalGrant
  try {
    grant = await requestGrant(contextDigest)
    currentRuntimeContext().assertActive()
  } catch (e) {
    releaseClaim(root, businessKey) // 批准被拒：回收占位（无外部效应）
    throw e
  }

  // P0-3 审批后再核（TOCTOU 防换窗）：批准回执返回之后、持久 dispatched 相位之前逐项再核——
  // 提案状态/决定获准/运行指纹/可处置与模式/连接器身份/回执摘要一致/precheck，任一失败 →
  // DISPATCH_RECHECK_FAILED（零外部效应；占位如实结算为 failed 并留拒绝码——不静默删除、
  // 不自动复活占位；提案已消费，重试须新提案并重新批准）。
  try {
    await reverifyBeforeDispatch({
      root,
      proposal,
      intent,
      operationId,
      contextDigest,
      grant,
      connector: conn,
      actionId,
      businessKey,
      ...(current.version !== undefined ? { ledgerVersion: current.version } : {}),
    })
  } catch (e) {
    try {
      saveActionRecord(root, {
        ...current,
        status: 'failed',
        error: e instanceof Error ? e.message : String(e),
      })
    } catch {
      // 台账结算失败不掩盖原拒绝码（占位仍在 claimed，人工对账可见）
    }
    throw e
  }

  // 审查返工 minor-1：precheck 是秒级等待窗口（真实连接器为 HTTP 查询）——等待期间运行时停用
  // 须拒绝派发（停用仅限于 assertActive 检查生效）。与「批准等待中停用」同口径：
  // 回收无效应占位（releaseClaim）后抛 RUNTIME_DISPOSED，不得静默继续、不得产生外部效应。
  try {
    currentRuntimeContext().assertActive()
  } catch (e) {
    releaseClaim(root, businessKey)
    throw e
  }

  current = saveActionRecord(root, {
    ...current,
    approvalDigest: grant.approvalDigest,
    approvedAt: grant.approvedAt,
    ...(grant.approvedBy !== undefined ? { approvedBy: grant.approvedBy } : {}),
  })

  // 派发（先持久 dispatched 相位，再调连接器——崩溃窗口可对账）
  current = saveActionRecord(root, { ...current, phase: 'dispatched', executedAt: new Date().toISOString() })
  const dispatched = current

  let externalRef: string | undefined
  try {
    const out = await conn.execute(intent, actionId, businessKey)
    externalRef = out.externalRef
    let record: ActionRecord
    try {
      record = saveActionRecord(root, {
        ...dispatched,
        status: 'succeeded',
        externalRef,
      })
    } catch (e) {
      // 执行成功后 settle CAS 输给并发恢复方：重读台账定状态——外部已成功，不得把已成功报成冲突
      const settled = settledAfterCasLoss(root, businessKey, e)
      if (settled !== null) {
        return {
          record: settled,
          replayed: true,
          note: `${replayNote(settled)}——并发恢复方已定状态（本次外部已成功 ${externalRef}），按台账如实返回`,
        }
      }
      throw e
    }
    return { record, replayed: false }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    // 效应三分（R1）：带单号 = 效应已产生 → 补偿；显式无效应 → failed；其余 → 效应不明（对账）
    if (e instanceof ActionExecuteError) {
      let status: ActionStatus = 'compensated'
      let compensatedAt: string | undefined
      let compensationError: string | undefined
      try {
        await conn.compensate(intent, e.externalRef)
        compensatedAt = new Date().toISOString()
      } catch (compErr) {
        status = 'compensation-failed'
        compensationError = compErr instanceof Error ? compErr.message : String(compErr)
      }
      saveActionRecord(root, {
        ...dispatched,
        status,
        externalRef: e.externalRef,
        error,
        ...(compensatedAt !== undefined ? { compensatedAt } : {}),
        ...(compensationError !== undefined ? { compensationError } : {}),
      })
      throw new AgentToolError(
        'ACTION_FAILED',
        `动作执行失败（${status}，台账 ${actionId}）：${error}`,
      )
    }
    if (e instanceof ActionNoEffectError) {
      saveActionRecord(root, { ...dispatched, status: 'failed', error })
      throw new AgentToolError(
        'ACTION_FAILED',
        `动作执行失败（failed，台账 ${actionId}）：${error}`,
      )
    }
    // 超时/中断等效应不明：不写「无效应失败」、不补偿（无回执）——对账待核实
    try {
      saveActionRecord(root, {
        ...dispatched,
        status: 'unknown',
        error: `${error}（效应不明——待人工对账，不自动重试）`,
      })
    } catch (settleErr) {
      // 二次 settle 也撞 CAS：输方重读台账定状态（不裸抛 ACTION_LEDGER_CONFLICT、不把已定事实报成冲突）
      const settled = settledAfterCasLoss(root, businessKey, settleErr)
      if (settled !== null) {
        if (settled.status === 'succeeded') {
          return {
            record: settled,
            replayed: true,
            note: `${replayNote(settled)}——并发恢复方按外部回执定为成功，如实返回`,
          }
        }
        throw new AgentToolError(
          'ACTION_UNKNOWN_EFFECT',
          `动作执行中断（效应待核实，台账 ${actionId}）：并发恢复方已定为 ${settled.status}——按台账人工对账，不报冲突、不自动重试`,
        )
      }
      throw settleErr
    }
    throw new AgentToolError(
      'ACTION_UNKNOWN_EFFECT',
      `动作执行中断（效应待核实，台账 ${actionId}）：${error}——超时/中断不等于无副作用，须外部对账后再处置`,
    )
  }
}

/** 固定连接器实例（执行与补偿之间不换注册）。 */
function pinConnector(): ActionConnector {
  return actionState().connector
}

/**
 * 连接器性质标注（M0-A）：演练/模拟执行不得显示成真实业务成功。
 * 无 kind 标注的旧记录缺省按 simulated 展示（安全方向：不确认为正式业务前不得声称真实成功）；
 * dryrun → simulated:true；formal → simulated:false。
 */
export function connectorNature(identity: ConnectorIdentity): { kind: ConnectorKind; simulated: boolean } {
  const kind: ConnectorKind = identity.kind ?? (identity.id === 'dryrun' ? 'dryrun' : 'simulated')
  return { kind, simulated: kind !== 'formal' }
}
