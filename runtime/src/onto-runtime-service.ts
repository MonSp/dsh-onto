/**
 * ontoRuntime wire service + profile data-dir resolution (M2: shared by backend and AML hosts).
 * No auto-assembly — hosts register this plugin explicitly inside a RuntimeContext.
 * @module @dsh-onto/runtime/onto-runtime-service
 */
import { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteErrorDetailsMap } from '@deepseek-ai/dsh-typert-protocol'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  KnowledgeStore,
  PackageStoreError,
  PackageWorkspace,
  auditImportsDir,
  buildDiffTable,
  buildRunRecord,
  buildRunReport,
  buildAuditReviewView,
  checkAnswerable,
  compareRunRecords,
  detectAuditPackageRunId,
  expandEntity,
  experienceFromRun,
  goldenDigest,
  importAuditPackageFiles,
  isSafeRunId,
  judgeRun,
  listEvalLedger,
  listExperienceNotes,
  listReportPages,
  loadExperienceNote,
  loadPackage,
  loadReportPage,
  loadRunRecord,
  listRunRecords,
  readAuditImportBinding,
  readPackageMeta,
  reviewExperienceNote,
  runScenario,
  saveExperienceNote,
  saveRunRecord,
  trialRuleConfigFromDrafts,
  verifyDerived,
  writeAuditImportBinding,
  type A2uiSurfaceMessage,
  type AnswerJudgeResult,
  type AnswerabilityReport,
  type AuditImportResult,
  type AuditReviewView,
  type DataBasisInput,
  type EvalJudgmentEntry,
  type ExpandResult,
  type ExperienceNote,
  type MappingEvidenceInput,
  type OntologyPackage,
  type ReportPage,
  type ReportSurfaceSource,
  type RunDiff,
  type RunRecord,
  type RunReport,
  type RuntimeDataset,
  type ScenarioRunResult,
  type TrustRoot,
  type JsonValue,
} from '@dsh-onto/core'
import { runtimeContextForHost } from './context.js'
import { AgentToolError, answerabilityGate, isRecord, validateEntities, validateTrialDraftIds } from './agent-policy.js'
import { actionDigest } from './agent-approval.js'
import {
  adjudicateClaimedOrphanAction,
  approvalContextDigest,
  connectorNature,
  currentConnectorIdentity,
  digestAction,
  executeBehaviorAction,
  reconcileActionRecord,
  validateActionIntent,
  type ActionIntent,
} from './action-executor.js'
import { checkGrant, readToolContracts } from './agent-grants.js'
import { consumeUiApprovalChallenge, issueUiApprovalChallenge } from './ui-approval.js'
import { dataSources } from './data-sources.js'
import { createMappedDataConnector } from './data-source-map.js'
import { actionStoreFor, type ActionProposal, type ReviewDecision, type StoredActionRecord } from './action-store.js'
import { isStrictReleaseMode, ReleaseStore } from './release-store.js'
import { buildReleaseBundle, buildReleaseManifest, ReleaseError } from './release.js'
import {
  actChecks,
  assertBusinessDataset, assertBusinessReportPage, assertBusinessRun, parseTargetRef,
  requireBusinessIdentity, requireBizAuth, runAccessBinding, runPlaneInstances, scopeDataQuery,
} from './business-policy.js'
import {
  assertProposalGate,
  bridgeExperienceFromDecision,
  exportRunAuditPackage,
  persistReviewDecision,
  requireAuditHostId,
  requireReviewerHostId,
  validateReviewDecision,
  type ExperienceBridgeResult,
} from './review-decision.js'
import {
  abstractExperienceInto,
  applyProjectFeatures,
  browseDatasetPage,
  readOwnVersion,
  resolveRunReportSurface,
  runReplayAcceptance,
  validateRecipes,
  validateRefillsRunId,
  validateRunSeedIds,
  type ProjectFeaturesResult,
} from './agent-tools.js'
import {
  loadSourceConfigs,
  parseControlledBaseUrl,
  parseSourceKind,
  parseTokenEnvName,
  resolveTokenEnv,
  upsertSourceConfig,
} from './source-config.js'

/** wire 错误 details：origCode 保留业务机器码（REVIEW_* / INVALID_ARGS…），便于 UI 展示。 */
type OntoErrorDetails = { origCode?: string }

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'onto/not-found': OntoErrorDetails
    'onto/bad-request': OntoErrorDetails
    'onto/conflict': OntoErrorDetails
    'onto/readonly': OntoErrorDetails
    'onto/drift': OntoErrorDetails
    'onto/issue-gate': OntoErrorDetails
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    ontoRuntime: OntoRuntime
  }
}

/** Structural slice of the host profile context (avoids a dsh-profile dep). */
interface ProfileContextLike {
  readonly dir?: unknown
}

/**
 * Resolve the profile data directory (`<profileDir>/dsh-onto`).
 * Best-effort via the root provide store; fails loud when unavailable.
 */
export function resolveDataDir(ctx: Context): string {
  let profile: ProfileContextLike | undefined
  try {
    profile = ctx[Context.root].get('profileContext') as ProfileContextLike | undefined
  } catch {
    profile = undefined
  }
  const base = profile?.dir
  if (!base || typeof base !== 'string') {
    throw new Error('profileContext.dir unavailable; cannot locate dsh-onto data directory')
  }
  return join(base, 'dsh-onto')
}

function ontoError(code: keyof RemoteErrorDetailsMap, message: string, origCode?: string): RemoteError {
  return new RemoteError(code, message, origCode !== undefined ? { origCode } : {})
}

function toRemoteError(e: unknown): RemoteError {
  if (e instanceof RemoteError) return e
  const message = e instanceof Error ? e.message : String(e)
  const code =
    typeof e === 'object' && e !== null && 'code' in e ? String((e as { code: unknown }).code) : ''
  if (code === 'PACKAGE_READONLY' || code === 'PACKAGE_ISSUE_REQUIRES_HUMAN') {
    return ontoError('onto/readonly', message, code || undefined)
  }
  if (code === 'PACKAGE_EXISTS') return ontoError('onto/conflict', message, code || undefined)
  if (code.startsWith('ISSUE_GATE')) return ontoError('onto/issue-gate', message, code || undefined)
  if (code === 'DERIVED_DRIFT') return ontoError('onto/drift', message, code || undefined)
  if (/not found|NOT_FOUND/.test(code + message)) return ontoError('onto/not-found', message, code || undefined)
  // 发布台账业务码（交付线）：冲突单独映射；其余 RELEASE_* 保持业务码可回指
  if (code === 'RELEASE_CONFLICT') return ontoError('onto/conflict', message, code || undefined)
  if (code.startsWith('RELEASE_')) return ontoError('onto/bad-request', message, code || undefined)
  return ontoError('onto/bad-request', message, code || undefined)
}

function guard<T>(fn: () => T): T {
  try {
    return fn()
  } catch (e) {
    throw toRemoteError(e)
  }
}

/**
 * runId 路径段复核（与 core runstore 同口径；本层独立过一遍，不依赖调用顺序——
 * 治理链文件名直拼 runId 前必须先验，防路径段注入写出工作区外）。
 */
function requireSafeRunId(runId: unknown): string {
  if (!isSafeRunId(runId)) {
    throw new AgentToolError('INVALID_ARGS', `runId 非法（须为单段安全路径）: ${String(runId)}`)
  }
  return runId
}

/**
 * Keep Remote prototype markers intact while binding invocation ownership.
 *
 * A1 typert：generator 的 gatewayServiceBinding 只认**直接**继承 TypertRemoteService
 * （`super(ctx, 'key')` 字面量直写），故 7 个 wire 服务类改为直接 extends 后，在各自
 * 构造 `super(ctx, key)` 之后调用本函数补 `remoteExport*` 的 runtime.bind——行为与原
 * RuntimeRemoteService 基类逐字一致（同原型遍历、同绑定时机：构造体其余语句之前）。
 */
