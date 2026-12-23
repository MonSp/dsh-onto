/**
 * 跨 run 对比视图（report-export-compare S2.2）：RunDiff 的 UI 投影（协议无关、**纯函数**）。
 *
 * - 复用 `compareRunRecords` 的并集/delta 语义（缺席侧 null，**不补 0**）；
 * - 稳定字段引用表 DIFF_FIELD_REFS 供 Compare 与后续绑定面使用；
 * - `buildRunDiffView`（依赖 runstore/compareRunRecords）在 runstore.ts——本模块保持
 *   零 node 依赖，供客户端渲染器直接内联。
 * @module @dsh-onto/core/diffview
 */
import type { AblationTag, RunDiff, RunDiffCandidate, RunEvalFace } from './runstore.js'
import type { EvidenceState, InstanceBind } from './types.js'

/**
 * delta 行（视图形）：六证据态缺席侧不落键（null=缺省，report 投影同口径）；
 * 其余字段同 RunDiffCandidate。
 */
export type RunDiffViewCandidate = Omit<RunDiffCandidate, 'evidenceStatesA' | 'evidenceStatesB'> & {
  evidenceStatesA?: EvidenceState[]
  evidenceStatesB?: EvidenceState[]
}

export interface RunDiffView {
  head: {
    runIdA: string
    runIdB: string
    packageA: { name: string; version: string }
    packageB: { name: string; version: string }
    scenarioA: string
    scenarioB: string
    sameDataset: boolean
    auditPassedA: boolean
    auditPassedB: boolean
    /** 消融标记（吸收清单 P0-2）：缺省 = 基线（不落键）。 */
    ablationA?: AblationTag
    ablationB?: AblationTag
    /** 三层实例绑定（P3 对比面读绑定）：两侧绑定随 head 透出（旧记录缺省不落键）。 */
    instanceBindA?: InstanceBind
    instanceBindB?: InstanceBind
    /** K 层绑定是否一致：两侧都有绑定才判；任一缺省为 null（不虚构 true）。 */
    sameKnowledgeVersion: boolean | null
    /** 评测槽（断链④ 数字链路透出）：步数/token/评测元数据/金标判定 accuracy（缺字段 null）。 */
    evalA: RunEvalFace
    evalB: RunEvalFace
  }
  /** 并集候选 delta 行（缺席侧 score 为 null；delta 仅两侧齐时给出）。 */
  deltas: RunDiffViewCandidate[]
  excludedAdded: Array<{ candidateId: string; ruleId: string }>
  excludedRemoved: Array<{ candidateId: string; ruleId: string }>
  summary: {
    deltaCount: number
    addedCount: number
    removedCount: number
    /** 无双侧齐备 delta 时为 null（不展示为 0）。 */
    maxAbsDelta: number | null
    humanReviewRequired: true
  }
}

/** 候选在两轮中的出现态（both=两轮都有；onlyA=仅 A；onlyB=仅 B）。 */
export type DiffCandidatePresence = 'both' | 'onlyA' | 'onlyB'
export function diffCandidatePresence(c: { riskScoreA: number | null; riskScoreB: number | null }): DiffCandidatePresence {
  if (c.riskScoreA !== null && c.riskScoreB !== null) return 'both'
  if (c.riskScoreA !== null) return 'onlyA'
  return 'onlyB'
}

/** 对比结论摘要（纯函数）：候选增删/共有、规则命中增删、排除增删、最大分数变化。 */
export interface DiffHeadline {
  candidatesA: number
  candidatesB: number
  both: number
  onlyA: number
  onlyB: number
  deltaCount: number
  addedRules: number
  removedRules: number
  excludedAdded: number
  excludedRemoved: number
  maxDelta: { candidateId: string; delta: number } | null
}
export function diffHeadlineOf(view: RunDiffView): DiffHeadline {
  let candidatesA = 0
  let candidatesB = 0
  let both = 0
  let onlyA = 0
  let onlyB = 0
  let maxDelta: { candidateId: string; delta: number } | null = null
  for (const d of view.deltas) {
    const p = diffCandidatePresence(d)
    if (d.riskScoreA !== null) candidatesA++
    if (d.riskScoreB !== null) candidatesB++
    if (p === 'both') both++
    else if (p === 'onlyA') onlyA++
    else onlyB++
    if (d.riskScoreDelta !== null && (maxDelta === null || Math.abs(d.riskScoreDelta) > Math.abs(maxDelta.delta))) {
      maxDelta = { candidateId: d.candidateId, delta: d.riskScoreDelta }
    }
  }
  return {
    candidatesA,
    candidatesB,
    both,
    onlyA,
    onlyB,
    deltaCount: view.summary.deltaCount,
    addedRules: view.summary.addedCount,
    removedRules: view.summary.removedCount,
    excludedAdded: view.excludedAdded.length,
    excludedRemoved: view.excludedRemoved.length,
    maxDelta,
  }
}

