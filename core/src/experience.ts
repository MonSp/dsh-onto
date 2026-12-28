/**
 * 经验闭环（experience-loop）：任务结构签名与经验记录（spec experience-loop S4）。
 *
 * 签名不是任务描述文本，而是 O1/O2/O3 引用的结构摘要——类比按它召回，
 * 它同时就是适用边界（签名不匹配的域不迁移）。全部字段从 OntologyPackage +
 * datasetSummary 机械导出，无自由文本、无 embedding。
 *
 * RunRecord 管「发生了什么」（runstore，人审面留痕）；ExperienceNote 管
 * 「经验学到了什么」（学习层标注）。分开存（runs/ vs experiences/），互不覆盖。
 * 三层本体归层（ontology-three-layer P3）：经验属实例本体（I）——经验卡随 RunRecord
 * 携带 instanceBind（B/K/数据三层绑定），可回指其运行的本体快照。
 * @module @dsh-onto/core/experience
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { findConclusionPhrases } from './llm.js'
import { isSafeRunId, type RunRecord } from './runstore.js'
import { isInsideDir, PackageStoreError } from './store.js'
import type { DraftItem, InstanceBind, OntologyPackage } from './types.js'

export const EXPERIENCES_DIR = 'experiences'

export interface TaskSignature {
  scenarioId: string
  /** <name>@<version>；跨包参赛须在 externalRefs 声明。 */
  packageScope: string
  /** scenario.goal 归一（trim，取场景卡原文，不自由发挥）。 */
  goalClass: string
  /** pipeline 规范串：DATA_INGEST>BEHAVIOR_CALL>RULE_EVALUATE(before-scoring)>… */
  stepShape: string
  /** scoreRefs/exclusionRefs/全量（排序去重）。 */
  ruleRefs: string[]
  /**
   * 圈内规则语义指纹（id:weight:expression[:threshold] 排序串）。
   * 仅 ruleRefs 不够——同包改权重/表达式后 digest 必须变，否则同构短路复用过期 DiffTable。
   * 可选：0.2.0 前落盘的旧签名无此字段（isLegacySignature）；比对走诚实路径，
   * 人工 annotate 时按当前包升版（upgradeLegacySignature），不做无确认的全量补算。
   */
  ruleShape?: string[]
  /** pipeline skillRefs 并集（排序去重）。 */
  skillRefs: string[]
  /** inputs 的 `name:type` 排序串。 */
  inputShape: string[]
  /** datasetSummary.candidates 分档（S<50，M<500，L 其余）。 */
  dataBand: 'S' | 'M' | 'L'
  /** sha256(canonicalJson(以上字段))——精确同构判定。 */
  digest: string
}

/** 键序稳定的规范 JSON（同 runstore 口径：对象键递归排序；数组保序）。 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const s = JSON.stringify(value)
    return s === undefined ? 'null' : s
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`
}

/** 候选数分档（初始值，验收时校准）。 */
export function dataBandOf(candidates: number): 'S' | 'M' | 'L' {
  if (candidates < 50) return 'S'
  if (candidates < 500) return 'M'
  return 'L'
}

export function buildTaskSignature(input: {
  pkg: OntologyPackage
  scenarioId: string
  datasetSummary: { objects: number; relations: number; behaviors: number; candidates: number }
}): TaskSignature {
  const { pkg, scenarioId, datasetSummary } = input
  const scenario = pkg.scenarios.find((s) => s.id === scenarioId)
  if (!scenario) {
    throw new PackageStoreError('NOT_FOUND', `scenario not found: ${scenarioId}`)
  }
  const stepShape = scenario.pipeline
    .map((s) => (s.order ? `${s.stepType}(before-scoring)` : s.stepType))
    .join('>')
  const scoreRefs = scenario.scoreRefs ?? pkg.scoreRules.map((r) => r.id)
  const exclusionRefs = scenario.exclusionRefs ?? pkg.exclusionRules.map((r) => r.id)
  // DERATE 包级生效：折进签名防「同签名不同降权」假同构短路
  const derateRefs = (pkg.derateRules ?? []).map((r) => r.id)
  const ruleRefs = [...new Set([...scoreRefs, ...exclusionRefs, ...derateRefs])].sort()
  const ruleShape = ruleShapeOf(pkg, ruleRefs)
  const skillRefs = [...new Set(scenario.pipeline.flatMap((s) => s.skillRefs ?? []))].sort()
  const inputShape = scenario.inputs.map((i) => `${i.name}:${i.type}`).sort()
  const core = {
    scenarioId,
    packageScope: `${pkg.meta.name}@${pkg.meta.version}`,
    goalClass: scenario.goal.trim(),
    stepShape,
    ruleRefs,
    ruleShape,
    skillRefs,
    inputShape,
    dataBand: dataBandOf(datasetSummary.candidates),
  }
  return { ...core, digest: createHash('sha256').update(canonicalJson(core)).digest('hex') }
}

/** 规则语义指纹：同 ID 改 weight/expression/threshold → digest 变（防假同构短路）。 */
function ruleShapeOf(pkg: OntologyPackage, ruleRefs: readonly string[]): string[] {
  return ruleRefs
    .map((id) => {
      const s = pkg.scoreRules.find((r) => r.id === id)
      if (s) return `${id}:${s.weight}:${s.expression}:${s.threshold ?? ''}`
      const e = pkg.exclusionRules.find((r) => r.id === id)
      if (e) return `${id}:${e.action}:${e.factor ?? ''}:${e.condition}`
      const d = (pkg.derateRules ?? []).find((r) => r.id === id)
      if (d) return `${id}:derate:${d.derateFactor}:${d.condition}`
      return id
    })
    .sort()
}

/** 0.2.0 前旧签名：无 ruleShape 字段（digest 公式亦不同，永不同构短路）。 */
export function isLegacySignature(sig: Pick<TaskSignature, 'ruleShape'>): boolean {
  return !Array.isArray(sig.ruleShape)
}

/**
 * 旧签名升版（仅人工 annotate 等写路径调用）：按当前包补 ruleShape 并重算 digest。
 * 人审触碰 = 确认该经验仍对当前包语义负责；不做后台全量补算——若规则在落盘后已改
 * 且未经人确认，保留旧签名走诚实比对（mustChange 上墙），避免假同构复用。
 * packageScope 与当前包不一致 → 返回 null（不跨包升版）。
 */
export function upgradeLegacySignature(sig: TaskSignature, pkg: OntologyPackage): TaskSignature | null {
  if (!isLegacySignature(sig)) return null
  const scope = `${pkg.meta.name}@${pkg.meta.version}`
  if (sig.packageScope !== scope) return null
  const core = {
    scenarioId: sig.scenarioId,
    packageScope: sig.packageScope,
    goalClass: sig.goalClass,
    stepShape: sig.stepShape,
    ruleRefs: sig.ruleRefs,
    ruleShape: ruleShapeOf(pkg, sig.ruleRefs),
    skillRefs: sig.skillRefs,
    inputShape: sig.inputShape,
    dataBand: sig.dataBand,
  }
  return { ...core, digest: createHash('sha256').update(canonicalJson(core)).digest('hex') }
}

