/**
 * 业务复核决定公共校验（aml-review-workbench S2.3）——工具面与 UI wire 共用一套口径。
 *
 * 绑定 RunRecord 台账：runId 真实、snapshot/rule 指纹对齐、候选合法；
 * 复核人只信 businessPolicy 身份（fail-closed），不收调用方自报。
 *
 * 两条人审路径（不可互相替代）：
 * - **工具面** `record_review_decision`：humanApproved 意图声明 + 系统批准卡 + 本模块校验；
 * - **UI wire** `recordReviewDecision`：本人点击即人审事件 + 本模块校验（候选子集更严）；
 *   执行批准 / 提案 / 对账仍只走工具面批准卡。
 *
 * 调用顺序约定：先 {@link requireReviewerHostId}，再 {@link validateReviewDecision}——
 * 无身份不得靠 REVIEW_* 错误码探测 run 存在性/摘要。
 * @module @dsh-onto/runtime/review-decision
 */
import type { ExperienceNote, ExperienceOutcome, PackageWorkspace, RunRecord } from '@dsh-onto/core'
import {
  PackageStoreError,
  exportAuditPackage,
  experienceFromRun,
  loadExperienceNote,
  loadPackage,
  loadRunRecord,
  ruleBasisDigest,
  saveExperienceNote,
  signAuditPackage,
  type AuditPackageExport,
} from '@dsh-onto/core'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentToolError } from './agent-policy.js'
import { businessPolicy } from './business-policy.js'
import { actionStoreFor, type ActionProposal, type ReviewDecision, type StoredActionRecord } from './action-store.js'

/**
 * 运行规则面指纹（复核决定绑定用）：包身份 + 规则命中日志（ruleId/score 排序）——
 * 与 RunRecord 台账可核对，换规则后旧决定不得照常套用（ruleFingerprint 二选一口径之一）。
 * 实现下沉 core/runstore（审计包清单共用同一算法）；此处 re-export 保持既有导出面。
 */
export { ruleBasisDigest }

/** 边界归一：模型可能把 JSON 数组参数传成字符串——解析后按数组校验。 */
export function normalizeCandidateIds(raw: unknown): string[] {
  const parsed = typeof raw === 'string'
    ? (() => {
        try {
          return JSON.parse(raw) as unknown
        } catch {
          return raw
        }
      })()
    : raw
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((c) => typeof c === 'string')) {
    throw new AgentToolError('INVALID_ARGS', 'candidateIds 必须是非空字符串数组')
  }
  return parsed as string[]
}

export interface ReviewDecisionInput {
  runId: string
  candidateIds: unknown
  snapshotDigest: string
  ruleFingerprint: string
  decision: string
  reason?: string
}

export interface ValidatedReviewDecision {
  runRec: RunRecord
  candidateIds: string[]
  /** 三路径（OMF §6.5）：approved=通过 / rejected=驳回 / returned=退回打回修改（非终局否决）。 */
  decision: 'approved' | 'rejected' | 'returned'
  snapshotDigest: string
  ruleFingerprint: string
  reason?: string
}

/**
 * 可处置性判定（P0-2 单一口径，复核面与提案面共用）：
 * - `dataStatus === 'insufficient'` → 不可处置（依据不足待补数）；
 * - `contractStatus` 有值且非 `'conformant'`（= `'non-conformant'`）→ 不可处置（契约未通过）；
 * - `conditional`（探索条件性分数）仍可复核批准——限制落在提案面的分析模式/连接器性质门。
 * 返回阻塞原因（null = 可处置）；message 由调用方按面组装。
 */
export function disposalBlockReason(runRec: RunRecord): 'insufficient' | 'contract' | null {
  const dataStatus = runRec.result.dataStatus
  if (dataStatus === 'insufficient') return 'insufficient'
  const contractStatus = runRec.result.contractStatus
  if (typeof contractStatus === 'string' && contractStatus !== 'conformant') return 'contract'
  return null
}

/**
 * 快照摘要对齐（复核面与审批后再核共用，P0-3 复用不另写判据）：
 * 相等 / 等于 inputDigest / 8 位以上前缀匹配（兼容短摘要前缀）。
 */