export function bindRemoteExports(instance: object, ctx: Context): void {
  const runtime = runtimeContextForHost(ctx[Context.root])
  const prototype = Object.getPrototypeOf(instance)
  for (const name of Object.getOwnPropertyNames(prototype)) {
    if (!name.startsWith('remoteExport')) continue
    const method = Reflect.get(prototype, name)
    if (typeof method === 'function') {
      Object.defineProperty(instance, name, { value: runtime.bind(method), configurable: true, writable: true })
    }
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * ontoRuntime —— 场景执行
 * ═══════════════════════════════════════════════════════════════════════════ */

export class OntoRuntime extends TypertRemoteService {
  private readonly ws: PackageWorkspace
  private readonly releases: ReleaseStore
  private readonly strict: boolean
  /** 数据根（source-configs.json 等部署配置面落点；ws.root = <dataDir>/workspace）。 */
  private readonly dataDir: string

  constructor(ctx: Context) {
    super(ctx, 'ontoRuntime')
    bindRemoteExports(this, ctx)
    const dataDir = resolveDataDir(ctx)
    this.dataDir = dataDir
    this.strict = runtimeContextForHost(ctx[Context.root]).run(isStrictReleaseMode)
    this.ws = new PackageWorkspace(join(dataDir, 'workspace'))
    this.releases = new ReleaseStore({
      root: join(dataDir, 'releases'),
      workspace: this.ws,
      versions: { core: readOwnVersion('core'), runtime: readOwnVersion('runtime') },
      requireActive: this.strict,
    })
  }

  /**
   * 受控数据源登记面（issue #30 WP-B 页面选源跑批）：按包过滤返回 source-configs 摘要。
   * 只读、最小披露——不返回 apiBaseUrl / apiTokenEnv（部署配置细节不过页面）。
   * 配置损坏 fail-loud（不静默空表）；active 绑定口径与 listScenarios 同。
   */
  @Remote('listSourceConfigs')
  async remoteExportListSourceConfigs(request: { name: string; version: string }): Promise<{
    sources: Array<{
      sourceId: string
      package: { name: string; version: string }
      sourceKind: 'simulated' | 'formal'
      registeredAt: string
    }>
  }> {
    return guard(() => {
      this.assertActive(request.name, request.version)
      const sources = loadSourceConfigs(this.dataDir)
        .filter((c) => c.package.name === request.name && c.package.version === request.version)
        .map((c) => ({
          sourceId: c.sourceId,
          package: c.package,
          sourceKind: c.sourceKind,
          registeredAt: c.registeredAt,
        }))
      return { sources }
    })
  }

  @Remote('listScenarios')
  async remoteExportListScenarios(request: { name: string; version: string }): Promise<{
    scenarios: Array<{
      id: string
      name: string
      goal: string
      boundary: string
      /** 随包默认报表页契约（O3 预置；缺省无 = 运行面用 buildDefaultReportSurface）。 */
      reportSurface?: A2uiSurfaceMessage
      /** 场景是否声明 prep.expand（可收 seedIds）；缺 seedIds 补数预填据此门控。 */
      hasExpand: boolean
    }>
  }> {
    return guard(() => {
      this.assertActive(request.name, request.version)
      const pkg = loadPackage(this.ws.versionDir(request.name, request.version))
      return {
        scenarios: pkg.scenarios.map((s) => ({
          id: s.id,
          name: s.name,
          goal: s.goal,
          boundary: s.boundary,
          ...(s.reportSurface !== undefined ? { reportSurface: s.reportSurface } : {}),
          hasExpand: s.prep?.expand !== undefined,
        })),
      }
    })
  }

  /** M4 活动版本绑定：指针存在时新运行只认活动版（ReleaseError → Remote）。 */
  private assertActive(name: string, version: string): void {
    try {
      this.releases.assertActiveBinding(name, version)
    } catch (e) {
      if (e instanceof ReleaseError) {
        throw ontoError(
          e.code === 'RELEASE_VERSION_NOT_ACTIVE' || e.code === 'RELEASE_NOT_ACTIVE'
            ? 'onto/conflict'
            : 'onto/bad-request',
          e.message,
          e.code,
        )
      }
      throw e
    }
  }

  @Remote('checkAnswerable')
  async remoteExportCheckAnswerable(request: {
    name: string
    version: string
    scenarioId: string
    /** 内联 RuntimeDataset（可选）：给出时按实例覆盖度判定特征/对象面。 */
    dataset?: RuntimeDataset
    /** 问题解析出的场景输入值（可选）：给出时校验必填输入齐备。 */
    inputs?: Record<string, string | number>
    question?: string
    threshold?: number
    /** 问题中的具名常量（可选，调用方抽取后传入）：值级覆盖计入实体轴（二轮深比口径）。 */
    entities?: string[]
  }): Promise<AnswerabilityReport> {
    return guard(() => {
      // M4 活动版本绑定（审查修复）：与同族包级 remote 同口径——未激活/非活动版本不得被探测可答性
      this.assertActive(request.name, request.version)
      // 入参形制 fail-loud（与工具面 answerabilityForTool 同口径）：threshold 非有限数/越界（负值/超 1）
      // / inputs 非标量字典一律拒——直透 core 会隐式强转谎报可答（threshold=false/"0"/-1 等）或崩（inputs=null）。
      if (
        request.threshold !== undefined && request.threshold !== null
        && (typeof request.threshold !== 'number' || !Number.isFinite(request.threshold)
          || request.threshold < 0 || request.threshold > 1)
      ) {
        throw new AgentToolError('INVALID_ARGS', 'threshold 须为 [0,1] 内有限数（coverage 阈值域）')
      }
      if (request.inputs !== undefined && request.inputs !== null) {
        if (!isRecord(request.inputs)) {
          throw new AgentToolError('INVALID_ARGS', 'inputs 必须是 JSON 对象（name→值）')
        }
        for (const [k, v] of Object.entries(request.inputs)) {
          if (!((typeof v === 'string' && v !== '') || (typeof v === 'number' && Number.isFinite(v)))) {
            throw new AgentToolError('INVALID_ARGS', `inputs.${k} 须为非空字符串或有限数`)
          }
        }
      }
      const dir = this.ws.versionDir(request.name, request.version)
      const pkg = loadPackage(dir)
      let dataset: RuntimeDataset | undefined
      if (request.dataset !== undefined && request.dataset !== null) {
        // 与 runScenario 内联通道同口径：wire 入参是外部请求，不得自称 connector
        dataset = { ...(request.dataset as RuntimeDataset), provenance: 'inline' }
        const identity = this.strict ? requireBusinessIdentity('read') : undefined
        if (identity) assertBusinessDataset(identity, pkg, dataset)
      }
      const entities = validateEntities(request.entities)
      return checkAnswerable(pkg, request.scenarioId, {
        ...(dataset !== undefined ? { dataset } : {}),
        ...(request.inputs !== undefined && request.inputs !== null ? { inputs: request.inputs } : {}),
        ...(request.question !== undefined ? { question: request.question } : {}),
        ...(request.threshold !== undefined && request.threshold !== null ? { threshold: request.threshold } : {}),
        ...(entities !== undefined ? { entities } : {}),
      })
    })
  }

  @Remote('runScenario')
  async remoteExportRunScenario(request: {
    name: string
    version: string
    scenarioId: string
    dataset?: RuntimeDataset
    /** M1-B 正式取数通道：服务端登记数据源 id（与 dataset 互斥）。 */
    sourceId?: string
    query?: { objectTypes?: string[]; timeWindow?: { from: string; to: string }; instanceIds?: string[] }
    /** 计算策略（缺省 explore）：formal=正式可信分析（缺依据 → dataStatus=insufficient）。 */
    analysisMode?: 'formal' | 'explore'
    /** 种子扩图运行（与 Agent run_scenario 同参）：场景须声明 prep.expand。 */
    seedIds?: string[]
    /** 补数关联原运行（issue #33 缺口1）：本次系对原运行 pendingChecks 缺数补数后的重算。 */
    refillsRunId?: string
    /** 试算草案（零概念上手环 P2）：草案临时带入规则面试跑——不写包、不绕签发；RunRecord 落 trial 留痕。 */
    trialDraftIds?: string[]
    /** 答前可答性准入闸（吸收清单 P0-1）：true 时先过 checkAnswerable——coverage 不足 → 不进 pipeline。 */
    enforceAnswerability?: boolean
    /** 准入闸实体轴（二轮深比口径）：问题中的具名常量（调用方抽取），值级覆盖计入实体轴——给出即启用准入闸（与 enforceAnswerability 等价 opt-in）。 */
    answerabilityEntities?: string[]
  }): Promise<{
    result: ScenarioRunResult
    /** 运行回写回执（学习层旁路）：缺卡/写回失败显式 skipped——RunRecord 已保存，交付不回滚。 */
    experience: { runId: string; created: true } | { runId: string; skipped: string }
    /** 试算差别提示（非规则草案空转/越界 update/试算≠采纳——评审 gap-1/2/3 显式上墙）。 */
    trialNotes?: string[]
  }> {
    return guard(async () => {
      this.assertActive(request.name, request.version)
      const dir = this.ws.versionDir(request.name, request.version)
      const hasSource = typeof request.sourceId === 'string' && request.sourceId !== ''
      if (hasSource === (request.dataset !== undefined && request.dataset !== null)) {
        throw new AgentToolError('INVALID_ARGS', 'sourceId（正式取数）与 dataset（探索通道）必须且只能提供一个')
      }
      const analysisMode = request.analysisMode === 'formal' ? 'formal' : 'explore'
      const identity = this.strict ? requireBusinessIdentity('read') : undefined
      const pkg = loadPackage(dir)
      // 缺口1：补数关联原 run（不存在/越权 fail-loud；strict 下过 assertBusinessRun 防探测）
      const refillsRunId = validateRefillsRunId(
        this.ws.root,
        request.refillsRunId,
        identity ? { identity } : {},
      )
      // seedIds 与 Agent 面同口径：错型/空/超限拒；场景须声明 prep.expand
      const seedIds = validateRunSeedIds(request.seedIds)
      if (seedIds !== undefined && pkg.scenarios.find((s) => s.id === request.scenarioId)?.prep?.expand === undefined) {
        throw new AgentToolError('INVALID_ARGS', `场景 ${request.scenarioId} 未声明 prep.expand，无法应用 seedIds`)
      }
      let dataset: RuntimeDataset
      let dataBasis: DataBasisInput | undefined
      let mappingEvidence: MappingEvidenceInput | undefined
      if (hasSource) {
        // 正式通道：provenance/dataBasis 只由服务端连接器产出
        const fetched = await dataSources.fetch({
          sourceId: request.sourceId as string,
          query: identity ? scopeDataQuery(identity, request.query ?? {}) : request.query ?? {},
          tenant: identity?.tenant ?? 'default',
          dataScope: identity?.dataScope,
          authorizeDataset: identity ? data => assertBusinessDataset(identity, pkg, data) : undefined,
          root: this.ws.root,
        })
        dataset = fetched.dataset
        dataBasis = fetched.dataBasis
        mappingEvidence = fetched.mappingEvidence
      } else {
        // 数据入口固定来源身份（R5）：wire 入参是外部请求，不得自称 connector 获得可信状态。
        dataset = { ...(request.dataset as RuntimeDataset), provenance: 'inline' }
        if (identity) assertBusinessDataset(identity, pkg, dataset)
      }
      // 零概念上手环（P2）：试算草案 → 内存规则配置（不写包、不绕签发；RunRecord 落 trial 留痕）
      let trialPlan: ReturnType<typeof trialRuleConfigFromDrafts> | undefined
      const trialDraftIds = validateTrialDraftIds(request.trialDraftIds)
      if (trialDraftIds !== undefined) {
        const knowledge = new KnowledgeStore(this.dataDir)
        trialPlan = trialRuleConfigFromDrafts(
          pkg,
          request.scenarioId,
          trialDraftIds.map((id) => {
            const c = knowledge.getCandidate(id)
            // KnowledgeStore.packageId 归一为包名（normalizePackageId 去版本段）——按名归属判定
            if (c.packageId !== request.name) {
              throw new AgentToolError('INVALID_ARGS', `草案 ${id} 不属于 ${request.name}`)
            }
            return c
          }),
        )
      }
      // 答前可答性准入闸：enforceAnswerability 或实体轴任一给出即启用（opt-in，缺省现状不变）
      const answerabilityEntities = validateEntities(request.answerabilityEntities)
      const result = runScenario(dir, request.scenarioId, dataset, {
        ...(seedIds !== undefined ? { seedIds } : {}),
        analysisMode,
        ...(dataBasis !== undefined ? { dataBasis } : {}),
        ...(trialPlan !== undefined ? { ruleConfig: trialPlan.ruleConfig } : {}),
        ...answerabilityGate(request.enforceAnswerability, answerabilityEntities),
      })
      // 运行留痕（run-insight S2.1）：人审面完整结果 + 双源红线落盘（wire 不脱敏，落盘面供跨进程遮蔽）。
      const meta = readPackageMeta(dir)
      const scenario = pkg.scenarios.find((s) => s.id === request.scenarioId)
      const redlines = [
        ...new Set(
          [
            ...result.audit.forbiddenPhraseHits.map((h) => h.phrase),
            ...(scenario?.outputContract.forbiddenPhrases ?? []),
          ].filter((p) => typeof p === 'string' && p !== ''),
        ),
      ]
      const rec = buildRunRecord({
        package: { name: meta.name, version: meta.version },
        dataset: result.effectiveDataset ?? dataset,
        inputDataset: dataset,
        result,
        redlines,
        versionDir: dir,
        accessBinding: identity && runAccessBinding(identity),
        // P0-2：实际生效的分析模式随 RunRecord 落库（可处置门/模式门判据）
        analysisMode,
        ...(refillsRunId !== undefined ? { refillsRunId } : {}),
        ...(mappingEvidence !== undefined ? { mappingEvidence } : {}),
        ...(trialDraftIds !== undefined ? { trial: { draftIds: trialDraftIds } } : {}),
      })
      saveRunRecord(this.ws.root, rec)
      // S5.4.2 运行回写（反馈闭环②断链 A）：经验初稿随 RunRecord 落盘——
      // 运行即有经验卡（outcome 机械映射），复核面可衔接人工回填（annotateExperience）。
      // 学习层不否决运行交付；缺卡由复核桥接 recordReviewDecision 补建自愈。
      // 写回失败不吞事实：回执显式带 runId 与原因（RunRecord 已保存，交付不回滚）。
      let experience: { runId: string; created: true } | { runId: string; skipped: string } = {
        runId: rec.runId,
        created: true,
      }
      try {
        saveExperienceNote(this.ws.root, experienceFromRun(rec, pkg))
      } catch (e) {
        experience = { runId: rec.runId, skipped: e instanceof Error ? e.message : String(e) }
      }
      return {
        result,
        experience,
        ...(trialPlan !== undefined && trialPlan.warnings.length > 0 ? { trialNotes: trialPlan.warnings } : {}),
      }
    })
  }

  private visibleRuns(): RunRecord[] {
    const binding = this.strict ? runAccessBinding(requireBusinessIdentity('history')) : undefined
    return listRunRecords(this.ws.root).filter(run => !this.strict || run.accessBinding === binding)
  }

  private readRun(runId: string, operation: 'history' | 'export' = 'history'): RunRecord {
    const identity = this.strict ? requireBusinessIdentity(operation) : undefined
    const run = loadRunRecord(this.ws.root, runId)
    return identity ? assertBusinessRun(identity, run) : run
  }

  /**
   * 运行历史（run-insight S2.5）——纯 RunRecord 摘要，**不依赖 action-store**。
   * workbench 运行列表等只读消费方与复核待办解耦：台账损坏不得打挂历史页。
   * 复核状态走 {@link remoteExportListReviewQueue}。
   */
  @Remote('listRuns')
  async remoteExportListRuns(): Promise<{
    runs: Array<{
      runId: string
      scenarioId: string
      package: { name: string; version: string }
      datasetDigest: string
      datasetSummary: RunRecord['datasetSummary']
      auditPassed: boolean
      /** 试算运行标记（zero-concept-loop P2）：与正式运行可区分。 */
      trial?: boolean
      startedAt: string
      savedAt: string
    }>
  }> {
    return guard(() => ({
      runs: this.visibleRuns().map((r) => ({
        runId: r.runId,
        scenarioId: r.scenarioId,
        package: r.package,
        datasetDigest: r.datasetDigest.slice(0, 12),
        datasetSummary: r.datasetSummary,
        auditPassed: r.result.audit.passed === true,
        ...(r.trial === undefined ? {} : { trial: true }),
        startedAt: r.startedAt,
        savedAt: r.savedAt,
      })),
    }))
  }

  /**
   * 复核待办联合（aml-review-workbench S2.1）：RunRecord × ReviewDecision。
   * pending = 无决定；有决定取最新。action-store 缺失/损坏 **fail-loud**——
   * 不静默把全部 run 标成 pending（待办口径不可假阴性）。仅复核面消费本端点。
   */
  @Remote('listReviewQueue')
  async remoteExportListReviewQueue(): Promise<{
    runs: Array<{
      runId: string
      scenarioId: string
      package: { name: string; version: string }
      datasetDigest: string
      datasetSummary: RunRecord['datasetSummary']
      auditPassed: boolean
      dataStatus?: RunRecord['result']['dataStatus']
      contractStatus?: RunRecord['result']['contractStatus']
      candidateCount: number
      candidateReviews: Record<string, 'pending' | 'approved' | 'rejected' | 'returned'>
      startedAt: string
      savedAt: string
      reviewStatus: 'pending' | 'approved' | 'rejected' | 'returned'
      latestDecision?: {
        decisionId: string
        decision: 'approved' | 'rejected' | 'returned'
        createdAt: string
        reason?: string
        candidateIds: string[]
      }
    }>
  }> {
    return guard(() => {
      const store = actionStoreFor(this.ws.root)
      // 一次拉全表再分组，避免 per-run N+1
      const byRun = new Map<string, ReviewDecision[]>()
      for (const d of store.listDecisions()) {
        const list = byRun.get(d.runId)
        if (list === undefined) byRun.set(d.runId, [d])
        else list.push(d)
      }
      const rows = this.visibleRuns().map((r) => {
        const decisions = byRun.get(r.runId) ?? []
        const sortedAsc = [...decisions].sort((a, b) =>
          a.createdAt < b.createdAt ? -1
          : a.createdAt > b.createdAt ? 1
          : a.decisionId < b.decisionId ? -1
          : a.decisionId > b.decisionId ? 1
          : 0)
        const latest = sortedAsc[sortedAsc.length - 1]
        // 逐候选复核留痕：初始 pending，按决定时间升序覆盖被该决定点名的候选（同候选多次决定取最新）
        const runCands = r.result.candidates ?? []
        const candidateReviews: Record<string, 'pending' | 'approved' | 'rejected' | 'returned'> = {}
        for (const c of runCands) candidateReviews[c.candidateId] = 'pending'
        for (const d of sortedAsc) {
          for (const cid of d.candidateIds) {
            if (cid in candidateReviews) candidateReviews[cid] = d.decision as 'approved' | 'rejected' | 'returned'
          }
        }
        return {
          runId: r.runId,
          scenarioId: r.scenarioId,
          package: r.package,
          datasetDigest: r.datasetDigest.slice(0, 12),
          datasetSummary: r.datasetSummary,
          auditPassed: r.result.audit.passed === true,
          ...(r.result.dataStatus !== undefined ? { dataStatus: r.result.dataStatus } : {}),
          ...(r.result.contractStatus !== undefined ? { contractStatus: r.result.contractStatus } : {}),
          candidateCount: runCands.length,
          candidateReviews,
          startedAt: r.startedAt,
          savedAt: r.savedAt,
          reviewStatus: (latest?.decision ?? 'pending') as 'pending' | 'approved' | 'rejected' | 'returned',
          ...(latest
            ? {
                latestDecision: {
                  decisionId: latest.decisionId,
                  decision: latest.decision,
                  createdAt: latest.createdAt,
                  ...(latest.reason !== undefined ? { reason: latest.reason } : {}),
                  candidateIds: latest.candidateIds,
                },
              }
            : {}),
        }
      })
      // pending 在前，其后 savedAt 时间倒序（S2.1）。
      rows.sort((a, b) => {
        const ap = a.reviewStatus === 'pending' ? 0 : 1
        const bp = b.reviewStatus === 'pending' ? 0 : 1
        if (ap !== bp) return ap - bp
        if (a.savedAt !== b.savedAt) return a.savedAt < b.savedAt ? 1 : -1
        return a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0
      })
      return { runs: rows }
    })
  }

  /** 单轮运行全量（人审面：完整短语与证据链，供复核定位）。 */
  @Remote('showRun')
  async remoteExportShowRun(request: { runId: string }): Promise<{ record: RunRecord }> {
    return guard(() => ({ record: this.readRun(request.runId) }))
  }

  /**
   * 运行报表投影（chat-run-report S2.4）：固定结果页与对话报表共用的唯一投影源，
   * 数值一致由构造保证。人审面（完整证据/叙述），鉴权同 showRun。
   * surface 同源回退链（issue #33 缺口5）：随包 reportSurface → 工作区沉淀页 → 默认模板——
   * 与对话 show_run_report 同一 resolveRunReportSurface，双入口报表形制一致；
   * surfaceNotes 显式回退留痕（页面可上墙提示，不静默吞）。
   */
  @Remote('getRunReport')
  async remoteExportGetRunReport(request: { runId: string }): Promise<{
    report: RunReport
    surface: A2uiSurfaceMessage
    surfaceSource: ReportSurfaceSource
    surfaceNotes: string[]
  }> {
    return guard(() => {
      const rec = this.readRun(request.runId)
      const identity = this.strict ? requireBusinessIdentity('history') : undefined
      const resolved = resolveRunReportSurface(this.ws, rec, {
        ...(identity ? { accessBinding: runAccessBinding(identity) } : {}),
      })
      return {
        report: buildRunReport(rec),
        surface: resolved.surface,
        surfaceSource: resolved.source,
        surfaceNotes: resolved.fallbackNotes,
      }
    })
  }

  /** 报表页列表（chat-run-report S2.7；人审面完整 surface，供插件「报表页」渲染）。 */
  @Remote('listReportPages')
  async remoteExportListReportPages(): Promise<{ pages: ReportPage[] }> {
    return guard(() => {
      const binding = this.strict ? runAccessBinding(requireBusinessIdentity('history')) : undefined
      return {
        pages: listReportPages(this.ws.root).filter((p) => !this.strict || p.accessBinding === binding),
      }
    })
  }

  /** 单个报表页（越权 strict 拒绝，RunRecord 同口径）。 */
  @Remote('getReportPage')
  async remoteExportGetReportPage(request: { pageId: string }): Promise<{ page: ReportPage }> {
    return guard(() => {
      const page = loadReportPage(this.ws.root, request.pageId)
      if (this.strict) assertBusinessReportPage(requireBusinessIdentity('history'), page)
      return { page }
    })
  }

  /** 两轮对比（人审面完整；工具面同语义经 compare_runs 投影）。 */
  @Remote('compareRuns')
  async remoteExportCompareRuns(request: {
    runIdA: string
    runIdB: string
  }): Promise<{ diff: RunDiff }> {
    return guard(() => {
      const a = this.readRun(request.runIdA)
      const b = this.readRun(request.runIdB)
      // 评测槽透出（断链④）：steps/token/accuracy 随对比面走（台账后报一并聚合）
      return { diff: compareRunRecords(a, b, listEvalLedger(this.ws.root)) }
    })
  }

  /**
   * 金标判定（数字链路 Web 面，断链②）：与 CLI `runs judge` 同一编排——readGolden 读取即审计 →
   * judgeAnswer 机械判定（缺数非错答）→ 评测台账留痕。同金标同版本幂等跳过（Web 重跑/按钮重点
   * 不灌水 accuracy；force 显式重判）。判定不作认定：结果 humanReviewRequired 恒 true，
   * 复核照走 review 面。strict 隔离面同 showRun（不得借金标判定探测他人 run）。
   * 署名 = 宿主身份（requireAuditHostId 与工具面同源，fail-closed）：读取审计不收调用方
   * 自报/冒名（by 不是 wire 入参——与 recordReviewDecision 复核人同族防线）。
   */
  @Remote('judgeGolden')
  async remoteExportJudgeGolden(request: {
    runId: string
    goldenId: string
    purpose?: string
    force?: boolean
  }): Promise<{ result: AnswerJudgeResult; goldenSha256: string; skipped?: string }> {
    return guard(() => {
      // 身份顺序（防探测，同 recordReviewDecision）：先署名 fail-closed，再做 run 隔离校验
      const by = requireAuditHostId()
      const runId = requireSafeRunId(request.runId)
      this.readRun(runId)
      const sha = goldenDigest(this.ws.root, request.goldenId)
      const prior = listEvalLedger(this.ws.root).filter(
        (e): e is EvalJudgmentEntry => e.kind === 'judgment' && e.runId === runId && e.goldenId === request.goldenId,
      )
      if (request.force !== true && sha !== undefined) {
        const hit = prior.filter((e) => e.goldenSha256 === sha).pop()
        if (hit !== undefined) {
          return {
            result: hit.result,
            goldenSha256: sha,
            skipped: 'already-judged（同金标同版本已判定；force 重判）',
          }
        }
      }
      const out = judgeRun(this.ws.root, {
        runId,
        goldenId: request.goldenId,
        by,
        ...(request.purpose === undefined ? {} : { purpose: request.purpose }),
      })
      return { result: out.result, goldenSha256: out.entry.goldenSha256 }
    })
  }

  /** 审计包导出（固定目录；返回 workspace 相对 locator）：run + report + 治理链 + 包清单（P1a），部署配置签名密钥时自动带签（P1b）。 */
  @Remote('exportAudit')
  async remoteExportExportAudit(request: { runId: string }): Promise<{
    locator: string
    archivedAt: string
    manifestLocator: string
    reportLocator: string
    chainLocator?: string
    signatureLocator?: string
    signed: boolean
  }> {
    return guard(() => {
      // 本层独立复核 runId（不依赖导出内部校验的调用顺序）：文件名直拼入参
      const safeRunId = requireSafeRunId(request.runId)
      if (this.strict) this.readRun(safeRunId, 'export')
      // 与工具面 export_audit 同一编排（exportRunAuditPackage）：两出口交付物逐字段同构
      const out = exportRunAuditPackage(this.ws.root, safeRunId)
      return {
        locator: out.locator,
        archivedAt: out.archivedAt,
        manifestLocator: out.manifestLocator,
        reportLocator: out.reportLocator,
        signed: out.signed,
        ...(out.chainLocator === undefined ? {} : { chainLocator: out.chainLocator }),
        ...(out.signatureLocator === undefined ? {} : { signatureLocator: out.signatureLocator }),
      }
    })
  }

  /** 治理链（D 包人审面）：复核决定 → 动作提案 → 动作台账（含批准与外部回执）。 */
  @Remote('reviewChain')
  async remoteExportReviewChain(request: { runId: string }): Promise<{
    decisions: ReviewDecision[]
    proposals: ActionProposal[]
    actions: StoredActionRecord[]
  }> {
    return guard(() => {
      if (this.strict) this.readRun(request.runId)
      return this.reviewChainOf(request.runId)
    })
  }

  /**
   * 外部审计包导入（raas 信号②复核面）：纯落盘 `runs/imports/<runId>/`——
   * 逐字节照写导入文件，不补服务端数据、不接工作区 run（独立性条件①）。
   * 同 runId 重导入 = 整目录替换（确定性覆盖，不留旧成员）。
   * strict 归属隔离（accessBinding 同族）：导入归调用方绑定，他人导入不得覆盖。
   */
  @Remote('importAuditPackage')
  async remoteExportImportAuditPackage(request: {
    files: Array<{ name: string; content: string }>
  }): Promise<AuditImportResult> {
    return guard(() => {
      const identity = this.strict ? requireBusinessIdentity('history') : undefined
      const id = detectAuditPackageRunId(request.files)
      if (identity !== undefined) {
        // 归属预检先行（fail-closed）：既有导入归属不符即拒——不得覆盖他人导入的证据
        const binding = runAccessBinding(identity)
        const prev = readAuditImportBinding(this.ws.root, id)
        if (existsSync(auditImportsDir(this.ws.root, id).dir) && prev !== binding) {
          throw new AgentToolError(
            'OBJECT_NOT_GRANTED',
            'Import is not accessible to the current business identity and scope',
          )
        }
      }
      const out = importAuditPackageFiles(this.ws.root, request.files)
      // 归属 sidecar 为平台侧元数据（不入包目录、不进复核对账面）
      if (identity !== undefined) {
        writeAuditImportBinding(this.ws.root, out.runId, runAccessBinding(identity))
      }
      return out
    })
  }

  /**
   * 审计包复核投影（raas 信号②）：纯读包——只读 `runs/imports/<runId>/`，
   * 工作区同名 run 不回填、缺失即显示缺失（独立性条件①）；检查行全部确定性
   * 计算、逐行带字段路径依据（条件②）；trustRoot 带外按次传入、服务端不内置
   * 公钥（条件③）——未传显式「未执行」（signatureOk=null），不冒充通过。
   * strict 归属隔离：复核前先判导入归属（不泄内容），缺失/不符 fail-closed。
   */
  @Remote('reviewAuditPackage')
  async remoteExportReviewAuditPackage(request: {
    runId: string
    trustRoot?: TrustRoot
  }): Promise<{ view: AuditReviewView }> {
    return guard(() => {
      const identity = this.strict ? requireBusinessIdentity('history') : undefined
      if (identity !== undefined) {
        const binding = readAuditImportBinding(this.ws.root, request.runId)
        if (binding === null || binding !== runAccessBinding(identity)) {
          throw new AgentToolError(
            'OBJECT_NOT_GRANTED',
            'Import is not accessible to the current business identity and scope',
          )
        }
      }
      return {
        view: buildAuditReviewView(this.ws.root, request.runId, {
          ...(request.trustRoot === undefined ? {} : { trustRoot: request.trustRoot }),
        }),
      }
    })
  }

  /**
   * 业务复核决定 UI 直写（aml-review-workbench S2.3）：与 record_review_decision 工具
   * 同一套公共校验；候选须在结果集内（比工具面更严）。
   *
   * 身份顺序（防探测）：先 requireReviewerHostId fail-closed，再做 run/摘要校验——
   * 无身份调用方不得靠 REVIEW_RUN_NOT_FOUND 等错误码探知台账存在性。
   * 不走批准卡——UI 本人点击即人审事件；执行批准/提案/对账仍只在工具面批准卡。
   */
  @Remote('recordReviewDecision')
  async remoteExportRecordReviewDecision(request: {
    runId: string
    candidateIds: string[]
    snapshotDigest: string
    ruleFingerprint: string
    /** 三路径（OMF §6.5）：approved=通过 / rejected=驳回 / returned=退回打回修改（非终局否决）。 */
    decision: 'approved' | 'rejected' | 'returned'
    reason?: string
  }): Promise<{
    decisionId: string
    runId: string
    decision: 'approved' | 'rejected' | 'returned'
    candidateIds: string[]
    reviewer: string
    createdAt: string
    humanReviewRequired: true
    /** 反馈闭环②衔接回执：经验卡已建/已桥接；桥接失败显式 skipped（不回滚决定）。 */
    experience: ExperienceBridgeResult
  }> {
    return guard(() => {
      const reviewer = requireReviewerHostId()
      const validated = validateReviewDecision(
        this.ws.root,
        {
          runId: request.runId,
          candidateIds: request.candidateIds,
          snapshotDigest: request.snapshotDigest,
          ruleFingerprint: request.ruleFingerprint,
          decision: request.decision,
          ...(request.reason !== undefined ? { reason: request.reason } : {}),
        },
        { requireCandidateSubset: true },
      )
      if (this.strict) assertBusinessRun(requireBusinessIdentity('history'), validated.runRec)
      const dec = persistReviewDecision(this.ws.root, validated, reviewer)
      // 反馈闭环②断链 A：人工认定落 ReviewDecision 的同时桥接经验卡——缺卡按 S5.4.2 补建，
      // 认定回执进 outcomeReason（人审可在经验回填面继续改判 outcome/误迁移）。
      // 学习层不否决人审：桥接失败不回滚已落决定，回执显式 skipped（不静默吞）。
      // 与工具面 record_review_decision 共用同一桥接 helper（口径同源）。
      const experience = bridgeExperienceFromDecision(this.ws, validated.runRec, dec)
      return {
        decisionId: dec.decisionId,
        runId: dec.runId,
        decision: dec.decision,
        candidateIds: dec.candidateIds,
        reviewer: dec.reviewer,
        createdAt: dec.createdAt,
        humanReviewRequired: true as const,
        experience,
      }
    })
  }

  private reviewChainOf(runId: string): {
    decisions: ReviewDecision[]
    proposals: ActionProposal[]
    actions: StoredActionRecord[]
  } {
    const store = actionStoreFor(this.ws.root)
    const decisions = store.listDecisions(runId)
    const decisionIds = new Set(decisions.map((d) => d.decisionId))
    const proposals = store.listProposals().filter((p) => decisionIds.has(p.decisionId))
    const proposalIds = new Set(proposals.map((p) => p.proposalId))
    const actions = store.listActions().filter(
      (a) => (a.decisionId !== undefined && decisionIds.has(a.decisionId))
        || (a.proposalId !== undefined && proposalIds.has(a.proposalId)),
    )
    return { decisions, proposals, actions }
  }

  /* ── 动作面（issue #30 WP-C）：页面提案 / 两段式批准卡 / 执行 / 对账 ─────
   * 与 agent 工具面同源（同一 action store / runstore / 执行器），wire 面批准卡
   * 以 {@link consumeUiApprovalChallenge} 充当 requestGrant：单次、TTL、摘要绑定、
   * 批准人宿主身份留痕（fail-closed）。身份先行（防探测）：requireBusinessIdentity('act')
   * 先于包内容/台账查询类错误。 */

  /** 动作面包加载（工具面 loadToolPackage 同闸：派生门禁 DERIVED_DRIFT）。 */
  private loadActionPackage(name: string, version: string): OntologyPackage {
    let dir: string
    let pkg: OntologyPackage
    try {
      dir = this.ws.versionDir(name, version)
      pkg = loadPackage(dir)
    } catch {
      throw new AgentToolError('NOT_FOUND', `包不存在或无法加载: ${name}@${version}`)
    }
    let gate: ReturnType<typeof verifyDerived>
    try {
      gate = verifyDerived(dir)
    } catch {
      throw new AgentToolError('DERIVED_DRIFT', '拒绝加载: 派生门禁不可读')
    }
    if (!gate.ok) {
      throw new AgentToolError('DERIVED_DRIFT', `拒绝加载: ${gate.reason}`)
    }
    return pkg
  }

  /** 动作面公共前置：身份 → 包（过门禁）→ 意图校验（O2 闭合/锚点/载荷契约）→ 六元组 act。 */
  private actionFace(request: {
    name: string
    version: string
    behaviorId: string
    objectRef: string
    payload: JsonValue
  }): { pkg: OntologyPackage; intent: ActionIntent; behavior: { id: string; anchor?: string; name?: string; relations?: string[]; states?: string[] } } {
    // 身份先行（fail-closed，无身份不得靠 INVALID_ARGS/NOT_FOUND 探测包内容）
    requireBusinessIdentity('act')
    if (!isRecord(request.payload)) {
      throw new AgentToolError('INVALID_ARGS', 'payload 必须是 JSON 对象')
    }
    const pkg = this.loadActionPackage(request.name, request.version)
    const intent: ActionIntent = {
      behaviorId: request.behaviorId,
      objectRef: request.objectRef,
      payload: request.payload as Record<string, JsonValue>,
    }
    validateActionIntent(pkg.behaviors, intent, {
      isGranted: (ref) =>
        checkGrant(readToolContracts(this.ws.versionDir(request.name, request.version)), ref) === undefined,
    })
    const behavior = pkg.behaviors.find((b) => b.id === request.behaviorId)
    if (behavior === undefined) {
      throw new AgentToolError('INVALID_ARGS', `行为 ${request.behaviorId} 未在包内声明（O2 闭合）`)
    }
    // M1-C 六元组：动作面（act）——权限判定在批准卡之前（批准卡不授予权限）
    requireBizAuth(
      'act',
      parseTargetRef(request.objectRef),
      actChecks(new Set(pkg.objects.map((o) => o.id)), runPlaneInstances(this.ws.root)),
    )
    return {
      pkg,
      intent,
      behavior: {
        id: behavior.id,
        ...(behavior.anchor !== undefined ? { anchor: behavior.anchor } : {}),
        ...(behavior.name !== undefined ? { name: behavior.name } : {}),
        ...(behavior.relations !== undefined ? { relations: behavior.relations } : {}),
        ...(behavior.states !== undefined ? { states: behavior.states } : {}),
      },
    }
  }

  /**
   * 动作提案（WP-C）：对已获准复核决定内的候选立受治理提案——服务端 operationId、单次消费。
   * 提案 ≠ 执行批准：执行仍过批准卡（executeAction 提 proposalId + approval.challengeId）。
   */
  @Remote('createActionProposal')
  async remoteExportCreateActionProposal(request: {
    decisionId: string
    runId: string
    candidateId: string
    name: string
    version: string
    behaviorId: string
    objectRef: string
    payload: JsonValue
  }): Promise<{
    proposalId: string
    decisionId: string
    operationId: string
    runId: string
    candidateId: string
    behaviorId: string
    objectRef: string
    humanReviewRequired: true
  }> {
    return guard(() => {
      const identity = requireBusinessIdentity('act')
      if (this.strict) assertBusinessRun(identity, loadRunRecord(this.ws.root, request.runId))
      const { intent } = this.actionFace(request)
      const connIdentity = currentConnectorIdentity()
      // P0-2 提案面同源门：决定不可用 / 运行不可处置 / 分析模式×连接器性质不符 →
      // PROPOSAL_NOT_DISPOSABLE（与工具面 create_action_proposal 同码同因，零外部效应）
      assertProposalGate(this.ws.root, {
        decisionId: request.decisionId,
        runId: request.runId,
        candidateId: request.candidateId,
        connectorKind: connIdentity.kind ?? 'dryrun',
      })
      const proposal = actionStoreFor(this.ws.root).createProposal({
        decisionId: request.decisionId,
        runId: request.runId,
        candidateId: request.candidateId,
        behaviorId: request.behaviorId,
        objectRef: request.objectRef,
        payload: intent.payload as Record<string, JsonValue>,
        intentDigest: digestAction(intent),
        connectorId: connIdentity.id,
        connectorEnv: connIdentity.env,
        connectorKind: connIdentity.kind ?? 'dryrun',
      })
      return {
        proposalId: proposal.proposalId,
        decisionId: proposal.decisionId,
        operationId: proposal.operationId,
        runId: proposal.runId,
        candidateId: proposal.candidateId,
        behaviorId: proposal.behaviorId,
        objectRef: proposal.objectRef,
        humanReviewRequired: true as const,
      }
    })
  }

  /**
   * 页面批准卡第一步（WP-C 两段式）：服务端签发带 contextDigest 的批准挑战，
   * 页面据此弹批准卡。挑战绑定 intent/载荷/对象/连接器目标；TTL 内单次消费。
   */
  @Remote('prepareAction')
  async remoteExportPrepareAction(request: {
    name: string
    version: string
    behaviorId: string
    objectRef: string
    payload: JsonValue
    proposalId?: string
  }): Promise<{
    challengeId: string
    contextDigest: string
    expiresAt: string
    approvalCard: {
      behaviorId: string
      objectRef: string
      payload: Record<string, JsonValue>
      package: { name: string; version: string }
      connector: { id: string; env: string; kind?: string }
      operationId?: string
    }
    humanReviewRequired: true
  }> {
    return guard(async () => {
      const { intent, behavior, pkg } = this.actionFace(request)
      const identity = currentConnectorIdentity()
      const contextDigest = approvalContextDigest(
        intent,
        identity,
        { name: pkg.meta.name, version: pkg.meta.version },
        behavior,
      )
      let operationId: string | undefined
      if (request.proposalId !== undefined) {
        const proposal = actionStoreFor(this.ws.root).getProposal(request.proposalId)
        if (proposal === null) {
          throw new AgentToolError('PROPOSAL_NOT_FOUND', `动作提案 ${request.proposalId} 不存在——执行须引用服务端保存的提案`)
        }
        if (proposal.status !== 'pending') {
          throw new AgentToolError('PROPOSAL_NOT_PENDING', `动作提案 ${request.proposalId} 状态 ${proposal.status}——须为 pending 才能批准`)
        }
        // 提案↔意图绑定在批准卡签发时即核（与 executeAction 同口径 fail-closed）：
        // 卡面不得混搭「提案 A 的 operationId + 意图 B 的行为/载荷」误导批准人。
        const intentDigest = digestAction(intent)
        if (
          proposal.behaviorId !== intent.behaviorId
          || proposal.objectRef !== intent.objectRef
          || proposal.intentDigest !== intentDigest
        ) {
          throw new AgentToolError(
            'PROPOSAL_INTENT_MISMATCH',
            `批准卡意图与提案 ${request.proposalId} 不符（行为/对象/载荷指纹）——错提案不可套用，须新提案并重新批准`,
          )
        }
        operationId = proposal.operationId
      }
      const challenge = issueUiApprovalChallenge(contextDigest)
      return {
        challengeId: challenge.challengeId,
        contextDigest,
        expiresAt: challenge.expiresAt,
        approvalCard: {
          behaviorId: intent.behaviorId,
          objectRef: intent.objectRef,
          payload: intent.payload as Record<string, JsonValue>,
          package: { name: pkg.meta.name, version: pkg.meta.version },
          connector: {
            id: identity.id,
            env: identity.env,
            ...(identity.kind !== undefined ? { kind: identity.kind } : {}),
          },
          ...(operationId !== undefined ? { operationId } : {}),
        },
        humanReviewRequired: true as const,
      }
    })
  }

  /**
   * 动作执行（WP-C）：页面批准卡消费挑战充当 requestGrant，其余与工具面同源——
   * 意图校验 → 六元组 act → 提案强绑定（P0-1：proposalId 必填，缺失 PROPOSAL_REQUIRED、
   * 原子占位之前拒绝、零外部效应）→ 原子占位 → 批准（挑战单次/摘要绑定）→ 连接器执行 → 补偿/对账。
   * 演练/模拟性质显式上墙（simulated=true 不得当作真实业务成功）。
   */
  @Remote('executeAction')
  async remoteExportExecuteAction(request: {
    name: string
    version: string
    behaviorId: string
    objectRef: string
    payload: JsonValue
    /** P0-1 提案强绑定：必填——缺失由执行器在原子占位之前拒 PROPOSAL_REQUIRED（wire 同码回执）。 */
    proposalId: string
    approval: { challengeId: string; contextDigest: string }
  }): Promise<{
    actionId: string
    status: string
    replayed: boolean
    behaviorId: string
    objectRef: string
    externalRef?: string
    note?: string
    connectorKind: string
    simulated: boolean
    approvedBy?: string
    humanReviewRequired: true
  }> {
    return guard(async () => {
      const { intent, behavior, pkg } = this.actionFace(request)
      const res = await executeBehaviorAction({
        root: this.ws.root,
        intent,
        pkg: { name: pkg.meta.name, version: pkg.meta.version },
        behavior,
        // P0-1 提案强绑定：入参必填透传——缺失由执行器在原子占位之前拒 PROPOSAL_REQUIRED（同码回执）
        proposalId: request.proposalId,
        // 页面批准卡 = requestGrant 替代源：消费单次挑战（身份/TTL/摘要绑定 fail-closed）
        requestGrant: async (contextDigest) => {
          const grant = consumeUiApprovalChallenge(
            { challengeId: request.approval.challengeId, contextDigest: request.approval.contextDigest },
            contextDigest,
          )
          return {
            approvalDigest: grant.approvalDigest,
            approvedAt: grant.approvedAt,
            approvedBy: grant.approvedBy,
          }
        },
      })
      const record = res.record
      const nature = connectorNature(record.connector)
      return {
        actionId: record.actionId,
        status: record.status,
        replayed: res.replayed,
        behaviorId: record.behaviorId,
        objectRef: record.objectRef,
        ...(record.externalRef !== undefined ? { externalRef: record.externalRef } : {}),
        ...(res.note !== undefined ? { note: res.note } : {}),
        connectorKind: nature.kind,
        simulated: nature.simulated,
        ...(record.approvedBy !== undefined ? { approvedBy: record.approvedBy } : {}),
        humanReviewRequired: true as const,
      }
    })
  }

  /**
   * 人工对账（WP-C）：unknown / dispatched 在途记录按外部回执处置——成功恢复 / 未执行按失败留痕 /
   * 无确定回执保持 unknown。不自动重跑、不产生二次外部效应；UI 点击即人审事件（同 recordReviewDecision
   * 口径，身份先行 + 六元组 act；无外部效应故不再叠批准卡）。
   * P1：对「占位后无批准摘要、未派发且超过阈值（默认 1h；可经 env DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS 覆盖，
   * 正有限毫秒数，非法 fail-loud）」的 claimed 孤儿行，可传 verdict 人工裁定
   * （aborted=回收占位终态 / unknown=转既有 unknown 对账链），裁定人=宿主身份、留裁定时间；
   * 不传 verdict 行为与既有对账一致（向后兼容）。
   */
  @Remote('reconcileAction')
  async remoteExportReconcileAction(request: { actionId: string; verdict?: 'aborted' | 'unknown' }): Promise<{
    actionId: string
    status: string
    externalRef?: string
    note?: string
    adjudication?: string
    adjudicatedBy?: string
    adjudicatedAt?: string
    humanReviewRequired: true
  }> {
    return guard(async () => {
      const reviewer = requireReviewerHostId()
      if (request.verdict !== undefined && request.verdict !== 'aborted' && request.verdict !== 'unknown') {
        throw new AgentToolError('INVALID_ARGS', 'verdict 必须是 aborted / unknown')
      }
      const store = actionStoreFor(this.ws.root)
      const record = store.listActions().find((a) => a.actionId === request.actionId)
      if (record === undefined) {
        throw new AgentToolError('INVALID_ARGS', `动作台账 ${request.actionId} 不存在`)
      }
      requireBizAuth(
        'act',
        parseTargetRef(record.objectRef),
        actChecks(null, runPlaneInstances(this.ws.root), record.objectRef),
      )
      const res = request.verdict !== undefined
        ? await adjudicateClaimedOrphanAction(this.ws.root, record.businessKey, {
          verdict: request.verdict,
          adjudicatedBy: reviewer,
        })
        : await reconcileActionRecord(this.ws.root, record.businessKey)
      return {
        actionId: res.record.actionId,
        status: res.record.status,
        ...(res.record.externalRef !== undefined ? { externalRef: res.record.externalRef } : {}),
        ...(res.note !== undefined ? { note: res.note } : {}),
        ...(res.record.adjudication !== undefined
          ? {
            adjudication: res.record.adjudication,
            ...(res.record.adjudicatedBy !== undefined ? { adjudicatedBy: res.record.adjudicatedBy } : {}),
            ...(res.record.adjudicatedAt !== undefined ? { adjudicatedAt: res.record.adjudicatedAt } : {}),
          }
          : {}),
        humanReviewRequired: true as const,
      }
    })
  }

  /* ── 对象视图面（issue #30 WP-D）：实体浏览 / 邻域跳转 ─────────────────────
   * 实例数据走双通道（dataset 内联 XOR sourceId 受控取数，与 runScenario 同互斥口径）；
   * RunRecord 只留摘要不留全量 dataset——浏览面以通道数据为准。 */

  /** 浏览数据集解析（双通道互斥；sourceId 通道走服务端连接器 + 范围收窄）。 */
  private async resolveBrowseDataset(request: {
    name: string
    version: string
    dataset?: RuntimeDataset
    sourceId?: string
    query?: { objectTypes?: string[]; timeWindow?: { from: string; to: string }; instanceIds?: string[] }
  }): Promise<RuntimeDataset> {
    const hasSource = typeof request.sourceId === 'string' && request.sourceId !== ''
    if (hasSource === (request.dataset !== undefined && request.dataset !== null)) {
      throw new AgentToolError('INVALID_ARGS', 'sourceId（正式取数）与 dataset（探索通道）必须且只能提供一个')
    }
    if (hasSource) {
      const identity = this.strict ? requireBusinessIdentity('read') : undefined
      const pkg = loadPackage(this.ws.versionDir(request.name, request.version))
      const fetched = await dataSources.fetch({
        sourceId: request.sourceId as string,
        query: identity ? scopeDataQuery(identity, request.query ?? {}) : request.query ?? {},
        tenant: identity?.tenant ?? 'default',
        dataScope: identity?.dataScope,
        authorizeDataset: identity ? (d) => assertBusinessDataset(identity, pkg, d) : undefined,
        root: this.ws.root,
      })
      return fetched.dataset
    }
    const dataset = request.dataset as RuntimeDataset
    if (!isRecord(dataset) || !Array.isArray(dataset.objects) || !Array.isArray(dataset.relations)) {
      throw new AgentToolError('INVALID_ARGS', 'dataset 必须是 JSON 对象（objects/relations 数组）')
    }
    // R5 信任面：wire 入参是外部请求，不得自称 connector 获得可信状态——探索通道固定 provenance。
    const inline = { ...dataset, provenance: 'inline' } as RuntimeDataset
    // strict 隔离面：与 remoteExportRunScenario 探索分支同口径——过身份 + 数据集收权（deny-by-default）。
    if (this.strict) {
      const identity = requireBusinessIdentity('read')
      const pkg = loadPackage(this.ws.versionDir(request.name, request.version))
      assertBusinessDataset(identity, pkg, inline)
    }
    return inline
  }

  /**
   * 实体浏览（WP-D）：按类型过滤 + 分页返回实例对象与类型计数（探索/正式双通道）。
   */
  @Remote('browseObjects')
  async remoteExportBrowseObjects(request: {
    name: string
    version: string
    dataset?: RuntimeDataset
    sourceId?: string
    query?: { objectTypes?: string[]; timeWindow?: { from: string; to: string }; instanceIds?: string[] }
    typeFilter?: string
    offset?: number
    limit?: number
  }): Promise<{
    objects: Array<{ id: string; type: string; attrs?: Record<string, JsonValue> }>
    types: Array<{ type: string; count: number }>
    total: number
  }> {
    return guard(async () => {
      this.assertActive(request.name, request.version)
      const dataset = await this.resolveBrowseDataset(request)
      // 分页与 Agent 面 browse_objects 同一纯函数（口径同源）
      const page = browseDatasetPage(dataset, {
        ...(request.typeFilter !== undefined ? { typeFilter: request.typeFilter } : {}),
        ...(request.offset !== undefined ? { offset: request.offset } : {}),
        ...(request.limit !== undefined ? { limit: request.limit } : {}),
      })
      return {
        objects: page.objects.map((o) => ({
          id: o.id,
          type: o.type,
          ...(o.attrs !== undefined ? { attrs: o.attrs as Record<string, JsonValue> } : {}),
        })),
        types: page.types,
        total: page.total,
      }
    })
  }

  /**
   * 邻域跳转（WP-D）：种子 BFS 扩出邻域子 dataset（hops≤3）——missingSeedIds / truncated
   * 显式呈现（不静默吞）。逐种子过 expand 面授权（包对象表 + 数据面实例）。
   */
  @Remote('expandEntity')
  async remoteExportExpandEntity(request: {
    name: string
    version: string
    dataset?: RuntimeDataset
    sourceId?: string
    query?: { objectTypes?: string[]; timeWindow?: { from: string; to: string }; instanceIds?: string[] }
    seedIds: string[]
    hops?: number
    direction?: 'out' | 'in' | 'both'
    relationTypes?: string[]
  }): Promise<ExpandResult> {
    return guard(async () => {
      this.assertActive(request.name, request.version)
      const dataset = await this.resolveBrowseDataset(request)
      const pkg = loadPackage(this.ws.versionDir(request.name, request.version))
      const types = new Set(pkg.objects.map((o) => o.id))
      const byId = new Map(dataset.objects.map((o) => [o.id, o]))
      const plane = new Set(dataset.objects.map((o) => `${o.type}:${o.id}`))
      // M1-C：扩图（expand）——种子逐实例授权（explore 读面口径，与工具面同）
      for (const seed of request.seedIds ?? []) {
        const o = byId.get(String(seed))
        requireBizAuth(
          'expand',
          { type: o?.type ?? '', instance: String(seed) },
          { typeExists: (t) => types.has(t), instanceExists: (t, i) => plane.has(`${t}:${i}`) },
          { analysisMode: 'explore' },
        )
      }
      return expandEntity(dataset, request.seedIds ?? [], {
        ...(request.hops !== undefined ? { hops: request.hops } : {}),
        ...(request.direction !== undefined ? { direction: request.direction } : {}),
        ...(request.relationTypes !== undefined ? { relationTypes: request.relationTypes } : {}),
      })
    })
  }

  /**
   * 特征投影调试（issue #33 缺口2）：页面投影调试入口——包 featureSources 投影 + recipes 派生，
   * 与 Agent 工具 project_features 同一 applyProjectFeatures（双入口同源）。
   * 取数/收权口径同 browseObjects（探索/正式双通道 + strict 身份面）。
   */
  @Remote('projectFeatures')
  async remoteExportProjectFeatures(request: {
    name: string
    version: string
    dataset?: RuntimeDataset
    sourceId?: string
    query?: { objectTypes?: string[]; timeWindow?: { from: string; to: string }; instanceIds?: string[] }
    recipes?: JsonValue
  }): Promise<ProjectFeaturesResult> {
    return guard(async () => {
      this.assertActive(request.name, request.version)
      const dataset = await this.resolveBrowseDataset(request)
      const pkg = loadPackage(this.ws.versionDir(request.name, request.version))
      const recipes = validateRecipes(request.recipes)
      return applyProjectFeatures(pkg, dataset, recipes)
    })
  }

  /* ── 经验闭环（experience-loop P2）：人审面 wire ── */

  /** 经验记录列表（时间倒序摘要；人审面）。 */
  @Remote('listExperiences')
  async remoteExportListExperiences(): Promise<{
    experiences: Array<{
      runId: string
      scenarioId: string
      packageScope: string
      outcome: string
      counterexample: boolean
      reusedFrom: string | null
      misTransferJudged: boolean
      reviewFocus: string[]
      savedAt: string
    }>
  }> {
    return guard(() => {
      const ids = this.strict ? new Set(this.visibleRuns().map(run => run.runId)) : undefined
      return { experiences: listExperienceNotes(this.ws.root)
        .filter(note => !ids || ids.has(note.runId)).map((n) => ({
        runId: n.runId,
        scenarioId: n.signature.scenarioId,
        packageScope: n.signature.packageScope,
        outcome: n.outcome,
        counterexample: n.counterexample,
        reusedFrom: n.reusedFrom?.runId ?? null,
        misTransferJudged: n.misTransfer?.judged ?? false,
        reviewFocus: n.reviewFocus ?? [],
        savedAt: n.savedAt,
      })) }
    })
  }

  /** 单条经验全量（含签名与差异表；人审面）。 */
  @Remote('showExperience')
  async remoteExportShowExperience(request: { runId: string }): Promise<{
    note: Awaited<ReturnType<typeof loadExperienceNote>>
  }> {
    return guard(() => {
      if (this.strict) this.readRun(request.runId)
      return { note: loadExperienceNote(this.ws.root, request.runId) }
    })
  }

  /**
   * 人审回填（S5.4）：改判 outcome/counterexample、误迁移只由人判、reviewFocus 沉淀。
   * 身份口径（与 recordReviewDecision 同）：宿主可信身份 fail-closed 先行，
   * misTransfer.by 只信 `host:<userId>`——不收前端表单自报字符串。
   * counterexample 可改判（含机械置位的清除）——认定在人工。
   */
  @Remote('reviewExperience')
  async remoteExportReviewExperience(request: {
    runId: string
    outcome?: 'success' | 'partial' | 'failure' | 'pending-human'
    outcomeReason?: string
    counterexample?: boolean
    misTransfer?: { judged: boolean; by?: string; note?: string }
    reviewFocus?: string[]
  }): Promise<{ note: Awaited<ReturnType<typeof loadExperienceNote>> }> {
    return guard(() => {
      const reviewer = requireReviewerHostId()
      if (this.strict) this.readRun(request.runId)
      return { note: reviewExperienceNote(this.ws.root, request.runId, {
        outcome: request.outcome,
        outcomeReason: request.outcomeReason,
        counterexample: request.counterexample,
        misTransfer: request.misTransfer !== undefined
          ? {
              judged: request.misTransfer.judged,
              // 误迁移只由人判（模型/表单不自评）：by 一律取宿主可信身份，入参 by 只作形状兼容
              by: reviewer,
              ...(request.misTransfer.note !== undefined ? { note: request.misTransfer.note } : {}),
            }
          : undefined,
        reviewFocus: request.reviewFocus,
        // 人审回填者留痕（宿主可信身份）：区分机械映射与人审定性
        reviewedBy: reviewer,
      }) }
    })
  }

  /**
   * 经验回填（反馈闭环②断链 A）：新建 + 回填一条经验卡——生成页复核面/工作台的
   * 「经验回填」入口。note 缺失时按 S5.4.2 从 RunRecord 新建（须带 outcome，人审定性）；
   * 已存在走 reviewExperienceNote 回填。本人点击即人审事件（不走批准卡）；
   * misTransfer.by 一律取宿主可信身份。机器闸不否决人审——本面不设审计闸。
   */
  @Remote('annotateExperience')
  async remoteExportAnnotateExperience(request: {
    runId: string
    outcome?: 'success' | 'partial' | 'failure' | 'pending-human'
    outcomeReason?: string
    counterexample?: boolean
    misTransfer?: { judged: boolean; note?: string }
    reviewFocus?: string[]
    reusedFromRunId?: string
  }): Promise<{
    note: ExperienceNote
    created: boolean
    humanReviewRequired: true
  }> {
    return guard(() => {
      const reviewer = requireReviewerHostId()
      if (this.strict) this.readRun(request.runId)
      const hasPatch =
        request.outcome !== undefined ||
        request.outcomeReason !== undefined ||
        request.counterexample !== undefined ||
        request.misTransfer !== undefined ||
        request.reviewFocus !== undefined ||
        request.reusedFromRunId !== undefined
      if (!hasPatch) {
        throw new AgentToolError(
          'INVALID_ARGS',
          '至少提供 outcome / outcomeReason / counterexample / misTransfer / reviewFocus / reusedFromRunId 之一',
        )
      }
      if (request.misTransfer !== undefined && typeof request.misTransfer.judged !== 'boolean') {
        throw new AgentToolError('INVALID_ARGS', 'misTransfer.judged 必须是 boolean')
      }
      const misPatch = request.misTransfer !== undefined
        ? {
            judged: request.misTransfer.judged,
            by: reviewer,
            ...(request.misTransfer.note !== undefined ? { note: request.misTransfer.note } : {}),
          }
        : undefined

      let existing: ExperienceNote | null = null
      try {
        existing = loadExperienceNote(this.ws.root, request.runId)
      } catch (e) {
        if (e instanceof PackageStoreError && e.code === 'NOT_FOUND') existing = null
        else throw e
      }
      if (existing !== null) {
        const note = reviewExperienceNote(this.ws.root, request.runId, {
          outcome: request.outcome,
          outcomeReason: request.outcomeReason,
          counterexample: request.counterexample,
          misTransfer: misPatch,
          reviewFocus: request.reviewFocus,
          ...(request.reusedFromRunId !== undefined ? { reusedFromRunId: request.reusedFromRunId } : {}),
          // 人审回填者留痕（宿主可信身份）：区分机械映射与人审定性
          reviewedBy: reviewer,
        })
        return { note, created: false, humanReviewRequired: true as const }
      }

      // 新建路径：outcome 必填（人审定性）；签名从 RunRecord + 包机械导出（同 S5.4.2）
      if (request.outcome === undefined) {
        throw new AgentToolError('INVALID_ARGS', '经验记录不存在：创建时必须提供 outcome')
      }
      const rec = loadRunRecord(this.ws.root, request.runId)
      const pkg = loadPackage(this.ws.versionDir(rec.package.name, rec.package.version))
      const base = experienceFromRun(rec, pkg)
      const note: ExperienceNote = {
        ...base,
        outcome: request.outcome,
        ...(request.outcomeReason !== undefined ? { outcomeReason: request.outcomeReason } : {}),
        counterexample: request.counterexample === true,
        ...(misPatch !== undefined ? { misTransfer: { ...misPatch, note: misPatch.note ?? '' } } : {}),
        ...(request.reviewFocus !== undefined ? { reviewFocus: [...request.reviewFocus] } : {}),
        ...(request.reusedFromRunId !== undefined
          ? {
              reusedFrom: {
                runId: request.reusedFromRunId,
                diff: buildDiffTable(base.signature, loadExperienceNote(this.ws.root, request.reusedFromRunId).signature),
              },
            }
          : {}),
        // 人审回填者留痕（宿主可信身份）：新建即人审定性（区别于 experienceFromRun 机械初稿）
        reviewedBy: reviewer,
        savedAt: new Date().toISOString(),
      }
      saveExperienceNote(this.ws.root, note)
      return { note, created: true, humanReviewRequired: true as const }
    })
  }

  /**
   * 经验抽象（反馈闭环②断链 A 工作台入口 / 断链 B includePriorVersions）：
   * 聚簇成功/反例经验 → SkillTemplate/RedLine/ExclusionRule 草案入知识库人审队列。
   * 只入队、永不直写包；物化必经 ontoKnowledge.materialize 人审。
   * includePriorVersions：同包 meta.name 历史版本经验（含 ISSUED 生产版）参赛，
   * 草案落当前 DRAFT 版本——fork 后不必绕 CLI 先在旧版本出草案。
   */
  @Remote('abstractExperiences')
  async remoteExportAbstractExperiences(request: {
    packageId?: string
    minCluster?: number
    includePriorVersions?: boolean
  }): Promise<{
    package: string
    scanned?: Array<{ package: string; skipped?: string; queued: number; skills: number; counters: number }>
    queued: Array<{ id: string; name: string; targetKind: string; status: string; members: number; runId: string }>
    skills: number
    counters: number
    humanReviewRequired: true
  }> {
    return guard(() => {
      requireReviewerHostId()
      const knowledge = new KnowledgeStore(this.dataDir)
      return abstractExperienceInto(this.ws, knowledge, {
        ...(request.packageId !== undefined ? { packageId: request.packageId } : {}),
        ...(request.minCluster !== undefined ? { minCluster: request.minCluster } : {}),
        ...(request.includePriorVersions !== undefined
          ? { includePriorVersions: request.includePriorVersions }
          : {}),
      })
    })
  }

  /* ── 发布台账（交付线双轨对称，图注「激活 · 版本回滚同机制」）────────────
   * 平台轨 UI 面（工作台包管理）与客户轨 seed-release.mjs、Agent 工具面共用同一
   * ReleaseStore。人审口径：本人点击即人审事件——宿主可信身份留痕（authorizedBy），
   * 不走工具面批准卡（与客户轨 seed-release activate 同信任级）。激活/回滚只动
   * 自身活动指针，history 保留。 */

  /** 发布台账视图（人审面）：活动指针 + 工作区版本 × manifest 状态 + 历史。 */
  @Remote('listReleases')
  async remoteExportListReleases(): Promise<{
    packages: Array<{
      name: string
      activeVersion: string | null
      versions: Array<{ version: string; status: string; hasManifest: boolean }>
    }>
    history: Array<{
      action: 'import' | 'activate' | 'rollback'
      package: { name: string; version: string }
      from: string | null
      to: string | null
      at: string
      by: string
    }>
  }> {
    return guard(() => {
      requireReviewerHostId()
      const manifests = this.releases.listManifests()
      const byName = new Map<string, Array<{ version: string; status: string; hasManifest: boolean }>>()
      for (const v of this.ws.listVersions()) {
        const list = byName.get(v.name) ?? []
        list.push({
          version: v.version,
          status: v.status,
          hasManifest: manifests.some((m) => m.package.name === v.name && m.package.version === v.version),
        })
        byName.set(v.name, list)
      }
      // 已发布但工作区无源的版本也可见（发布台账是独立外层，不依赖工作区目录）
      for (const m of manifests) {
        const list = byName.get(m.package.name) ?? []
        if (!list.some((v) => v.version === m.package.version)) {
          list.push({ version: m.package.version, status: 'ISSUED', hasManifest: true })
          byName.set(m.package.name, list)
        }
      }
      return {
        packages: [...byName.entries()].map(([name, versions]) => ({
          name,
          activeVersion: this.releases.activeVersion(name),
          versions: [...versions].sort((a, b) => (a.version < b.version ? 1 : -1)),
        })),
        history: this.releases.readHistory().map((h) => ({
          action: h.action,
          package: h.package,
          from: h.from ?? null,
          to: h.to,
          at: h.at,
          by: h.by,
        })),
      }
    })
  }

  /**
   * 发布（平台轨 UI 面）：工作区已签发包 → 发布台账（同摘要幂等）。
   * 两式：纯内容 dataset 包（无 sourceId，只收编台账）｜连接器包（sourceId +
   * 受控基址，shape/source-maps 校验 + 数据源配置落盘 + 连接器免重启登记）。
   * checkReplay：发布前跑随包夹具回放验收（缺数诊断/基线对照不过即拒发；要求验收时全场景须有夹具，缺一即拒）。
   * 不激活——激活是独立人工动作（activateRelease）。
   */
  @Remote('publishRelease')
  async remoteExportPublishRelease(request: {
    name: string
    version: string
    sourceId?: string
    sourceKind?: 'simulated' | 'formal'
    apiBaseUrl?: string
    apiTokenEnv?: string
    checkReplay?: boolean
  }): Promise<{
    name: string
    version: string
    mode: 'content' | 'connector'
    imported: boolean
    idempotent: boolean
    packageDigest: string
    replayChecked: number
    activated: false
    humanReviewRequired: true
  }> {
    return guard(() => {
      const reviewer = requireReviewerHostId()
      const dir = this.ws.versionDir(request.name, request.version)
      let pkg: OntologyPackage
      try {
        pkg = loadPackage(dir)
      } catch {
        throw new AgentToolError('NOT_FOUND', `包不存在或无法加载: ${request.name}@${request.version}`)
      }
      const hasSource = typeof request.sourceId === 'string' && request.sourceId !== ''
      const mode: 'content' | 'connector' = hasSource ? 'connector' : 'content'
      let sourceCfg:
        | {
            sourceId: string
            sourceKind: 'simulated' | 'formal'
            apiBaseUrl: string
            apiTokenEnv?: string
            shape: NonNullable<OntologyPackage['apiSources'][number]['shape']>
          }
        | undefined
      if (hasSource) {
        if (request.sourceKind === undefined || request.apiBaseUrl === undefined) {
          throw new AgentToolError('INVALID_ARGS', '连接器模式须提供 sourceKind 与 apiBaseUrl（纯内容包不传 sourceId）')
        }
        // sourceId 归属（受控数据源全局命名空间）：先于 importRelease 预检——
        // 避免「台账已录、连接器未登记」半态与重试不收敛（与 Agent publish_business 同口径）
        const owner = loadSourceConfigs(this.dataDir).find((c) => c.sourceId === request.sourceId)
        if (owner !== undefined && owner.package.name !== request.name) {
          throw new AgentToolError(
            'INVALID_ARGS',
            `sourceId ${request.sourceId} 已被 ${owner.package.name}@${owner.package.version} 占用：换 sourceId 或由原包发布`,
          )
        }
        const src = pkg.apiSources.find((s) => s.id === request.sourceId)
        if (src === undefined || src.shape === undefined) {
          throw new AgentToolError('INVALID_ARGS', `${request.sourceId} 未在包 apiSources 声明 shape`)
        }
        if ((pkg.sourceMaps ?? []).length === 0) {
          throw new AgentToolError('INVALID_ARGS', '包内无 source-maps：先完成映射（source map init/preview）')
        }
        const kind = parseSourceKind(request.sourceKind ?? '')
        const url = parseControlledBaseUrl(request.apiBaseUrl ?? '')
        const tokenEnv =
          request.apiTokenEnv !== undefined && request.apiTokenEnv !== ''
            ? parseTokenEnvName(request.apiTokenEnv)
            : undefined
        const token = tokenEnv !== undefined ? resolveTokenEnv(tokenEnv) : null
        if (tokenEnv !== undefined && token === null) {
          throw new AgentToolError('INVALID_ARGS', `令牌 env ${tokenEnv} 缺失/为空：请先在宿主 env 配置后重试`)
        }
        sourceCfg = {
          sourceId: request.sourceId as string,
          sourceKind: kind,
          apiBaseUrl: request.apiBaseUrl as string,
          ...(tokenEnv !== undefined ? { apiTokenEnv: tokenEnv } : {}),
          shape: src.shape,
        }
      }

      // 可选回放验收（发布门槛，与 Agent publish_business 共用 runReplayAcceptance 口径）：
      // 全场景夹具 → 映射 → 缺数诊断 + 基线对照；缺夹具/缺数/不一致任一即拒，不得空验收。
      const replayChecked = request.checkReplay === true
        ? runReplayAcceptance(dir, pkg, sourceCfg !== undefined ? sourceCfg.sourceId : undefined)
        : 0

      const manifest = buildReleaseManifest(dir, {
        coreCompat: { min: '0.2.0' },
        runtimeCompat: { min: '0.2.0' },
        releasedBy: reviewer,
      })
      const imported = this.releases.importRelease({
        kind: 'controlled-upload',
        bundle: buildReleaseBundle(dir, manifest),
      })
      if (sourceCfg !== undefined) {
        // 受控数据源配置落盘先行 + 连接器免重启登记（与 Agent publish_business 同口径）
        upsertSourceConfig(this.dataDir, {
          sourceId: sourceCfg.sourceId,
          package: { name: request.name, version: request.version },
          sourceKind: sourceCfg.sourceKind,
          apiBaseUrl: sourceCfg.apiBaseUrl,
          ...(sourceCfg.apiTokenEnv !== undefined ? { apiTokenEnv: sourceCfg.apiTokenEnv } : {}),
          registeredAt: new Date().toISOString(),
        })
        const token = sourceCfg.apiTokenEnv !== undefined ? resolveTokenEnv(sourceCfg.apiTokenEnv) : null
        if (dataSources.has(sourceCfg.sourceId)) dataSources.unregister(sourceCfg.sourceId)
        dataSources.register(
          sourceCfg.sourceId,
          createMappedDataConnector({
            sourceId: sourceCfg.sourceId,
            baseUrl: sourceCfg.apiBaseUrl,
            shape: sourceCfg.shape,
            maps: pkg.sourceMaps ?? [],
            kind: sourceCfg.sourceKind,
            mapBasis: { package: { name: request.name, version: request.version } },
            ...(token !== null ? { auth: { token } } : {}),
          }),
        )
      }
      return {
        name: request.name,
        version: request.version,
        mode,
        imported: true,
        idempotent: imported.idempotent,
        packageDigest: imported.packageDigest,
        replayChecked,
        activated: false as const,
        humanReviewRequired: true as const,
      }
    })
  }

  /** 激活（人工动作）：新运行只绑活动版本；同包其它版本拒绝（受管闸）。 */
  @Remote('activateRelease')
  async remoteExportActivateRelease(request: {
    name: string
    version: string
  }): Promise<{ name: string; version: string; previous: string | null; humanReviewRequired: true }> {
    return guard(() => {
      const reviewer = requireReviewerHostId()
      const act = this.releases.activate(request.name, request.version, { authorizedBy: reviewer })
      return {
        name: request.name,
        version: request.version,
        previous: act.previous,
        humanReviewRequired: true as const,
      }
    })
  }

  /** 回滚（版本回滚同机制）：只动该包自身活动指针，history 保留；无上一版本拒绝。 */
  @Remote('rollbackRelease')
  async remoteExportRollbackRelease(request: {
    name: string
  }): Promise<{ name: string; rolledBackTo: string; previous: string | null; humanReviewRequired: true }> {
    return guard(() => {
      const reviewer = requireReviewerHostId()
      const act = this.releases.rollback(request.name, { authorizedBy: reviewer })
      return {
        name: request.name,
        rolledBackTo: act.package.version,
        previous: act.previous,
        humanReviewRequired: true as const,
      }
    })
  }
}