/* ───────────────────────── 差异表（S4.2，类型先行；生成逻辑 P1-4） ───────────────────────── */

/** 类比的产物是差异表，不是新流程。item 只允许指到结构位（特征/OBJ.attr/ruleId/skillId/reviewFocus）。 */
export interface DiffTable {
  reusable: Array<{ item: string; note: string }>
  mustChange: Array<{ item: string; why: string }>
  unknown: Array<{ item: string; risk: string }>
}

/* ──────────────── 经验裁决（吸收清单 P2 二轮深比；Auto Ontology conversation
 * graph semantic 边同判）：两轮经验冲突时显式裁决而非并存——supersedes/contradicts/
 * refines/unrelated 是**裁决**不是关系；"unrelated 存下它才不用下次再花钱走到它"。 ──────────── */

/** 经验间裁决（语义边闭合集）：supersedes=新轮取代旧轮；contradicts=结论互斥待人审；
 * refines=同构并存（同向细化/回填；结论降级也并存但恒人审）；unrelated=签名不同构
 * （裁决存档，防重复比对）。 */
export type ExperienceVerdict = 'supersedes' | 'contradicts' | 'refines' | 'unrelated'

export interface ExperienceAdjudication {
  verdict: ExperienceVerdict
  /** 裁决依据（结构位；供人审复核与检索提示）。 */
  reason: string
  /** 裁决是否需要人审（contradicts 恒 true——互斥不得自动取舍；结论降级亦恒人审）。 */
  needsHuman: boolean
}

/**
 * 经验裁决（P2）：比较新旧两条经验（newer 按 savedAt/runId 定序）。
 * - 签名不同构（规则/技能引用面不同）→ `unrelated`（裁决存档，下轮不再比对）；
 * - 同构 + 结论互斥（success ↔ failure）→ `contradicts`（needsHuman，不自动取舍）；
 * - 同构 + 新轮更完整（partial → success）→ `supersedes`；
 * - 同构 + 同向补充 → `refines`；
 * - 同构 + 结论降级（新轮更差，如 partial → failure）→ 仍 `refines`（两轮并存，不被
 *   更差的新轮取代）但 **needsHuman 恒 true**——降级不得冒充"细化/回填"，待人审比对。
 * 纯函数确定性：同输入同裁决。
 */
export function adjudicateExperiences(
  newer: Pick<ExperienceNote, 'signature' | 'outcome'>,
  older: Pick<ExperienceNote, 'signature' | 'outcome'>,
): ExperienceAdjudication {
  // 同构判定看任务结构（场景/包域/步形/目标/输入/数据档/规则与技能引用面）；
  // ruleShape（权重/表达式指纹）差异是演进不算不同构——它决定 supersedes/refines 而非 unrelated。
  const q = newer.signature
  const s = older.signature
  const sameArr = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((x, i) => x === b[i])
  const structuralSame =
    q.scenarioId === s.scenarioId
    && q.packageScope === s.packageScope
    && q.stepShape === s.stepShape
    && q.goalClass === s.goalClass
    && q.dataBand === s.dataBand
    && sameArr([...q.ruleRefs].sort(), [...s.ruleRefs].sort())
    && sameArr([...q.skillRefs].sort(), [...s.skillRefs].sort())
    && sameArr([...q.inputShape].sort(), [...s.inputShape].sort())
  if (!structuralSame) {
    return {
      verdict: 'unrelated',
      reason: '任务结构不同构（场景/包域/步形/目标/输入/数据档/引用面有差）——裁决存档，不再重复比对',
      needsHuman: false,
    }
  }
  const rank: Record<ExperienceOutcome, number> = { failure: 0, 'pending-human': 1, partial: 2, success: 3 }
  const n = rank[newer.outcome]
  const o = rank[older.outcome]
  // 未决态（pending-human）不是定论——它本身带着未闭合的人审义务：涉未决的裁决一律
  // needsHuman（未决经验不得无人审自动取代/被取代已定结论，与"结论降级恒人审"同口径）。
  const involvesPending = newer.outcome === 'pending-human' || older.outcome === 'pending-human'
  // 互斥对严格限定 success ↔ failure（唯一正反结论）；partial/pending-human 是弱结论不与人互斥
  if ((n === 3 && o === 0) || (n === 0 && o === 3)) {
    return {
      verdict: 'contradicts',
      reason: `结论互斥（${older.outcome} ↔ ${newer.outcome}）——不得自动取舍，待人审裁决`,
      needsHuman: true,
    }
  }
  if (n > o) {
    return {
      verdict: 'supersedes',
      reason: `同构且新轮更完整（${older.outcome} → ${newer.outcome}）——新轮取代旧轮${involvesPending ? '；涉未决（pending-human）恒人审，取代待人工确认' : ''}`,
      needsHuman: involvesPending,
    }
  }
  if (n < o) {
    // 结论降级（新轮更差）：不取代、不冒充"细化/回填"——并存归档但恒人审（认定在人工）
    return {
      verdict: 'refines',
      reason: `同构但结论降级（${older.outcome} → ${newer.outcome}）——新轮不取代旧轮，两轮并存待人审比对`,
      needsHuman: true,
    }
  }
  return {
    verdict: 'refines',
    reason: `同构并存（${older.outcome} → ${newer.outcome}）——同向细化/回填，两轮并存${involvesPending ? '；涉未决（pending-human）恒人审' : ''}`,
    needsHuman: involvesPending,
  }
}

/* ───────────────────────── 经验记录（S4.3） ───────────────────────── */

export type ExperienceOutcome = 'success' | 'partial' | 'failure' | 'pending-human'

export interface ExperienceNote {
  /** 关联 workspace/runs/<runId>.json。 */
  runId: string
  signature: TaskSignature
  outcome: ExperienceOutcome
  outcomeReason?: string
  skillRefsUsed: string[]
  /** 本轮复用自哪条经验、差异是什么。 */
  reusedFrom?: { runId: string; diff: DiffTable }
  /** 反例：类比不参赛，只作警示。 */
  counterexample: boolean
  /** 误迁移只由人判，模型不自评。 */
  misTransfer?: { judged: boolean; by: string; note: string }
  /** 上轮 pendingChecks/人审修正的沉淀（下轮检索提示）。 */
  reviewFocus?: string[]
  /** 人审回填者（宿主可信身份）；机器初稿（experienceFromRun）无此字段——区分机械映射与人审定性。 */
  reviewedBy?: string
  /** 三层实例绑定（P3 归层声明）：经验卡随行携带其运行的 B/K/数据绑定（随 RunRecord 落库）。 */
  instanceBind?: InstanceBind
  savedAt: string
}