export function snapshotDigestMatches(runRec: RunRecord, digest: string): boolean {
  return (
    digest === runRec.datasetDigest
    || (runRec.inputDigest !== undefined && digest === runRec.inputDigest)
    || (digest.length >= 8
      && (runRec.datasetDigest.startsWith(digest) || (runRec.inputDigest ?? '').startsWith(digest)))
  )
}

/** 规则指纹对齐（复核面与审批后再核共用）：包名@版本 或 运行规则基指纹。 */
export function ruleFingerprintMatches(runRec: RunRecord, fingerprint: string): boolean {
  return fingerprint === `${runRec.package.name}@${runRec.package.version}`
    || fingerprint === ruleBasisDigest(runRec)
}

/**
 * 提案/派发面的可处置 + 分析模式×连接器性质门（P0-2 提案面与 P0-3 审批后再核共用同源判据）：
 * - 可处置阻塞（insufficient / contract）→ 原样返回；
 * - `formal` 连接器仅限 `analysisMode==='formal'` 的运行（conditional 亦拒——条件性分数是探索产物）；
 * - 其余（simulated/dryrun；explore/缺记录只走非 formal）放行。
 */
export type ProposalGateBlock = 'insufficient' | 'contract' | 'mode-analysis' | 'mode-conditional'

export function proposalGateBlockReason(
  runRec: RunRecord,
  connectorKind: string | undefined,
): ProposalGateBlock | null {
  const disposal = disposalBlockReason(runRec)
  if (disposal !== null) return disposal
  const kind = connectorKind ?? 'dryrun'
  if (kind !== 'formal') return null
  if (runRec.analysisMode !== 'formal') return 'mode-analysis'
  if (runRec.result.dataStatus === 'conditional') return 'mode-conditional'
  return null
}

/**
 * 提案面可处置 + 分析模式/连接器性质门（P0-2）：工具面 `create_action_proposal` 与
 * wire `createActionProposal` 共用——一处改两面生效、报错同码同因。
 *
 * - 决定不可用（缺失/未获准）或运行不可处置（{@link disposalBlockReason}）或
 *   模式×性质不符（{@link proposalGateBlockReason}）→ `PROPOSAL_NOT_DISPOSABLE`（message 区分原因）；
 * - 链错误（runId 不符 / 候选越界）不在本门改判——回退 store 层既有
 *   `REVIEW_RUN_MISMATCH` / `REVIEW_CANDIDATE_NOT_ALLOWED`（错链码不漂移）；
 * - 模式门：`formal` 连接器仅限 `analysisMode==='formal'` 的运行（conditional 亦拒——
 *   条件性分数是探索产物）；`explore` 或缺记录（旧记录 fail-closed）只能绑
 *   `simulated`/`dryrun`；`formal` 运行绑 simulated/dryrun 不受限（单向收紧）。
 * 不产生外部效应（被拒时零提案写入）。
 */
