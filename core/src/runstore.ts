/**
 * 运行记录注册表（RunRecord）：场景执行的持久留痕与审计归档（spec run-insight S2.1/S2.4）。
 *
 * - 落盘 `<workspaceRoot>/runs/<runId>.json`（人审面：掩蔽前完整结果 + 双源红线清单）；
 * - 归档 `<workspaceRoot>/runs/exports/<runId>.json`（RunRecord + archivedAt 页脚）；
 * - runId 单段校验 + isInsideDir 围栏（I3 同族）：穿越/ADS/多级下钻全拒；
 * - phraseRegistry 的持久后端经 loadRunRedlines 读 RunRecord.redlines（跨进程 render
 *   遮蔽，backlog #2）——清单仅用于遮蔽，永不随渲染文本出模型面。
 *
 * `runScenario` 保持纯执行；持久化由调用方（agent 工具 execute / CLI / wire）显式落盘。
 * @module @dsh-onto/core/runstore
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isInsideDir, isSafeRelPath, readPackageMeta, PackageStoreError } from './store.js'
import { readManifest } from './derive.js'
import { resolveKnowledgeBinding } from './knowledge-ref.js'
import { diffViewOf, type RunDiffView } from './diffview.js'
import { buildRunReport } from './report.js'
import type {
  EvidenceState,
  InstanceBind,
  MappingEvidenceInput,
  MappingReceipt,
  RuntimeDataset,
  ScenarioPrepSummary,
  ScenarioRunResult,
  ValidationIssue,
} from './types.js'

export const RUNS_DIR = 'runs'
export const RUNS_EXPORTS_DIR = 'exports'

/** 一条运行的人审面留痕（完整短语与证据链；模型面出口仍须过 enforceOutputPolicy）。 */
export interface RunRecord {
  /** Server-derived owner and scope fingerprint; older records have no access binding. */
  accessBinding?: string
  runId: string
  package: { name: string; version: string }
  scenarioId: string
  startedAt: string
  /** sha256(canonicalJson(effectiveDataset))：键序稳定，同数据同指纹。 */
  datasetDigest: string
  /**
   * 调用方原始 dataset 的 digest（scenario-prep S2.4）。
   * 无准备时 === datasetDigest；旧记录缺省视为相等（向后兼容）。
   */
  inputDigest?: string
  datasetSummary: { objects: number; relations: number; behaviors: number; candidates: number }
  /** 当轮双源短语清单（命中 ∪ 场景红线）——phraseRegistry 的落盘面。 */
  redlines: string[]
  /** 执行层 prep 摘要（人审对账；无准备时缺省）。 */
  prep?: ScenarioPrepSummary
  /**
   * 补数关联（issue #33 缺口1）：本次运行系对 `refillsRunId` 的 pendingChecks 缺数
   * 补数后重算——两 run 在台账层可关联对比（compare_runs / show_run_diff）。
   * 无关联时缺省（不落键，旧记录零回归）。
   */
  refillsRunId?: string
  /**
   * 映射校验回执（audit-package P1a）：过程层「数据映射正确」的可指认凭据。
   * 无 provenance 声明的数据集不落此键（与 A-9 无 prep 不落键同族）。
   */
  mappingReceipt?: MappingReceipt
  /**
   * 试算留痕（zero-concept-loop P2）：本 run 是草案试跑（沙箱规则配置，不落包）；
   * 正式运行不落键。
   */
  trial?: { draftIds: string[]; label?: string }
  /**
   * 消融标记（吸收清单 P0-2 评测 lift）：本 run 是消融变体（rules/skills/features/package 轴）
   * 或对照基线（缺省不落键 = baseline）。评测编排自报；compareRuns/buildAblationTable 透出。
   */
  ablation?: AblationTag
  /**
   * 评测附注（吸收清单 P0-2 二轮深比）：步数/token + 评测元数据（模型/环境/数据集指纹/
   * 评测器版本）。评测编排自报；缺省不落键 = 非评测运行（零回归）。
   */
  eval?: EvalAttachment
  /**
   * 实际生效的分析模式（P0-2 动作可处置门/模式门判据）：run_scenario / wire runScenario /
   * CLI run 传入生效值随 buildRunRecord 落库。未传（批量/专家通道、旧记录）不落键——
   * 消费面按非 formal fail-closed（与 scenario 缺省 explore 的生效口径一致）。
   */
  analysisMode?: 'formal' | 'explore'
  /** 三层实例绑定（ontology-three-layer P3）：B（包+派生源指纹）/ K（kver）/ 数据三层显式声明。旧记录缺省不落键。 */
  instanceBind?: InstanceBind
  /** 掩蔽前完整结果（core/wire/CLI 人审面口径）。 */
  result: ScenarioRunResult
  savedAt: string
}

/** 归档页脚（S2.4）：RunRecord 全量 + 导出时间戳。 */
export type RunArchive = RunRecord & { archivedAt: string }

/**
 * 消融标记（吸收清单 P0-2）：axis=消融轴（rules/skills/features/package），
 * variant=变体名（如 no-rules / no-skills / no-features）；note 供评测口径备注。
 */