function requireSafeRunId(runId: unknown): string {
  if (!isSafeRunId(runId)) {
    throw new PackageStoreError('INVALID_ARGS', 'invalid runId')
  }
  return runId
}

/** experiences/ 目录（workspace 根之下；与 runs/ 同族，不进包目录）。 */
export function experiencesDir(root: string): string {
  return join(root, EXPERIENCES_DIR)
}

function notePath(root: string, runId: unknown): string {
  return join(experiencesDir(root), `${requireSafeRunId(runId)}.json`)
}

/** 轻形状校验：加载器验形（损坏记录 fail-loud，不裸抛 TypeError）；saveExperienceNote 落盘前同闸。 */
function isExperienceNote(value: unknown): value is ExperienceNote {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  const sig = v.signature as Record<string, unknown> | undefined
  const reused = v.reusedFrom as Record<string, unknown> | undefined
  const mis = v.misTransfer as Record<string, unknown> | undefined
  return (
    typeof v.runId === 'string' &&
    typeof v.savedAt === 'string' &&
    typeof v.counterexample === 'boolean' &&
    Array.isArray(v.skillRefsUsed) &&
    v.skillRefsUsed.every((s) => typeof s === 'string') &&
    (v.outcome === 'success' ||
      v.outcome === 'partial' ||
      v.outcome === 'failure' ||
      v.outcome === 'pending-human') &&
    typeof sig === 'object' &&
    sig !== null &&
    typeof sig.digest === 'string' &&
    typeof sig.scenarioId === 'string' &&
    // packageScope 须是 name@version（name/version 非空、恰一个 @）——split('@') 取名的前提
    typeof sig.packageScope === 'string' &&
    sig.packageScope.split('@').length === 2 &&
    sig.packageScope.split('@').every((p) => p !== '') &&
    typeof sig.goalClass === 'string' &&
    typeof sig.stepShape === 'string' &&
    Array.isArray(sig.ruleRefs) &&
    sig.ruleRefs.every((s) => typeof s === 'string') &&
    Array.isArray(sig.skillRefs) &&
    sig.skillRefs.every((s) => typeof s === 'string') &&
    Array.isArray(sig.inputShape) &&
    sig.inputShape.every((s) => typeof s === 'string') &&
    (sig.dataBand === 'S' || sig.dataBand === 'M' || sig.dataBand === 'L') &&
    (sig.ruleShape === undefined ||
      (Array.isArray(sig.ruleShape) && sig.ruleShape.every((s) => typeof s === 'string'))) &&
    (v.outcomeReason === undefined || typeof v.outcomeReason === 'string') &&
    (v.reviewedBy === undefined || typeof v.reviewedBy === 'string') &&
    (v.reviewFocus === undefined ||
      (Array.isArray(v.reviewFocus) && v.reviewFocus.every((s) => typeof s === 'string'))) &&
    (reused === undefined ||
      (typeof reused === 'object' && reused !== null && typeof reused.runId === 'string')) &&
    (mis === undefined ||
      (typeof mis === 'object' &&
        mis !== null &&
        typeof mis.judged === 'boolean' &&
        typeof mis.by === 'string' &&
        mis.by.trim() !== '' &&
        typeof mis.note === 'string')) &&
    (v.instanceBind === undefined ||
      (typeof v.instanceBind === 'object' &&
        v.instanceBind !== null &&
        typeof (v.instanceBind as Record<string, unknown>).datasetDigest === 'string' &&
        typeof ((v.instanceBind as Record<string, unknown>).businessOntology as Record<string, unknown> | undefined)
          ?.package === 'string'))
  )
}

/** 落盘经验记录（同 runId 覆盖）。返回文件绝对路径（服务端内部用，勿回显模型面）。 */
export function saveExperienceNote(root: string, note: ExperienceNote): string {
  requireSafeRunId(note.runId)
  // 落盘前验形（sink 闸）：坏值（错型 outcome / 非字符串 reviewFocus / 空 by 等）拒于门外，
  // 不落成加载即 PACKAGE_MALFORMED 的毒丸
  if (!isExperienceNote(note)) {
    throw new PackageStoreError('INVALID_ARGS', 'invalid experience note')
  }
  const dir = experiencesDir(root)
  if (!isInsideDir(root, dir)) {
    throw new PackageStoreError('INVALID_ARGS', 'invalid experience path')
  }
  mkdirSync(dir, { recursive: true })
  const file = notePath(root, note.runId)
  writeFileSync(file, `${JSON.stringify(note, null, 2)}\n`, 'utf8')
  return file
}

/** 读取经验记录。非法 runId → INVALID_ARGS；缺失 → NOT_FOUND；损坏 → PACKAGE_MALFORMED。 */
export function loadExperienceNote(root: string, runId: unknown): ExperienceNote {
  const file = notePath(root, runId)
  if (!existsSync(file)) {
    throw new PackageStoreError('NOT_FOUND', `experience ${String(runId)} not found`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new PackageStoreError('PACKAGE_MALFORMED', `experience ${String(runId)} note is corrupt`)
  }
  if (!isExperienceNote(parsed)) {
    throw new PackageStoreError('PACKAGE_MALFORMED', `experience ${String(runId)} note is corrupt`)
  }
  return parsed
}

/** 列出全部经验记录（savedAt 降序，同刻按 runId 升序保确定性）；损坏条目跳过。 */
export function listExperienceNotes(root: string): ExperienceNote[] {
  const dir = experiencesDir(root)
  if (!existsSync(dir)) return []
  const out: ExperienceNote[] = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const file = join(dir, name)
    if (!statSync(file).isFile()) continue
    try {
      out.push(loadExperienceNote(root, name.slice(0, -'.json'.length)))
    } catch {
      /* skip malformed entries — 显式 load 仍 fail-loud */
    }
  }
  return out.sort((a, b) =>
    a.savedAt === b.savedAt ? (a.runId < b.runId ? -1 : 1) : a.savedAt > b.savedAt ? -1 : 1,
  )
}

/**
 * S5.4.2 运行回写：RunRecord → ExperienceNote 初稿（人审回填前的学习层标注）。
 * 映射：审计失败 → `failure` + `counterexample=true`（反例警示，类比不参赛）；
 * 审计过但候选带 pendingChecks（证据部分闭合）或零候选空跑（无可学证据）→ `partial`；
 * 有候选且全闭合 → `success`。零候选不机械定性 success——空跑聚簇会出空壳技能模板。
 * 各分支都把 pendingChecks 的结构位（ruleId / missing 特征名）沉淀 reviewFocus
 * （下轮检索提示）；自由文本 note 不进正文（方法论正文只收结构位）。
 * 人工改判（annotate / review 回填）可覆盖 outcome/counterexample——认定在人工。
 */