/** 对比视图稳定字段引用表。 */
export const DIFF_FIELD_REFS = [
  'head.runIdA',
  'head.runIdB',
  'head.packageA.name',
  'head.packageA.version',
  'head.packageB.name',
  'head.packageB.version',
  'head.scenarioA',
  'head.scenarioB',
  'head.sameDataset',
  'head.auditPassedA',
  'head.auditPassedB',
  'head.ablationA.axis',
  'head.ablationA.variant',
  'head.ablationB.axis',
  'head.ablationB.variant',
  'head.instanceBindA.businessOntology.package',
  'head.instanceBindA.businessOntology.manifestDigest',
  'head.instanceBindA.knowledgeVersion',
  'head.instanceBindA.datasetDigest',
  'head.instanceBindB.businessOntology.package',
  'head.instanceBindB.businessOntology.manifestDigest',
  'head.instanceBindB.knowledgeVersion',
  'head.instanceBindB.datasetDigest',
  'head.sameKnowledgeVersion',
  'head.evalA.steps',
  'head.evalA.tokens',
  'head.evalA.evalMetaDigest',
  'head.evalA.accuracy',
  'head.evalA.source',
  'head.evalB.steps',
  'head.evalB.tokens',
  'head.evalB.evalMetaDigest',
  'head.evalB.accuracy',
  'head.evalB.source',
  'deltas[].candidateId',
  'deltas[].riskScoreA',
  'deltas[].riskScoreB',
  'deltas[].riskScoreDelta',
  'deltas[].hitRuleIdsAdded[]',
  'deltas[].hitRuleIdsRemoved[]',
  'deltas[].pendingChecksAdded[]',
  'deltas[].pendingChecksRemoved[]',
  'deltas[].evidenceStatesA[]',
  'deltas[].evidenceStatesB[]',
  'excludedAdded[].candidateId',
  'excludedAdded[].ruleId',
  'excludedRemoved[].candidateId',
  'excludedRemoved[].ruleId',
  'summary.deltaCount',
  'summary.addedCount',
  'summary.removedCount',
  'summary.maxAbsDelta',
  'summary.humanReviewRequired',
] as const