export interface AblationTag {
  axis: 'rules' | 'skills' | 'features' | 'package'
  variant: string
  note?: string
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 评测数据面（吸收清单 P0-2 二轮深比增补）：步数/token 列、answer-judge 判定词、
 * 金标带外与读取留痕、评测元数据 digest——参考 BKN Eval（answer-judge test-expect
 * + gold_access_audit）与 Auto Ontology BENCHMARK.md 评测元数据口径。
 * 评测指标由评测编排自报（run 派生面无步数/token）；判分不做认定（人审不变）。
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 评测指标（评测编排自报）：步数 + 三段 token（口径 (prompt − cached) + completion）。 */
export interface EvalMetrics {
  /** 平均推理步数（本轮评测口径自报）。 */
  steps?: number
  /** prompt token（含缓存读）。 */
  promptTokens?: number
  /** 其中缓存读 token。 */
  cachedTokens?: number
  completionTokens?: number
}

/** token 计法（Auto Ontology BENCHMARK 口径）：(prompt − cached) + completion；缺 prompt 不计。 */
export function effectiveTokens(metrics: EvalMetrics): number | null {
  if (typeof metrics.promptTokens === 'number' && Number.isFinite(metrics.promptTokens)) {
    const cached = typeof metrics.cachedTokens === 'number' && Number.isFinite(metrics.cachedTokens) ? metrics.cachedTokens : 0
    const completion =
      typeof metrics.completionTokens === 'number' && Number.isFinite(metrics.completionTokens) ? metrics.completionTokens : 0
    return metrics.promptTokens - cached + completion
  }
  return typeof metrics.completionTokens === 'number' && Number.isFinite(metrics.completionTokens)
    ? metrics.completionTokens
    : null
}

/** 评测元数据（BENCHMARK.md 头口径）：模型/环境/数据集指纹/评测器版本。 */
export interface EvalMeta {
  model?: string
  environment?: string
  /** 数据集指纹（= RunRecord.datasetDigest 或评测侧外补金标集 digest）。 */
  datasetSha256?: string
  evaluatorVersion?: string
}

/** 评测元数据 digest：sha256(canonicalJson(meta))——进消融表头，换口径即换指纹。 */
export function evalMetaDigest(meta: EvalMeta): string {
  return createHash('sha256').update(canonicalJson(meta)).digest('hex')
}

/** run 的评测附注（RunRecord 可选键；评测编排自报，缺省不落键 = 非评测运行）。 */
export interface EvalAttachment {
  metrics?: EvalMetrics
  meta?: EvalMeta
}

/**
 * 金标期望（answer-judge 判定词，BKN `answer-judge-test-expect` 口径）：
 * exists=数据应含匹配记录；not_exists=数据应不含；same_record=应命中与 expected 同键记录。
 */
export type GoldenExpectation = 'exists' | 'not_exists' | 'same_record'

/** 一条金标（带外存 `evals/golden/`，不进包、不进 git 明文）。 */
export interface AnswerJudgeGolden {
  goldenId: string
  expectation: GoldenExpectation
  /** same_record 比对键（稳定字段键值；逐键 canonicalJson 全等）。 */
  expected?: Record<string, unknown>
  /** 查证所需数据面（对象/属性/特征名）：缺了就是"缺数"，不是答错。 */
  requiredData?: string[]
  note?: string
}

/** answer-judge 判定（纯函数）：verdict ∈ answered/cannot_answer（缺数非错答）。 */
export interface AnswerJudgeResult {
  verdict: 'answered' | 'cannot_answer'
  /** answered 时的期望满足与否；cannot_answer 时 null（缺数不得记错答）。 */
  satisfied: boolean | null
  expectation: GoldenExpectation
  reason: string
  humanReviewRequired: true
}

/**
 * 金标形状边界校验（写/读/判三处共用，malformed 金标 fail-loud）：expectation 须在判定词表内
 * （词表外不得静默直通 switch 产出 satisfied=undefined 的非法判定冒充判分）；same_record 须带
 * 非空 expected 比对键（空键不可判定）。
 */
function assertGoldenShape(golden: AnswerJudgeGolden): void {
  if (golden.expectation !== 'exists' && golden.expectation !== 'not_exists' && golden.expectation !== 'same_record') {
    throw new PackageStoreError('INVALID_ARGS', 'invalid expectation')
  }
  if (golden.expectation === 'same_record' && (golden.expected === undefined || Object.keys(golden.expected).length === 0)) {
    throw new PackageStoreError('INVALID_ARGS', 'same_record golden requires non-empty expected keys')
  }
}

/**
 * answer-judge（吸收清单 P0-2）：按金标期望判运行产出。
 * **缺数非错答**：`observed.missing` 非空（缺对象/属性/特征无法查证）→ `cannot_answer`
 * （satisfied=null），与 BKN "网络缺对象/属性导致无法查证 ≠ 答案错误"同口径。
 */
export function judgeAnswer(
  golden: AnswerJudgeGolden,
  observed: {
    /** 运行产出记录（稳定字段投影）。 */
    records?: ReadonlyArray<Record<string, unknown>>
    /** 查证缺口（缺对象/属性/特征）。 */
    missing?: readonly string[]
  },
): AnswerJudgeResult {
  // 词表外 expectation / 空 expected 一律 fail-loud（与写/读边界同口径双端）：不得静默
  // 产出 satisfied=undefined 的非法判定（judge 是判分入口，malformed 金标当刻拒判）。
  assertGoldenShape(golden)
  const missing = (observed.missing ?? []).filter((m) => typeof m === 'string' && m !== '')
  if (missing.length > 0) {
    return {
      verdict: 'cannot_answer',
      satisfied: null,
      expectation: golden.expectation,
      reason: `缺数非错答：查证所需数据缺口 [${missing.join(', ')}]，无法查证（不记错答）`,
      humanReviewRequired: true,
    }
  }
  const records = observed.records ?? []
  let satisfied: boolean
  let reason: string
  switch (golden.expectation) {
    case 'exists':
      satisfied = records.length > 0
      reason = satisfied ? `数据含 ${records.length} 条匹配记录（期望 exists）` : '数据不含匹配记录（期望 exists）'
      break
    case 'not_exists':
      satisfied = records.length === 0
      reason = satisfied ? '数据不含匹配记录（期望 not_exists）' : `数据含 ${records.length} 条匹配记录（期望 not_exists）`
      break
    case 'same_record': {
      const expected = golden.expected ?? {}
      const keys = Object.keys(expected).sort()
      // 键存在性显式判定：缺键/undefined ≠ null——canonicalJson 把 undefined/null 都归一成
      // 'null'，只比序列化值会把「缺键记录」误配成 expected 值为 null 的命中（缺数冒充命中）。
      satisfied = records.some((r) =>
        keys.every((k) => Object.prototype.hasOwnProperty.call(r, k)
          && r[k] !== undefined
          && canonicalJson(r[k]) === canonicalJson(expected[k])))
      reason = satisfied
        ? `命中与金标同键记录（${keys.join('/')}）（期望 same_record）`
        : `无记录与金标同键（${keys.join('/')}）（期望 same_record）`
      break
    }
  }
  return {
    verdict: 'answered',
    satisfied,
    expectation: golden.expectation,
    reason,
    humanReviewRequired: true,
  }
}

/** 金标读取留痕（BKN gold_access_audit 最小版）：每次读金标追加一行。 */
export interface GoldenAccessEntry {
  at: string
  by: string
  goldenId: string
  /** 金标文件内容指纹（读到的那份是哪一版）。 */
  sha256: string
  purpose?: string
}

export const EVALS_DIR = 'evals'
export const GOLDEN_DIR = 'golden'
export const GOLDEN_ACCESS_LOG = 'golden-access.jsonl'

function goldenDir(root: string): string {
  return join(root, EVALS_DIR, GOLDEN_DIR)
}

function goldenAccessPath(root: string): string {
  return join(root, EVALS_DIR, GOLDEN_ACCESS_LOG)
}

/** 金标落盘（带外：workspace `evals/golden/`，部署侧应 gitignore/加密，不进包）。 */
export function saveGolden(root: string, golden: AnswerJudgeGolden): string {
  if (typeof golden.goldenId !== 'string' || !isSafeRelPath(golden.goldenId) || /[\\/]/.test(golden.goldenId)) {
    throw new PackageStoreError('INVALID_ARGS', 'invalid goldenId')
  }
  // 写边界校验（malformed 金标 fail-loud）：词表/expected 形状（judge/read 同口径双端）。
  assertGoldenShape(golden)
  mkdirSync(goldenDir(root), { recursive: true })
  const p = join(goldenDir(root), `${golden.goldenId}.json`)
  writeFileSync(p, `${JSON.stringify(golden, null, 2)}\n`, 'utf8')
  return `${EVALS_DIR}/${GOLDEN_DIR}/${golden.goldenId}.json`
}

/**
 * 读金标并留痕（读取即审计）：返回金标 + 本次访问记录；访问行追加到
 * `evals/golden-access.jsonl`（append-only，sha256 记录读到的版本）。
 * 审计时间戳系统生成（不接受调用方回填——可回填的 at 使读取审计可被伪造）。
 */
export function readGolden(
  root: string,
  goldenId: string,
  opts: { by: string; purpose?: string },
): { golden: AnswerJudgeGolden; access: GoldenAccessEntry } {
  if (typeof goldenId !== 'string' || !isSafeRelPath(goldenId) || /[\\/]/.test(goldenId)) {
    throw new PackageStoreError('INVALID_ARGS', 'invalid goldenId')
  }
  const p = join(goldenDir(root), `${goldenId}.json`)
  if (!existsSync(p)) throw new PackageStoreError('NOT_FOUND', `golden not found: ${goldenId}`)
  const raw = readFileSync(p, 'utf8')
  const golden = JSON.parse(raw) as AnswerJudgeGolden
  // 读边界同校验（词表外/空 expected 双端 fail-loud）：手改/损坏金标不得带病进 judge。
  assertGoldenShape(golden)
  const access: GoldenAccessEntry = {
    at: new Date().toISOString(),
    by: opts.by,
    goldenId,
    sha256: createHash('sha256').update(raw).digest('hex'),
    ...(opts.purpose === undefined ? {} : { purpose: opts.purpose }),
  }
  mkdirSync(join(root, EVALS_DIR), { recursive: true })
  writeFileSync(goldenAccessPath(root), `${JSON.stringify(access)}\n`, { encoding: 'utf8', flag: 'a' })
  return { golden, access }
}

/** 金标访问审计（append-only 全量回读；不存在 = 空表）。 */
export function listGoldenAccess(root: string): GoldenAccessEntry[] {
  const p = goldenAccessPath(root)
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as GoldenAccessEntry)
}

/**
 * 金标文件指纹（不读内容、不落读取审计）：仅供编排幂等判定「同金标同版本已判过」——
 * sha 不泄露答案，金标内容的读取仍只走 readGolden（读取即审计红线不变）。
 * 不存在返回 undefined。
 */
