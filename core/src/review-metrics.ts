/**
 * 审核计量聚合（review-metrics 批次一，纯 core）：把**已记录**的签发 / 元素认证 /
 * 草案人审 / 质量报告字段聚合成稳定 JSON 形状（后续报表页/面板同源消费同一形状）。
 *
 * 口径纪律（OntologyBench 对照「34.3% 修改/拒绝」类统计的落点）：
 * - 只统计实际落盘字段；缺一等状态（如草案「修改后通过」、签发被拒）如实进 `gaps`，
 *   **不虚构状态、不推断未记录事实**；
 * - 认证三态/逐元素状态走 `validate.ts` 单点口径（packageCertificationStates /
 *   packageCertificationRollup），此处只做计数聚合，不重算 digest；
 * - `buildReviewMetrics` 及分项计量为纯函数（入参 → 出参，零 IO）；`collectReviewMetrics` 是只读
 *   工作区 IO 装配（listVersions + loadPackage + quality-report/草案队列直读；不 mkdir/不写盘）——
 *   CLI 与 backend wire 共用同一装配，读盘不写第二套实现。
 */
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type {
  DraftCandidate,
  IssueRecordEntry,
  KnowledgeRef,
  OntologyPackage,
  PackageStatus,
  QualityReport,
} from './types.js'
import { loadPackage, PackageStoreError, QUALITY_REPORT_FILE } from './store.js'
import {
  certificationRegimeActive,
  packageCertificationRollup,
  packageCertificationStates,
  type CertificationRollup,
} from './validate.js'

/** 形状版本：后续消费方（报表页/面板）判兼容用；字段只增不改语义时递增。
 * 结果里 `generatedAt` 是唯一时变字段——快照对比/缓存对账须排除它，其余字段应逐字相等。
 * v2（ontology-three-layer P3）：versions[].knowledgeRef 透出包的 K 绑定（未绑定包无此键）。 */
export const REVIEW_METRICS_SHAPE_VERSION = 2

/** 口径缺口（恒定如实上墙）：计量覆盖不到、且数据里没有一等状态的事实。 */
export const REVIEW_METRICS_GAPS: readonly string[] = [
  '草案人审无「修改后通过」一等状态：review 期载荷编辑（KnowledgeStore.updateCandidate）不落痕——'
  + '修改率不可统计，只有通过/驳回/合并可计量（对照 OntologyBench 34.3% 修改/拒绝，本侧仅有拒绝侧）',
  '草案队列按包名（packageId 裸名）入队，不区分版本：drafts 为包级口径，不拆到 version',
  'IssueRecordEntry 无「签发被拒/打回」状态：签发状态机只进不退（DRAFT→IN_REVIEW→ISSUED），无拒绝计量',
  '质量分仅统计已落盘 quality-report.json（validate / assertIssueReady 产物）；'
  + '未跑过 validate 的版本计 missing，不现场重算冒充已记录值',
]