export function experienceFromRun(rec: RunRecord, pkg: OntologyPackage): ExperienceNote {
  const signature = buildTaskSignature({
    pkg,
    scenarioId: rec.scenarioId,
    datasetSummary: rec.datasetSummary,
  })
  const pending = rec.result.candidates.flatMap((c) => c.pendingChecks)
  const reviewFocus = [
    ...new Set(
      pending
        .flatMap((p) => [p.ruleId, ...(p.missing ?? [])])
        .filter((t): t is string => typeof t === 'string'),
    ),
  ].filter(isStructuralFocusToken)
  const auditPassed = rec.result.audit.passed === true
  const emptyRun = rec.result.candidates.length === 0
  return {
    runId: rec.runId,
    signature,
    outcome: !auditPassed ? 'failure' : pending.length > 0 || emptyRun ? 'partial' : 'success',
    skillRefsUsed: signature.skillRefs,
    counterexample: !auditPassed,
    ...(reviewFocus.length > 0 ? { reviewFocus } : {}),
    ...(rec.instanceBind === undefined ? {} : { instanceBind: rec.instanceBind }),
    savedAt: new Date().toISOString(),
  }
}

/* ───────────────────────── 结构检索（S5.1） ───────────────────────── */

export interface RetrievalHit {
  note: ExperienceNote
  score: number
  reasons: string[]
}

export interface RetrievalResult {
  hits: RetrievalHit[]
  /** 无命中（score < 阈值）→ 冷启动：全量执行、不类比、不硬迁移。 */
  coldStart: boolean
  /** digest 精确同构短路命中的经验（直接复用其 DiffTable，跳过差异修正）。 */
  digestMatch?: ExperienceNote
}

/** 集合 Jaccard 相似（双方皆空 = 1）。 */
function jaccard(a: readonly string[], b: readonly string[]): number {
  const A = new Set(a)
  const B = new Set(b)
  if (A.size === 0 && B.size === 0) return 1
  const inter = [...A].filter((x) => B.has(x)).length
  const union = new Set([...A, ...B]).size
  return union === 0 ? 1 : inter / union
}

function sameArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i])
}

/** 跨包参赛须在 externalRefs 声明（按包名匹配）；命中降权因子（初始值，验收时校准）。 */
const CROSS_SCOPE_FACTOR = 0.5

/**
 * reviewFocus 结构位白名单（进 SkillTemplate.steps 的唯一通道）：
 * 特征名（camelCase/snake/点号）、OBJ.attr / REL.attr、RULE-/SKL-/SCN-/BHV- ID。
 * 自由中文句子/结论性表述一律拒——方法论正文只收结构位。
 */
export function isStructuralFocusToken(token: string): boolean {
  const t = token.trim()
  if (t === '' || t.length > 120) return false
  if (/[一-鿿]/.test(t) && !/^(OBJ|REL|RULE|SKL|SCN|BHV|PKG)-/.test(t)) return false
  if (/\s{2,}/.test(t)) return false
  if (/^(认定|确定|已构成|构成犯罪)/.test(t)) return false
  return (
    /^(OBJ|REL|RULE|SKL|SCN|BHV|PKG|TOOL|FM|SRC|AGT|AUD)-[A-Z0-9-]+(\.[A-Za-z0-9_]+)?$/.test(t)
    || /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(t)
    || /^[a-z][a-z0-9_]*([A-Z][a-z0-9_]*)+$/.test(t)
    || /^[a-z][a-z0-9_]*$/.test(t)
    || /^[A-Z][A-Z0-9_]*$/.test(t)
  )
}

/**
 * 字段级 signature 新旧对照（P4-5）：命中理由不只 Jaccard——
 * 逐字段给出「同 / 源→新 / 集合增删」，结构位、可回指、无自由流程。
 * 与 buildDiffTable 同源比对口径；digest 同构时全字段为「同」。
 */
export function signatureFieldReasons(query: TaskSignature, source: TaskSignature): string[] {
  const out: string[] = []
  const eq = (label: string, a: string, b: string): void => {
    out.push(a === b ? `${label} 同（${a}）` : `${label} 源=${a} → 新=${b}`)
  }
  eq('scenarioId', source.scenarioId, query.scenarioId)
  eq('packageScope', source.packageScope, query.packageScope)
  eq('dataBand', source.dataBand, query.dataBand)
  if (query.stepShape === source.stepShape) {
    out.push('stepShape 同')
  } else {
    out.push(`stepShape 源≠新（源=${source.stepShape} → 新=${query.stepShape}）`)
  }
  if (query.goalClass === source.goalClass) {
    out.push('goalClass 同')
  } else {
    out.push(`goalClass 源=「${source.goalClass}」→ 新=「${query.goalClass}」`)
  }
  if (isLegacySignature(source)) {
    out.push(`ruleShape 源=旧版签名（无指纹，digest 公式亦不同）→ 新=${(query.ruleShape ?? []).length} 条（无法确认语义同构，须人工核对）`)
  } else {
    const shapeQ = new Set(query.ruleShape ?? [])
    const shapeS = new Set(source.ruleShape ?? [])
    const shapeSame = shapeQ.size === shapeS.size && [...shapeQ].every((x) => shapeS.has(x))
    out.push(shapeSame ? 'ruleShape 同' : 'ruleShape 源≠新（权重/表达式有变）')
  }
  const rules = diffStrSets(query.ruleRefs, source.ruleRefs)
  out.push(
    `ruleRefs 共有${rules.shared.length}/新独有${rules.onlyQ.length}/源独有${rules.onlyS.length}`
      + (rules.onlyQ.length > 0 || rules.onlyS.length > 0
        ? `（新:${rules.onlyQ.join(',') || '—'} 源:${rules.onlyS.join(',') || '—'}）`
        : ''),
  )
  const skills = diffStrSets(query.skillRefs, source.skillRefs)
  out.push(
    `skillRefs 共有${skills.shared.length}/新独有${skills.onlyQ.length}/源独有${skills.onlyS.length}`
      + (skills.onlyQ.length > 0 || skills.onlyS.length > 0
        ? `（新:${skills.onlyQ.join(',') || '—'} 源:${skills.onlyS.join(',') || '—'}）`
        : ''),
  )
  if (sameStrArray(query.inputShape, source.inputShape)) {
    out.push(`inputShape 同（${query.inputShape.join(',') || '—'}）`)
  } else {
    out.push(`inputShape 源=[${source.inputShape.join(',') || '—'}] → 新=[${query.inputShape.join(',') || '—'}]`)
  }
  return out
}

/**
 * 结构检索：纯字段匹配（无向量）。打分（初始权重，验收时校准）：
 * 同 scenarioId +0.4｜stepShape 一致 +0.2｜ruleRefs∪skillRefs Jaccard +0.2×jac｜
 * inputShape 一致 +0.1｜dataBand 一致 +0.1；原始分 ≥ 阈值（默认 0.6）→ top-k 命中，
 * 否则冷启动。跨包（externalRefs 声明内）按原始分过阈，展示分 ×0.5 仅降权排序。
 * 命中 reasons 附字段级 signature 新旧对照（P4-5），不止 Jaccard 数字。
 */