export function assertProposalGate(
  root: string,
  input: { decisionId: string; runId: string; candidateId: string; connectorKind?: string },
): void {
  const store = actionStoreFor(root)
  const dec = store.getDecision(input.decisionId)
  if (dec === null || dec.decision !== 'approved') {
    throw new AgentToolError(
      'PROPOSAL_NOT_DISPOSABLE',
      `复核决定 ${input.decisionId} 不可用（${dec === null ? '缺失' : `状态 ${dec.decision}`}）——`
        + '仅获准（approved）的复核决定可立动作提案',
    )
  }
  // 链合法性交回 store（既有错链码不漂移）：runId 不符 / 候选越界由 createProposal 报既有码
  if (dec.runId !== input.runId || !dec.candidateIds.includes(input.candidateId)) return
  let runRec: RunRecord
  try {
    runRec = loadRunRecord(root, input.runId)
  } catch {
    throw new AgentToolError(
      'PROPOSAL_NOT_DISPOSABLE',
      `运行 ${input.runId} 台账缺失——无法核验可处置性与分析模式，fail-closed 拒绝立提案`,
    )
  }
  const reason = proposalGateBlockReason(runRec, input.connectorKind)
  if (reason === 'insufficient') {
    throw new AgentToolError(
      'PROPOSAL_NOT_DISPOSABLE',
      `运行 ${input.runId} 依据不足待补数（dataStatus=insufficient）——缺依据的运行不可立动作提案`,
    )
  }
  if (reason === 'contract') {
    throw new AgentToolError(
      'PROPOSAL_NOT_DISPOSABLE',
      `运行 ${input.runId} 契约未通过（contractStatus=${String(runRec.result.contractStatus)}）——契约未通过的运行不可立动作提案`,
    )
  }
  if (reason === 'mode-analysis') {
    throw new AgentToolError(
      'PROPOSAL_NOT_DISPOSABLE',
      `运行 ${input.runId} 分析模式为 ${runRec.analysisMode ?? '未记录（旧记录）'}——`
        + '正式（formal）连接器提案仅限 formal 分析运行；请改用 simulated/dryrun 连接器',
    )
  }
  if (reason === 'mode-conditional') {
    throw new AgentToolError(
      'PROPOSAL_NOT_DISPOSABLE',
      `运行 ${input.runId} 为条件性分数（dataStatus=conditional，探索产物）——仅允许 simulated/dryrun 连接器提案`,
    )
  }
}

/**
 * 复核决定入参校验（不落库）。
 * @param opts.requireCandidateSubset UI 直写更严：候选须在 RunRecord.result.candidates 内
 *   （工具面靠批准卡+人审，维持既有非空数组口径）。
 */
export function validateReviewDecision(
  root: string,
  input: ReviewDecisionInput,
  opts: { requireCandidateSubset?: boolean } = {},
): ValidatedReviewDecision {
  const candidateIds = normalizeCandidateIds(input.candidateIds)
  if (input.decision !== 'approved' && input.decision !== 'rejected' && input.decision !== 'returned') {
    throw new AgentToolError('INVALID_ARGS', 'decision 必须是 approved / rejected / returned')
  }
  // 退回必带修改意见（服务端同卡，不只 UI）：打回无意见不可复核——工具面/wire 同口径
  if (input.decision === 'returned' && (typeof input.reason !== 'string' || input.reason.trim() === '')) {
    throw new AgentToolError('INVALID_ARGS', '退回（returned）必带修改意见 reason——打回无意见不可复核')
  }
  // 与 RunRecord 台账核对（D 包防伪造）：自报不核对 = 不存在的 run 也能立决定、
  // 换数据/换规则后旧决定照常套用——runId 必须真实存在，snapshotDigest/ruleFingerprint
  // 必须与运行台账一致（不匹配拒绝，不落决定）。
  let runRec: RunRecord
  try {
    runRec = loadRunRecord(root, input.runId)
  } catch {
    throw new AgentToolError(
      'REVIEW_RUN_NOT_FOUND',
      `运行 ${input.runId} 不存在于 RunRecord 台账——复核决定须绑定真实运行，不得对自报 run 立决定`,
    )
  }
  const snapshotOk = snapshotDigestMatches(runRec, input.snapshotDigest)
  if (!snapshotOk) {
    throw new AgentToolError(
      'REVIEW_SNAPSHOT_MISMATCH',
      `snapshotDigest 与运行 ${input.runId} 的数据快照不符（datasetDigest ${runRec.datasetDigest.slice(0, 12)}…）——`
        + '换数据不可沿用自报摘要立决定',
    )
  }
  const ruleOk = ruleFingerprintMatches(runRec, input.ruleFingerprint)
  if (!ruleOk) {
    throw new AgentToolError(
      'REVIEW_RULE_MISMATCH',
      `ruleFingerprint 与运行 ${input.runId} 的规则面不符（期望 ${runRec.package.name}@${runRec.package.version} 或运行规则基指纹）——`
        + '换规则不可沿用自报指纹立决定',
    )
  }
  if (opts.requireCandidateSubset) {
    const known = new Set(runRec.result.candidates.map((c) => c.candidateId))
    const unknownIds = candidateIds.filter((id) => !known.has(id))
    if (unknownIds.length > 0) {
      throw new AgentToolError(
        'REVIEW_CANDIDATE_UNKNOWN',
        `候选 ${unknownIds.join('、')} 不在运行 ${input.runId} 的结果候选集中——UI 复核不得对未知候选立决定`,
      )
    }
  }
  // P0-2 动作可处置门（仅 approved）：缺依据（insufficient）/契约未通过（非 conformant）的运行
  // 不得批准处置——判定在规则引擎、认定在人工，但「不可处置」不因人审而变为可处置；
  // 驳回/退回不受限（打回补数是处置缺依据运行的正当路径）。工具面与 wire 共用本口径，一处改两面生效。
  if (input.decision === 'approved') {
    const disposal = disposalBlockReason(runRec)
    if (disposal !== null) {
      throw new AgentToolError(
        'REVIEW_NOT_DISPOSABLE',
        disposal === 'insufficient'
          ? `运行 ${input.runId} 依据不足待补数（dataStatus=insufficient）——缺依据的运行不可批准处置（可驳回/退回，补数后重跑再审）`
          : `运行 ${input.runId} 契约未通过（contractStatus=${String(runRec.result.contractStatus)}）——契约未通过的运行不可批准处置（可驳回/退回）`,
      )
    }
  }
  return {
    runRec,
    candidateIds,
    decision: input.decision,
    snapshotDigest: input.snapshotDigest,
    ruleFingerprint: input.ruleFingerprint,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  }
}

