import { h, useState, useEffect, setReact } from './react'
import type { ReactNode, Ctx, PluginModule } from './types'
import { zh, en } from './locale'
import {
  Button, Tag, Table, Stat, Input, Field, Checkbox, InlineAlert, ErrorBanner, OkBanner, EmptyState,
} from './ui'
import { installT } from './ui/i18n'
import { CSS } from './styles'

const NS = 'dsh-aml.governance'
const PANEL_ID = 'dsh-aml-governance'

function unwrap<T>(result: unknown): T {
  if (result && typeof result === 'object' && 'ok' in (result as Record<string, unknown>)) {
    const r = result as {
      ok: boolean
      value?: T
      error?: { message: string; code?: string; details?: { origCode?: string } }
    }
    if (r.ok) return r.value as T
    const code = r.error?.details?.origCode ?? r.error?.code
    const msg = r.error?.message ?? 'remote error'
    throw new Error(code ? `${code}: ${msg}` : msg)
  }
  return result as T
}

/** 远程/本地错误 → 机器码 + 可读 message（S2.3 失败展示口径）。 */
function errText(e: unknown): string {
  if (e && typeof e === 'object') {
    const anyE = e as { code?: string; details?: { origCode?: string }; message?: string }
    const code = anyE.details?.origCode ?? anyE.code
    const msg = anyE.message ?? String(e)
    // unwrap 已拼过 code 时避免双前缀
    if (code && !msg.startsWith(code)) return `${code}: ${msg}`
    return msg
  }
  return String(e)
}

function statusTone(status: string): 'ok' | 'warn' | 'err' | undefined {
  if (status === 'succeeded' || status === 'approved' || status === 'consumed' || status === 'passed') return 'ok'
  if (status === 'executing' || status === 'pending' || status === 'dispatched' || status === 'unknown') return 'warn'
  if (status === 'failed' || status === 'rejected' || status === 'canceled') return 'err'
  return undefined
}

function reviewTone(status: string): 'ok' | 'warn' | 'err' | undefined {
  if (status === 'approved') return 'ok'
  if (status === 'pending' || status === 'returned') return 'warn'
  if (status === 'rejected') return 'err'
  return undefined
}

/* ── 六证据态标签（吸收清单 P2）：证据链行/叙述行前缀显式，缺标不冒充 ── */

/** 证据态值 → locale 键；词表单点在 core EvidenceState（观测/计算/建模/预测/建议/承诺）。 */
const EVIDENCE_STATE_KEY: Record<string, string> = {
  observed: 'evObserved',
  computed: 'evComputed',
  modeled: 'evModeled',
  predicted: 'evPredicted',
  recommended: 'evRecommended',
  committed: 'evCommitted',
}

/** 证据态前缀标签：缺失（旧记录）/null=缺省 → [未标注] 显式；未知态如实回显词面，不装懂。 */
function evidenceStateTag(t: (k: string) => string, state: string | null | undefined): string {
  if (state === undefined || state === null || state === '') return `[${t('evUnmarked')}]`
  const key = EVIDENCE_STATE_KEY[state]
  return key === undefined ? `[${state}]` : `[${t(key)}]`
}

/* ── 认证状态条（P0-3 元素认证上墙）：wire certificationSummary 单点口径，宽松形状 ── */

interface CertSummary {
  status: string
  certified: number
  total: number
  elements: Array<{ id: string; status: string; by?: string; at?: string }>
}

type ReviewStatus = 'pending' | 'approved' | 'rejected' | 'returned'

interface LatestDecision {
  decisionId: string
  decision: 'approved' | 'rejected' | 'returned'
  createdAt: string
  reason?: string
  candidateIds: string[]
}

interface RunRow {
  runId: string
  scenarioId: string
  package: { name: string; version: string }
  datasetDigest: string
  auditPassed: boolean
  savedAt: string
  reviewStatus: ReviewStatus
  latestDecision?: LatestDecision
}

interface EvidenceEntry {
  ruleId: string
  score: number
  evidence: string
  evidenceState?: string
}

interface PendingCheck {
  ruleId?: string
  missing?: string[]
  note: string
}