export function retrieveSimilar(
  root: string,
  query: {
    signature: TaskSignature
    /** 查询方包的 externalRefs（跨包参赛声明）。 */
    externalRefs?: readonly string[]
  },
  opts?: { topK?: number; threshold?: number },
): RetrievalResult {
  const topK = opts?.topK ?? 3
  const threshold = opts?.threshold ?? 0.6
  const q = query.signature
  const qRules = [...new Set([...q.ruleRefs, ...q.skillRefs])].sort()
  const declared = (query.externalRefs ?? []).map((s) => String(s))

  const pool = listExperienceNotes(root).filter(
    (n) => !n.counterexample && n.misTransfer?.judged !== true,
  )

  // digest 精确同构短路（digest 含 packageScope，同构即同包，作用域检查隐含成立）
  const digestMatch = pool.find((n) => n.signature.digest === q.digest)
  if (digestMatch) {
    return {
      hits: [
        {
          note: digestMatch,
          score: 1,
          reasons: ['digest 同构', ...signatureFieldReasons(q, digestMatch.signature)],
        },
      ],
      coldStart: false,
      digestMatch,
    }
  }

  const hits: RetrievalHit[] = []
  for (const note of pool) {
    const s = note.signature
    const pkgName = s.packageScope.split('@')[0]
    const sameScope = s.packageScope === q.packageScope
    // 声明形态：裸包名 `med-safety` 或全量 `med-safety@1.0.0`（按包名匹配，spec S5.1）
    const declaredCross = !sameScope && declared.some((d) => d === pkgName || d === s.packageScope)
    if (!sameScope && !declaredCross) continue

    let score = 0
    const reasons: string[] = []
    if (s.scenarioId === q.scenarioId) {
      score += 0.4
      reasons.push('同 scenarioId')
    }
    if (s.stepShape === q.stepShape) {
      score += 0.2
      reasons.push('stepShape 一致')
    }
    const jac = jaccard(qRules, [...new Set([...s.ruleRefs, ...s.skillRefs])])
    if (jac > 0) {
      score += 0.2 * jac
      reasons.push(`规则/技能 Jaccard=${jac.toFixed(2)}`)
    }
    if (sameArray(s.inputShape, q.inputShape)) {
      score += 0.1
      reasons.push('inputShape 一致')
    }
    if (s.dataBand === q.dataBand) {
      score += 0.1
      reasons.push('dataBand 一致')
    }
    // 阈值按原始分判定；跨包展示分 ×0.5 仅影响排序（否则满分 0.5 永远过不了阈值）
    if (score >= threshold) {
      if (!sameScope) {
        score *= CROSS_SCOPE_FACTOR
        reasons.push(`跨包降权 ×${CROSS_SCOPE_FACTOR}`)
      }
      // P4-5：命中理由附字段级 signature 新旧对照（不止 Jaccard 数字）
      reasons.push(...signatureFieldReasons(q, s))
      hits.push({ note, score, reasons })
    }
  }

  hits.sort((a, b) =>
    a.score === b.score ? (a.note.runId < b.note.runId ? -1 : 1) : b.score - a.score,
  )
  const top = hits.slice(0, topK)
  return { hits: top, coldStart: top.length === 0 }
}

/* ───────────────────────── 差异表与差异修正（S4.2 / S5.2） ───────────────────────── */

function sameStrArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i])
}

function diffStrSets(q: readonly string[], s: readonly string[]): {
  shared: string[]
  onlyQ: string[]
  onlyS: string[]
} {
  const Q = new Set(q)
  const S = new Set(s)
  return {
    shared: [...Q].filter((x) => S.has(x)).sort(),
    onlyQ: [...Q].filter((x) => !S.has(x)).sort(),
    onlyS: [...S].filter((x) => !Q.has(x)).sort(),
  }
}

/**
 * 机械差异：签名字段逐项比对生成 DiffTable 初稿——不让模型干机器的活。
 * item 只指结构位；unknown 恒空（机械稿不猜）。
 */
export function buildDiffTable(query: TaskSignature, source: TaskSignature): DiffTable {
  const reusable: DiffTable['reusable'] = []
  const mustChange: DiffTable['mustChange'] = []

  if (query.scenarioId === source.scenarioId) {
    reusable.push({ item: 'scenarioId', note: '同场景' })
  } else {
    mustChange.push({ item: 'scenarioId', why: `源=${source.scenarioId} → 新=${query.scenarioId}` })
  }

  if (query.goalClass === source.goalClass) {
    reusable.push({ item: 'goalClass', note: '目标一致' })
  } else {
    mustChange.push({ item: 'goalClass', why: `源=「${source.goalClass}」→ 新=「${query.goalClass}」` })
  }

  if (query.stepShape === source.stepShape) {
    reusable.push({ item: 'stepShape', note: '步骤依赖同构' })
  } else {
    mustChange.push({ item: 'stepShape', why: `源=${source.stepShape} → 新=${query.stepShape}` })
  }

  const rules = diffStrSets(query.ruleRefs, source.ruleRefs)
  if (rules.shared.length > 0) {
    reusable.push({ item: 'ruleRefs', note: `共有 ${rules.shared.length} 条：${rules.shared.join(', ')}` })
  }
  if (rules.onlyQ.length > 0) {
    mustChange.push({ item: 'ruleRefs', why: `新任务独有（须纳入）：${rules.onlyQ.join(', ')}` })
  }
  if (rules.onlyS.length > 0) {
    mustChange.push({ item: 'ruleRefs', why: `源独有（不迁移）：${rules.onlyS.join(', ')}` })
  }
  // 规则语义变化（同 ID 改权重/表达式）→ 必须转人工，不得当同构复用。
  // 旧版签名（无 ruleShape）同样必须转人工：诚实标注「无法确认」，不谎称「有变」也不静默放行。
  if (isLegacySignature(source)) {
    mustChange.push({
      item: 'ruleShape',
      why: '源为 0.2.0 前旧版签名（无 ruleShape 指纹），无法确认规则语义是否同构——须人工核对；annotate 时按当前包升版',
    })
  } else {
    const shapeQ = new Set(query.ruleShape ?? [])
    const shapeS = new Set(source.ruleShape ?? [])
    const shapeOnlyQ = [...shapeQ].filter((x) => !shapeS.has(x))
    const shapeOnlyS = [...shapeS].filter((x) => !shapeQ.has(x))
    if (shapeOnlyQ.length > 0 || shapeOnlyS.length > 0) {
      mustChange.push({
        item: 'ruleShape',
        why: `规则语义有变（权重/表达式/阈值）：新独有 ${shapeOnlyQ.length} · 源独有 ${shapeOnlyS.length}`,
      })
    }
  }

  const skills = diffStrSets(query.skillRefs, source.skillRefs)
  if (skills.shared.length > 0) {
    reusable.push({ item: 'skillRefs', note: `共有技能：${skills.shared.join(', ')}` })
  }
  if (skills.onlyQ.length > 0 || skills.onlyS.length > 0) {
    mustChange.push({
      item: 'skillRefs',
      why: `新=${skills.onlyQ.join(',') || '—'} / 源=${skills.onlyS.join(',') || '—'}`,
    })
  }

  if (sameStrArray(query.inputShape, source.inputShape)) {
    reusable.push({ item: 'inputShape', note: '输入形状一致' })
  } else {
    mustChange.push({ item: 'inputShape', why: `源=[${source.inputShape.join(',')}] → 新=[${query.inputShape.join(',')}]` })
  }

  if (query.dataBand === source.dataBand) {
    reusable.push({ item: 'dataBand', note: `规模档一致（${query.dataBand}）` })
  } else {
    mustChange.push({ item: 'dataBand', why: `源=${source.dataBand} → 新=${query.dataBand}` })
  }

  return { reusable, mustChange, unknown: [] }
}

