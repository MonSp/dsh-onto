/**
 * dsh 原生 agent 工具面：场景执行 / 只读查询 / 知识上传。
 *
 * 约束（工具面信任边界；三策略收口见 agent-policy / agent-grants / 本模块分工）：
 * - 签发/审阅端点永不注册（规范 §12.4）；
 * - 策略裁决全部在 agent-policy（禁语/错误信封/契约断言）与 agent-grants（收权），
 *   本模块只做注册、投影与数据双通道；
 * - run_scenario 工具结果恒含 ruleId 回指、humanReviewRequired=true 与禁语扫描。
 * @module @dsh-onto/backend/agent-tools
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { JsonValue, LlmPort } from '@dsh-onto/core'
import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, resolve, dirname as pathDirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { runtimeContextForHost } from './context.js'
import { bindRuntimeHost } from './host-binding.js'
import { HarnessLlm, UnavailableLlm } from './llm-harness.js'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  HeuristicLlm,
  KStore,
  KnowledgeStore,
  PackageStoreError,
  PackageWorkspace,
  SOURCE_TYPES,
  abstractCounterexampleDrafts,
  abstractSkillDrafts,
  buildDefaultReportSurface,
  buildDiffTable,
  buildRunDiffView,
  buildRunRecord,
  buildRunReport,
  buildTaskSignature,
  checkAnswerable,
  compareRunRecords,
  deriveFeatures,
  draftsFromExploration,
  effectiveTokens,
  expandEntity,
  experienceFromRun,
  exploreSourceRows,
  findReportPageForScenario,
  fixtureToRows,
  goldenDigest,
  isInsideDir,
  isSafeRunId,
  isValidId,
  isSafeRelPath,
  judgeRun,
  listEvalLedger,
  listExperienceNotes,
  listReportPages,
  listRunRecords,
  loadExperienceNote,
  loadPackage,
  loadReportPage,
  loadRunRecord,
  loadRunRedlines,
  MAX_EXPAND_HOPS,
  projectFeatures,
  reportEvalMetrics,
  resolveReportSurface,
  retrieveSimilar,
  shapeCollectionKeys,
  trialRuleConfigFromDrafts,
  reviewExperienceNote,
  runReplay,
  runScenario,
  saveExperienceNote,
  saveReportPage,
  saveRunRecord,
  validateReportSurface,
  verifyDerived,
  writeQualityReport,
  type A2uiSurfaceMessage,
  type AnswerabilityReport,
  type DraftCandidate,
  type DraftItem,
  type DataBasisInput,
  type EvalJudgmentEntry,
  type EvalMetrics,
  type EvalMeta,
  type ExpandResult,
  type ExperienceNote,
  type MappingEvidenceInput,
  type ExperienceOutcome,
  type FeatureRecipe,
  type KnowledgeSourceRecord,
  type KnowledgeVersionManifest,
  type ModelGraph,
  type OntologyPackage,
  type RunArchive,
  type RunDiff,
  type RunRecord,
  type RunReport,
  type ReportSurfaceSource,
  type RuntimeDataset,
  type ScenarioRunResult,
  type SkeletonRecord,
  type SourceType,
} from '@dsh-onto/core'
import {
  AgentToolError,
  answerabilityGate,
  assertBatchContract,
  assertDiffContract,
  assertRunContract,
  asToolError,
  collectPhrases,
  configurePhraseStore,
  enforceOutputPolicy,
  isRecord,
  recalledAnswerPhrases,
  registerServerDir,
  rememberPhrases,
  recallPhrases,
  renderBatchText,
  renderEvalMetricsText,
  renderExportText,
  renderJudgeGoldenText,
  renderRunDiffText,
  renderRunText,
  requireMaskToken,
  retreatPhraseEcho,
  retreatRenderText,
  reviseTopHitAdvice,
  toolExecute,
  validateEntities,
  validateTrialDraftIds,
  type BatchRunItem,
  type BatchRunOutput,
  type BatchRunSummary,
  type TopHitRevision,
} from './agent-policy.js'
import {
  assertDatasetGranted,
  checkGrant,
  grantGuardDecision,
  pickContracts,
  readToolContracts,
  type ToolContractEntry,
} from './agent-grants.js'
import {
  actionDigest,
  digestDraftBatch,
  requestHostApproval,
  type ApprovalAsk,
  type ApprovalGrant,
  type ApprovalLike,
  type ToolExecCtx,
} from './agent-approval.js'
import { createAnswerGuard } from './agent-answer-guard.js'
import { registerSkillInvalidator } from './agent-hooks.js'
import { createPresetResolver, toolSandboxDecision } from './agent-sandbox.js'
import {
  adjudicateClaimedOrphanAction,
  connectorNature,
  currentConnectorIdentity,
  executeBehaviorAction,
  reconcileActionRecord,
  validateActionIntent,
} from './action-executor.js'
import { actionStoreFor } from './action-store.js'
import { isStrictReleaseMode, ReleaseStore } from './release-store.js'
import { ReleaseError, buildReleaseBundle, buildReleaseManifest } from './release.js'
import {
  actChecks,
  assertBusinessDataset, assertBusinessReportPage, assertBusinessRun, assertCrossCaseAccess, businessPolicy, clipDatasetForScope, parseTargetRef,
  requireBusinessIdentity, requireBizAuth, runAccessBinding, runPlaneInstances, scopeDataQuery, type BusinessIdentity, type ExistenceChecks,
} from './business-policy.js'
import { resolveDataDir } from './onto-runtime-service.js'
import { dataSources } from './data-sources.js'
import { createMappedDataConnector } from './data-source-map.js'
import { loadSourceConfigs, parseControlledBaseUrl, parseSourceKind, parseTokenEnvName, resolveTokenEnv, upsertSourceConfig } from './source-config.js'
import { compareVersions } from './agent-skills-compare.js'
import {
  assertProposalGate,
  bridgeExperienceFromDecision,
  exportRunAuditPackage,
  persistReviewDecision,
  requireAuditHostId,
  requireReviewerHostId,
  validateReviewDecision,
} from './review-decision.js'
import { buildGraphForTool, capabilitiesFor } from './model-face.js'
import { registerExpertTools } from './agent-experts.js'

/** 读取本包或 core 的 package.json version（发布激活时分记；失败回退 0.0.0）。 */
export function readOwnVersion(which: 'core' | 'runtime'): string {
  try {
    const here = pathDirname(fileURLToPath(import.meta.url))
    const rel = which === 'runtime' ? '../package.json' : '../../core/package.json'
    const doc = JSON.parse(readFileSync(join(here, rel), 'utf8')) as { version?: unknown }
    return typeof doc.version === 'string' && doc.version !== '' ? doc.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** ReleaseError → AgentToolError（活动版本绑定；P4 拒绝码透传）。 */
function assertReleaseActive(releases: ReleaseStore, name: string, version: string): void {
  try {
    releases.assertActiveBinding(name, version)
  } catch (e) {
    if (e instanceof ReleaseError) throw new AgentToolError(e.code, e.message)
    throw e
  }
}

/**
 * 运行规则面指纹——实现移至 review-decision（工具面与 UI wire 共用）；此处 re-export 保持既有导出面。
 */
export { ruleBasisDigest } from './review-decision.js'

/* ───────────────────────── M1-C 六元组接线（requireBizAuth） ───────────────────────── */

/**
 * 数据面授权收口（M1-C）：取数逐对象 read、候选之外的关系/行为读取逐引用 related-read。
 * ExistenceChecks = 包对象表（pkg.objects）+ 数据面实例（dataset.objects）。
 * analysisMode 透传：formal 读面无身份即拒（正式模式保持关闭），explore 读面无身份放行（未核验降级轴）。
 */
function gateDatasetAccess(
  pkg: OntologyPackage,
  dataset: RuntimeDataset,
  analysisMode: 'formal' | 'explore',
): void {
  const types = new Set(pkg.objects.map((o) => o.id))
  const byId = new Map(dataset.objects.map((o) => [o.id, o]))
  const plane = new Set(dataset.objects.map((o) => `${o.type}:${o.id}`))
  const checks: ExistenceChecks = {
    typeExists: (t) => types.has(t),
    instanceExists: (t, i) => plane.has(`${t}:${i}`),
  }
  for (const o of dataset.objects) {
    requireBizAuth('read', { type: o.type, instance: o.id }, checks, { analysisMode })
  }
  for (const r of dataset.relations) {
    for (const end of [r.from, r.to]) {
      const o = byId.get(end)
      // 端点不在数据面 → type 空串落类型存在性检查拒绝（fail-closed，不放行悬空引用）
      requireBizAuth('related-read', { type: o?.type ?? '', instance: String(end) }, checks, { analysisMode })
    }
  }
  for (const b of dataset.behaviors ?? []) {
    for (const ref of [b.anchorRef, b.objectRef]) {
      const s = String(ref)
      const i = s.indexOf(':')
      // ref 两形态：TYPE:instance 完整引用 / 裸实例 id（按数据面对象解析类型；解析不到 → 拒）
      if (i > 0) {
        requireBizAuth('related-read', { type: s.slice(0, i), instance: s.slice(i + 1) }, checks, { analysisMode })
      } else {
        const o = byId.get(s)
        requireBizAuth('related-read', { type: o?.type ?? '', instance: s }, checks, { analysisMode })
      }
    }
  }
}

/* ───────────────────────── 数据集双通道（S2.3） ───────────────────────── */

/** 校验并收窄 RuntimeDataset 形状；对象/关系明细留给 core 的 DATA_INGEST 对照 O1。 */
export function validateDatasetShape(value: unknown): RuntimeDataset {
  if (!isRecord(value)) {
    throw new AgentToolError('INVALID_ARGS', 'dataset 必须是 JSON 对象（objects/relations/candidates）')
  }
  const { objects, relations, candidates, behaviors } = value
  if (!Array.isArray(objects) || !Array.isArray(relations) || !Array.isArray(candidates)) {
    throw new AgentToolError('INVALID_ARGS', 'dataset 需要 objects/relations/candidates 三个数组')
  }
  // 元素级形状：下游 assertDatasetGranted 与 core 会解引用 id/type/from/to——
  // 畸形元素必须落 INVALID_ARGS 受控错误面，不得裸抛 TypeError。
  // 实例 id 重复会使收权解析歧义（同 id 异型可伪托已收权类型），一律拒绝。
  const seenObjectIds = new Set<string>()
  for (const o of objects) {
    if (!isRecord(o) || typeof o.id !== 'string' || o.id === '' || typeof o.type !== 'string' || o.type === '') {
      throw new AgentToolError('INVALID_ARGS', 'object 需要非空字符串 id 与 type')
    }
    // 声明 type 是纯类型 ID（O1/O2 语法无冒号）；「:实例」段只允许出现在引用侧
    // （objectRef/objectId）。type 夹带冒号会在收权二次剥段时被截成已收权前缀（伪托）。
    if (o.type.includes(':')) {
      throw new AgentToolError('INVALID_ARGS', `object.type 不得含实例段（收到: ${o.type}）`)
    }
    if (seenObjectIds.has(o.id)) {
      throw new AgentToolError('INVALID_ARGS', `object 实例 ID 重复: ${o.id}`)
    }
    seenObjectIds.add(o.id)
  }
  for (const r of relations) {
    if (
      !isRecord(r) ||
      typeof r.id !== 'string' ||
      r.id === '' ||
      typeof r.type !== 'string' ||
      r.type === '' ||
      typeof r.from !== 'string' ||
      r.from === '' ||
      typeof r.to !== 'string' ||
      r.to === ''
    ) {
      throw new AgentToolError('INVALID_ARGS', 'relation 需要非空字符串 id/type/from/to')
    }
    if (r.type.includes(':')) {
      throw new AgentToolError('INVALID_ARGS', `relation.type 不得含实例段（收到: ${r.type}）`)
    }
  }
  if (behaviors !== undefined && behaviors !== null) {
    if (!Array.isArray(behaviors)) {
      throw new AgentToolError('INVALID_ARGS', 'behaviors 必须是数组')
    }
    for (const b of behaviors) {
      if (!isRecord(b) || typeof b.id !== 'string' || b.id === '' || typeof b.type !== 'string' || b.type === '') {
        throw new AgentToolError('INVALID_ARGS', 'behavior 需要非空字符串 id 与 type')
      }
      if (b.type.includes(':')) {
        throw new AgentToolError('INVALID_ARGS', `behavior.type 不得含实例段（收到: ${b.type}）`)
      }
    }
  }
  for (const c of candidates) {
    if (
      !isRecord(c) ||
      typeof c.candidateId !== 'string' ||
      c.candidateId === '' ||
      typeof c.objectRef !== 'string' ||
      c.objectRef === ''
    ) {
      throw new AgentToolError('INVALID_ARGS', 'candidate 需要非空字符串 candidateId 与 objectRef')
    }
    if (!isRecord(c.features)) {
      throw new AgentToolError('INVALID_ARGS', `candidate ${c.candidateId} 缺少 features 对象`)
    }
    if (!Array.isArray(c.tags) || c.tags.some((t) => typeof t !== 'string')) {
      throw new AgentToolError('INVALID_ARGS', `candidate ${c.candidateId} 的 tags 必须是字符串数组`)
    }
  }
  return value as unknown as RuntimeDataset
}

/**
 * datasetPath / dataset 二选一（决策 D2）。
 * datasetPath 绝对或相对工作目录，且必须落在工作目录围栏内（tool-face-policy P2.1）；
 * 内联形态为完整 RuntimeDataset。`opts.baseDir` 仅供测试指定围栏根，生产不传（默认进程 cwd）。
 */
export function loadDatasetFromArgs(
  args: { datasetPath?: string; dataset?: unknown },
  opts: { baseDir?: string } = {},
): RuntimeDataset {
  const hasPath = typeof args.datasetPath === 'string' && args.datasetPath.length > 0
  const hasInline = args.dataset !== undefined && args.dataset !== null
  if (hasPath === hasInline) {
    throw new AgentToolError('INVALID_ARGS', 'datasetPath 与 dataset 必须且只能提供一个')
  }
  if (hasPath) {
    // 错误回显调用方原文，不回显 resolve() 后的绝对路径（不泄露进程 cwd）。
    const raw = args.datasetPath as string
    const path = isAbsolute(raw) ? raw : resolve(raw)
    // 工作目录围栏：越界 / junction·符号链接逃逸 / ADS 冒号一律拒绝（I3）。
    const baseDir = opts.baseDir ?? process.cwd()
    const rel = relative(baseDir, path)
    if (!isInsideDir(baseDir, path) || !isSafeRelPath(rel)) {
      throw new AgentToolError(
        'INVALID_ARGS',
        `dataset 文件越出工作目录（围栏防穿越）: ${raw} ——会话工作区或外部夹具请改用 dataset 内联传入`,
      )
    }
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      // D1 方案 B：相对路径按进程 cwd 解析，会话 cwd 不同处必然读不到——
      // 报错直接给可复制内联示例，调用方无需再猜恢复路径。
      throw new AgentToolError(
        'INVALID_ARGS',
        `无法读取 dataset 文件: ${raw} ——相对路径按平台进程工作目录解析，会话工作区或外部夹具请改用 dataset 内联，`
          + '样例数据在 dsh-onto 源码检出目录的 examples/ 下（aml-run.json / med-run.json / tax-run.json），'
          + '可复制示例: {"objects":[],"relations":[],"candidates":[]}',
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new AgentToolError('INVALID_ARGS', `dataset 文件不是合法 JSON: ${raw}`)
    }
    // 信任面（可信取数 T1.2）：载入即打来源标记——文件=工作区供数，内联=Agent 供数。
    return { ...validateDatasetShape(parsed), provenance: 'file' }
  }
  return { ...validateDatasetShape(args.dataset), provenance: 'inline' }
}

/* ───────────────────────── 只读查询投影 ───────────────────────── */

export function summarizePackage(pkg: OntologyPackage, face: 'run' | 'dev' = 'dev'): Record<string, unknown> {
  return {
    meta: {
      name: pkg.meta.name,
      version: pkg.meta.version,
      domain: pkg.meta.domain,
      status: pkg.meta.status,
    },
    counts: {
      objects: pkg.objects.length,
      relations: pkg.relations.length,
      behaviors: pkg.behaviors.length,
      scoreRules: pkg.scoreRules.length,
      exclusionRules: pkg.exclusionRules.length,
      skillTemplates: pkg.skillTemplates.length,
      scenarios: pkg.scenarios.length,
    },
    // 规则黑盒化（信任链边界决策记录·判断二）：规则清单归 dev 面；run 面只留 counts 的「有无」。
    ...(face === 'dev'
      ? { ruleIds: [...pkg.scoreRules.map((r) => r.id), ...pkg.exclusionRules.map((r) => r.id)] }
      : {}),
    scenarioIds: pkg.scenarios.map((s) => s.id),
  }
}

/** list_packages 输出投影：只保留四字段，不回显 dir 等服务端路径（S2.2 规范值）；按包名 + semver 版本序排列。 */
export function projectPackageList(
  versions: ReadonlyArray<{ name: string; version: string; status: string; domain: string; dir?: string }>,
): Array<{ name: string; version: string; status: string; domain: string }> {
  return versions
    .map((v) => ({ name: v.name, version: v.version, status: v.status, domain: v.domain }))
    .sort((a, b) => (a.name === b.name ? compareVersions(a.version, b.version) : a.name < b.name ? -1 : 1))
}

export function ruleDossier(pkg: OntologyPackage, ruleId?: string): Record<string, unknown> {
  const scoreRules = pkg.scoreRules.map((r) => ({
    id: r.id,
    name: r.name,
    kind: 'score',
    weight: r.weight,
    expression: r.expression,
    threshold: r.threshold ?? null,
    evidenceTemplate: r.evidenceTemplate ?? null,
  }))
  const exclusionRules = pkg.exclusionRules.map((r) => ({
    id: r.id,
    name: r.name,
    kind: 'exclusion',
    action: r.action,
    factor: r.factor ?? null,
    condition: r.condition,
  }))
  if (ruleId === undefined) {
    return {
      scoreRules: scoreRules.map(({ kind: _kind, ...rest }) => rest),
      exclusionRules: exclusionRules.map(({ kind: _kind, ...rest }) => rest),
    }
  }
  const hit = scoreRules.find((r) => r.id === ruleId) ?? exclusionRules.find((r) => r.id === ruleId)
  if (hit === undefined) throw new AgentToolError('NOT_FOUND', `规则不存在: ${ruleId}`)
  return { rule: hit }
}

/**
 * 规则摘要投影（run 面，信任链边界决策记录·判断二）：只给「有无 + ruleId 引用」——
 * 判定依据（权重/表达式/阈值/证据模板/排除动作与条件）不进 run 面；全量口径见 ruleDossier（dev 面）。
 */
export function ruleSummary(pkg: OntologyPackage, ruleId?: string): Record<string, unknown> {
  const rules = [
    ...pkg.scoreRules.map((r) => ({ id: r.id, name: r.name, kind: 'score' })),
    ...pkg.exclusionRules.map((r) => ({ id: r.id, name: r.name, kind: 'exclusion' })),
  ]
  if (ruleId === undefined) return { rules }
  const hit = rules.find((r) => r.id === ruleId)
  if (hit === undefined) throw new AgentToolError('NOT_FOUND', `规则不存在: ${ruleId}`)
  return { rule: hit }
}

/**
 * 收权摘要投影（run 面，判断二同族）：只给「可引用 ID 有无」清单——
 * grantScope/idRule/可读入参出参是收权口径，归 dev 面全量（pickContracts）。
 */
export function contractSummary(contracts: ReadonlyArray<ToolContractEntry>): Record<string, unknown> {
  return {
    objectIds: [...new Set(contracts.map((c) => c.objectId ?? c.relationId ?? c.id))],
  }
}

export function scenarioCatalog(pkg: OntologyPackage): Record<string, unknown> {
  return {
    scenarios: pkg.scenarios.map((s) => ({
      id: s.id,
      name: s.name,
      goal: s.goal,
      boundary: s.boundary,
      inputs: s.inputs.map((i) => ({ name: i.name, type: i.type, required: i.required })),
      outputFields: s.outputs.fields,
    })),
  }
}

/** 上传回执摘要：只保留 S2.2 规范字段，不回显 content（§12.3 大块数据不进模型上下文）。 */
export function sourceSummary(rec: KnowledgeSourceRecord): Record<string, unknown> {
  return {
    id: rec.id,
    sourceType: rec.sourceType,
    name: rec.name,
    sha256: rec.sha256,
    parseStatus: rec.parseStatus,
  }
}

/**
 * packageId（`name@version`）必须是工作区真实包；格式错 → INVALID_ARGS，不存在 → NOT_FOUND。
 * 返回裸包名：知识管线（parse → 候选 → materialize）与工作台 listSources 均按
 * `meta.name` 裸名比对，入库带 `@version` 会恒判 package mismatch（S2.6 闭环）。
 */
export function requireExistingPackage(
  versions: ReadonlyArray<{ name: string; version: string }>,
  packageId: string,
): string {
  const at = packageId.lastIndexOf('@')
  const name = at > 0 ? packageId.slice(0, at) : ''
  const version = at > 0 ? packageId.slice(at + 1) : ''
  if (!name || !version) {
    throw new AgentToolError('INVALID_ARGS', `packageId 须为 name@version 形式: ${packageId}`)
  }
  if (!versions.some((v) => v.name === name && v.version === version)) {
    throw new AgentToolError('NOT_FOUND', `包不存在: ${packageId}`)
  }
  return name
}

/* ── 三层本体 K 层（ontology-three-layer P1）：只读发现面 ────────────────── */

/** K 版本时间线摘要（工具面投影；不倾倒快照内容）。 */
export function kVersionSummary(
  manifest: KnowledgeVersionManifest,
  activeVersion: string | null,
): Record<string, unknown> {
  return {
    kver: manifest.kver,
    seq: manifest.seq,
    status: manifest.status,
    active: manifest.kver === activeVersion,
    parent: manifest.parent,
    createdAt: manifest.createdAt,
    ...(manifest.createdBy !== undefined ? { createdBy: manifest.createdBy } : {}),
    ...(manifest.issuedAt !== undefined ? { issuedAt: manifest.issuedAt } : {}),
    ...(manifest.issuedBy !== undefined ? { issuedBy: manifest.issuedBy } : {}),
    contentDigest: manifest.contentDigest,
    appliedDrafts: manifest.appliedDrafts ?? [],
  }
}

export function listKVersionsForTool(k: KStore): Record<string, unknown> {
  const index = k.loadIndex()
  return {
    namespace: index.namespace,
    activeVersion: index.activeVersion,
    tags: index.tags.map((t) => t.tag),
    versions: k.listVersions().map((m) => kVersionSummary(m, index.activeVersion)),
  }
}

export function getKVersionForTool(k: KStore, args: { version?: unknown }): Record<string, unknown> {
  const index = k.loadIndex()
  const versions = k.listVersions()
  const explicit = typeof args.version === 'string' ? args.version.trim() : ''
  const ref =
    explicit !== ''
      ? explicit
      : index.activeVersion ?? (versions.length > 0 ? versions[versions.length - 1].kver : '')
  if (ref === '') throw new AgentToolError('NOT_FOUND', '尚无 K 版本（知识本体为空）')
  const { manifest, snapshot } = k.getVersion(ref)
  return {
    manifest,
    active: manifest.kver === index.activeVersion,
    counts: {
      objects: snapshot.objects.length,
      relations: snapshot.relations.length,
      dicts: snapshot.dicts.length,
      terms: snapshot.terms.length,
    },
    objects: snapshot.objects.map((o) => ({ id: o.id, name: o.name, attributes: o.attributes.length })),
    relations: snapshot.relations.map((r) => ({ id: r.id, name: r.name, from: r.from, to: r.to })),
    dicts: snapshot.dicts.map((d) => ({ id: d.id, name: d.name, values: d.values.length })),
    terms: snapshot.terms.map((t) => ({ id: t.id, name: t.name, aliases: t.aliases ?? [] })),
  }
}

/* ── D3：对话建包 / 骨架落盘（人审契约同族） ───────────────────────────── */

/**
 * 对话建包（D3）：只产 DRAFT 空包；同名同版本由 PackageWorkspace 拒绝（PACKAGE_EXISTS，
 * 不幂等覆盖）。不回显服务端目录（P2.4）。
 * humanApproved：建包是对话写动作，须用户明确要求建包（与 save_skeleton 同族契约）。
 */
export function createPackageForPkg(
  ws: { createPackage(meta: { name: string; version: string; domain: string }): string },
  args: { name?: unknown; version?: unknown; domain?: unknown; humanApproved?: unknown },
): { name: string; version: string; domain: string; status: 'DRAFT' } {
  assertHumanApproved(args.humanApproved, '建包')
  const name = typeof args.name === 'string' ? args.name.trim() : ''
  const version = typeof args.version === 'string' ? args.version.trim() : ''
  const domain = typeof args.domain === 'string' ? args.domain.trim() : ''
  if (name === '' || version === '' || domain === '') {
    throw new AgentToolError('INVALID_ARGS', 'name/version/domain 均为必填非空字符串')
  }
  // 包名单段 kebab-case（与工具描述一致；路径安全另由 versionDir isPlainSegment 兜底）。
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new AgentToolError('INVALID_ARGS', `name 须为 kebab-case（小写字母数字与连字符）: ${name}`)
  }
  // 域码进输出渲染：限定大写字母数字，兼作红线面（自由文本域码可夹带禁语）。
  if (!/^[A-Z0-9]{1,12}$/.test(domain)) {
    throw new AgentToolError('INVALID_ARGS', `domain 非法（大写字母数字 1–12 位）: ${domain}`)
  }
  try {
    ws.createPackage({ name, version, domain })
  } catch (e) {
    // 受控业务错误保留机器码与入参级 message（不含路径）；其余交给 toolExecute 信封。
    if (e instanceof PackageStoreError) throw new AgentToolError(e.code, e.message)
    throw e
  }
  return { name, version, domain, status: 'DRAFT' }
}

/**
 * 骨架落盘（D3）：`confirmed` 恒随 `humanApproved`——骨架确认（I6 前置）只由用户在会话中
 * 明确点头驱动，agent 不得自确认（与 apply_draft 同族人审契约）。
 * 包须 `name@version` 存在；ISSUED 只读；ids 非空、去重、全过 ID 语法（TYPE-TAG-NAME / dict-slug）。
 */
export function saveSkeletonForPkg(
  knowledge: KnowledgeStore,
  ws: { versionDir(name: string, version: string): string },
  versions: ReadonlyArray<{ name: string; version: string }>,
  args: { packageId?: unknown; domainCode?: unknown; ids?: unknown; problem?: unknown; humanApproved?: unknown },
): SkeletonRecord {
  assertHumanApproved(args.humanApproved, '确认骨架')
  const packageId = typeof args.packageId === 'string' ? args.packageId : ''
  const name = requireExistingPackage(versions, packageId)
  const version = packageId.slice(packageId.lastIndexOf('@') + 1)
  const dir = ws.versionDir(name, version)
  let status: string
  try {
    status = loadPackage(dir).meta.status
  } catch {
    throw new AgentToolError('NOT_FOUND', `包不存在或无法加载: ${packageId}`)
  }
  if (status === 'ISSUED') {
    throw new AgentToolError('PACKAGE_READONLY', `${packageId} 已签发只读：骨架修改须 fork 新版本`)
  }
  const domainCode = typeof args.domainCode === 'string' ? args.domainCode.trim() : ''
  if (domainCode === '') throw new AgentToolError('INVALID_ARGS', 'domainCode 必填')
  if (!/^[A-Z0-9]{1,12}$/.test(domainCode)) {
    throw new AgentToolError('INVALID_ARGS', `domainCode 非法（大写字母数字 1–12 位）: ${domainCode}`)
  }
  const ids = args.ids
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new AgentToolError('INVALID_ARGS', 'ids 必须是非空字符串数组')
  }
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of ids) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new AgentToolError('INVALID_ARGS', 'ids 含空项')
    }
    const id = raw.trim()
    if (!isValidId(id)) throw new AgentToolError('INVALID_ARGS', `非法 ID: ${id}`)
    if (seen.has(id)) throw new AgentToolError('INVALID_ARGS', `ID 重复: ${id}`)
    seen.add(id)
    normalized.push(id)
  }
  return knowledge.skeletons.save({
    packageId: name,
    domainCode,
    confirmed: true,
    ids: normalized,
    ...normalizeProblemDef(args.problem),
  })
}

/**
 * 业务问题定义轻结构（建模前置，issue #30 差量①）：goal/boundary/expected/counterexamples
 * 形状校验——字符串/字符串数组；空对象不落键。反例是业务级「不算命中」样例，不与
 * 经验层 counterexample 混用。
 */
function normalizeProblemDef(raw: unknown): { problem?: SkeletonRecord['problem'] } {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AgentToolError('INVALID_ARGS', 'problem 必须是对象 {goal, boundary, expected[], counterexamples[]}')
  }
  const p = raw as Record<string, unknown>
  const str = (v: unknown): string | undefined => {
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'string') throw new AgentToolError('INVALID_ARGS', 'problem 字符串字段须是字符串')
    const t = v.trim()
    return t === '' ? undefined : t
  }
  const strList = (v: unknown): string[] | undefined => {
    if (v === undefined || v === null) return undefined
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
      throw new AgentToolError('INVALID_ARGS', 'problem 列表字段须是字符串数组')
    }
    const out = (v as string[]).map((s) => s.trim()).filter((s) => s !== '')
    return out.length > 0 ? out : undefined
  }
  const problem = {
    ...(str(p.goal) !== undefined ? { goal: str(p.goal) } : {}),
    ...(str(p.boundary) !== undefined ? { boundary: str(p.boundary) } : {}),
    ...(strList(p.expected) !== undefined ? { expected: strList(p.expected) } : {}),
    ...(strList(p.counterexamples) !== undefined ? { counterexamples: strList(p.counterexamples) } : {}),
  }
  return Object.keys(problem).length > 0 ? { problem } : {}
}

/** packageId 归一为裸包名（旧数据可能存 name@version；与 knowledge 管线同口径）。 */
function normalizePkgId(packageId: string): string {
  const at = packageId.lastIndexOf('@')
  return at > 0 ? packageId.slice(0, at) : packageId
}

/**
 * 人审契约（I1/I5）：apply_draft / reject_draft 必须显式携带 humanApproved=true——
 * 仅当用户在会话中明确审定后代执行；agent 不得自行批准/驳回。
 */
export function assertHumanApproved(value: unknown, action: string): void {
  if (value !== true) {
    throw new AgentToolError(
      'INVALID_ARGS',
      `humanApproved 必须为 true（人审契约：仅在用户明确指示${action}后代执行；agent 不得自行${action}）`,
    )
  }
}

/** 知识上传（工具面薄封装）：入参 `name@version` 校验存在性，入库 packageId 归一为裸包名。 */
export function uploadKnowledgeForPkg(
  knowledge: KnowledgeStore,
  versions: ReadonlyArray<{ name: string; version: string }>,
  input: { packageId: string; sourceType: SourceType; name: string; content: string },
): KnowledgeSourceRecord {
  const packageName = requireExistingPackage(versions, input.packageId)
  return knowledge.uploadSource({ ...input, packageId: packageName })
}

export interface ExploreSourceToolInput {
  ws: PackageWorkspace
  knowledge: KnowledgeStore
  name?: unknown
  version?: unknown
  data?: unknown
  sourceId?: unknown
  collections?: unknown
  draft?: unknown
}

/** 诊断消息去值（仅 agent 摘要用；不改 core 诊断语义）：保留 code/where/字段名/期望类型/dictId 等结构信息。 */
function sanitizeDiagnosticMessage(code: string, message: string): string {
  if (code === 'SM_TYPE_MISMATCH') {
    const idx = message.indexOf(': ')
    if (idx > 0) {
      const head = message.slice(0, idx)
      let reason = message.slice(idx + 2)
      reason = reason.replace(/^(期望 date，实得不可解析):.*/, '$1（原始值已省略）')
      reason = reason.replace(/^(枚举值不在 [^:]+):.*/, '$1（原始值已省略）')
      return `${head}: ${reason}`
    }
    return message
  }
  if (code === 'SM_REF_BROKEN' || code === 'SM_REF_PENDING' || code === 'SM_ID_CONFLICT') {
    // 这些诊断消息可能内嵌样本 id/单元格值：仅保留结构性前缀（code/where 已定位），省略值段
    const idx = Math.max(message.indexOf('：'), message.indexOf(': '))
    if (idx > 0) return `${message.slice(0, idx)}（原始值已省略）`
    return message
  }
  return message
}

function sanitizeDiagnosticsForTool<T extends { code: string; message: string }>(diags: readonly T[]): T[] {
  return diags.map((d) => ({ ...d, message: sanitizeDiagnosticMessage(d.code, d.message) }))
}

/**
 * T1 数据探查（`explore_source_data` 执行体，可单测的导出纯装配）：
 * 内联 data（object|array，不收路径；数组仅支持单集合且非 snapshot shape）→ fixtureToRows →
 * exploreSourceRows → 摘要 `{origin, collections, suggestions, alreadyMappedCollections,
 * emptyCollections, diagnostics, coverage, gaps, drafts?, humanReviewRequired:true}`
 * （不回显原始行正文；diagnostics.message 去值防泄漏）；0 行样本 → INVALID_ARGS。
 * `draft=true` 且确有有效建议时才把样本体以 SCHEMA_API 原料入原料库，并把 SourceMap 草案
 * 入 pending 队列（provenance.sourceId；confidence 0.6 → forcedReview）；永不直写包。
 * 入参错误 → INVALID_ARGS；包不存在/不可加载 → NOT_FOUND（不回显服务端路径）。
 */