interface CandidateDetail {
  candidateId: string
  objectRef: string
  riskScore: number
  riskLevel?: string
  hitRuleIds: string[]
  evidenceChains: EvidenceEntry[]
  narrative: string[]
  /** 六证据态（与 narrative 同序同长）：旧记录缺此键 → 行前缀显式 [未标注]。 */
  narrativeStates?: string[]
  pendingChecks: PendingCheck[]
  pendingVerification: boolean
}

interface RunDetail {
  record: {
    runId: string
    package: { name: string; version: string }
    scenarioId: string
    datasetDigest: string
    savedAt: string
    result: {
      candidates: CandidateDetail[]
      ruleHitLog: Array<{ ruleId: string; candidateId: string; score: number; ts: string }>
      reviewGate: { threshold: number; required: boolean; requireReviewFor: string[] }
      audit: {
        checks: Array<{ check: string; closed: boolean; detail: string }>
        forbiddenPhraseHits: Array<{ phrase: string; where: string }>
        passed: boolean
      }
      humanReviewRequired: true
      /** P0-2 可处置门判据（服务端 validateReviewDecision 同源；缺省未判定按可处置，服务端仍权威校验）。 */
      dataStatus?: string
      contractStatus?: string
    }
  }
}

interface ChainData {
  decisions: Array<{
    decisionId: string
    candidateIds: string[]
    reviewer: string
    decision: string
    reason?: string
    snapshotDigest: string
    ruleFingerprint: string
    createdAt?: string
  }>
  proposals: Array<{
    proposalId: string
    decisionId: string
    candidateId: string
    behaviorId: string
    objectRef: string
    operationId: string
    status: string
  }>
  actions: Array<{
    actionId: string
    decisionId?: string
    proposalId?: string
    behaviorId: string
    objectRef: string
    status: string
    phase?: string
    approvalDigest: string
    externalRef?: string
  }>
}

function isReconcilePending(a: ChainData['actions'][number]): boolean {
  return a.status === 'unknown' || a.status === 'dispatched' || a.phase === 'dispatched'
}