export function goldenDigest(root: string, goldenId: string): string | undefined {
  if (typeof goldenId !== 'string' || !isSafeRelPath(goldenId) || /[\\/]/.test(goldenId)) return undefined
  const p = join(goldenDir(root), `${goldenId}.json`)
  if (!existsSync(p)) return undefined
  return createHash('sha256').update(readFileSync(p, 'utf8')).digest('hex')
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 评测台账（数字链路补环）：步数/token 自报 + 金标判定留痕。带外 append-only
 * `evals/eval-ledger.jsonl`（RunRecord 不改写——运行留痕不可变，评测侧后报走台账）。
 * ═══════════════════════════════════════════════════════════════════════════ */

export const EVAL_LEDGER_LOG = 'eval-ledger.jsonl'

/** 步数/token 报点条目（评测编排一行一报；同 runId 分次报按字段合并，同源后报覆盖同名字段）。
 * source 出处（防虚报对账）：measured=会话转写实测采集（eval-collect）；self-reported=自报
 * （CLI/agent 工具）。agent 只能自报（工具面强制 self-reported），实测来源仅评测编排。 */
export interface EvalMetricsEntry {
  kind: 'metrics'
  /** 系统生成（不接受回填——可回填的 at 使台账可被伪造，golden-access 同口径）。 */
  at: string
  runId: string
  metrics: EvalMetrics
  meta?: EvalMeta
  /** 数字出处；旧台账行缺键 = self-reported（自报口径）。 */
  source: 'measured' | 'self-reported'
}

/** 金标判定留痕条目（judgeRun 落一行；goldenSha256 锚定判的是哪一版金标）。 */
export interface EvalJudgmentEntry {
  kind: 'judgment'
  at: string
  runId: string
  goldenId: string
  goldenSha256: string
  result: AnswerJudgeResult
}

export type EvalLedgerEntry = EvalMetricsEntry | EvalJudgmentEntry

function evalLedgerPath(root: string): string {
  return join(root, EVALS_DIR, EVAL_LEDGER_LOG)
}

function appendEvalLedger(root: string, entry: EvalLedgerEntry): void {
  mkdirSync(join(root, EVALS_DIR), { recursive: true })
  writeFileSync(evalLedgerPath(root), `${JSON.stringify(entry)}\n`, { encoding: 'utf8', flag: 'a' })
}

/** 评测台账全量回读（append-only；不存在 = 空表）。 */
export function listEvalLedger(root: string): EvalLedgerEntry[] {
  const p = evalLedgerPath(root)
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as EvalLedgerEntry)
}

/**
 * 步数/token 报点（评测编排/自报 → 台账）：run 派生面无步数/token；run 须真实存在
 * （悬空 runId 的指标行会污染消融表，拒收）。at 系统生成。source 缺省 self-reported
 * （防虚报对账：measured 仅实测采集通道标注；合并侧 measured 不被自报覆盖）。
 * 键白名单双端收口（工具面同表）：metrics 四键（steps/token 三段）、meta 四键——
 * 表外键拒收（evalFaceOf/evalMetaDigest 消费面不认表外键，混入即污染出处/digest）。
 */
const EVAL_METRIC_KEYS = new Set(['steps', 'promptTokens', 'cachedTokens', 'completionTokens'])
const EVAL_META_KEYS = new Set(['model', 'environment', 'datasetSha256', 'evaluatorVersion'])

export function reportEvalMetrics(
  root: string,
  runId: string,
  metrics: EvalMetrics,
  meta?: EvalMeta,
  opts?: { source?: 'measured' | 'self-reported' },
): EvalMetricsEntry {
  if (!isSafeRunId(runId)) throw new PackageStoreError('INVALID_ARGS', `invalid runId: ${String(runId)}`)
  const source = opts?.source ?? 'self-reported'
  if (source !== 'measured' && source !== 'self-reported') {
    throw new PackageStoreError('INVALID_ARGS', `invalid source: ${String(source)}`)
  }
  loadRunRecord(root, runId)
  const entries = Object.entries(metrics).filter(([, v]) => v !== undefined)
  if (entries.length === 0) {
    throw new PackageStoreError('INVALID_ARGS', 'eval metrics 至少一项（steps 或 token 三段）')
  }
  for (const [k, v] of entries) {
    if (!EVAL_METRIC_KEYS.has(k)) {
      throw new PackageStoreError('INVALID_ARGS', `eval metrics 表外键拒收: ${k}`)
    }
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new PackageStoreError('INVALID_ARGS', `eval metrics ${k} 须为非负有限数`)
    }
  }
  for (const [k, v] of Object.entries(meta ?? {})) {
    if (!EVAL_META_KEYS.has(k)) {
      throw new PackageStoreError('INVALID_ARGS', `eval meta 表外键拒收: ${k}`)
    }
    if (typeof v !== 'string' || v === '') {
      throw new PackageStoreError('INVALID_ARGS', `eval meta ${k} 须为非空字符串`)
    }
  }
  const entry: EvalMetricsEntry = {
    kind: 'metrics',
    at: new Date().toISOString(),
    runId,
    metrics,
    ...(meta === undefined ? {} : { meta }),
    source,
  }
  appendEvalLedger(root, entry)
  return entry
}

/** requiredData 缺口推导（金标 requiredData 首个消费方）：对象类型/属性键/关系行为类型/特征键面查名。 */
function requiredDataGaps(dataset: RuntimeDataset, requiredData: readonly string[]): string[] {
  const pool = new Set<string>()
  const add = (s: unknown): void => {
    if (typeof s === 'string' && s !== '') pool.add(s.trim().replace(/\s+/g, ' ').toLowerCase())
  }
  for (const o of dataset.objects ?? []) {
    add(o.type)
    add(o.id)
    for (const k of Object.keys(o.attrs ?? {})) add(k)
  }
  for (const r of dataset.relations ?? []) {
    add(r.type)
    for (const k of Object.keys(r.attrs ?? {})) add(k)
  }
  for (const b of dataset.behaviors ?? []) {
    add(b.type)
    for (const k of Object.keys(b.attrs ?? {})) add(k)
  }
  for (const c of dataset.candidates ?? []) for (const k of Object.keys(c.features ?? {})) add(k)
  return requiredData.filter((n) => typeof n !== 'string' || !pool.has(n.trim().replace(/\s+/g, ' ').toLowerCase()))
}

/**
 * run 真实缺数收集（断链⑫）：RunRecord 留痕的缺数名并集——候选 pendingChecks.missing ∪
 * refill.missingFeatures ∪ 排除缺口 exclusionFeatureGaps.missing（含已 drop 候选：其缺口
 * 只活在 exclusionFeatureGaps，不静默丢弃）。形制不合法同 buildRunReport 口径 fail-loud
 * （静默漏缺数 = 把缺数误判成错答）。
 */
function runTraceMissingNames(record: RunRecord): string[] {
  const names = new Set<string>()
  const add = (list: readonly string[] | undefined): void => {
    for (const n of list ?? []) if (typeof n === 'string' && n !== '') names.add(n)
  }
  for (const c of record.result.candidates) {
    for (const p of c.pendingChecks) {
      add(p.missing)
      add(p.refill?.missingFeatures)
    }
  }
  for (const g of record.result.exclusionFeatureGaps ?? []) add(g.missing)
  return [...names]
}

/**
 * judge 缺数推导·run 留痕回流（断链⑫）：run 真实缺数 × golden.requiredData 相交——
 * 金标要查的数据恰是这轮 run 缺的 → 回流 missing（缺数非错答）；run 缺但金标不查的
 * 无关缺数不误伤（不进 missing）。金标不带 requiredData 无查证基准 → 不回流。
 */
function runTraceGaps(record: RunRecord, requiredData: readonly string[] | undefined): string[] {
  if (requiredData === undefined) return []
  const norm = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase()
  const traces = new Set(runTraceMissingNames(record).map(norm))
  return requiredData.filter((n) => typeof n !== 'string' || traces.has(norm(n)))
}

/** judge 观察面入参（records 显式投影 / missing 显式缺口 / dataset 数据面缺数推导）。 */
export interface JudgeObservedInput {
  records?: ReadonlyArray<Record<string, unknown>>
  missing?: readonly string[]
  /** 缺数推导数据面：给了且金标带 requiredData 时按此推导 missing（调用方显式 missing 优先）。 */
  dataset?: RuntimeDataset
}

/**
 * judgeRun 同口径 observed 推导（纯函数，供 judgeRun 与 repair CLI 等只读消费方共用）：
 * records 缺省取 RunRecord 候选稳定字段投影（candidateId/objectRef/riskLevel/hitRuleIds）；
 * missing 缺省按「调用方显式 missing > dataset×requiredData 缺口 > run 真实缺数留痕回流」推导。
 */
