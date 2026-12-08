/**
 * 实例级鉴权与业务策略（M1-C；接口基线 docs/design/bc-shared-interfaces.md）。
 *
 * 口径（方案 §6）：
 * - 授权判定六元组：`宿主用户身份 + 租户 + 业务角色 + 操作 + 目标实例 + 数据范围`。
 *   身份来自可信宿主或业务认证服务（迟到读取），**不来自工具参数**的 username/role/tenant。
 * - **三次不同检查**：类型存在 → 实例存在 → 当前用户有权操作目标实例；
 *   任一未过即拒绝（deny-by-default），三者不得合并成一次模糊判定。
 * - 覆盖读取、扩图、候选之外的关系/行为、载荷内对象、运行历史、导出和动作——
 *   不只检查 candidates。
 * - **批准卡不是授予业务权限的工具**：无权限时即使点允许也不执行（权限判定在批准之前，
 *   且派发前再次核验）。
 * - 宿主拿不到可信业务身份时正式模式保持关闭；不以自由字符串替代身份集成。
 * - 首期单用户、单业务租户，保留实例级权限检查（多租户规模化不在本轮）。
 * @module @dsh-onto/runtime/business-policy
 */
import { AgentToolError, isRecord } from './agent-policy.js'
import { createHash } from 'node:crypto'
import { listRunRecords, type OntologyPackage, type RunRecord, type RuntimeDataset } from '@dsh-onto/core'
import type { DataQuery } from './data-sources.js'
import { scopedRuntimeObject } from './context.js'

/** 业务操作面（授权判定入参；不进身份本体）。 */
export type BusinessOperation =
  | 'read'          // 读取数据/候选/特征
  | 'expand'        // 扩图（expand_entity 及 prep 扩图入参面）
  | 'related-read'  // 候选之外的关系/行为读取
  | 'history'       // 运行历史/审计导出
  | 'export'        // 导出
  | 'act'           // 业务动作（execute_behavior_action 及后续正式动作）

/**
 * 可信业务身份（宿主/业务认证服务产出）。
 * userId/tenant/roles 一律取自可信源——工具参数自称的身份无效（见 resolveIdentity）。
 */
export interface BusinessIdentity {
  /** 宿主可信用户 id。 */
  userId: string
  /** 业务租户。 */
  tenant: string
  /** 业务角色集合（如 analyst / reviewer）。 */
  roles: string[]
  /** 数据范围：允许取数/读取的对象类型与实例过滤。 */
  dataScope: BusinessDataScope
  /**
   * 显式多案授权（吸收清单 P1-4 缺口4，对齐 crewpal"跨案须多案授权"）：
   * 跨案/跨域分析（如同一对比涉及两个业务包）须在此逐案列出；缺省 = 单案授权，
   * 任何跨案操作拒绝。
   */
  authorizedCases?: string[]
}

/**
 * 数据范围两态语义（吸收清单 P1-4，Auto Ontology `dal/users.py` 防混淆同判）：
 * - `objectTypes` **缺省** = 不限域（不按类型收窄）；
 * - `objectTypes: []` **空白名单 = 拒一切**（empty predicate matches nothing）。
 * 两态语义相反，禁止混用——混用就是访问控制 bug（"不限域"被当"拒一切"放行/反向）。
 */
export interface BusinessDataScope {
  /** 类型白名单：缺省 = 不限域；`[]` = 拒一切（空白名单）；非空 = 只准列出的类型。 */
  objectTypes?: string[]
  /** 实例过滤（前缀匹配；缺省不过滤）。 */
  instanceFilter?: string
}

/** 实例是否在数据范围内（authorize / 模型可见域裁剪共用单点，防口径漂移）。 */
export function inDataScope(scope: BusinessDataScope, type: string, instance: string): boolean {
  const types = scope.objectTypes
  if (types !== undefined && !types.includes(type)) return false
  if (scope.instanceFilter !== undefined && scope.instanceFilter !== '' && !instance.startsWith(scope.instanceFilter)) {
    return false
  }
  return true
}

