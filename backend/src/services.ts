/**
 * Host half of the dsh-onto unified backend bundle.
 *
 * Owns every dsh-onto wire namespace in one bundle:
 * - `ontoWorkspace` — 包管理（创建/fork/签发状态机/导入导出）
 * - `ontoModel`     — O1/O2/O3 模型读写 + YAML 源文件通道
 * - `ontoValidate`  — 校验器（quality-report）
 * - `ontoDerive`    — 派生链 + 加载门禁（DERIVED_DRIFT）
 * - `ontoKnowledge` — 知识库（原料/解析/人审队列/物化）
 * - `ontoRuntime`   — 场景执行（排除→打分→叙述→三层审计→人审字段）
 * - `ontoSource`    — 接入面（采样/映射预览/生成插件/回放；纯逻辑在 source-face.ts）
 *
 * Persistence: 业务本体包是文件系统一等交付物，工作区在
 * `<profileDir>/onto/workspace/packages/<name>/<version>/`；
 * 知识库队列在 `<profileDir>/onto/knowledge/`。
 *
 * `@deepseek-ai/cordis` 与 `@deepseek-ai/dsh-typert-protocol` 用 `link:`
 * 指向 harness 物理路径（与宿主共享 cordis 模块实例）。
 * @module @dsh-onto/backend
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteErrorDetailsMap } from '@deepseek-ai/dsh-typert-protocol'
import {
  HarnessLlm,
  OntoRuntime,
  bindRemoteExports,
  businessPolicy,
  resolveDataDir,
} from '@dsh-onto/runtime'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  KStore,
  KnowledgeStore,
  PackageWorkspace,
  SOURCE_TYPES,
  assertIssueReady,
  buildQualityReport,
  buildRunRecord,
  certifyElement,
  collectReviewMetrics,
  compareRunRecords,
  derivePackage,
  exploreSourceRows,
  generatePlugin,
  isInsideDir,
  isSafeRelPath,
  isSafeRunId,
  listExperienceNotes,
  loadExperienceNote,
  loadPackage,
  loadRunRecord,
  listRunRecords,
  packageCertificationRollup,
  packageCertificationStates,
  visibleElementIdsForScope,
  pairVersionElements,
  readPackageMeta,
  reviewExperienceNote,
  runReplay,
  runScenario,
  savePackage,
  saveRunRecord,
  verifyDerived,
  writeQualityReport,
  type KnowledgeSourceRecord,
  type DraftCandidate,
  type DerivedManifest,
  type KDraftCandidate,
  type KTargetKind,
  type KnowledgeIndex,
  type KnowledgeTagEntry,
  type KnowledgeVersionManifest,
  type KnowledgeVersionView,
  type DataBasisInput,
  type ModelGraph,
  type OntologyPackage,
  type PackageArchiveKnowledge,
  type PackageMeta,
  type QualityReport,
  type ReplayReport,
  type ReviewMetricsResult,
  type RunDiff,
  type RunRecord,
  type RuntimeDataset,
  type ScenarioRunResult,
  type SkeletonRecord,
  type SourceExplorationReport,
  type SourceMapPreviewResult,
  type SourceType,
  type JsonValue,
} from '@dsh-onto/core'
import { invalidateSkillCatalog } from './agent-hooks.js'
import { buildGraphForTool } from './model-face.js'
import {
  generateRequestToInput,
  previewRowsFor,
  probeRowsReport,
  replayRequestToInput,
  requireInsideFence,
  sampleRowsFor,
  type GenerateWireRequest,
  type ProbeReport,
  type ReplayWireRequest,
  type SourceProbeRequest,
} from './source-face.js'
import { AgentToolError } from './agent-policy.js'
import { dataSources } from './data-sources.js'
import { actionStoreFor, type ActionProposal, type ReviewDecision, type StoredActionRecord } from './action-store.js'

/** 与 runtime 同源的 wire 错误 details（模块 augmentation 必须类型一致）。 */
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

// resolveDataDir / OntoRuntime live in @dsh-onto/runtime (M2); re-export for backend hosts.
export { resolveDataDir, OntoRuntime }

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
  if (code === 'K_ISSUE_REQUIRES_HUMAN' || code === 'K_BAD_TRANSITION') {
    return ontoError('onto/readonly', message, code || undefined)
  }
  if (code === 'PACKAGE_EXISTS') return ontoError('onto/conflict', message, code || undefined)
  if (code.startsWith('ISSUE_GATE')) return ontoError('onto/issue-gate', message, code || undefined)
  // K 签发态门禁（三层本体收口）：包签发被 K 绑定挡住 = 签发门禁语义（不是普通参数错）
  if (code === 'KNOWLEDGE_REF_UNISSUED' || code === 'KNOWLEDGE_REF_UNRESOLVED') {
    return ontoError('onto/issue-gate', message, code || undefined)
  }
  if (code === 'DERIVED_DRIFT' || code === 'K_VERSION_DRIFT') return ontoError('onto/drift', message, code || undefined)
  if (/not found|NOT_FOUND/.test(code + message)) return ontoError('onto/not-found', message, code || undefined)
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

async function guardAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    throw toRemoteError(e)
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * ontoWorkspace —— 包管理与签发状态机
 * ═══════════════════════════════════════════════════════════════════════════ */

