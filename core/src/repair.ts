/**
 * T3 修复闭环（repair）：失败反馈 → 诊断 → 半自动修本体提案（DraftItem，永不直写包）。
 *
 * - `buildRepairProposal` 纯函数：对「金标未满足」的运行结果给出诊断码 + 可选机械阈值草案。
 * - 只对两种机械可推导场景出草案（均为 `op:'update', targetKind:'ScoreRule', targetId:<RULE>` 改 threshold）：
 *   1) 期望命中未命中且 evidenceChain 有该规则（`raw = chain.score / weight < threshold`）→
 *      阈值降到 `floor(raw*1e4)/1e4`（RULE_BELOW_THRESHOLD）；
 *   2) 非期望命中且 `raw < 1` → 阈值升到 `round4(min(1, raw+1e-4))`（RULE_UNEXPECTED_HIT）；
 *      `raw >= 1` 判 RULE_ALWAYS_HIT 不出草案。
 *   其余一律只诊断、`drafts: []` 不编造；规则不在包内等 → `suspectGolden=true` 且 nextSteps 要求先复核金标。
 * - 草案一律 `confidence: 0.5`（<0.75 → forcedReview）、`rationale` 只含结构位与数字、
 *   `validateDraftItem(draft) === null`、`isConclusionLike === false`；永远只作为提案，
 *   入队走 `KnowledgeStore.addDraft(..., provenance:{runId})`，物化仍必须人审 approve。
 * - `humanReviewRequired: true` 恒真；输出为结构化 `RepairProposal`。
 * @module @dsh-onto/core/repair
 */
import { createHash } from 'node:crypto'
import { validateDraftItem } from './knowledge.js'
import { PackageStoreError } from './store.js'
import type { DraftItem, OntologyPackage } from './types.js'
import { canonicalJson, type AnswerJudgeGolden, type AnswerJudgeResult, type GoldenExpectation, type RunRecord } from './runstore.js'

export const REPAIR_SHAPE_VERSION = 1 as const

export type RepairDiagnosisCode =
  | 'CANNOT_ANSWER_DATA_GAP'
  | 'CANDIDATE_ABSENT'
  | 'CANDIDATE_EXCLUDED'
  | 'EXCLUSION_FEATURE_GAP'
  | 'UNEXPECTED_CANDIDATE_SURVIVED'
  | 'RULE_NOT_IN_PACKAGE'
  | 'RULE_PENDING_MISSING_FEATURE'
  | 'RULE_BELOW_THRESHOLD'
  | 'RULE_SCORE_ZERO'
  | 'RULE_UNEXPECTED_HIT'
  | 'RULE_ALWAYS_HIT'
  | 'HIT_RULE_ORDER_MISMATCH'
  | 'RISK_SCORE_MISMATCH'
  | 'RISK_LEVEL_MISMATCH'
  | 'FIELD_MISMATCH'

export interface RepairDiagnosis {
  code: RepairDiagnosisCode
  message: string
  ruleId?: string
  detail?: string
}

export interface RepairProposal {
  shapeVersion: 1
  repairId: string
  packageScope: string
  scenarioId: string
  runId: string
  goldenId: string
  goldenSha256: string
  expectation: GoldenExpectation
  verdict: 'answered' | 'cannot_answer'
  anchor: { candidateId: string | null; objectRef: string | null }
  diagnosis: RepairDiagnosis[]
  drafts: DraftItem[]
  suspectGolden: boolean
  humanReviewRequired: true
  nextSteps: string[]
}

export interface BuildRepairProposalInput {
  pkg: OntologyPackage
  record: RunRecord
  golden: AnswerJudgeGolden
  judgment: Pick<AnswerJudgeResult, 'verdict' | 'satisfied'>
  goldenSha256: string
  candidateId?: string
}

/** 金标期望类型（同 runstore 口径）。 */
export type RepairExpectation = GoldenExpectation

