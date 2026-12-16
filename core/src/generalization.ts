/**
 * T3 修复泛化协议（generalization）：held-out 同 unit / 跨 unit 切分与「禁过拟合训练题」暴露台账。
 *
 * - `unitKeyOf(sig)`：任务结构签名的 unit 归一（sha256(canonicalJson({scenarioId, packageName,
 *   goalClass, stepShape, ruleRefs, skillRefs, inputShape}))）——刻意排除 version、ruleShape
 *   （改权重/阈值是修复手段，不应切成不同 unit）与 dataBand；保留 ruleRefs/skillRefs。
 * - 暴露台账 `<root>/evals/exposure-ledger.jsonl`（append-only）：`recordExposure` 只写不读金标内容
 *   （goldenSha256 经 `goldenDigest` 取文件指纹，不触发 golden-access 读取审计）；qId 一旦登记即
 *   **粘性** tainted——永久移出全部评估桶（禁过拟合训练题）。
 * - `buildGeneralizationReport` 纯函数：按 (runId,goldenId) 取 active-sha 最新一条判定，
 *   cannot_answer 不进分母；分桶 sameUnit / crossUnit / unknownUnit（独立分母）/ tainted / unjudged；
 *   unattributed 如实上墙 manifest 未登记的判定；gaps 如实写口径局限。
 * @module @dsh-onto/core/generalization
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalJson, EVALS_DIR, goldenDigest, type EvalJudgmentEntry } from './runstore.js'
import { PackageStoreError } from './store.js'
import type { TaskSignature } from './experience.js'

export const GENERALIZATION_SHAPE_VERSION = 1 as const

/** 暴露台账（append-only，`<root>/evals/exposure-ledger.jsonl`）。 */
export const EXPOSURE_LEDGER_LOG = 'exposure-ledger.jsonl'

/** packageScope `name@version` → 去版本包名（unitKey 刻意排除 version）。 */
function packageNameOfScope(packageScope: string): string {
  const at = packageScope.lastIndexOf('@')
  return at > 0 ? packageScope.slice(0, at) : packageScope
}

/**
 * 任务签名 → unit 键（sha256(canonicalJson(...))）。
 * 字段：scenarioId / packageName（去版本）/ goalClass / stepShape / ruleRefs / skillRefs / inputShape；
 * **刻意排除** version、ruleShape（改权重/阈值是修复手段）、dataBand。
 */
export function unitKeyOf(sig: TaskSignature): string {
  const core = {
    scenarioId: sig.scenarioId,
    packageName: packageNameOfScope(sig.packageScope),
    goalClass: sig.goalClass,
    stepShape: sig.stepShape,
    ruleRefs: sig.ruleRefs,
    skillRefs: sig.skillRefs,
    inputShape: sig.inputShape,
  }
  return createHash('sha256').update(canonicalJson(core)).digest('hex')
}

export type ExposurePurpose = 'train' | 'feedback' | 'repair'

/** 一条暴露登记（题目在训练/反馈/修复用途中被看过 → 不可再作 held-out 泛化评估）。 */
export interface QuestionExposure {
  kind: 'exposure'
  at: string
  qId: string
  goldenId: string
  goldenSha256: string
  purpose: ExposurePurpose
  by: string
  packageScope?: string
  repairId?: string
  note?: string
}

export interface RecordExposureInput {
  qId: string
  goldenId: string
  purpose: ExposurePurpose
  by: string
  packageScope?: string
  repairId?: string
  note?: string
}

function exposureLedgerPath(root: string): string {
  return join(root, EVALS_DIR, EXPOSURE_LEDGER_LOG)
}

/**
 * 登记暴露（append-only）。校验：qId 非空且不含路径分隔符 `/`（亦拒 `\`）；by 非空；
 * purpose ∈ train|feedback|repair；golden 必须存在（`NOT_FOUND` fail-loud）；
 * goldenSha256 用 `goldenDigest` 取文件指纹（**不读金标内容**，不触发 golden-access 审计增长）。
 */