export function exploreSourceForTool(input: ExploreSourceToolInput): Record<string, unknown> {
  if (typeof input.name !== 'string' || input.name.trim() === '') {
    throw new AgentToolError('INVALID_ARGS', 'name 必填（包名）')
  }
  if (typeof input.version !== 'string' || input.version.trim() === '') {
    throw new AgentToolError('INVALID_ARGS', 'version 必填（版本号）')
  }
  const name = input.name.trim()
  const version = input.version.trim()
  if (input.data === null || typeof input.data !== 'object') {
    throw new AgentToolError('INVALID_ARGS', 'data 必须是内联 JSON 对象或数组（不收路径）')
  }
  let sourceId: string | undefined
  if (input.sourceId !== undefined) {
    if (typeof input.sourceId !== 'string' || input.sourceId.trim() === '') {
      throw new AgentToolError('INVALID_ARGS', 'sourceId 须为非空字符串')
    }
    sourceId = input.sourceId.trim()
  }
  let explicitCols: string[] | undefined
  if (input.collections !== undefined) {
    if (
      !Array.isArray(input.collections)
      || input.collections.length === 0
      || input.collections.some((c) => typeof c !== 'string' || c.trim() === '')
    ) {
      throw new AgentToolError('INVALID_ARGS', 'collections 须为非空字符串数组')
    }
    explicitCols = (input.collections as string[]).map((c) => c.trim())
  }
  if (input.draft !== undefined && typeof input.draft !== 'boolean') {
    throw new AgentToolError('INVALID_ARGS', 'draft 须为布尔值')
  }

  let pkg: OntologyPackage
  let dir: string
  try {
    dir = input.ws.versionDir(name, version)
  } catch {
    throw new AgentToolError('INVALID_ARGS', `包名/版本非法: ${name}@${version}`)
  }
  if (!existsSync(join(dir, 'package.yaml'))) {
    throw new AgentToolError('NOT_FOUND', `包不存在或无法加载: ${name}@${version}`)
  }
  try {
    pkg = loadPackage(dir)
  } catch {
    throw new AgentToolError('NOT_FOUND', `包不存在或无法加载: ${name}@${version}`)
  }
  const src = sourceId !== undefined
    ? pkg.apiSources.find((s) => s.id === sourceId)
    : pkg.apiSources.find((s) => s.shape !== undefined) ?? pkg.apiSources[0]
  if (src === undefined) {
    throw new AgentToolError('INVALID_ARGS', sourceId !== undefined ? `数据源不存在: ${sourceId}` : '包内没有 apiSources')
  }
  if (src.shape === undefined) {
    throw new AgentToolError('INVALID_ARGS', `${src.id} 未声明 shape（api-sources.yaml 形态块）`)
  }
  const shape = src.shape
  let dataInput: unknown = input.data
  let cols = explicitCols
  if (Array.isArray(input.data)) {
    if (shape.mode === 'snapshot') {
      throw new AgentToolError(
        'INVALID_ARGS',
        'data 为数组时无法归属集合（snapshot shape 需对象形式）：请改传 { <collection>: [...] } 或改用单集合 page-mode 并指定 collections',
      )
    }
    let col: string
    if (explicitCols !== undefined) {
      if (explicitCols.length !== 1) {
        throw new AgentToolError(
          'INVALID_ARGS',
          `data 为数组时 collections 必须恰有 1 项（实际 ${explicitCols.length} 项）；请改传 { <collection>: [...] } 或指定单一 collection`,
        )
      }
      col = explicitCols[0]
    } else {
      const shapeKeys = new Set<string>(shapeCollectionKeys(shape))
      for (const k of Object.keys(shape.collectionPaths ?? {})) shapeKeys.add(k)
      const mapCols = [...new Set((pkg.sourceMaps ?? []).map((m) => m.collection))]
      if (shapeKeys.size === 1) col = [...shapeKeys][0]
      else if (shapeKeys.size === 0 && mapCols.length === 1) col = mapCols[0]
      else {
        throw new AgentToolError(
          'INVALID_ARGS',
          'data 为数组时集合无法归属：请改传 { <collection>: [...] } 或指定单一 collection（collections 恰 1 项）',
        )
      }
    }
    dataInput = { [col]: input.data }
    cols = [col]
  } else if (cols === undefined) {
    const fromMaps = [...new Set((pkg.sourceMaps ?? []).map((m) => m.collection))]
    cols = fromMaps.length > 0 ? fromMaps : [...shapeCollectionKeys(shape)]
  }
  if (cols === undefined || cols.length === 0) {
    throw new AgentToolError('INVALID_ARGS', '无法确定集合：请给 collections（或包内 source-maps / shape.collectionPaths）')
  }
  const rows = fixtureToRows(dataInput, shape, cols)
  const totalRows = Object.values(rows).reduce((n, rs) => n + rs.length, 0)
  if (totalRows === 0) {
    throw new AgentToolError(
      'INVALID_ARGS',
      '样本为空（0 行）：未匹配到集合行——请检查 data、collections 与 shape.collectionPaths',
    )
  }
  const report = exploreSourceRows(pkg, rows)
  const summary: Record<string, unknown> = {
    origin: 'data:inline',
    collections: Object.keys(report.probe),
    suggestions: report.suggestions,
    alreadyMappedCollections: report.alreadyMappedCollections,
    emptyCollections: report.emptyCollections,
    diagnostics: sanitizeDiagnosticsForTool(report.preview.diagnostics),
    coverage: report.coverage,
    gaps: report.gaps,
    humanReviewRequired: true,
  }
  if (input.draft === true) {
    const draftItems = draftsFromExploration(report)
    const drafts: Array<{ id: string; name: string }> = []
    if (draftItems.length > 0) {
      const rec = input.knowledge.uploadSource({
        packageId: pkg.meta.name,
        sourceType: 'SCHEMA_API',
        name: `explore:${cols.join(',')}`,
        content: JSON.stringify(rows),
      })
      for (const item of draftItems) {
        const c = input.knowledge.addDraft({
          packageId: pkg.meta.name,
          item,
          provenance: { sourceId: rec.id },
        })
        drafts.push({ id: c.id, name: c.name })
      }
    }
    summary['drafts'] = drafts
  }
  return enforceOutputPolicy(summary, phrasesOfPkg(pkg))
}

/**
 * `parse_knowledge_source` 执行体（可单测）：解析一条原料为草案候选（只产 pending，永不直写包）。
 *
 * `useApi=true` 走 `deps.apiLlm`（宿主 harness LLM 适配，registerTools 注入 `ctx`）；
 * 未注入（纯函数测试 / 非宿主进程）时用抛错端口，由 `parseWithFallback` 统一回落词面启发
 * ——与旧「DeepSeekLlm 无 API key」同款降级，不清空结果。
 */
export async function parseKnowledgeForTool(
  knowledge: KnowledgeStore,
  input: { sourceId?: unknown; useApi?: unknown },
  deps: { apiLlm?: () => LlmPort } = {},
): Promise<{
  engine: 'deepseek' | 'heuristic'
  report: { received: number; accepted: number; idempotentSkipped: number; invalidDropped: number; engine: 'deepseek' | 'heuristic' }
  added: Array<{ id: string; layer: string; kind: string; name: string; confidence: number; forcedReview: boolean }>
}> {
  if (typeof input.sourceId !== 'string' || input.sourceId.trim() === '') {
    throw new AgentToolError('INVALID_ARGS', 'sourceId 必填（知识原料 id）')
  }
  if (input.useApi !== undefined && typeof input.useApi !== 'boolean') {
    throw new AgentToolError('INVALID_ARGS', 'useApi 须为布尔值')
  }
  const sourceId = input.sourceId.trim()
  const llm = input.useApi === true
    ? (deps.apiLlm !== undefined ? deps.apiLlm() : new UnavailableLlm())
    : new HeuristicLlm()
  let out: Awaited<ReturnType<KnowledgeStore['parseSource']>>
  try {
    out = await knowledge.parseSource(sourceId, llm)
  } catch (e) {
    const code = e !== null && typeof e === 'object' && 'code' in e ? String((e as { code?: unknown }).code) : ''
    if (code === 'SOURCE_NOT_FOUND') throw new AgentToolError('NOT_FOUND', `知识原料不存在: ${sourceId}`)
    if (code === 'BAD_SOURCE_TYPE' || code === 'BAD_PACKAGE_ID') {
      throw new AgentToolError('INVALID_ARGS', e instanceof Error ? e.message : String(e))
    }
    throw e
  }
  return {
    engine: out.engine,
    report: {
      received: out.report.received,
      accepted: out.report.accepted,
      idempotentSkipped: out.report.idempotentSkipped,
      invalidDropped: out.report.invalidDropped,
      engine: out.report.engine,
    },
    added: out.added.map((c) => ({
      id: c.id,
      layer: c.layer,
      kind: c.targetKind,
      name: c.name,
      confidence: c.confidence,
      forcedReview: c.forcedReview,
    })),
  }
}

/**
 * 包加载（工具面）：失败不回显底层路径，统一 NOT_FOUND；
 * 加载后过派生门禁（§8.1「场景执行与规则加载前必须过此门禁」——get_rule 规则口径
 * 与 get_package/list_scenarios 的包内容同闸，漂移/未派生 → DERIVED_DRIFT）。
 *
 * 活动版绑定（M4，整族统一收口）：凡按名@版取包做业务读/执行，先认活动版再进加载/派生门禁——
 * 单点内建，新增工具自动过闸（与 wire assertActive / 专家面 / 列表面 filterActiveVersions 同口径）。
 * 建模面走 loadPackage 直读不在此列（fork 草案建模「DRAFT 即可用」）。
 */
export function loadToolPackage(
  ws: { versionDir(name: string, version: string): string },
  pkgName: string,
  version: string,
  releases: ReleaseStore,
): OntologyPackage {
  assertReleaseActive(releases, pkgName, version)
  let dir: string
  let pkg: OntologyPackage
  try {
    dir = ws.versionDir(pkgName, version)
    pkg = loadPackage(dir)
  } catch {
    throw new AgentToolError('NOT_FOUND', `包不存在或无法加载: ${pkgName}@${version}`)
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

/* ─────────────────── 答前可答性（吸收清单 P0-1；check_answerable） ─────────────────── */

/**
 * 可答性判定（工具面执行体）：加载包（过派生门禁）+ 可选数据 → core checkAnswerable。
 * dataset 同口径收权（审查整改）：M1-C 读面（gateDatasetAccess）+ 身份范围（assertBusinessDataset）
 * + grantScope（assertDatasetGranted）——与 run_scenario 双通道收口一致，顶层 args 由 guard 收口、
 * dataset 由本函数收口，两层覆盖全部入参面（deny-by-default，不以放行掩盖越权）。
 * 入参形制错乱（inputs 非标量字典 / threshold 非有限数）→ INVALID_ARGS（fail-loud）。
 */
export function answerabilityForTool(
  args: {
    name: string
    version: string
    scenarioId: string
    datasetPath?: string
    dataset?: unknown
    inputs?: unknown
    question?: string
    threshold?: number
    entities?: unknown
  },
  opts: { ws: PackageWorkspace; releases: ReleaseStore; baseDir?: string; identity?: BusinessIdentity },
): AnswerabilityReport {
  const pkg = loadToolPackage(opts.ws, args.name, args.version, opts.releases)
  const hasPath = typeof args.datasetPath === 'string' && args.datasetPath.length > 0
  const hasInline = args.dataset !== undefined && args.dataset !== null
  const dataset =
    hasPath || hasInline
      ? loadDatasetFromArgs(args as { datasetPath?: string; dataset?: unknown }, opts.baseDir !== undefined ? { baseDir: opts.baseDir } : undefined)
      : undefined
  if (dataset !== undefined) {
    gateDatasetAccess(pkg, dataset, 'explore')
    if (opts.identity !== undefined) assertBusinessDataset(opts.identity, pkg, dataset)
    assertDatasetGranted(dataset, readToolContracts(opts.ws.versionDir(args.name, args.version)))
  }
  let inputs: Record<string, string | number> | undefined
  if (args.inputs !== undefined && args.inputs !== null) {
    if (!isRecord(args.inputs)) {
      throw new AgentToolError('INVALID_ARGS', 'inputs 必须是 JSON 对象（name→值）')
    }
    inputs = {}
    for (const [k, v] of Object.entries(args.inputs)) {
      if (!((typeof v === 'string' && v !== '') || (typeof v === 'number' && Number.isFinite(v)))) {
        throw new AgentToolError('INVALID_ARGS', `inputs.${k} 须为非空字符串或有限数`)
      }
      inputs[k] = v as string | number
    }
  }
  const threshold = args.threshold
  // threshold 收 [0,1]（审查整改）：coverage ∈ [0,1]，负值/超 1 会把可答翻转成恒真/恒假——拒收不夹取
  if (
    threshold !== undefined
    && (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1)
  ) {
    throw new AgentToolError('INVALID_ARGS', 'threshold 须为 [0,1] 内有限数（coverage 阈值域）')
  }
  const entities = validateEntities(args.entities)
  return checkAnswerable(pkg, args.scenarioId, {
    ...(dataset !== undefined ? { dataset } : {}),
    ...(inputs !== undefined ? { inputs } : {}),
    ...(typeof args.question === 'string' && args.question !== '' ? { question: args.question } : {}),
    ...(threshold !== undefined ? { threshold } : {}),
    ...(entities !== undefined ? { entities } : {}),
  })
}

const ANSWERABILITY_ACTIONS: Record<string, string> = {
  clarify: '反问澄清',
  'query-objects': '回查询补数',
  'switch-scenario': '换场景',
}

/** 可答性报告渲染（工具出口文本；不含认定性表述）。 */
export function renderAnswerabilityText(report: AnswerabilityReport): string {
  const lines: string[] = []
  lines.push(
    `可答性 ${report.scenarioId}：${report.answerable ? '可答' : '需澄清'}`
    + `（coverage ${report.coverage}，阈值 ${report.threshold}）`,
  )
  if (report.requiredInputs.length > 0) {
    lines.push(`必填输入：${report.requiredInputs.join('、')}`)
  }
  if (report.gaps.length > 0) {
    lines.push('缺口：')
    for (const g of report.gaps) {
      lines.push(`- [${g.kind}] ${g.name}：${g.detail} → 建议：${ANSWERABILITY_ACTIONS[g.suggestedAction] ?? g.suggestedAction}`)
    }
  }
  if (!report.answerable) {
    lines.push('coverage 低于阈值——请先按缺口建议向用户反问澄清或补数，暂不进 pipeline')
  }
  return lines.join('\n')
}

/* ───────────────────────── 工具注册 ───────────────────────── */

function textBlock(text: string): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text' as const, text }]
}

/** 包内全部场景红线（错误面退避用；成功路径仍按命中场景双源取清单）。 */
function phrasesOfPkg(pkg: OntologyPackage): string[] {
  return pkg.scenarios.flatMap((s) =>
    Array.isArray(s.outputContract?.forbiddenPhrases)
      ? s.outputContract.forbiddenPhrases.filter((p) => typeof p === 'string' && p !== '')
      : [],
  )
}

/**
 * 按工具入参惰性取红线清单（仅 toolExecute catch / guard 拒绝时求值）。
 * `name@version` 或 `packageId=name@version` → loadPackage（不依赖派生门禁；
 * 读失败返回 []，退化为无短语退避——与修复前等价）。
 */
function redlinesForArgs(
  ws: PackageWorkspace,
  args: unknown,
): string[] {
  const a = isRecord(args) ? args : {}
  let name: string | undefined
  let version: string | undefined
  if (typeof a.name === 'string' && typeof a.version === 'string') {
    name = a.name
    version = a.version
  } else if (typeof a.packageId === 'string') {
    const at = a.packageId.lastIndexOf('@')
    if (at > 0) {
      name = a.packageId.slice(0, at)
      version = a.packageId.slice(at + 1)
    }
  }
  if (name === undefined || version === undefined) return []
  try {
    return phrasesOfPkg(loadPackage(ws.versionDir(name, version)))
  } catch {
    return []
  }
}

/** diff/export 入参的错误面红线：涉及 RunRecord 的 redlines ∪ 工作区全场景红线
 * （目标记录不存在/损坏时亦有完整退避源——runId 本身可撞红线，NOT_FOUND 回显不得漏出）。 */
export function redlinesForRuns(ws: PackageWorkspace, args: unknown): string[] {
  const a = isRecord(args) ? args : {}
  const out = new Set<string>(workspaceRedlines(ws))
  for (const key of ['runId', 'runIdA', 'runIdB'] as const) {
    const id = a[key]
    if (typeof id !== 'string') continue
    for (const p of loadRunRedlines(ws.root, id) ?? []) out.add(p)
  }
  return [...out]
}

/** 工作区全部包的场景红线（错误面退避的完整源；getter 求值于 catch 内，自身不得抛）。 */
function workspaceRedlines(ws: PackageWorkspace): string[] {
  const out = new Set<string>()
  try {
    for (const v of ws.listVersions()) {
      try {
        for (const p of phrasesOfPkg(loadPackage(v.dir))) out.add(p)
      } catch {
        /* 畸形包跳过：退避清单允许不完整，禁止因它再抛 */
      }
    }
  } catch {
    /* listVersions 理论 FS 竞态：退避 getter 永不裸抛 */
  }
  return [...out]
}

/**
 * 工具出口收窄桥：core 的 interface 返回值与 defineTool 按 output.schema 推断的
 * `InferValue<O>` 结构性不兼容（interface 无隐式索引签名，嵌套数组元素不满足
 * `JsonValue` 对象形态）。`R` 由 execute 的上下文推断为实际契约值类型；
 * 运行时由 output.schema 校验 + assertRunContract 兜底。
 *
 * 同时做 lossless-JSON 边界洗：harness 工具结果快照校验拒绝嵌套 undefined
 * （JSON.stringify 会丢键但对象校验不认），显式 undefined 键在此统一剔除。
 */
function toolOut<T, R>(value: T): R {
  return scrubUndefined(value) as unknown as R
}

/** 递归剔除显式 undefined 键/数组空洞（工具结果须可 lossless 序列化）。 */
function scrubUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => scrubUndefined(v)) as unknown as T
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue
      out[k] = scrubUndefined(v)
    }
    return out as unknown as T
  }
  return value
}

/** 批量条目摘要（S2.3）：只回执行摘要，完整结果以 RunRecord 落盘供 compare/export 跟进。 */
export function summarizeRunResult(result: ScenarioRunResult): BatchRunSummary {
  return {
    candidateCount: result.candidates.length,
    hitRuleCount: new Set(result.candidates.flatMap((c) => c.hitRuleIds)).size,
    excludedCount: result.excluded.length,
    auditPassed: result.audit.passed === true,
    forbiddenPhraseHitCount: result.audit.forbiddenPhraseHits.length,
    humanReviewRequired: true,
  }
}

export const BATCH_RUN_LIMIT = 32

/** export_audit 摘要（S2.4）：模型面只回结构化计数与 workspace 相对 locator，零短语零绝对路径。 */
export interface ExportRunSummary {
  exported: true
  runId: string
  locator: string
  manifestLocator: string
  reportLocator: string
  chainLocator?: string
  signatureLocator?: string
  /** P1b：本包是否带平台签名。 */
  signed: boolean
  auditPassed: boolean
  candidateCount: number
  hitRuleCount: number
  excludedCount: number
  forbiddenPhraseHitCount: number
  humanReviewRequired: true
}

export function exportSummaryOf(exported: {
  locator: string
  manifestLocator: string
  reportLocator: string
  chainLocator?: string
  signatureLocator?: string
  signed?: boolean
  archive: RunArchive
}): ExportRunSummary {
  const s = summarizeRunResult(exported.archive.result)
  return {
    exported: true,
    runId: exported.archive.runId,
    locator: exported.locator,
    manifestLocator: exported.manifestLocator,
    reportLocator: exported.reportLocator,
    ...(exported.chainLocator === undefined ? {} : { chainLocator: exported.chainLocator }),
    ...(exported.signatureLocator === undefined ? {} : { signatureLocator: exported.signatureLocator }),
    signed: exported.signed === true,
    auditPassed: s.auditPassed,
    candidateCount: s.candidateCount,
    hitRuleCount: s.hitRuleCount,
    excludedCount: s.excludedCount,
    forbiddenPhraseHitCount: s.forbiddenPhraseHitCount,
    humanReviewRequired: true,
  }
}

/* ------------------------- chat-run-report S2.3：报表工具面 ------------------------- */

/** show_run_report 模型面精简值：证据/叙述不进模型面（人审面经 wire getRunReport）。 */
export interface RunReportToolValue {
  runRef: RunReport['runRef']
  summary: {
    candidateCount: number
    excludedCount: number
    maxRiskScore: number | null
    hitRuleCount: number
    humanReviewRequired: true
    auditPassed: boolean
    dataStatus?: string
    contractStatus?: string
  }
  candidates: Array<{
    candidateId: string
    objectRef: string
    riskScore: number
    riskLevel?: string
    hitRuleIds: string[]
    pendingCheckCount: number
    pendingVerification: boolean
  }>
  surface: A2uiSurfaceMessage
  surfaceSource: ReportSurfaceSource
  humanReviewRequired: true
}

/**
 * 运行报表 surface 同源回退链（issue #33 缺口5）：随包 O3 reportSurface → 工作区沉淀
 * ReportPage → 默认模板——工具面 show_run_report 与 wire getRunReport 共用本函数，
 * 双入口对同一 run 的默认报表形制一致。strict 隔离经 accessBinding 同 RunRecord 口径。
 */
export function resolveRunReportSurface(
  ws: PackageWorkspace,
  rec: RunRecord,
  opts: { accessBinding?: string } = {},
): { surface: A2uiSurfaceMessage; source: ReportSurfaceSource; fallbackNotes: string[] } {
  let packageSurface: unknown
  const notes: string[] = []
  try {
    const pkg = loadPackage(ws.versionDir(rec.package.name, rec.package.version))
    packageSurface = pkg.scenarios.find((s) => s.id === rec.scenarioId)?.reportSurface
  } catch (e) {
    // 加载异常（非「未提供」）单独留痕；缺席/非法由 resolveReportSurface 统一生成，避免双层重复
    notes.push(
      `包 ${rec.package.name}@${rec.package.version} 不可读（${e instanceof Error ? e.message : String(e)}），随包 reportSurface 不可用`,
    )
    packageSurface = undefined
  }
  // 仅当随包不可用（缺席/非法/加载失败）才查工作区沉淀页——随包命中时不再误报「工作区无沉淀页」
  const packageOk = packageSurface !== undefined && validateReportSurface(packageSurface).ok
  let workspaceSurface: unknown
  if (!packageOk) {
    try {
      const page = findReportPageForScenario(ws.root, {
        packageName: rec.package.name,
        packageVersion: rec.package.version,
        scenarioId: rec.scenarioId,
        ...(opts.accessBinding !== undefined ? { accessBinding: opts.accessBinding } : {}),
      })
      workspaceSurface = page?.surface
    } catch (e) {
      notes.push(`工作区报表页不可读（${e instanceof Error ? e.message : String(e)}）`)
    }
  }
  const resolved = resolveReportSurface({
    ...(packageSurface !== undefined ? { packageSurface } : {}),
    ...(workspaceSurface !== undefined ? { workspaceSurface } : {}),
  })
  return { surface: resolved.surface, source: resolved.source, fallbackNotes: [...notes, ...resolved.fallbackNotes] }
}

/** RunReport + surface → 模型面精简值（无证据/叙述自由文本）。 */
export function leanRunReport(
  report: RunReport,
  surface: A2uiSurfaceMessage,
  surfaceSource: ReportSurfaceSource,
): RunReportToolValue {
  return {
    runRef: { ...report.runRef, package: { ...report.runRef.package } },
    summary: {
      candidateCount: report.summary.candidateCount,
      excludedCount: report.summary.excludedCount,
      maxRiskScore: report.summary.maxRiskScore,
      hitRuleCount: report.summary.hitRuleCount,
      humanReviewRequired: true,
      auditPassed: report.summary.auditPassed,
      ...(report.summary.dataStatus === undefined ? {} : { dataStatus: report.summary.dataStatus }),
      ...(report.summary.contractStatus === undefined
        ? {}
        : { contractStatus: report.summary.contractStatus }),
    },
    candidates: report.candidates.map((c) => ({
      candidateId: c.candidateId,
      objectRef: c.objectRef,
      riskScore: c.riskScore,
      ...(c.riskLevel === undefined ? {} : { riskLevel: c.riskLevel }),
      hitRuleIds: [...c.hitRuleIds],
      pendingCheckCount: c.pendingChecks.length,
      pendingVerification: c.pendingVerification,
    })),
    surface,
    surfaceSource,
    humanReviewRequired: true,
  }
}

/** 模型面回退文本（渲染失败/无 toolview 时宿主按此文渲染）。 */
export function renderRunReportText(value: RunReportToolValue): string {
  const r = value.runRef
  const s = value.summary
  const lines = [
    `运行报表 ${r.runId} · ${r.package.name}@${r.package.version} · ${r.scenarioId}`,
    `候选 ${s.candidateCount} · 排除 ${s.excludedCount} · 最高分 ${s.maxRiskScore === null ? '无' : s.maxRiskScore.toFixed(3)}`
      + ` · 命中规则 ${s.hitRuleCount} · 审计${s.auditPassed ? '过' : '未过'} · 人审必需`,
    ...value.candidates.map(
      (c) =>
        `- ${c.candidateId} · ${c.objectRef} · ${c.riskScore.toFixed(3)}`
        + ` · 规则 ${c.hitRuleIds.join(',') || '无'}`
        + (c.pendingVerification ? ' · 待核实' : ''),
    ),
    `交互报表（surface ${value.surfaceSource}）在会话中渲染；详情经权限校验取数，humanReviewRequired=true。`,
  ]
  return retreatRenderText(lines.join('\n'), recallPhrases(r.runId) ?? [])
}

/** presentationMeta 投影：只携 runRef + 布局引用，无数值、无短语（R 桥接同 toolOut）。 */
export function projectRunReportMeta<R>(value: RunReportToolValue): R {
  return {
    runRef: value.runRef,
    surface: value.surface,
    surfaceSource: value.surfaceSource,
  } as unknown as R
}

/* ---------------- chat-run-report S2.3 之对比面（report-export-compare） ---------------- */

/** show_run_diff 模型面精简值（无自由证据文本）。 */
export interface DiffCardValue {
  runIdA: string
  runIdB: string
  sameDataset: boolean
  auditPassedA: boolean
  auditPassedB: boolean
  summary: {
    deltaCount: number
    addedCount: number
    removedCount: number
    maxAbsDelta: number | null
    humanReviewRequired: true
  }
  topDeltas: Array<{
    candidateId: string
    riskScoreA: number | null
    riskScoreB: number | null
    riskScoreDelta: number | null
  }>
  humanReviewRequired: true
}

function fmtDiffNum(v: number | null): string {
  return v === null ? '—' : String(v)
}

/** 模型面回退文本（对比卡渲染失败/无 toolview 时宿主按原文渲染）。 */
export function renderRunDiffCardText(value: DiffCardValue, phrases: readonly string[] = []): string {
  const list = [...new Set(phrases.filter((p) => p !== ''))]
  const token = list.length > 0 ? requireMaskToken(list) : ''
  // ID 面与 renderRunDiffText 同口径：撞短语 fail-loud（不改写 ID），拼接重组交整段兜底
  const idFace = (key: string, s: string) => {
    if (list.some((p) => s.includes(p))) {
      throw new AgentToolError('INVALID_TOOL_OUTPUT', `输出契约失败: 禁语短语与 ID 回指字段冲突（${key}）`)
    }
    return s
  }
  const lines = [
    `对比 ${idFace('runIdA', value.runIdA)} → ${idFace('runIdB', value.runIdB)}${value.sameDataset ? '' : '（数据集不同）'}`,
    `审计 A ${value.auditPassedA ? '过' : '未过'} / B ${value.auditPassedB ? '过' : '未过'}`
      + ` · Δ ${value.summary.deltaCount} · +${value.summary.addedCount}/-${value.summary.removedCount}`
      + ` · max|Δ| ${value.summary.maxAbsDelta === null ? '—' : value.summary.maxAbsDelta}`,
    ...value.topDeltas.map(
      (d) =>
        `- ${idFace('candidateId', d.candidateId)} A ${fmtDiffNum(d.riskScoreA)} B ${fmtDiffNum(d.riskScoreB)} Δ ${fmtDiffNum(d.riskScoreDelta)}`,
    ),
    '对比卡在会话中渲染；humanReviewRequired=true。',
  ]
  return retreatRenderText(lines.join('\n'), list)
}

/** presentationMeta 投影：只携两侧 runId 引用，无数值、无短语。 */
export function projectDiffCardMeta<R>(value: DiffCardValue): R {
  return { kind: 'diff', runIdA: value.runIdA, runIdB: value.runIdB } as unknown as R
}

/** 解析批量场景清单：缺省（undefined/null/空数组）全场景；显式列表去重保序，错型 fail-fast。 */
export function resolveBatchIds(scenarioIds: unknown, pkg: OntologyPackage): string[] {
  if (scenarioIds === undefined || scenarioIds === null) {
    return pkg.scenarios.map((s) => s.id)
  }
  if (!Array.isArray(scenarioIds)) {
    throw new AgentToolError('INVALID_ARGS', 'scenarioIds 需要数组')
  }
  if (scenarioIds.length === 0) {
    return pkg.scenarios.map((s) => s.id)
  }
  if (scenarioIds.some((x) => typeof x !== 'string' || x === '')) {
    throw new AgentToolError('INVALID_ARGS', 'scenarioIds 需要非空字符串条目')
  }
  return [...new Set(scenarioIds as string[])]
}

/**
 * 补数关联原 run 校验（issue #33 缺口1）：runId 语法 + RunRecord 台账存在；strict 隔离面
 * 须同身份可见（assertBusinessRun，防借 refillsRunId 探测他人 run）。无关联返回 undefined。
 */
export function validateRefillsRunId(
  root: string,
  refillsRunId: unknown,
  opts: { identity?: BusinessIdentity } = {},
): string | undefined {
  if (refillsRunId === undefined || refillsRunId === null) return undefined
  if (!isSafeRunId(refillsRunId)) {
    throw new AgentToolError('INVALID_ARGS', 'refillsRunId 不是合法 runId')
  }
  let rec: RunRecord
  try {
    rec = loadRunRecord(root, refillsRunId)
  } catch {
    throw new AgentToolError('INVALID_ARGS', `refillsRunId 指向的运行不存在: ${String(refillsRunId)}`)
  }
  if (opts.identity !== undefined) assertBusinessRun(opts.identity, rec)
  return refillsRunId
}

/**
 * 批量执行（S2.3）：逐项复用 run_scenario 既有契约（装配断言/禁语/落盘），
 * 单项失败落受控信封不中断批次；包级前置失败（上限/门禁/收权）由调用方 fail-loud。
 * seedIds 同组作用于批次；某场景未声明 prep.expand → 该项 error（沿批量失败隔离）。
 */
export function runScenarioBatch(input: {
  ws: PackageWorkspace
  pkg: OntologyPackage
  versionDir: string
  dataset: RuntimeDataset
  ids: readonly string[]
  seedIds?: string[]
  accessBinding?: string
  /** 答前可答性准入闸（吸收清单 P0-1）：给出即逐场景先过 checkAnswerable（单项失败隔离）。entities=实体轴（值级覆盖）。 */
  answerability?: { threshold?: number; entities?: readonly string[] }
}): BatchRunOutput {
  const { ws, pkg, versionDir, dataset, ids, seedIds } = input
  if (ids.length > BATCH_RUN_LIMIT) {
    throw new AgentToolError('INVALID_ARGS', `批量上限 ${BATCH_RUN_LIMIT} 个场景（收到 ${ids.length}）`)
  }
  const pkgRedlines = phrasesOfPkg(pkg)
  const results: BatchRunItem[] = []
  for (const scenarioId of ids) {
    const scenario = pkg.scenarios.find((s) => s.id === scenarioId)
    const reds = scenario?.outputContract.forbiddenPhrases ?? []
    try {
      if (scenario === undefined) {
        throw new AgentToolError('NOT_FOUND', `场景 ${scenarioId} 不存在`)
      }
      if (seedIds !== undefined && !scenario.prep?.expand) {
        throw new AgentToolError('INVALID_ARGS', `场景 ${scenarioId} 未声明 prep.expand，无法应用 seedIds`)
      }
      const result = runScenario(versionDir, scenarioId, dataset, {
        ...(seedIds !== undefined ? { seedIds } : {}),
        ...(input.answerability !== undefined ? { answerability: input.answerability } : {}),
      })
      assertRunContract(result)
      const phrases = collectPhrases(result, reds)
      const effective = result.effectiveDataset ?? dataset
      const rec = buildRunRecord({
        package: { name: pkg.meta.name, version: pkg.meta.version },
        dataset: effective,
        inputDataset: dataset,
        result,
        redlines: phrases,
        versionDir,
        accessBinding: input.accessBinding,
      })
      saveRunRecord(ws.root, rec)
      // S5.4.2 运行回写：经验初稿随 RunRecord 落盘（outcome 机械映射，人审回填可改判）。
      // 学习层不否决运行交付；缺卡由复核桥接 recordReviewDecision 补建自愈。
      // 写回失败不吞事实：受控信封带 runId 与原因（状态仍 ok——RunRecord 已保存）。
      let experience: NonNullable<BatchRunItem['experience']> = { runId: rec.runId, created: true }
      try {
        saveExperienceNote(ws.root, experienceFromRun(rec, pkg))
      } catch (e) {
        experience = { runId: rec.runId, skipped: e instanceof Error ? e.message : String(e) }
      }
      rememberPhrases(result.runId, phrases)
      results.push({
        scenarioId,
        status: 'ok',
        runId: result.runId,
        summary: summarizeRunResult(result),
        experience,
      })
    } catch (e) {
      // 失败隔离：单项错误落受控信封（机器码 + 整段禁语退避），不中断批次。
      const err = asToolError(e, [], pkgRedlines)
      results.push({ scenarioId, status: 'error', error: { code: err.code, message: err.message } })
    }
  }
  return { results, humanReviewRequired: true }
}

/**
 * run_scenario 的 seedIds 校验（A-8）：错型/空/超限 → INVALID_ARGS。
 * 场景是否声明 prep.expand 由调用方在拿到场景后另查（错误文案须指明场景）。
 */
export function validateRunSeedIds(seedIds: unknown): string[] | undefined {
  if (seedIds === undefined || seedIds === null) return undefined
  if (!Array.isArray(seedIds)) {
    throw new AgentToolError('INVALID_ARGS', 'seedIds 需要数组')
  }
  if (seedIds.length === 0) {
    throw new AgentToolError('INVALID_ARGS', 'seedIds 必须为非空数组')
  }
  if (seedIds.length > EXPAND_SEED_LIMIT) {
    throw new AgentToolError('INVALID_ARGS', `seedIds 上限 ${EXPAND_SEED_LIMIT} 个（收到 ${seedIds.length}）`)
  }
  if (seedIds.some((s) => typeof s !== 'string' || s === '')) {
    throw new AgentToolError('INVALID_ARGS', 'seedIds 须为非空字符串条目')
  }
  return seedIds as string[]
}

/** 试算草案 ID 校验（zero-concept-loop P2）——实现移至 agent-policy（wire 同用）；此处 re-export 保持导出面。 */
export { validateTrialDraftIds }

/* ─────────── 子图扩展与特征投影（subgraph-expansion S3.2/S4.3） ─────────── */

/** seedIds 数量上限（A-2/A-8，防邻域爆炸的入参面）。 */
export const EXPAND_SEED_LIMIT = 32
/** project_features recipes 数量上限（A-2 同族）。 */
export const PROJECT_RECIPE_LIMIT = 32

export interface ExpandEntityArgs {
  name: string
  version: string
  datasetPath?: string
  dataset?: unknown
  seedIds?: unknown
  hops?: unknown
  relationTypes?: unknown
  direction?: unknown
}

/**
 * `expand_entity` 执行体（导出供 attack-surface 表直测 A-1/A-2）：
 * 参数校验（A-2）→ 数据集双通道加载 → 收权（A-1）→ core BFS → 全种子缺失转 INVALID_ARGS。
 * 扩图是数据准备不打分；输出子 dataset 为输入子集，不新增 grant 面。
 */