export function deriveJudgeObservation(
  record: RunRecord,
  golden: AnswerJudgeGolden,
  observed: JudgeObservedInput = {},
): { records: ReadonlyArray<Record<string, unknown>>; missing: readonly string[] } {
  const records =
    observed.records
    ?? record.result.candidates.map((c) => ({
      candidateId: c.candidateId,
      objectRef: c.objectRef,
      ...(c.riskLevel === undefined ? {} : { riskLevel: c.riskLevel }),
      hitRuleIds: [...c.hitRuleIds],
    }))
  const missing =
    observed.missing
    ?? (observed.dataset !== undefined && golden.requiredData !== undefined
      ? requiredDataGaps(observed.dataset, golden.requiredData)
      : runTraceGaps(record, golden.requiredData))
  return { records, missing }
}

/**
 * 金标判定（数字链路补环）：readGolden（读取即审计）→ 缺数推导（调用方显式 missing 优先；
 * 否则 golden.requiredData × 数据面推导，无数据面时回流 run 真实缺数留痕相交，断链⑫）
 * → judgeAnswer（缺数非错答）→ 判定留痕落台账。
 * records 缺省取 RunRecord 候选稳定字段投影（candidateId/objectRef/riskLevel/hitRuleIds）。
 */
export function judgeRun(
  root: string,
  input: {
    runId: string
    goldenId: string
    by: string
    purpose?: string
    observed?: JudgeObservedInput
  },
): { result: AnswerJudgeResult; entry: EvalJudgmentEntry; access: GoldenAccessEntry } {
  if (!isSafeRunId(input.runId)) throw new PackageStoreError('INVALID_ARGS', `invalid runId: ${String(input.runId)}`)
  const record = loadRunRecord(root, input.runId)
  const { golden, access } = readGolden(root, input.goldenId, {
    by: input.by,
    ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
  })
  const { records, missing } = deriveJudgeObservation(record, golden, input.observed ?? {})
  const result = judgeAnswer(golden, { records, missing })
  const entry: EvalJudgmentEntry = {
    kind: 'judgment',
    at: new Date().toISOString(),
    runId: input.runId,
    goldenId: input.goldenId,
    goldenSha256: access.sha256,
    result,
  }
  appendEvalLedger(root, entry)
  return { result, entry, access }
}

/** runId 单段校验（同 versionDir 口径）：非空、无分隔符、无 `.`/`..`、无 `:`。 */
export function isSafeRunId(runId: unknown): runId is string {
  return typeof runId === 'string' && isSafeRelPath(runId) && !/[\\/]/.test(runId)
}

function requireSafeRunId(runId: unknown): string {
  if (!isSafeRunId(runId)) {
    throw new PackageStoreError('INVALID_ARGS', 'invalid runId')
  }
  return runId
}

/** 键序稳定的规范 JSON（对象键递归排序；数组保序）。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const s = JSON.stringify(value)
    return s === undefined ? 'null' : s
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`
}

/** 数据集指纹：sha256(规范 JSON)。同数据（键序无关）同摘要。 */
export function datasetDigest(dataset: RuntimeDataset): string {
  return createHash('sha256').update(canonicalJson(dataset)).digest('hex')
}

export function buildRunRecord(input: {
  accessBinding?: string
  package: { name: string; version: string }
  /** 实际参与打分的数据集（准备后 effective；无准备 = 原输入）。 */
  dataset: RuntimeDataset
  /** 调用方原输入；缺省 = dataset。有 prep 时必传以对账 inputDigest。 */
  inputDataset?: RuntimeDataset
  /** prep 摘要；缺省从 result.prep 取（runScenario 回填）。 */
  prep?: ScenarioPrepSummary
  /** 补数关联原 run（issue #33 缺口1）；无关联省略。 */
  refillsRunId?: string
  /** 映射证据（audit-package P1a）；缺省按 dataset.provenance 推导诚实证据态。 */
  mappingEvidence?: MappingEvidenceInput
  /** 试算标记（zero-concept-loop P2）；正式运行缺省不落键。 */
  trial?: { draftIds: string[]; label?: string }
  /** 消融标记（吸收清单 P0-2）；基线运行缺省不落键。 */
  ablation?: AblationTag
  /** 评测附注（吸收清单 P0-2 二轮深比）；非评测运行缺省不落键。 */
  eval?: EvalAttachment
  /** 实际生效的分析模式（P0-2 可处置门/模式门）；未传不落键（= 非 formal fail-closed）。 */
  analysisMode?: 'formal' | 'explore'
  /** 版本目录（三层实例绑定推导用；提供时落 RunRecord.instanceBind）。 */
  versionDir?: string
  result: ScenarioRunResult
  redlines: readonly string[]
  savedAt?: string
}): RunRecord {
  const { dataset, result } = input
  const prep = input.prep ?? result.prep
  // A-9：无 prep 路径不落 inputDigest/prep 键 → 与现状 RunRecord 逐字节一致；
  // 有 prep 才双 digest（原输入只留 digest，effective 进 datasetDigest）。
  const inputDs = input.inputDataset ?? dataset
  const effDigest = datasetDigest(dataset)
  const inputDigest = prep !== undefined ? datasetDigest(inputDs) : undefined
  const savedAt = input.savedAt ?? new Date().toISOString()
  const mappingReceipt = buildMappingReceipt(input.mappingEvidence, inputDs, effDigest, savedAt)
  const instanceBind =
    input.versionDir !== undefined ? buildInstanceBind(input.versionDir, effDigest) : undefined
  return {
    ...(input.accessBinding === undefined ? {} : { accessBinding: input.accessBinding }),
    runId: result.runId,
    package: { name: input.package.name, version: input.package.version },
    scenarioId: result.scenarioId,
    startedAt: result.startedAt,
    datasetDigest: effDigest,
    ...(inputDigest !== undefined ? { inputDigest } : {}),
    datasetSummary: {
      objects: dataset.objects.length,
      relations: dataset.relations.length,
      behaviors: dataset.behaviors?.length ?? 0,
      candidates: dataset.candidates.length,
    },
    redlines: [...new Set(input.redlines.filter((p) => typeof p === 'string' && p !== ''))],
    ...(prep !== undefined ? { prep } : {}),
    ...(input.refillsRunId === undefined ? {} : { refillsRunId: input.refillsRunId }),
    ...(mappingReceipt === undefined ? {} : { mappingReceipt }),
    ...(input.trial === undefined ? {} : { trial: input.trial }),
    ...(input.ablation === undefined ? {} : { ablation: input.ablation }),
    ...(input.eval === undefined ? {} : { eval: input.eval }),
    ...(input.analysisMode === undefined ? {} : { analysisMode: input.analysisMode }),
    ...(instanceBind === undefined ? {} : { instanceBind }),
    result,
    savedAt,
  }
}

/**
 * 三层实例绑定推导（ontology-three-layer P3）：B（包@版本 + 派生 manifest sourceDigest）、
 * K（knowledgeRef 解析到的 k-<seq>；未绑定 null；K 暂不可解析时记录原始引用）、数据指纹。
 * 读取失败（未派生/目录不可读）返回 undefined——旧路径零回归，不虚构绑定。
 */
export function buildInstanceBind(versionDir: string, datasetDigestValue: string): InstanceBind | undefined {
  try {
    const meta = readPackageMeta(versionDir)
    const manifest = readManifest(versionDir)
    const kres = meta.knowledgeRef !== undefined ? resolveKnowledgeBinding(versionDir, meta) : null
    return {
      businessOntology: {
        package: `${meta.name}@${meta.version}`,
        manifestDigest: manifest?.sourceDigest ?? null,
      },
      knowledgeVersion:
        kres !== null && kres.ok
          ? kres.binding.kver
          : meta.knowledgeRef !== undefined
            ? meta.knowledgeRef.version
            : null,
      datasetDigest: datasetDigestValue,
    }
  } catch {
    return undefined
  }
}

/**
 * 映射校验回执推导（audit-package P1a）：
 * - connector + 证据（配置映射连接器透传）→ mappingApplied:true + 诊断/计数/锚点；
 * - connector + 无证据（手写连接器自映射）→ mappingApplied:false，显式无 source-map 回执；
 * - inline/file → mappingApplied:false（直入数据，无映射环节）；
 * - 未声明 provenance 且无证据 → 不落键（零回归）。
 */