/** 由既有 RunDiff 出视图（wire/tool 同源路径；纯函数）。 */
export function diffViewOf(diff: RunDiff): RunDiffView {
  const deltas = diff.candidates.map((c) => ({
    candidateId: c.candidateId,
    riskScoreA: c.riskScoreA,
    riskScoreB: c.riskScoreB,
    riskScoreDelta: c.riskScoreDelta,
    hitRuleIdsAdded: [...c.hitRuleIdsAdded],
    hitRuleIdsRemoved: [...c.hitRuleIdsRemoved],
    pendingChecksAdded: [...c.pendingChecksAdded],
    pendingChecksRemoved: [...c.pendingChecksRemoved],
    // 六证据态透出（断链④）：缺席侧 null 不落键，缺标注如实空数组
    ...(c.evidenceStatesA == null ? {} : { evidenceStatesA: [...c.evidenceStatesA] }),
    ...(c.evidenceStatesB == null ? {} : { evidenceStatesB: [...c.evidenceStatesB] }),
  }))
  const withDelta = deltas.filter((d) => d.riskScoreDelta !== null)
  const addedCount = deltas.reduce((s, d) => s + d.hitRuleIdsAdded.length, 0)
  const removedCount = deltas.reduce((s, d) => s + d.hitRuleIdsRemoved.length, 0)
  return {
    head: {
      runIdA: diff.runIdA,
      runIdB: diff.runIdB,
      packageA: { ...diff.packageA },
      packageB: { ...diff.packageB },
      scenarioA: diff.scenarioA,
      scenarioB: diff.scenarioB,
      sameDataset: diff.sameDataset,
      auditPassedA: diff.auditPassedA,
      auditPassedB: diff.auditPassedB,
      ...(diff.ablationA === undefined ? {} : { ablationA: diff.ablationA }),
      ...(diff.ablationB === undefined ? {} : { ablationB: diff.ablationB }),
      ...(diff.instanceBindA === undefined ? {} : { instanceBindA: diff.instanceBindA }),
      ...(diff.instanceBindB === undefined ? {} : { instanceBindB: diff.instanceBindB }),
      sameKnowledgeVersion:
        diff.instanceBindA !== undefined && diff.instanceBindB !== undefined
          ? diff.instanceBindA.knowledgeVersion === diff.instanceBindB.knowledgeVersion
          : null,
      evalA: { ...diff.evalA },
      evalB: { ...diff.evalB },
    },
    deltas,
    excludedAdded: diff.excludedAdded.map((x) => ({ ...x })),
    excludedRemoved: diff.excludedRemoved.map((x) => ({ ...x })),
    summary: {
      deltaCount: withDelta.length,
      addedCount,
      removedCount,
      maxAbsDelta:
        withDelta.length === 0
          ? null
          : Math.max(...withDelta.map((d) => Math.abs(d.riskScoreDelta as number))),
      humanReviewRequired: true,
    },
  }
}