/** 复核人 = 宿主用户 id（可信身份；缺省 fail-closed）。格式与工具面一致 `host:${userId}`。 */
export function requireReviewerHostId(): string {
  const reviewerId = businessPolicy.resolveIdentity()?.userId
  if (typeof reviewerId !== 'string' || reviewerId === '') {
    throw new AgentToolError(
      'REVIEWER_UNCONFIRMED',
      '复核人身份不可确认（可信宿主/业务认证服务缺席）——复核决定须绑定宿主用户 id（fail-closed），'
        + '不以批准摘要/模型自称冒充复核人',
    )
  }
  return `host:${reviewerId}`
}

/**
 * 金标读取审计署名 = 宿主用户 id（可信身份；缺省 fail-closed——身份不来自调用方自报，
 * 认定在人工）。工具面（judge_golden）与 wire 面（judgeGolden）同源共用：审计署名不得
 * 自称 agent/llm、不得冒名他人——与 {@link requireReviewerHostId} 同族防线。
 */
export function requireAuditHostId(): string {
  const userId = businessPolicy.resolveIdentity()?.userId
  if (typeof userId !== 'string' || userId === '') {
    throw new AgentToolError(
      'AUDITOR_UNCONFIRMED',
      '读取审计署名不可确认（可信宿主/业务认证服务缺席）——金标读取审计须绑定宿主用户 id（fail-closed），不收自称署名',
    )
  }
  return `host:${userId}`
}

/**
 * 校验通过后落库（唯一 createDecision 入口；调用方已负责身份，工具面另过批准卡）。
 */
export function persistReviewDecision(
  root: string,
  validated: ValidatedReviewDecision,
  reviewer: string,
): ReviewDecision {
  return actionStoreFor(root).createDecision({
    runId: validated.runRec.runId,
    candidateIds: validated.candidateIds,
    snapshotDigest: validated.snapshotDigest,
    ruleFingerprint: validated.ruleFingerprint,
    reviewer,
    decision: validated.decision,
    ...(validated.reason !== undefined ? { reason: validated.reason } : {}),
  })
}

/** 认定→经验卡桥接回执（反馈闭环②断链 A）：成功或显式 skipped（不回滚决定）。 */
export type ExperienceBridgeResult =
  | { runId: string; outcome: ExperienceOutcome; created: boolean }
  | { skipped: string }

/**
 * 认定→经验卡桥接（断链 A）：缺卡补建（S5.4.2 映射），认定回执追加进 outcomeReason。
 * 工具面 record_review_decision 与 UI wire recordReviewDecision 共用同一口径——
 * 任一路径落决定都补建/更新经验卡，回填面看到认定摘要而非仅运行初稿。
 * 学习层不否决人审：桥接失败不回滚已落决定，回执显式 skipped（不静默吞）。
 */