function buildMappingReceipt(
  evidence: MappingEvidenceInput | undefined,
  inputDs: RuntimeDataset,
  datasetDigestValue: string,
  issuedAt: string,
): MappingReceipt | undefined {
  const provenance = inputDs.provenance
  if (provenance === undefined && evidence === undefined) return undefined
  const mappingApplied = evidence?.mappingApplied ?? false
  return {
    receiptVersion: 1,
    provenance: provenance ?? 'unspecified',
    mappingApplied,
    ...(evidence?.mapBasis === undefined ? {} : { mapBasis: evidence.mapBasis }),
    ...(evidence?.sourceAnchor === undefined ? {} : { sourceAnchor: evidence.sourceAnchor }),
    ...(evidence?.diagnostics === undefined
      ? {}
      : { diagnostics: summarizeDiagnostics(evidence.diagnostics) }),
    counts: {
      objects: inputDs.objects.length,
      relations: inputDs.relations.length,
      behaviors: inputDs.behaviors?.length ?? 0,
      candidates: inputDs.candidates.length,
    },
    ...(evidence?.businessWindow === undefined ? {} : { businessWindow: evidence.businessWindow }),
    datasetDigest: datasetDigestValue,
    issuedAt,
  }
}

/** 诊断汇总：错误/警告计数 + 代码归并计数（不展开行数据、不带短语）。 */
function summarizeDiagnostics(
  issues: readonly ValidationIssue[],
): NonNullable<MappingReceipt['diagnostics']> {
  let errors = 0
  let warnings = 0
  const byCode = new Map<string, { code: string; level: string; count: number }>()
  for (const issue of issues) {
    if (issue.level === 'error') errors += 1
    else if (issue.level === 'warn') warnings += 1
    const key = `${issue.level}\u0000${issue.code}`
    const entry = byCode.get(key)
    if (entry === undefined) byCode.set(key, { code: issue.code, level: issue.level, count: 1 })
    else entry.count += 1
  }
  return {
    errors,
    warnings,
    codes: [...byCode.values()].sort((a, b) =>
      a.level === b.level ? (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) : a.level < b.level ? -1 : 1,
    ),
  }
}

/**
 * 运行规则面指纹（review-decision 同一算法，实现下沉 core 供包清单共用）：
 * 包身份 + 规则命中日志（ruleId/score 排序）。换规则后旧决定不得照常套用。
 *
 * 规范化语义与 runtime `actionDigest`（agent-approval.ts）逐字节一致——
 * undefined/'undefined'、NaN/'NaN'、±Infinity 显式字面（score 为 NaN 时两实现仍同指纹，
 * 已落库 ReviewDecision.ruleFingerprint 不因本次下沉漂移）。注意与 runstore 自用
 * canonicalJson（datasetDigest）语义不同：那边 NaN→'null'，此处不得复用。
 */
export function ruleBasisDigest(rec: RunRecord): string {
  const actionCanonical = (value: unknown): string => {
    if (value === undefined) return 'undefined'
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity'
    }
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
    if (Array.isArray(value)) return `[${value.map(actionCanonical).join(',')}]`
    const r = value as Record<string, unknown>
    const keys = Object.keys(r).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${actionCanonical(r[k])}`).join(',')}}`
  }
  return createHash('sha256').update(actionCanonical({
    action: 'review-rule-basis',
    package: `${rec.package.name}@${rec.package.version}`,
    ruleHitLog: [...rec.result.ruleHitLog]
      .map((h) => ({ ruleId: h.ruleId, score: h.score }))
      .sort((a, b) => (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : a.score - b.score)),
    // 试算运行把草案集折进指纹（评审 gap-6：试算指纹与正式运行不得互认，决定不串味）；
    // 正式运行不落此键——既有 ReviewDecision.ruleFingerprint 字节兼容不变。
    ...(rec.trial === undefined ? {} : { trial: [...rec.trial.draftIds].sort() }),
  })).digest('hex')
}

/** runs/ 目录（workspace 根之下）。 */
export function runsDir(root: string): string {
  return join(root, RUNS_DIR)
}

function recordPath(root: string, runId: unknown): string {
  return join(runsDir(root), `${requireSafeRunId(runId)}.json`)
}

function assertInsideRoot(root: string, dir: string): void {
  if (!isInsideDir(root, dir)) {
    throw new PackageStoreError('INVALID_ARGS', 'invalid run path')
  }
}

/** compare 消费的候选元素形：错型元素在加载期即 PACKAGE_MALFORMED，不带到调用方 TypeError。 */
function isCandidateShaped(c: unknown): boolean {
  if (typeof c !== 'object' || c === null) return false
  const v = c as Record<string, unknown>
  return (
    typeof v.candidateId === 'string' &&
    (v.riskScore === null || (typeof v.riskScore === 'number' && Number.isFinite(v.riskScore))) &&
    Array.isArray(v.hitRuleIds) &&
    v.hitRuleIds.every((x) => typeof x === 'string') &&
    Array.isArray(v.pendingChecks) &&
    v.pendingChecks.every(
      (p) =>
        typeof p === 'object' && p !== null &&
        typeof (p as Record<string, unknown>).note === 'string' &&
        ((p as Record<string, unknown>).ruleId === undefined ||
          typeof (p as Record<string, unknown>).ruleId === 'string'),
    )
  )
}

/** excluded 元素形（compareRunRecords 的 exKey 消费面）。 */
function isExcludedShaped(x: unknown): boolean {
  if (typeof x !== 'object' || x === null) return false
  const v = x as Record<string, unknown>
  return typeof v.candidateId === 'string' && typeof v.ruleId === 'string'
}

/** 轻形状校验：加载器验形（损坏记录 fail-loud，不裸抛 TypeError）。 */
export function isRunRecord(value: unknown): value is RunRecord {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  const pkg = v.package as Record<string, unknown> | undefined
  const result = v.result as Record<string, unknown> | undefined
  const audit = result?.audit as Record<string, unknown> | undefined
  return (
    typeof v.runId === 'string' &&
    typeof v.scenarioId === 'string' &&
    typeof v.startedAt === 'string' &&
    typeof v.savedAt === 'string' &&
    typeof v.datasetDigest === 'string' &&
    typeof pkg === 'object' && pkg !== null &&
    typeof pkg.name === 'string' &&
    typeof pkg.version === 'string' &&
    Array.isArray(v.redlines) &&
    v.redlines.every((p) => typeof p === 'string') &&
    typeof result === 'object' && result !== null &&
    Array.isArray(result.candidates) &&
    result.candidates.every(isCandidateShaped) &&
    Array.isArray(result.excluded) &&
    result.excluded.every(isExcludedShaped) &&
    result.humanReviewRequired === true &&
    typeof audit === 'object' && audit !== null &&
    Array.isArray(audit.forbiddenPhraseHits)
  )
}

/** 落盘运行记录（人审面；同 runId 覆盖）。返回文件绝对路径（服务端内部用，勿回显模型面）。 */
export function saveRunRecord(root: string, record: RunRecord): string {
  requireSafeRunId(record.runId)
  const dir = runsDir(root)
  assertInsideRoot(root, dir)
  mkdirSync(dir, { recursive: true })
  const file = recordPath(root, record.runId)
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  return file
}

/** 读取运行记录。非法 runId → INVALID_ARGS；缺失 → NOT_FOUND；损坏 → PACKAGE_MALFORMED。 */
export function loadRunRecord(root: string, runId: unknown): RunRecord {
  const file = recordPath(root, runId)
  if (!existsSync(file)) {
    throw new PackageStoreError('NOT_FOUND', `run ${String(runId)} not found`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new PackageStoreError('PACKAGE_MALFORMED', `run ${String(runId)} record is corrupt`)
  }
  if (!isRunRecord(parsed)) {
    throw new PackageStoreError('PACKAGE_MALFORMED', `run ${String(runId)} record is corrupt`)
  }
  return parsed
}

/** phraseRegistry 持久后端的读取面（cross-process recall；只用于遮蔽）。 */
export function loadRunRedlines(root: string, runId: string): string[] | undefined {
  if (!isSafeRunId(runId)) return undefined
  try {
    return loadRunRecord(root, runId).redlines
  } catch {
    return undefined
  }
}

/** 列出全部运行记录（savedAt 降序，同刻按 runId 升序保确定性）；损坏条目跳过。 */
export function listRunRecords(root: string): RunRecord[] {
  const dir = runsDir(root)
  if (!existsSync(dir)) return []
  const out: RunRecord[] = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const file = join(dir, name)
    if (!statSync(file).isFile()) continue
    try {
      out.push(loadRunRecord(root, name.slice(0, -'.json'.length)))
    } catch {
      /* skip malformed entries — 显式 load 仍 fail-loud */
    }
  }
  return out.sort((a, b) =>
    a.savedAt === b.savedAt ? (a.runId < b.runId ? -1 : 1) : a.savedAt > b.savedAt ? -1 : 1,
  )
}