const SUSPECT_GOLDEN_CODES: ReadonlySet<RepairDiagnosisCode> = new Set<RepairDiagnosisCode>([
  'RULE_NOT_IN_PACKAGE',
  'HIT_RULE_ORDER_MISMATCH',
  'RULE_ALWAYS_HIT',
])

function repairIdOf(runId: string, goldenId: string): string {
  return `RPR-${createHash('sha256').update(`${runId}|${goldenId}`).digest('hex').slice(0, 12)}`
}

function round4(x: number): number {
  return Math.round(x * 1e4) / 1e4
}

function shortNum(x: number): string {
  return Number.isFinite(x) ? String(Number(x.toFixed(6))) : String(x)
}

/** 机械阈值草案（唯一允许的草案形态）。 */
function thresholdDraft(rule: { id: string; name: string }, newThreshold: number, rationale: string): DraftItem {
  return {
    layer: 'O2',
    targetKind: 'ScoreRule',
    op: 'update',
    targetId: rule.id,
    name: `阈值调整 ${rule.id}`,
    payload: { threshold: newThreshold },
    confidence: 0.5,
    rationale,
  }
}

/**
 * 从金标未满足的运行结果构造修复提案（纯函数，不落盘、不直写包）。
 * 闸门：`judgment.satisfied === true` 或缺候选锚点 → `PackageStoreError('INVALID_ARGS')`。
 */