function GovernancePanel(props: { t: (k: string) => string; ctx: Ctx }) {
  const { t, ctx } = props
  const api = ctx.remote['ontoRuntime']
  const [runs, setRuns] = useState<RunRow[]>([])
  const [filter, setFilter] = useState<'all' | ReviewStatus>('all')
  const [detail, setDetail] = useState<RunDetail | null>(null)
  const [detailRunId, setDetailRunId] = useState('')
  const [chain, setChain] = useState<ChainData | null>(null)
  const [chainRunId, setChainRunId] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [okMsg, setOkMsg] = useState('')
  // 详情区当前候选
  const [selectedCandidate, setSelectedCandidate] = useState('')
  // 复核表单
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [decision, setDecision] = useState<'approved' | 'rejected' | 'returned'>('approved')
  const [reason, setReason] = useState('')
  // 认证状态条（P0-3 元素认证上墙）：certificationSummary 单点口径（服务端已按调用方身份裁剪可见面）
  const [cert, setCert] = useState<CertSummary | null>(null)

  const loadRuns = () => {
    if (!api) return
    void (async () => {
      setError('')
      setBusy('runs')
      try {
        // 复核待办走 listReviewQueue（fail-loud）；listRuns 仅供无台账依赖的历史消费方
        const out = unwrap<{ runs: RunRow[] }>(await api.listReviewQueue())
        setRuns(out.runs ?? [])
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  useEffect(() => {
    loadRuns()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 认证状态条（元素认证上墙）：guarded 取数——ontoModel 命名空间缺席/旧包无认证面 → 整条静默不渲染，不报错；
  // aml 无固定包常量，包名/版本取当前打开 run 的本体（结构适配）
  const certPkg = detail?.record.package
  useEffect(() => {
    const modelApi = ctx.remote['ontoModel']
    const fn = modelApi?.certificationSummary
    if (typeof fn !== 'function' || certPkg === undefined) {
      setCert(null)
      return
    }
    let alive = true
    void (async () => {
      try {
        const out = unwrap<CertSummary>(await fn({ name: certPkg.name, version: certPkg.version }))
        if (alive) setCert(out)
      } catch {
        if (alive) setCert(null)
      }
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [certPkg?.name, certPkg?.version])

  if (!api) {
    return h('div', { className: 'ow-wrap' }, h(ErrorBanner, { text: 'remote.ontoRuntime missing' }))
  }

  const openRun = (runId: string) => {
    void (async () => {
      setError('')
      setOkMsg('')
      setBusy('detail')
      // 原子切换：先清空 detail/chain，避免半成功时出现「新 run 证据 + 旧 run 治理链」
      setDetail(null)
      setDetailRunId('')
      setChain(null)
      setChainRunId('')
      setSelectedIds([])
      setSelectedCandidate('')
      setDecision('approved')
      setReason('')
      try {
        const [detailOut, chainOut] = await Promise.all([
          Promise.resolve(api.showRun({ runId })).then((v) => unwrap<RunDetail>(v)),
          Promise.resolve(api.reviewChain({ runId })).then((v) => unwrap<ChainData>(v)),
        ])
        setDetail(detailOut)
        setDetailRunId(runId)
        setChain(chainOut)
        setChainRunId(runId)
        const cands = detailOut.record?.result?.candidates ?? []
        // 不默认全选：批准须显式勾选候选，防一键批量误批
        setSelectedIds([])
        setSelectedCandidate(cands[0]?.candidateId ?? '')
        setDecision('approved')
        setReason('')
      } catch (e) {
        setDetail(null)
        setDetailRunId('')
        setChain(null)
        setChainRunId('')
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  // 批准/退回须填理由（退回必带修改意见）；拒绝可选
  const reasonRequired = decision !== 'rejected'
  const reasonOk = !reasonRequired || reason.trim() !== ''
  // P0-2 动作可处置门（与服务端 validateReviewDecision 同判据）：不可处置运行的「批准」
  // 禁用并如实显示原因（不吞原因、不伪造可处置；驳回/退回不受限）——服务端仍是权威校验
  const runResult = detail?.record?.result
  const disposeBlock: 'insufficient' | 'contract' | null =
    runResult?.dataStatus === 'insufficient'
      ? 'insufficient'
      : typeof runResult?.contractStatus === 'string' && runResult.contractStatus !== 'conformant'
        ? 'contract'
        : null
  const approvedBlocked = decision === 'approved' && disposeBlock !== null
  const canSubmit = !busy && selectedIds.length > 0 && reasonOk && !approvedBlocked

  const submitReview = () => {
    if (!detail || !canSubmit) return
    void (async () => {
      setError('')
      setOkMsg('')
      setBusy('review')
      try {
        const rec = detail.record
        const out = unwrap<{ decisionId: string; decision: string }>(
          await api.recordReviewDecision({
            runId: rec.runId,
            candidateIds: selectedIds,
            snapshotDigest: rec.datasetDigest,
            ruleFingerprint: `${rec.package.name}@${rec.package.version}`,
            decision,
            ...(reason.trim() !== '' ? { reason: reason.trim() } : {}),
          }),
        )
        setOkMsg(`${t('reviewSubmitted')}: ${out.decisionId} (${out.decision})`)
        loadRuns()
        const chainOut = unwrap<ChainData>(await api.reviewChain({ runId: rec.runId }))
        setChain(chainOut)
        setChainRunId(rec.runId)
      } catch (e) {
        // P0-2 拒绝码上墙（双语）：REVIEW_NOT_DISPOSABLE 如实呈现；其余回退原文（不吞原因）
        const emsg = e instanceof Error ? e.message : String(e)
        setError(emsg.includes('REVIEW_NOT_DISPOSABLE') ? t('errReviewNotDisposable') : errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  const filtered = runs.filter((r) => filter === 'all' || r.reviewStatus === filter)

  const listView = (): ReactNode[] => {
    const counts = {
      all: runs.length,
      pending: runs.filter((r) => r.reviewStatus === 'pending').length,
      approved: runs.filter((r) => r.reviewStatus === 'approved').length,
      rejected: runs.filter((r) => r.reviewStatus === 'rejected').length,
      returned: runs.filter((r) => r.reviewStatus === 'returned').length,
    }
    const shown = filtered.slice(0, 40)
    return [
      h(
        'div',
        { key: 'bar', className: 'ow-row' },
        h(Button, { type: 'button', kind: 'ghost', disabled: !!busy, onClick: () => loadRuns() }, t('refresh')),
        h(Stat, {}, `${t('runs')}: ${runs.length}`),
        h('span', { className: 'ow-label' }, `${t('filter')}:`),
        ...(
          [
            ['all', t('filterAll')],
            ['pending', t('filterPending')],
            ['approved', t('filterApproved')],
            ['rejected', t('filterRejected')],
            ['returned', t('filterReturned')],
          ] as Array<['all' | ReviewStatus, string]>
        ).map(([key, label]) =>
          h(
            Button,
            {
              key,
              type: 'button',
              kind: filter === key ? 'primary' : 'ghost',
              'aria-pressed': filter === key,
              onClick: () => setFilter(key),
            },
            `${label} (${counts[key]})`,
          ),
        ),
      ),
      shown.length > 0
        ? h(Table, {
            key: 'tbl',
            columns: [
              { key: 'runId', label: t('runId'), className: 'ow-mono', renderer: (_, i) => shown[i].runId },
              { key: 'scenario', label: t('scenario'), className: 'ow-mono', renderer: (_, i) => shown[i].scenarioId },
              {
                key: 'package',
                label: t('package'),
                className: 'ow-mono',
                renderer: (_, i) => `${shown[i].package.name}@${shown[i].package.version}`,
              },
              {
                key: 'reviewStatus',
                label: t('reviewStatus'),
                renderer: (_, i) => [
                  h(Tag, { key: 'tag', text: t(shown[i].reviewStatus), tone: reviewTone(shown[i].reviewStatus) }),
                  shown[i].latestDecision?.reason
                    ? h('div', { key: 'reason', className: 'ow-note' }, shown[i].latestDecision.reason)
                    : null,
                ],
              },
              {
                key: 'audit',
                label: t('audit'),
                renderer: (_, i) => h(Tag, {
                  text: shown[i].auditPassed ? 'passed' : 'failed',
                  tone: shown[i].auditPassed ? 'ok' : 'err',
                }),
              },
              {
                key: 'savedAt',
                label: t('savedAt'),
                className: 'ow-mono',
                renderer: (_, i) => shown[i].savedAt.slice(0, 19).replace('T', ' '),
              },
              {
                key: 'open',
                label: '',
                renderer: (_, i) => h(Button, {
                  type: 'button',
                  kind: detailRunId === shown[i].runId ? 'primary' : 'ghost',
                  disabled: !!busy,
                  onClick: () => openRun(shown[i].runId),
                }, t('openDetail')),
              },
            ],
            rows: shown.map((r) => ({ ...r })),
            rowKey: (_, i) => shown[i].runId,
          })
        : h(EmptyState, { key: 'empty', text: t('empty') }),
    ]
  }

  // 认证状态条（模型展示面板头部，aml 结构适配）：rollup 徽章 + 可见元素逐条三态（stale 带原认证人）
  const certView = (): ReactNode => {
    if (!cert) return null
    const rollupKey = cert.status === 'certified' ? 'certCertified' : cert.status === 'partial' ? 'certPartial' : 'certPending'
    const rollupTone: 'ok' | 'warn' | undefined =
      cert.status === 'certified' ? 'ok' : cert.status === 'partial' ? 'warn' : undefined
    return h(
      'div',
      { key: 'cert', 'data-e2e': 'cert-bar', className: 'ow-row' },
      h('span', { className: 'ow-label' }, `${t('certTitle')}:`),
      h(Tag, { text: `${t(rollupKey)} ${cert.certified}/${cert.total}`, tone: rollupTone }),
      ...cert.elements.map((el) =>
        el.status === 'certified'
          ? h(Tag, { key: el.id, text: `✓ ${el.id} · ${t('certBy')} ${el.by ?? '—'}`, tone: 'ok' })
          : el.status === 'stale'
            ? h(Tag, { key: el.id, text: `${el.id} · ${t('certStale')}·${el.by ?? '—'}`, tone: 'warn' })
            : h(Tag, { key: el.id, text: `${el.id} · ${t('certPending')}` }),
      ),
    )
  }

  const evidenceView = (): ReactNode[] => {
    if (!detail) return [h('p', { key: 'ne', className: 'ow-note' }, t('noDetail'))]
    const rec = detail.record
    const res = rec.result
    const cands = res.candidates ?? []
    const hitRows = res.ruleHitLog ?? []
    const nodes: ReactNode[] = [
      h('h3', { key: 'et', className: 'ow-h2' }, t('evidence')),
      h('p', { key: 'er', className: 'ow-note ow-mono' }, rec.runId),
      h(
        'div',
        { key: 'meta', className: 'ow-note' },
        `${t('scenario')}: ${rec.scenarioId} · ${t('package')}: ${rec.package.name}@${rec.package.version} · `,
        `${t('datasetDigest')}: ${rec.datasetDigest.slice(0, 12)} · `,
        `${t('threshold')}: ${res.reviewGate?.threshold ?? '—'} · `,
        `${t('savedAt')}: ${rec.savedAt.slice(0, 19).replace('T', ' ')} · `,
        `${t('audit')}: `,
        h(Tag, { text: res.audit?.passed ? 'passed' : 'failed', tone: res.audit?.passed ? 'ok' : 'err' }),
      ),
      certView(),
    ]
    if (cands.length === 0) {
      nodes.push(h('p', { key: 'nc', className: 'ow-note' }, t('evidenceEmpty')))
      return nodes
    }
    const current =
      cands.find((c) => c.candidateId === selectedCandidate) ?? cands[0]
    nodes.push(
      h(
        'div',
        { key: 'sel', className: 'ow-row' },
        h('span', { className: 'ow-label' }, `${t('candidates')}:`),
        ...cands.map((c) =>
          h(
            Button,
            {
              key: c.candidateId,
              type: 'button',
              kind: current && c.candidateId === current.candidateId ? 'primary' : 'ghost',
              'aria-pressed': !!(current && c.candidateId === current.candidateId),
              onClick: () => setSelectedCandidate(c.candidateId),
            },
            c.candidateId,
          ),
        ),
      ),
    )
    if (current) {
      const warn = current.pendingVerification || (current.pendingChecks?.length ?? 0) > 0
      nodes.push(
        h(
          'div',
          { key: 'cmeta', className: 'ow-note' },
          `${t('objectRef')}: ${current.objectRef} · `,
          `${t('riskScore')}: ${current.riskScore}`,
          current.riskLevel ? ` · ${t('riskLevel')}: ${current.riskLevel}` : '',
          ` · ${t('hitRules')}: ${current.hitRuleIds.join(', ') || '—'}`,
        ),
      )
      if (warn) {
        nodes.push(
          h(
            InlineAlert,
            { key: 'warn', tone: 'warn' },
            `${t('pendingVerification')}${current.pendingVerification ? ' ✓' : ''}`,
          ),
        )
      }
      nodes.push(h('h4', { key: 'ech', className: 'ow-h2' }, t('evidenceChain')))
      nodes.push(
        current.evidenceChains?.length
          ? h(
              'ul',
              { key: 'ecl' },
              ...current.evidenceChains.map((e, i) =>
                h(
                  'li',
                  { key: `${e.ruleId}-${i}` },
                  // 六证据态标签前缀（缺标显式 [未标注]，不裸显冒充）
                  h('span', { className: 'ow-mono' }, `${evidenceStateTag(t, e.evidenceState)} `),
                  h('span', { className: 'ow-mono' }, `[${e.ruleId} score=${e.score.toFixed(3)}] `),
                  e.evidence,
                ),
              ),
            )
          : h('p', { key: 'ece', className: 'ow-note' }, t('evidenceEmpty')),
      )
      nodes.push(h('h4', { key: 'pch', className: 'ow-h2' }, t('pendingChecks')))
      nodes.push(
        current.pendingChecks?.length
          ? h(
              'ul',
              { key: 'pcl' },
              ...current.pendingChecks.map((p, i) =>
                h(
                  'li',
                  { key: i },
                  p.ruleId ? h('span', { className: 'ow-mono' }, `[${p.ruleId}] `) : null,
                  p.missing?.length ? h('span', { className: 'ow-mono' }, `missing=${p.missing.join(',')} `) : null,
                  p.note,
                ),
              ),
            )
          : h('p', { key: 'pce', className: 'ow-note' }, t('pendingChecksEmpty')),
      )
      if (current.narrative?.length) {
        nodes.push(h('h4', { key: 'nch', className: 'ow-h2' }, t('narrative')))
        nodes.push(
          // 叙述行同口径前缀六证据态标签（narrativeStates 同序同长；缺失显式 [未标注]）
          h(
            'ul',
            { key: 'ncl' },
            ...current.narrative.map((n, i) =>
              h(
                'li',
                { key: i },
                h('span', { className: 'ow-mono' }, `${evidenceStateTag(t, current.narrativeStates?.[i])} `),
                n,
              ),
            ),
          ),
        )
      }
    }
    nodes.push(h('h4', { key: 'rhl', className: 'ow-h2' }, t('ruleHitLog')))
    nodes.push(
      hitRows.length
        ? h(Table, {
            key: 'rhlt',
            columns: [
              { key: 'ruleId', label: 'ruleId', className: 'ow-mono', renderer: (_, i) => hitRows[i].ruleId },
              { key: 'candidateId', label: 'candidateId', className: 'ow-mono', renderer: (_, i) => hitRows[i].candidateId },
              { key: 'riskScore', label: t('riskScore'), renderer: (_, i) => String(hitRows[i].score) },
              {
                key: 'ts',
                label: 'ts',
                className: 'ow-mono',
                renderer: (_, i) => hitRows[i].ts.slice(0, 19).replace('T', ' '),
              },
            ],
            rows: hitRows.map((r) => ({ ...r })),
            rowKey: (_, i) => String(i),
          })
        : h('p', { key: 'rhle', className: 'ow-note' }, t('evidenceEmpty')),
    )
    nodes.push(h('h4', { key: 'ach', className: 'ow-h2' }, t('auditChecks')))
    nodes.push(
      (res.audit?.checks ?? []).length
        ? h(
            'ul',
            { key: 'acl' },
            ...(res.audit.checks ?? []).map((c, i) =>
              h(
                'li',
                { key: i },
                h(Tag, { text: c.closed ? 'closed' : 'open', tone: c.closed ? 'ok' : 'warn' }),
                ' ',
                h('span', { className: 'ow-mono' }, `${c.check}: `),
                c.detail,
              ),
            ),
          )
        : h('p', { key: 'ace', className: 'ow-note' }, t('evidenceEmpty')),
    )
    nodes.push(
      h(
        'p',
        { key: 'fph', className: 'ow-note' },
        `${t('forbiddenHits')}: ${(res.audit?.forbiddenPhraseHits ?? []).length}`,
      ),
    )
    return nodes
  }

  // 候选选择：openRun 重置为空集（不默认全选）；批准须显式勾选 + 理由
  const reviewFormView = (): ReactNode[] => {
    if (!detail) return []
    const cands = detail.record.result.candidates ?? []
    if (cands.length === 0) return []
    return [
      h('h4', { key: 'rfh', className: 'ow-h2' }, t('reviewForm')),
      h('p', { key: 'rfn', className: 'ow-note' }, t('reviewOnlyNote')),
      h(
        'div',
        { key: 'rfsel', className: 'ow-row' },
        h('span', { className: 'ow-label' }, `${t('selectCandidates')}:`),
        ...cands.map((c) => {
          const on = selectedIds.includes(c.candidateId)
          return h(
            'label',
            { key: c.candidateId, className: 'ow-row' },
            h(Checkbox, {
              checked: on,
              onChange: () => {
                setSelectedIds((prev) =>
                  on ? prev.filter((x) => x !== c.candidateId) : [...prev, c.candidateId])
              },
            }),
            h('span', { className: 'ow-mono' }, c.candidateId),
          )
        }),
      ),
      h(
        'div',
        { key: 'rfdec', className: 'ow-row' },
        h('span', { className: 'ow-label' }, `${t('decision')}:`),
        h(
          Button,
          {
            type: 'button',
            kind: decision === 'approved' ? 'primary' : 'ghost',
            'aria-pressed': decision === 'approved',
            onClick: () => setDecision('approved'),
          },
          t('decisionApprove'),
        ),
        h(
          Button,
          {
            type: 'button',
            kind: decision === 'rejected' ? 'danger' : 'ghost',
            'aria-pressed': decision === 'rejected',
            onClick: () => setDecision('rejected'),
          },
          t('decisionReject'),
        ),
        h(
          Button,
          {
            type: 'button',
            // 三路径（OMF §6.5）：通过/驳回/退回——退回=打回修改（非终局否决），必带修改意见
            kind: decision === 'returned' ? 'primary' : 'ghost',
            'aria-pressed': decision === 'returned',
            onClick: () => setDecision('returned'),
          },
          t('decisionReturn'),
        ),
      ),
      h(
        Field,
        { key: 'rfreason', label: reasonRequired ? t('reasonRequired') : t('reasonLabel') },
        h(Input, {
          type: 'text',
          value: reason,
          style: { flex: '1', minWidth: '160px' },
          onInput: (e: { target: { value: string } }) => setReason(e.target.value),
        }),
      ),
      h(
        'div',
        { key: 'rfsubmit', className: 'ow-row' },
        h(
          Button,
          {
            type: 'button',
            kind: 'primary',
            disabled: !canSubmit,
            onClick: () => submitReview(),
          },
          t('submitReview'),
        ),
        !reasonOk && selectedIds.length > 0
          ? h('span', { className: 'ow-note' }, t('reasonRequired'))
          : null,
        approvedBlocked
          ? h('span', { className: 'ow-note' },
            disposeBlock === 'insufficient' ? t('reviewNoteInsufficient') : t('reviewNoteContract'))
          : null,
      ),
    ]
  }

  const chainView = (): ReactNode[] => {
    if (!chain) return []
    const empty = chain.decisions.length === 0 && chain.proposals.length === 0 && chain.actions.length === 0
    const reconcileActions = chain.actions.filter(isReconcilePending)
    return [
      h('h3', { key: 'ct', className: 'ow-h2' }, t('chain')),
      h('p', { key: 'cr', className: 'ow-note ow-mono' }, chainRunId),
      reconcileActions.length > 0
        ? h(
            InlineAlert,
            { key: 'rq', tone: 'warn' },
            `${t('pendingReconcile')}: ${reconcileActions.map((a) => a.actionId).join(', ')} — ${t('noRetry')}`,
          )
        : null,
      empty ? h('p', { key: 'ce', className: 'ow-note' }, t('chainEmpty')) : null,
      chain.decisions.length > 0
        ? h(Table, {
            key: 'dt',
            columns: [
              {
                key: 'decision',
                label: t('decision'),
                renderer: (_, i) => h(Tag, { text: chain.decisions[i].decision, tone: statusTone(chain.decisions[i].decision) }),
              },
              {
                key: 'decisionId',
                label: t('decisionId'),
                className: 'ow-mono',
                renderer: (_, i) => chain.decisions[i].decisionId,
              },
              { key: 'reason', label: t('reason'), renderer: (_, i) => chain.decisions[i].reason ?? '—' },
              {
                key: 'candidates',
                label: t('candidates'),
                className: 'ow-mono',
                renderer: (_, i) => chain.decisions[i].candidateIds.join(', '),
              },
              {
                key: 'reviewer',
                label: t('reviewer'),
                className: 'ow-mono',
                renderer: (_, i) => chain.decisions[i].reviewer,
              },
              {
                key: 'snapshot',
                label: t('snapshot'),
                className: 'ow-mono',
                renderer: (_, i) => `${chain.decisions[i].snapshotDigest.slice(0, 8)} / ${chain.decisions[i].ruleFingerprint}`,
              },
            ],
            rows: chain.decisions.map((d) => ({ ...d })),
            rowKey: (_, i) => chain.decisions[i].decisionId,
          })
        : null,
      chain.proposals.length > 0
        ? h(
            'div',
            { key: 'pn' },
            h('p', { className: 'ow-note' }, t('proposalNotApproval')),
            h(Table, {
              columns: [
                {
                  key: 'proposalId',
                  label: t('proposal'),
                  className: 'ow-mono',
                  renderer: (_, i) => chain.proposals[i].proposalId,
                },
                {
                  key: 'decisionId',
                  label: t('decisionId'),
                  className: 'ow-mono',
                  renderer: (_, i) => chain.proposals[i].decisionId,
                },
                {
                  key: 'operationId',
                  label: t('operation'),
                  className: 'ow-mono',
                  renderer: (_, i) => chain.proposals[i].operationId,
                },
                {
                  key: 'behaviorObject',
                  label: t('behaviorObject'),
                  className: 'ow-mono',
                  renderer: (_, i) => `${chain.proposals[i].behaviorId} → ${chain.proposals[i].objectRef}`,
                },
                {
                  key: 'status',
                  label: t('status'),
                  renderer: (_, i) => h(Tag, { text: chain.proposals[i].status, tone: statusTone(chain.proposals[i].status) }),
                },
              ],
              rows: chain.proposals.map((p) => ({ ...p })),
              rowKey: (_, i) => chain.proposals[i].proposalId,
            }),
          )
        : null,
      chain.actions.length > 0
        ? h(Table, {
            key: 'at',
            columns: [
              { key: 'actionId', label: t('action'), className: 'ow-mono', renderer: (_, i) => chain.actions[i].actionId },
              {
                key: 'proposalId',
                label: t('proposalId'),
                className: 'ow-mono',
                renderer: (_, i) => chain.actions[i].proposalId ?? '—',
              },
              {
                key: 'status',
                label: t('status'),
                renderer: (_, i) => {
                  const a = chain.actions[i]
                  return isReconcilePending(a)
                    ? h(Tag, { text: t('pendingReconcile'), tone: 'warn' })
                    : h(Tag, { text: a.status, tone: statusTone(a.status) })
                },
              },
              {
                key: 'behaviorObject',
                label: t('behaviorObject'),
                className: 'ow-mono',
                renderer: (_, i) => `${chain.actions[i].behaviorId} → ${chain.actions[i].objectRef}`,
              },
              {
                key: 'externalRef',
                label: t('externalRef'),
                className: 'ow-mono',
                renderer: (_, i) => chain.actions[i].externalRef ?? '—',
              },
              {
                key: 'approval',
                label: t('approval'),
                className: 'ow-mono',
                renderer: (_, i) => chain.actions[i].approvalDigest.slice(0, 12),
              },
            ],
            rows: chain.actions.map((a) => ({ ...a })),
            rowKey: (_, i) => chain.actions[i].actionId,
          })
        : null,
      h('p', { key: 'sim', className: 'ow-note' }, t('simulatedNote')),
      h('p', { key: 'hr', className: 'ow-note' }, t('humanReview')),
    ]
  }

  return h(
    'div',
    { className: 'ow-wrap' },
    h('h3', { className: 'ow-h2' }, t('title')),
    h('div', { className: 'ow-note' }, t('subtitle')),
    h(ErrorBanner, { text: error ? `${t('error')}: ${error}` : '' }),
    h(OkBanner, { text: okMsg }),
    h(
      'div',
      { className: 'aml-layout' },
      h('div', { className: 'ow-card' }, ...listView()),
      h(
        'div',
        { className: 'ow-card' },
        ...evidenceView(),
        ...reviewFormView(),
        ...chainView(),
      ),
    ),
  )
}

export function createPlugin(React: typeof import('react')): PluginModule {
  setReact(React)

  return {
    // UI 半：由 client.ts 在 $mount 后嵌套注册；inject 解锁 remote.ontoRuntime 访问。
    inject: ['slots', 'locale', 'remote', 'remote.ontoRuntime'],
    apply(ctx: Ctx) {
      const t = ctx.locale.bind(NS)
      installT(t)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-aml: dictionaries')

      ctx.effect(() => {
        const style = document.createElement('style')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'dsh-aml: styles')

      function PanelIcon({ size }: { size?: number }) {
        const px = size || 20
        return h(
          'svg',
          { viewBox: '0 0 24 24', width: px, height: px, 'aria-hidden': true, style: { display: 'block' } },
          h('rect', { x: 4, y: 4, width: 16, height: 16, rx: 3, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 }),
          h('path', { d: 'M8 12h8M8 16h5M8 8h8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
        )
      }

      function Panel() {
        return h(GovernancePanel, { t: ctx.locale.bind(NS), ctx })
      }

      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, Panel),
      )
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 2, locale: NS, label: () => ctx.locale.bind(NS)('panel') },
          PanelIcon,
        ),
      )
    },
  }
}