export function executeExpandEntity(
  args: ExpandEntityArgs,
  deps: { ws: PackageWorkspace; releases: ReleaseStore },
): ExpandResult {
  if (typeof args.name !== 'string' || args.name === '' || typeof args.version !== 'string' || args.version === '') {
    throw new AgentToolError('INVALID_ARGS', 'name/version 必须为非空字符串')
  }
  // 活动版绑定（M4 整族统一）：不载包的执行体同样按名@版定位 contracts——同 loadToolPackage 口径
  assertReleaseActive(deps.releases, args.name, args.version)
  const seedIds = args.seedIds
  if (!Array.isArray(seedIds) || seedIds.length === 0) {
    throw new AgentToolError('INVALID_ARGS', 'seedIds 必须为非空数组')
  }
  if (seedIds.length > EXPAND_SEED_LIMIT) {
    throw new AgentToolError('INVALID_ARGS', `seedIds 上限 ${EXPAND_SEED_LIMIT} 个（收到 ${seedIds.length}）`)
  }
  if (seedIds.some((s) => typeof s !== 'string' || s === '')) {
    throw new AgentToolError('INVALID_ARGS', 'seedIds 须为非空字符串条目')
  }
  let hops: number | undefined
  if (args.hops !== undefined && args.hops !== null) {
    if (typeof args.hops !== 'number' || !Number.isInteger(args.hops) || args.hops < 0 || args.hops > MAX_EXPAND_HOPS) {
      throw new AgentToolError('INVALID_ARGS', `hops 须为 0..${MAX_EXPAND_HOPS} 的整数（硬上限防邻域爆炸）`)
    }
    hops = args.hops
  }
  let relationTypes: string[] | undefined
  if (args.relationTypes !== undefined && args.relationTypes !== null) {
    if (!Array.isArray(args.relationTypes) || args.relationTypes.some((t) => typeof t !== 'string' || t === '')) {
      throw new AgentToolError('INVALID_ARGS', 'relationTypes 须为非空字符串数组')
    }
    relationTypes = args.relationTypes as string[]
  }
  let direction: 'out' | 'in' | 'both' | undefined
  if (args.direction !== undefined && args.direction !== null) {
    if (args.direction !== 'out' && args.direction !== 'in' && args.direction !== 'both') {
      throw new AgentToolError('INVALID_ARGS', 'direction 须为 out | in | both')
    }
    direction = args.direction
  }
  const dataset = loadDatasetFromArgs(args)
  const versionDir = deps.ws.versionDir(args.name, args.version)
  const contracts = readToolContracts(versionDir)
  assertDatasetGranted(dataset, contracts)
  const result = expandEntity(dataset, seedIds as string[], { hops, relationTypes, direction })
  if (result.stats.seeds === 0) {
    throw new AgentToolError('INVALID_ARGS', `种子实体均不存在于 dataset: ${result.missingSeedIds.join(', ')}`)
  }
  return result
}

export interface ProjectFeaturesArgs {
  name: string
  version: string
  datasetPath?: string
  dataset?: unknown
  recipes?: unknown
}

export interface ProjectFeaturesResult {
  dataset: RuntimeDataset
  projected: Array<{ candidateId: string; keys: string[] }>
  derived: string[]
  /** 事实覆盖留痕（可信取数 T1.1）：调用方预置特征被对象事实/配方覆盖的冲突对。 */
  overrides: Array<{ candidateId: string; key: string; caller: number | string; fact: number | string }>
  stats: { candidates: number; projectedWrites: number; derivedRecipes: number; overriddenFeatures: number }
}

/** recipes 结构校验（A-4：配方是数据不是代码——kind/source 白名单，缺字段即拒）。 */
export function validateRecipes(raw: unknown): FeatureRecipe[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new AgentToolError('INVALID_ARGS', 'recipes 须为数组')
  }
  if (raw.length > PROJECT_RECIPE_LIMIT) {
    throw new AgentToolError('INVALID_ARGS', `recipes 上限 ${PROJECT_RECIPE_LIMIT} 条（收到 ${raw.length}）`)
  }
  return raw.map((r, i) => {
    if (!isRecord(r) || typeof r['name'] !== 'string' || r['name'] === '') {
      throw new AgentToolError('INVALID_ARGS', `recipes[${i}] 需要非空字符串 name`)
    }
    const kind = r['kind']
    if (kind === 'since') {
      if (typeof r['attr'] !== 'string' || r['attr'] === '') {
        throw new AgentToolError('INVALID_ARGS', `recipes[${i}]（since）需要非空字符串 attr`)
      }
      if (r['now'] !== undefined && r['now'] !== null && typeof r['now'] !== 'string') {
        throw new AgentToolError('INVALID_ARGS', `recipes[${i}]（since）now 须为 ISO 字符串`)
      }
      return r as unknown as FeatureRecipe
    }
    if (kind === 'count' || kind === 'sum') {
      if (r['source'] !== 'behaviors') {
        throw new AgentToolError(
          'INVALID_ARGS',
          `recipes[${i}]（${kind}）source 须为 behaviors（统计挂行为事件；relation 是稳定结构，不作流水账统计）`,
        )
      }
      if (kind === 'sum') {
        if (typeof r['attr'] !== 'string' || r['attr'] === '') {
          throw new AgentToolError('INVALID_ARGS', `recipes[${i}]（sum）需要非空字符串 attr`)
        }
        const wh = r['windowHours']
        if (wh !== undefined && (typeof wh !== 'number' || !Number.isFinite(wh) || wh <= 0)) {
          throw new AgentToolError('INVALID_ARGS', `recipes[${i}]（sum）windowHours 须为正数（null 同拒——与包级校验同口径）`)
        }
        const tf = r['timeField']
        if (tf !== undefined && (typeof tf !== 'string' || tf === '')) {
          throw new AgentToolError('INVALID_ARGS', `recipes[${i}]（sum）timeField 须为非空字符串（null 同拒——与包级校验同口径）`)
        }
        if (tf !== undefined && wh === undefined) {
          throw new AgentToolError('INVALID_ARGS', `recipes[${i}]（sum）timeField 仅在带窗（windowHours）时生效——请给出 windowHours 或移除 timeField`)
        }
        if (r['now'] !== undefined && r['now'] !== null && typeof r['now'] !== 'string') {
          throw new AgentToolError('INVALID_ARGS', `recipes[${i}]（sum）now 须为 ISO 字符串`)
        }
      }
      return r as unknown as FeatureRecipe
    }
    if (kind === 'ratio') {
      if (typeof r['num'] !== 'string' || typeof r['den'] !== 'string' || r['num'] === '' || r['den'] === '') {
        throw new AgentToolError('INVALID_ARGS', `recipes[${i}]（ratio）需要字符串 num 与 den`)
      }
      if (r['minDen'] !== undefined && r['minDen'] !== null && typeof r['minDen'] !== 'number') {
        throw new AgentToolError('INVALID_ARGS', `recipes[${i}]（ratio）minDen 须为数字`)
      }
      return r as unknown as FeatureRecipe
    }
    throw new AgentToolError('INVALID_ARGS', `recipes[${i}].kind 须为 since | count | sum | ratio（收到 ${String(kind)}）`)
  })
}

/**
 * 投影 + 派生共用执行面（工具面 project_features 与 wire projectFeatures 同源）：
 * since / 带窗 sum 缺 now 在边界注入当前时刻（A-7 只约束 core 纯函数不得 new Date()）；
 * 事实优先（可信取数 T1.1）：对象 attrs/配方派生值覆盖调用方预置特征，冲突留痕。
 */
export function applyProjectFeatures(
  pkg: OntologyPackage,
  dataset: RuntimeDataset,
  recipes: FeatureRecipe[],
): ProjectFeaturesResult {
  // 走查 candidates 前先验形状（wire 探索通道不经 loadDatasetFromArgs）：缺数组即拒，
  // 不让 core projectFeatures 对 undefined 裸抛 TypeError。
  if (!Array.isArray(dataset.candidates)) {
    throw new AgentToolError('INVALID_ARGS', 'dataset 需要 candidates 数组（可为空 []）')
  }
  const nowIso = new Date().toISOString()
  const ready = recipes.map((r) =>
    (r.kind === 'since' || (r.kind === 'sum' && r.windowHours !== undefined)) && (r.now === undefined || r.now === null)
      ? { ...r, now: nowIso }
      : r,
  )
  const proj = projectFeatures(pkg, dataset, dataset.candidates)
  const der = deriveFeatures(proj.candidates, dataset, ready)
  const overrides = [...proj.overrides, ...der.overrides]
  return {
    dataset: { ...dataset, candidates: der.candidates },
    projected: proj.projected,
    derived: der.derived,
    overrides,
    stats: {
      candidates: der.candidates.length,
      projectedWrites: proj.projected.reduce((n, p) => n + p.keys.length, 0),
      derivedRecipes: der.derived.length,
      overriddenFeatures: overrides.length,
    },
  }
}

/**
 * `project_features` 执行体（导出供 attack-surface 表直测 A-1/A-2/A-4）：
 * 参数校验 → 加载（派生门禁）→ 收权（A-1）→ projectFeatures → deriveFeatures。
 * since / 带窗 sum 配方缺 now 时在工具边界注入当前时刻（A-7 只约束 core 纯函数不得 new Date()）。
 */
export function executeProjectFeatures(
  args: ProjectFeaturesArgs,
  deps: { ws: PackageWorkspace; releases: ReleaseStore },
): ProjectFeaturesResult {
  if (typeof args.name !== 'string' || args.name === '' || typeof args.version !== 'string' || args.version === '') {
    throw new AgentToolError('INVALID_ARGS', 'name/version 必须为非空字符串')
  }
  const recipes = validateRecipes(args.recipes)
  const dataset = loadDatasetFromArgs(args)
  const pkg = loadToolPackage(deps.ws, args.name, args.version, deps.releases)
  const contracts = readToolContracts(deps.ws.versionDir(args.name, args.version))
  assertDatasetGranted(dataset, contracts)
  return applyProjectFeatures(pkg, dataset, recipes)
}

/* ─────────── 实体分页浏览（issue #33 缺口2：Agent 面 browse_objects） ─────────── */

export interface BrowseObjectsArgs {
  name: string
  version: string
  datasetPath?: string
  dataset?: unknown
  /** 正式取数通道（M1-B）：与 dataset/datasetPath 互斥。 */
  sourceId?: string
  query?: unknown
  typeFilter?: unknown
  offset?: unknown
  limit?: unknown
}

export interface BrowseObjectsResult {
  /** 摘要级条目（A-5：零 attrs 正文——页面 wire 才带 attrs 人审面）。 */
  objects: Array<{ id: string; type: string }>
  types: Array<{ type: string; count: number }>
  total: number
  offset: number
  limit: number
}

/** browse 分页上限（wire browseObjects 同口径）。 */
export const BROWSE_LIMIT_MAX = 200

/**
 * 纯分页浏览（wire browseObjects 同口径）：类型计数（全集）+ typeFilter 过滤 + offset/limit 分页。
 * 入参轻校验：offset/limit 须为有限数（clamp 到 0..200），typeFilter 须为字符串。
 */
export function browseDatasetPage(
  dataset: RuntimeDataset,
  opts: { typeFilter?: unknown; offset?: unknown; limit?: unknown },
): { objects: RuntimeDataset['objects']; types: Array<{ type: string; count: number }>; total: number; offset: number; limit: number } {
  const { typeFilter, offset, limit } = opts
  if (typeFilter !== undefined && typeFilter !== null && typeof typeFilter !== 'string') {
    throw new AgentToolError('INVALID_ARGS', 'typeFilter 须为字符串')
  }
  if (offset !== undefined && offset !== null && (typeof offset !== 'number' || !Number.isFinite(offset))) {
    throw new AgentToolError('INVALID_ARGS', 'offset 须为有限数')
  }
  if (limit !== undefined && limit !== null && (typeof limit !== 'number' || !Number.isFinite(limit))) {
    throw new AgentToolError('INVALID_ARGS', 'limit 须为有限数')
  }
  const counts = new Map<string, number>()
  for (const o of dataset.objects) {
    counts.set(o.type, (counts.get(o.type) ?? 0) + 1)
  }
  const filter = typeof typeFilter === 'string' ? typeFilter : ''
  const filtered = filter !== '' ? dataset.objects.filter((o) => o.type === filter) : dataset.objects
  const off = Math.max(0, Math.floor((offset as number) ?? 0))
  const lim = Math.min(BROWSE_LIMIT_MAX, Math.max(1, Math.floor((limit as number) ?? 50)))
  return {
    objects: filtered.slice(off, off + lim),
    types: [...counts.entries()].map(([type, count]) => ({ type, count })),
    total: filtered.length,
    offset: off,
    limit: lim,
  }
}

/**
 * `browse_objects` 渲染（A-5 摘要级）：统计行 + 分页对象 ID 清单（截断 50）。
 * 零 attrs 正文；ID 面撞红线 fail-loud，整段兜底同 renderExpandText。
 */
export function renderBrowseText(v: BrowseObjectsResult, phrases: readonly string[] = []): string {
  const list = phrases.filter((p) => p !== '')
  const idFace = (key: string, s: string): string => {
    if (list.some((p) => s.includes(p))) {
      throw new AgentToolError('INVALID_TOOL_OUTPUT', `输出契约失败: 禁语短语与 ID 回指字段冲突（${key}）`)
    }
    return s
  }
  const lines: string[] = []
  lines.push(
    `实体浏览 共 ${v.total} · 本页 ${v.objects.length}（offset=${v.offset} limit=${v.limit}）`
      + ` · 类型 ${v.types.map((x) => `${x.type}(${x.count})`).join(', ') || '—'}`,
  )
  const shown = v.objects.slice(0, 50)
  lines.push(
    `对象: ${shown.map((o) => idFace('id', `${o.type}:${o.id}`)).join(', ')}`
      + (v.objects.length > 50 ? ` …（本页共 ${v.objects.length} 个）` : ''),
  )
  lines.push('浏览是数据准备，不打分；补数后重算用 run_scenario（可带 refillsRunId 关联原 run）')
  return retreatRenderText(lines.join('\n'), list)
}

/** `expand_entity` 渲染（A-5 摘要级）：统计行 + 种子/对象 ID 清单（截断 50）。
 * 零 attrs 正文、零绝对路径；ID 面撞红线 fail-loud，跨段拼接经 retreatRenderText 整段兜底。
 * 裁剪结果带 withheld 时补扣留行（扣留显式上墙，不静默缩小）。
 */
export function renderExpandText(
  v: ExpandResult & { withheld?: { objects: number; relations: number; behaviors: number; candidates: number } },
  phrases: readonly string[] = [],
): string {
  const list = phrases.filter((p) => p !== '')
  const idFace = (key: string, s: string): string => {
    if (list.some((p) => s.includes(p))) {
      throw new AgentToolError('INVALID_TOOL_OUTPUT', `输出契约失败: 禁语短语与 ID 回指字段冲突（${key}）`)
    }
    return s
  }
  const lines: string[] = []
  lines.push(
    `子图扩展 种子=${v.stats.seeds}（缺失 ${v.missingSeedIds.length}）`
      + ` 对象=${v.stats.objects} 关系=${v.stats.relations} 候选=${v.stats.candidates}`
      + ` truncated=${v.truncated}`,
  )
  const w = v.withheld
  if (w !== undefined && w.objects + w.relations + w.behaviors + w.candidates > 0) {
    lines.push(`扣留（越权域未进上下文）: 对象=${w.objects} 关系=${w.relations} 行为=${w.behaviors} 候选=${w.candidates}`)
  }
  if (v.seedIds.length > 0) {
    lines.push(`种子: ${v.seedIds.map((s) => idFace('id', s)).join(', ')}`)
  }
  if (v.missingSeedIds.length > 0) {
    lines.push(`缺失种子: ${v.missingSeedIds.map((s) => idFace('missing', s)).join(', ')}`)
  }
  const ids = v.dataset.objects.map((o) => idFace('id', o.id))
  const shown = ids.slice(0, 50)
  lines.push(`对象: ${shown.join(', ')}${ids.length > 50 ? ` …（共 ${ids.length} 个）` : ''}`)
  lines.push('扩图是数据准备，不打分；打分用 run_scenario')
  return retreatRenderText(lines.join('\n'), list)
}

/**
 * `project_features` 渲染（A-5 摘要级）：计数 + 投影键并集 + 派生配方名 + 事实覆盖计数。
 * 零 attrs 值正文；自由段（键名/配方名）片段重遮 + 拼接后整段兜底。
 */
export function renderProjectText(
  v: {
    projected: Array<{ candidateId: string; keys: string[] }>
    derived: string[]
    overrides?: Array<{ candidateId: string; key: string }>
    stats: { candidates: number; projectedWrites: number; derivedRecipes: number; overriddenFeatures?: number }
  },
  phrases: readonly string[] = [],
): string {
  const list = phrases.filter((p) => p !== '')
  const face = (s: string): string => (list.some((p) => s.includes(p)) ? '【禁语已脱敏】' : s)
  const keyUnion = [...new Set(v.projected.flatMap((p) => p.keys))]
  const gapCount = v.projected.filter((p) => p.keys.length === 0).length
  const overrideCount = v.stats.overriddenFeatures ?? v.overrides?.length ?? 0
  const lines: string[] = []
  lines.push(
    `特征投影/派生 候选=${v.stats.candidates} 投影写入=${v.stats.projectedWrites}`
      + ` 派生配方=${v.stats.derivedRecipes} 投影缺口候选=${gapCount} 事实覆盖=${overrideCount}`,
  )
  lines.push(`投影键: ${keyUnion.map(face).join(', ') || '—'}`)
  lines.push(`派生: ${v.derived.map(face).join(', ') || '—'}`)
  if (overrideCount > 0) {
    const keys = [...new Set((v.overrides ?? []).map((o) => face(o.key)))]
    lines.push(`事实覆盖键（调用方预置值已按对象事实覆盖）: ${keys.join(', ') || '—'}`)
  }
  lines.push('特征就绪后用 run_scenario 打分')
  return retreatRenderText(lines.join('\n'), list)
}

/** 场景清单渲染（render 与测试共用）。 */
export function renderScenarioList(scenarios: unknown[]): string {
  return (
    scenarios
      .map((s) => {
        const r = s as { id: string; name: string; goal: string }
        return `${r.id} ${r.name} — ${r.goal}`
      })
      .join('\n') || '（无场景）'
  )
}

/**
 * recall_experience 渲染（N4 / P4-5 / E1-2）：只回结构位（runId/score/outcome/理由含字段级对照/
 * reviewFocus 下轮复核提示），无自由流程；冷启动 → 不硬迁移话术；差异 mustChange 非空 → 低置信度转人工话术。
 * render 闸：拼接后兜底（retreatRenderText，P2.2 同口径）。
 */
export function renderRecallText(
  v: {
    coldStart: boolean
    hits: Array<{
      runId: string
      score: number
      outcome: string
      counterexample: boolean
      reasons: string[]
      /** 下轮复核提示（人审面沉淀的结构位条目，过 value/render 闸后上墙）。 */
      reviewFocus: string[]
    }>
    advice: string
  },
  phrases?: readonly string[],
): string {
  if (v.coldStart || v.hits.length === 0) {
    return retreatRenderText(
      ['冷启动：无相似经验（不硬迁移，走全量执行）。', 'humanReviewRequired=true（认定出口只在人工复核）'].join('\n'),
      phrases ?? [],
    )
  }
  const lines = v.hits.map((h) => {
    // 字段级对照 = 签名字段新旧形态（源=/源≠/共有N/同（…）/以「 同」结尾的字段名）；
    // 打分位 = 同 scenarioId / stepShape 一致 / Jaccard 等检索理由。
    const field = h.reasons.filter((r) => /源=|源≠|共有\d|同（| 同$/.test(r))
    const scoreBits = h.reasons.filter((r) => !field.includes(r))
    const focus = h.reviewFocus.length > 0 ? ` 复核提示[${h.reviewFocus.join(', ')}]` : ''
    return [
      `- ${h.runId} score=${h.score.toFixed(2)} outcome=${h.outcome} 反例=${h.counterexample ? '是' : '否'}${focus}`,
      `  打分：${scoreBits.join('; ') || '—'}`,
      `  字段对照：${field.join('; ') || '—'}`,
    ].join('\n')
  })
  return retreatRenderText(
    [`命中 ${v.hits.length} 条：`, ...lines, v.advice, 'humanReviewRequired=true（认定出口只在人工复核）'].join('\n'),
    phrases ?? [],
  )
}

/**
 * recall_experience 命中投影（E1-2）：结构位 + reviewFocus 下轮复核提示。
 * 经验只提示不改分——本函数不触碰打分语义；reviewFocus 经 value 闸后上墙。
 */
export function projectRecallHits(
  hits: ReadonlyArray<{
    note: {
      runId: string
      outcome: string
      counterexample: boolean
      reviewFocus?: string[]
    }
    score: number
    reasons: string[]
  }>,
): Array<{
  runId: string
  score: number
  outcome: string
  counterexample: boolean
  reasons: string[]
  reviewFocus: string[]
}> {
  return hits.map((h) => ({
    runId: h.note.runId,
    score: Number(h.score.toFixed(2)),
    outcome: h.note.outcome,
    counterexample: h.note.counterexample,
    reasons: h.reasons,
    reviewFocus: h.note.reviewFocus ?? [],
  }))
}

/**
 * annotate_experience 纯函数（experience-loop P4-3 / S5.4）：
 * 人审回填 + 首次标注共用——note 已存在走 reviewExperienceNote，不存在则从 RunRecord 新建。
 * humanApproved 人审契约：agent 不得自行标注。
 * 误迁移只由人判：misTransfer.by 不收自报——一律取宿主可信身份（requireReviewerHostId
 * fail-closed），入参 by 只作形状兼容（与 wire reviewExperience/annotateExperience 同口径）。
 * 审计闸与 CLI `exp annotate` 同口径：新建与回填标 success 均查审计（除非 counterexample）——
 * 机器闸不否决人审的部分留给 workbench `reviewExperience` 人审面（不经本函数）。
 * reusedFromRunId：复用归因（S5.4.4），新建与回填均可写，diff 机械生成。
 */
export function annotateExperienceForTool(
  ws: PackageWorkspace,
  args: {
    runId: string
    outcome?: ExperienceOutcome
    outcomeReason?: string
    misTransfer?: { judged: boolean; by?: string; note?: string }
    reviewFocus?: string[]
    counterexample?: boolean
    reusedFromRunId?: string
    humanApproved?: unknown
  },
): {
  runId: string
  outcome: ExperienceOutcome
  counterexample: boolean
  misTransferJudged: boolean
  misTransferBy?: string
  reviewFocus: string[]
  created: boolean
  humanReviewRequired: true
} {
  assertHumanApproved(args.humanApproved, '标注经验')
  const hasPatch =
    args.outcome !== undefined ||
    args.outcomeReason !== undefined ||
    args.misTransfer !== undefined ||
    args.reviewFocus !== undefined ||
    args.reusedFromRunId !== undefined ||
    args.counterexample !== undefined
  if (!hasPatch) {
    throw new AgentToolError('INVALID_ARGS', '至少提供 outcome / outcomeReason / counterexample / misTransfer / reviewFocus / reusedFromRunId 之一')
  }
  // 误迁移只由人判：by 一律取宿主可信身份（fail-closed），不收模型/表单自报。
  // reviewedBy 同源（宿主身份已绑 by）：两条路径（回填/新建）都落人审定性留痕；
  // 无 misTransfer 时尽力解析宿主身份（本函数可在无宿主上下文的人审契约下被调——
  // 缺身份则不落 reviewedBy，不为此新增 fail-closed 面）。
  const optionalHostReviewer = (): string | undefined => {
    const id = businessPolicy.resolveIdentity()?.userId
    return typeof id === 'string' && id !== '' ? `host:${id}` : undefined
  }
  const reviewer = args.misTransfer !== undefined ? requireReviewerHostId() : optionalHostReviewer()
  const misPatch = args.misTransfer !== undefined
    ? {
        judged: args.misTransfer.judged,
        by: reviewer as string,
        ...(args.misTransfer.note !== undefined ? { note: args.misTransfer.note } : {}),
      }
    : undefined
  if (misPatch !== undefined && typeof misPatch.judged !== 'boolean') {
    throw new AgentToolError('INVALID_ARGS', 'misTransfer.judged 必须是 boolean')
  }

  let existing: ExperienceNote | null = null
  try {
    existing = loadExperienceNote(ws.root, args.runId)
  } catch (e) {
    if (e instanceof PackageStoreError && e.code === 'NOT_FOUND') existing = null
    else throw e
  }

  // 审计闸（新建与回填同口径）：标 success 前查 RunRecord 审计，除非 counterexample。
  const gateSuccess = (counterexample: boolean): void => {
    if (args.outcome !== 'success' || counterexample) return
    const rec = loadRunRecord(ws.root, args.runId)
    if (rec.result.audit.passed !== true) {
      throw new AgentToolError(
        'INVALID_ARGS',
        '审计未通过：不得标注 success（请用 failure/partial，或显式 counterexample）',
      )
    }
  }

  if (existing !== null) {
    // 闸按「patch 后的 counterexample」判：人审清除反例后再标 success，须重新过审计
    gateSuccess(args.counterexample !== undefined ? args.counterexample === true : existing.counterexample)
    // 旧签名升版：人审触碰即按当前包补 ruleShape（packageScope 不一致时 upgrade 内部跳过）。
    let upgradePkg: ReturnType<typeof loadPackage> | undefined
    try {
      const rec0 = loadRunRecord(ws.root, args.runId)
      upgradePkg = loadPackage(ws.versionDir(rec0.package.name, rec0.package.version))
    } catch {
      upgradePkg = undefined
    }
    const note = reviewExperienceNote(ws.root, args.runId, {
      outcome: args.outcome,
      outcomeReason: args.outcomeReason,
      counterexample: args.counterexample,
      misTransfer: misPatch,
      reviewFocus: args.reviewFocus,
      reusedFromRunId: args.reusedFromRunId,
      upgradePkg,
      // 人审回填者留痕（宿主身份已绑 by）：区分机械映射与人审定性
      ...(reviewer !== undefined ? { reviewedBy: reviewer } : {}),
    })
    return projectAnnotateReceipt(note, false)
  }

  // 新建路径：必须带 outcome；签名从 RunRecord + 包机械导出（同 CLI exp annotate）。
  if (args.outcome === undefined) {
    throw new AgentToolError('INVALID_ARGS', '经验记录不存在：创建时必须提供 outcome')
  }
  const counterexample = args.counterexample === true
  const rec = loadRunRecord(ws.root, args.runId)
  if (args.outcome === 'success' && rec.result.audit.passed !== true && !counterexample) {
    throw new AgentToolError(
      'INVALID_ARGS',
      '审计未通过：不得标注 success（请用 failure/partial，或显式 counterexample）',
    )
  }
  const pkg = loadPackage(ws.versionDir(rec.package.name, rec.package.version))
  const signature = buildTaskSignature({
    pkg,
    scenarioId: rec.scenarioId,
    datasetSummary: rec.datasetSummary,
  })
  const note: ExperienceNote = {
    runId: args.runId,
    signature,
    outcome: args.outcome,
    outcomeReason: args.outcomeReason,
    skillRefsUsed: signature.skillRefs,
    reusedFrom:
      args.reusedFromRunId !== undefined
        ? {
            runId: args.reusedFromRunId,
            diff: buildDiffTable(signature, loadExperienceNote(ws.root, args.reusedFromRunId).signature),
          }
        : undefined,
    counterexample,
    misTransfer:
      misPatch !== undefined
        ? { judged: misPatch.judged, by: misPatch.by, note: misPatch.note ?? '' }
        : undefined,
    reviewFocus: args.reviewFocus !== undefined ? [...args.reviewFocus] : undefined,
    // 人审回填者留痕（宿主身份已绑 by）：新建即人审定性（区别于 experienceFromRun 机械初稿）
    ...(reviewer !== undefined ? { reviewedBy: reviewer } : {}),
    savedAt: new Date().toISOString(),
  }
  saveExperienceNote(ws.root, note)
  return projectAnnotateReceipt(note, true)
}

/**
 * 发布回放验收门槛（publish_business / publishRelease 共用口径，防两处漂移）：
 * checkReplay=true 时全场景夹具 → 映射 → 场景回放 → 缺数诊断 + 基线对照，任一不过即拒。
 * 纯内容包（无 sourceId 且无 apiSources shape）无法映射回放——显式拒、不静默空验收。
 * 返回回放场景数（= 全场景数；缺夹具即拒）。
 */
export function runReplayAcceptance(dir: string, pkg: OntologyPackage, sourceId?: string): number {
  if (sourceId === undefined && !pkg.apiSources.some((s) => s.shape !== undefined)) {
    throw new AgentToolError(
      'INVALID_ARGS',
      '纯内容包无 apiSources shape，无法回放验收——移除 checkReplay，或补充 apiSources/映射后用连接器式发布',
    )
  }
  let checked = 0
  for (const s of pkg.scenarios) {
    const fixture = join(dir, 'fixtures', `replay-${s.id}.json`)
    if (!existsSync(fixture)) {
      throw new AgentToolError(
        'INVALID_ARGS',
        `回放验收要求全场景夹具：场景 ${s.id} 缺 fixtures/replay-${s.id}.json——不得空验收`,
      )
    }
    const report = runReplay({
      versionDir: dir,
      scenarioId: s.id,
      ...(sourceId !== undefined ? { sourceId } : {}),
      check: true,
    })
    checked++
    if (report.diagnostics.length > 0) {
      throw new AgentToolError(
        'INVALID_ARGS',
        `回放验收未过（${s.id}）：缺数/映射诊断 ${report.diagnostics.length} 处——发布拒绝`,
      )
    }
    if (report.comparison !== undefined && !report.comparison.ok) {
      throw new AgentToolError(
        'INVALID_ARGS',
        `回放验收未过（${s.id}）：基线对照 ${report.comparison.diffs.length} 处不一致——发布拒绝`,
      )
    }
  }
  return checked
}

function projectAnnotateReceipt(
  note: ExperienceNote,
  created: boolean,
): {
  runId: string
  outcome: ExperienceOutcome
  counterexample: boolean
  misTransferJudged: boolean
  misTransferBy?: string
  reviewFocus: string[]
  created: boolean
  humanReviewRequired: true
} {
  return {
    runId: note.runId,
    outcome: note.outcome,
    counterexample: note.counterexample,
    misTransferJudged: note.misTransfer?.judged ?? false,
    misTransferBy: note.misTransfer?.by,
    reviewFocus: note.reviewFocus ?? [],
    created,
    humanReviewRequired: true,
  }
}

/** annotate_experience 渲染（N5）：只回结构位回执，无自由流程、无服务端路径；render 闸拼接后兜底。 */
export function renderAnnotateText(
  v: {
    runId: string
    outcome: string
    counterexample: boolean
    misTransferJudged: boolean
    misTransferBy?: string
    reviewFocus: string[]
    created: boolean
  },
  phrases?: readonly string[],
): string {
  const lines = [
    `已标注 ${v.runId} outcome=${v.outcome} 反例=${v.counterexample ? '是' : '否'}（${v.created ? '新建' : '回填'}）`,
  ]
  if (v.misTransferJudged) {
    lines.push(`误迁移 judged=true by=${v.misTransferBy ?? ''}`)
  }
  if (v.reviewFocus.length > 0) {
    lines.push(`reviewFocus: ${v.reviewFocus.join(', ')}`)
  }
  lines.push('humanReviewRequired=true（认定在人工）')
  return retreatRenderText(lines.join('\n'), phrases ?? [])
}

/**
 * abstract_experience 回执行（D13）：merged 技能簇附正文状态/更新通道字段。
 * - `op=update` + `targetId`：正文过期，已入队正文更新草案（批准后 apply_draft 刷新正文）。
 * - `bodyUpToDate`：包内正文与最新簇一致，无需更新（消「批准也没用」落差）。
 */
export interface AbstractQueuedEntry {
  id: string
  name: string
  targetKind: string
  status: string
  members: number
  runId: string
  package?: string
  op?: 'update'
  targetId?: string
  bodyUpToDate?: true
}

/** D13：包内技能正文与最新簇载荷比对（steps/outputTemplate 精确、weights 键排序）。 */
export function skillBodyCurrent(
  el: { steps?: string[]; weights?: Record<string, number>; outputTemplate?: string },
  payload: Record<string, unknown>,
): boolean {
  const steps = Array.isArray(payload['steps']) ? (payload['steps'] as unknown[]) : null
  const w = payload['weights']
  const weights = w !== null && typeof w === 'object' && !Array.isArray(w) ? (w as Record<string, unknown>) : null
  const out = typeof payload['outputTemplate'] === 'string' ? payload['outputTemplate'] : null
  const canon = (x: Record<string, unknown> | null): string =>
    x === null ? 'null' : JSON.stringify(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  return (
    JSON.stringify(el.steps ?? null) === JSON.stringify(steps) &&
    canon(el.weights ?? null) === canon(weights) &&
    (el.outputTemplate ?? null) === out
  )
}

/** D13：从簇载荷提取 SkillTemplate 可更新字段（id/scenarioId 在 update 白名单外，起草即拒——剥掉）。 */
function pickSkillBodyPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (Array.isArray(payload['steps'])) out['steps'] = payload['steps']
  if (payload['weights'] !== null && typeof payload['weights'] === 'object' && !Array.isArray(payload['weights'])) {
    out['weights'] = payload['weights']
  }
  if (typeof payload['outputTemplate'] === 'string') out['outputTemplate'] = payload['outputTemplate']
  return out
}

/**
 * D13：SkillTemplate 簇命中已物化（merged）草案 → 正文更新通道。
 * 比对包内元素正文与最新簇载荷：一致 → 回执 bodyUpToDate（诚实状态，消落差）；
 * 过期 → 入队 op=update 正文更新草案。在途 pending/approved **直接复用且不覆盖 payload**
 * （人审可能已编辑；载荷落后时物化后下轮重抽象按 `#N` 换代重提，自愈）；
 * 上一代已物化则按 `#N` 换代重提，绕开 update 幂等键防死锁。元素定位不到 → null（走原 merged 回执）。
 * 只入队不直写包（I1）；物化必经 apply_draft。经验只提示不改分。
 */