export function buildRepairProposal(input: BuildRepairProposalInput): RepairProposal {
  const { pkg, record, golden, judgment, goldenSha256 } = input
  // 异域包错配 fail-loud（同包异版本 = fork 合法，但在 nextSteps 显式标注版本差）
  if (record.package.name !== pkg.meta.name) {
    throw new PackageStoreError(
      'INVALID_ARGS',
      `--dir 包 ${pkg.meta.name}@${pkg.meta.version} 与运行记录包 ${record.package.name}@${record.package.version} 不一致（异域包不可用于修复诊断）`,
    )
  }
  if (judgment.satisfied === true) {
    throw new PackageStoreError('INVALID_ARGS', 'judgment satisfied=true，无需修复提案')
  }
  const expected = golden.expected ?? {}
  const expectedCand =
    typeof expected['candidateId'] === 'string' && expected['candidateId'] !== ''
      ? (expected['candidateId'] as string)
      : undefined
  const anchorCandidateId = input.candidateId ?? expectedCand
  if (anchorCandidateId === undefined || anchorCandidateId.trim() === '') {
    throw new PackageStoreError('INVALID_ARGS', '缺候选锚点：需传 candidateId 或 golden.expected.candidateId')
  }

  const survivors = record.result.candidates
  const excluded = record.result.excluded
  const excluding = excluded.find((x) => x.candidateId === anchorCandidateId)
  const cand = survivors.find((c) => c.candidateId === anchorCandidateId)
  const anchor: { candidateId: string | null; objectRef: string | null } = {
    candidateId: anchorCandidateId,
    objectRef: cand?.objectRef ?? null,
  }

  const diagnosis: RepairDiagnosis[] = []
  const drafts: DraftItem[] = []
  const nextSteps: string[] = []
  const addDiag = (code: RepairDiagnosisCode, message: string, ruleId?: string, detail?: string): void => {
    if (diagnosis.some((d) => d.code === code && d.ruleId === ruleId && d.message === message && d.detail === detail)) return
    diagnosis.push({
      code,
      message,
      ...(ruleId !== undefined ? { ruleId } : {}),
      ...(detail !== undefined ? { detail } : {}),
    })
  }
  const addStep = (step: string): void => {
    if (!nextSteps.includes(step)) nextSteps.push(step)
  }
  const pushGapDiagnoses = (candidateId: string): void => {
    const gaps = (record.result.exclusionFeatureGaps ?? []).filter((g) => g.candidateId === candidateId)
    for (const g of gaps) {
      addDiag(
        'EXCLUSION_FEATURE_GAP',
        `候选 ${candidateId} 的排除规则 ${g.ruleId} 条件特征缺失（[${g.missing.join(', ')}]），排除未生效`,
        g.ruleId,
        `missing=${g.missing.join(',')}`,
      )
      addStep('补齐排除规则条件缺失特征后重跑（排除条件特征缺投影时不会静默生效）')
    }
  }

  const finish = (): RepairProposal => {
    const suspectGolden = diagnosis.some((d) => SUSPECT_GOLDEN_CODES.has(d.code))
    const versionDrift = record.package.version !== pkg.meta.version
    if (versionDrift) {
      addStep(
        `运行记录包 ${record.package.name}@${record.package.version} 与 --dir 包 ${pkg.meta.name}@${pkg.meta.version} 版本不同（fork 允许）：已按 --dir 版本诊断/出草案，先核对规则配置一致性`,
      )
    }
    if (suspectGolden) nextSteps.unshift('先复核金标（expected/规则引用/数组序是否与当前包版本一致）')
    if (drafts.length > 0) {
      addStep('人审批准阈值草案（confidence=0.5 → forcedReview）后物化到 DRAFT 副本、重新 derive 并重跑验证')
    }
    if (nextSteps.length === 0) addStep('按诊断人工修正数据/排除/规则后重跑（无机械阈值草案）')
    return {
      shapeVersion: REPAIR_SHAPE_VERSION,
      repairId: repairIdOf(record.runId, golden.goldenId),
      packageScope: `${pkg.meta.name}@${pkg.meta.version}`,
      scenarioId: record.scenarioId,
      runId: record.runId,
      goldenId: golden.goldenId,
      goldenSha256,
      expectation: golden.expectation,
      verdict: judgment.verdict,
      anchor,
      diagnosis,
      drafts,
      suspectGolden,
      humanReviewRequired: true,
      nextSteps,
    }
  }

  // ── 缺数非错答：只诊断数据缺口，不出草案 ───────────────────────────────
  if (judgment.verdict === 'cannot_answer' || judgment.satisfied === null) {
    const req = golden.requiredData ?? []
    addDiag(
      'CANNOT_ANSWER_DATA_GAP',
      req.length > 0
        ? `缺数非错答：金标查证所需数据面缺口 [${req.join(', ')}]（补齐数据后重跑，不改阈值掩盖）`
        : '缺数非错答：查证所需数据面存在缺口（补齐数据后重跑，不改阈值掩盖）',
      undefined,
      req.length > 0 ? `requiredData=${req.join(',')}` : undefined,
    )
    addStep('补齐金标 requiredData 数据缺口后重跑（缺数非错答，不通过改阈值掩盖）')
    return finish()
  }

  // ── same_record：逐字段诊断 + 两机械阈值场景出草案 ──────────────────────
  if (golden.expectation === 'same_record') {
    if (cand === undefined) {
      if (excluding !== undefined) {
        addDiag(
          'CANDIDATE_EXCLUDED',
          `候选 ${anchorCandidateId} 被排除规则 ${excluding.ruleId} 剔除，未进入打分结果`,
          excluding.ruleId,
          `excludedBy=${excluding.ruleId}`,
        )
        addStep('核对排除规则是否误伤（排除段先于打分，无阈值机械草案）')
      } else {
        pushGapDiagnoses(anchorCandidateId)
        addDiag(
          'CANDIDATE_ABSENT',
          `候选 ${anchorCandidateId} 不在运行结果（既未存活也未被排除）`,
          undefined,
          `candidateId=${anchorCandidateId}`,
        )
        addStep('核对候选/对象是否进入数据集；若数据完整仍缺，复核金标 candidateId 是否过时')
      }
      return finish()
    }

    const scoreRuleById = new Map(pkg.scoreRules.map((r) => [r.id, r]))
    const chainByRule = new Map(cand.evidenceChains.map((e) => [e.ruleId, e]))

    // 1) hitRuleIds
    if ('hitRuleIds' in expected) {
      const expHitsRaw = expected['hitRuleIds']
      if (!Array.isArray(expHitsRaw) || expHitsRaw.some((x) => typeof x !== 'string')) {
        addDiag('FIELD_MISMATCH', '金标 expected.hitRuleIds 非字符串数组', undefined, `got=${JSON.stringify(expHitsRaw)}`)
      } else {
        const expHits = expHitsRaw as string[]
        const actHits = cand.hitRuleIds
        const expSet = new Set(expHits)
        const actSet = new Set(actHits)

        // 期望命中但未命中
        for (const ruleId of [...expSet].sort()) {
          if (actSet.has(ruleId)) continue
          const rule = scoreRuleById.get(ruleId)
          if (rule === undefined) {
            addDiag(
              'RULE_NOT_IN_PACKAGE',
              `金标期望命中规则 ${ruleId} 不在当前包（${pkg.meta.name}@${pkg.meta.version}）打分规则中——先复核金标/包版本`,
              ruleId,
              `expectedHit=${ruleId}`,
            )
            continue
          }
          const pend = cand.pendingChecks.filter((p) => p.ruleId === ruleId)
          if (pend.length > 0) {
            const missing = [...new Set(pend.flatMap((p) => p.missing ?? []))]
            addDiag(
              'RULE_PENDING_MISSING_FEATURE',
              `规则 ${ruleId} 因缺失特征待核实（未硬判，不能靠调阈值修复）`,
              ruleId,
              `missing=${missing.join(',')}`,
            )
            addStep('补齐规则缺失特征后重跑')
            continue
          }
          const chain = chainByRule.get(ruleId)
          if (chain === undefined || !(rule.weight > 0) || !(chain.score > 0)) {
            addDiag(
              'RULE_SCORE_ZERO',
              `规则 ${ruleId} 在该候选上得分 0（无正分 evidenceChain）——阈值下调无法触发命中`,
              ruleId,
              `score=${chain?.score ?? 0} weight=${rule.weight}`,
            )
            addStep('核对规则表达式/特征值（得分为 0，阈值下调无法触发命中）')
            continue
          }
          const raw = chain.score / rule.weight
          const threshold = rule.threshold ?? 0
          if (raw >= threshold) {
            addDiag(
              'FIELD_MISMATCH',
              `规则 ${ruleId} 得分 raw=${shortNum(raw)} ≥ threshold=${shortNum(threshold)} 但未出现在 hitRuleIds（记录与规则配置不一致）`,
              ruleId,
              `raw=${shortNum(raw)} threshold=${shortNum(threshold)}`,
            )
            continue
          }
          const newThreshold = Math.floor(raw * 1e4) / 1e4
          addDiag(
            'RULE_BELOW_THRESHOLD',
            `期望命中未命中：规则 ${ruleId} raw=${shortNum(raw)} < threshold=${shortNum(threshold)}`,
            ruleId,
            `raw=${shortNum(raw)} threshold=${shortNum(threshold)} -> ${newThreshold}`,
          )
          const draft = thresholdDraft(
            rule,
            newThreshold,
            `RULE_BELOW_THRESHOLD ${rule.id}: score=${shortNum(chain.score)} weight=${rule.weight} raw=${shortNum(raw)} threshold=${threshold} -> ${newThreshold} (floor(raw*1e4)/1e4)`,
          )
          if (validateDraftItem(draft) === null) drafts.push(draft)
        }

        // 非期望命中
        for (const ruleId of [...actSet].sort()) {
          if (expSet.has(ruleId)) continue
          const rule = scoreRuleById.get(ruleId)
          if (rule === undefined) {
            addDiag(
              'RULE_NOT_IN_PACKAGE',
              `实际命中规则 ${ruleId} 不在当前包打分规则中（运行记录与包版本不一致？）——先复核金标/包版本`,
              ruleId,
              `actualHit=${ruleId}`,
            )
            continue
          }
          const chain = chainByRule.get(ruleId)
          if (chain === undefined || !(rule.weight > 0)) {
            addDiag(
              'FIELD_MISMATCH',
              `规则 ${ruleId} 命中但缺少可复算 evidenceChain/weight（无法推导阈值草案）`,
              ruleId,
              `score=${chain?.score ?? 0} weight=${rule.weight}`,
            )
            continue
          }
          // 对称守卫（与期望命中分支同口径）：非正分或 raw < threshold（记录与规则配置不一致）→ 仅诊断不出草案
          if (!(chain.score > 0)) {
            addDiag(
              'RULE_SCORE_ZERO',
              `规则 ${ruleId} 出现在 hitRuleIds 但 evidenceChain score=${chain.score} 非正（记录与规则配置不一致，不出阈值草案）`,
              ruleId,
              `score=${chain.score} weight=${rule.weight}`,
            )
            continue
          }
          const raw = chain.score / rule.weight
          const threshold = rule.threshold ?? 0
          if (raw <= 0 || raw < threshold) {
            addDiag(
              'FIELD_MISMATCH',
              `规则 ${ruleId} 出现在 hitRuleIds 但 raw=${shortNum(raw)} < threshold=${shortNum(threshold)}（记录与规则配置不一致，不出阈值草案）`,
              ruleId,
              `raw=${shortNum(raw)} threshold=${shortNum(threshold)}`,
            )
            continue
          }
          if (raw >= 1) {
            addDiag(
              'RULE_ALWAYS_HIT',
              `非期望命中且 raw=${shortNum(raw)} ≥ 1：规则恒命中，阈值无法排除（人工复核规则表达式或金标）`,
              ruleId,
              `raw=${shortNum(raw)} weight=${rule.weight} threshold=${shortNum(threshold)}`,
            )
            addStep('规则 raw≥1 恒命中，阈值无法排除：人工复核规则表达式或金标期望')
            continue
          }
          const newThreshold = round4(Math.min(1, raw + 1e-4))
          addDiag(
            'RULE_UNEXPECTED_HIT',
            `非期望命中：规则 ${ruleId} raw=${shortNum(raw)} ≥ threshold=${shortNum(threshold)}`,
            ruleId,
            `raw=${shortNum(raw)} threshold=${shortNum(threshold)} -> ${newThreshold}`,
          )
          const draft = thresholdDraft(
            rule,
            newThreshold,
            `RULE_UNEXPECTED_HIT ${rule.id}: score=${shortNum(chain.score)} weight=${rule.weight} raw=${shortNum(raw)} threshold=${threshold} -> ${newThreshold} (round4(min(1, raw+1e-4)))`,
          )
          if (validateDraftItem(draft) === null) drafts.push(draft)
        }

        // 集合一致但数组序不符（金标应按规则配置序）
        if (
          expSet.size === actSet.size
          && [...expSet].every((x) => actSet.has(x))
          && expHits.length === actHits.length
          && canonicalJson(expHits) !== canonicalJson(actHits)
        ) {
          addDiag(
            'HIT_RULE_ORDER_MISMATCH',
            '金标 hitRuleIds 与实跑集合一致但数组序不同（金标数组序须按规则配置序）',
            undefined,
            `expected=[${expHits.join(',')}] actual=[${actHits.join(',')}]`,
          )
        }
      }
    }

    // 2) riskScore / riskLevel / 其它字段
    if ('riskScore' in expected) {
      const expScore = expected['riskScore']
      if (typeof expScore !== 'number' || !Number.isFinite(expScore)) {
        addDiag('FIELD_MISMATCH', '金标 expected.riskScore 非有限数值', undefined, `got=${JSON.stringify(expScore)}`)
      } else if (cand.riskScore !== expScore) {
        addDiag(
          'RISK_SCORE_MISMATCH',
          `riskScore 不一致：金标 ${expScore}，实跑 ${cand.riskScore}`,
          undefined,
          `expected=${expScore} actual=${cand.riskScore}`,
        )
      }
    }
    if ('riskLevel' in expected) {
      const expLevel = expected['riskLevel']
      if (expLevel !== cand.riskLevel) {
        addDiag(
          'RISK_LEVEL_MISMATCH',
          `riskLevel 不一致：金标 ${String(expLevel)}，实跑 ${String(cand.riskLevel)}`,
          undefined,
          `expected=${String(expLevel)} actual=${String(cand.riskLevel)}`,
        )
      }
    }
    const handled = new Set(['hitRuleIds', 'riskScore', 'riskLevel'])
    for (const key of Object.keys(expected).sort()) {
      if (handled.has(key)) continue
      const expVal = expected[key]
      const actualObj = cand as unknown as Record<string, unknown>
      const actVal = key === 'candidateId' ? cand.candidateId : key === 'objectRef' ? cand.objectRef : actualObj[key]
      if (actVal === undefined || canonicalJson(actVal) !== canonicalJson(expVal)) {
        addDiag(
          'FIELD_MISMATCH',
          `字段 ${key} 不一致：金标 ${JSON.stringify(expVal)}，实跑 ${JSON.stringify(actVal)}`,
          undefined,
          `field=${key} expected=${JSON.stringify(expVal)} actual=${JSON.stringify(actVal)}`,
        )
      }
    }
    return finish()
  }

  // ── exists ───────────────────────────────────────────────────────────────
  if (golden.expectation === 'exists') {
    if (cand === undefined) {
      if (excluding !== undefined) {
        addDiag(
          'CANDIDATE_EXCLUDED',
          `候选 ${anchorCandidateId} 被排除规则 ${excluding.ruleId} 剔除（exists 期望出现）`,
          excluding.ruleId,
          `excludedBy=${excluding.ruleId}`,
        )
        addStep('核对排除规则是否误伤（排除段先于打分，无阈值机械草案）')
      } else {
        pushGapDiagnoses(anchorCandidateId)
        addDiag(
          'CANDIDATE_ABSENT',
          `候选 ${anchorCandidateId} 不在运行结果（exists 期望出现）`,
          undefined,
          `candidateId=${anchorCandidateId}`,
        )
        addStep('核对候选/对象是否进入数据集；若数据完整仍缺，复核金标 candidateId 是否过时')
      }
    } else {
      addDiag(
        'FIELD_MISMATCH',
        `exists 金标未满足，但候选 ${anchorCandidateId} 在运行结果中（observed 口径/过滤不一致，先复核金标与判定观察面）`,
        undefined,
        `candidateId=${anchorCandidateId}`,
      )
    }
    return finish()
  }

  // ── not_exists ───────────────────────────────────────────────────────────
  if (golden.expectation === 'not_exists') {
    if (cand !== undefined) {
      addDiag(
        'UNEXPECTED_CANDIDATE_SURVIVED',
        `候选 ${anchorCandidateId} 仍存活于候选列表（not_exists 期望被排除/不出现）`,
        undefined,
        `candidateId=${anchorCandidateId} riskScore=${cand.riskScore}`,
      )
      pushGapDiagnoses(anchorCandidateId)
      addStep('核对排除规则与候选标签/特征（未命中排除条件才存活，非阈值机械草案）')
    } else if (excluding !== undefined) {
      addDiag(
        'FIELD_MISMATCH',
        `候选 ${anchorCandidateId} 已被排除规则 ${excluding.ruleId} 排除，not_exists 本应满足（检查 observed 过滤/判定口径）`,
        excluding.ruleId,
        `excludedBy=${excluding.ruleId}`,
      )
    } else {
      addDiag(
        'FIELD_MISMATCH',
        `候选 ${anchorCandidateId} 未出现，not_exists 本应满足（检查 observed 过滤/判定口径）`,
        undefined,
        `candidateId=${anchorCandidateId}`,
      )
    }
    return finish()
  }

  // 未知期望（golden 形状校验应在读取/判定侧拦截；此处兜底只诊断）
  addDiag(
    'FIELD_MISMATCH',
    `未识别的金标 expectation: ${String(golden.expectation)}`,
    undefined,
    `expectation=${String(golden.expectation)}`,
  )
  return finish()
}