export function recordExposure(root: string, input: RecordExposureInput): QuestionExposure {
  if (typeof input.qId !== 'string' || input.qId.trim() === '' || input.qId.includes('/') || input.qId.includes('\\')) {
    throw new PackageStoreError('INVALID_ARGS', 'exposure qId 须为非空且不含路径分隔符（/ 或 \\）')
  }
  if (typeof input.by !== 'string' || input.by.trim() === '') {
    throw new PackageStoreError('INVALID_ARGS', 'exposure by 不得为空')
  }
  if (input.purpose !== 'train' && input.purpose !== 'feedback' && input.purpose !== 'repair') {
    throw new PackageStoreError(
      'INVALID_ARGS',
      `exposure purpose 非法: ${String(input.purpose)}（须 train|feedback|repair）`,
    )
  }
  if (typeof input.goldenId !== 'string' || input.goldenId === '' || /[\\/]/.test(input.goldenId)) {
    throw new PackageStoreError('INVALID_ARGS', `exposure goldenId 非法: ${String(input.goldenId)}`)
  }
  if (input.packageScope !== undefined && (typeof input.packageScope !== 'string' || input.packageScope.trim() === '')) {
    throw new PackageStoreError('INVALID_ARGS', 'exposure packageScope 须为非空字符串')
  }
  if (input.repairId !== undefined && (typeof input.repairId !== 'string' || input.repairId.trim() === '')) {
    throw new PackageStoreError('INVALID_ARGS', 'exposure repairId 须为非空字符串')
  }
  if (input.note !== undefined && typeof input.note !== 'string') {
    throw new PackageStoreError('INVALID_ARGS', 'exposure note 须为字符串')
  }
  const sha = goldenDigest(root, input.goldenId)
  if (sha === undefined) {
    throw new PackageStoreError('NOT_FOUND', `golden not found: ${input.goldenId}`)
  }
  const entry: QuestionExposure = {
    kind: 'exposure',
    at: new Date().toISOString(),
    qId: input.qId,
    goldenId: input.goldenId,
    goldenSha256: sha,
    purpose: input.purpose,
    by: input.by,
    ...(input.packageScope !== undefined ? { packageScope: input.packageScope } : {}),
    ...(input.repairId !== undefined ? { repairId: input.repairId } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
  }
  mkdirSync(join(root, EVALS_DIR), { recursive: true })
  writeFileSync(exposureLedgerPath(root), `${JSON.stringify(entry)}\n`, { encoding: 'utf8', flag: 'a' })
  return entry
}

/** 暴露台账全量回读（append-only；不存在 = 空表）。 */
export function listExposures(root: string): QuestionExposure[] {
  const p = exposureLedgerPath(root)
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as QuestionExposure)
    .filter((e) => e !== null && typeof e === 'object' && e.kind === 'exposure')
}

export interface HeldOutSlice {
  /** 该桶题数（= qIds.length = answered + cannotAnswer）。 */
  questions: number
  answered: number
  satisfied: number
  cannotAnswer: number
  rate: number | null
  qIds: string[]
}

export type GeneralizationBucket = 'same-unit' | 'cross-unit' | 'unknown-unit' | 'tainted' | 'unjudged'

export interface GeneralizationPerQuestion {
  qId: string
  goldenId: string
  unitKey: string | null
  bucket: GeneralizationBucket
  verdict: 'answered' | 'cannot_answer' | null
  satisfied: boolean | null
  /** 所采判定的来源 runId（additive；无判定 = null）。 */
  runId: string | null
}

export interface GeneralizationTaintedEntry {
  qId: string
  goldenId: string
  reason: string
}

export interface GeneralizationUnattributedEntry {
  goldenId: string
  reason: string
}

export interface GeneralizationReport {
  shapeVersion: 1
  generatedAt: string | null
  trainUnits: string[]
  slices: {
    sameUnit: HeldOutSlice
    crossUnit: HeldOutSlice
    unknownUnit: HeldOutSlice
  }
  tainted: GeneralizationTaintedEntry[]
  unattributed: GeneralizationUnattributedEntry[]
  perQuestion: GeneralizationPerQuestion[]
  gaps: string[]
}

export interface GeneralizationQuestionRef {
  qId: string
  goldenId: string
  /** protocol.json 给该题登记的 unitKey；缺省/null → unknownUnit。 */
  unitKey?: string | null
}

export interface BuildGeneralizationInput {
  questions: readonly GeneralizationQuestionRef[]
  /** 评测台账判定条目（按台账序传入；纯函数不读盘）。 */
  judgments: readonly EvalJudgmentEntry[]
  exposures: readonly QuestionExposure[]
  /** 生成时刻（缺省 null——纯函数不隐式取时钟）。 */
  now?: Date | string
}

function isoOf(now: Date | string | undefined): string | null {
  if (now === undefined) return null
  const d = now instanceof Date ? now : new Date(now)
  if (Number.isNaN(d.getTime())) throw new PackageStoreError('INVALID_ARGS', 'invalid now')
  return d.toISOString()
}