declare module '@deepseek-ai/cordis' {
  interface Context {
    ontoWorkspace: OntoWorkspace
    ontoModel: OntoModel
    ontoValidate: OntoValidate
    ontoDerive: OntoDerive
    ontoKnowledge: OntoKnowledge
    ontoRuntime: OntoRuntime
    ontoSource: OntoSource
  }
}

/**
 * 认证徽章可见面（断链⑨，上墙时传调用方可见面）：按调用方身份切片裁剪（P1-4 授权切片：
 * businessPolicy dataScope.objectTypes → core visibleElementIdsForScope，Auto Ontology
 * all-or-nothing 同判）。显式 visibleIds 只能**收窄**不得放宽——与身份面求交（fail-closed，
 * 调用方声明不得越权放行身份外元素）；身份缺席/不限域时显式面独立生效。
 * 返回 undefined = 不限域/身份缺席（全量，现状行为不变）。
 */
function certVisibleFace(
  pkg: OntologyPackage,
  explicit: string[] | undefined,
): ((el: { id?: string }) => boolean) | undefined {
  const types = businessPolicy.resolveIdentity()?.dataScope.objectTypes
  const face = visibleElementIdsForScope(pkg, types)
  if (!Array.isArray(explicit)) return face === null ? undefined : (el) => face.has(el.id ?? '')
  return (el) => explicit.includes(el.id ?? '') && (face === null || face.has(el.id ?? ''))
}

export class OntoWorkspace extends TypertRemoteService {
  readonly ws: PackageWorkspace
  private readonly dataDir: string

  constructor(ctx: Context) {
    super(ctx, 'ontoWorkspace')
    bindRemoteExports(this, ctx)
    this.dataDir = resolveDataDir(ctx)
    this.ws = new PackageWorkspace(join(this.dataDir, 'workspace'))
  }

  @Remote('listVersions')
  async remoteExportListVersions(): Promise<Array<{ name: string; version: string; status: string; domain: string; dir: string }>> {
    return guard(() => this.ws.listVersions())
  }

  @Remote('reviewMetrics')
  async remoteExportReviewMetrics(request?: { package?: string }): Promise<ReviewMetricsResult> {
    return guard(() => {
      const rawPkg = request?.package
      if (rawPkg !== undefined && (typeof rawPkg !== 'string' || rawPkg.trim() === '')) {
        throw ontoError('onto/bad-request', 'reviewMetrics: package 须为非空字符串')
      }
      // trim 后校验与过滤一致（' aml-analysis ' 与 'aml-analysis' 同口径）
      const pkg = typeof rawPkg === 'string' ? rawPkg.trim() : undefined
      // 只读聚合：core 同源 IO 装配（不构造 KnowledgeStore/mkdir）；坏队列 PACKAGE_MALFORMED → onto/bad-request
      return collectReviewMetrics(this.ws, {
        dataDir: this.dataDir,
        ...(pkg !== undefined ? { package: pkg } : {}),
        now: new Date().toISOString(),
      })
    })
  }

  @Remote('createPackage')
  async remoteExportCreatePackage(request: { name: string; version: string; domain: string }): Promise<{ dir: string }> {
    return guard(() => {
      if (!request?.name || !request?.version || !request?.domain) {
        throw ontoError('onto/bad-request', 'name/version/domain required')
      }
      const dir = this.ws.createPackage(request)
      invalidateSkillCatalog()
      return { dir }
    })
  }

  @Remote('forkVersion')
  async remoteExportForkVersion(request: { name: string; fromVersion: string; toVersion: string }): Promise<{ dir: string }> {
    return guard(() => {
      if (!request?.name || !request?.fromVersion || !request?.toVersion) {
        throw ontoError('onto/bad-request', 'name/fromVersion/toVersion required')
      }
      const dir = this.ws.forkVersion(request.name, request.fromVersion, request.toVersion)
      invalidateSkillCatalog()
      return { dir }
    })
  }

  @Remote('transition')
  async remoteExportTransition(request: {
    name: string
    version: string
    to: 'DRAFT' | 'IN_REVIEW' | 'ISSUED'
    issuedBy?: string
    note?: string
  }): Promise<{ status: string }> {
    return guard(() => {
      if (!request?.name || !request?.version || !request?.to) {
        throw ontoError('onto/bad-request', 'name/version/to required')
      }
      const dir = this.ws.versionDir(request.name, request.version)
      // 签发门禁：校验 0 错 + 场景/规则非空 + 派生 + 加载门禁（空壳包/坏包不得签发）。
      const gate = request.to === 'ISSUED' ? assertIssueReady(dir) : null
      this.ws.transition(request.name, request.version, request.to, request.issuedBy, request.note)
      invalidateSkillCatalog()
      // 状态迁移会改写 package.yaml（issueRecord/状态位）→ 同事务重派生，
      // 否则签发/送审即 DERIVED_DRIFT，包立刻不可加载（实测 P0）。
      try {
        derivePackage(dir)
      } catch (e) {
        throw ontoError(
          'onto/drift',
          `状态已迁移到 ${request.to}，但重派生失败（请在校验派生页手动 derive）：${e instanceof Error ? e.message : String(e)}`,
        )
      }
      return { status: request.to, ...(gate ? { gate } : {}) }
    })
  }