export function skillBodyUpdateEntry(
  knowledge: KnowledgeStore,
  pkg: OntologyPackage,
  packageName: string,
  a: { draft: DraftItem; memberRunIds: string[] },
  mergedCreate: DraftCandidate,
  withPackage: boolean,
): AbstractQueuedEntry | null {
  const base = {
    members: a.memberRunIds.length,
    runId: a.memberRunIds[0],
    ...(withPackage ? { package: `${pkg.meta.name}@${pkg.meta.version}` } : {}),
  }
  // 定位已物化元素：appliedAs → payload.id → 同名兜底
  const hint =
    typeof mergedCreate.appliedAs === 'string' && mergedCreate.appliedAs !== ''
      ? mergedCreate.appliedAs
      : typeof mergedCreate.payload['id'] === 'string'
        ? (mergedCreate.payload['id'] as string)
        : undefined
  const el =
    (hint !== undefined ? pkg.skillTemplates.find((s) => s.id === hint) : undefined) ??
    pkg.skillTemplates.find((s) => s.name === a.draft.name)
  if (!el) return null
  const fresh = pickSkillBodyPayload(a.draft.payload)
  if (skillBodyCurrent(el, a.draft.payload)) {
    return {
      id: mergedCreate.id,
      name: mergedCreate.name,
      targetKind: 'SkillTemplate',
      status: 'merged',
      ...base,
      targetId: el.id,
      bodyUpToDate: true,
    }
  }
  // 在途 update（pending/approved）直接复用——不覆盖 payload（人审可能已编辑；载荷落后时
  // 物化后下轮重抽象会按 #N 换代重提，自愈）
  const baseName = a.draft.name
  const prior = knowledge
    .listCandidates({ packageId: packageName })
    .filter(
      (x) =>
        x.op === 'update' &&
        x.targetKind === 'SkillTemplate' &&
        x.targetId === el.id &&
        (x.name === baseName || x.name.startsWith(`${baseName}#`)) &&
        x.status !== 'rejected',
    )
  const inflight = prior.find((x) => x.status === 'pending' || x.status === 'approved')
  if (inflight) {
    return {
      id: inflight.id,
      name: inflight.name,
      targetKind: 'SkillTemplate',
      status: inflight.status,
      ...base,
      op: 'update',
      targetId: el.id,
    }
  }
  // 无在途 → 新一代 update：上一代已 merged 时按计数换名，绕开同键幂等返回旧草案
  const name = prior.length === 0 ? baseName : `${baseName}#${prior.length + 1}`
  const upd = knowledge.addDraft({
    packageId: packageName,
    item: {
      layer: 'O2',
      op: 'update',
      targetKind: 'SkillTemplate',
      targetId: el.id,
      name,
      payload: fresh as Record<string, JsonValue>,
      confidence: a.draft.confidence,
      rationale: a.draft.rationale,
    },
    provenance: { runId: a.memberRunIds[0] },
  })
  return {
    id: upd.id,
    name: upd.name,
    targetKind: 'SkillTemplate',
    status: upd.status,
    ...base,
    op: 'update',
    targetId: el.id,
  }
}

/**
 * abstract_experience 纯函数（闭环 E2-1；D11 扫全库）：成功/反例经验按结构签名聚簇 →
 * SkillTemplate / RedLine / ExclusionRule 草案入知识库人审队列（pending）。
 * 只入队、永不直写包（I1）；物化必经 apply_draft（humanApproved 人审契约）。
 * 经验只提示不改分——本函数不触碰 core/src/rules.ts 打分语义。
 *
 * packageId 省略（D11）→ 扫描全库：只处理「有经验记录且非 ISSUED」的包；
 * ISSUED 记入 skipped 不整单失败（扫全库是发现面，不该被单个只读包打断）。
 * includePriorVersions（断链 B）：同包 meta.name 的历史版本经验（含 ISSUED 生产版）
 * 参赛聚簇，草案落当前 DRAFT 版本——fork 后不必绕 CLI 先在旧版本出草案。
 */
export function abstractExperienceForTool(
  ws: PackageWorkspace,
  knowledge: KnowledgeStore,
  args: {
    packageId?: string
    minCluster?: number
    includePriorVersions?: boolean
    humanApproved?: unknown
  },
): ReturnType<typeof abstractExperienceInto> {
  assertHumanApproved(args.humanApproved, '总结经验')
  return abstractExperienceInto(ws, knowledge, args)
}

/** 抽象巩固纯执行（无工具人审闸）：wire 人审面（本人点击即人审事件）与工具面共用一套口径。 */
export function abstractExperienceInto(
  ws: PackageWorkspace,
  knowledge: KnowledgeStore,
  args: {
    packageId?: string
    minCluster?: number
    includePriorVersions?: boolean
  },
): {
  package: string
  scanned?: Array<{
    package: string
    skipped?: string
    queued: number
    skills: number
    counters: number
  }>
  queued: AbstractQueuedEntry[]
  skills: number
  counters: number
  humanReviewRequired: true
} {
  let minCluster: number | undefined
  if (args.minCluster !== undefined) {
    if (typeof args.minCluster !== 'number' || !Number.isInteger(args.minCluster) || args.minCluster < 1) {
      throw new AgentToolError('INVALID_ARGS', 'minCluster 必须是 ≥1 的整数')
    }
    minCluster = args.minCluster
  }

  const queueOne = (
    pkg: OntologyPackage,
    packageName: string,
    withPackage: boolean,
  ): {
    queued: AbstractQueuedEntry[]
    skills: number
    counters: number
  } => {
    const abs = abstractSkillDrafts(ws.root, {
      pkg,
      minCluster,
      includePriorVersions: args.includePriorVersions,
    })
    const counters = abstractCounterexampleDrafts(ws.root, {
      pkg,
      minCluster,
      includePriorVersions: args.includePriorVersions,
    })
    const queued: AbstractQueuedEntry[] = []
    for (const a of [...abs, ...counters]) {
      const c = knowledge.addDraft({
        packageId: packageName,
        item: a.draft,
        provenance: { runId: a.memberRunIds[0] },
      })
      // D13：SkillTemplate 已物化（merged）→ 正文更新通道（一致回执 bodyUpToDate；过期入队 op=update）
      if (c.status === 'merged' && a.draft.targetKind === 'SkillTemplate') {
        const entry = skillBodyUpdateEntry(knowledge, pkg, packageName, a, c, withPackage)
        if (entry !== null) {
          queued.push(entry)
          continue
        }
      }
      queued.push({
        id: c.id,
        name: c.name,
        targetKind: c.targetKind,
        status: c.status,
        members: a.memberRunIds.length,
        runId: a.memberRunIds[0],
        ...(withPackage ? { package: `${pkg.meta.name}@${pkg.meta.version}` } : {}),
      })
    }
    return { queued, skills: abs.length, counters: counters.length }
  }

  if (args.packageId !== undefined) {
    const packageName = requireExistingPackage(ws.listVersions(), args.packageId)
    const version = args.packageId.slice(args.packageId.lastIndexOf('@') + 1)
    const dir = ws.versionDir(packageName, version)
    let pkg: OntologyPackage
    try {
      pkg = loadPackage(dir)
    } catch {
      throw new AgentToolError('NOT_FOUND', `包不存在或无法加载: ${args.packageId}`)
    }
    if (pkg.meta.status === 'ISSUED') {
      throw new AgentToolError('INVALID_ARGS', `${packageName}@${version} 已签发只读：请 fork 新版本（P1）`)
    }
    const one = queueOne(pkg, packageName, false)
    return {
      package: `${packageName}@${version}`,
      queued: one.queued,
      skills: one.skills,
      counters: one.counters,
      humanReviewRequired: true,
    }
  }

  // D11 扫全库：只扫「有经验记录」的包（无经验包不进回执——发现面要的是「哪里能沉淀」）。
  const scopes = new Set(listExperienceNotes(ws.root).map((n) => n.signature.packageScope))
  const scanned: Array<{
    package: string
    skipped?: string
    queued: number
    skills: number
    counters: number
  }> = []
  const queued: AbstractQueuedEntry[] = []
  let skills = 0
  let countersTotal = 0
  for (const v of ws.listVersions()) {
    const scope = `${v.name}@${v.version}`
    // 断链 B：fork 出的 DRAFT（如 pkg@1.1.0）自身无经验时，同名历史版本经验也要能进来——
    // 否则 ISSUED 生产经验在扫全库路径同样失联（packageId 路径已由 includePriorVersions 放行）。
    const hasPrior =
      args.includePriorVersions === true
      && [...scopes].some((s) => s !== scope && s.split('@')[0] === v.name)
    if (!scopes.has(scope) && !hasPrior) continue
    if (v.status === 'ISSUED') {
      scanned.push({ package: scope, skipped: '已签发只读：请 fork 新版本（P1）', queued: 0, skills: 0, counters: 0 })
      continue
    }
    let pkg: OntologyPackage
    try {
      pkg = loadPackage(v.dir)
    } catch {
      scanned.push({ package: scope, skipped: '包不存在或无法加载', queued: 0, skills: 0, counters: 0 })
      continue
    }
    const one = queueOne(pkg, v.name, true)
    scanned.push({ package: scope, queued: one.queued.length, skills: one.skills, counters: one.counters })
    queued.push(...one.queued)
    skills += one.skills
    countersTotal += one.counters
  }
  return {
    package: '全库',
    scanned,
    queued,
    skills,
    counters: countersTotal,
    humanReviewRequired: true,
  }
}

/** abstract_experience 渲染（E2-1/D11/D13）：结构位回执（草案 id/kind/簇员/status + 正文更新通道），无服务端路径。 */
export function renderAbstractText(
  v: {
    package: string
    scanned?: Array<{
      package: string
      skipped?: string
      queued: number
      skills: number
      counters: number
    }>
    queued: AbstractQueuedEntry[]
    skills: number
    counters: number
  },
  phrases?: readonly string[],
): string {
  // D13：merged 技能簇行附正文状态——op=update（过期已入队更新草案）/ bodyUpToDate（一致无需更新）
  const entryLine = (q: AbstractQueuedEntry): string => {
    const at = v.scanned !== undefined ? `@${q.package ?? ''} ` : ' '
    const body =
      q.op === 'update' && q.targetId !== undefined
        ? ` op=update targetId=${q.targetId}（正文过时：批准后 apply_draft 刷新技能正文）`
        : q.bodyUpToDate === true
          ? ' bodyUpToDate（正文已与最新簇一致，无需更新）'
          : ''
    return `+ [${q.targetKind}] ${q.name}（${q.id}）${at}status=${q.status} 簇员=${q.members} 代表=${q.runId}${body}`
  }
  if (v.scanned !== undefined) {
    // D11 扫全库回执：逐包一行（含跳过原因），草案行带包归属。
    const lines = [
      `全库扫描：候选经验包 ${v.scanned.length} 个，入队合计 ${v.queued.length} 条（技能 ${v.skills} · 反例 ${v.counters}）`,
      ...v.scanned.map((s) =>
        s.skipped !== undefined
          ? `- ${s.package}：跳过（${s.skipped}）`
          : `- ${s.package}：入队 ${s.queued} 条（技能 ${s.skills} · 反例 ${s.counters}）`,
      ),
      ...v.queued.map(entryLine),
      'humanReviewRequired=true（物化必经 apply_draft 人审；只入队不直写包）',
    ]
    if (v.queued.length === 0) {
      lines.splice(
        1 + v.scanned.length,
        0,
        '无可入队簇（成功同构/反例簇员需 ≥minCluster，缺省 2；当前不足或无参聚经验）',
      )
    }
    return retreatRenderText(lines.join('\n'), phrases ?? [])
  }
  if (v.queued.length === 0) {
    return retreatRenderText(
      [
        `包 ${v.package}：无可入队簇（成功同构/反例簇员需 ≥minCluster，缺省 2；当前不足或无参聚经验）`,
        'humanReviewRequired=true（物化必经 apply_draft 人审；只入队不直写包）',
      ].join('\n'),
      phrases ?? [],
    )
  }
  const lines = [
    `包 ${v.package}：经验抽象入队 ${v.queued.length} 条（技能 ${v.skills} · 反例 ${v.counters}）`,
    ...v.queued.map(entryLine),
    'humanReviewRequired=true（物化必经 apply_draft 人审；只入队不直写包）',
  ]
  return retreatRenderText(lines.join('\n'), phrases ?? [])
}

/** get_model_graph 渲染：概览 + issues 精选（info 之外最多 10 条）。 */
export function renderGraphSummary(g: ModelGraph): string {
  const draftCount = g.nodes.filter((n) => n.draft).length
  const errCount = g.issues.filter((i) => i.level === 'error').length
  const warnCount = g.issues.filter((i) => i.level === 'warn').length
  const lines = [
    `包 ${g.package}@${g.version}（${g.status}，rev ${g.revision}）`,
    `节点 ${g.nodes.length}（待审草案 ${draftCount}）· 边 ${g.edges.length} · issues：error ${errCount} / warn ${warnCount}`,
  ]
  if (g.skeleton) lines.push(`骨架：${g.skeleton.confirmed ? '已确认' : '未确认'}（${g.skeleton.ids.length} 个 ID）`)
  const notable = g.issues.filter((i) => i.level !== 'info').slice(0, 10)
  for (const i of notable) lines.push(`- [${i.level}] ${i.code} @ ${i.where}: ${i.message}`)
  if (g.issues.filter((i) => i.level !== 'info').length > notable.length) {
    lines.push(`… 其余 ${g.issues.filter((i) => i.level !== 'info').length - notable.length} 条见完整结果`)
  }
  return lines.join('\n')
}

/** draft_elements 渲染：入队与拒收清单。 */
export function renderDraftResult(v: {
  package?: string
  turnId?: string
  added?: Array<{ id: string; name: string; targetKind: string; forcedReview?: boolean }>
  rejected?: Array<{ index: number; reason: string }>
  sourceId?: string
}): string {
  const added = v.added ?? []
  const rejected = v.rejected ?? []
  const lines = [`包 ${v.package ?? ''} · 轮次 ${v.turnId ?? ''}：入队 ${added.length} 条`]
  if (v.sourceId) lines.push(`CONVERSATION 原料：${v.sourceId}`)
  if (added.length > 0) {
    lines.push('同批物化提示：用户一次点头后 apply_draft 传入全部 candidateIds 同批物化（勿逐条）；画布节点内嵌 ✓ 亦可直接人审')
  }
  for (const a of added) {
    lines.push(`+ [${a.targetKind}] ${a.name}（${a.id}）${a.forcedReview ? ' · 强制人审' : ''}`)
  }
  for (const r of rejected) lines.push(`- 第 ${r.index + 1} 条拒收：${r.reason}`)
  return lines.join('\n')
}

/** list_capabilities 渲染：L1–L5 每层一行。 */
export function renderCapabilities(cap: Record<string, unknown>): string {
  const line = (key: string): string => {
    const layer = cap[key] as { name?: string; entries?: unknown[]; skills?: unknown[]; experts?: unknown[]; files?: unknown[]; apiSources?: unknown[]; note?: string } | undefined
    if (!layer) return `${key}: —`
    const parts: string[] = [`${key} ${layer.name ?? ''}`]
    if (Array.isArray(layer.entries)) parts.push(`${layer.entries.length} 个场景入口`)
    if (Array.isArray(layer.apiSources)) parts.push(`${layer.apiSources.length} 个数据源`)
    if (Array.isArray(layer.skills)) parts.push(`${layer.skills.length} 个技能`)
    if (Array.isArray(layer.experts)) parts.push(`${layer.experts.length} 个专家`)
    if (Array.isArray(layer.files) && layer.files.length > 0) parts.push(`派生文件 ${layer.files.length}`)
    if (layer.note) parts.push(layer.note)
    return parts.join(' · ')
  }
  const head = `包 ${cap.package ?? ''}（${cap.status ?? ''}）· 派生 ${cap.derived === true ? '已生成' : '未生成'}`
  return [head, line('L1'), line('L2'), line('L3'), line('L4'), line('L5')].join('\n')
}

export const name = 'dsh-onto-agent-tools'
export const inject = ['tools']

export function apply(ctx: Context): void {
  const runtime = runtimeContextForHost(ctx[Context.root])
  runtime.run(() => registerTools(bindRuntimeHost(ctx, runtime)))
}

/** M2: RUN-only registration for AML host (no DEV tools). */
export function applyRun(ctx: Context): void {
  const runtime = runtimeContextForHost(ctx[Context.root])
  runtime.run(() => registerTools(bindRuntimeHost(ctx, runtime), ['run']))
}

/** M2: DEV-only registration (optional; backend apply registers both). */
export function applyDev(ctx: Context): void {
  const runtime = runtimeContextForHost(ctx[Context.root])
  runtime.run(() => registerTools(bindRuntimeHost(ctx, runtime), ['dev']))
}

type ToolFace = 'run' | 'dev'