/**
 * 对 (runId,goldenId) 取 active-sha 最新一条判定：
 * 1) 每个 (runId,goldenId) 的 active sha = 该对在台账序中最后一条的 goldenSha256；
 * 2) 该对中 sha === active sha 的条目里取最新（台账序最后一个）。
 * 返回按原台账序升序排列的保留条目。
 */
function activeJudgments(judgments: readonly EvalJudgmentEntry[]): EvalJudgmentEntry[] {
  const activeSha = new Map<string, string>()
  for (const j of judgments) activeSha.set(`${j.runId}|${j.goldenId}`, j.goldenSha256)
  const latest = new Map<string, { j: EvalJudgmentEntry; idx: number }>()
  judgments.forEach((j, idx) => {
    const key = `${j.runId}|${j.goldenId}`
    if (activeSha.get(key) !== j.goldenSha256) return
    const prev = latest.get(key)
    if (prev === undefined || idx > prev.idx) latest.set(key, { j, idx })
  })
  return [...latest.values()].sort((a, b) => a.idx - b.idx).map((x) => x.j)
}

function round4(x: number): number {
  return Math.round(x * 10000) / 10000
}

function emptySlice(): HeldOutSlice {
  return { questions: 0, answered: 0, satisfied: 0, cannotAnswer: 0, rate: null, qIds: [] }
}

function finalizeSlice(acc: HeldOutSlice): HeldOutSlice {
  return {
    ...acc,
    questions: acc.qIds.length,
    rate: acc.answered > 0 ? round4(acc.satisfied / acc.answered) : null,
  }
}

/**
 * 泛化报告（纯函数）：按 exposure 台账切 held-out（same-unit / cross-unit / unknown-unit 独立分母），
 * 粘性 tainted 永久移出全部桶；未判定 → unjudged；manifest 未登记的判定 → unattributed。
 * cannot_answer 不进分母；无重复判定时 satisfied/answered/cannotAnswer 与 `buildAblationTable(...).accuracy`
 * 的同批 run 聚合逐值一致（本函数对 (runId,goldenId) 只取 active-sha 最新一条，不重复计数）。
 */