  @Remote('exportVersion')
  async remoteExportExportVersion(request: { name: string; version: string }): Promise<{ archive: { format: 'dsh-onto-package/1'; meta: PackageMeta; files: Record<string, string>; knowledge?: PackageArchiveKnowledge } }> {
    return guard(() => ({ archive: this.ws.exportVersion(request.name, request.version) }))
  }

  @Remote('importVersion')
  async remoteExportImportVersion(request: {
    archive: {
      meta: PackageMeta
      files: Record<string, string>
      /** 归档随行 K 快照（绑定包自包含；三层本体收口）。 */
      knowledge?: PackageArchiveKnowledge
    }
  }): Promise<{ dir: string }> {
    return guard(() => {
      if (!request?.archive?.meta?.name) throw ontoError('onto/bad-request', 'archive required')
      const dir = this.ws.importVersion(request.archive)
      invalidateSkillCatalog()
      return { dir }
    })
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * ontoModel —— O1/O2/O3 模型读写（建模面底层）
 * ═══════════════════════════════════════════════════════════════════════════ */

export class OntoModel extends TypertRemoteService {
  private readonly ws: PackageWorkspace
  private readonly knowledge: KnowledgeStore

  constructor(ctx: Context) {
    super(ctx, 'ontoModel')
    bindRemoteExports(this, ctx)
    const dataDir = resolveDataDir(ctx)
    this.ws = new PackageWorkspace(join(dataDir, 'workspace'))
    this.knowledge = new KnowledgeStore(dataDir)
  }

  private dirOf(name: string, version: string): string {
    return this.ws.versionDir(name, version)
  }

  @Remote('load')
  async remoteExportLoad(request: { name: string; version: string }): Promise<{ pkg: OntologyPackage }> {
    return guard(() => ({ pkg: loadPackage(this.dirOf(request.name, request.version)) }))
  }

  /**
   * 认证三态聚合（吸收清单 P0-3 二轮深比）：certified/partial/pending + 计数 + 元素逐条状态面。
   * 单点口径在 core certificationRollup / packageCertificationStates（stale 计未认证）；
   * wire 包一层防客户端双实现漂移（客户端不得自算 digest）。
   * 可见面（断链⑨，上墙时传调用方可见面）：显式 visibleIds = 显式面优先；未给时按调用方
   * 身份切片裁剪（P1-4 授权切片：dataScope.objectTypes → 认证四面可见 id，Auto Ontology
   * all-or-nothing 同判）；identity 缺席/不限域 = 全量（现状行为不变）。
   */
  @Remote('certificationSummary')
  async remoteExportCertificationSummary(request: {
    name: string
    version: string
    /** 调用方可见元素 ID 面（可选）：给出时不可见元素不计入 total/certified/elements。 */
    visibleIds?: string[]
  }): Promise<{
    status: 'certified' | 'partial' | 'pending'
    certified: number
    total: number
    /** 元素认证徽章面（断链⑧）：四面逐元素三态（stale 带原认证人）；随可见面同口径过滤。 */
    elements: Array<{ id: string; status: 'none' | 'certified' | 'stale'; by?: string; at?: string; note?: string }>
  }> {
    return guard(() => {
      const visibleIds = request.visibleIds
      if (visibleIds !== undefined && visibleIds !== null) {
        // 与 validateEntities 同口径（trim 非空）：空白串混入会静默少计 total 出误导徽章，拒收。
        if (!Array.isArray(visibleIds) || visibleIds.some((i) => typeof i !== 'string' || i.trim() === '')) {
          throw new AgentToolError('INVALID_ARGS', 'visibleIds 须为非空字符串数组（调用方可见元素 ID 面）')
        }
      }
      const pkg = loadPackage(this.dirOf(request.name, request.version))
      const visibleEl = certVisibleFace(pkg, Array.isArray(visibleIds) ? visibleIds : undefined)
      const visible = visibleEl === undefined ? {} : { visible: (el: { id?: string }) => visibleEl(el) }
      return {
        ...packageCertificationRollup(pkg, visible),
        elements: packageCertificationStates(pkg, visible),
      }
    })
  }

  /**
   * 元素级认证（吸收清单 P0-3）：人工给单条对象/规则/模板盖「专家已审」章——digest 绑定内容
   * （编辑即 CERT_STALE 失效）；认证人须非 agent/llm（CERT_BY_AGENT，认定在人工）。
   * 写盘 + 重派生（防盖章即 DERIVED_DRIFT）；ISSUED 只读守卫在 savePackage 内（改须 fork 新版本）。
   */
  @Remote('certify')
  async remoteExportCertify(request: {
    name: string
    version: string
    elementId: string
    by: string
    note?: string
  }): Promise<{
    ok: true
    elementId: string
    by: string
    at: string
    status: 'certified' | 'partial' | 'pending'
    certified: number
    total: number
  }> {
    return guard(() => {
      const dir = this.dirOf(request.name, request.version)
      const pkg = loadPackage(dir)
      const faces = ['objects', 'scoreRules', 'exclusionRules', 'skillTemplates'] as const
      let stamped: { by: string; at: string } | undefined
      for (const face of faces) {
        const list = pkg[face] as unknown as Array<Record<string, unknown>>
        const idx = list.findIndex((el) => el.id === request.elementId)
        if (idx === -1) continue
        const next = certifyElement(list[idx], request.by, {
          ...(request.note !== undefined ? { note: request.note } : {}),
        }) as { certification: { by: string; at: string } }
        ;(pkg[face] as unknown as Array<unknown>)[idx] = next
        stamped = { by: next.certification.by, at: next.certification.at }
        break
      }
      if (stamped === undefined) {
        throw new AgentToolError('NOT_FOUND', `元素 ${request.elementId} 不在包四面（对象/打分/排除/模板）`)
      }
      // 认证位写盘改源文件 → 重派生，防盖章即 DERIVED_DRIFT（与 CLI package certify 同口径）
      savePackage(dir, pkg)
      derivePackage(dir)
      // 回执 rollup 同可见面口径（断链⑨）：上墙的认证进度只算调用方可见元素
      const reloaded = loadPackage(dir)
      const visibleEl = certVisibleFace(reloaded, undefined)
      const rollup = packageCertificationRollup(
        reloaded,
        visibleEl === undefined ? {} : { visible: (el: { id?: string }) => visibleEl(el) },
      )
      return {
        ok: true,
        elementId: request.elementId,
        by: stamped.by,
        at: stamped.at,
        status: rollup.status,
        certified: rollup.certified,
        total: rollup.total,
      }
    })
  }

  /**
   * 版本 diff（吸收清单 P2 二轮深比，BKN bkns/diff 配对语义）：
   * id 精确 → lineage 显式声明（lineageOf 唯一互指，无声明不猜）→ 按名 fallback；
   * 元素按四面（对象/打分/排除/模板）分别配对。
   * lineage 报告重叠（BKN "lineage reports that overlap up front"）：声明随行上墙——
   * 侧投影携带 lineageOf（有声明才落键，无声明不虚构），配对方式 via 逐行显式。
   */
  @Remote('diffVersions')
  async remoteExportDiffVersions(request: {
    name: string
    versionA: string
    versionB: string
  }): Promise<{
    pairs: Array<{
      kind: string
      via: 'id' | 'lineage' | 'name' | 'unpaired'
      /** lineage 声明未兑现（断链显式化）：声明目标 id 列表——悬空/歧义/被其他轮配走（双侧都列）。 */
      lineageUnfulfilled?: string[]
      a: { id: string; name?: string; lineageOf?: string } | null
      b: { id: string; name?: string; lineageOf?: string } | null
    }>
  }> {
    return guard(() => {
      const a = loadPackage(this.dirOf(request.name, request.versionA))
      const b = loadPackage(this.dirOf(request.name, request.versionB))
      const faces: Array<[string, Array<{ id: string; name?: string; lineageOf?: string }>, Array<{ id: string; name?: string; lineageOf?: string }>]> = [
        ['object', a.objects, b.objects],
        ['scoreRule', a.scoreRules, b.scoreRules],
        ['exclusionRule', a.exclusionRules, b.exclusionRules],
        ['skillTemplate', a.skillTemplates, b.skillTemplates],
      ]
      const side = (el: { id: string; name?: string; lineageOf?: string } | null) =>
        el === null
          ? null
          // 最小投影（契约卫生）：wire 只发 {id,name,lineageOf}——完整元素（attributes/
          // expression/certification 等）不随 diff 面透出，与声明返回契约一致。
          : {
              id: el.id,
              ...(el.name === undefined ? {} : { name: el.name }),
              ...(el.lineageOf === undefined ? {} : { lineageOf: el.lineageOf }),
            }
      const pairs = faces.flatMap(([kind, la, lb]) =>
        pairVersionElements(la, lb).map((p) => ({
          kind,
          via: p.via,
          ...(p.lineageUnfulfilled === undefined ? {} : { lineageUnfulfilled: p.lineageUnfulfilled }),
          a: side(p.a),
          b: side(p.b),
        })),
      )
      return { pairs }
    })
  }

  /** 画布数据源（conversational-modeling P1）：节点/边/issues/骨架 + revision 刷新信号。 */
  @Remote('getGraph')
  async remoteExportGetGraph(request: { name: string; version: string }): Promise<{ graph: ModelGraph }> {
    return guard(() => ({
      graph: buildGraphForTool({
        ws: this.ws,
        knowledge: this.knowledge,
        name: request.name,
        version: request.version,
      }),
    }))
  }

  @Remote('save')
  async remoteExportSave(request: { name: string; version: string; pkg: OntologyPackage }): Promise<{ ok: true }> {
    return guard(() => {
      const dir = this.dirOf(request.name, request.version)
      savePackage(dir, request.pkg)
      invalidateSkillCatalog()
      // P1-C：与 materialize D6 同口径——源已改即重派生，避免 UI 保存后立刻 DERIVED_DRIFT。
      try {
        derivePackage(dir)
      } catch (e) {
        throw ontoError('onto/drift', `源已保存但重派生失败，请在校验派生页手动 derive：${e instanceof Error ? e.message : String(e)}`)
      }
      return { ok: true as const }
    })
  }

  @Remote('readSources')
  async remoteExportReadSources(request: { name: string; version: string }): Promise<{ files: Record<string, string> }> {
    return guard(() => ({ files: this.ws.exportVersion(request.name, request.version).files }))
  }

  @Remote('writeSource')
  async remoteExportWriteSource(request: {
    name: string
    version: string
    relPath: string
    text: string
  }): Promise<{ ok: true }> {
    return guard(() => {
      // YAML 导入通道：写源文件前过 ISSUED 只读守卫
      const dir = this.dirOf(request.name, request.version)
      const meta = readPackageMeta(dir)
      if (meta.status === 'ISSUED') {
        throw ontoError('onto/readonly', `${meta.name}@${meta.version} is ISSUED (read-only)`)
      }
      // 防路径逃逸：与 importVersion 同一口径（isSafeRelPath：绝对/ADS 冒号/多级下钻拒绝）
      // ——round-13 复审：原实现只拦 `..`/前导 `/`/反斜杠，冒号可落 NTFS ADS 隐藏流。
      const full = join(dir, request.relPath)
      if (!isSafeRelPath(request.relPath) || !isInsideDir(dir, full)) {
        throw ontoError('onto/bad-request', 'illegal relPath')
      }
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, request.text, 'utf8')
      invalidateSkillCatalog()
      // P1-C：YAML 导入后同事务重派生（与 materialize D6 / save 同口径）。
      try {
        derivePackage(dir)
      } catch (e) {
        throw ontoError('onto/drift', `源已写入但重派生失败，请在校验派生页手动 derive：${e instanceof Error ? e.message : String(e)}`)
      }
      return { ok: true as const }
    })
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * ontoValidate / ontoDerive
 * ═══════════════════════════════════════════════════════════════════════════ */

export class OntoValidate extends TypertRemoteService {
  private readonly ws: PackageWorkspace

  constructor(ctx: Context) {
    super(ctx, 'ontoValidate')
    bindRemoteExports(this, ctx)
    this.ws = new PackageWorkspace(join(resolveDataDir(ctx), 'workspace'))
  }

  @Remote('validate')
  async remoteExportValidate(request: { name: string; version: string }): Promise<{ report: QualityReport }> {
    return guard(() => {
      const dir = this.ws.versionDir(request.name, request.version)
      return { report: writeQualityReport(dir) }
    })
  }

  @Remote('summary')
  async remoteExportSummary(request: { name: string; version: string }): Promise<{ report: QualityReport }> {
    return guard(() => {
      const dir = this.ws.versionDir(request.name, request.version)
      return { report: buildQualityReport(dir) }
    })
  }
}

export class OntoDerive extends TypertRemoteService {
  private readonly ws: PackageWorkspace

  constructor(ctx: Context) {
    super(ctx, 'ontoDerive')
    bindRemoteExports(this, ctx)
    this.ws = new PackageWorkspace(join(resolveDataDir(ctx), 'workspace'))
  }

  @Remote('derive')
  async remoteExportDerive(request: { name: string; version: string }): Promise<{ ok: true; sources: number; derived: number; sourceDigest: string }> {
    return guard(() => {
      const dir = this.ws.versionDir(request.name, request.version)
      const manifest = derivePackage(dir)
      return {
        ok: true as const,
        sources: manifest.sources.length,
        derived: manifest.derived.length,
        sourceDigest: manifest.sourceDigest,
      }
    })
  }

  @Remote('gate')
  async remoteExportGate(request: { name: string; version: string }): Promise<
    { ok: true; manifest: DerivedManifest } | { ok: false; code: string; reason: string }
  > {
    return guard(() => {
      const dir = this.ws.versionDir(request.name, request.version)
      return verifyDerived(dir) as { ok: true; manifest: DerivedManifest } | { ok: false; code: string; reason: string }
    })
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * ontoKnowledge —— 知识库：原料 / 解析 / 人审 / 物化
 * ═══════════════════════════════════════════════════════════════════════════ */

export class OntoKnowledge extends TypertRemoteService {
  private readonly store: KnowledgeStore
  private readonly k: KStore
  private readonly ws: PackageWorkspace

  constructor(ctx: Context) {
    super(ctx, 'ontoKnowledge')
    bindRemoteExports(this, ctx)
    const dataDir = resolveDataDir(ctx)
    this.store = new KnowledgeStore(dataDir)
    this.k = new KStore(dataDir)
    this.ws = new PackageWorkspace(join(dataDir, 'workspace'))
  }

  @Remote('uploadSource')
  async remoteExportUploadSource(request: {
    packageId: string
    sourceType: SourceType
    name: string
    content: string
  }): Promise<{ source: KnowledgeSourceRecord }> {
    return guard(() => ({ source: this.store.uploadSource(request) }))
  }

  @Remote('uploadSources')
  async remoteExportUploadSources(request: {
    packageId: string
    items: Array<{ sourceType: SourceType; name: string; content: string }>
  }): Promise<{ sources: KnowledgeSourceRecord[]; skipped: number; invalid: number }> {
    return guard(() => {
      if (!request?.packageId || !Array.isArray(request?.items) || request.items.length === 0) {
        throw ontoError('onto/bad-request', 'packageId and non-empty items required')
      }
      const sources: KnowledgeSourceRecord[] = []
      let skipped = 0 // sha256 幂等跳过
      let invalid = 0 // 形状非法（缺 name/content 或未知 sourceType）
      let attempted = 0
      for (const item of request.items) {
        if (!item?.name || !item?.content || !SOURCE_TYPES.includes(item.sourceType)) {
          invalid++
          continue
        }
        attempted++
        const before = this.store.listSources(request.packageId).length
        const rec = this.store.uploadSource({
          packageId: request.packageId,
          sourceType: item.sourceType,
          name: item.name,
          content: item.content,
        })
        // sha256 幂等：未新增则只计 skipped，不进 sources（避免接受/跳过双计）
        if (this.store.listSources(request.packageId).length === before) {
          skipped++
          continue
        }
        sources.push(rec)
      }
      if (attempted === 0) throw ontoError('onto/bad-request', 'no valid items')
      return { sources, skipped, invalid }
    })
  }

  @Remote('parseSource')
  async remoteExportParseSource(request: { sourceId: string; useApi?: boolean }): Promise<{
    added: DraftCandidate[]
    engine: 'deepseek' | 'heuristic'
    report: {
      received: number
      accepted: number
      idempotentSkipped: number
      invalidDropped: number
      engine: 'deepseek' | 'heuristic'
    }
  }> {
    return guardAsync(async () => {
      const { HeuristicLlm } = await import('@dsh-onto/core')
      // useApi=true → 宿主 harness dsh-llm（A2 收敛；core 自研 DeepSeek fetch 只留 CLI 离线路径）
      const llm = request.useApi ? new HarnessLlm(this.ctx) : new HeuristicLlm()
      const { added, engine, report } = await this.store.parseSource(request.sourceId, llm)
      return { added, engine, report }
    })
  }

  @Remote('listSources')
  async remoteExportListSources(request: { packageId?: string }): Promise<{ sources: KnowledgeSourceRecord[] }> {
    return guard(() => ({ sources: this.store.listSources(request?.packageId) }))
  }

  @Remote('listCandidates')
  async remoteExportListCandidates(request?: { packageId?: string; status?: string }): Promise<{ items: DraftCandidate[] }> {
    return guard(() => ({
      items: this.store.listCandidates({
        packageId: request?.packageId,
        status: request?.status as never,
      }),
    }))
  }

  @Remote('updateCandidate')
  async remoteExportUpdateCandidate(request: {
    id: string
    patch: { name?: string; payload?: Record<string, JsonValue>; rationale?: string; confidence?: number }
  }): Promise<{ candidate: DraftCandidate }> {
    return guard(() => {
      if (!request?.id || !request?.patch) throw ontoError('onto/bad-request', 'id and patch required')
      return { candidate: this.store.updateCandidate(request.id, request.patch) }
    })
  }

  @Remote('reviewCandidate')
  async remoteExportReviewCandidate(request: {
    id: string
    action: 'approve' | 'reject' | 'merge'
    mergeIntoName?: string
  }): Promise<{ candidate: DraftCandidate }> {
    return guard(() => {
      // P3b（实测）：红线候选的唯一载体是场景 forbiddenPhrases——「标记并入」目标必须
      // 命中该包任一版本的场景（ID 或名），否则记账成 merged 只会骗人（无载体、物化必失败）。
      if (request.action === 'merge') {
        const cand = this.store.getCandidate(request.id)
        if (cand.targetKind === 'RedLine') {
          const target = (request.mergeIntoName ?? '').trim()
          const scenarioIds: string[] = []
          let hit = false
          for (const v of this.ws.listVersions()) {
            if (v.name !== cand.packageId) continue
            try {
              for (const s of loadPackage(v.dir).scenarios) {
                scenarioIds.push(s.id)
                if (s.id === target || s.name === target) hit = true
              }
            } catch {
              /* 单版本读取失败不阻断其余版本的匹配 */
            }
          }
          if (!hit) {
            throw ontoError(
              'onto/bad-request',
              `红线候选只能并入场景（forbiddenPhrases 载体）：「${target}」不是该包任何版本的场景。可用场景：${[...new Set(scenarioIds)].join(', ') || '（该包尚无场景，红线暂无载体）'}`,
            )
          }
        }
      }
      return {
        candidate: this.store.reviewCandidate(request.id, request.action, {
          mergeIntoName: request.mergeIntoName,
          reviewedBy: 'workbench',
        }),
      }
    })
  }

  /** 对话开局骨架（P3/I6）：domainCode + 全量 ID 清单 + 确认态；骨架门在物化前置。 */
  @Remote('saveSkeleton')
  async remoteExportSaveSkeleton(request: {
    name: string
    version: string
    domainCode: string
    confirmed: boolean
    ids: string[]
    /** 业务问题定义轻结构（建模前置，issue #30 差量①）：{goal, boundary, expected[], counterexamples[]}。 */
    problem?: { goal?: string; boundary?: string; expected?: string[]; counterexamples?: string[] }
  }): Promise<{ skeleton: SkeletonRecord }> {
    return guard(() => {
      if (!request?.name || !request?.version || !Array.isArray(request?.ids)) {
        throw ontoError('onto/bad-request', 'name/version/ids required')
      }
      const dir = this.ws.versionDir(request.name, request.version)
      const meta = readPackageMeta(dir)
      if (meta.status === 'ISSUED') {
        throw ontoError('onto/readonly', `${meta.name}@${meta.version} is ISSUED (read-only)`)
      }
      return {
        skeleton: this.store.skeletons.save({
          packageId: meta.name,
          domainCode: request.domainCode,
          confirmed: request.confirmed,
          ids: request.ids,
          ...(request.problem !== undefined ? { problem: request.problem } : {}),
        }),
      }
    })
  }

  @Remote('previewMaterialize')
  async remoteExportPreviewMaterialize(request: { name: string; version: string; ids: string[] }): Promise<{
    previews: Array<{
      id: string
      ok: boolean
      error?: string
      targetKind: string
      name: string
      element?: JsonValue
      summary: string
    }>
  }> {
    return guard(() => {
      if (!request?.name || !request?.version || !Array.isArray(request?.ids)) {
        throw ontoError('onto/bad-request', 'name/version/ids required')
      }
      return { previews: this.store.previewMaterialize(this.ws.versionDir(request.name, request.version), request.ids) }
    })
  }

  @Remote('materialize')
  async remoteExportMaterialize(request: { name: string; version: string; ids: string[] }): Promise<{
    applied: string[]
    skipped: Array<{ id: string; reason: string }>
  }> {
    return guard(() => {
      const out = this.store.materialize(this.ws.versionDir(request.name, request.version), request.ids ?? [])
      invalidateSkillCatalog()
      return out
    })
  }

  /* ── 三层本体 K 层（ontology-three-layer P1）：版本时间线 / TAG / K 治理 / 草案物化 ── */

  @Remote('kIndex')
  async remoteExportKIndex(): Promise<{ index: KnowledgeIndex; versions: KnowledgeVersionManifest[] }> {
    return guard(() => ({ index: this.k.loadIndex(), versions: this.k.listVersions() }))
  }

  @Remote('kRegisterTag')
  async remoteExportKRegisterTag(request: {
    tag: string
    description?: string
    registeredBy?: string
  }): Promise<{ tag: KnowledgeTagEntry }> {
    return guard(() => {
      if (typeof request?.tag !== 'string' || request.tag.trim() === '') {
        throw ontoError('onto/bad-request', 'kRegisterTag: tag required')
      }
      return {
        tag: this.k.registerTag(request.tag, {
          ...(typeof request.description === 'string' ? { description: request.description } : {}),
          ...(typeof request.registeredBy === 'string' ? { registeredBy: request.registeredBy } : {}),
        }),
      }
    })
  }

  @Remote('kListVersions')
  async remoteExportKListVersions(): Promise<{ versions: KnowledgeVersionManifest[] }> {
    return guard(() => ({ versions: this.k.listVersions() }))
  }

  @Remote('kGetVersion')
  async remoteExportKGetVersion(request: { version: string }): Promise<KnowledgeVersionView> {
    return guard(() => {
      if (typeof request?.version !== 'string' || request.version.trim() === '') {
        throw ontoError('onto/bad-request', 'kGetVersion: version required')
      }
      return this.k.getVersion(request.version)
    })
  }

  @Remote('kTransition')
  async remoteExportKTransition(request: {
    version: string
    to: 'IN_REVIEW' | 'ISSUED'
    issuedBy?: string
    note?: string
  }): Promise<{ manifest: KnowledgeVersionManifest }> {
    return guard(() => {
      if (typeof request?.version !== 'string' || request.version.trim() === '') {
        throw ontoError('onto/bad-request', 'kTransition: version required')
      }
      if (request.to !== 'IN_REVIEW' && request.to !== 'ISSUED') {
        throw ontoError('onto/bad-request', 'kTransition: to must be IN_REVIEW|ISSUED')
      }
      const manifest = this.k.transition(request.version, request.to, {
        ...(typeof request.issuedBy === 'string' ? { issuedBy: request.issuedBy } : {}),
        ...(typeof request.note === 'string' ? { note: request.note } : {}),
      })
      return { manifest }
    })
  }

  @Remote('kListCandidates')
  async remoteExportKListCandidates(request?: { tag?: string; status?: string }): Promise<{
    items: KDraftCandidate[]
  }> {
    return guard(() => ({
      items: this.k.listCandidates({
        ...(typeof request?.tag === 'string' && request.tag !== '' ? { tag: request.tag } : {}),
        ...(typeof request?.status === 'string' && request.status !== ''
          ? { status: request.status as KDraftCandidate['status'] }
          : {}),
      }),
    }))
  }

  @Remote('kAddDraft')
  async remoteExportKAddDraft(request: {
    tag: string
    targetKind: string
    name: string
    payload: Record<string, JsonValue>
    confidence: number
    op?: 'create' | 'update'
    targetId?: string
    rationale?: string
  }): Promise<{ candidate: KDraftCandidate }> {
    return guard(() => {
      if (
        typeof request?.tag !== 'string'
        || typeof request?.targetKind !== 'string'
        || typeof request?.name !== 'string'
        || !request?.payload
        || typeof request.payload !== 'object'
        || typeof request?.confidence !== 'number'
      ) {
        throw ontoError('onto/bad-request', 'kAddDraft: tag/targetKind/name/payload/confidence required')
      }
      return {
        candidate: this.k.addDraft({
          tag: request.tag,
          targetKind: request.targetKind as KTargetKind,
          name: request.name,
          payload: request.payload,
          confidence: request.confidence,
          ...(request.op !== undefined ? { op: request.op } : {}),
          ...(request.targetId !== undefined ? { targetId: request.targetId } : {}),
          ...(request.rationale !== undefined ? { rationale: request.rationale } : {}),
        }),
      }
    })
  }

  @Remote('kReviewCandidate')
  async remoteExportKReviewCandidate(request: {
    id: string
    action: 'approve' | 'reject' | 'merge'
    mergeIntoName?: string
    reviewedBy?: string
  }): Promise<{ candidate: KDraftCandidate }> {
    return guard(() => {
      if (typeof request?.id !== 'string' || request.id.trim() === '') {
        throw ontoError('onto/bad-request', 'kReviewCandidate: id required')
      }
      if (request.action !== 'approve' && request.action !== 'reject' && request.action !== 'merge') {
        throw ontoError('onto/bad-request', 'kReviewCandidate: action must be approve|reject|merge')
      }
      return {
        candidate: this.k.reviewCandidate(request.id, request.action, {
          ...(typeof request.mergeIntoName === 'string' ? { mergeIntoName: request.mergeIntoName } : {}),
          reviewedBy:
            typeof request.reviewedBy === 'string' && request.reviewedBy.trim() !== ''
              ? request.reviewedBy
              : 'workbench',
        }),
      }
    })
  }

  @Remote('kMaterialize')
  async remoteExportKMaterialize(request: { ids: string[]; createdBy?: string }): Promise<{
    applied: string[]
    skipped: Array<{ id: string; reason: string }>
    version: KnowledgeVersionManifest | null
  }> {
    return guard(() => {
      if (!request || !Array.isArray(request.ids)) {
        throw ontoError('onto/bad-request', 'kMaterialize: ids array required')
      }
      return this.k.materialize(request.ids, {
        ...(typeof request.createdBy === 'string' ? { createdBy: request.createdBy } : {}),
      })
    })
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * ontoSource —— 接入面（api-to-plugin S2.6）：采样 / 映射预览 / 生成 / 回放
 * ═══════════════════════════════════════════════════════════════════════════ */

export class OntoSource extends TypertRemoteService {
  /** 路径围栏根 = profile 数据目录（含 workspace/ 与生成输出区）：防任意路径读写盘。 */
  private readonly fence: string

  constructor(ctx: Context) {
    super(ctx, 'ontoSource')
    bindRemoteExports(this, ctx)
    this.fence = resolveDataDir(ctx)
  }

  @Remote('probe')
  async remoteExportProbe(request: { dir: string } & SourceProbeRequest): Promise<{
    origin: string
    probe: ProbeReport
  }> {
    return guardAsync(async () => {
      const dir = requireInsideFence(this.fence, 'dir', request?.dir)
      const pkg = loadPackage(dir)
      const { origin, rows } = await sampleRowsFor(pkg, request)
      return { origin, probe: probeRowsReport(rows) }
    })
  }

  @Remote('preview')
  async remoteExportPreview(request: { dir: string } & SourceProbeRequest): Promise<
    { origin: string } & SourceMapPreviewResult
  > {
    return guardAsync(async () => {
      const dir = requireInsideFence(this.fence, 'dir', request?.dir)
      const pkg = loadPackage(dir)
      return previewRowsFor(pkg, request)
    })
  }

  @Remote('explore')
  async remoteExportExplore(request: { dir: string } & SourceProbeRequest): Promise<
    { origin: string } & SourceExplorationReport
  > {
    return guardAsync(async () => {
      // 只读探查（probe + 源映射建议 + 预览诊断 + 覆盖度）；wire 不做 queue 写
      const dir = requireInsideFence(this.fence, 'dir', request?.dir)
      const pkg = loadPackage(dir)
      const { origin, rows } = await sampleRowsFor(pkg, request)
      const totalRows = Object.values(rows).reduce((n, rs) => n + rs.length, 0)
      if (totalRows === 0) {
        throw new AgentToolError(
          'INVALID_ARGS',
          '样本为空（0 行）：未匹配到任何集合行（请检查 data/url 样本内容或 shape.collectionPaths）',
        )
      }
      return { origin, ...exploreSourceRows(pkg, rows) }
    })
  }

  @Remote('generate')
  async remoteExportGenerate(request: GenerateWireRequest): Promise<{
    outDir: string
    files: string[]
    warnings: string[]
  }> {
    return guard(() => {
      const result = generatePlugin(generateRequestToInput(this.fence, request))
      return { outDir: result.outDir, files: result.files, warnings: result.warnings }
    })
  }

  @Remote('replay')
  async remoteExportReplay(request: ReplayWireRequest): Promise<{ report: ReplayReport }> {
    return guard(() => ({ report: runReplay(replayRequestToInput(this.fence, request)) }))
  }
}