export interface DiffRevision {
  diff: DiffTable
  /** 修正置信度 [0,1]；< 0.75 → 强制转人工（§5.2 人工闸）。 */
  confidence: number
  engine: 'llm' | 'heuristic'
}

/** 启发式修正（LLM 失败回落）：保守——reusable 空、mustChange=机械稿全量、unknown=其余。 */
export function heuristicRevise(draft: DiffTable): DiffRevision {
  return {
    diff: {
      reusable: [],
      mustChange: [...draft.mustChange],
      unknown: draft.reusable.map((r) => ({ item: r.item, risk: '启发式不背书，需人工确认' })),
    },
    confidence: 0.5,
    engine: 'heuristic',
  }
}

/** 差异修正用的最小 LLM 端口（只起草 DiffTable JSON；可由 DeepSeek 适配或测试桩实现）。 */
export interface DiffLlmPort {
  complete(prompt: string): Promise<string>
}

function isDiffTable(v: unknown): v is DiffTable {
  if (typeof v !== 'object' || v === null) return false
  const d = v as Record<string, unknown>
  const entry = (x: unknown, keys: string[]): boolean =>
    typeof x === 'object' && x !== null &&
    keys.every((k) => typeof (x as Record<string, unknown>)[k] === 'string')
  return (
    Array.isArray(d.reusable) && d.reusable.every((x) => entry(x, ['item', 'note'])) &&
    Array.isArray(d.mustChange) && d.mustChange.every((x) => entry(x, ['item', 'why'])) &&
    Array.isArray(d.unknown) && d.unknown.every((x) => entry(x, ['item', 'risk']))
  )
}

function clamp01(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5
}

/**
 * 差异修正（双路）：LLM 只修差异、只起草 DiffTable（禁打分/禁认定/禁编造引用）；
 * 失败或输出非法 → 启发式保守回落。返回实际引擎。
 */
export async function reviseDiff(
  llm: DiffLlmPort | null,
  input: { query: TaskSignature; source: TaskSignature; draft: DiffTable },
): Promise<DiffRevision> {
  if (!llm) return heuristicRevise(input.draft)
  const prompt = [
    '你是经验差异修正助手。只起草 DiffTable JSON，不做规则判定，不输出认定。',
    '只输出一个 JSON 对象，不要 markdown 代码块、不要解释文字。',
    '格式：{"reusable":[{"item":"...","note":"..."}],"mustChange":[{"item":"...","why":"..."}],"unknown":[{"item":"...","risk":"..."}],"confidence":0到1的数字}',
    'item 只允许指到结构位：特征名、OBJ.attr 引用、ruleId、skillId、reviewFocus 条目；不接受自由流程步骤（pipeline 由场景卡锁死）。',
    '拿不准就放 unknown；宁可少报不要乱报。',
    `新任务签名：${JSON.stringify(input.query)}`,
    `源经验签名：${JSON.stringify(input.source)}`,
    `机械差异初稿：${JSON.stringify(input.draft)}`,
  ].join('\n')
  try {
    const text = await llm.complete(prompt)
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end <= start) return heuristicRevise(input.draft)
    const parsed = JSON.parse(text.slice(start, end + 1)) as { confidence?: unknown }
    if (!isDiffTable(parsed)) return heuristicRevise(input.draft)
    return {
      diff: { reusable: parsed.reusable, mustChange: parsed.mustChange, unknown: parsed.unknown },
      confidence: clamp01(parsed.confidence),
      engine: 'llm',
    }
  } catch {
    return heuristicRevise(input.draft)
  }
}

/** 人工闸：unknown 非空或置信度 < 0.75 → 强制转人工（执行走冷启动保守路径）。 */
export function requiresHumanReview(rev: DiffRevision): boolean {
  return rev.diff.unknown.length > 0 || rev.confidence < 0.75
}

/** unknown 条目列入本轮 reviewFocus（§5.2 人工闸）。 */
export function reviewFocusFrom(rev: DiffRevision): string[] {
  return rev.diff.unknown.map((u) => u.item)
}

/* ───────────────────────── 抽象巩固（S6，P3-1） ───────────────────────── */

/** 经验 scope 参赛判定：默认精确同包版本；includePriorVersions 放行同 meta.name 的**历史版**（≤ 当前版）。 */
function splitScope(s: string): [string, string | null] {
  const i = s.indexOf('@')
  if (i <= 0 || i === s.length - 1 || s.indexOf('@', i + 1) !== -1) return [s, null]
  return [s.slice(0, i), s.slice(i + 1)]
}

/** 同名版本先后比较（逐段；缺段补 0，数字段按数值比，非数字段退化为字典序）：1.0 ≡ 1.0.0 < 1.1.0 < 1.10.0。 */
function versionAtMost(a: string, b: string): boolean {
  const pa = a.split('.')
  const pb = b.split('.')
  const n = Math.max(pa.length, pb.length)
  for (let i = 0; i < n; i += 1) {
    const x = pa[i] ?? '0'
    const y = pb[i] ?? '0'
    const nx = Number(x)
    const ny = Number(y)
    const bothNum = x !== '' && y !== '' && Number.isFinite(nx) && Number.isFinite(ny)
    const d = bothNum ? nx - ny : x < y ? -1 : x > y ? 1 : 0
    if (d !== 0) return d < 0
  }
  return true
}

function scopeMatches(noteScope: string, scope: string, includePriorVersions: boolean): boolean {
  if (noteScope === scope) return true
  if (!includePriorVersions) return false
  const [nName, nVer] = splitScope(noteScope)
  const [cName, cVer] = splitScope(scope)
  return nName === cName && nVer !== null && cVer !== null && versionAtMost(nVer, cVer)
}

export interface SkillAbstraction {
  /** 聚簇键：包名（meta.name）+ stepShape——includePriorVersions 时同名历史版本经验共簇。 */
  clusterKey: string
  signature: TaskSignature
  memberRunIds: string[]
  /** 待入草案队列的 SkillTemplate 草案（含 weights 对齐包内规则；provenance.runId = 代表轨迹）。 */
  draft: DraftItem
}