/** 校验对比字段引用（`deltas[].riskScoreDelta` 形态；数字下标折叠）。 */
export function isDiffFieldRef(ref: string): boolean {
  if (typeof ref !== 'string' || ref === '') return false
  const normalized = ref.replace(/\[(\d+)\]/g, '[]')
  return (DIFF_FIELD_REFS as readonly string[]).includes(normalized)
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 版本 diff 配对（吸收清单 P2 二轮深比；BKN `bkns/diff` 同判：
 * "Definitions are paired by type and id … lineage reports that overlap up
 * front, and fallback_by_name pairs the remainder by name"）。
 * fork 状态机已有、缺 diff UI——本段是 diff 视图的配对内核（纯函数）。
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 参与配对的最小元素面（O1/O2/O3 元素均满足：id + name）。 */
export interface PairableElement {
  id: string
  name?: string
  /**
   * 显式同源声明：本元素在对方版本中的来源元素 id（fork/改名时由编辑方留痕）。
   * 无声明不推定同源——同包元素共享 TYPE-TAG（`<TYPE>-<TAG>-<NAME>` 前两段恒相同），
   * 仅凭前缀推定会把"删除+新增"误配成"同源改名"（冒充配对关系，未配对红线的反面）。
   */
  lineageOf?: string
}

export interface VersionPair<A extends PairableElement, B extends PairableElement> {
  /** 配对方式：id=同 ID 直配；lineage=显式同源声明唯一互指（改名留痕）；name=按名 fallback；
   * unpaired=未配对（单侧挂载，a/b 一侧 null——不冒充任何配对方式）。 */
  via: 'id' | 'lineage' | 'name' | 'unpaired'
  a: A | null
  b: B | null
  /**
   * lineage 声明未兑现（断链显式化）：声明了 `lineageOf` 却未由 lineage 轮配上
   * ——声明目标在对方版本不存在（悬空）、声明歧义、或被其他轮配走。悬空声明不得
   * 静默降级（同源意图失真进人审面零提示）：透出声明目标 id 供诊断/上墙；
   * 双侧都未兑现时两侧声明都列（不静默丢一侧）。
   */
  lineageUnfulfilled?: string[]
}

/**
 * 版本元素配对（P2）：id 精确配对优先 → lineage（**显式同源声明**：`lineageOf` 指向
 * 对方版本来源 id，双向唯一互指才配）→ 按名 fallback（name 归一全等）。未配对元素
 * 单侧挂载（a/b 一侧 null，via='unpaired'——未配对不得标 id/lineage/name 冒充配对关系）。
 * 同包元素共享 TYPE-TAG，前缀同构**不构成**同源证据：删+增不得推成改名（宁可漏配
 * 不可错配，BKN "lineage reports" 同判——lineage 是声明出来的不是推出来的）。
 * 配对是并集口径、确定性排序（id 升序），同名多对多按 id 序先到先得。
 */
export function pairVersionElements<A extends PairableElement, B extends PairableElement>(
  listA: readonly A[],
  listB: readonly B[],
): Array<VersionPair<A, B>> {
  const byIdB = new Map(listB.map((e) => [e.id, e]))
  const usedB = new Set<string>()
  const pairs: Array<VersionPair<A, B>> = []
  const restA: A[] = []

  // 第一轮：id 精确配对
  for (const a of [...listA].sort((x, y) => (x.id < y.id ? -1 : 1))) {
    const b = byIdB.get(a.id)
    if (b !== undefined) {
      usedB.add(b.id)
      pairs.push({ via: 'id', a, b })
    } else {
      restA.push(a)
    }
  }

  // 第二轮：lineage（显式同源声明唯一互指：b.lineageOf===a.id 或 a.lineageOf===b.id）。
  // 无声明不猜（TYPE-TAG 前缀同构不是同源证据——同包全元素同前缀，删+增会被误配成改名）；
  // 声明歧义（一侧被多方声明）也不配——落 name 轮或 unpaired，宁可漏配不可错配。
  const restB = listB.filter((e) => !usedB.has(e.id)).sort((x, y) => (x.id < y.id ? -1 : 1))
  const candidatesOf = new Map<string, B[]>()
  const claimedBy = new Map<string, A[]>()
  for (const a of restA) {
    for (const b of restB) {
      if (b.lineageOf === a.id || (a.lineageOf !== undefined && a.lineageOf === b.id)) {
        const cs = candidatesOf.get(a.id) ?? []
        cs.push(b)
        candidatesOf.set(a.id, cs)
        const cl = claimedBy.get(b.id) ?? []
        cl.push(a)
        claimedBy.set(b.id, cl)
      }
    }
  }
  const stillA: A[] = []
  for (const a of restA) {
    const cs = candidatesOf.get(a.id) ?? []
    const b = cs.length === 1 && (claimedBy.get(cs[0].id) ?? []).length === 1 ? cs[0] : undefined
    if (b !== undefined) {
      usedB.add(b.id)
      pairs.push({ via: 'lineage', a, b })
    } else {
      stillA.push(a)
    }
  }

  // 第三轮：按名 fallback（name 归一全等；先到先得）
  const normName = (e: PairableElement): string => (e.name ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
  const nameB = new Map<string, B[]>()
  for (const b of restB.filter((e) => !usedB.has(e.id))) {
    const key = normName(b)
    if (key === '') continue
    const list = nameB.get(key) ?? []
    list.push(b)
    nameB.set(key, list)
  }
  for (const a of stillA) {
    const key = normName(a)
    const candidates = key === '' ? undefined : nameB.get(key)
    const b = candidates?.find((c) => !usedB.has(c.id))
    if (b !== undefined) {
      usedB.add(b.id)
      pairs.push({ via: 'name', a, b })
    } else {
      pairs.push({ via: 'unpaired', a, b: null })
    }
  }
  // B 侧剩余 → 单侧项（未配对：via='unpaired'，不冒充任何配对方式）
  for (const b of [...listB].sort((x, y) => (x.id < y.id ? -1 : 1))) {
    if (!usedB.has(b.id)) pairs.push({ via: 'unpaired', a: null, b })
  }
  // lineage 声明未兑现显式化（断链①）：声明了 lineageOf 却没配上对方 id 的元素
  // （悬空/歧义/被其他轮配走），标注声明目标供诊断——不得静默降级成 name/unpaired；
  // 双侧未兑现两侧声明都进表（la ?? lb 会静默丢一侧）
  return pairs.map((p) => {
    const la = p.a?.lineageOf !== undefined && (p.b === null || p.a.lineageOf !== p.b.id) ? p.a.lineageOf : undefined
    const lb = p.b?.lineageOf !== undefined && (p.a === null || p.b.lineageOf !== p.a.id) ? p.b.lineageOf : undefined
    const lineageUnfulfilled = [...(la === undefined ? [] : [la]), ...(lb === undefined ? [] : [lb])]
    return lineageUnfulfilled.length === 0 ? p : { ...p, lineageUnfulfilled }
  })
}
