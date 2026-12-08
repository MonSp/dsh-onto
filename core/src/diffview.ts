/**
 * 跨 run 对比视图（report-export-compare S2.2）：RunDiff 的 UI 投影（协议无关、**纯函数**）。
 *
 * - 复用 `compareRunRecords` 的并集/delta 语义（缺席侧 null，**不补 0**）；
 * - 稳定字段引用表 DIFF_FIELD_REFS 供 Compare 与后续绑定面使用；
 * - `buildRunDiffView`（依赖 runstore/compareRunRecords）在 runstore.ts——本模块保持
 *   零 node 依赖，供客户端渲染器直接内联。
 * @module @dsh-onto/core/diffview
 */
import type { AblationTag, RunDiff, RunDiffCandidate } from './runstore.js'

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
  }
  /** 并集候选 delta 行（缺席侧 score 为 null；delta 仅两侧齐时给出）。 */
  deltas: RunDiffCandidate[]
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
  'deltas[].candidateId',
  'deltas[].riskScoreA',
  'deltas[].riskScoreB',
  'deltas[].riskScoreDelta',
  'deltas[].hitRuleIdsAdded[]',
  'deltas[].hitRuleIdsRemoved[]',
  'deltas[].pendingChecksAdded[]',
  'deltas[].pendingChecksRemoved[]',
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
}

export interface VersionPair<A extends PairableElement, B extends PairableElement> {
  /** 配对方式：id=同 ID 直配；lineage=改名但 ID 同源（fork 前缀同构）；name=按名 fallback；
   * unpaired=未配对（单侧挂载，a/b 一侧 null——不冒充任何配对方式）。 */
  via: 'id' | 'lineage' | 'name' | 'unpaired'
  a: A | null
  b: B | null
}

/**
 * 版本元素配对（P2）：id 精确配对优先 → lineage（ID 同源：`<TYPE>-<TAG>-<NAME>` 的
 * TYPE-TAG 段一致）→ 按名 fallback（name 归一全等）。未配对元素单侧挂载（a/b 一侧 null，
 * via='unpaired'——未配对不得标 id/lineage/name 冒充配对关系）。
 * 配对是并集口径：先到先得、确定性排序（id 升序），同名歧义取 id 序先者并挂另一侧为
 * 单侧项（不静默错配）。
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

  // 第二轮：lineage（ID 同源：TYPE-TAG 段一致，NAME 段可变——fork 改名场景）
  const lineageKey = (id: string): string => {
    const segs = id.split('-')
    return segs.length >= 3 ? segs.slice(0, 2).join('-') : id
  }
  const restB = listB.filter((e) => !usedB.has(e.id)).sort((x, y) => (x.id < y.id ? -1 : 1))
  const lineageB = new Map<string, B[]>()
  for (const b of restB) {
    const key = lineageKey(b.id)
    const list = lineageB.get(key) ?? []
    list.push(b)
    lineageB.set(key, list)
  }
  const stillA: A[] = []
  for (const a of restA) {
    const candidates = lineageB.get(lineageKey(a.id))
    const b = candidates?.find((c) => !usedB.has(c.id))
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
  // B 侧剩余 → 单侧项（未配对：via='unpaired'，不冒充同 ID 配对）
  for (const b of [...listB].sort((x, y) => (x.id < y.id ? -1 : 1))) {
    if (!usedB.has(b.id)) pairs.push({ via: 'unpaired', a: null, b })
  }
  return pairs
}