export function bridgeExperienceFromDecision(
  ws: PackageWorkspace,
  rec: RunRecord,
  dec: ReviewDecision,
): ExperienceBridgeResult {
  try {
    let note: ExperienceNote | null = null
    try {
      note = loadExperienceNote(ws.root, rec.runId)
    } catch (e) {
      if (e instanceof PackageStoreError && e.code === 'NOT_FOUND') note = null
      else throw e
    }
    const created = note === null
    if (note === null) {
      const pkg = loadPackage(ws.versionDir(rec.package.name, rec.package.version))
      note = experienceFromRun(rec, pkg)
    }
    const stamp = `复核决定 ${dec.decision}（${dec.decisionId}）${dec.reason !== undefined ? `: ${dec.reason}` : ''}`
    note.outcomeReason =
      note.outcomeReason !== undefined && note.outcomeReason !== ''
        ? `${note.outcomeReason}；${stamp}`
        : stamp
    // 补建/桥接同口径：人审认定即定性留痕（reviewedBy=决定复核人，宿主可信身份）
    note.reviewedBy = dec.reviewer
    note.savedAt = new Date().toISOString()
    saveExperienceNote(ws.root, note)
    return { runId: note.runId, outcome: note.outcome, created }
  } catch (e) {
    return { skipped: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 审计包导出编排（audit-package P1a）：治理链（decision→proposal→action）+
 * core `exportAuditPackage` 一次写出。工具面 export_audit 与 wire exportAudit
 * 同调本函数——两个出口交付物逐字段同构。
 */
export interface RunAuditExport extends AuditPackageExport {
  /** P1b：本包是否带平台签名（env 配置齐且签名成功）。 */
  signed: boolean
  signatureLocator?: string
}

export function exportRunAuditPackage(
  wsRoot: string,
  runId: string,
): RunAuditExport {
  const store = actionStoreFor(wsRoot)
  const decisions = store.listDecisions(runId)
  const decisionIds = new Set(decisions.map((d) => d.decisionId))
  const proposals = store.listProposals().filter((p) => decisionIds.has(p.decisionId))
  const proposalIds = new Set(proposals.map((p) => p.proposalId))
  const actions = store.listActions().filter(
    (a) => (a.decisionId !== undefined && decisionIds.has(a.decisionId))
      || (a.proposalId !== undefined && proposalIds.has(a.proposalId)),
  )
  const out = exportAuditPackage(wsRoot, runId, {
    chain: { decisions, proposals, actions } satisfies {
      decisions: ReviewDecision[]
      proposals: ActionProposal[]
      actions: StoredActionRecord[]
    },
  })
  // P1b 部署配置签名（凭证只来自部署 env，不落盘不进包）：配置齐 → overlay 签名；
  // 半配置（只给其一）→ fail-loud，不静默降级为未签（评审 gap-2）
  const keyFile = process.env.DSH_ONTO_SIGN_KEY_FILE
  const keyId = process.env.DSH_ONTO_SIGN_KEY_ID
  const hasFile = keyFile !== undefined && keyFile !== ''
  const hasId = keyId !== undefined && keyId !== ''
  if (hasFile !== hasId) {
    throw new AgentToolError(
      'INVALID_ARGS',
      '签名配置不完整：DSH_ONTO_SIGN_KEY_FILE 与 DSH_ONTO_SIGN_KEY_ID 须同配（半配置不静默降级为未签）',
    )
  }
  if (hasFile && hasId) {
    const privateKeyPem = readFileSync(keyFile as string, 'utf8')
    const signed = signAuditPackage(join(wsRoot, 'runs', 'exports'), runId, { privateKeyPem, keyId: keyId as string })
    return {
      ...out,
      manifest: signed.manifest,
      signed: true,
      signatureLocator: `runs/exports/${signed.signatureLocatorName}`,
    }
  }
  return { ...out, signed: false }
}