/** 目标实例引用（授权判定入参）：类型 + 实例段（TYPE:instance 解析后）。 */
export interface TargetRef {
  type: string
  instance: string
}

/** 三次独立检查的证据面（调用方提供——类型/实例存在性由本体与数据面回答）。 */
export interface ExistenceChecks {
  /** 类型存在（O1 类型 id 在本体中）。 */
  typeExists: (type: string) => boolean
  /** 实例存在（在数据集/图/连接器可见面中）。 */
  instanceExists: (type: string, instance: string) => boolean
}

/** 操作 → 所需角色（业务策略配置；缺省 = 读面任何已识别角色可做，动作面需显式角色）。 */
const OPERATION_ROLES: Record<BusinessOperation, string[] | null> = {
  read: null,
  expand: null,
  'related-read': null,
  history: null,
  export: ['analyst', 'reviewer'],
  act: ['analyst'],
}

/**
 * 授权判定（六元组合一入口）：三次检查 + 角色 + 数据范围。
 * 返回 undefined = 放行；返回拒绝语 = 拒绝（含机器可读码前缀）。
 */
export function authorize(
  identity: BusinessIdentity,
  operation: BusinessOperation,
  target: TargetRef | null,
  checks: ExistenceChecks,
): string | undefined {
  // 检查一：类型存在（target 为 null 的操作（history）跳过实例面，但仍过身份/角色）
  if (target !== null && !checks.typeExists(target.type)) {
    return `OBJECT_NOT_GRANTED: 类型不存在 ${target.type}（类型存在性检查未过）`
  }
  // 检查二：实例存在
  if (target !== null && !checks.instanceExists(target.type, target.instance)) {
    return `OBJECT_NOT_GRANTED: 实例不存在 ${target.type}:${target.instance}（实例存在性检查未过）`
  }
  // 检查三：当前用户有权操作目标实例（角色 + 数据范围）
  const required = OPERATION_ROLES[operation]
  if (required !== null && !required.some((r) => identity.roles.includes(r))) {
    return `OBJECT_NOT_GRANTED: 操作 ${operation} 需要角色 ${required.join('/')}（当前 ${identity.roles.join('/') || '无'}）`
  }
  if (target !== null) {
    const scope = identity.dataScope
    const types = scope.objectTypes
    if (types !== undefined && !types.includes(target.type)) {
      return `OBJECT_NOT_GRANTED: ${target.type} 不在数据范围（dataScope.objectTypes${types.length === 0 ? ' 空白名单=拒一切；不限域请省略 objectTypes' : ''}）`
    }
    if (scope.instanceFilter !== undefined && scope.instanceFilter !== '') {
      // 受限实例过滤表达（前缀匹配；不引入任意表达式执行）
      if (!target.instance.startsWith(scope.instanceFilter)) {
        return `OBJECT_NOT_GRANTED: 实例 ${target.instance} 不满足数据范围实例过滤（${scope.instanceFilter}*）`
      }
    }
  }
  return undefined
}

/**
 * 模型可见域裁剪（吸收清单 P1-4 缺口3，Auto Ontology PII 值级抑制思路）：
 * **进上下文当刻扣留**——传给 LLM/模型面的实体按授权域裁剪，越权实体及触碰**已知越权端点**
 * 的关系/行为/候选整条不进上下文（不是过滤最终答案）；裁剪计数随结果上墙（扣留显式，
 * 不静默缩小）。派生特征由调用方在裁剪后数据上重算——越权贡献不进派生面。
 *
 * 两态防混淆（同 dataScope 语义）：**端点缺席 ≠ 越权**——悬空引用（对象不在数据集）不是
 * 越权证据，不扣留不计数（缺数口径由 truncated/pendingChecks 上墙，不在授权面冒充越权
 * 扣留）；越权触碰只认「数据集内已知且不在授权域」的对象，withheld 计数恒等于越权扣留。
 * identity 为 null（explore 无身份）→ 不裁剪（该通道降级轴另行上墙，见 requireBizAuth）。
 */