/** 归档导出（S2.4）：RunRecord 全量 + archivedAt，落 runs/exports/<runId>.json（覆盖幂等）。 */
export function exportRunArchive(
  root: string,
  runId: unknown,
): { locator: string; archive: RunArchive } {
  const id = requireSafeRunId(runId)
  const record = loadRunRecord(root, id)
  const dir = join(runsDir(root), RUNS_EXPORTS_DIR)
  assertInsideRoot(root, dir)
  mkdirSync(dir, { recursive: true })
  const archive: RunArchive = { ...record, archivedAt: new Date().toISOString() }
  writeFileSync(join(dir, `${id}.json`), `${JSON.stringify(archive, null, 2)}\n`, 'utf8')
  return { locator: `${RUNS_DIR}/${RUNS_EXPORTS_DIR}/${id}.json`, archive }
}

/* ───────────────────── 审计包（audit-package P1a） ───────────────────── */

/** 包清单（完整性层 + 分层责任 + 可验边界；manifest 自身不入 files——自证到成员为止）。 */
export interface RunExportManifest {
  kind: 'RunExportManifest'
  runId: string
  package: { name: string; version: string }
  scenarioId: string
  exportedAt: string
  /** 包内逐文件指纹（成员文件名 + sha256 + 字节数）。 */
  files: Array<{ name: string; sha256: string; bytes: number }>
  fingerprints: {
    datasetDigest: string
    inputDigest?: string
    /** ruleBasisDigest（review-decision 同一算法；换规则后旧决定不得套用）。 */
    ruleFingerprint: string
    /** 映射契约 sourceDigest（mappingReceipt.mapBasis.sourceDigest）。 */
    mapSourceDigest?: string
    /** 包派生 manifest sourceDigest（派生链指纹；包目录可读时）。 */
    packageSourceDigest?: string
  }
  humanReviewRequired: true
  /** 三层实例绑定（P3 归层声明）：审计包随行声明本次判定绑定的 B/K/数据三层（旧记录缺省不落键）。 */
  instanceBind?: InstanceBind
  /** 分层责任 → 可指认技术证据（合同语言同构本地 docs/design/raas-responsibility-clause.zh.md，不入库）。 */
  responsibility: {
    process: { owner: 'platform'; evidence: string[] }
    determination: { owner: 'human-reviewer'; evidence: string[] }
    data: { owner: 'customer'; evidence: string[] }
  }
  /** 可验什么、不可验什么（未签=P1a 可复核口径；signed 模板见 VERIFIABILITY_SIGNED）。 */
  verifiability: { canVerify: string[]; cannotVerify: string[] }
  /**
   * 签名标记（signed-delivery P1b，信息位——被签名覆盖自身）：
   * 本包已签、用哪把钥匙、签名块在哪。未签包不落键。
   */
  signature?: { keyId: string; alg: 'ed25519'; file: string }
}

/** 责任映射与可验边界（常量模板 + 字段路径引用；无业务短语，不进禁语扫描面）。 */
const RESPONSIBILITY = {
  process: {
    owner: 'platform' as const,
    evidence: [
      'run.json#/mappingReceipt（映射校验回执：来源/诊断/计数）',
      'run.json#/datasetDigest + inputDigest（数据指纹）',
      'run.json#/result/ruleHitLog（规则命中计分流水）',
      'run.json#/result/audit（三层闭合审计与禁语扫描）',
      'manifest.json#/fingerprints（包级指纹）',
    ],
  },
  determination: {
    owner: 'human-reviewer' as const,
    evidence: [
      'chain.json#/decisions[]（复核决定：reviewer + ruleFingerprint + snapshotDigest 绑定）',
      'chain.json#/proposals[] + actions[]（处置动作与外部回执）',
    ],
  },
  data: {
    owner: 'customer' as const,
    evidence: [
      'run.json#/mappingReceipt/provenance（数据来源标记）',
      'run.json#/mappingReceipt/sourceAnchor（快照/文件锚点）',
    ],
  },
}

const VERIFIABILITY = {
  canVerify: [
    '包内文件完整性（manifest.json#/files 逐文件 sha256 对照）',
    '一次判定的计算过程（证据链 + ruleHitLog + 审计项逐条对账）',
    '人审认定与运行的绑定关系（决定指纹与运行指纹一致性）',
    '数据映射校验结果（mappingReceipt 诊断与计数）',
  ],
  cannotVerify: [
    '本包完整性为同信任域自证（无平台签名）——离线验签属 P1b 路线图，不在本包承诺范围',
    '输入数据本身的真实性与及时性（数据层责任归数据提供方）',
    '定性结论（认定层责任归人审方；本包只含候选 + 证据链 + 人审提示）',
  ],
}

/** signed-delivery P1b：带平台签名的可验边界（信任根公钥离线验签）。 */
export const VERIFIABILITY_SIGNED = {
  canVerify: [
    '包来源（Ed25519 平台签名对照信任根公钥，离线验签）',
    '包内文件完整性（manifest.json#/files 逐文件 sha256 对照）',
    '一次判定的计算过程（证据链 + ruleHitLog + 审计项逐条对账）',
    '人审认定与运行的绑定关系（决定指纹与运行指纹一致性；人审决定随签名覆盖）',
    '数据映射校验结果（mappingReceipt 诊断与计数）',
  ],
  cannotVerify: [
    '输入数据本身的真实性与及时性（数据层责任归数据提供方）',
    '定性结论（认定层责任归人审方；本包只含候选 + 证据链 + 人审提示）',
    '签名时刻的权威时间戳（createdAt 为签发方自报；时间戳服务属路线图外）',
  ],
}

/** 审计包导出结果（全部 workspace 相对 locator）。 */
export interface AuditPackageExport {
  locator: string
  manifestLocator: string
  reportLocator: string
  chainLocator?: string
  archivedAt: string
  manifest: RunExportManifest
  /** 归档本体（人审面完整，含短语；模型面摘要另走脱敏闸）。 */
  archive: RunArchive
}

/**
 * 统一审计包（audit-package P1a）：run + 报表投影 + 治理链（可选）+ 包清单，
 * 一次写出 runs/exports/ 全套（覆盖幂等）。工具面与 wire 同调此函数——
 * 两个出口交付物逐字段同构。客户审计员脱离平台 UI 仅凭包内容复核一次判定。
 */
export function exportAuditPackage(
  root: string,
  runId: unknown,
  extras?: { chain?: unknown },
): AuditPackageExport {
  const id = requireSafeRunId(runId)
  const record = loadRunRecord(root, id)
  const dir = join(runsDir(root), RUNS_EXPORTS_DIR)
  assertInsideRoot(root, dir)
  mkdirSync(dir, { recursive: true })
  const rel = (name: string): string => `${RUNS_DIR}/${RUNS_EXPORTS_DIR}/${name}`
  const write = (name: string, body: unknown): { name: string; sha256: string; bytes: number } => {
    const text = `${JSON.stringify(body, null, 2)}\n`
    const bytes = Buffer.byteLength(text, 'utf8')
    writeFileSync(join(dir, name), text, 'utf8')
    return { name, sha256: createHash('sha256').update(text).digest('hex'), bytes }
  }

  const exportedAt = new Date().toISOString()
  const archive: RunArchive = { ...record, archivedAt: exportedAt }
  const report = buildRunReport(record)
  const members = [write(`${id}.json`, archive), write(`${id}-report.json`, report)]
  let chainLocator: string | undefined
  const chainFile = join(dir, `${id}-chain.json`)
  if (extras?.chain !== undefined) {
    members.push(write(`${id}-chain.json`, { runId: id, ...(extras.chain as object) }))
    chainLocator = rel(`${id}-chain.json`)
  } else if (existsSync(chainFile)) {
    // 无治理链数据源（CLI）：清掉上次导出的链文件——不留游离未登记成员（评审 gap-2）
    rmSync(chainFile, { force: true })
  }

  const manifest: RunExportManifest = {
    kind: 'RunExportManifest',
    runId: id,
    package: { name: record.package.name, version: record.package.version },
    scenarioId: record.scenarioId,
    exportedAt,
    files: members,
    fingerprints: {
      datasetDigest: record.datasetDigest,
      ...(record.inputDigest === undefined ? {} : { inputDigest: record.inputDigest }),
      ruleFingerprint: ruleBasisDigest(record),
      ...(record.mappingReceipt?.mapBasis?.sourceDigest === undefined
        ? {}
        : { mapSourceDigest: record.mappingReceipt.mapBasis.sourceDigest }),
      ...packageSourceDigestOf(root, record),
    },
    humanReviewRequired: true,
    ...(record.instanceBind === undefined ? {} : { instanceBind: record.instanceBind }),
    responsibility: RESPONSIBILITY,
    verifiability: VERIFIABILITY,
  }
  // manifest 不自列（自证到成员为止）：files 只登记成员文件的指纹。
  write(`${id}-manifest.json`, manifest)

  return {
    locator: rel(`${id}.json`),
    manifestLocator: rel(`${id}-manifest.json`),
    reportLocator: rel(`${id}-report.json`),
    ...(chainLocator === undefined ? {} : { chainLocator }),
    archivedAt: exportedAt,
    manifest,
    archive,
  }
}