/**
 * 自动技能抽象（S6）：成功且非反例、未判误迁移的经验按包名+stepShape 聚簇；
 * 簇员 ≥ minCluster（默认 2）→ 产出 SkillTemplate 草案（weights 对齐包内打分规则，
 * steps 含 reviewFocus 沉淀）。草案只入队列（pending），物化必经人审——自动化止步于草案。
 *
 * includePriorVersions（反馈闭环②断链 B）：生产经验的 packageScope 绑定在 ISSUED 版本
 * （如 pkg@1.0.0），而物化只能落在 DRAFT（fork 出的 pkg@1.1.0）。置 true 时同包
 * meta.name 的历史版本经验（含已签发版本）一并参赛聚簇——草案落当前 DRAFT 版本，
 * weights 对齐当前包规则；签名不重写、经验不搬仓，历史轨迹只作证据。
 */
export function abstractSkillDrafts(
  root: string,
  input: { pkg: OntologyPackage; minCluster?: number; includePriorVersions?: boolean },
): SkillAbstraction[] {
  const { pkg } = input
  const minCluster = input.minCluster ?? 2
  const scope = `${pkg.meta.name}@${pkg.meta.version}`
  const pool = listExperienceNotes(root).filter(
    (n) =>
      scopeMatches(n.signature.packageScope, scope, input.includePriorVersions === true) &&
      n.outcome === 'success' &&
      !n.counterexample &&
      n.misTransfer?.judged !== true,
  )
  const clusters = new Map<string, ExperienceNote[]>()
  for (const n of pool) {
    const key = `${pkg.meta.name}|${n.signature.stepShape}`
    const arr = clusters.get(key) ?? []
    arr.push(n)
    clusters.set(key, arr)
  }
  const out: SkillAbstraction[] = []
  for (const [clusterKey, members] of clusters) {
    if (members.length < minCluster) continue
    // 代表轨迹 = 最新一条（签名与簇一致）；跨版本聚簇时优先取 scenarioId 在当前包存在的成员，
    // 防止旧版 scenarioId 悬空进 draft.payload.scenarioId（物化按它接线 pipeline.skillRefs）
    const ordered = [...members].sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1))
    const rep =
      ordered.find((m) => pkg.scenarios.some((s) => s.id === m.signature.scenarioId)) ?? ordered[0]
    const scenario = pkg.scenarios.find((s) => s.id === rep.signature.scenarioId) ?? pkg.scenarios[0]
    const scenarioId = scenario?.id ?? rep.signature.scenarioId
    const slug = scenarioId.replace(/^SCN-[A-Z0-9]+-/, '') || 'EXP'
    const domainTag = pkg.meta.domain || 'EXP'
    // 结构位过滤：只保留特征名 / OBJ.attr / ruleId / skillId 形态，防自由文本进方法论正文。
    const focus = [...new Set(members.flatMap((m) => m.reviewFocus ?? []))].filter(isStructuralFocusToken)
    const weights: Record<string, number> = {}
    for (const r of pkg.scoreRules) weights[r.id] = r.weight
    const draft: DraftItem = {
      layer: 'O2',
      targetKind: 'SkillTemplate',
      name: `${scenario?.name ?? scenarioId}经验模板`,
      payload: {
        id: `SKL-${domainTag}-EXP-${slug}`,
        // E1-3：物化时按此接线 pipeline.skillRefs（专家 skills 收口）
        scenarioId,
        weights,
        steps: ['候选 {candidateId}', ...focus],
        outputTemplate: '摘要：{riskScore}',
      },
      confidence: 0.8,
      // 证据语境带成员 packageScope（跨版本聚簇时可回指版本来源）
      rationale: `经验闭环抽象：${members.length} 条成功轨迹（${members
        .map((m) => `${m.runId}(${m.signature.packageScope})`)
        .join(', ')}）`,
    }
    out.push({ clusterKey, signature: rep.signature, memberRunIds: members.map((m) => m.runId), draft })
  }
  return out
}

export interface CounterAbstraction {
  clusterKey: string
  memberRunIds: string[]
  draft: DraftItem
}

/**
 * 反例利用（S6，P3-2）：counterexample 经验按包名+stepShape 聚簇；
 * 簇员 ≥ minCluster → 草案——outcomeReason 含结论性表述 → RedLine（只落红线），
 * 否则 → ExclusionRule（downweight，条件待人审细化）。confidence 0.7 < 0.75 → 强制人审。
 * includePriorVersions 同 abstractSkillDrafts：同名历史版本反例经验可参赛（断链 B）。
 */
export function abstractCounterexampleDrafts(
  root: string,
  input: { pkg: OntologyPackage; minCluster?: number; includePriorVersions?: boolean },
): CounterAbstraction[] {
  const { pkg } = input
  const minCluster = input.minCluster ?? 2
  const scope = `${pkg.meta.name}@${pkg.meta.version}`
  const pool = listExperienceNotes(root).filter(
    (n) =>
      scopeMatches(n.signature.packageScope, scope, input.includePriorVersions === true) &&
      n.counterexample &&
      n.misTransfer?.judged !== true,
  )
  const clusters = new Map<string, ExperienceNote[]>()
  for (const n of pool) {
    const key = `${pkg.meta.name}|${n.signature.stepShape}`
    const arr = clusters.get(key) ?? []
    arr.push(n)
    clusters.set(key, arr)
  }
  const out: CounterAbstraction[] = []
  for (const [clusterKey, members] of clusters) {
    if (members.length < minCluster) continue
    // 代表轨迹同技能聚簇：优先 scenarioId 在当前包存在的成员，防旧版 scenarioId 悬空进 payload
    const ordered = [...members].sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1))
    const rep =
      ordered.find((m) => pkg.scenarios.some((s) => s.id === m.signature.scenarioId)) ?? ordered[0]
    const scenario = pkg.scenarios.find((s) => s.id === rep.signature.scenarioId) ?? pkg.scenarios[0]
    const scenarioId = scenario?.id ?? rep.signature.scenarioId
    // 证据语境带成员 packageScope（跨版本聚簇时可回指版本来源）
    const runList = members.map((m) => `${m.runId}(${m.signature.packageScope})`).join(', ')
    const texts = members.map((m) => m.outcomeReason ?? '').join(' ')
    const phrases = [...new Set(findConclusionPhrases(texts))]
    let draft: DraftItem
    if (phrases.length > 0) {
      draft = {
        layer: 'O3',
        targetKind: 'RedLine',
        name: `反例红线:${phrases[0]}`,
        payload: { scenarioId, phrases },
        confidence: 0.7,
        rationale: `经验反例红线：${members.length} 条（${runList}）`,
      }
    } else {
      const focus = [...new Set(members.flatMap((m) => m.reviewFocus ?? []))]
      draft = {
        layer: 'O2',
        targetKind: 'ExclusionRule',
        name: `${scenario?.name ?? scenarioId}反例排除`,
        payload: {
          action: 'downweight',
          factor: 0.5,
          condition: focus.length > 0 ? `tag == '${focus[0]}'` : "tag == 'exp-counter'",
          description: `经验反例：${members.length} 条（${runList}）；条件待人审细化`,
        },
        confidence: 0.7,
        rationale: `经验反例排除：${members.length} 条（${runList}）`,
      }
    }
    out.push({ clusterKey, memberRunIds: members.map((m) => m.runId), draft })
  }
  return out
}