export function clipDatasetForScope(
  identity: BusinessIdentity | null,
  dataset: RuntimeDataset,
): { dataset: RuntimeDataset; withheld: { objects: number; relations: number; behaviors: number; candidates: number } } {
  if (identity === null) {
    return {
      dataset,
      withheld: { objects: 0, relations: 0, behaviors: 0, candidates: 0 },
    }
  }
  const scope = identity.dataScope
  const objects = dataset.objects.filter((o) => inDataScope(scope, o.type, o.id))
  const kept = new Set(objects.map((o) => o.id))
  const outOfScope = new Set(dataset.objects.map((o) => o.id).filter((id) => !kept.has(id)))
  // 越权触碰 = 端点在数据集内已知且未授权；悬空引用（端点不在数据集）不触碰任何越权数据
  //（两态防混淆：缺席 ≠ 越权）——不扣留不计数，与 expandEntity「行为引用命中即保留」同口径。
  const touchesOutOfScope = (ref: unknown): boolean => outOfScope.has(String(ref))
  const relations = dataset.relations.filter((r) => !touchesOutOfScope(r.from) && !touchesOutOfScope(r.to))
  const behaviors = (dataset.behaviors ?? []).filter(
    (b) => !touchesOutOfScope(b.anchorRef) && !touchesOutOfScope(b.objectRef),
  )
  const candidates = dataset.candidates.filter((c) => !touchesOutOfScope(c.objectRef))
  return {
    dataset: { ...dataset, objects, relations, behaviors, candidates },
    withheld: {
      objects: dataset.objects.length - objects.length,
      relations: dataset.relations.length - relations.length,
      behaviors: (dataset.behaviors?.length ?? 0) - behaviors.length,
      candidates: dataset.candidates.length - candidates.length,
    },
  }
}

/**
 * 跨案显式多案授权（吸收清单 P1-4 缺口4，对齐 crewpal"跨案须多案授权"）：
 * 一次分析触及多个业务包（case = 包名）即跨案——须 identity.authorizedCases 逐案授权，
 * 缺省单案授权一律拒绝。单案操作不受影响。
 */
export function assertCrossCaseAccess(identity: BusinessIdentity, cases: readonly string[]): void {
  const unique = [...new Set(cases.filter((c) => typeof c === 'string' && c !== ''))]
  if (unique.length <= 1) return
  const granted = identity.authorizedCases ?? []
  const missing = unique.filter((c) => !granted.includes(c))
  if (missing.length > 0) {
    throw new AgentToolError(
      'OBJECT_NOT_GRANTED',
      `跨案分析需要显式多案授权（authorizedCases）：[${unique.join(', ')}] 中 ${missing.join(', ')} 未授权`
        + '——跨案须多案授权，缺省单案授权不得开展跨案分析',
    )
  }
}

/** 身份提供者（宿主/业务认证服务迟到读取；拿不到 → null = 正式模式保持关闭）。 */
export type IdentityProvider = () => BusinessIdentity | null | undefined

/**
 * 业务策略面：身份解析 + 授权判定 + 正式模式门。
 * 身份只经 provideIdentity 解析（宿主可信源），不读工具参数。
 */
export class BusinessPolicy {
  private provider: IdentityProvider | null = null

  /** 登记可信身份提供者（部署适配器/宿主服务接线；重复登记覆盖——部署期一次）。 */
  setIdentityProvider(provider: IdentityProvider | null): void {
    this.provider = provider
  }

  /**
   * 解析可信业务身份。服务缺席/异常/未登记 → null（正式模式保持关闭，
   * 不以自由字符串替代身份集成；不靠模型声明判身份）。
   */
  resolveIdentity(): BusinessIdentity | null {
    if (this.provider === null) return null
    try {
      const id = this.provider()
      if (id === undefined || id === null) return null
      const scope = isRecord(id.dataScope) ? (id.dataScope as { objectTypes?: unknown; instanceFilter?: unknown }) : null
      if (
        !isRecord(id)
        || typeof id.userId !== 'string' || id.userId === ''
        || typeof id.tenant !== 'string' || id.tenant === ''
        || !Array.isArray(id.roles) || !id.roles.every((r) => typeof r === 'string')
        || scope === null
        // objectTypes 两态：缺省=不限域、[]=拒一切、非空=白名单——只禁第三态（非数组/非字符串）
        || (scope.objectTypes !== undefined
          && (!Array.isArray(scope.objectTypes) || !scope.objectTypes.every((t) => typeof t === 'string')))
      ) {
        return null // 形状非法 = 身份不可信（fail-closed）
      }
      return id as unknown as BusinessIdentity
    } catch {
      return null // 提供者异常 = 身份不可确认（fail-closed，不冒充）
    }
  }