export function buildGeneralizationReport(input: BuildGeneralizationInput): GeneralizationReport {
  const { questions, judgments, exposures } = input
  const generatedAt = isoOf(input.now)

  // 判定：按 (runId,goldenId) 取 active-sha 最新一条；多 runId 指向同一 goldenId → fail-loud（见下）
  const active = activeJudgments(judgments)
  // 多 runId 指向同一 goldenId → fail-loud（避免静默最后者胜；按条件/版本分开传或只传单一条件 run 集）
  const runsByGolden = new Map<string, Set<string>>()
  for (const j of active) {
    const set = runsByGolden.get(j.goldenId) ?? new Set<string>()
    set.add(j.runId)
    runsByGolden.set(j.goldenId, set)
  }
  for (const [goldenId, runSet] of runsByGolden) {
    if (runSet.size > 1) {
      throw new PackageStoreError(
        'INVALID_ARGS',
        `runs generalization: goldenId ${goldenId} 同时对应多个 runId（${[...runSet].sort().join(', ')}）——请按条件/版本分开传或只传单一条件 run 集`,
      )
    }
  }
  const judgmentByGolden = new Map<string, EvalJudgmentEntry>()
  for (const j of active) judgmentByGolden.set(j.goldenId, j)

  const questionByQid = new Map<string, GeneralizationQuestionRef>()
  const questionByGolden = new Map<string, GeneralizationQuestionRef>()
  for (const q of questions) {
    questionByQid.set(q.qId, q)
    if (!questionByGolden.has(q.goldenId)) questionByGolden.set(q.goldenId, q)
  }

  // trainUnits = exposure 台账里出现的题的 unit（去重）；按题 qId 命中优先，退回 goldenId 命中
  const trainUnitSet = new Set<string>()
  for (const ex of exposures) {
    const q = questionByQid.get(ex.qId) ?? questionByGolden.get(ex.goldenId)
    const uk = q?.unitKey
    if (typeof uk === 'string' && uk !== '') trainUnitSet.add(uk)
  }
  const trainUnits = [...trainUnitSet].sort()

  const manifestGoldens = new Set(questions.map((q) => q.goldenId))
  const unattributed: GeneralizationUnattributedEntry[] = []
  const seenUnattributed = new Set<string>()
  for (const j of active) {
    if (manifestGoldens.has(j.goldenId) || seenUnattributed.has(j.goldenId)) continue
    seenUnattributed.add(j.goldenId)
    unattributed.push({ goldenId: j.goldenId, reason: 'manifest 未登记该 goldenId（有判定但不属于题集，不计入分桶）' })
  }
  unattributed.sort((a, b) => (a.goldenId < b.goldenId ? -1 : a.goldenId > b.goldenId ? 1 : 0))

  const sameAcc = emptySlice()
  const crossAcc = emptySlice()
  const unknownAcc = emptySlice()
  const tainted: GeneralizationTaintedEntry[] = []
  const perQuestion: GeneralizationPerQuestion[] = []
  let unjudgedCount = 0
  let unknownCount = 0

  for (const q of questions) {
    const unitKey = typeof q.unitKey === 'string' && q.unitKey !== '' ? q.unitKey : null
    const judgment = judgmentByGolden.get(q.goldenId) ?? null
    const verdict: 'answered' | 'cannot_answer' | null = judgment === null ? null : judgment.result.verdict
    const satisfied: boolean | null = judgment === null ? null : judgment.result.satisfied

    // 粘性暴露：qId 在台账，或同题 goldenId 在台账（任一命中即永久移出全部桶）
    const matching = exposures.filter((ex) => ex.qId === q.qId || ex.goldenId === q.goldenId)
    let bucket: GeneralizationBucket
    if (matching.length > 0) {
      bucket = 'tainted'
      const purposes = [...new Set(matching.map((m) => m.purpose))]
      tainted.push({
        qId: q.qId,
        goldenId: q.goldenId,
        reason: `已登记 exposure 台账（purpose=${purposes.join('/')}）——粘性永久移出全部评估桶`,
      })
    } else if (judgment === null) {
      bucket = 'unjudged'
      unjudgedCount++
    } else if (unitKey === null) {
      bucket = 'unknown-unit'
      unknownCount++
    } else if (trainUnitSet.has(unitKey)) {
      bucket = 'same-unit'
    } else {
      bucket = 'cross-unit'
    }

    perQuestion.push({
      qId: q.qId,
      goldenId: q.goldenId,
      unitKey,
      bucket,
      verdict,
      satisfied,
      runId: judgment === null ? null : judgment.runId,
    })

    if (bucket === 'same-unit' || bucket === 'cross-unit' || bucket === 'unknown-unit') {
      const acc = bucket === 'same-unit' ? sameAcc : bucket === 'cross-unit' ? crossAcc : unknownAcc
      acc.qIds.push(q.qId)
      if (verdict === 'cannot_answer') {
        acc.cannotAnswer++
      } else {
        acc.answered++
        if (satisfied === true) acc.satisfied++
      }
    }
  }

  const gaps: string[] = []
  gaps.push(
    '判定聚合按 (runId,goldenId) 取 active-sha 最新一条（单 run 内 --force 重判不重复计数）；同一 goldenId 出现在多个 runId 时 fail-loud（按条件/版本分开传），与 runs ablation 的「同版重复判定逐条计数」口径不同',
  )
  gaps.push('exposure 台账依赖调用方自觉登记（runs expose）；未登记的训练/反馈暴露不会被识别，tainted 判定可能漏报')
  gaps.push('unknownUnit（缺 protocol/unitKey）使用独立分母，不并入 sameUnit/crossUnit，避免把缺切分信息的题误当 held-out')
  if (trainUnits.length === 0) {
    gaps.push('exposure 台账无可用训练 unit（或无 exposure）：trainUnits=[]，全部已知 unit 题落 crossUnit')
  }
  if (unknownCount > 0) {
    gaps.push(`缺 unitKey 的题 ${unknownCount} 道：归入 unknownUnit 独立分母（不并入 sameUnit/crossUnit）`)
  }
  if (unattributed.length > 0) {
    gaps.push(`有 ${unattributed.length} 个 goldenId 的判定未在 manifest 登记（unattributed，不计入分桶）`)
  }
  if (unjudgedCount > 0) {
    gaps.push(`有 ${unjudgedCount} 道题无有效判定（unjudged，不进任何切片分母）`)
  }

  return {
    shapeVersion: GENERALIZATION_SHAPE_VERSION,
    generatedAt,
    trainUnits,
    slices: {
      sameUnit: finalizeSlice(sameAcc),
      crossUnit: finalizeSlice(crossAcc),
      unknownUnit: finalizeSlice(unknownAcc),
    },
    tainted,
    unattributed,
    perQuestion,
    gaps,
  }
}