/** 包派生链指纹（版本目录可读时读 DerivedManifest.sourceDigest；否则缺省不落键）。 */
function packageSourceDigestOf(
  root: string,
  record: RunRecord,
): { packageSourceDigest?: string } {
  try {
    const dir = join(root, 'packages', record.package.name, record.package.version)
    const manifest = readManifest(dir)
    return manifest === null ? {} : { packageSourceDigest: manifest.sourceDigest }
  } catch {
    return {}
  }
}

/* ───────────────────────── 两轮对比（S2.2） ───────────────────────── */

/**
 * 对比面评测槽（断链④ 数字链路透出）：步数/token/评测元数据 digest/金标判定 accuracy。
 * 与消融表同口径（evalFaceOf）；缺席侧/缺字段 null，不补 0 不虚构。
 */
export interface RunEvalFace {
  steps: number | null
  tokens: number | null
  evalMetaDigest: string | null
  accuracy: AblationAccuracy | null
  /** 数字出处（防虚报对账）：measured=实测采集 / self-reported=自报（含 in-band）/ mixed=字段混合。 */
  source: 'measured' | 'self-reported' | 'mixed' | null
}

export interface RunDiffCandidate {
  candidateId: string
  riskScoreA: number | null
  riskScoreB: number | null
  /** B − A；单侧缺失为 null。 */
  riskScoreDelta: number | null
  hitRuleIdsAdded: string[]
  hitRuleIdsRemoved: string[]
  pendingChecksAdded: string[]
  pendingChecksRemoved: string[]
  /** 六证据态透出（断链④）：各侧证据链证据态（链序）；候选缺席侧 null，缺标注如实空数组。 */
  evidenceStatesA: EvidenceState[] | null
  evidenceStatesB: EvidenceState[] | null
}

export interface RunDiff {
  runIdA: string
  runIdB: string
  scenarioA: string
  scenarioB: string
  packageA: { name: string; version: string }
  packageB: { name: string; version: string }
  sameDataset: boolean
  candidates: RunDiffCandidate[]
  excludedAdded: Array<{ candidateId: string; ruleId: string }>
  excludedRemoved: Array<{ candidateId: string; ruleId: string }>
  auditPassedA: boolean
  auditPassedB: boolean
  /** 试算标记（zero-concept-loop P2）：对照双方是否试算运行（试算≠正式的显式信号）。 */
  trialA?: { draftIds: string[] }
  trialB?: { draftIds: string[] }
  /** 消融标记（吸收清单 P0-2）：对照双方的消融轴/变体（缺省 = 基线）。 */
  ablationA?: AblationTag
  ablationB?: AblationTag
  /** 三层实例绑定（P3 对比面读绑定）：哪一侧的 B/K/数据绑定（旧记录缺省不落键）。 */
  instanceBindA?: InstanceBind
  instanceBindB?: InstanceBind
  /** 评测槽（断链④ 数字链路透出）：步数/token/评测元数据/金标判定 accuracy（缺字段 null）。 */
  evalA: RunEvalFace
  evalB: RunEvalFace
  humanReviewRequired: true
}