function registerTools(ctx: Context, faces: readonly ToolFace[] = ['run', 'dev']): void {
  const strict = isStrictReleaseMode()
  const want = (f: ToolFace): boolean => faces.includes(f)
  // Factory form: object literal is passed directly to defineTool at the call site
  // so const-generic inference (render/execute types) is preserved.
  const reg = (face: ToolFace, make: () => ReturnType<typeof defineTool>): void => {
    if (want(face)) ctx.tools.register(make())
  }
  // 规则黑盒化（信任链边界决策记录·判断二）：run 面摘要化、dev 面全量口径——
  // 判定依据（权重/表达式/阈值/证据模板）与全量收权口径只进 dev 面（建模/治理角色），
  // run 面只给「有无/命中/ruleId 引用」摘要。注册按宿主面集一次定型：
  // dev 面在场（治理宿主）→ 全量投影；仅 run（业务插件宿主）→ 摘要投影。
  const detail = want('dev')
  const dataDir = resolveDataDir(ctx)
  // 错误信封剥除清单：工具错误不再回显 dataDir 派生的任何服务端路径（P2.4）。
  registerServerDir(dataDir)
  const ws = new PackageWorkspace(join(dataDir, 'workspace'))
  // M4 发布管理：活动指针存在时 list/run 只认活动版本；无指针保持 M0–M3 行为。
  const releases = new ReleaseStore({
    root: join(dataDir, 'releases'),
    workspace: ws,
    versions: { core: readOwnVersion('core'), runtime: readOwnVersion('runtime') },
    capabilities: () => {
      try {
        const id = currentConnectorIdentity()
        return id.id ? [id.id] : []
      } catch {
        return []
      }
    },
  })
  const knowledge = new KnowledgeStore(dataDir)
  const kStore = new KStore(dataDir)
  // 短语清单持久后端（S2.1）：跨进程 recall 回读 RunRecord.redlines。
  configurePhraseStore((runId) => loadRunRedlines(ws.root, runId))

  // 最终回答守卫（可信回答 T3）：llm/stream 出口闸——最终回答与工具出口同等口径
  // （禁语遮蔽 / 关键数字核正 / 无运行支撑降级）。红线清单 = 记忆并集 ∪ 工作区全场景红线，
  // 包变更经 skill 失效钩子清缓存重建。
  let answerRedlineCache: string[] | null = null
  const answerPhrases = (): string[] => {
    if (answerRedlineCache === null) {
      answerRedlineCache = [...new Set([...recalledAnswerPhrases(), ...workspaceRedlines(ws)])]
    }
    return answerRedlineCache
  }
  registerSkillInvalidator(() => {
    answerRedlineCache = null
  })
  // R2：最终回答的权威事实优先取服务端运行记录（结构化），渲染文本正则只是兜底。
  const answerRunFacts = (runId: string) => {
    try {
      const rec = loadRunRecord(ws.root, runId)
      return {
        runId: rec.runId,
        scenarioId: rec.scenarioId,
        scores: new Map(rec.result.candidates.map((c) => [c.candidateId, c.riskScore])),
        thresholds: [rec.result.reviewGate.threshold],
        evidenceScores: rec.result.candidates.flatMap((c) => c.evidenceChains.map((e) => e.score)),
        // M1-E 规则引用绑定：本轮真实命中规则（候选 hitRuleIds ∪ ruleHitLog）
        hitRuleIds: new Set([
          ...rec.result.candidates.flatMap((c) => c.hitRuleIds),
          ...rec.result.ruleHitLog.map((l) => l.ruleId),
        ]),
      }
    } catch {
      return undefined // 运行记录缺失/损坏 → 回退渲染文本正则（不放行无据声明的职责不变）
    }
  }
  // M1-E：核验说明持久化（workspace answer-verification/，不只留在流处理局部变量）
  const persistAnswerNotes = (notes: readonly string[]): void => {
    const dir = join(ws.root, 'answer-verification')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
    writeFileSync(file, `${JSON.stringify({ savedAt: new Date().toISOString(), notes: [...notes] }, null, 2)}\n`, 'utf8')
  }
  ctx.on('llm/stream', createAnswerGuard({
    phrases: answerPhrases,
    loadRunFacts: answerRunFacts,
    persistNotes: persistAnswerNotes,
  }))

  const load = (pkgName: string, version: string): OntologyPackage =>
    loadToolPackage(ws, pkgName, version, releases)

  // 红线惰性取值：仅错误/guard 拒绝时 loadPackage，成功路径零开销。
  const redlines = (args: unknown): string[] => redlinesForArgs(ws, args)

  // 人审闸（可信人审 T2.1）：宿主 ApprovalService 实况批准卡——仅 'allowed-once' 放行，
  // 审批问答成对落会话审计事件；审批面缺席 fail-closed（humanApproved 布尔不再是凭证）。
  // 服务经 ctx[Context.root].get 可选读取（不进 inject：缺审批面时读到 undefined 由闸 fail-closed，
  // 而不是把整个工具面卡在等待注入——同 services.ts profileContext 先例）。
  const approve = (exec: ToolExecCtx | undefined, ask: ApprovalAsk): Promise<ApprovalGrant> =>
    requestHostApproval(
      { approval: ctx[Context.root].get('approval') as ApprovalLike | undefined },
      exec,
      ask,
    )

  // 拒绝语退避：回显了入参红线短语时保留 `CODE:` 机器码前缀，语义段整段脱敏
  //（guard 出口是字符串信封，码嵌在串里，不能像 AgentToolError 那样靠 .code 字段保码）。
  const retreatDenial = (denial: string, args: unknown): string => {
    const retreated = retreatPhraseEcho(denial, redlines(args))
    if (retreated === denial) return denial
    const colon = denial.indexOf(':')
    const code = colon > 0 ? denial.slice(0, colon + 1) : ''
    return `${code} 错误消息含禁语，已整段脱敏`
  }
  // 会话 preset 解析（T4.2 沙箱作用域 + R3 身份可靠性 + M0-A receiver）：agentPresets 可选服务迟到读取；
  // 解析成功即按会话缓存——preset 服务异常/临时缺席不得把已知受控专家退化为标准会话。
  // 服务对象整只交给解析器：宿主 presetForSession 是依赖 this 的原型方法，
  // 裸取方法后调用丢 receiver 会把受控专家误判为无 preset（M0-A 反例1）。
  const presetIdOf = createPresetResolver(() => {
    return ctx[Context.root].get('agentPresets') as
      | { presetForSession?: (session: unknown) => string | null }
      | undefined
  })
  ctx.tools.guard((execution) => {
    // T4.2 全工具沙箱：本体专家会话的通用写入/执行类工具一律拒绝（对象收权之前收口）
    const sandboxDenial = toolSandboxDecision(execution.name, presetIdOf(execution.agent))
    if (sandboxDenial !== undefined) return retreatDenial(sandboxDenial, execution.arguments)
    const denial = grantGuardDecision(execution.name, execution.arguments, (n, v) =>
      readToolContracts(ws.versionDir(n, v)),
    )
    if (denial === undefined) return undefined
    return retreatDenial(denial, execution.arguments)
  })

  reg('run', () => defineTool({
      name: 'list_packages',
      description: '列出工作区全部业务本体包（名称、版本、状态、域）。只读。',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            packages: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  name: { type: 'string', required: true },
                  version: { type: 'string', required: true },
                  status: { type: 'string', required: true },
                  domain: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) =>
          textBlock(
            value.packages
              .map((p) => `${p.name}@${p.version}（${p.status}, ${p.domain}）`)
              .join('\n') || '（无包）',
          ),
      },
      execute: toolExecute(() => ({ packages: projectPackageList(releases.filterActiveVersions(ws.listVersions())) })),
    }))

  reg('run', () => defineTool({
      name: 'list_runs',
      description:
        '列出工作区运行记录摘要（runId、包、场景、时间、候选数、审计是否通过）。只读——'
        + '「上次跑得怎么样 / 最近有哪些运行」类发现入口，免翻目录。',
      parameters: {
        limit: { type: 'number', description: '最多返回条数（缺省 20，上限 100）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            runs: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  runId: { type: 'string', required: true },
                  package: { type: 'string', required: true },
                  scenarioId: { type: 'string', required: true },
                  savedAt: { type: 'string', required: true },
                  candidateCount: { type: 'number', required: true },
                  auditPassed: { type: 'boolean', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => {
          const runs = (value as { runs: Array<Record<string, unknown>> }).runs
          if (runs.length === 0) return textBlock('（无运行记录）')
          return textBlock(
            runs
              .map(
                (r) =>
                  `- ${String(r.runId)} · ${String(r.package)} · ${String(r.scenarioId)}`
                  + ` · ${String(r.savedAt)} · 候选 ${String(r.candidateCount)} · 审计${r.auditPassed === true ? '过' : '未过'}`,
              )
              .join('\n'),
          )
        },
      },
      execute: toolExecute((args: { limit?: number }) => {
        // M1-C 六元组：运行历史（history）——身份/角色面（target=null 不查实例面）
        requireBizAuth('history', null, { typeExists: () => true, instanceExists: () => true })
        const limitRaw = args.limit
        const limit =
          typeof limitRaw === 'number' && Number.isFinite(limitRaw) && limitRaw >= 1
            ? Math.min(Math.floor(limitRaw), 100)
            : 20
        const binding = strict ? runAccessBinding(requireBusinessIdentity('history')) : undefined
        const runs = listRunRecords(ws.root)
          .filter(run => !strict || run.accessBinding === binding)
          .slice(0, limit)
          .map((r) => ({
            runId: r.runId,
            package: `${r.package.name}@${r.package.version}`,
            scenarioId: r.scenarioId,
            savedAt: r.savedAt,
            candidateCount: r.result.candidates?.length ?? 0,
            auditPassed: r.result.audit?.passed === true,
          }))
        return toolOut({ runs })
      }),
    }))

  reg('run', () => defineTool({
      name: 'show_run_report',
      description:
        '打开一次运行的交互报表（对话内渲染：摘要卡/候选表/证据展开；只读）。'
        + 'surface 可按问题组织视图（A2UI 1.0 子集，catalogId "dsh-onto/report/v1"；组件 '
        + 'Card/Stat/Row/Column/Text/Table/Accordion/Button/KeyValue/Badge/Callout/Progress/Timeline/Tabs/Chart/Input/Select/Compare；'
        + '数值槽位只接受字段绑定，如 {"@path":"/summary/maxRiskScore"}，字面量分数/数据数组拒（INVALID_ARGS）；'
        + 'Table 列 field 用候选行字段 '
        + 'candidateId/objectRef/riskScore/riskLevel/hitRuleIds/pendingChecks/pendingVerification，'
        + 'columns 列 type: text|num|bar|badge|delta，props: rowsBind="/candidates"、expandField、sort、filter/filterBy；'
        + 'Chart kind=bars|line|donut，序列绑定 rowsBind+labelField+valueField'
        + '（多系列 valueFields、mode=grouped|stacked 仅 bars，seriesField 仅 line）；'
        + 'Stat 可带 spark；Timeline 绑 ruleHitLog 等列表 + 行字段映射；任意节点可带 when（bind/field 条件显隐）；'
        + 'Accordion bind 指向 /candidates/<i>/evidenceChains 等列表；Button action="navigate" target="result-page"；'
        + 'Input/Select 为本地交互件（不扩事件面））。'
        + '省略 surface 走同源回退链：随包场景 reportSurface → 工作区沉淀报表页 → 默认模板'
        + '（KeyValue 摘要 + Badge + Stat 行 + 风险分布图 + 候选表），surfaceSource 标注实际来源。'
        + '数值/规则命中/证据来自受权运行结果，模型只定布局不定数据；'
        + '展开详情经权限校验取数。组件事件只做筛选/展开/跳转。',
      parameters: {
        runId: {
          type: 'string',
          required: true,
          description: '运行 ID（如 run-abc12345；run_scenario 结果或 list_runs 可得）',
        },
        surface: {
          type: 'json',
          description:
            'A2UI 1.0 子集 surface：{version:"1.0",type:"createSurface",surfaceId,catalogId:"dsh-onto/report/v1",root:{id,type,props,children}}。'
            + '缺省省略=同源回退链（随包 reportSurface → 工作区沉淀报表页 → 默认模板）。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            runRef: { type: 'json', required: true },
            summary: { type: 'json', required: true },
            candidates: { type: 'json', required: true },
            surface: { type: 'json', required: true },
            surfaceSource: { type: 'string', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (_args, value) =>
          textBlock(renderRunReportText(value as unknown as RunReportToolValue)),
        presentationMeta: (_args, value) =>
          projectRunReportMeta(value as unknown as RunReportToolValue),
      },
      execute: toolExecute(
        (args: { runId: string; surface?: unknown }) => {
          // M1-C 元组：运行历史（history）——身份/角色面（target=null 不查实例面，同 list_runs）
          requireBizAuth('history', null, { typeExists: () => true, instanceExists: () => true })
          const record = loadRunRecord(ws.root, args.runId)
          if (strict) {
            assertBusinessRun(requireBusinessIdentity('history'), record)
          }
          const report = buildRunReport(record)
          const phrases = [...new Set(record.redlines.filter((p) => p !== ''))]
          let surface: A2uiSurfaceMessage
          let surfaceSource: ReportSurfaceSource
          if (args.surface === undefined || args.surface === null) {
            // 缺省 surface 同源回退链（issue #33 缺口5）：随包 reportSurface → 工作区沉淀页 → 默认模板
            const resolved = resolveRunReportSurface(ws, record, {
              ...(strict ? { accessBinding: runAccessBinding(requireBusinessIdentity('history')) } : {}),
            })
            surface = resolved.surface
            surfaceSource = resolved.source
          } else {
            const validation = validateReportSurface(args.surface)
            if (!validation.ok) {
              throw new AgentToolError(
                'INVALID_ARGS',
                `surface 校验失败: ${validation.errors.map((e) => `${e.code}@${e.where}`).join('; ')}`,
              )
            }
            surface = validation.value
            surfaceSource = 'model'
          }
          const value = leanRunReport(report, surface, surfaceSource)
          return toolOut(enforceOutputPolicy(value, phrases))
        },
        [],
        (args) => redlinesForRuns(ws, args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'show_run_diff',
      description:
        '打开两轮运行的对比卡（对话内渲染：摘要 → delta 表 → 命中/排除增删；只读）。'
        + '对比数据来自 runtime 受权运行结果（compareRunRecords 同源）；缺席侧分数为 null 不补 0。'
        + '组件事件只做筛选/展开/跳转；v1 固定布局。',
      parameters: {
        runIdA: { type: 'string', required: true, description: '基准运行 ID（A）' },
        runIdB: { type: 'string', required: true, description: '对比运行 ID（B）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            runIdA: { type: 'string', required: true },
            runIdB: { type: 'string', required: true },
            sameDataset: { type: 'boolean', required: true },
            auditPassedA: { type: 'boolean', required: true },
            auditPassedB: { type: 'boolean', required: true },
            summary: { type: 'json', required: true },
            topDeltas: { type: 'json', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (args, value) => {
          const v = value as unknown as DiffCardValue
          // 双 run 红线并集（compare_runs 同口径）：防跨段重组外泄
          const phrases = [
            ...new Set([
              ...redlinesForRuns(ws, args),
              ...(recallPhrases(v.runIdA) ?? []),
              ...(recallPhrases(v.runIdB) ?? []),
            ]),
          ]
          return textBlock(renderRunDiffCardText(v, phrases))
        },
        presentationMeta: (_args, value) => projectDiffCardMeta(value as unknown as DiffCardValue),
      },
      execute: toolExecute(
        (args: { runIdA: string; runIdB: string }) => {
          requireBizAuth('history', null, { typeExists: () => true, instanceExists: () => true })
          const a = loadRunRecord(ws.root, args.runIdA)
          const b = loadRunRecord(ws.root, args.runIdB)
          const identity = strict ? requireBusinessIdentity('history') : undefined
          if (identity) {
            assertBusinessRun(identity, a)
            assertBusinessRun(identity, b)
            // P1-4 缺口4 跨案须多案授权：对比卡触及多包（case=包名）→ authorizedCases 逐案授权
            assertCrossCaseAccess(identity, [a.package.name, b.package.name])
          }
          const view = buildRunDiffView(a, b, listEvalLedger(ws.root))
          const phrases = [...new Set([...a.redlines, ...b.redlines].filter((p) => p !== ''))]
          const value = {
            runIdA: view.head.runIdA,
            runIdB: view.head.runIdB,
            sameDataset: view.head.sameDataset,
            auditPassedA: view.head.auditPassedA,
            auditPassedB: view.head.auditPassedB,
            summary: { ...view.summary },
            topDeltas: [...view.deltas]
              .sort((d1, d2) => Math.abs(d2.riskScoreDelta ?? 0) - Math.abs(d1.riskScoreDelta ?? 0))
              .slice(0, 10)
              .map((d) => ({
                candidateId: d.candidateId,
                riskScoreA: d.riskScoreA,
                riskScoreB: d.riskScoreB,
                riskScoreDelta: d.riskScoreDelta,
              })),
            humanReviewRequired: true as const,
          }
          return toolOut(enforceOutputPolicy(value, phrases))
        },
        [],
        (args) => redlinesForRuns(ws, args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'save_report_page',
      description:
        '把对话中用过的报表 surface 沉淀为可复用插件页（spec chat-run-report S2.7）。'
        + 'surface 与 show_run_report 同一契约（A2UI 1.0 子集，数值槽位只准字段绑定）；'
        + '同一 name 重复沉淀覆盖同名页（pageId 缺省按 name 派生）。'
        + '写面仅工作区 reports/ 工件（不进包、不触发激活、ISSUED 不动）；'
        + '沉淀后在插件「报表页」可见，可换 runId 复用同一视图。页面只读展示，不开写操作入口。',
      parameters: {
        name: { type: 'string', required: true, description: '报表页名称（同名覆盖沉淀）' },
        runId: {
          type: 'string',
          required: true,
          description: '来源运行 ID（溯源 createdFrom；strict 下越权 run 拒绝）',
        },
        surface: {
          type: 'json',
          required: true,
          description: 'A2UI 1.0 子集 surface（同 show_run_report 参数契约）',
        },
        pageId: { type: 'string', description: '可选页 ID（缺省按 name 派生 rp-<hash12>；同 ID 覆盖）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            pageId: { type: 'string', required: true },
            name: { type: 'string', required: true },
            runId: { type: 'string', required: true },
            savedAt: { type: 'string', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (_args, value) => {
          const v = value as { pageId: string; name: string; runId: string }
          const phrases = [...new Set([...redlinesForRuns(ws, _args), ...(recallPhrases(v.runId) ?? [])])]
          return textBlock(
            retreatRenderText(
              `报表页已沉淀：${v.pageId} · ${v.name} · 来源 ${v.runId}（插件「报表页」可换 run 复用）`,
              phrases,
            ),
          )
        },
      },
      execute: toolExecute(
        (args: { name: string; runId: string; surface?: unknown; pageId?: string }) => {
          requireBizAuth('history', null, { typeExists: () => true, instanceExists: () => true })
          const record = loadRunRecord(ws.root, args.runId)
          const identity = strict ? requireBusinessIdentity('history') : undefined
          if (identity) assertBusinessRun(identity, record)
          const report = buildRunReport(record)
          const phrases = [...new Set(record.redlines.filter((p) => p !== ''))]
          const validation = validateReportSurface(args.surface)
          if (!validation.ok) {
            throw new AgentToolError(
              'INVALID_ARGS',
              `surface 校验失败: ${validation.errors.map((e) => `${e.code}@${e.where}`).join('; ')}`,
            )
          }
          const name = typeof args.name === 'string' ? args.name.trim() : ''
          if (name === '') {
            throw new AgentToolError('INVALID_ARGS', 'name 必须是非空字符串')
          }
          const pageId =
            typeof args.pageId === 'string' && args.pageId.trim() !== ''
              ? args.pageId.trim()
              : `rp-${createHash('sha256').update(name).digest('hex').slice(0, 12)}`
          // 写目标同权（strict）：既有页按 accessBinding 收权，防跨身份覆写/改绑
          // （缺页放行新建；损坏页 fail-loud，不静默覆盖现场）
          try {
            const existing = loadReportPage(ws.root, pageId)
            if (identity) assertBusinessReportPage(identity, existing)
          } catch (e) {
            if (!(e instanceof PackageStoreError) || e.code !== 'NOT_FOUND') throw e
          }
          const savedAt = new Date().toISOString()
          saveReportPage(ws.root, {
            pageId,
            name,
            surface: validation.value,
            createdFrom: report.runRef,
            savedAt,
            ...(identity ? { accessBinding: runAccessBinding(identity) } : {}),
          })
          return toolOut(
            enforceOutputPolicy(
              { pageId, name, runId: args.runId, savedAt, humanReviewRequired: true as const },
              phrases,
            ),
          )
        },
        [],
        (args) => redlinesForRuns(ws, args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'list_report_pages',
      description: '列出已沉淀的报表页摘要（pageId/名称/来源 run）。只读——「有哪些可复用报表页」发现入口。',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            pages: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  pageId: { type: 'string', required: true },
                  name: { type: 'string', required: true },
                  runId: { type: 'string', required: true },
                  package: { type: 'string', required: true },
                  savedAt: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => {
          const pages = (value as { pages: Array<Record<string, unknown>> }).pages
          const text =
            pages.length === 0
              ? '（无报表页）'
              : pages
                  .map(
                    (p) =>
                      `- ${String(p.pageId)} · ${String(p.name)} · 来源 ${String(p.runId)}`
                      + ` · ${String(p.package)} · ${String(p.savedAt)}`,
                  )
                  .join('\n')
          return textBlock(retreatRenderText(text, redlinesForRuns(ws, _args)))
        },
      },
      execute: toolExecute(
        () => {
          requireBizAuth('history', null, { typeExists: () => true, instanceExists: () => true })
          const binding = strict ? runAccessBinding(requireBusinessIdentity('history')) : undefined
          const pages = listReportPages(ws.root)
            .filter((p) => !strict || p.accessBinding === binding)
            .map((p) => ({
              pageId: p.pageId,
              name: p.name,
              runId: p.createdFrom.runId,
              package: `${p.createdFrom.package.name}@${p.createdFrom.package.version}`,
              savedAt: p.savedAt,
            }))
          return toolOut(enforceOutputPolicy({ pages }, redlinesForRuns(ws, {})))
        },
        [],
        (args) => redlinesForRuns(ws, args),
      ),
    }))

  reg('dev', () => defineTool({
      name: 'list_drafts',
      description:
        '列出知识库待审/已批草案摘要（id、包、targetKind、name、status、forcedReview）。只读——'
        + '「有哪些待审草案 / 草案什么状态」发现入口，免读 queue.json。',
      parameters: {
        packageId: { type: 'string', description: '可选：按包名过滤（裸名或 name@version）' },
        status: {
          type: 'string',
          enum: ['pending', 'approved', 'merged', 'rejected'],
          description: '可选：按状态过滤',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            drafts: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  id: { type: 'string', required: true },
                  packageId: { type: 'string', required: true },
                  targetKind: { type: 'string', required: true },
                  name: { type: 'string', required: true },
                  status: { type: 'string', required: true },
                  forcedReview: { type: 'boolean', required: true },
                  appliedAs: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => {
          const drafts = (value as { drafts: Array<Record<string, unknown>> }).drafts
          if (drafts.length === 0) return textBlock('（无草案）')
          return textBlock(
            drafts
              .map(
                (d) =>
                  `- ${String(d.id)} · ${String(d.packageId)} · [${String(d.targetKind)}] ${String(d.name)}`
                  + ` · ${String(d.status)}`
                  + (typeof d.appliedAs === 'string' && d.appliedAs !== '' ? ` → ${d.appliedAs}` : '')
                  + `${d.forcedReview === true ? ' · 强制人审' : ''}`,
              )
              .join('\n'),
          )
        },
      },
      execute: toolExecute((args: { packageId?: string; status?: string }) => {
        const filter: { packageId?: string; status?: 'pending' | 'approved' | 'merged' | 'rejected' } = {}
        if (typeof args.packageId === 'string' && args.packageId.trim() !== '') {
          filter.packageId = args.packageId.trim()
        }
        if (
          typeof args.status === 'string'
          && (args.status === 'pending' || args.status === 'approved' || args.status === 'merged' || args.status === 'rejected')
        ) {
          filter.status = args.status
        }
        const drafts = knowledge.listCandidates(filter).map((c) => ({
          id: c.id,
          packageId: c.packageId,
          targetKind: c.targetKind,
          name: c.name,
          status: c.status,
          forcedReview: c.forcedReview,
          ...(typeof c.appliedAs === 'string' && c.appliedAs !== '' ? { appliedAs: c.appliedAs } : {}),
        }))
        return toolOut({ drafts })
      }),
    }))

  reg('dev', () => defineTool({
    name: 'list_k_versions',
    description:
      '列出知识本体 K 层版本时间线（kver/状态/父版本/活跃版本/TAG 注册/产出草案）。只读——'
      + '「知识本体有哪些版本、活跃版本是哪个」发现入口。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          namespace: { type: 'string', required: true },
          activeVersion: { type: 'string' },
          tags: { type: 'array', required: true, items: { type: 'string' } },
          versions: { type: 'array', required: true, items: { type: 'json' } },
        },
      },
      render: (_args, value) => {
        const v = value as {
          namespace: string
          activeVersion?: string | null
          tags: string[]
          versions: Array<Record<string, unknown>>
        }
        const lines = [
          `K 命名空间 ${v.namespace} · 活跃版本 ${v.activeVersion ?? '（无）'} · TAG ${v.tags.length > 0 ? v.tags.join('/') : '（未登记）'}`,
        ]
        if (v.versions.length === 0) lines.push('（尚无 K 版本）')
        for (const m of v.versions) {
          lines.push(
            `- ${String(m.kver)} · ${String(m.status)}${m.active === true ? ' · 活跃' : ''}`
            + ` · 父 ${String(m.parent ?? '—')} · ${String(m.createdAt)}`
            + `${typeof m.issuedBy === 'string' ? ` · 签发 ${m.issuedBy}` : ''}`,
          )
        }
        return textBlock(lines.join('\n'))
      },
    },
    execute: toolExecute(() => toolOut(listKVersionsForTool(kStore))),
  }))

  reg('dev', () => defineTool({
    name: 'get_k_version',
    description:
      '查看某个 K 版本（缺省活跃版本或最新版本）的清单与要素摘要：对象/关系/字典/术语清单与计数。只读。',
    parameters: {
      version: {
        type: 'string',
        description: '可选：K 版本引用（k-<seq> / kver:<seq|digest>）；缺省活跃版本或最新版本',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_args, value) => {
        const v = value as {
          manifest: { kver: string; status: string; contentDigest: string }
          active: boolean
          counts: { objects: number; relations: number; dicts: number; terms: number }
          objects: Array<{ id: string; name: string; attributes: number }>
          relations: Array<{ id: string; name: string }>
          dicts: Array<{ id: string; name: string }>
          terms: Array<{ id: string; name: string }>
        }
        const lines = [
          `K 版本 ${v.manifest.kver}（${v.manifest.status}${v.active ? ' · 活跃' : ''}）· digest ${v.manifest.contentDigest.slice(0, 12)}`,
          `对象 ${v.counts.objects} · 关系 ${v.counts.relations} · 字典 ${v.counts.dicts} · 术语 ${v.counts.terms}`,
        ]
        for (const o of v.objects) lines.push(`- OBJ ${o.id}「${o.name}」属性 ${o.attributes}`)
        for (const r of v.relations) lines.push(`- REL ${r.id}「${r.name}」`)
        for (const d of v.dicts) lines.push(`- DICT ${d.id}「${d.name}」`)
        for (const t of v.terms) lines.push(`- TERM ${t.id}「${t.name}」`)
        return textBlock(lines.join('\n'))
      },
    },
    execute: toolExecute((args: { version?: unknown }) => toolOut(getKVersionForTool(kStore, args))),
  }))

  if (detail) {
    reg('dev', () => defineTool({
      name: 'get_package',
      description: '查看一个业务本体包的摘要：元信息、各层计数、规则与场景 ID 清单。只读，不倾倒属性明细。',
      parameters: {
        name: { type: 'string', required: true, description: '包名，如 aml-analysis' },
        version: { type: 'string', required: true, description: '版本号，如 1.0.0' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
      },
      execute: toolExecute(
        (args: { name: string; version: string }) =>
          toolOut(summarizePackage(load(args.name, args.version), 'dev')),
        [],
        (args) => redlines(args),
      ),
    }))
  } else {
    reg('run', () => defineTool({
      name: 'get_package',
      description: '查看一个业务本体包的摘要：元信息、各层计数、场景 ID 清单。只读，不倾倒属性明细。',
      parameters: {
        name: { type: 'string', required: true, description: '包名，如 aml-analysis' },
        version: { type: 'string', required: true, description: '版本号，如 1.0.0' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
      },
      execute: toolExecute(
        (args: { name: string; version: string }) =>
          toolOut(summarizePackage(load(args.name, args.version), 'run')),
        [],
        (args) => redlines(args),
      ),
    }))
  }

  if (detail) {
    reg('dev', () => defineTool({
      name: 'get_rule',
      description:
        '查看规则口径（O2 打分/排除规则的权重、表达式、阈值、证据模板）。不带 ruleId 返回全量口径清单。只读。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
        ruleId: { type: 'string', description: '规则 ID，如 RULE-AML-SCORE-FANOUT；缺省返回全部' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
      },
      execute: toolExecute(
        (args: { name: string; version: string; ruleId?: string }) =>
          toolOut(ruleDossier(load(args.name, args.version), args.ruleId)),
        [],
        (args) => redlines(args),
      ),
    }))
  } else {
    reg('run', () => defineTool({
      name: 'get_rule',
      description: '查看规则清单摘要（规则 ID、名称、类型）。判定口径（权重/表达式/阈值等）不在本工具面。只读。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
        ruleId: { type: 'string', description: '规则 ID，如 RULE-AML-SCORE-FANOUT；缺省返回全部' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
      },
      execute: toolExecute(
        (args: { name: string; version: string; ruleId?: string }) =>
          toolOut(ruleSummary(load(args.name, args.version), args.ruleId)),
        [],
        (args) => redlines(args),
      ),
    }))
  }

  if (detail) {
    reg('dev', () => defineTool({
      name: 'list_tool_contracts',
      description:
        '查看对象粒度收权清单（派生 tool-contracts）：每个对象/关系的 grantScope、idRule、可读入参/出参。'
        + '未出现在清单中的对象与属性不可读。只读。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
        objectId: { type: 'string', description: '按对象/关系 ID 过滤；须在收权清单内' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: { contracts: { type: 'array', required: true, items: { type: 'json' } } },
        },
        render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
      },
      execute: toolExecute(
        (args: { name: string; version: string; objectId?: string }) => {
          const contracts = readToolContracts(ws.versionDir(args.name, args.version))
          return toolOut({ contracts: pickContracts(contracts, args.objectId) })
        },
        [],
        (args) => redlines(args),
      ),
    }))
  } else {
    reg('run', () => defineTool({
      name: 'list_tool_contracts',
      description: '查看可引用对象 ID 清单（对象/关系 ID）。未出现在清单中的对象与属性不可读。只读。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
        objectId: { type: 'string', description: '按对象/关系 ID 过滤；须在收权清单内' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: { objectIds: { type: 'array', required: true, items: { type: 'json' } } },
        },
        render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
      },
      execute: toolExecute(
        (args: { name: string; version: string; objectId?: string }) => {
          const contracts = readToolContracts(ws.versionDir(args.name, args.version))
          return toolOut(contractSummary(pickContracts(contracts, args.objectId)))
        },
        [],
        (args) => redlines(args),
      ),
    }))
  }

  reg('run', () => defineTool({
      name: 'list_scenarios',
      description: '列出一个包的场景卡（目标、边界、输入、输出字段）。只读。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: { scenarios: { type: 'array', required: true, items: { type: 'json' } } },
        },
        render: (_args, value) => textBlock(renderScenarioList(value.scenarios)),
      },
      execute: toolExecute(
        (args: { name: string; version: string }) =>
          toolOut(scenarioCatalog(load(args.name, args.version))),
        [],
        (args) => redlines(args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'check_answerable',
      description:
        '答前可答性判定（吸收清单 P0-1；只读，不进 pipeline）：沿场景卡 inputs、规则 featureSources、'
        + 'O1 对象覆盖度算 coverage，回答「这个包/场景能不能回答这个问题」。coverage 低于阈值（缺省 1）'
        + '→ 返回缺口与建议动作（反问澄清/回查询补数/换场景）——请先向用户反问澄清或补数，再 run_scenario'
        + '（run_scenario 也可带 enforceAnswerability=true 把本判定作为准入闸）。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
        scenarioId: { type: 'string', required: true, description: '场景 ID，如 SCN-AML-FIND-CLUES' },
        datasetPath: {
          type: 'string',
          description: 'RuntimeDataset JSON 文件路径（可选；仅限平台进程工作目录内，围栏防穿越）',
        },
        dataset: {
          type: 'json',
          description: '内联 RuntimeDataset（可选）——给出时按实例覆盖度判定特征/对象面',
        },
        inputs: {
          type: 'json',
          description: '问题解析出的场景输入值（name→值，可选）：给出时校验必填输入齐备',
        },
        question: { type: 'string', description: '原始问题（只回显，不解析）' },
        threshold: { type: 'number', description: 'coverage 阈值（缺省 1 = 全覆盖才可答）' },
        entities: {
          type: 'array',
          description: '问题中的具名常量（可选，调用方抽取后传入，如仓库名/账号名）：数据里真有该值'
            + '（实例 ID 或属性值归一全等）也算覆盖（值级覆盖）——缺口会带最接近的候选供反问',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            scenarioId: { type: 'string', required: true },
            answerable: { type: 'boolean', required: true },
            report: { type: 'json', required: true },
          },
        },
        render: (args, value) =>
          // render 闸（P2.2 同口径）：拼接文本兜底重遮，短语重组不得出模型面
          textBlock(retreatRenderText(
            renderAnswerabilityText((value as unknown as { report: AnswerabilityReport }).report),
            redlines(args),
          )),
      },
      execute: toolExecute(
        (args: {
          name: string
          version: string
          scenarioId: string
          datasetPath?: string
          dataset?: unknown
          inputs?: unknown
          question?: string
          threshold?: number
          entities?: unknown
        }) => {
          // strict 态数据通道须带业务身份（与 wire checkAnswerable 同口径：仅 dataset 通道要求）
          const hasData = (typeof args.datasetPath === 'string' && args.datasetPath.length > 0)
            || (args.dataset !== undefined && args.dataset !== null)
          const report = answerabilityForTool(args, {
            ws,
            releases,
            ...(strict && hasData ? { identity: requireBusinessIdentity('read') } : {}),
          })
          // value 闸（禁语双面执行）：question/scenarioId 回显不得漏禁语出模型可见面
          return toolOut(enforceOutputPolicy(
            { scenarioId: report.scenarioId, answerable: report.answerable, report },
            redlines(args),
          ))
        },
        [],
        (args) => redlines(args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'run_scenario',
      description:
        '执行一个业务本体场景（规则引擎判定，认定出口只在人工）。数据输入二选一：datasetPath（JSON 文件，'
        + '仅限平台进程工作目录内，外部/会话工作区夹具用 dataset 内联）'
        + '或 dataset（内联 RuntimeDataset）。样例数据在 dsh-onto 源码检出目录的 examples/ 下'
        + '（aml-run.json / med-run.json / tax-run.json）——不在会话工作区、也不在平台进程工作目录，'
        + '相对 datasetPath 按平台进程工作目录解析会读不到；请先定位 dsh-onto 检出目录并读取文件内容，'
        + '再用 dataset 内联传入。'
        + '场景声明 prep 时，本次调用会先按声明扩图/投影/派生再打分（可选 seedIds 圈定种子；'
        + 'ad-hoc 扩图仍可用 expand_entity）。'
        + '返回候选风险分、命中规则 ID、证据链、待核实点、'
        + 'humanReviewRequired=true 与禁语扫描结果。'
        + '答前可答性先用 check_answerable 预检；enforceAnswerability=true 时本工具先过可答性准入闸'
        + '（coverage 不足 → NEEDS_CLARIFICATION，不进 pipeline）。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
        scenarioId: { type: 'string', required: true, description: '场景 ID，如 SCN-AML-FIND-CLUES' },
        datasetPath: {
          type: 'string',
          description: 'RuntimeDataset JSON 文件路径——仅限平台进程工作目录内的路径（围栏防穿越，越界拒绝）；'
            + '样例在 dsh-onto 检出目录 examples/ 下（非会话工作区），通常读不到，请读取文件内容后用 dataset 内联传入',
        },
        dataset: { type: 'json', description: '内联 RuntimeDataset（objects/relations/candidates）' },
        seedIds: {
          type: 'array',
          description: '可选种子实体 ID（非空 ≤32）：场景声明 prep.expand 时用于扩图圈定范围；'
            + '场景未声明 prep.expand 而传入 → INVALID_ARGS。开展场景时从会话提取种子后单次传入即可',
        },
        sourceId: {
          type: 'string',
          description: '正式取数通道（M1-B）：服务端登记数据源 id——由服务端连接器取数并生成来源快照；'
            + '与 dataset/datasetPath 互斥。未登记源拒绝（deny-by-default），不接受自称 provenance=connector',
        },
        query: {
          type: 'json',
          description: '正式取数查询条件（objectTypes/timeWindow/instanceIds）；sourceId 通道的查询面',
        },
        analysisMode: {
          type: 'string',
          enum: ['formal', 'explore'],
          description: '计算策略（缺省 explore）：formal=正式可信分析（缺源/超时效/取数不完整/必需特征缺依据 → '
            + 'dataStatus=insufficient 不可处置，待补数）；explore=探索分析（条件性分数，逐候选降级）。'
            + 'formal 仅是计算策略——模拟来源即使通过也不能调用真实业务动作',
        },
        refillsRunId: {
          type: 'string',
          description: '补数关联原运行 ID（issue #33 缺口1）：本次系对原运行 pendingChecks 缺数补数后的重算时传入'
            + '（pendingChecks[].refill.seedIds 可作 seedIds 预填）——新 run 与原 run 在台账层关联，'
            + '可用 compare_runs/show_run_diff 对照补数前后变化；须为真实 RunRecord，不存在即拒',
        },
        trialDraftIds: {
          type: 'array',
          description: '试算草案 ID（零概念上手环·可逆试错）：把选中草案临时带入规则面跑本次场景——'
            + '不写包、不改正式版、不绕签发；跑完用 compare_runs 与基线对照（命中增删/分数差异），'
            + '满意 apply_draft 采纳、不满意 reject_draft 丢弃（包零改动，随时可逆）。'
            + '草案 ID 来自 list_drafts/upload 后解析入队',
        },
        enforceAnswerability: {
          type: 'boolean',
          description: '答前可答性准入闸（吸收清单 P0-1）：true 时先过 checkAnswerable——coverage 低于阈值 → '
            + 'NEEDS_CLARIFICATION 不进 pipeline（请先反问澄清/补数）。缺省 false（现状行为不变）',
        },
        answerabilityEntities: {
          type: 'array',
          description: '准入闸实体轴（可选）：问题中的具名常量（调用方抽取，如仓库名/账号名）——值级覆盖'
            + '计入实体轴（数据里真有该值也算覆盖）；给出即启用准入闸（与 enforceAnswerability 等价 opt-in）',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            scenarioId: { type: 'string', required: true },
            runId: { type: 'string', required: true },
            startedAt: { type: 'string', required: true },
            candidates: { type: 'json', required: true },
            excluded: { type: 'json', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
            reviewGate: { type: 'json', required: true },
            ruleHitLog: { type: 'json', required: true },
            audit: { type: 'json', required: true },
          },
        },
        render: (args, value) => {
          const a = args as { name?: string; version?: string; analysisMode?: string; refillsRunId?: string; trialDraftIds?: unknown }
          const result = value as unknown as ScenarioRunResult
          const text = renderRunText(result, undefined, {
            ...(typeof a.name === 'string' && typeof a.version === 'string'
              ? { package: { name: a.name, version: a.version } }
              : {}),
            ...(typeof a.analysisMode === 'string' ? { analysisMode: a.analysisMode } : {}),
          })
          // chat-run-report：运行→打开报表动线（提示行同样过渲染闸）
          let hint = `\n查看交互报表：show_run_report(runId=${result.runId})`
          // 缺口1：补数关联原 run → 两轮对照动线（refillsRunId 已过台账校验）
          if (typeof a.refillsRunId === 'string' && a.refillsRunId !== '') {
            hint += `\n补数关联原运行 ${a.refillsRunId}：compare_runs(runIdA=${a.refillsRunId}, runIdB=${result.runId})`
          }
          // 零概念上手环（P2）：试算运行 → 对照/采纳/丢弃动线 + 试算差别提示上墙
          if (Array.isArray(a.trialDraftIds) && a.trialDraftIds.length > 0) {
            hint += `\n试算运行（草案临时带入，未写包）：compare_runs 对照基线后——满意 apply_draft 采纳，不满意 reject_draft 丢弃（随时可逆）`
            const notes = (value as { trialNotes?: unknown }).trialNotes
            if (Array.isArray(notes) && notes.length > 0) {
              hint += `\n试算提示：${notes.map((n) => String(n)).join('；')}`
            }
          }
          return textBlock(retreatRenderText(text + hint, recallPhrases(result.runId) ?? []))
        },
      },
      execute: toolExecute(
        async (
          args: {
            name: string
            version: string
            scenarioId: string
            datasetPath?: string
            dataset?: unknown
            seedIds?: unknown
            sourceId?: string
            query?: unknown
            analysisMode?: string
            refillsRunId?: string
            trialDraftIds?: unknown
            enforceAnswerability?: boolean
            answerabilityEntities?: unknown
          },
        ) => {
          // 入口策略（M1-B，Agent/wire/CLI 同一语义）：三通道互斥——
          // sourceId=正式取数（服务端连接器 + 来源快照）；datasetPath/dataset=探索通道（标注未核实）。
          const hasSource = typeof args.sourceId === 'string' && args.sourceId !== ''
          const hasPath = typeof args.datasetPath === 'string' && args.datasetPath.length > 0
          const hasInline = args.dataset !== undefined && args.dataset !== null
          if (hasSource && (hasPath || hasInline)) {
            throw new AgentToolError('INVALID_ARGS', 'sourceId（正式取数）与 dataset/datasetPath（探索通道）互斥，只能提供一个')
          }
          if (!hasSource && !hasPath && !hasInline) {
            throw new AgentToolError('INVALID_ARGS', '数据输入三选一：sourceId（正式取数）/ datasetPath / dataset')
          }
          // 零概念上手环（P2）：试算草案校验（ID 形制+归属本包；fail-loud 不静默漏试算）
          const trialDraftIds = validateTrialDraftIds(args.trialDraftIds)
          const analysisMode = args.analysisMode === 'formal' ? 'formal' : 'explore'
          const identity = strict ? requireBusinessIdentity('read') : undefined
          // 缺口1：补数关联原 run 先于运行校验（不存在/越权 fail-loud，不静默丢关联）
          const refillsRunId = validateRefillsRunId(ws.root, args.refillsRunId, identity ? { identity } : {})
          // 活动版绑定收进 loadToolPackage 单点（M4 整族统一）：load 内先认活动版再进派生门禁
          const pkg = load(args.name, args.version)
          let dataset: RuntimeDataset
          let dataBasis: DataBasisInput | undefined
          let mappingEvidence: MappingEvidenceInput | undefined
          if (hasSource) {
            // 正式通道：provenance 与 dataBasis 只由服务端产出（伪造来源拒绝面在 core 判定）
            const query = args.query === undefined || args.query === null ? {} : args.query
            if (!isRecord(query)) {
              throw new AgentToolError('INVALID_ARGS', 'query 必须是 JSON 对象（objectTypes/timeWindow/instanceIds）')
            }
            const dataQuery = {
                ...(Array.isArray(query.objectTypes) ? { objectTypes: query.objectTypes as string[] } : {}),
                ...(isRecord(query.timeWindow)
                  ? { timeWindow: { from: String(query.timeWindow.from ?? ''), to: String(query.timeWindow.to ?? '') } }
                  : {}),
                ...(Array.isArray(query.instanceIds) ? { instanceIds: query.instanceIds as string[] } : {}),
            }
            const fetched = await dataSources.fetch({
              sourceId: args.sourceId as string,
              query: identity ? scopeDataQuery(identity, dataQuery) : dataQuery,
              tenant: identity?.tenant ?? 'default',
              dataScope: identity?.dataScope,
              authorizeDataset: identity ? data => assertBusinessDataset(identity, pkg, data) : undefined,
              root: ws.root,
            })
            dataset = fetched.dataset
            dataBasis = fetched.dataBasis
            mappingEvidence = fetched.mappingEvidence
          } else {
            dataset = loadDatasetFromArgs(args as { datasetPath?: string; dataset?: unknown })
          }
          const seedIds = validateRunSeedIds(args.seedIds)
          const versionDir = ws.versionDir(args.name, args.version)
          const scenario = pkg.scenarios.find((s) => s.id === args.scenarioId)
          if (seedIds !== undefined && !scenario?.prep?.expand) {
            throw new AgentToolError(
              'INVALID_ARGS',
              `场景 ${args.scenarioId} 未声明 prep.expand，无法应用 seedIds`,
            )
          }
          const contracts = readToolContracts(versionDir)
          // M1-C 六元组：取数（read）+ 候选外关系/行为读取（related-read）在收权/执行之前收口
          gateDatasetAccess(pkg, dataset, analysisMode)
          if (identity) assertBusinessDataset(identity, pkg, dataset)
          assertDatasetGranted(dataset, contracts)
          // 试算沙箱（P2）：草案 → 内存规则配置（trialRuleConfigFromDrafts 零 IO，不写包不绕签发）
          const trialPlan = trialDraftIds === undefined
            ? undefined
            : trialRuleConfigFromDrafts(
                pkg,
                args.scenarioId,
                trialDraftIds.map((id) => {
                  const c = knowledge.getCandidate(id)
                  // KnowledgeStore.packageId 归一为包名（normalizePackageId 去版本段）——按名归属判定
                  if (c.packageId !== args.name) {
                    throw new AgentToolError('INVALID_ARGS', `草案 ${id} 不属于 ${args.name}`)
                  }
                  return c
                }),
              )
          // 答前可答性准入闸：enforceAnswerability 或实体轴任一给出即启用（opt-in，缺省现状不变）
          const answerabilityEntities = validateEntities(args.answerabilityEntities)
          const result = runScenario(versionDir, args.scenarioId, dataset, {
            ...(seedIds !== undefined ? { seedIds } : {}),
            analysisMode,
            ...(dataBasis !== undefined ? { dataBasis } : {}),
            ...(trialPlan !== undefined ? { ruleConfig: trialPlan.ruleConfig } : {}),
            ...answerabilityGate(args.enforceAnswerability, answerabilityEntities),
          })
          assertRunContract(result)
          // 短语清单双源一次取定（命中 ∪ 场景红线），经注册表带给 render 闸（P2.2）。
          const phrases = collectPhrases(result, scenario?.outputContract.forbiddenPhrases ?? [])
          // 运行留痕（S2.1/S2.4）：effective 进 datasetDigest，原输入只留 inputDigest。
          const effective = result.effectiveDataset ?? dataset
          const rec = buildRunRecord({
            package: { name: pkg.meta.name, version: pkg.meta.version },
            dataset: effective,
            inputDataset: dataset,
            result,
            redlines: phrases,
            versionDir,
            accessBinding: identity && runAccessBinding(identity),
            // P0-2：实际生效的分析模式随 RunRecord 落库（可处置门/模式门判据）
            analysisMode,
            ...(refillsRunId !== undefined ? { refillsRunId } : {}),
            ...(mappingEvidence !== undefined ? { mappingEvidence } : {}),
            ...(trialDraftIds !== undefined ? { trial: { draftIds: trialDraftIds } } : {}),
          })
          saveRunRecord(ws.root, rec)
          // S5.4.2 运行回写：经验初稿随 RunRecord 落盘（outcome 机械映射，人审回填可改判）。
          // 学习层不否决运行交付；缺卡由复核桥接 recordReviewDecision 补建自愈。
          // 纯 fire-and-forget（出口是运行结果契约，无独立回执位）：写回失败不改判本次交付，
          // 事实留在 experiences/ 缺卡状态——复核面 recordReviewDecision/annotateExperience 自愈补建。
          try {
            saveExperienceNote(ws.root, experienceFromRun(rec, pkg))
          } catch (e) {
            // 学习层旁路：RunRecord 已保存，缺卡由复核桥接补建——失败显式留痕（runId + 原因），不静默吞
            console.warn(
              `warn: run ${rec.runId} saved, experience draft not written (${e instanceof Error ? e.message : String(e)}) — it will be created on review backfill`,
            )
          }
          rememberPhrases(result.runId, phrases)
          // 试算差别提示随结果上墙（评审 gap-1/2/3：非规则空转/越界 update/试算≠采纳显式出）
          const trialNotes = trialPlan !== undefined && trialPlan.warnings.length > 0
            ? trialPlan.warnings
            : undefined
          return toolOut(enforceOutputPolicy(
            trialNotes === undefined ? result : { ...result, trialNotes },
            phrases,
          ))
        },
        [],
        (args) => redlines(args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'compare_runs',
      description:
        '对比两轮场景运行记录（命中规则增删、风险分 delta、待核实变化、排除变化）。' +
        '跨版本/跨场景均可比；结果供人审参考，humanReviewRequired 恒为 true。只读。',
      parameters: {
        runIdA: { type: 'string', required: true, description: '基准运行 ID（如 run-abc12345）' },
        runIdB: { type: 'string', required: true, description: '对比运行 ID（如 run-def67890）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            runIdA: { type: 'string', required: true },
            runIdB: { type: 'string', required: true },
            scenarioA: { type: 'string', required: true },
            scenarioB: { type: 'string', required: true },
            packageA: { type: 'json', required: true },
            packageB: { type: 'json', required: true },
            sameDataset: { type: 'boolean', required: true },
            candidates: { type: 'json', required: true },
            excludedAdded: { type: 'json', required: true },
            excludedRemoved: { type: 'json', required: true },
            auditPassedA: { type: 'boolean', required: true },
            auditPassedB: { type: 'boolean', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (args, value) => {
          // 双 run 红线并集（show_run_diff 卡面同口径）：防跨段重组外泄
          const d = value as unknown as RunDiff
          const phrases = [
            ...new Set([
              ...redlinesForRuns(ws, args),
              ...(recallPhrases(d.runIdA) ?? []),
              ...(recallPhrases(d.runIdB) ?? []),
            ]),
          ]
          return textBlock(renderRunDiffText(d, phrases))
        },
      },
      execute: toolExecute(
        (args: { runIdA: string; runIdB: string }) => {
          // M1-C 六元组：运行历史（history）——身份/角色面（target=null 不查实例面，authorize 同口径）
          requireBizAuth('history', null, { typeExists: () => true, instanceExists: () => true })
          const a = loadRunRecord(ws.root, args.runIdA)
          const b = loadRunRecord(ws.root, args.runIdB)
          if (strict) {
            const identity = requireBusinessIdentity('history')
            assertBusinessRun(identity, a)
            assertBusinessRun(identity, b)
            // P1-4 缺口4 跨案须多案授权：对比触及多包（case=包名）→ authorizedCases 逐案授权
            assertCrossCaseAccess(identity, [a.package.name, b.package.name])
          }
          const diff = compareRunRecords(a, b, listEvalLedger(ws.root))
          assertDiffContract(diff)
          const phrases = [...new Set([...a.redlines, ...b.redlines].filter((p) => p !== ''))]
          return toolOut(enforceOutputPolicy(diff, phrases))
        },
        [],
        (args) => redlinesForRuns(ws, args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'run_scenarios',
      description:
        '批量运行包内场景（同一份数据多场景视角；scenarioIds 缺省为包内全部场景，上限 32）。'
        + '可选 seedIds 同组作用于批次内声明了 prep.expand 的场景；未声明的场景该项落 error。'
        + '单项失败不中断批次；完整结果落运行记录（run-xxxxxxxx），可跟 compare_runs / export_audit。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '包版本' },
        scenarioIds: {
          type: 'array',
          description: '场景 ID 列表；缺省为包内全部场景',
        },
        datasetPath: {
          type: 'string',
          description: '数据集 JSON 文件路径（与 dataset 二选一；仅限平台进程工作目录内的路径，外部夹具请用 dataset 内联）。'
            + '样例在 dsh-onto 检出目录 examples/ 下（非会话工作区），通常读不到，请读取文件内容后用 dataset 内联传入',
        },
        dataset: {
          type: 'json',
          description: '内联 RuntimeDataset（与 datasetPath 二选一）',
        },
        seedIds: {
          type: 'array',
          description: '可选种子实体 ID（非空 ≤32）：作用于批次内声明了 prep.expand 的场景',
        },
        enforceAnswerability: {
          type: 'boolean',
          description: '答前可答性准入闸（吸收清单 P0-1）：true 时逐场景先过 checkAnswerable——'
            + 'coverage 不足的场景该项落 NEEDS_CLARIFICATION 错误（不进 pipeline），不中断批次。缺省 false',
        },
        answerabilityEntities: {
          type: 'array',
          description: '准入闸实体轴（可选）：问题中的具名常量（调用方抽取）——值级覆盖计入实体轴；'
            + '给出即启用准入闸（与 enforceAnswerability 等价 opt-in），批次内逐场景同口径',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            results: { type: 'json', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (args, value) =>
          textBlock(renderBatchText(value as unknown as BatchRunOutput, redlinesForArgs(ws, args))),
      },
      execute: toolExecute(
        (args: {
          name: string
          version: string
          scenarioIds?: unknown
          datasetPath?: string
          dataset?: unknown
          seedIds?: unknown
          enforceAnswerability?: boolean
          answerabilityEntities?: unknown
        }) => {
          const dataset = loadDatasetFromArgs(args)
          const seedIds = validateRunSeedIds(args.seedIds)
          const pkg = load(args.name, args.version)
          const versionDir = ws.versionDir(args.name, args.version)
          const contracts = readToolContracts(versionDir)
          // M1-C 六元组：批量取数同口径（read + related-read；批量面仅 explore）
          gateDatasetAccess(pkg, dataset, 'explore')
          const identity = strict ? requireBusinessIdentity('read') : undefined
          if (identity) assertBusinessDataset(identity, pkg, dataset)
          assertDatasetGranted(dataset, contracts)
          const ids = resolveBatchIds(args.scenarioIds, pkg)
          // 答前可答性准入闸：enforceAnswerability 或实体轴任一给出即启用（opt-in，缺省现状不变）
          const answerabilityEntities = validateEntities(args.answerabilityEntities)
          const out = runScenarioBatch({ ws, pkg, versionDir, dataset, ids, seedIds,
            accessBinding: identity && runAccessBinding(identity),
            ...answerabilityGate(args.enforceAnswerability, answerabilityEntities) })
          assertBatchContract(out)
          // 出口遮蔽基准：包内全部场景红线（覆盖假场景 ID 回显撞红线形态）。
          return toolOut(enforceOutputPolicy(out, phrasesOfPkg(pkg)))
        },
        [],
        (args) => redlines(args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'browse_objects',
      description:
        '实体实例分页浏览（只读数据准备，不打分；打分用 run_scenario）。按类型过滤 + offset/limit 分页'
        + '（limit ≤200 默认 50），返回类型计数与本页对象 ID/类型摘要（零 attrs 明细——详情经 expand_entity'
        + ' 扩图或 run_scenario 取数）。数据输入二选一：sourceId（正式取数，服务端连接器）'
        + '或 dataset/datasetPath（探索通道）。pendingChecks[].refill 的 sourceTypes/seedIds 可作'
        + ' typeFilter/查询回指（补数回查询）。',
      parameters: {
        name: { type: 'string', required: true, description: '包名（收权清单按包核对）' },
        version: { type: 'string', required: true, description: '版本号' },
        datasetPath: {
          type: 'string',
          description: 'RuntimeDataset JSON 文件路径（探索通道；仅限平台进程工作目录内，围栏防穿越）',
        },
        dataset: { type: 'json', description: '内联 RuntimeDataset（探索通道）' },
        sourceId: {
          type: 'string',
          description: '正式取数通道（M1-B）：服务端登记数据源 id；与 dataset/datasetPath 互斥',
        },
        query: {
          type: 'json',
          description: '正式取数查询条件（objectTypes/timeWindow/instanceIds）；sourceId 通道的查询面',
        },
        typeFilter: { type: 'string', description: '按对象类型过滤（缺省 = 全部类型）' },
        offset: { type: 'number', description: '分页偏移（默认 0）' },
        limit: { type: 'number', description: '分页大小（默认 50，硬上限 200）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            objects: { type: 'array', required: true },
            types: { type: 'array', required: true },
            total: { type: 'number', required: true },
            offset: { type: 'number', required: true },
            limit: { type: 'number', required: true },
          },
        },
        render: (args, value) => textBlock(renderBrowseText(value as unknown as BrowseObjectsResult, redlines(args))),
      },
      execute: toolExecute(
        async (args: BrowseObjectsArgs) => {
          // 入口策略（M1-B，与 run_scenario 同口径）：sourceId 与 dataset/datasetPath 互斥
          const hasSource = typeof args.sourceId === 'string' && args.sourceId !== ''
          const hasPath = typeof args.datasetPath === 'string' && args.datasetPath.length > 0
          const hasInline = args.dataset !== undefined && args.dataset !== null
          if (hasSource && (hasPath || hasInline)) {
            throw new AgentToolError('INVALID_ARGS', 'sourceId（正式取数）与 dataset/datasetPath（探索通道）互斥，只能提供一个')
          }
          if (!hasSource && !hasPath && !hasInline) {
            throw new AgentToolError('INVALID_ARGS', '数据输入二选一：sourceId（正式取数）/ datasetPath / dataset')
          }
          const identity = strict ? requireBusinessIdentity('read') : undefined
          const pkg = load(args.name, args.version)
          let dataset: RuntimeDataset
          if (hasSource) {
            const query = args.query === undefined || args.query === null ? {} : args.query
            if (!isRecord(query)) {
              throw new AgentToolError('INVALID_ARGS', 'query 必须是 JSON 对象（objectTypes/timeWindow/instanceIds）')
            }
            const dataQuery = {
              ...(Array.isArray(query['objectTypes']) ? { objectTypes: query['objectTypes'] as string[] } : {}),
              ...(isRecord(query['timeWindow'])
                ? { timeWindow: { from: String(query['timeWindow']['from'] ?? ''), to: String(query['timeWindow']['to'] ?? '') } }
                : {}),
              ...(Array.isArray(query['instanceIds']) ? { instanceIds: query['instanceIds'] as string[] } : {}),
            }
            const fetched = await dataSources.fetch({
              sourceId: args.sourceId as string,
              query: identity ? scopeDataQuery(identity, dataQuery) : dataQuery,
              tenant: identity?.tenant ?? 'default',
              dataScope: identity?.dataScope,
              authorizeDataset: identity ? data => assertBusinessDataset(identity, pkg, data) : undefined,
              root: ws.root,
            })
            dataset = fetched.dataset
          } else {
            dataset = loadDatasetFromArgs(args as { datasetPath?: string; dataset?: unknown })
          }
          // 收权口径同 wire browseObjects：strict 身份面 + 对象收权清单（deny-by-default）
          // M1-C 六元组：取数逐对象 read + 候选外关系/行为 related-read（与 run_scenario 同口径）——
          // 非 strict 但已配 identityProvider 时同样强制，堵住经 browse 绕过 businessPolicy 探测对象
          gateDatasetAccess(pkg, dataset, hasSource ? 'formal' : 'explore')
          if (identity) assertBusinessDataset(identity, pkg, dataset)
          assertDatasetGranted(dataset, readToolContracts(ws.versionDir(args.name, args.version)))
          const page = browseDatasetPage(dataset, {
            ...(args.typeFilter !== undefined ? { typeFilter: args.typeFilter } : {}),
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          })
          const out: BrowseObjectsResult = {
            objects: page.objects.map((o) => ({ id: o.id, type: o.type })),
            types: page.types,
            total: page.total,
            offset: page.offset,
            limit: page.limit,
          }
          return toolOut(enforceOutputPolicy(out, redlines(args)))
        },
        [],
        (args) => redlines(args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'expand_entity',
      description:
        '沿实例图关系从种子实体 BFS 扩出邻域子 dataset（数据准备，不打分；打分用 run_scenario）。'
        + 'hops 默认 1、硬上限 3；direction 默认 both（out|in|both 可收敛单向）；relationTypes 可只沿指定类型行走。'
        + '种子须存在于 dataset（非空 ≤32）；truncated=true 表示触及跳数上限仍有外沿。'
        + '回执为邻域摘要（统计 + 种子/对象 ID 清单，不含 attrs 明细与边/候选清单）：'
        + '子 dataset = 按对象清单过滤你的输入 dataset（对象命中、边两端命中、候选/行为引用命中即保留）后交 run_scenario。',
      parameters: {
        name: { type: 'string', required: true, description: '包名（收权清单按包核对）' },
        version: { type: 'string', required: true, description: '版本号' },
        seedIds: {
          type: 'array',
          required: true,
          description: '种子实体 ID 列表（非空、≤32，元素须存在于 dataset.objects）',
        },
        hops: { type: 'number', description: '最大跳数 0..3（默认 1；超界 INVALID_ARGS）' },
        relationTypes: { type: 'array', description: '只沿这些关系类型扩展；缺省 = 数据集内全部类型' },
        direction: { type: 'string', description: '扩展方向 out | in | both（默认 both）' },
        datasetPath: {
          type: 'string',
          description: 'RuntimeDataset JSON 文件路径（与 dataset 二选一；仅限平台进程工作目录内，围栏防穿越）',
        },
        dataset: { type: 'json', description: '内联 RuntimeDataset（与 datasetPath 二选一）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            dataset: { type: 'json', required: true },
            seedIds: { type: 'array', required: true },
            missingSeedIds: { type: 'array', required: true },
            truncated: { type: 'boolean', required: true },
            stats: { type: 'json', required: true },
          },
        },
        render: (args, value) => textBlock(renderExpandText(value as unknown as ExpandResult, redlines(args))),
      },
      execute: toolExecute(
        (args: ExpandEntityArgs) => {
          // M1-C 六元组：扩图（expand）——种子逐实例授权（包对象表 + 数据面实例；explore 读面口径）
          const dataset = loadDatasetFromArgs(args as { datasetPath?: string; dataset?: unknown })
          const pkg = load(args.name, args.version)
          const types = new Set(pkg.objects.map((o) => o.id))
          const byId = new Map(dataset.objects.map((o) => [o.id, o]))
          const plane = new Set(dataset.objects.map((o) => `${o.type}:${o.id}`))
          for (const seed of ((args.seedIds ?? []) as unknown as string[])) {
            const o = byId.get(String(seed))
            requireBizAuth(
              'expand',
              { type: o?.type ?? '', instance: String(seed) },
              { typeExists: (t) => types.has(t), instanceExists: (t, i) => plane.has(`${t}:${i}`) },
              { analysisMode: 'explore' },
            )
          }
          const result = executeExpandEntity(args, { ws, releases })
          // P1-4 缺口3 模型可见域裁剪：种子已授权但邻居未必——扩出的邻域进上下文前按授权域
          // 扣留（越权实体及触碰已知越权端点的边整条不进；悬空引用 ≠ 越权不扣留），
          // withheld 计数随结果上墙（不静默缩小，计数恒等于越权扣留）。
          const identity = businessPolicy.resolveIdentity()
          const clipped = clipDatasetForScope(identity, result.dataset)
          const value = {
            ...result,
            dataset: clipped.dataset,
            // stats 随裁剪重算（与返回 dataset 自洽；原产出 = stats + withheld 可对账）
            stats: {
              ...result.stats,
              objects: clipped.dataset.objects.length,
              relations: clipped.dataset.relations.length,
              candidates: clipped.dataset.candidates.length,
            },
            ...(identity === null ? {} : { withheld: clipped.withheld }),
          }
          return toolOut(enforceOutputPolicy(value, redlines(args)))
        },
        [],
        (args) => redlines(args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'project_features',
      description:
        '按包 featureSources 把对象 attrs 投影进候选 features，并按 recipes 派生 since/count/sum/ratio 特征'
        + '（数据准备，不打分；ad-hoc 探索用此链路——正式开展场景请用 run_scenario(seedIds) 单次调用，'
        + '由场景 prep 声明驱动）。'
        + '事实优先：对象 attrs/派生配方值覆盖调用方同名预置特征（冲突记入 overrides 留痕）；'
        + '派生配方以计算值写入（配方即显式意图）。'
        + 'since 与带窗 sum 的 now 缺省取当前时刻，显式传 now 可保证回放逐字节一致。'
        + '投影后 COND_FEATURE_UNDECLARED 与排除特征缺口自然收敛。',
      parameters: {
        name: { type: 'string', required: true, description: '包名（featureSources 来源 + 收权清单）' },
        version: { type: 'string', required: true, description: '版本号' },
        recipes: {
          type: 'array',
          description:
            '派生配方列表（≤32）：{name, kind: since|count|sum|ratio, …}；since 带 attr+now，'
            + 'count/sum 只准 source: behaviors（统计挂行为事件，relation 不作流水账统计）与可选 filter；'
            + 'sum 另带 attr（事件数值属性）与可选 windowHours/timeField（timeField 仅带窗时生效，缺省 occurredAt），'
            + 'ratio 带 num/den/minDen。缺省不派生',
        },
        datasetPath: {
          type: 'string',
          description: 'RuntimeDataset JSON 文件路径（与 dataset 二选一；仅限平台进程工作目录内）',
        },
        dataset: { type: 'json', description: '内联 RuntimeDataset（与 datasetPath 二选一）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            dataset: { type: 'json', required: true },
            projected: { type: 'array', required: true },
            derived: { type: 'array', required: true },
            overrides: { type: 'array', required: true },
            stats: { type: 'json', required: true },
          },
        },
        render: (args, value) => textBlock(renderProjectText(value as unknown as ProjectFeaturesResult, redlines(args))),
      },
      execute: toolExecute(
        (args: ProjectFeaturesArgs) => {
          const result = executeProjectFeatures(args, { ws, releases })
          return toolOut(enforceOutputPolicy(result, redlines(args)))
        },
        [],
        (args) => redlines(args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'export_audit',
      description:
        '导出一轮运行的审计包（run 归档 + 报表投影 + 治理链 + 包清单：ruleHitLog、审计项、证据链、' +
        '人审认定、指纹、映射校验回执）到工作区 runs/exports/ 供人审留痕与对外复核。' +
        '部署配置了签名密钥时自动带平台签名（signed=true，附验签块）。' +
        '返回摘要与 workspace 相对 locator；重复导出覆盖幂等。只读数据 + 固定导出目录。',
      parameters: {
        runId: { type: 'string', required: true, description: '运行 ID（如 run-abc12345）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            exported: { type: 'boolean', required: true, const: true },
            runId: { type: 'string', required: true },
            locator: { type: 'string', required: true },
            manifestLocator: { type: 'string', required: true },
            reportLocator: { type: 'string', required: true },
            chainLocator: { type: 'string' },
            signatureLocator: { type: 'string' },
            signed: { type: 'boolean', required: true },
            auditPassed: { type: 'boolean', required: true },
            candidateCount: { type: 'number', required: true },
            hitRuleCount: { type: 'number', required: true },
            excludedCount: { type: 'number', required: true },
            forbiddenPhraseHitCount: { type: 'number', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (args, value) =>
          textBlock(renderExportText(value as unknown as ExportRunSummary, redlinesForRuns(ws, args))),
      },
      execute: toolExecute(
        (args: { runId: string }) => {
          // M1-C 六元组：导出（export）——身份/角色面（target=null 不查实例面）
          requireBizAuth('export', null, { typeExists: () => true, instanceExists: () => true })
          if (strict) assertBusinessRun(requireBusinessIdentity('export'), loadRunRecord(ws.root, args.runId))
          // 固定导出目录（S2.4）：不接受调用方路径，无路径面可攻击。
          // 审计包（P1a）：与 wire exportAudit 同一编排（含治理链），两出口同构。
          const exported = exportRunAuditPackage(ws.root, args.runId)
          const summary = exportSummaryOf(exported)
          return toolOut(enforceOutputPolicy(summary, exported.archive.redlines))
        },
        [],
        (args) => redlinesForRuns(ws, args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'judge_golden',
      description:
        '金标判定（数字链路，机械判定不作认定）：按带外金标期望判定一轮运行产出——'
        + 'exists/not_exists/same_record 三判定词；查证所需数据缺口 = 缺数非错答（cannot_answer，不记错答）。'
        + '金标读取即审计（golden-access 留痕）、判定逐条落评测台账（goldenSha256 锚定判的是哪一版金标）；'
        + '同金标同版本已判定则幂等跳过（skipped=already-judged，不灌水 accuracy）。'
        + '读取审计署名取宿主用户 id（不收工具参数自称）。判定不作认定：humanReviewRequired 恒 true，复核照走人工。',
      parameters: {
        runId: { type: 'string', required: true, description: '运行 ID（如 run-abc12345）' },
        goldenId: { type: 'string', required: true, description: '金标 ID（工作区 evals/golden/ 下）' },
        purpose: { type: 'string', description: '读取审计用途备注（可选）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            runId: { type: 'string', required: true },
            goldenId: { type: 'string', required: true },
            goldenSha256: { type: 'string', required: true },
            verdict: { type: 'string', required: true },
            satisfied: { type: 'json' },
            expectation: { type: 'string', required: true },
            reason: { type: 'string', required: true },
            skipped: { type: 'string' },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (args, value) =>
          textBlock(renderJudgeGoldenText(value as Parameters<typeof renderJudgeGoldenText>[0], redlinesForRuns(ws, args))),
      },
      execute: toolExecute(
        (args: { runId: string; goldenId: string; purpose?: string }) => {
          // M1-C 六元组：运行历史（history）——身份/角色面（target=null 不查实例面）
          requireBizAuth('history', null, { typeExists: () => true, instanceExists: () => true })
          const runRec = loadRunRecord(ws.root, args.runId)
          if (strict) assertBusinessRun(requireBusinessIdentity('history'), runRec)
          // 读取审计署名 = 宿主用户 id（身份不来自工具参数；缺身份 fail-closed）
          const by = requireAuditHostId()
          // 编排幂等（同 wire/CLI 口径）：同 runId+goldenId 且金标同版本（指纹一致）→ 跳过不灌水
          const sha = goldenDigest(ws.root, args.goldenId)
          const prior = listEvalLedger(ws.root).filter(
            (e): e is EvalJudgmentEntry =>
              e.kind === 'judgment' && e.runId === args.runId && e.goldenId === args.goldenId,
          )
          if (sha !== undefined) {
            const hit = prior.filter((e) => e.goldenSha256 === sha).pop()
            if (hit !== undefined) {
              return toolOut(enforceOutputPolicy({
                runId: args.runId,
                goldenId: args.goldenId,
                goldenSha256: sha,
                verdict: hit.result.verdict,
                ...(typeof hit.result.satisfied === 'boolean' ? { satisfied: hit.result.satisfied } : {}),
                expectation: hit.result.expectation,
                reason: hit.result.reason,
                skipped: 'already-judged（同金标同版本已判定）',
                humanReviewRequired: true,
              }, runRec.redlines))
            }
          }
          // judgeRun：readGolden 读取即审计 → judgeAnswer（缺数非错答）→ 台账留痕
          const out = judgeRun(ws.root, {
            runId: args.runId,
            goldenId: args.goldenId,
            by,
            ...(args.purpose === undefined ? {} : { purpose: args.purpose }),
          })
          return toolOut(enforceOutputPolicy({
            runId: args.runId,
            goldenId: args.goldenId,
            goldenSha256: out.entry.goldenSha256,
            verdict: out.result.verdict,
            ...(typeof out.result.satisfied === 'boolean' ? { satisfied: out.result.satisfied } : {}),
            expectation: out.result.expectation,
            reason: out.result.reason,
            humanReviewRequired: true,
          }, runRec.redlines))
        },
        [],
        (args) => redlinesForRuns(ws, args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'report_eval_metrics',
      description:
        '评测报点（数字链路自报）：把一轮运行的评测指标（steps/promptTokens/cachedTokens/completionTokens）'
        + '与评测元数据（model/environment/datasetSha256/evaluatorVersion）落评测台账（append-only，at 系统生成）。'
        + 'run 须真实存在（悬空 runId 拒收）；指标/元数据逐项形制校验（非负有限数、非空字符串，白名单外字段拒收）。'
        + 'token 口径 (prompt − cached) + completion。自报指标供消融表/对比面评测槽聚合；判定不作认定。',
      parameters: {
        runId: { type: 'string', required: true, description: '运行 ID（如 run-abc12345）' },
        metrics: {
          type: 'json',
          required: true,
          description: '评测指标对象：steps/promptTokens/cachedTokens/completionTokens 至少一项（非负有限数）',
        },
        meta: {
          type: 'json',
          description: '评测元数据（可选）：model/environment/datasetSha256/evaluatorVersion（均非空字符串）',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            reported: { type: 'boolean', required: true, const: true },
            runId: { type: 'string', required: true },
            at: { type: 'string', required: true },
            metrics: { type: 'json', required: true },
            effectiveTokens: { type: 'number' },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (args, value) =>
          textBlock(renderEvalMetricsText(value as Parameters<typeof renderEvalMetricsText>[0], redlinesForRuns(ws, args))),
      },
      execute: toolExecute(
        (args: { runId: string; metrics: unknown; meta?: unknown }) => {
          // M1-C 六元组：运行历史（history）——身份/角色面（target=null 不查实例面）
          requireBizAuth('history', null, { typeExists: () => true, instanceExists: () => true })
          const runRec = loadRunRecord(ws.root, args.runId)
          if (strict) assertBusinessRun(requireBusinessIdentity('history'), runRec)
          // 白名单形制收口（M1-C 同口径）：表外字段一律拒收（不透传任意键）；数值校验在 core 双端
          if (!isRecord(args.metrics)) {
            throw new AgentToolError('INVALID_ARGS', 'metrics 须为对象（steps/promptTokens/cachedTokens/completionTokens 至少一项）')
          }
          const metrics: EvalMetrics = {}
          for (const k of ['steps', 'promptTokens', 'cachedTokens', 'completionTokens'] as const) {
            const v = args.metrics[k]
            if (v !== undefined) metrics[k] = v as number
          }
          const unknownMetrics = Object.keys(args.metrics).filter(
            (k) => !['steps', 'promptTokens', 'cachedTokens', 'completionTokens'].includes(k),
          )
          if (unknownMetrics.length > 0) {
            throw new AgentToolError('INVALID_ARGS', `metrics.${unknownMetrics.join('、')} 不在评测指标白名单`)
          }
          let meta: EvalMeta | undefined
          if (args.meta !== undefined) {
            if (!isRecord(args.meta)) {
              throw new AgentToolError('INVALID_ARGS', 'meta 须为对象（model/environment/datasetSha256/evaluatorVersion）')
            }
            const allowed = ['model', 'environment', 'datasetSha256', 'evaluatorVersion']
            const unknownMeta = Object.keys(args.meta).filter((k) => !allowed.includes(k))
            if (unknownMeta.length > 0) {
              throw new AgentToolError('INVALID_ARGS', `meta.${unknownMeta.join('、')} 不在评测元数据白名单`)
            }
            meta = {}
            for (const [k, v] of Object.entries(args.meta)) {
              if (v === undefined) continue
              if (typeof v !== 'string' || v === '') {
                throw new AgentToolError('INVALID_ARGS', `meta.${k} 须为非空字符串`)
              }
              meta[k as keyof EvalMeta] = v
            }
          }
          // core reportEvalMetrics：run 须真实存在 + 指标至少一项 + 非负有限数 + at 系统生成。
          // 出处强制 self-reported（防虚报对账）：agent 只能自报，实测来源仅评测编排
          // （eval-collect 转写采集标 measured）；合并侧自报压不掉实测值。
          const entry = reportEvalMetrics(ws.root, args.runId, metrics, meta, { source: 'self-reported' })
          const eff = effectiveTokens(entry.metrics)
          return toolOut(enforceOutputPolicy({
            reported: true,
            runId: args.runId,
            at: entry.at,
            metrics: entry.metrics,
            ...(eff !== null ? { effectiveTokens: eff } : {}),
            humanReviewRequired: true,
          }, runRec.redlines))
        },
        [],
        (args) => redlinesForRuns(ws, args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'recall_experience',
      description:
        '按任务结构签名召回相似历史经验（结构检索，非关键词匹配）。只读。'
        + '命中理由含字段级 signature 新旧对照（scenarioId/ruleRefs/skillRefs/dataBand 等源→新），不止 Jaccard 数字。'
        + '命中含 reviewFocus（下轮复核提示，人审面沉淀的结构位条目）。'
        + 'top-1 走差异修正双路（LLM 腿可注入/启发式回落）与人工闸：unknown 非空或置信度<0.75 → advice 明确转人工'
        + '（附 engine/confidence 结构位）；digest 同构短路直接可参考复用。'
        + '冷启动（无相似经验）或低置信度时不得硬迁移——'
        + '结果仅含结构位（runId/score/outcome/签名字段/reviewFocus/修正回执）与转人工提示，不含自由流程描述。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
        scenarioId: { type: 'string', required: true, description: '场景 ID，如 SCN-AML-FIND-CLUES' },
        dataset: {
          type: 'json',
          description: '内联 RuntimeDataset（用于结构签名的规模档；缺省按空集=S 档）。'
            + '规模档只看 candidates 数量（S<50/M<500/L≥500）——用户提到数据量时按其数量构造 candidates 数组即可'
            + '（元素可为占位对象，objects/relations 可为空数组）',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            coldStart: { type: 'boolean', required: true },
            hits: { type: 'array', required: true, items: { type: 'json' } },
            advice: { type: 'string', required: true },
            revision: { type: 'json' },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (args, value) => textBlock(renderRecallText(value as never, redlines(args))),
      },
      execute: toolExecute(
        async (args: { name: string; version: string; scenarioId: string; dataset?: unknown }) => {
          const pkg = load(args.name, args.version)
          const raw = (args.dataset ?? {}) as Partial<RuntimeDataset>
          const dataset: RuntimeDataset = {
            objects: Array.isArray(raw.objects) ? raw.objects : [],
            relations: Array.isArray(raw.relations) ? raw.relations : [],
            behaviors: Array.isArray(raw.behaviors) ? raw.behaviors : undefined,
            candidates: Array.isArray(raw.candidates) ? raw.candidates : [],
          }
          const signature = buildTaskSignature({
            pkg,
            scenarioId: args.scenarioId,
            datasetSummary: {
              objects: dataset.objects.length,
              relations: dataset.relations.length,
              behaviors: dataset.behaviors?.length ?? 0,
              candidates: dataset.candidates.length,
            },
          })
          const result = retrieveSimilar(ws.root, {
            signature,
            externalRefs: pkg.meta.externalRefs,
          })
          const hits = projectRecallHits(result.hits)
          let advice: string
          let revision: TopHitRevision['revision'] | null = null
          if (result.coldStart || hits.length === 0) {
            advice = '冷启动：无相似经验（不硬迁移，走全量执行）'
          } else {
            // E2-2：top-1 走 reviseDiff 双路修正 + 转人工闸（digest 同构由 helper 短路）。
            const top = await reviseTopHitAdvice(signature, result.hits[0].note.signature)
            advice = top.advice
            revision = top.revision
          }
          // value 闸：包内全部场景红线（goalClass 等包自由文本可能撞红线）。
          return toolOut(
            enforceOutputPolicy(
              {
                coldStart: result.coldStart,
                hits,
                advice,
                ...(revision ? { revision } : {}),
                humanReviewRequired: true,
              },
              phrasesOfPkg(pkg),
            ),
          )
        },
        [],
        (args) => redlines(args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'annotate_experience',
      description:
        '标注/回填一条经验记录（ExperienceNote 的 outcome、误迁移、reviewFocus）。'
        + 'humanApproved 是意图声明（非放行凭证）：仅当用户明确指示标注时传 true，agent 不得自行标注；'
        + '实际放行以系统批准卡为准（可信人审 T2.1）。'
        + '误迁移只由人判：判定人绑定宿主可信身份，不收自报。'
        + 'note 不存在时按 RunRecord 新建（须带 outcome）；已存在则回填。'
        + '新建与回填标 success 均查审计闸（除非 counterexample）。'
        + 'reusedFromRunId 写复用归因（diff 机械生成）。返回结构位回执，认定出口只在人工。',
      parameters: {
        runId: { type: 'string', required: true, description: '运行 ID（如 run-abc12345）' },
        outcome: {
          type: 'string',
          enum: ['success', 'partial', 'failure', 'pending-human'],
          description: '经验结论；新建时必填',
        },
        outcomeReason: { type: 'string', description: '结论理由（结构位补充，非自由流程）' },
        misTransfer: {
          type: 'json',
          description: '误迁移判定 {judged, note?}——判定人绑定宿主可信身份（不收自报，by 入参只作形状兼容）',
        },
        reviewFocus: {
          type: 'array',
          items: { type: 'string' },
          description: '下轮检索提示的结构位条目（特征名/OBJ.attr/ruleId）',
        },
        counterexample: { type: 'boolean', description: '反例标记（仅新建路径）' },
        reusedFromRunId: {
          type: 'string',
          description: '复用归因：本轮复用自哪条经验（runId）；diff 按签名机械生成（S5.4.4）',
        },
        humanApproved: {
          type: 'boolean',
          required: true,
          description: '人审契约：仅当用户明确指示标注后代执行传 true',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            runId: { type: 'string', required: true },
            outcome: { type: 'string', required: true },
            counterexample: { type: 'boolean', required: true },
            misTransferJudged: { type: 'boolean', required: true },
            reviewFocus: { type: 'array', required: true, items: { type: 'string' } },
            created: { type: 'boolean', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (args, value) => textBlock(renderAnnotateText(value as never, redlinesForRuns(ws, args))),
      },
      execute: toolExecute(
        async (raw: {
          runId: string
          humanApproved: boolean
          outcome?: ExperienceOutcome
          outcomeReason?: string
          misTransfer?: unknown
          reviewFocus?: string[]
          counterexample?: boolean
          reusedFromRunId?: string
        }, exec) => {
          // 误迁移只由人判：by 绑宿主可信身份（fail-closed 先行，不收自报）——
          // 批准卡摘要与落档用同一绑定值，人批的即人存的。
          const misBound =
            raw.misTransfer !== undefined && raw.misTransfer !== null
              ? (() => {
                  const m = raw.misTransfer as { judged: boolean; note?: string }
                  return {
                    judged: m.judged,
                    by: requireReviewerHostId(),
                    ...(m.note !== undefined ? { note: m.note } : {}),
                  }
                })()
              : undefined
          // 人审闸（T2.1）：标注经验是人审写动作，系统批准卡实况放行。
          await approve(exec, {
            toolName: 'annotate_experience',
            action: `标注经验 ${raw.runId}`,
            digest: actionDigest({
              action: 'annotate_experience',
              runId: raw.runId,
              outcome: raw.outcome ?? null,
              outcomeReason: raw.outcomeReason ?? null,
              misTransfer: misBound ?? null,
              reviewFocus: raw.reviewFocus ?? null,
              counterexample: raw.counterexample ?? null,
              reusedFromRunId: raw.reusedFromRunId ?? null,
            }),
            summary: `运行 ${raw.runId} 的经验标注（outcome=${raw.outcome ?? '—'}）`,
          })
          const args: Parameters<typeof annotateExperienceForTool>[1] = {
            runId: raw.runId,
            humanApproved: raw.humanApproved,
            outcome: raw.outcome,
            outcomeReason: raw.outcomeReason,
            misTransfer: misBound,
            reviewFocus: raw.reviewFocus,
            counterexample: raw.counterexample,
            reusedFromRunId: raw.reusedFromRunId,
          }
          // value 闸：误迁移 by / reviewFocus 是人审面自由文本，回流模型面须过红线清单。
          return toolOut(enforceOutputPolicy(annotateExperienceForTool(ws, args), redlinesForRuns(ws, args)))
        },
        [],
        (args) => redlinesForRuns(ws, args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'abstract_experience',
      description:
        '经验抽象巩固（E2-1）：把包内成功/反例经验按结构签名聚簇，产出 SkillTemplate/RedLine/ExclusionRule'
        + '草案入知识库人审队列——只入队、永不直写包；物化必须走 apply_draft（humanApproved 人审）。'
        + '用于「总结成功经验 / 沉淀方法论 / 反复出现的做法」类请求：不要再写工作区方法论文档代替本工具。'
        + 'humanApproved 是意图声明（非放行凭证）：仅当用户明确要求总结/沉淀经验时传 true，agent 不得自行总结。'
        + '实际放行以系统批准卡为准（可信人审 T2.1）。'
        + 'packageId 可省略：省略即扫描全库有经验的非 ISSUED 包（「最近这些成功经验」类请求不必先追问包名，'
        + '也不要为此翻目录找包——直接不传 packageId）。'
        + '反例/误迁移经验不参聚成功簇（反例只落红线或排除草案）；簇员不足回执说明、不硬凑。'
        + 'D13 正文更新通道：技能簇已物化（merged）后重跑——回执 bodyUpToDate 表示正文已与最新簇一致；'
        + '回执 op=update/targetId 表示正文过时、已入队正文更新草案，批准后 apply_draft 即刷新技能正文。'
        + '返回结构位回执（草案 id/kind/status/簇员数），认定出口只在人工。',
      parameters: {
        packageId: {
          type: 'string',
          description: '包 ID（name@version，如 aml-analysis@1.0.0）；省略 = 扫描全库有经验的非 ISSUED 包',
        },
        minCluster: {
          type: 'number',
          description: '最小簇员数（缺省 2；≥1 整数）——低于该值不出草案',
        },
        includePriorVersions: {
          type: 'boolean',
          description:
            '同包历史版本经验（含已签发生产版，≤ 当前版本；未来版不参赛）一并参赛聚簇，草案落当前 DRAFT 版本——'
            + 'fork 出新版本后总结 1.0.0 生产经验时传 true（否则按精确版本匹配、找不到旧经验）',
        },
        humanApproved: {
          type: 'boolean',
          required: true,
          description: '人审契约：仅当用户明确指示总结/沉淀经验时传 true',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            package: { type: 'string', required: true },
            scanned: { type: 'array', items: { type: 'json' } },
            queued: { type: 'array', required: true, items: { type: 'json' } },
            skills: { type: 'number', required: true },
            counters: { type: 'number', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (_args, value) =>
          textBlock(
            renderAbstractText(
              value as never,
              isRecord(_args) && typeof _args.packageId === 'string' ? redlines(_args) : workspaceRedlines(ws),
            ),
          ),
      },
      execute: toolExecute(
        async (
          args: { packageId?: string; minCluster?: number; includePriorVersions?: boolean; humanApproved: boolean },
          exec,
        ) => {
          // 人审闸（T2.1）：经验抽象只入队，但入队即占人审队列——同族过系统批准卡。
          await approve(exec, {
            toolName: 'abstract_experience',
            action: '总结经验',
            digest: actionDigest({
              action: 'abstract_experience',
              packageId: args.packageId ?? null,
              minCluster: args.minCluster ?? null,
              includePriorVersions: args.includePriorVersions ?? null,
            }),
            summary: `经验抽象（包 ${args.packageId ?? '全库'}）`,
          })
          // 抽象只读 O 层源与 experiences/，不依赖派生门禁（与 draft_elements 同口径）。
          const result = abstractExperienceForTool(ws, knowledge, {
            packageId: args.packageId,
            minCluster: args.minCluster,
            includePriorVersions: args.includePriorVersions,
            humanApproved: args.humanApproved,
          })
          // value 闸：指定包用包内场景红线；扫全库用工作区全量（自由文本可能撞任一包红线）。
          const phrases =
            args.packageId !== undefined
              ? phrasesOfPkg(
                  loadPackage(
                    ws.versionDir(
                      requireExistingPackage(ws.listVersions(), args.packageId),
                      args.packageId.slice(args.packageId.lastIndexOf('@') + 1),
                    ),
                  ),
                )
              : workspaceRedlines(ws)
          return toolOut(enforceOutputPolicy(result, phrases))
        },
        [],
        (args) =>
          isRecord(args) && typeof args.packageId === 'string' ? redlines(args) : workspaceRedlines(ws),
      ),
    }))

  reg('dev', () => defineTool({
      name: 'upload_knowledge_source',
      description:
        '上传一条知识库原料（sha256 幂等；原料只入草稿库，永不直写包）。'
        + 'LLM 解析与人审物化在工作台完成。返回回执摘要，不回显正文。',
      parameters: {
        packageId: { type: 'string', required: true, description: '目标包 ID（如 aml-analysis@1.0.0）' },
        sourceType: {
          type: 'string',
          required: true,
          enum: [...SOURCE_TYPES],
          description: '原料类型',
        },
        name: { type: 'string', required: true, description: '原料名称' },
        content: { type: 'string', required: true, description: '原料正文' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: { source: { type: 'json', required: true } },
        },
        render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
      },
      execute: toolExecute(
        (args: {
          packageId: string
          sourceType: SourceType
          name: string
          content: string
        }) => {
          const source = uploadKnowledgeForPkg(knowledge, ws.listVersions(), args)
          return toolOut({ source: sourceSummary(source) })
        },
        [],
        (args) => redlines(args),
      ),
    }))

  /* ── 对话式建模（conversational-modeling P4） ─────────────────────────── */

  reg('dev', () => defineTool({
      name: 'get_model_graph',
      description:
        '获取建模图谱（画布数据源）：节点（物化元素 + 待审草案虚线态）、引用边、校验 issues（元素级定位）与骨架状态。'
        + 'DRAFT 即可用（建模在 O 层，不过派生门禁）。只读。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            package: { type: 'string', required: true },
            version: { type: 'string', required: true },
            status: { type: 'string', required: true },
            nodes: { type: 'array', required: true, items: { type: 'json' } },
            edges: { type: 'array', required: true, items: { type: 'json' } },
            issues: { type: 'array', required: true, items: { type: 'json' } },
            revision: { type: 'number', required: true },
          },
        },
        render: (_args, value) => textBlock(renderGraphSummary(value as unknown as ModelGraph)),
      },
      execute: toolExecute(
        (args: { name: string; version: string }) => {
          const graph = buildGraphForTool({ ws, knowledge, name: args.name, version: args.version })
          const pkg = loadPackage(ws.versionDir(args.name, args.version))
          return toolOut(enforceOutputPolicy(graph, phrasesOfPkg(pkg)))
        },
        [],
        (args) => redlines(args),
      ),
    }))

  reg('dev', () => defineTool({
      name: 'draft_elements',
      description:
        '对话轮起草：把 items 入草案队列等待人审——只入队列、永不直写包（I1）。'
        + '前置：包须已有已确认骨架（save_skeleton，I6 骨架先行），否则拒绝。'
        + 'items 元素：layer(O1|O2|O3)、targetKind、name、payload、confidence(0..1)、rationale；'
        + 'op 缺省=create 新增元素。op=update 修改/接线既有元素（targetId=元素 ID，Attribute 为 OBJ.attr）：'
        + '标量字段覆盖、weights 按键并入、数组整替，append.<字段>=[…] 追加去重（如给行为接关系）。'
        + '改 ScoreRule.weight 会联动归一（显式权重为准，未动规则吸收残差，并同步技能模板权重）。'
        + '置信度 <0.75 自动 forcedReview；结论性表述只能 targetKind=RedLine。'
        + '同 (包+层+kind+name) 对 pending 草案重提会就地更新载荷（改文案直接再 draft 同名即可）；'
        + 'approved/merged 不覆盖——须 reject_draft 后重提，或对既有元素用 op=update。'
        + '平台建模全流程（骨架人工确认 → 分片起草 → 人审 → 签发派生）见 onto-modeling 技能正文。'
        + '可选 turnText 同时落 CONVERSATION 原料留痕（P3，含 turnId/rationale）。ISSUED 包拒绝（先 fork）。',
      parameters: {
        packageId: { type: 'string', required: true, description: '目标包 ID（name@version，如 aml-analysis@1.0.0）' },
        turnId: { type: 'string', required: true, description: '对话轮次 ID（溯源 I2）' },
        rationale: { type: 'string', required: true, description: '本轮起草总依据（会入 CONVERSATION 留痕）' },
        turnText: { type: 'string', description: '本轮用户输入原文（可选）' },
        items: { type: 'array', required: true, description: 'DraftItem 数组' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            package: { type: 'string', required: true },
            turnId: { type: 'string', required: true },
            added: { type: 'array', required: true, items: { type: 'json' } },
            rejected: { type: 'array', required: true, items: { type: 'json' } },
          },
        },
        render: (_args, value) => textBlock(renderDraftResult(value as Parameters<typeof renderDraftResult>[0])),
      },
      execute: toolExecute(
        (args: {
          packageId: string
          turnId: string
          rationale: string
          turnText?: string
          items: unknown
        }) => {
          const packageName = requireExistingPackage(ws.listVersions(), args.packageId)
          const version = args.packageId.slice(args.packageId.lastIndexOf('@') + 1)
          const pkg = loadPackage(ws.versionDir(packageName, version))
          if (pkg.meta.status === 'ISSUED') {
            throw new AgentToolError(
              'INVALID_ARGS',
              `${packageName}@${version} 已签发只读：请 fork 新版本后起草（P1）`,
            )
          }
          // I6 对话路径：骨架先行——无骨架/未确认不得入队（物化侧另有 defense-in-depth）。
          {
            const skel = knowledge.skeletons.get(packageName)
            if (!skel) {
              throw new AgentToolError('INVALID_ARGS', '对话起草前须先 save_skeleton 落骨架（I6 骨架先行）')
            }
            if (!skel.confirmed) {
              throw new AgentToolError('INVALID_ARGS', '骨架未确认，不得对话起草（I6）——请用户确认骨架后再分片')
            }
          }
          if (!Array.isArray(args.items) || args.items.length === 0) {
            throw new AgentToolError('INVALID_ARGS', 'items 必须是非空数组')
          }
          let sourceId: string | undefined
          if (typeof args.turnText === 'string' && args.turnText.trim() !== '') {
            sourceId = knowledge.uploadSource({
              packageId: packageName,
              sourceType: 'CONVERSATION',
              name: `turn-${args.turnId}`,
              content: `turn: ${args.turnId}\nbasis: ${args.rationale}\n${args.turnText}`,
            }).id
          }
          const added: Array<Record<string, unknown>> = []
          const rejected: Array<{ index: number; reason: string }> = []
          ;(args.items as unknown[]).forEach((raw, index) => {
            try {
              const c = knowledge.addDraft({
                packageId: packageName,
                item: raw as DraftItem,
                provenance: { turnId: args.turnId, sourceId },
              })
              added.push({
                id: c.id,
                name: c.name,
                layer: c.layer,
                targetKind: c.targetKind,
                forcedReview: c.forcedReview,
                conclusionLike: c.conclusionLike,
                status: c.status,
              })
            } catch (e) {
              rejected.push({ index, reason: e instanceof Error ? e.message : String(e) })
            }
          })
          return toolOut(
            enforceOutputPolicy(
              { package: args.packageId, turnId: args.turnId, rationale: args.rationale, added, rejected, sourceId },
              phrasesOfPkg(pkg),
            ),
          )
        },
        [],
        (args) => redlines(args),
      ),
    }))

  reg('dev', () => defineTool({
      name: 'apply_draft',
      description:
        '人审动作：批准一条或多条草案并作为同一批物化进包（唯一写包路径——经 knowledge 物化通道：'
        + 'ISSUED 拒绝、骨架门 I6、结论性表述拦截）。同批多条请一次传入 candidateIds——权重归一是批'
        + '语义（显式权重为准、未动规则吸收残差），逐条物化会互相打架。'
        + '放行凭证是系统批准卡（可信人审 T2.1）：调用时向用户弹出实况批准卡（含批次内容摘要），'
        + '仅用户点允许才物化，拒绝/超时/无审批面一律取消（fail-closed）；'
        + '批准后草案内容若漂移，凭证作废须重新批准（APPROVAL_STALE）。'
        + 'humanApproved 是意图声明：仅当用户在会话中明确批准后才传 true，agent 不得自行批准。'
        + '「明确批准」须指代本批草案清单本身（用户主动批准/同意这批草案，或批准卡通过）；'
        + '恢复/推进类台词（按提案落盘/继续弄）、包形态与业务范围选择、骨架确认均不构成批准，'
        + '不得引用其作为 humanApproved 依据——未见明确批准先问一句再传。'
        + '物化被门禁跳过时草案保持 approved 可重试；返回每条结果与物化元素 ID。'
        + '整批先预检（结论性表述/包归属/状态）再 approve，预检失败零状态变更；'
        + '已 approved 未物化的草案跳过 review 直接重试物化（与工作台同口径）。'
        + '物化成功后自动重派生（无需再手动 derive），包立刻过加载门禁可直接运行/列技能。',
      parameters: {
        candidateIds: { type: 'array', required: true, description: '草案 ID 数组（dc-…）；同批归一，多条权重更新务必一次传入' },
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '目标版本号' },
        humanApproved: {
          type: 'boolean',
          required: true,
          description:
            '意图声明（非放行凭证）：仅当用户明确批准本批草案时传 true；实际放行以系统批准卡为准。'
            + '恢复/推进类台词、包形态选择、骨架确认均不构成批准，agent 不得自行批准',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            approved: { type: 'boolean', required: true, const: true },
            results: { type: 'array', required: true, items: { type: 'json' } },
            materialized: { type: 'array', required: true, items: { type: 'string' } },
            skipped: { type: 'array', required: true, items: { type: 'json' } },
            summary: {
              type: 'object',
              required: true,
              additionalProperties: true,
              properties: {
                requested: { type: 'number', required: true },
                merged: { type: 'number', required: true },
                materializedCount: { type: 'number', required: true },
                skippedCount: { type: 'number', required: true },
              },
            },
            notes: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_args, value) => {
          const v = value as unknown as {
            results: Array<{ candidateId: string; status: string; appliedAs: string | null }>
            materialized: string[]
            skipped: Array<{ id: string; reason: string }>
            summary: { requested: number; merged: number; materializedCount: number; skippedCount: number }
            notes?: string[]
          }
          const s = v.summary
          const lines = v.results.map((r) => `- ${r.candidateId} → ${r.status}${r.appliedAs ? `（${r.appliedAs}）` : ''}`)
          const head = `同批申请 ${s.requested} · merged ${s.merged} · 新物化 ${s.materializedCount} · 跳过 ${s.skippedCount}`
          const skips = v.skipped.map((s2) => `跳过 ${s2.id}：${s2.reason}`)
          const notes = (v.notes ?? []).map((n) => `注意：${n}`)
          return textBlock([head, ...lines, ...skips, ...notes].join('\n'))
        },
      },
      execute: toolExecute(
        async (args: { candidateIds: string[]; name: string; version: string; humanApproved: boolean }, exec) => {
          assertHumanApproved(args.humanApproved, '批准')
          if (!Array.isArray(args.candidateIds) || args.candidateIds.length === 0) {
            throw new AgentToolError('INVALID_ARGS', 'candidateIds 必须是非空数组')
          }
          // 人审闸（T2.1）：批次指纹绑定草案内容 → 系统批准卡实况放行；
          // 批准回执后复核指纹——批准与物化之间草案漂移 → 凭证作废（APPROVAL_STALE）。
          const batchRows = (): Parameters<typeof digestDraftBatch>[2] =>
            args.candidateIds.map((id) => {
              const c = knowledge.getCandidate(id)
              return {
                id: c.id,
                layer: c.layer,
                targetKind: c.targetKind,
                ...(c.targetId !== undefined ? { targetId: c.targetId } : {}),
                ...(c.op !== undefined ? { op: c.op } : {}),
                name: c.name,
                payload: c.payload,
              }
            })
          const digest = digestDraftBatch(args.name, args.version, batchRows())
          await approve(exec, {
            toolName: 'apply_draft',
            action: `批准物化 ${args.candidateIds.length} 条草案`,
            digest,
            summary: `包 ${args.name}@${args.version}，草案 ${args.candidateIds.join(', ')}`,
          })
          if (digestDraftBatch(args.name, args.version, batchRows()) !== digest) {
            throw new AgentToolError(
              'APPROVAL_STALE',
              '批准后草案内容已变化（批次指纹不匹配），本次人审凭证作废——请重新出示草案清单并重新批准',
            )
          }
          const dir = ws.versionDir(args.name, args.version)
          const pkg = loadPackage(dir)
          if (pkg.meta.status === 'ISSUED') {
            throw new AgentToolError('INVALID_ARGS', `${args.name}@${args.version} 已签发只读：请 fork 新版本（P1）`)
          }
          // 预检整批（状态 + 结论性表述 + 包归属）——任一不过则零状态变更，
          // 避免「先逐条 approve、中途 CONCLUSION_BLOCKED → 前半已 approved 卡死」。
          for (const id of args.candidateIds) {
            const before = knowledge.getCandidate(id)
            if (normalizePkgId(before.packageId) !== args.name) {
              throw new AgentToolError(
                'INVALID_ARGS',
                `package mismatch: 草案 ${id} 属于 ${before.packageId}，目标包为 ${args.name}`,
              )
            }
            if (before.status === 'rejected') {
              throw new AgentToolError(
                'INVALID_ARGS',
                `草案 ${id} 已 rejected，不可物化；请重新 draft_elements 后再批`,
              )
            }
            if (before.conclusionLike && before.targetKind !== 'RedLine') {
              throw new AgentToolError(
                'CONCLUSION_BLOCKED',
                `结论性表述禁止进入 ${before.targetKind}（只能落 RedLine 红线）`
                + '（正确路径：新草案 targetKind=RedLine、targetId=场景ID 或 payload.scenarioId、payload.phrases=[短语…]，追加进该场景 forbiddenPhrases）',
              )
            }
          }
          // 仅 pending 走 review；已 approved（前次中断残留）跳过 review 直接进 materialize
          // ——与工作台 draftAction 同口径，防 CANDIDATE_FINALIZED 打断重试。
          for (const id of args.candidateIds) {
            const c = knowledge.getCandidate(id)
            if (c.status === 'pending') {
              // 留痕批准凭证摘要（T2.1）：批的就是这份内容指纹，导出/回查可对账。
              knowledge.reviewCandidate(id, 'approve', { reviewedBy: 'host-gate', approvalDigest: digest })
            }
          }
          const res = knowledge.materialize(dir, args.candidateIds)
          const results = args.candidateIds.map((id) => {
            const after = knowledge.getCandidate(id)
            return {
              candidateId: id,
              status: after.status,
              appliedAs: typeof after.appliedAs === 'string' ? after.appliedAs : null,
            }
          })
          const materialized = results.flatMap((r) => (r.appliedAs !== null ? [r.appliedAs] : []))
          const merged = results.filter((r) => r.status === 'merged').length
          return toolOut(
            enforceOutputPolicy(
              {
                approved: true,
                results,
                materialized,
                skipped: res.skipped,
                summary: {
                  requested: args.candidateIds.length,
                  merged,
                  materializedCount: materialized.length,
                  skippedCount: res.skipped.length,
                },
                // P3-3：接线等结构位回执（多场景未接线等），不静默吞掉
                ...(res.notes && res.notes.length > 0 ? { notes: res.notes } : {}),
              },
              phrasesOfPkg(pkg),
            ),
          )
        },
        [],
        (args) => redlines(args),
      ),
    }))

  reg('dev', () => defineTool({
      name: 'reject_draft',
      description:
        '人审动作：驳回一条待审草案（状态置 rejected，留痕可回看；不写包）。'
        + '允许 pending 或已 approved 未物化（恢复「已批未写」卡死）；merged 拒绝。'
        + 'humanApproved 是意图声明（非放行凭证）：仅当用户明确指示驳回时传 true；'
        + '实际放行以系统批准卡为准（可信人审 T2.1，对草案内容指纹绑定）。',
      parameters: {
        candidateId: { type: 'string', required: true, description: '草案 ID（dc-…）' },
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
        humanApproved: {
          type: 'boolean',
          required: true,
          description: '人审契约：仅当用户明确指示驳回时传 true；agent 不得自行驳回',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            candidateId: { type: 'string', required: true },
            status: { type: 'string', required: true, const: 'rejected' },
          },
        },
        render: (_args, value) => {
          const v = value as { candidateId: string; status: string }
          return textBlock(`草案 ${v.candidateId} 已驳回（${v.status}）`)
        },
      },
      execute: toolExecute(
        async (args: { candidateId: string; name: string; version: string; humanApproved: boolean }, exec) => {
          assertHumanApproved(args.humanApproved, '驳回')
          // 人审闸（T2.1）：驳回同族——系统批准卡实况放行（对草案内容指纹绑定）。
          const before0 = knowledge.getCandidate(args.candidateId)
          await approve(exec, {
            toolName: 'reject_draft',
            action: `驳回草案 ${args.candidateId}`,
            digest: actionDigest({
              action: 'reject_draft',
              id: before0.id,
              name: before0.name,
              payload: before0.payload,
            }),
            summary: `草案 ${args.candidateId}（${before0.targetKind} ${before0.name}）`,
          })
          const dir = ws.versionDir(args.name, args.version)
          const pkg = loadPackage(dir)
          if (pkg.meta.status === 'ISSUED') {
            throw new AgentToolError('INVALID_ARGS', `${args.name}@${args.version} 已签发只读（P1）`)
          }
          const before = knowledge.getCandidate(args.candidateId)
          if (normalizePkgId(before.packageId) !== args.name) {
            throw new AgentToolError(
              'INVALID_ARGS',
              `package mismatch: 草案属于 ${before.packageId}，目标包为 ${args.name}`,
            )
          }
          const c = knowledge.reviewCandidate(args.candidateId, 'reject', { reviewedBy: 'host-gate' })
          return toolOut({ candidateId: c.id, status: c.status })
        },
        [],
        (args) => redlines(args),
      ),
    }))

  // 业务动作执行器（可信执行 T4.1）：O2 行为定义 → 受治理动作（本体闭合/收权 + 批准卡 + 幂等台账 + 失败补偿）
  reg('run', () => defineTool({
      name: 'execute_behavior_action',
      description:
        '业务动作执行器（T4.1 + R1/R6）：执行包内声明的 O2 行为动作（报送/冻结/开工单…）——'
        + '动作必须是本体治理的行为（behaviorId 包内闭合、锚点类型一致、载荷过显式 schema），锚点对象过收权清单；'
        + '每次执行经系统批准卡（摘要绑定包版本/行为契约/对象/载荷/连接器目标），失败按效应面补偿（saga 反向动作）并落台账。'
        + '幂等：业务幂等键 = 业务操作标识（operationId，缺省=同载荷即同操作）+ 连接器身份与环境——'
        + '同键重放回读台账（免二次批准）；演练与真实环境隔离；重复同载荷业务动作请给新的 operationId。'
        + '台账损坏/旧格式/上下文变化 fail-closed（人工对账），执行中断进效应待核实态、不自动重跑。'
        + 'humanApproved 是意图声明（非放行凭证）：仅当用户明确要求执行该动作时传 true。'
        + '分析场景不自动触发业务动作——动作有真实副作用，必须显式调用本工具并过批准卡。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
        behaviorId: { type: 'string', required: true, description: 'O2 行为 ID（BHV-…，包内声明）' },
        objectRef: { type: 'string', required: true, description: '动作锚点对象实例（TYPE:instance 完整引用，过收权清单，deny-by-default）' },
        payload: { type: 'json', required: true, description: '动作载荷（JSON 对象，进幂等摘要与台账；内嵌对象引用须已收权）' },
        operationId: {
          type: 'string',
          description: '业务操作标识（R6）：缺省=同载荷即同操作（重放回读）；重复同载荷业务动作时传新的标识',
        },
        proposalId: {
          type: 'string',
          required: true,
          description:
            '动作提案 ID（PROP-…，D 包治理链，必填）：执行器重新加载验证提案（复核决定/候选/载荷指纹）并'
            + '消费提案（单次）；仅提供 runId 不足以证明动作获准——无提案执行一律 PROPOSAL_REQUIRED 拒绝（零外部效应）',
        },
        humanApproved: {
          type: 'boolean',
          required: true,
          description: '意图声明（非放行凭证）：仅当用户明确要求执行该动作时传 true；实际放行以系统批准卡为准',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            actionId: { type: 'string', required: true },
            status: { type: 'string', required: true },
            replayed: { type: 'boolean', required: true },
            behaviorId: { type: 'string', required: true },
            objectRef: { type: 'string', required: true },
            externalRef: { type: 'string' },
            replayNote: { type: 'string' },
            connectorKind: { type: 'string', required: true },
            simulated: { type: 'boolean', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (_args, value) => {
          const v = value as {
            actionId: string
            status: string
            replayed: boolean
            behaviorId: string
            objectRef: string
            externalRef?: string
            replayNote?: string
            connectorKind: string
            simulated: boolean
          }
          const nature = v.simulated
            ? `演练/模拟执行（${v.connectorKind}，非真实业务成功）`
            : `正式业务动作（${v.connectorKind}，经批准卡放行）`
          return textBlock(
            `动作 ${v.actionId} · ${v.status}${v.replayed ? '（幂等重放）' : ''} · 行为 ${v.behaviorId} · 对象 ${v.objectRef}\n`
              + `执行性质: ${nature}\n`
              + `连接器回执: ${v.externalRef ?? '—'}${v.simulated ? '（模拟单号，不得当作真实业务受理凭证）' : ''}\n`
              + (v.replayNote !== undefined ? `${v.replayNote}\n` : '')
              + 'humanReviewRequired=true（业务动作经系统批准卡放行；台账落 workspace actions/ 可回查）',
          )
        },
      },
      execute: toolExecute(
        async (
          args: {
            name: string
            version: string
            behaviorId: string
            objectRef: string
            payload: unknown
            operationId?: string
            proposalId: string
            humanApproved: boolean
          },
          exec,
        ) => {
          assertHumanApproved(args.humanApproved, '执行业务动作')
          if (!isRecord(args.payload)) {
            throw new AgentToolError('INVALID_ARGS', 'payload 必须是 JSON 对象')
          }
          const intent = {
            behaviorId: args.behaviorId,
            objectRef: args.objectRef,
            payload: args.payload as Record<string, JsonValue>,
          }
          // 本体闭合（R4）：行为必须包内声明、锚点类型一致、载荷显式 schema + 引用收权
          //——全部通过后才弹批准卡（loadToolPackage 过活动版绑定 + 派生门禁，与场景执行同闸）
          const pkg = loadToolPackage(ws, args.name, args.version, releases)
          validateActionIntent(pkg.behaviors, intent, {
            isGranted: (ref) =>
              checkGrant(readToolContracts(ws.versionDir(args.name, args.version)), ref) === undefined,
          })
          const behavior = pkg.behaviors.find((b) => b.id === args.behaviorId)
          if (behavior === undefined) {
            throw new AgentToolError('INVALID_ARGS', `行为 ${args.behaviorId} 未在包内声明（O2 闭合）`)
          }
          // M1-C 六元组：动作面（act）——权限判定在批准卡之前（批准卡不授予权限），
          // 目标过包对象表 + 数据面实例（运行台账候选）三查/角色/dataScope
          requireBizAuth(
            'act',
            parseTargetRef(args.objectRef),
            actChecks(new Set(pkg.objects.map((o) => o.id)), runPlaneInstances(ws.root)),
          )
          // R1/R6：占位互斥 → 批准卡（绑定包/契约/对象/载荷/连接器上下文）→ 连接器执行
          const res = await executeBehaviorAction({
            root: ws.root,
            intent,
            pkg: { name: pkg.meta.name, version: pkg.meta.version },
            behavior: {
              id: behavior.id,
              anchor: behavior.anchor,
              name: behavior.name,
              relations: behavior.relations,
              states: behavior.states,
            },
            ...(args.operationId !== undefined ? { operationId: args.operationId } : {}),
            // P0-1 提案强绑定：schema 必填 + 执行器 PROPOSAL_REQUIRED 双层收口（缺省由执行器拒）
            proposalId: args.proposalId,
            requestGrant: async (contextDigest) =>
              await approve(exec, {
                toolName: 'execute_behavior_action',
                action: `执行业务动作 ${args.behaviorId}`,
                digest: contextDigest,
                summary: `对象 ${args.objectRef}（包 ${args.name}@${args.version}）`,
              }),
          })
          const record = res.record
          // M0-A：演练/模拟性质显式上墙（不得显示成真实业务成功）
          const nature = connectorNature(record.connector)
          return toolOut(
            enforceOutputPolicy(
              {
                actionId: record.actionId,
                status: record.status,
                replayed: res.replayed,
                behaviorId: record.behaviorId,
                objectRef: record.objectRef,
                ...(record.externalRef !== undefined ? { externalRef: record.externalRef } : {}),
                ...(res.note !== undefined ? { replayNote: res.note } : {}),
                connectorKind: nature.kind,
                simulated: nature.simulated,
                humanReviewRequired: true,
              },
              phrasesOfPkg(pkg),
            ),
          )
        },
        [],
        (args) => redlines(args),
      ),
    }))

  // D 包：业务复核决定（两次人工事件之一）——人对分析与证据作出业务决定
  reg('run', () => defineTool({
      name: 'record_review_decision',
      description:
        '业务复核决定（D 包）：人对该次分析与证据作出业务决定，生成 ReviewDecision——绑定 runId、'
        + '获准候选集合、数据快照摘要、本体/规则指纹与决定理由。approved 的决定才允许对集合内候选创建'
        + '动作提案（create_action_proposal）；执行批准（execute_behavior_action 的系统批准卡）是另一次'
        + '人工事件，两者不可互相替代，humanReviewRequired 恒真也不替代任何一次。'
        + 'humanApproved 是意图声明（非放行凭证）：仅当用户明确给出该复核决定时传 true；实际放行以系统批准卡为准。',
      parameters: {
        runId: { type: 'string', required: true, description: '被复核的运行 ID（run-…）' },
        candidateIds: {
          type: 'json',
          required: true,
          description: '本次决定覆盖的候选集合（JSON 字符串数组，如 ["CAND-001"]；approved 时即获准提案集合）',
        },
        snapshotDigest: {
          type: 'string',
          required: true,
          description: '数据快照摘要（绑定数据面）：须与 RunRecord 台账核对——填运行的 datasetDigest（完整或 ≥8 位前缀）',
        },
        ruleFingerprint: {
          type: 'string',
          required: true,
          description: '本体/规则指纹（绑定规则面）：须与 RunRecord 台账核对——填 包名@版本 或运行规则基指纹',
        },
        decision: {
          type: 'string',
          required: true,
          description: '业务决定（三路径）：approved（允许对集合内候选提案动作）/ rejected（驳回）'
            + ' / returned（退回打回修改——非终局否决，不得提案，改后重新分析复核）',
        },
        reason: { type: 'string', description: '复核理由（可选，进留痕）' },
        humanApproved: {
          type: 'boolean',
          required: true,
          description: '意图声明：仅当用户明确给出该复核决定时传 true；澄清/推进类台词不构成复核决定',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            decisionId: { type: 'string', required: true },
            runId: { type: 'string', required: true },
            decision: { type: 'string', required: true },
            candidateIds: { type: 'json', required: true },
            reviewer: { type: 'string', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
            experience: { type: 'json', required: true },
          },
        },
        render: (_args, value) => {
          const v = value as {
            decisionId: string
            runId: string
            decision: string
            candidateIds: string[]
            reviewer: string
            experience?: { runId?: string; outcome?: string; created?: boolean; skipped?: string }
          }
          const exp = v.experience
          const expLine =
            exp === undefined
              ? ''
              : exp.skipped !== undefined
                ? `\n经验卡桥接 skipped: ${String(exp.skipped)}（决定已落库，不回滚）`
                : `\n经验卡已桥接（${exp.created === true ? '新建' : '更新'}，outcome=${String(exp.outcome ?? '')}）`
          return textBlock(
            `业务复核决定 ${v.decisionId} · ${v.decision} · 运行 ${v.runId}\n`
              + `覆盖候选: ${v.candidateIds.join('、')}\n`
              + `复核人绑定: ${v.reviewer}（经系统批准卡，不收模型自称）`
              + expLine + '\n'
              + 'humanReviewRequired=true（复核决定 ≠ 执行批准；动作执行仍须单独过系统批准卡）',
          )
        },
      },
      execute: toolExecute(
        async (
          args: {
            runId: string
            candidateIds: unknown
            snapshotDigest: string
            ruleFingerprint: string
            decision: string
            reason?: string
            humanApproved: boolean
          },
          exec,
        ) => {
          assertHumanApproved(args.humanApproved, '记录业务复核决定')
          // 身份先于台账校验：无身份不得靠 REVIEW_* 探测 run 存在性（与 UI wire 同序）
          const reviewer = requireReviewerHostId()
          // 公共校验（review-decision）：run/snapshot/rule/候选归一——与 UI wire 同一套口径
          const validated = validateReviewDecision(ws.root, {
            runId: args.runId,
            candidateIds: args.candidateIds,
            snapshotDigest: args.snapshotDigest,
            ruleFingerprint: args.ruleFingerprint,
            decision: args.decision,
            ...(args.reason !== undefined ? { reason: args.reason } : {}),
          })
          if (strict) assertBusinessRun(requireBusinessIdentity('history'), validated.runRec)
          const content = actionDigest({
            action: 'record_review_decision',
            runId: args.runId,
            candidateIds: validated.candidateIds,
            snapshotDigest: args.snapshotDigest,
            ruleFingerprint: args.ruleFingerprint,
            decision: args.decision,
            reason: args.reason ?? '',
          })
          await approve(exec, {
            toolName: 'record_review_decision',
            action: `业务复核决定 ${args.decision}（运行 ${args.runId}）`,
            digest: content,
            summary: `候选 ${validated.candidateIds.join('、')}——决定 ${args.decision}`,
          })
          // 复核人 = 宿主用户 id（BusinessIdentity.userId）——不收模型自称、不拿批准摘要冒充
          const dec = persistReviewDecision(ws.root, validated, reviewer)
          // 反馈闭环②断链 A（与 UI wire recordReviewDecision 同源）：认定落库即桥接经验卡——
          // 缺卡补建、认定回执进 outcomeReason；桥接失败显式 skipped，不回滚已落决定。
          const experience = bridgeExperienceFromDecision(ws, validated.runRec, dec)
          return toolOut({
            decisionId: dec.decisionId,
            runId: dec.runId,
            decision: dec.decision,
            candidateIds: dec.candidateIds,
            reviewer: dec.reviewer,
            humanReviewRequired: true,
            experience,
          })
        },
        [],
        (args) => redlines(args),
      ),
    }))

  // D 包：动作提案——绑定复核决定的受治理动作（服务端 operationId，单次消费）
  reg('run', () => defineTool({
      name: 'create_action_proposal',
      description:
        '动作提案（D 包）：对已获准复核决定内的候选提出受治理动作提案——绑定 decisionId/runId/候选/行为/对象/'
        + '规范化载荷/连接器目标，服务端分配 operationId（提案单次消费；重复业务动作须显式新提案并重新批准）。'
        + '提案不是执行批准：执行仍过系统批准卡（execute_behavior_action 提 proposalId）。'
        + '复核决定缺失/未获准/候选越界一律拒绝——Agent 只能对允许的候选提出动作。'
        + 'humanApproved 是意图声明（非放行凭证）：仅当用户明确要求对该候选提出动作时传 true。',
      parameters: {
        decisionId: { type: 'string', required: true, description: '复核决定 ID（DEC-…，须 approved）' },
        runId: { type: 'string', required: true, description: '运行 ID（须与复核决定绑定的运行一致）' },
        candidateId: { type: 'string', required: true, description: '候选 ID（须在决定获准集合内）' },
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
        behaviorId: { type: 'string', required: true, description: 'O2 行为 ID（BHV-…，包内声明）' },
        objectRef: { type: 'string', required: true, description: '动作锚点对象实例（TYPE:instance，过收权清单）' },
        payload: { type: 'json', required: true, description: '动作载荷（进意图指纹；执行时须与提案一致）' },
        humanApproved: {
          type: 'boolean',
          required: true,
          description: '意图声明：仅当用户明确要求对该候选提出动作时传 true',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            proposalId: { type: 'string', required: true },
            decisionId: { type: 'string', required: true },
            operationId: { type: 'string', required: true },
            runId: { type: 'string', required: true },
            candidateId: { type: 'string', required: true },
            behaviorId: { type: 'string', required: true },
            objectRef: { type: 'string', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (_args, value) => {
          const v = value as {
            proposalId: string
            decisionId: string
            operationId: string
            runId: string
            candidateId: string
            behaviorId: string
            objectRef: string
          }
          return textBlock(
            `动作提案 ${v.proposalId} · 操作 ${v.operationId}（服务端分配，单次消费）\n`
              + `复核决定 ${v.decisionId} · 运行 ${v.runId} · 候选 ${v.candidateId}\n`
              + `行为 ${v.behaviorId} · 对象 ${v.objectRef}\n`
              + 'humanReviewRequired=true（提案 ≠ 执行批准：执行请提 proposalId 并过系统批准卡）',
          )
        },
      },
      execute: toolExecute(
        async (
          args: {
            decisionId: string
            runId: string
            candidateId: string
            name: string
            version: string
            behaviorId: string
            objectRef: string
            payload: unknown
            humanApproved: boolean
          },
          exec,
        ) => {
          assertHumanApproved(args.humanApproved, '提出动作提案')
          if (strict) assertBusinessRun(requireBusinessIdentity('act'), loadRunRecord(ws.root, args.runId))
          if (!isRecord(args.payload)) {
            throw new AgentToolError('INVALID_ARGS', 'payload 必须是 JSON 对象')
          }
          const intent = { behaviorId: args.behaviorId, objectRef: args.objectRef, payload: args.payload as Record<string, JsonValue> }
          const pkg = loadToolPackage(ws, args.name, args.version, releases)
          validateActionIntent(pkg.behaviors, intent, {
            isGranted: (ref) =>
              checkGrant(readToolContracts(ws.versionDir(args.name, args.version)), ref) === undefined,
          })
          // M1-C 六元组：动作面（act）——提案目标过包对象表 + 数据面实例（权限判定在人审/批准之前）
          requireBizAuth(
            'act',
            parseTargetRef(args.objectRef),
            actChecks(new Set(pkg.objects.map((o) => o.id)), runPlaneInstances(ws.root)),
          )
          const connIdentity = currentConnectorIdentity()
          // P0-2 提案面同源门：决定不可用 / 运行不可处置 / 分析模式×连接器性质不符 →
          // PROPOSAL_NOT_DISPOSABLE（与 wire createActionProposal 同码同因，零外部效应）
          assertProposalGate(ws.root, {
            decisionId: args.decisionId,
            runId: args.runId,
            candidateId: args.candidateId,
            connectorKind: connIdentity.kind ?? 'dryrun',
          })
          const proposal = actionStoreFor(ws.root).createProposal({
            decisionId: args.decisionId,
            runId: args.runId,
            candidateId: args.candidateId,
            behaviorId: args.behaviorId,
            objectRef: args.objectRef,
            payload: args.payload as Record<string, JsonValue>,
            intentDigest: actionDigest({ action: 'execute_behavior_action', behaviorId: args.behaviorId, objectRef: args.objectRef, payload: args.payload }),
            connectorId: connIdentity.id,
            connectorEnv: connIdentity.env,
            // 提案即绑定连接器性质（错性质不可套用）：simulated 提案不得经 formal 连接器执行
            connectorKind: connIdentity.kind ?? 'dryrun',
          })
          return toolOut({
            proposalId: proposal.proposalId,
            decisionId: proposal.decisionId,
            operationId: proposal.operationId,
            runId: proposal.runId,
            candidateId: proposal.candidateId,
            behaviorId: proposal.behaviorId,
            objectRef: proposal.objectRef,
            humanReviewRequired: true,
          })
        },
        [],
        (args) => redlines(args),
      ),
    }))

  // D 包：人工对账——unknown/在途记录按外部回执处置
  reg('run', () => defineTool({
      name: 'reconcile_action',
      description:
        '人工对账（D 包）：对效应待核实（unknown）或 dispatched 在途的动作台账，按外部回执处置——'
        + '外部确认成功（带回执）→ 恢复成功；外部确认未执行 → 按无效应失败留痕；无确定回执保持 unknown。'
        + '不自动重跑、不产生二次外部效应。P1：对「占位后无批准摘要、未派发且超过阈值（默认 1h；可经 env '
        + 'DSH_ONTO_ORPHAN_CLAIM_THRESHOLD_MS 覆盖，正有限毫秒数，非法 fail-loud）」的 claimed 孤儿行，'
        + '可传 verdict 人工裁定：aborted=回收占位（终态，旧占位不自动复活；同业务键新操作须新提案重新批准）/ '
        + 'unknown=转既有 unknown 对账链；裁定留裁定人（宿主身份）与时间；不传 verdict 行为与既有对账一致。'
        + 'humanApproved 是意图声明（非放行凭证）：仅当用户明确要求对账/裁定时传 true；实际放行以系统批准卡为准。',
      parameters: {
        actionId: {
          type: 'string',
          required: true,
          description: '动作台账展示 ID（act-…，治理链/动作台账里可见）',
        },
        verdict: {
          type: 'string',
          description:
            'claimed 孤儿人工裁定（P1，可选）：aborted=确认未派发回收占位（终态）；unknown=转人工对账。'
            + '仅对超阈值未派发占位生效；不传时按既有对账（unknown/dispatched）',
        },
        humanApproved: {
          type: 'boolean',
          required: true,
          description: '意图声明：仅当用户明确要求人工对账/裁定时传 true',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            actionId: { type: 'string', required: true },
            status: { type: 'string', required: true },
            externalRef: { type: 'string' },
            note: { type: 'string' },
            adjudication: { type: 'string' },
            adjudicatedBy: { type: 'string' },
            adjudicatedAt: { type: 'string' },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (_args, value) => {
          const v = value as {
            actionId: string
            status: string
            externalRef?: string
            note?: string
            adjudication?: string
            adjudicatedBy?: string
            adjudicatedAt?: string
          }
          return textBlock(
            `对账 ${v.actionId} → ${v.status}\n`
              + (v.adjudication !== undefined
                ? `人工裁定: ${v.adjudication}（裁定人 ${v.adjudicatedBy ?? '—'}，${v.adjudicatedAt ?? '—'}）\n`
                : '')
              + `外部回执: ${v.externalRef ?? '—'}\n`
              + (v.note !== undefined ? `${v.note}\n` : '')
              + 'humanReviewRequired=true（对账结论仍需人工确认；不自动重跑）',
          )
        },
      },
      execute: toolExecute(
        async (args: { actionId: string; verdict?: string; humanApproved: boolean }, exec) => {
          assertHumanApproved(args.humanApproved, '人工对账')
          // P1 孤儿裁定参数（可选）：语法校验 → 裁定须宿主身份（身份先行，不可探测口径同既有复核面）
          if (args.verdict !== undefined && args.verdict !== 'aborted' && args.verdict !== 'unknown') {
            throw new AgentToolError('INVALID_ARGS', 'verdict 必须是 aborted / unknown')
          }
          const verdict = args.verdict as 'aborted' | 'unknown' | undefined
          const adjudicator = verdict !== undefined ? requireReviewerHostId() : undefined
          const store = actionStoreFor(ws.root)
          const record = store.listActions().find((a) => a.actionId === args.actionId)
          if (record === undefined) {
            throw new AgentToolError('INVALID_ARGS', `动作台账 ${args.actionId} 不存在`)
          }
          // M1-C 六元组：对账（act）——身份/角色/dataScope；实例存在性以数据面 ∪ 台账记录本体为证据
          //（记录执行时已过锚点/收权校验），仍不得跳过身份面
          requireBizAuth(
            'act',
            parseTargetRef(record.objectRef),
            actChecks(null, runPlaneInstances(ws.root), record.objectRef),
          )
          await approve(exec, {
            toolName: 'reconcile_action',
            action: `人工对账 ${args.actionId}（${record.status}${verdict !== undefined ? ` · 裁定 ${verdict}` : ''}）`,
            digest: actionDigest({
              action: 'reconcile_action',
              businessKey: record.businessKey,
              status: record.status,
              ...(verdict !== undefined ? { verdict } : {}),
            }),
            summary: `对象 ${record.objectRef} · 行为 ${record.behaviorId}${record.externalRef ? ` · 回执 ${record.externalRef}` : ''}`,
          })
          const res = adjudicator !== undefined && verdict !== undefined
            ? await adjudicateClaimedOrphanAction(ws.root, record.businessKey, { verdict, adjudicatedBy: adjudicator })
            : await reconcileActionRecord(ws.root, record.businessKey)
          return toolOut({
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
            humanReviewRequired: true,
          })
        },
        [],
        (args) => redlines(args),
      ),
    }))

  // ── 发布业务（平台免重启声明式发布 v1，2026-11-23）────────────────────────
  // 三态分离：包可见（工作区）≠ 版本已激活（授权人）≠ 数据源可用（连接器登记）。
  // publish 收编已签发包进发布台账（同摘要幂等）+ 按受控数据源配置登记映射连接器（免重启，
  // 运行中 registry 即时生效）；不激活。activate/rollback 为独立人工动作（系统批准卡），
  // authorizedBy 记宿主发起人 id（审计口径：非点卡人留痕，不收模型自称）。已导入未激活的包拒绝运行（受管闸，见 assertActiveBinding）。
  reg('dev', () => defineTool({
      name: 'publish_business',
      description:
        '发布业务域到运行中平台（免重启声明式发布 v1）：把工作区已签发包收编进发布台账（同摘要幂等，'
        + '不改写包内容）。两式：纯内容 dataset 包（不传 sourceId——只收编台账，运行走内联 dataset 通道）｜'
        + '连接器包（sourceId + 受控基址，按包 shape + source-maps 校验并登记映射连接器）。'
        + '可选 checkReplay=true 在发布前跑随包夹具回放验收（缺数诊断/基线对照不过即拒发；要求验收时全场景须有夹具，缺一即拒）。'
        + '不激活——激活是独立人工动作（activate_business）。发布后未激活的包拒绝运行（fail-closed）但保持可见；'
        + '同名同版本不同内容拒绝（须 fork 新版本）。回滚用 rollback_business，只动自身指针，不影响已有业务。'
        + 'humanApproved 是意图声明（非放行凭证）：仅当用户明确要求发布该业务域时传 true；实际放行以系统批准卡为准。',
      parameters: {
        name: { type: 'string', required: true, description: '包名（工作区已有该版本且已签发）' },
        version: { type: 'string', required: true, description: '包版本' },
        sourceId: {
          type: 'string',
          description: '数据源 id（连接器式发布；须在包 apiSources 声明 shape）。纯内容 dataset 包不传',
        },
        sourceKind: { type: 'string', description: '连接器性质：simulated（演练）| formal（正式）；连接器式必填' },
        apiBaseUrl: {
          type: 'string',
          description: '数据源基址（受控配置）：https 任意；http 仅回环；连接器式必填',
        },
        apiTokenEnv: {
          type: 'string',
          description: '可选静态令牌的宿主 env 变量名（部署配置；只传名字，令牌值不入对话/不入包/不落盘）',
        },
        checkReplay: {
          type: 'boolean',
          description: '发布前跑随包夹具回放验收（缺数诊断/基线对照不过即拒发；要求验收时全场景须有夹具——缺一即拒，不得空验收）',
        },
        humanApproved: {
          type: 'boolean',
          required: true,
          description: '意图声明（非放行凭证）：仅当用户明确要求发布该业务域时传 true；实际放行以系统批准卡为准',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            name: { type: 'string', required: true },
            version: { type: 'string', required: true },
            mode: { type: 'string', required: true },
            sourceId: { type: 'string' },
            imported: { type: 'string', required: true },
            activated: { type: 'boolean', required: true, const: false },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (_args, value) => {
          const v = value as {
            name: string
            version: string
            sourceId?: string
            imported: string
            replayChecked?: number
          }
          const srcPart =
            v.sourceId !== undefined && v.sourceId !== ''
              ? ` · 数据源 ${v.sourceId}（${v.imported}）`
              : ` · 纯内容包（${v.imported}）`
          const replayPart = (v.replayChecked ?? 0) > 0 ? ' · 回放验收已过' : ''
          return textBlock(
            `业务域已发布（未激活）：${v.name}@${v.version}${srcPart}${replayPart}。`
            + '激活是独立人工动作：activate_business（系统批准卡）。未激活前该包运行一律拒绝。',
          )
        },
      },
      execute: toolExecute(
        async (
          args: {
            name: string
            version: string
            sourceId?: string
            sourceKind?: string
            apiBaseUrl?: string
            apiTokenEnv?: string
            checkReplay?: boolean
            humanApproved: boolean
          },
          exec,
        ) => {
          assertHumanApproved(args.humanApproved, '发布')
          const hasSource = typeof args.sourceId === 'string' && args.sourceId !== ''
          const mode = hasSource ? 'connector' : 'content'
          // 令牌只传 env 变量名（值不过模型面）；声明了名但宿主 env 取不到值 → fail-closed。
          const tokenEnv = args.apiTokenEnv !== undefined && args.apiTokenEnv !== ''
            ? parseTokenEnvName(args.apiTokenEnv)
            : undefined
          const token = tokenEnv !== undefined ? resolveTokenEnv(tokenEnv) : null
          if (tokenEnv !== undefined && token === null) {
            throw new AgentToolError('INVALID_ARGS', `令牌 env ${tokenEnv} 缺失/为空：请先在宿主 env 配置后重试`)
          }
          let kind: ReturnType<typeof parseSourceKind> | undefined
          let url: ReturnType<typeof parseControlledBaseUrl> | undefined
          let srcShape: NonNullable<OntologyPackage['apiSources'][number]['shape']> | undefined
          let maps: NonNullable<OntologyPackage['sourceMaps']> = []
          if (hasSource) {
            if (args.sourceKind === undefined || args.apiBaseUrl === undefined) {
              throw new AgentToolError('INVALID_ARGS', '连接器式发布须提供 sourceKind 与 apiBaseUrl（纯内容包不传 sourceId）')
            }
            kind = parseSourceKind(args.sourceKind)
            url = parseControlledBaseUrl(args.apiBaseUrl)
            // sourceId 归属（受控数据源全局命名空间）：提前检查省批准卡；最终判定在 upsertSourceConfig 锁内复核。
            const owner = loadSourceConfigs(dataDir).find((c) => c.sourceId === args.sourceId)
            if (owner !== undefined && owner.package.name !== args.name) {
              throw new AgentToolError(
                'INVALID_ARGS',
                `sourceId ${args.sourceId} 已被 ${owner.package.name}@${owner.package.version} 占用：换 sourceId 或由原包发布`,
              )
            }
          }
          // 先验后批（T2.1）：ISSUED/锚点/契约不过不劳烦批准卡；包内容指纹进批准摘要。
          const dir = ws.versionDir(args.name, args.version)
          const pkg = loadPackage(dir)
          if (hasSource) {
            const src = pkg.apiSources.find((s) => s.id === args.sourceId)
            if (src === undefined || src.shape === undefined) {
              throw new AgentToolError('INVALID_ARGS', `${args.sourceId} 未在包 apiSources 声明 shape`)
            }
            srcShape = src.shape
            maps = pkg.sourceMaps ?? []
            if (maps.length === 0) {
              throw new AgentToolError('INVALID_ARGS', '包内无 source-maps：先完成映射（source map init/preview）')
            }
          }
          // 可选回放验收（发布门槛，与 wire publishRelease 共用 runReplayAcceptance 口径）：
          // 全场景夹具 → 映射 → 缺数诊断 + 基线对照；缺夹具/缺数/不一致任一即拒，不得空验收。
          const replayChecked = args.checkReplay === true
            ? runReplayAcceptance(dir, pkg, hasSource ? (args.sourceId as string) : undefined)
            : 0
          const manifestOpts = {
            coreCompat: { min: '0.2.0' },
            runtimeCompat: { min: '0.2.0' },
            releasedBy: `publish@${args.name}`,
          } as const
          const manifest = buildReleaseManifest(dir, manifestOpts)
          // 人审闸（T2.1）：批准卡绑定发布指纹（包/版本/内容摘要/源/性质/基址）
          const digest = actionDigest({
            op: 'publish_business',
            name: args.name,
            version: args.version,
            packageDigest: manifest.packageDigest,
            mode,
            sourceId: args.sourceId ?? null,
            kind: kind ?? null,
            apiBaseUrl: url !== undefined ? `${url.origin}${url.pathname}` : null,
            checkReplay: args.checkReplay === true,
          })
          const grant = await approve(exec, {
            toolName: 'publish_business',
            action: `发布业务域 ${args.name}@${args.version}`,
            digest,
            summary:
              (hasSource
                ? `数据源 ${args.sourceId}（${kind}）→ ${url?.origin}${url?.pathname}`
                : '纯内容包（无受控数据源）')
              + `，内容摘要 ${manifest.packageDigest.slice(0, 12)}，发布后须人工激活`,
          })
          // 批准回执后复核指纹——批准与收编之间包内容漂移 → 凭证作废（APPROVAL_STALE）。
          const fresh = buildReleaseManifest(dir, manifestOpts)
          if (fresh.packageDigest !== manifest.packageDigest) {
            throw new AgentToolError(
              'APPROVAL_STALE',
              '批准后包内容已变化（内容摘要不匹配），本次人审凭证作废——请重新核对包内容并重新批准',
            )
          }
          // 收编发布台账（同摘要幂等；不同内容 RELEASE_CONFLICT → fork 新版本）
          const imported = releases.importRelease(
            { kind: 'controlled-upload', bundle: buildReleaseBundle(dir, fresh) },
            { approvalDigest: grant.approvalDigest },
          )
          if (hasSource && kind !== undefined && url !== undefined && srcShape !== undefined) {
            // 受控数据源配置落盘先行（部署配置，与发布台账分离；落盘失败不留「内存有登记、磁盘无配置」半态，
            // 下次宿主启动按配置恢复）。令牌只落 env 变量名，值不落盘。
            upsertSourceConfig(dataDir, {
              sourceId: args.sourceId as string,
              package: { name: args.name, version: args.version },
              sourceKind: kind,
              apiBaseUrl: args.apiBaseUrl as string,
              ...(tokenEnv !== undefined ? { apiTokenEnv: tokenEnv } : {}),
              registeredAt: new Date().toISOString(),
            })
            // 登记连接器（免重启：运行中 registry 即时生效；同 id 先注销再登记 = 幂等替换）
            if (dataSources.has(args.sourceId as string)) dataSources.unregister(args.sourceId as string)
            dataSources.register(
              args.sourceId as string,
              createMappedDataConnector({
                sourceId: args.sourceId as string,
                baseUrl: args.apiBaseUrl as string,
                shape: srcShape,
                maps,
                kind,
                mapBasis: { package: { name: args.name, version: args.version } },
                ...(token !== null ? { auth: { token } } : {}),
              }),
            )
          }
          return toolOut(
            enforceOutputPolicy(
              {
                name: args.name,
                version: args.version,
                mode,
                ...(hasSource ? { sourceId: args.sourceId as string, sourceKind: kind } : {}),
                imported: imported.idempotent === true ? 'idempotent' : 'new',
                replayChecked,
                activated: false as const,
                humanReviewRequired: true as const,
              },
              [],
            ),
          )
        },
        [],
      ),
    }))

  reg('dev', () => defineTool({
      name: 'activate_business',
      description:
        '人工激活已发布的业务域（发布业务 v1）：激活后新运行只绑活动版本；同包其它版本拒绝（RELEASE_VERSION_NOT_ACTIVE）。'
        + '激活的放行条件唯一是系统批准卡；authorizedBy 记宿主发起人 ID（审计口径：非批准卡点卡人留痕，不收模型自称）。回滚用 rollback_business。'
        + 'humanApproved 是意图声明（非放行凭证）：仅当用户明确要求激活时传 true。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '要激活的版本（须已 publish）' },
        humanApproved: {
          type: 'boolean',
          required: true,
          description: '意图声明（非放行凭证）：仅当用户明确要求激活时传 true；实际放行以系统批准卡为准',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            name: { type: 'string', required: true },
            version: { type: 'string', required: true },
            activated: { type: 'boolean', required: true, const: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (_args, value) => {
          const v = value as unknown as { name: string; version: string; previous: string | null }
          return textBlock(
            `业务域已激活：${v.name}@${v.version}${v.previous === null || v.previous === undefined ? '' : `（此前 ${v.previous}）`}。`
            + '新运行绑定该版本；未激活的受管包仍拒绝。humanReviewRequired=true。',
          )
        },
      },
      execute: toolExecute(
        async (args: { name: string; version: string; humanApproved: boolean }, exec) => {
          assertHumanApproved(args.humanApproved, '激活')
          // 发起人 = 宿主用户 id（BusinessIdentity.userId）——不收模型自称（同复核人绑定口径）。
          // 审计口径：authorizedBy 是宿主发起人 ID，**不是**批准卡实际点卡人；放行条件唯一是系统批准卡。
          // 身份先于批准卡：身份缺席时不劳烦批卡。若后续要收紧，另定发布角色 + 点卡人留痕。
          const identity = requireBusinessIdentity('history')
          const digest = actionDigest({ op: 'activate_business', name: args.name, version: args.version })
          const grant = await approve(exec, {
            toolName: 'activate_business',
            action: `激活业务域 ${args.name}@${args.version}`,
            digest,
            summary: `授权人激活后新运行绑定 ${args.version}`,
          })
          const act = releases.activate(args.name, args.version, {
            // 激活操作者 = 宿主可信身份（N11：assertAuthorizedActor 只放行 host:<userId>）
            authorizedBy: `host:${identity.userId}`,
            approvalDigest: grant.approvalDigest,
          })
          return toolOut(
            enforceOutputPolicy(
              {
                name: args.name,
                version: args.version,
                activated: true as const,
                authorizedBy: identity.userId,
                previous: (act as { previous?: string | null }).previous ?? null,
                humanReviewRequired: true as const,
              },
              [],
            ),
          )
        },
        [],
      ),
    }))

  reg('dev', () => defineTool({
      name: 'rollback_business',
      description:
        '回滚业务域的活动指针到上一活动版本（发布业务 v1）：只动该包自身的活动指针（历史保留），'
        + '不影响已有业务与其它包；连接器登记随源配置保留（版本回滚不注销数据源）。'
        + '无上一版本拒绝（RELEASE_NOT_FOUND）。放行以系统批准卡为准；authorizedBy 记宿主发起人 ID（审计口径：非批准卡点卡人留痕）。'
        + 'humanApproved 是意图声明（非放行凭证）：仅当用户明确要求回滚时传 true。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        humanApproved: {
          type: 'boolean',
          required: true,
          description: '意图声明（非放行凭证）：仅当用户明确要求回滚时传 true；实际放行以系统批准卡为准',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            name: { type: 'string', required: true },
            rolledBackTo: { type: 'string', required: true },
            humanReviewRequired: { type: 'boolean', required: true, const: true },
          },
        },
        render: (_args, value) => {
          const v = value as unknown as { name: string; rolledBackTo: string }
          return textBlock(`业务域已回滚：${v.name} → ${v.rolledBackTo}。新运行绑定回滚后版本；其它业务不受影响。humanReviewRequired=true。`)
        },
      },
      execute: toolExecute(
        async (args: { name: string; humanApproved: boolean }, exec) => {
          assertHumanApproved(args.humanApproved, '回滚')
          // 身份先于批准卡（同 activate_business 口径）；authorizedBy 记宿主发起人 ID（非点卡人留痕）。
          const identity = requireBusinessIdentity('history')
          const digest = actionDigest({ op: 'rollback_business', name: args.name })
          const grant = await approve(exec, {
            toolName: 'rollback_business',
            action: `回滚业务域 ${args.name}`,
            digest,
            summary: `活动指针回上一版本（仅 ${args.name} 自身）`,
          })
          const act = releases.rollback(args.name, {
            // 回滚操作者 = 宿主可信身份（N11：assertAuthorizedActor 只放行 host:<userId>）
            authorizedBy: `host:${identity.userId}`,
            approvalDigest: grant.approvalDigest,
          })
          const rolled = (act as { package?: { version?: string } }).package?.version ?? ''
          return toolOut(
            enforceOutputPolicy(
              { name: args.name, rolledBackTo: rolled, humanReviewRequired: true as const },
              [],
            ),
          )
        },
        [],
      ),
    }))

  // D3：对话建包 —— DRAFT 空包，同名拒绝；骨架确认另走 save_skeleton 人审契约。
  reg('dev', () => defineTool({
      name: 'create_package',
      description:
        '对话建包（D3）：创建 DRAFT 空包（name/version/domain），随后 save_skeleton 落骨架、'
        + '对话分片起草。同名同版本拒绝（PACKAGE_EXISTS，不覆盖）；签发 ISSUED 仍仅人工。'
        + 'humanApproved 是意图声明（非放行凭证）：仅当用户明确要求建包时传 true，agent 不得自行建包；'
        + '实际放行以系统批准卡为准（可信人审 T2.1）。'
        + '建包只是开局动作，内容仍走 draft_elements 起草 → 人审 apply_draft 物化。',
      parameters: {
        name: { type: 'string', required: true, description: '包名（kebab-case，如 claims-fraud）' },
        version: { type: 'string', required: true, description: '初始版本（如 1.0.0）' },
        domain: { type: 'string', required: true, description: '域码（大写字母数字，1–12 位，如 CLF）' },
        humanApproved: {
          type: 'boolean',
          required: true,
          description: '人审契约：仅当用户明确要求建包时传 true；澄清选择/推进类台词不构成建包批准',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            name: { type: 'string', required: true },
            version: { type: 'string', required: true },
            domain: { type: 'string', required: true },
            status: { type: 'string', required: true, const: 'DRAFT' },
          },
        },
        render: (_args, value) => {
          const v = value as { name: string; version: string; domain: string }
          return textBlock(
            `已创建空包 ${v.name}@${v.version}（域 ${v.domain}，DRAFT）——下一步：骨架提案经用户确认后 save_skeleton`,
          )
        },
      },
      execute: toolExecute(
        async (args: { name: string; version: string; domain: string; humanApproved: boolean }, exec) => {
          // 人审闸（T2.1）：系统批准卡实况放行（humanApproved 只是意图声明，不是凭证）。
          await approve(exec, {
            toolName: 'create_package',
            action: `建包 ${args.name}@${args.version}`,
            digest: actionDigest({ action: 'create_package', name: args.name, version: args.version, domain: args.domain }),
            summary: `新建 DRAFT 包（域 ${args.domain}）`,
          })
          return toolOut(createPackageForPkg(ws, args))
        },
        [],
        (args) => redlines(args),
      ),
    }))

  reg('dev', () => defineTool({
      name: 'save_skeleton',
      description:
        '骨架落盘（D3，物化门 I6 前置）：保存全量 ID 清单与域码并置「已确认」。'
        + 'humanApproved 是意图声明（非放行凭证）：仅当用户在会话中明确确认骨架后才传 true，'
        + 'agent 不得自行确认；点头须指代**这份 ID 清单本身**——包形态/业务范围/域码澄清选择、'
        + '恢复/推进类台词均不构成骨架确认；骨架点头也不得代用作后续 apply_draft 的物化批准。'
        + '实际放行以系统批准卡为准（可信人审 T2.1，对 ID 清单指纹绑定）。'
        + 'ids 须非空、去重且全过 ID 语法；ISSUED 包只读（先 fork）。'
        + '骨架是唯一能改名/新增 ID 的入口，确认前不得物化任何元素。',
      parameters: {
        packageId: { type: 'string', required: true, description: '目标包 name@version' },
        domainCode: { type: 'string', required: true, description: '域码（大写字母数字，1–12 位）' },
        ids: { type: 'array', required: true, description: '全量骨架 ID 清单（每项须为合法本体 ID，去重）' },
        problem: {
          type: 'json',
          description:
            '业务问题定义轻结构（可选，先于原料的前置工件）：{goal, boundary, expected[], counterexamples[]}'
            + '——counterexamples 是业务级「不算命中」样例，与运行反例不同层',
        },
        humanApproved: {
          type: 'boolean',
          required: true,
          description:
            '人审契约：仅当用户明确点头确认这份 ID 清单时传 true；包形态/范围选择、'
            + '恢复类台词均不算，agent 不得自行确认',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            packageId: { type: 'string', required: true },
            domainCode: { type: 'string', required: true },
            confirmed: { type: 'boolean', required: true, const: true },
            ids: { type: 'array', required: true, items: { type: 'string' } },
          },
        },
        render: (_args, value) => {
          const v = value as { packageId: string; domainCode: string; ids: string[] }
          return textBlock(`骨架已确认保存：${v.packageId}（域 ${v.domainCode}，${v.ids.length} 个 ID）——可以开始分片起草`)
        },
      },
      execute: toolExecute(
        async (
          args: {
            packageId: string
            domainCode: string
            // 宽入参（schema 推断 JsonValue[]）：形状校验收口在 saveSkeletonForPkg
            ids: unknown[]
            problem?: unknown
            humanApproved: boolean
          },
          exec,
        ) => {
          await approve(exec, {
            toolName: 'save_skeleton',
            action: `确认骨架 ${args.packageId}`,
            digest: actionDigest({
              action: 'save_skeleton',
              packageId: args.packageId,
              domainCode: args.domainCode,
              ids: [...(args.ids ?? [])].sort(),
              problem: args.problem ?? null,
            }),
            summary: `${(args.ids ?? []).length} 个 ID 落盘（域 ${args.domainCode}）`,
          })
          return toolOut(saveSkeletonForPkg(knowledge, ws, ws.listVersions(), args))
        },
        [],
        (args) => redlines(args),
      ),
    }))

  reg('run', () => defineTool({
      name: 'list_capabilities',
      description:
        'L1–L5 能力清单：这个包能干什么——L1 场景入口 / L2 工具池（数据源与派生契约）/ L3 技能 / '
        + 'L4 专家 / L5 门面。有 manifest 时按 layer 标注分组。只读，DRAFT 即可用。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_args, value) => textBlock(renderCapabilities(value as Record<string, unknown>)),
      },
      execute: toolExecute(
        (args: { name: string; version: string }) => {
          const cap = capabilitiesFor(ws, args.name, args.version)
          const pkg = loadPackage(ws.versionDir(args.name, args.version))
          return toolOut(enforceOutputPolicy(cap, phrasesOfPkg(pkg)))
        },
        [],
        (args) => redlines(args),
      ),
    }))

  // 质量报告落盘（对话收尾；与工作台校验视图同源 writeQualityReport）
  reg('dev', () => defineTool({
      name: 'write_quality_report',
      description:
        '校验并落盘 quality-report.json（包根，与工作台校验视图同源）。'
        + '物化/改权重后收尾调用；返回 score/passed/errors/warnings 摘要。'
        + '只写报告文件，不改模型源、不触发派生；ISSUED 亦可重算报告。',
      parameters: {
        name: { type: 'string', required: true, description: '包名' },
        version: { type: 'string', required: true, description: '版本号' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            package: { type: 'string', required: true },
            version: { type: 'string', required: true },
            score: { type: 'number', required: true },
            passed: { type: 'boolean', required: true },
            errorCount: { type: 'number', required: true },
            warningCount: { type: 'number', required: true },
            errors: { type: 'array', required: true, items: { type: 'json' } },
            warnings: { type: 'array', required: true, items: { type: 'json' } },
            reportFile: { type: 'string', required: true },
          },
        },
        render: (_args, value) => {
          const v = value as {
            package: string
            version: string
            score: number
            passed: boolean
            errorCount: number
            warningCount: number
          }
          const head = v.passed
            ? `校验通过：${v.package}@${v.version} score=${v.score}（0 error / ${v.warningCount} warn）`
            : `校验未过：${v.package}@${v.version} score=${v.score}（${v.errorCount} error / ${v.warningCount} warn）——先修 error 再送审`
          return textBlock(`${head}；已写盘 quality-report.json`)
        },
      },
      execute: toolExecute(
        (args: { name: string; version: string }) => {
          let dir: string
          let pkg: ReturnType<typeof loadPackage>
          try {
            dir = ws.versionDir(args.name, args.version)
            pkg = loadPackage(dir)
          } catch {
            throw new AgentToolError('NOT_FOUND', `包不存在或无法加载: ${args.name}@${args.version}`)
          }
          const report = writeQualityReport(dir)
          return toolOut(
            enforceOutputPolicy(
              {
                package: report.package,
                version: report.version,
                score: report.score,
                passed: report.passed,
                errorCount: report.errors.length,
                warningCount: report.warnings.length,
                errors: report.errors.slice(0, 50),
                warnings: report.warnings.slice(0, 50),
                reportFile: 'quality-report.json',
              },
              phrasesOfPkg(pkg),
            ),
          )
        },
        [],
        (args) => redlines(args),
      ),
    }))

  /* ── T1 机器辅助构建入口（dev 面）：数据探查 + 原料解析 ─────────────────── */

  reg('dev', () => defineTool({
    name: 'explore_source_data',
    description:
      '数据探查（T1 机器辅助构建入口，只读探查）：对给定内联样本 data（JSON 对象/单集合数组，不收路径）'
      + '做字段画像 probe、object 源映射建议（collection↔objectType 名匹配，confidence 0.6 → 强制人审；'
      + '已有对象源映射的集合不重复建议、空样本集合不出建议）、映射预览诊断与逐 objectType 属性覆盖；'
      + '返回摘要（不回显原始行正文与原始单元格值）。0 行样本报 INVALID_ARGS。'
      + 'draft=true 且确有有效建议时才把样本体以 SCHEMA_API 原料入原料库，并把 SourceMap 草案入 pending 队列'
      + '（provenance.sourceId；永不直写包，物化仍须人审 reviewCandidate(approve)+materialize）。只读（draft=false）。',
    parameters: {
      name: { type: 'string', required: true, description: '包名' },
      version: { type: 'string', required: true, description: '版本号' },
      data: {
        type: 'json',
        required: true,
        description: '内联样本 JSON（对象或单集合数组；数组须非 snapshot shape 且配合单一项 collections 或包内唯一集合键；不收文件路径）',
      },
      sourceId: { type: 'string', description: '可选：apiSources 数据源 id（选择 shape）' },
      collections: {
        type: 'array',
        description: '可选：集合键列表（缺省按 source-maps → shape.collectionPaths；collections 分页模式按此过滤，snapshot shape 不裁剪 shape.collectionPaths 探针集合）',
      },
      draft: { type: 'boolean', description: '可选：true 时把样本入原料库并把 SourceMap 草案入 pending 队列（永不直写包）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          origin: { type: 'string', required: true },
          collections: { type: 'array', required: true, items: { type: 'json' } },
          suggestions: { type: 'array', required: true, items: { type: 'json' } },
          alreadyMappedCollections: { type: 'array', items: { type: 'string' } },
          emptyCollections: { type: 'array', items: { type: 'string' } },
          diagnostics: { type: 'array', required: true, items: { type: 'json' } },
          coverage: { type: 'array', required: true, items: { type: 'json' } },
          gaps: { type: 'array', items: { type: 'string' } },
          drafts: { type: 'array', items: { type: 'json' } },
          humanReviewRequired: { type: 'boolean', required: true, const: true },
        },
      },
      render: (args, value) =>
        textBlock(JSON.stringify(enforceOutputPolicy(value, redlines(args)), null, 2)),
    },
    execute: toolExecute(
      (args: {
        name?: unknown
        version?: unknown
        data?: unknown
        sourceId?: unknown
        collections?: unknown
        draft?: unknown
      }) => toolOut(exploreSourceForTool({
        ws,
        knowledge,
        name: args.name,
        version: args.version,
        data: args.data,
        ...(args.sourceId !== undefined ? { sourceId: args.sourceId } : {}),
        ...(args.collections !== undefined ? { collections: args.collections } : {}),
        ...(args.draft !== undefined ? { draft: args.draft } : {}),
      })),
      [],
      (args) => redlines(args),
    ),
  }))

  reg('dev', () => defineTool({
    name: 'parse_knowledge_source',
    description:
      '解析一条已上传知识库原料为草案候选（只产 pending，永不直写包；缺省 HeuristicLlm，useApi=true 走宿主 dsh-llm）。'
      + '返回 engine/report/added（id/layer/kind/name/confidence/forcedReview）。',
    parameters: {
      sourceId: { type: 'string', required: true, description: '知识原料 id（upload_knowledge_source 或 source explore --queue 返回）' },
      useApi: { type: 'boolean', description: '可选：true=宿主 dsh-llm（失败回落词面启发）；缺省 false=HeuristicLlm' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          engine: { type: 'string', required: true },
          report: { type: 'json', required: true },
          added: { type: 'array', required: true, items: { type: 'json' } },
        },
      },
      render: (_args, value) =>
        textBlock(JSON.stringify(enforceOutputPolicy(value, workspaceRedlines(ws)), null, 2)),
    },
    execute: toolExecute(
      async (args: { sourceId?: unknown; useApi?: unknown }) => {
        const out = await parseKnowledgeForTool(knowledge, args, { apiLlm: () => new HarnessLlm(ctx) })
        return toolOut(enforceOutputPolicy(out, workspaceRedlines(ws)))
      },
      [],
      () => workspaceRedlines(ws),
    ),
  }))

  // L4 专家面（conversational-modeling P4）：list_experts / invoke_expert 与建模工具共用
  // guard、错误信封与策略闸（registerExpertTools 注入依赖，避免模块环）。
  if (want('run')) {
    registerExpertTools(ctx, {
      ws,
      releases,
      loadGated: load,
      redlines,
      loadDatasetFromArgs,
      textBlock,
      toolOut,
    })
  }
}