/* ───────────────────────── 压缩/遗忘（S6，P3-3） ───────────────────────── */

export interface CompressionReport {
  total: number
  kept: number
  archived: number
  /** archived / total——压缩比指标（§S7）。 */
  compressionRatio: number
  tiers: { counter: number; referenced: number; reuseEvidence: number; fresh: number; stale: number }
  archivedRunIds: string[]
}

/**
 * 记忆压缩/遗忘（S6）：按 outcome 与引用关系分层——
 * 反例留警示｜被复用过（他人的 reusedFrom 指向）留高价值｜自身有 reusedFrom 留复用证据｜
 * 新鲜（< retainDays）留｜其余陈旧未引用 → 归档到 experiences/archive/（不硬删）。
 * 默认 dryRun（apply=false 只出报告）；retainDays 初始值 90，验收时校准。
 */
export function compressExperiences(
  root: string,
  opts?: { retainDays?: number; apply?: boolean },
): CompressionReport {
  const retainDays = opts?.retainDays ?? 90
  const apply = opts?.apply === true
  const notes = listExperienceNotes(root)
  const referenced = new Set(notes.map((n) => n.reusedFrom?.runId).filter((x): x is string => !!x))
  const now = Date.now()
  const tiers = { counter: 0, referenced: 0, reuseEvidence: 0, fresh: 0, stale: 0 }
  const archivedRunIds: string[] = []
  let kept = 0
  for (const n of notes) {
    const ageDays = (now - Date.parse(n.savedAt)) / 86_400_000
    if (n.counterexample) {
      tiers.counter++
      kept++
      continue
    }
    if (referenced.has(n.runId)) {
      tiers.referenced++
      kept++
      continue
    }
    if (n.reusedFrom) {
      tiers.reuseEvidence++
      kept++
      continue
    }
    if (ageDays < retainDays) {
      tiers.fresh++
      kept++
      continue
    }
    tiers.stale++
    archivedRunIds.push(n.runId)
  }
  if (apply && archivedRunIds.length > 0) {
    const dir = experiencesDir(root)
    const archiveDir = join(dir, 'archive')
    mkdirSync(archiveDir, { recursive: true })
    for (const runId of archivedRunIds) {
      const src = join(dir, `${runId}.json`)
      if (existsSync(src)) {
        writeFileSync(join(archiveDir, `${runId}.json`), readFileSync(src, 'utf8'), 'utf8')
        rmSync(src)
      }
    }
  }
  const total = notes.length
  return {
    total,
    kept,
    archived: archivedRunIds.length,
    compressionRatio: total === 0 ? 0 : archivedRunIds.length / total,
    tiers,
    archivedRunIds,
  }
}

/* ───────────────────────── 人审回填（S5.4） ───────────────────────── */

/**
 * 人审回填：pending-human 改判、误迁移只由人判（by 必须非空人工身份）、reviewFocus 沉淀。
 * 禁改 signature 语义位 / runId（不在 patch 面）；认定在人工——人工可覆盖 outcome 与 counterexample
 * （机器闸不否决人审；experienceFromRun 的机械反例置位可由人审清除）。
 * upgradePkg：人审触碰时对 0.2.0 前旧签名按当前包升版（补 ruleShape + 重算 digest），可选。
 * reusedFromRunId：补写复用归因（S5.4.4），diff 按当前 signature 机械生成。
 */
export function reviewExperienceNote(
  root: string,
  runId: unknown,
  patch: {
    outcome?: ExperienceOutcome
    outcomeReason?: string
    counterexample?: boolean
    misTransfer?: { judged: boolean; by: string; note?: string }
    reviewFocus?: string[]
    reusedFromRunId?: string
    /** 人审回填者（宿主可信身份）；写入即标记本条已经人工定性（机器初稿无此字段）。 */
    reviewedBy?: string
    /** 人审触碰时传入当前包 → 旧签名升版（packageScope 须一致，否则跳过）。 */
    upgradePkg?: OntologyPackage
  },
): ExperienceNote {
  const note = loadExperienceNote(root, runId)
  if (patch.upgradePkg !== undefined && isLegacySignature(note.signature)) {
    const upgraded = upgradeLegacySignature(note.signature, patch.upgradePkg)
    if (upgraded) note.signature = upgraded
  }
  if (patch.outcome !== undefined) {
    if (!['success', 'partial', 'failure', 'pending-human'].includes(patch.outcome)) {
      throw new PackageStoreError('INVALID_ARGS', 'invalid outcome')
    }
    note.outcome = patch.outcome
  }
  if (patch.outcomeReason !== undefined) {
    if (typeof patch.outcomeReason !== 'string') {
      throw new PackageStoreError('INVALID_ARGS', 'invalid outcomeReason')
    }
    note.outcomeReason = patch.outcomeReason
  }
  if (patch.counterexample !== undefined) {
    if (typeof patch.counterexample !== 'boolean') {
      throw new PackageStoreError('INVALID_ARGS', 'invalid counterexample')
    }
    note.counterexample = patch.counterexample
  }
  if (patch.misTransfer !== undefined) {
    const m = patch.misTransfer
    if (typeof m.judged !== 'boolean') {
      throw new PackageStoreError('INVALID_ARGS', 'misTransfer.judged must be boolean')
    }
    if (typeof m.by !== 'string' || m.by.trim() === '') {
      throw new PackageStoreError('INVALID_ARGS', 'misTransfer.by must be a human identity')
    }
    note.misTransfer = { judged: m.judged, by: m.by.trim(), note: typeof m.note === 'string' ? m.note : '' }
  }
  if (patch.reviewFocus !== undefined) {
    if (!Array.isArray(patch.reviewFocus) || patch.reviewFocus.some((s) => typeof s !== 'string')) {
      throw new PackageStoreError('INVALID_ARGS', 'invalid reviewFocus')
    }
    note.reviewFocus = [...patch.reviewFocus]
  }
  if (patch.reusedFromRunId !== undefined) {
    const src = loadExperienceNote(root, patch.reusedFromRunId)
    note.reusedFrom = {
      runId: patch.reusedFromRunId,
      diff: buildDiffTable(note.signature, src.signature),
    }
  }
  if (patch.reviewedBy !== undefined) {
    if (typeof patch.reviewedBy !== 'string' || patch.reviewedBy.trim() === '') {
      throw new PackageStoreError('INVALID_ARGS', 'invalid reviewedBy')
    }
    note.reviewedBy = patch.reviewedBy
  }
  note.savedAt = new Date().toISOString()
  saveExperienceNote(root, note)
  return note
}