  /**
   * 授权（解析身份 + 三次检查合一）。身份不可确认 → 拒绝开展受控业务
   * （方案 §4「新业务会话身份不能确认时拒绝开展受控业务」）。
   */
  authorize(
    operation: BusinessOperation,
    target: TargetRef | null,
    checks: ExistenceChecks,
  ): string | undefined {
    const identity = this.resolveIdentity()
    if (identity === null) {
      return 'OBJECT_NOT_GRANTED: 业务身份不可确认（可信宿主/认证服务缺席）——拒绝开展受控业务，不靠模型声明判身份'
    }
    return authorize(identity, operation, target, checks)
  }
}

/**
 * 迟到读取的宿主账号 userId 解析（可信宿主会话；方案「身份来自可信宿主或业务认证服务（迟到读取）」）：
 * 账号服务是异步 API 而授权入口是同步的——首次调用发起解析并返回 null（身份暂不可确认，
 * 受控面照 fail-closed），解析落地后供后续调用缓存使用。解析得空/失败不落定、下轮再试，
 * 不以自由字符串冒充身份。minRetryMs 抑制未登录时的回源风暴（缺省 0 = 每轮可重试）。
 */
export function createLazyUserResolver(
  fetch: () => Promise<string | null>,
  minRetryMs = 0,
  now: () => number = Date.now,
): () => string | null {
  let cached: string | null = null
  let inflight = false
  let lastAttemptAt = Number.NEGATIVE_INFINITY
  return () => {
    if (cached !== null) return cached
    if (!inflight && now() - lastAttemptAt >= minRetryMs) {
      inflight = true
      lastAttemptAt = now()
      fetch()
        .then((id) => {
          if (typeof id === 'string' && id !== '') cached = id
        })
        .catch(() => { /* 服务缺席/异常：迟到读取下轮再试，不冒充身份 */ })
        .finally(() => {
          inflight = false
        })
    }
    return null
  }
}

/** Stateless API facade; each host owns its identity provider. */
export const businessPolicy = scopedRuntimeObject(Symbol('businessPolicy'), () => new BusinessPolicy())

export function requireBusinessIdentity(operation: BusinessOperation): BusinessIdentity {
  const identity = businessPolicy.resolveIdentity()
  if (identity === null || identity.roles.length === 0) {
    throw new AgentToolError('OBJECT_NOT_GRANTED', 'Business identity is unavailable')
  }
  const denial = authorize(identity, operation, null, {
    typeExists: () => false, instanceExists: () => false,
  })
  if (denial !== undefined) throw new AgentToolError('OBJECT_NOT_GRANTED', denial)
  return identity
}

export function scopeDataQuery(identity: BusinessIdentity, query: DataQuery): DataQuery {
  const { objectTypes, instanceFilter } = identity.dataScope
  // 两态语义（Auto Ontology dal/users.py 防混淆同判）：[] 空白名单 = 拒一切（连"全部类型"
  // 查询也拒——empty predicate matches nothing）；缺省 = 不限域。
  if (objectTypes !== undefined && objectTypes.length === 0) {
    throw new AgentToolError(
      'OBJECT_NOT_GRANTED',
      'Requested object type is outside the business scope (empty whitelist denies all; omit objectTypes for unscoped)',
    )
  }
  if (objectTypes !== undefined && query.objectTypes?.some(t => !objectTypes.includes(t))) {
    throw new AgentToolError('OBJECT_NOT_GRANTED', 'Requested object type is outside the business scope')
  }
  if (instanceFilter && query.instanceIds?.some(id => !id.startsWith(instanceFilter))) {
    throw new AgentToolError('OBJECT_NOT_GRANTED', 'Requested instance is outside the business scope')
  }
  return { ...query, objectTypes: query.objectTypes?.length ? query.objectTypes : (objectTypes ?? []) }
}