/** 待核实点归一键（ruleId + note）；输出为可读形态。 */
function pendingKey(p: { ruleId?: string; note: string }): string {
  return p.ruleId ? `${p.ruleId}: ${p.note}` : p.note
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 证据链证据态抽取（null=缺省口径）：链序保留，未标注链如实跳过；候选缺席侧 null。 */
function evidenceStatesOf(
  c: { evidenceChains?: ReadonlyArray<{ evidenceState?: EvidenceState | null }> } | undefined,
): EvidenceState[] | null {
  if (c === undefined) return null
  return (c.evidenceChains ?? []).flatMap((e) =>
    e.evidenceState === undefined || e.evidenceState === null ? [] : [e.evidenceState])
}

/**
 * 评测槽提取（消融表/对比面同口径，断链④）：步数/token/评测元数据按**出处分级**合并
 * （防虚报对账）——measured（实测采集）> in-band（RunRecord.eval，agent 不可写）>
 * self-reported（自报），字段级裁决（同源后报覆盖同名字段；跨源低优先不得覆盖高优先，
 * 自报虚数压不掉实测值）；accuracy 由 judgeRun 判定台账聚合（缺数非错答不进分母），
 * 无判定 null——面内不虚构。source=胜出字段出处聚合（in-band 计自报口径）。
 */
function evalFaceOf(record: RunRecord, ledger: readonly EvalLedgerEntry[]): RunEvalFace {
  const selfM: EvalMetrics = {}
  const measuredM: EvalMetrics = {}
  let selfMeta: EvalMeta | undefined
  let measuredMeta: EvalMeta | undefined
  const judgments: EvalJudgmentEntry[] = []
  for (const e of ledger) {
    if (e.runId !== record.runId) continue
    if (e.kind === 'metrics') {
      const target = e.source === 'measured' ? measuredM : selfM
      Object.assign(target, e.metrics)
      if (e.meta !== undefined) {
        if (e.source === 'measured') measuredMeta = { ...(measuredMeta ?? {}), ...e.meta }
        else selfMeta = { ...(selfMeta ?? {}), ...e.meta }
      }
    } else {
      judgments.push(e)
    }
  }
  // 出处分级落位（后放覆盖）：自报 → in-band → 实测
  const win = new Map<string, { v: number; src: 'measured' | 'in-band' | 'self-reported' }>()
  const put = (m: EvalMetrics | undefined, src: 'measured' | 'in-band' | 'self-reported'): void => {
    for (const [k, v] of Object.entries(m ?? {})) {
      if (typeof v === 'number' && Number.isFinite(v)) win.set(k, { v, src })
    }
  }
  put(selfM, 'self-reported')
  put(record.eval?.metrics, 'in-band')
  put(measuredM, 'measured')
  const metrics: EvalMetrics = {}
  for (const [k, { v }] of win) (metrics as unknown as Record<string, number>)[k] = v
  const meta = measuredMeta ?? record.eval?.meta ?? selfMeta
  const srcs = new Set([...win.values()].map((x) => x.src))
  const source: RunEvalFace['source'] =
    srcs.size === 0 ? null
      : [...srcs].every((s) => s === 'measured') ? 'measured'
        : [...srcs].every((s) => s !== 'measured') ? 'self-reported'
          : 'mixed'
  return {
    steps: win.get('steps')?.v ?? null,
    tokens: Object.keys(metrics).length === 0 ? null : effectiveTokens(metrics),
    evalMetaDigest: meta === undefined ? null : evalMetaDigest(meta),
    accuracy: summarizeJudgments(judgments),
    source,
  }
}

/** 两轮运行记录 → 对比视图（报告面投影；缺席侧 null 不补 0）。 */
export function buildRunDiffView(a: RunRecord, b: RunRecord, ledger: readonly EvalLedgerEntry[] = []): RunDiffView {
  return diffViewOf(compareRunRecords(a, b, ledger))
}

/**
 * 两轮对比（纯函数）：候选按 candidateId 并集，B 相对 A 的命中/待核实增删、分数 delta。
 * 跨版本（fork 改权重）与跨场景（同数据多视角）同口径——同数据由 datasetDigest 标记。
 * 评测槽（steps/token/accuracy）与六证据态随 ledger/证据链透出（断链④；缺省不虚构）。
 */
export function compareRunRecords(a: RunRecord, b: RunRecord, ledger: readonly EvalLedgerEntry[] = []): RunDiff {
  const candA = new Map(a.result.candidates.map((c) => [c.candidateId, c]))
  const candB = new Map(b.result.candidates.map((c) => [c.candidateId, c]))
  const ids: string[] = []
  for (const c of a.result.candidates) ids.push(c.candidateId)
  for (const c of b.result.candidates) if (!candA.has(c.candidateId)) ids.push(c.candidateId)
  const candidates: RunDiffCandidate[] = ids.map((candidateId) => {
    const ca = candA.get(candidateId)
    const cb = candB.get(candidateId)
    const scoreA = ca === undefined ? null : finiteOrNull(ca.riskScore)
    const scoreB = cb === undefined ? null : finiteOrNull(cb.riskScore)
    const hitsA = new Set((ca?.hitRuleIds ?? []).filter((x) => typeof x === 'string'))
    const hitsB = new Set((cb?.hitRuleIds ?? []).filter((x) => typeof x === 'string'))
    const pendA = new Set((ca?.pendingChecks ?? []).map(pendingKey))
    const pendB = new Set((cb?.pendingChecks ?? []).map(pendingKey))
    return {
      candidateId,
      riskScoreA: scoreA,
      riskScoreB: scoreB,
      riskScoreDelta: scoreA !== null && scoreB !== null ? scoreB - scoreA : null,
      hitRuleIdsAdded: [...hitsB].filter((x) => !hitsA.has(x)),
      hitRuleIdsRemoved: [...hitsA].filter((x) => !hitsB.has(x)),
      pendingChecksAdded: [...pendB].filter((x) => !pendA.has(x)),
      pendingChecksRemoved: [...pendA].filter((x) => !pendB.has(x)),
      evidenceStatesA: evidenceStatesOf(ca),
      evidenceStatesB: evidenceStatesOf(cb),
    }
  })
  const exKey = (x: { candidateId: string; ruleId: string }): string => `${x.candidateId}|${x.ruleId}`
  const exA = new Map(a.result.excluded.map((x) => [exKey(x), x]))
  const exB = new Map(b.result.excluded.map((x) => [exKey(x), x]))
  return {
    runIdA: a.runId,
    runIdB: b.runId,
    scenarioA: a.scenarioId,
    scenarioB: b.scenarioId,
    packageA: a.package,
    packageB: b.package,
    sameDataset: a.datasetDigest === b.datasetDigest,
    candidates,
    excludedAdded: [...exB.values()].filter((x) => !exA.has(exKey(x))),
    excludedRemoved: [...exA.values()].filter((x) => !exB.has(exKey(x))),
    auditPassedA: a.result.audit.passed === true,
    auditPassedB: b.result.audit.passed === true,
    ...(a.trial === undefined ? {} : { trialA: { draftIds: a.trial.draftIds } }),
    ...(b.trial === undefined ? {} : { trialB: { draftIds: b.trial.draftIds } }),
    ...(a.ablation === undefined ? {} : { ablationA: a.ablation }),
    ...(b.ablation === undefined ? {} : { ablationB: b.ablation }),
    ...(a.instanceBind === undefined ? {} : { instanceBindA: a.instanceBind }),
    ...(b.instanceBind === undefined ? {} : { instanceBindB: b.instanceBind }),
    evalA: evalFaceOf(a, ledger),
    evalB: evalFaceOf(b, ledger),
    humanReviewRequired: true,
  }
}

/** 金标判定聚合（accuracy 列）：rate = satisfied/answered（缺数 cannot_answer 不进分母）；无判定 null。 */
export interface AblationAccuracy {
  answered: number
  satisfied: number
  cannotAnswer: number
  rate: number | null
}

/** 消融表一行（吸收清单 P0-2 评测 lift）：run 派生指标 + 评测侧自报步数/token 列。 */
export interface AblationTableRow {
  runId: string
  axis: string
  variant: string
  candidateCount: number
  /** 全候选命中规则并集数。 */
  hitRuleCount: number
  excludedCount: number
  pendingCheckCount: number
  auditPassed: boolean
  /** 平均推理步数（eval.metrics.steps 自报；缺省 null 不补 0——缺席侧 null 口径）。 */
  steps: number | null
  /** token 计法 (prompt − cached) + completion（effectiveTokens；缺省 null）。 */
  tokens: number | null
  /** 评测元数据 digest（evalMetaDigest；换模型/环境/数据集即换指纹，缺省 null）。 */
  evalMetaDigest: string | null
  /** 金标判定聚合（judgeRun 台账；无判定 null——不虚构准确率）。 */
  accuracy: AblationAccuracy | null
  /** 数字出处（防虚报对账）：measured=实测采集 / self-reported=自报 / mixed=字段混合；无数字 null。 */
  evalSource: 'measured' | 'self-reported' | 'mixed' | null
}

/**
 * 判定聚合（纯函数）：answered = 非缺数判定；rate = satisfied/answered（4 位确定性小数）。
 * 同金标多版本（金标改版重判）按**现行版本**聚合——台账序最新 goldenSha256 为现行版，
 * 旧版判定行留痕在台账（审计可见）但不进分母（防 stale+fresh 双计灌水 accuracy）；
 * 同版多判定逐条计数（`--force`「判定逐条计数」语义不变）。
 */
function summarizeJudgments(judgments: readonly EvalJudgmentEntry[]): AblationAccuracy | null {
  if (judgments.length === 0) return null
  // 每个金标的现行版本 = 台账序最后一行的指纹（judgeRun 总判当前金标内容，后判即新版）
  const activeSha = new Map<string, string>()
  for (const j of judgments) activeSha.set(j.goldenId, j.goldenSha256)
  let answered = 0
  let satisfied = 0
  let cannotAnswer = 0
  for (const j of judgments) {
    if (activeSha.get(j.goldenId) !== j.goldenSha256) continue
    if (j.result.verdict === 'cannot_answer') {
      cannotAnswer++
      continue
    }
    answered++
    if (j.result.satisfied === true) satisfied++
  }
  return {
    answered,
    satisfied,
    cannotAnswer,
    rate: answered > 0 ? Math.round((satisfied / answered) * 10000) / 10000 : null,
  }
}

/**
 * 消融对照表（多 run 投影；纯函数）：按传入顺序出表——首行通常是基线（无 ablation 标记
 * → axis/variant 记 'baseline'）。步数/token/评测元数据优先 RunRecord.eval（in-band 自报），
 * 缺席时取评测台账后报（同 runId 字段级合并）；准确率由 judgeRun 判定台账聚合（缺数非错答
 * 不进分母），无判定如实 null——表内不虚构。
 * BKN 消融表口径：配置 → 通过率/平均步数/平均 Token。
 */
export function buildAblationTable(
  runs: readonly RunRecord[],
  ledger: readonly EvalLedgerEntry[] = [],
): AblationTableRow[] {
  return runs.map((r) => {
    const hits = new Set<string>()
    let pendingCheckCount = 0
    for (const c of r.result.candidates) {
      for (const h of c.hitRuleIds ?? []) hits.add(h)
      pendingCheckCount += (c.pendingChecks ?? []).length
    }
    // 评测槽与对比面同口径（evalFaceOf 单点）：出处分级合并（measured 不被自报覆盖）、
    // 台账字段级合并、accuracy 聚合
    const face = evalFaceOf(r, ledger)
    return {
      runId: r.runId,
      axis: r.ablation?.axis ?? 'baseline',
      variant: r.ablation?.variant ?? 'baseline',
      candidateCount: r.result.candidates.length,
      hitRuleCount: hits.size,
      excludedCount: r.result.excluded.length,
      pendingCheckCount,
      auditPassed: r.result.audit.passed === true,
      steps: face.steps,
      tokens: face.tokens,
      evalMetaDigest: face.evalMetaDigest,
      accuracy: face.accuracy,
      evalSource: face.source,
    }
  })
}