/** 比率：分母 0 → null（无决定不等于 0% 通过，缺数非零值）。 */
function rate(num: number, den: number): number | null {
  return den === 0 ? null : Number((num / den).toFixed(3))
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 分项计量（纯函数）
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface IssueMetrics {
  /** issueRecord 条目总数（fork 保留历史沿革，含其它版本的签发条目）。 */
  entries: number
  /** 记录中出现过的版本号（去重排序）。 */
  versions: string[]
  /** 本版本（currentVersion）自己的签发条目数：正常 0 或 1。 */
  currentVersionEntries: number
  firstIssuedAt: string | null
  lastIssuedAt: string | null
  /** 带派生 manifest 指纹锚点的条目数（§8.1.5 双改防护）。 */
  withManifestDigest: number
  /** 签发人（去重排序；签发端点仅人工，此列即人审签发人名单）。 */
  issuers: string[]
}

/**
 * 包级签发计量：只读 `meta.issueRecord` 已记录字段。
 * `currentVersion` 用于区分「本版本签发」与「fork 带来的历史沿革」。
 */
export function issueMetrics(
  record: ReadonlyArray<IssueRecordEntry>,
  currentVersion: string,
): IssueMetrics {
  const times = record
    .map((e) => e.issuedAt)
    .filter((t): t is string => typeof t === 'string' && t !== '')
    .slice()
    .sort()
  return {
    entries: record.length,
    versions: [...new Set(record.map((e) => e.version))].sort(),
    currentVersionEntries: record.filter((e) => e.version === currentVersion).length,
    firstIssuedAt: times.length > 0 ? times[0] : null,
    lastIssuedAt: times.length > 0 ? times[times.length - 1] : null,
    withManifestDigest: record.filter(
      (e) => typeof e.manifestDigest === 'string' && e.manifestDigest !== '',
    ).length,
    issuers: [...new Set(record.map((e) => e.issuedBy))].sort(),
  }
}

export interface CertificationMetrics {
  /** 包级认证制度是否启用（任一四面元素带认证位；旧包未启用 = 现状口径）。 */
  regimeActive: boolean
  /** 认证三态（validate.packageCertificationRollup 单点口径：stale 计未认证）。 */
  status: CertificationRollup
  certified: number
  /** 编辑即失效（CERT_STALE，digest 不符）——本指标的核心观测对象。 */
  stale: number
  none: number
  /** 计入聚合的元素总数（对象/打分/排除/模板四面，与 rollup 同口径）。 */
  total: number
}

/** 包内四面元素认证计量（三态计数 + stale 数；状态走 rollup 单点口径）。 */
export function packageCertificationMetrics(pkg: OntologyPackage): CertificationMetrics {
  const states = packageCertificationStates(pkg)
  return {
    regimeActive: certificationRegimeActive(pkg),
    status: packageCertificationRollup(pkg).status,
    certified: states.filter((s) => s.status === 'certified').length,
    stale: states.filter((s) => s.status === 'stale').length,
    none: states.filter((s) => s.status === 'none').length,
    total: states.length,
  }
}

export interface DraftMetrics {
  /** 草案队列的包标识（裸包名，KnowledgeStore 归一口径；不区分版本）。 */
  packageId: string
  total: number
  pending: number
  approved: number
  /** merge（合并进既有元素）是独立一等终态，不并入 approved。 */
  merged: number
  rejected: number
  /** decided = approved + merged + rejected（已出人审决定的草案数）。 */
  decided: number
  /** approved / decided；无决定 → null（缺数非 0）。 */
  approvalRate: number | null
  /** rejected / decided；无决定 → null。 */
  rejectionRate: number | null
  /** 留了人审痕迹（reviewedBy + reviewedAt 同在）的草案数。 */
  reviewedWithTrace: number
  /** 带批准凭证摘要（approvalDigest，可信人审 T2.1）的草案数。 */
  withApprovalDigest: number
}

function draftMetricsOf(packageId: string, items: ReadonlyArray<DraftCandidate>): DraftMetrics {
  const count = (status: DraftCandidate['status']): number =>
    items.filter((d) => d.status === status).length
  const pending = count('pending')
  const approved = count('approved')
  const merged = count('merged')
  const rejected = count('rejected')
  const decided = approved + merged + rejected
  return {
    packageId,
    total: items.length,
    pending,
    approved,
    merged,
    rejected,
    decided,
    approvalRate: rate(approved, decided),
    rejectionRate: rate(rejected, decided),
    reviewedWithTrace: items.filter(
      (d) => typeof d.reviewedBy === 'string' && d.reviewedBy !== '' && typeof d.reviewedAt === 'string',
    ).length,
    withApprovalDigest: items.filter(
      (d) => typeof d.approvalDigest === 'string' && d.approvalDigest !== '',
    ).length,
  }
}

/** 草案人审计量：按 packageId 分组（包级口径，不拆版本），组名排序保证形状稳定。 */
export function draftMetricsByPackage(
  drafts: ReadonlyArray<DraftCandidate>,
): DraftMetrics[] {
  const groups = new Map<string, DraftCandidate[]>()
  for (const d of drafts) {
    const key = d.packageId
    const arr = groups.get(key)
    if (arr === undefined) groups.set(key, [d])
    else arr.push(d)
  }
  return [...groups.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([packageId, items]) => draftMetricsOf(packageId, items))
}

/** 单条草案计量（给定包名的一组草案）。 */
export function draftMetrics(
  packageId: string,
  drafts: ReadonlyArray<DraftCandidate>,
): DraftMetrics {
  return draftMetricsOf(packageId, drafts)
}

/** 质量报告读取结果：missing/unreadable 如实区分（缺文件 ≠ 文件坏）。 */
export type QualityInput =
  | { status: 'ok'; report: QualityReport }
  | { status: 'missing' }
  | { status: 'unreadable' }

export interface QualityMetrics {
  status: 'ok' | 'missing' | 'unreadable'
  /** 已记录质量分（clamp(0,100,100-10e-2w)）；非 ok → null（不现场重算冒充）。 */
  score: number | null
  passed: boolean | null
  errors: number
  warnings: number
  info: number
  /** 报告生成时刻；报告缺该字段 → null（键恒在）。全结果唯一时变字段，快照对比须排除。 */
  generatedAt: string | null
}

export function qualityMetrics(input: QualityInput): QualityMetrics {
  if (input.status !== 'ok') {
    return {
      status: input.status,
      score: null,
      passed: null,
      errors: 0,
      warnings: 0,
      info: 0,
      generatedAt: null,
    }
  }
  const r = input.report
  return {
    status: 'ok',
    score: r.score,
    // 缺字段如实 null，键恒在（7 键形状契约不破）：readQualityInput 只校验 score/三数组，
    // passed/generatedAt 允许缺省——不归 unreadable（那会把已记录的 score/计数一并丢掉）。
    passed: typeof r.passed === 'boolean' ? r.passed : null,
    errors: r.errors.length,
    warnings: r.warnings.length,
    info: r.info.length,
    generatedAt: typeof r.generatedAt === 'string' ? r.generatedAt : null,
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 聚合入口
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface ReviewMetricsVersionInput {
  name: string
  version: string
  status: PackageStatus
  /** 装载失败传 null（配合 loadError 如实上墙，不虚构计量）。 */
  pkg: OntologyPackage | null
  loadError?: string
  quality: QualityInput
}

export interface VersionReviewMetrics {
  name: string
  version: string
  status: PackageStatus
  /** 包装载失败原因；成功 → null。 */
  loadError: string | null
  /** 签发计量；装载失败 → null（拿不到 issueRecord，不拿 0 冒充）。 */
  issue: IssueMetrics | null
  certification: CertificationMetrics | null
  quality: QualityMetrics
  /** K 层绑定（P3 读绑定）：package.yaml knowledgeRef（未绑定包无此键）。 */
  knowledgeRef?: KnowledgeRef
}

export interface ReviewMetricsTotals {
  /** 不同包名数。 */
  packages: number
  versions: number
  issuedVersions: number
  inReviewVersions: number
  draftVersions: number
  /** 可装载包的 issueRecord 条目合计。 */
  issueEntries: number
  /** 可装载包的认证计数合计（不算 status——跨包聚合无单点口径，不自造公式）。 */
  certification: { certified: number; stale: number; none: number; total: number }
  drafts: {
    total: number
    pending: number
    approved: number
    merged: number
    rejected: number
    decided: number
    approvalRate: number | null
    rejectionRate: number | null
  }
  quality: {
    /** status=ok 的报告数。 */
    reports: number
    missing: number
    unreadable: number
    /** 各版本已记录质量分（版本顺序），供分布消费。 */
    scores: number[]
    min: number | null
    max: number | null
    avg: number | null
    passed: number
    failed: number
  }
}

export interface ReviewMetricsResult {
  shapeVersion: typeof REVIEW_METRICS_SHAPE_VERSION
  /** 生成时刻（入参 now 注入；未注入 → null，保纯函数确定性）。 */
  generatedAt: string | null
  versions: VersionReviewMetrics[]
  /** 草案人审（包级口径）。 */
  drafts: DraftMetrics[]
  totals: ReviewMetricsTotals
  /** 人类可读摘要行（CLI 原样回显；消费方可直接上墙）。 */
  summary: string[]
  /** 口径缺口（恒定如实上墙，见 REVIEW_METRICS_GAPS）。 */
  gaps: string[]
}

export interface ReviewMetricsInput {
  versions: ReadonlyArray<ReviewMetricsVersionInput>
  drafts?: ReadonlyArray<DraftCandidate>
  /** 生成时刻注入（确定性测试用）；缺省 null。 */
  now?: string
}

export function buildReviewMetrics(input: ReviewMetricsInput): ReviewMetricsResult {
  const versions: VersionReviewMetrics[] = input.versions.map((v) => {
    const certification = v.pkg === null ? null : packageCertificationMetrics(v.pkg)
    const issue = v.pkg === null ? null : issueMetrics(v.pkg.meta.issueRecord, v.version)
    return {
      name: v.name,
      version: v.version,
      status: v.status,
      loadError: v.loadError ?? (v.pkg === null ? 'package not loaded' : null),
      issue,
      certification,
      quality: qualityMetrics(v.quality),
      ...(v.pkg !== null && v.pkg.meta.knowledgeRef !== undefined
        ? { knowledgeRef: v.pkg.meta.knowledgeRef }
        : {}),
    }
  })

  const drafts = draftMetricsByPackage(input.drafts ?? [])

  const certTotal = versions.reduce(
    (acc, v) =>
      v.certification === null
        ? acc
        : {
            certified: acc.certified + v.certification.certified,
            stale: acc.stale + v.certification.stale,
            none: acc.none + v.certification.none,
            total: acc.total + v.certification.total,
          },
    { certified: 0, stale: 0, none: 0, total: 0 },
  )
  const draftTotal = drafts.reduce(
    (acc, d) => ({
      total: acc.total + d.total,
      pending: acc.pending + d.pending,
      approved: acc.approved + d.approved,
      merged: acc.merged + d.merged,
      rejected: acc.rejected + d.rejected,
      decided: acc.decided + d.decided,
    }),
    { total: 0, pending: 0, approved: 0, merged: 0, rejected: 0, decided: 0 },
  )
  const scores = versions
    .filter((v) => v.quality.status === 'ok' && v.quality.score !== null)
    .map((v) => v.quality.score as number)
  const qualityTotals = {
    reports: scores.length,
    missing: versions.filter((v) => v.quality.status === 'missing').length,
    unreadable: versions.filter((v) => v.quality.status === 'unreadable').length,
    scores,
    min: scores.length > 0 ? Math.min(...scores) : null,
    max: scores.length > 0 ? Math.max(...scores) : null,
    avg: scores.length > 0 ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2)) : null,
    passed: versions.filter((v) => v.quality.passed === true).length,
    failed: versions.filter((v) => v.quality.passed === false).length,
  }

  const totals: ReviewMetricsTotals = {
    packages: new Set(versions.map((v) => v.name)).size,
    versions: versions.length,
    issuedVersions: versions.filter((v) => v.status === 'ISSUED').length,
    inReviewVersions: versions.filter((v) => v.status === 'IN_REVIEW').length,
    draftVersions: versions.filter((v) => v.status === 'DRAFT').length,
    issueEntries: versions.reduce((n, v) => n + (v.issue?.entries ?? 0), 0),
    certification: certTotal,
    drafts: {
      ...draftTotal,
      approvalRate: rate(draftTotal.approved, draftTotal.decided),
      rejectionRate: rate(draftTotal.rejected, draftTotal.decided),
    },
    quality: qualityTotals,
  }

  const summary = buildSummary(totals)
  return {
    shapeVersion: REVIEW_METRICS_SHAPE_VERSION,
    generatedAt: input.now ?? null,
    versions,
    drafts,
    totals,
    summary,
    gaps: [...REVIEW_METRICS_GAPS],
  }
}

function buildSummary(t: ReviewMetricsTotals): string[] {
  const lines: string[] = []
  lines.push(
    `版本 ${t.versions} 个（包 ${t.packages} 个）：已签发 ${t.issuedVersions} / `
    + `评审中 ${t.inReviewVersions} / 草稿 ${t.draftVersions}`,
  )
  lines.push(`签发条目 ${t.issueEntries} 条（签发记录累计，含派生历史沿革）`)
  const c = t.certification
  lines.push(
    `元素认证：已认证 ${c.certified} / 失效 ${c.stale} / 未认证 ${c.none}（共 ${c.total}）`,
  )
  const d = t.drafts
  const fmtRate = (v: number | null): string => (v === null ? '暂无（无决定）' : `${Math.round(v * 1000) / 10}%`)
  lines.push(
    `草案人审 ${d.total} 条：通过 ${d.approved} / 并入 ${d.merged} / 驳回 ${d.rejected} / `
    + `待审 ${d.pending}；直接通过率 ${fmtRate(d.approvalRate)}`
    + `，驳回率 ${fmtRate(d.rejectionRate)}`,
  )
  const q = t.quality
  lines.push(
    `质量报告 ${q.reports} 份（缺失 ${q.missing} / 不可读 ${q.unreadable}）：`
    + `最低 / 平均 / 最高 = ${q.min ?? '暂无'} / ${q.avg ?? '暂无'} / ${q.max ?? '暂无'}；`
    + `通过 ${q.passed} / 未通过 ${q.failed}`,
  )
  lines.push(`口径缺口 ${REVIEW_METRICS_GAPS.length} 条（缺数如实标注，详见下方说明，不虚构）`)
  return lines
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 工作区 IO 装配（消费面共用：CLI 与 backend wire 同源；只读、不落盘）
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 工作区最小结构面（PackageWorkspace 可满足；轻桩单测可零 IO 构造）。 */
export interface ReviewMetricsWorkspaceLike {
  readonly root: string
  listVersions(): Array<{ name: string; version: string; status: PackageStatus; domain: string; dir: string }>
}

export interface CollectReviewMetricsOptions {
  /** 缺省：basename(ws.root)==='workspace' ? dirname(ws.root) : ws.root（与 CLI 旧规则同）。 */
  dataDir?: string
  /** 裸包名过滤（版本按 v.name、草案按 c.packageId）。 */
  package?: string
  /** 缺省 new Date().toISOString()。 */
  now?: string
}

/** 质量报告读取：缺失与损坏分开如实上报（不现场重算冒充已记录值；容 BOM）。 */
function readQualityInput(versionDir: string): QualityInput {
  const file = join(versionDir, QUALITY_REPORT_FILE)
  if (!existsSync(file)) return { status: 'missing' }
  try {
    const text = readFileSync(file, 'utf8')
    const report = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as QualityReport
    if (
      !Array.isArray(report.errors) || !Array.isArray(report.warnings) || !Array.isArray(report.info)
      || typeof report.score !== 'number'
    ) {
      return { status: 'unreadable' }
    }
    return { status: 'ok', report }
  } catch {
    return { status: 'unreadable' }
  }
}

/**
 * 草案队列直读（只读，不构造 KnowledgeStore——其构造会 mkdir）：
 * 队列文件不存在 → []; 存在但损坏 → fail-loud `PACKAGE_MALFORMED`（消息不含绝对路径、保留「草案队列」）。
 */
function readDraftQueue(dataDir: string, onlyPackage?: string): DraftCandidate[] {
  const queueFile = join(dataDir, 'knowledge', 'queue.json')
  if (!existsSync(queueFile)) return []
  let parsed: unknown
  try {
    const text = readFileSync(queueFile, 'utf8')
    parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch (e) {
    throw new PackageStoreError(
      'PACKAGE_MALFORMED',
      `草案队列不可解析（knowledge/queue.json）: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  if (!Array.isArray(parsed)) {
    throw new PackageStoreError('PACKAGE_MALFORMED', '草案队列非数组（knowledge/queue.json）')
  }
  const all = parsed as DraftCandidate[]
  return onlyPackage === undefined ? all : all.filter((c) => c.packageId === onlyPackage)
}

/**
 * 工作区 IO 装配（CLI 与 backend wire 共用；只读、不 mkdir/不写盘）：
 * listVersions → 逐项 loadPackage（失败进 loadError 不抛）+ quality-report 读取 + 草案队列；
 * 过滤/聚合交给纯函数 buildReviewMetrics（shapeVersion=1 同形状）。
 */
export function collectReviewMetrics(
  ws: ReviewMetricsWorkspaceLike,
  opts: CollectReviewMetricsOptions = {},
): ReviewMetricsResult {
  const root = resolve(ws.root)
  const dataDir = opts.dataDir !== undefined
    ? resolve(opts.dataDir)
    : basename(root) === 'workspace' ? dirname(root) : root
  // package 过滤口径统一：空白/仅空白显式拒绝（INVALID_ARGS）；首尾空白 trim 后匹配
  const onlyRaw = opts.package
  if (onlyRaw !== undefined && (typeof onlyRaw !== 'string' || onlyRaw.trim() === '')) {
    throw new PackageStoreError('INVALID_ARGS', 'collectReviewMetrics: package 须为非空字符串')
  }
  const only = onlyRaw !== undefined ? onlyRaw.trim() : undefined
  const versions: ReviewMetricsVersionInput[] = ws
    .listVersions()
    .filter((v) => only === undefined || v.name === only)
    .map((v) => {
      let pkg: OntologyPackage | null = null
      let loadError: string | undefined
      try {
        pkg = loadPackage(v.dir)
      } catch (e) {
        loadError = e instanceof Error ? e.message : String(e)
      }
      return {
        name: v.name,
        version: v.version,
        status: v.status,
        pkg,
        ...(loadError === undefined ? {} : { loadError }),
        quality: readQualityInput(v.dir),
      }
    })
  const drafts = readDraftQueue(dataDir, only)
  return buildReviewMetrics({
    versions,
    drafts,
    now: opts.now !== undefined ? opts.now : new Date().toISOString(),
  })
}