export function assertBusinessDataset(identity: BusinessIdentity, pkg: OntologyPackage, dataset: RuntimeDataset): void {
  const types = new Set(pkg.objects.map(o => o.id))
  const objects = new Map(dataset.objects.map(o => [o.id, o]))
  const checks: ExistenceChecks = {
    typeExists: type => types.has(type),
    instanceExists: (type, id) => objects.get(id)?.type === type,
  }
  const check = (type: string, instance: string) => {
    const denial = authorize(identity, 'read', { type, instance }, checks)
    if (denial !== undefined) throw new AgentToolError('OBJECT_NOT_GRANTED', denial)
  }
  const ref = (value: string) => {
    const object = objects.get(value)
    if (object) check(object.type, object.id)
    else {
      const target = parseTargetRef(value)
      check(target.type, target.instance)
    }
  }
  for (const object of dataset.objects) check(object.type, object.id)
  for (const relation of dataset.relations) { ref(relation.from); ref(relation.to) }
  for (const candidate of dataset.candidates) ref(candidate.objectRef)
  for (const behavior of dataset.behaviors ?? []) { ref(behavior.anchorRef); ref(behavior.objectRef) }
}

/** Conservative legacy policy: only the same owner and effective scope may reopen a bound run. */
export function runAccessBinding(identity: BusinessIdentity): string {
  return createHash('sha256').update(JSON.stringify([
    identity.tenant, identity.userId,
    // 两态语义：undefined（不限域）与 []（拒一切）绑定指纹不得相同——以 null/数组 区分
    identity.dataScope.objectTypes === undefined
      ? null
      : [...new Set(identity.dataScope.objectTypes)].sort(),
    identity.dataScope.instanceFilter ?? '',
  ])).digest('hex')
}

export function assertBusinessRun(identity: BusinessIdentity, run: RunRecord): RunRecord {
  if (run.accessBinding !== runAccessBinding(identity)) {
    throw new AgentToolError('OBJECT_NOT_GRANTED', 'Run is not accessible to the current business identity and scope')
  }
  return run
}

/** 报表页访问面（chat-run-report S2.7）：strict 下 accessBinding 必须相符（RunRecord 同口径）。 */
export function assertBusinessReportPage(
  identity: BusinessIdentity,
  page: { accessBinding?: string },
): void {
  if (page.accessBinding !== runAccessBinding(identity)) {
    throw new AgentToolError(
      'OBJECT_NOT_GRANTED',
      'Report page is not accessible to the current business identity and scope',
    )
  }
}

/**
 * explore 无身份通道显式策略（吸收清单 P1-4 缺口2）：身份缺席时 explore 读面的处置
 * 必须是**显式决策**而非隐式跳过——
 * - `allow-degraded`（缺省，现状口径）：放行，但结果带未核验降级轴（dataStatus=unverified/
 *   conditional、pendingVerification）不冒充可信分析；
 * - `deny`：收紧为拒答（高敏部署可选）。
 */
export type ExploreNoIdentityPolicy = 'allow-degraded' | 'deny'

let exploreNoIdentityPolicy: ExploreNoIdentityPolicy = 'allow-degraded'

/** 设置 explore 无身份处置策略（部署期一次；缺省 allow-degraded = 现状行为）。 */
export function setExploreNoIdentityPolicy(policy: ExploreNoIdentityPolicy): void {
  exploreNoIdentityPolicy = policy
}

export function getExploreNoIdentityPolicy(): ExploreNoIdentityPolicy {
  return exploreNoIdentityPolicy
}

/**
 * 业务授权入口门（六元组接线面）：可解析身份 → 全量 {@link authorize}（三查 + 角色 + dataScope），
 * 拒绝抛 {@link AgentToolError} `OBJECT_NOT_GRANTED`（批准卡不是授予权限的工具——权限判定在批准之前）。
 *
 * WHY（身份不可解析口径）：act / export / history / formal-read 一律拒绝（正式模式保持关闭，
 * 宿主拿不到可信业务身份时不以自由字符串替代身份集成）；explore 的 read / expand / related-read
 * 按 {@link ExploreNoIdentityPolicy} 显式处置（缺省放行 + 未核验降级轴上墙，可收紧为拒答），
 * 不冒充可信分析。`opts.analysisMode='formal'` 的读面视同 formal-read。
 */
export function requireBizAuth(
  operation: BusinessOperation,
  target: TargetRef | null,
  checks: ExistenceChecks,
  opts?: { analysisMode?: 'formal' | 'explore' },
): void {
  const identity = businessPolicy.resolveIdentity()
  if (identity === null) {
    const readFamily = operation === 'read' || operation === 'expand' || operation === 'related-read'
    const formal = opts?.analysisMode === 'formal'
    if (!readFamily || formal) {
      throw new AgentToolError(
        'OBJECT_NOT_GRANTED',
        `业务身份不可确认（可信宿主/业务认证服务缺席）——${operation}${formal ? '（formal 正式模式）' : ''}`
          + '一律拒绝（正式模式保持关闭）；explore 读面（read/expand/related-read）按显式策略处置',
      )
    }
    if (exploreNoIdentityPolicy === 'deny') {
      throw new AgentToolError(
        'OBJECT_NOT_GRANTED',
        `业务身份不可确认 + explore 无身份策略=deny——${operation} 拒绝（收紧部署；放行请设 allow-degraded）`,
      )
    }
    // allow-degraded：放行但降级轴上墙（dataStatus=unverified/conditional、pendingVerification）
    return
  }
  const denial = authorize(identity, operation, target, checks)
  if (denial !== undefined) {
    throw new AgentToolError('OBJECT_NOT_GRANTED', denial)
  }
}

/** 解析 TYPE:instance 目标引用（授权判定入参；非法形态 → INVALID_ARGS）。 */
export function parseTargetRef(objectRef: string): TargetRef {
  const i = objectRef.indexOf(':')
  if (i <= 0) {
    throw new AgentToolError('INVALID_ARGS', `目标引用非法（须为 TYPE:instance）: ${objectRef}`)
  }
  const type = objectRef.slice(0, i)
  const instance = objectRef.slice(i + 1)
  if (instance === '' || /[\s:]/.test(instance)) {
    throw new AgentToolError('INVALID_ARGS', `目标引用非法（实例段）: ${objectRef}`)
  }
  return { type, instance }
}

/** 数据面实例面（act 目标的 ExistenceChecks.instanceExists 证据）：运行台账候选对象Ref 并集。 */
export function runPlaneInstances(root: string): Set<string> {
  const refs = new Set<string>()
  for (const rec of listRunRecords(root)) {
    for (const c of rec.result.candidates ?? []) {
      if (typeof c.objectRef === 'string' && c.objectRef !== '') refs.add(c.objectRef)
    }
  }
  return refs
}

/**
 * act 面 ExistenceChecks（包对象表 + 数据面实例）：类型 = 包内 O1 对象类型（无包时以数据面类型佐证）；
 * 实例 = 运行台账候选对象Ref 并集（动作目标须是分析面可见实例）。对账面以动作台账记录本体补充为
 * 存在性证据（执行时已过锚点/收权校验），仍过身份/角色/dataScope。
 */
export function actChecks(pkgObjects: ReadonlySet<string> | null, plane: ReadonlySet<string>, selfRef?: string) {
  return {
    typeExists: (t: string) =>
      (pkgObjects?.has(t) ?? false)
      || [...plane].some((r) => r.startsWith(`${t}:`))
      || (selfRef !== undefined && selfRef.startsWith(`${t}:`)),
    // 候选 objectRef 常为裸实例（ACCT-001）；动作锚点为 TYPE:instance。
    // 平面证据接受两种形态——实例须在分析面可见（typeExists 另行过包对象表）。
    instanceExists: (t: string, i: string) =>
      plane.has(`${t}:${i}`)
      || plane.has(i)
      || selfRef === `${t}:${i}`
      || selfRef === i,
  }
}
