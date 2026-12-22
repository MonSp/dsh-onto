/* ─────────────────────────────────────────────────────────────────────────
 * 审核计量（review-metrics 消费面 · 只读）：签发 / 元素认证 / 草案人审 / 质量报告四路聚合。
 * 与 CLI `review-metrics`、backend wire `ontoWorkspace.reviewMetrics` 同源（shapeVersion=2）；
 * 形状版本不兼容 → fail-visible（不渲染任何指标）；无写操作。
 * ───────────────────────────────────────────────────────────────────────── */
import { h, useState, useEffect, useCallback } from '../react'
import type { Ctx } from '../types'
import { Tag, ErrorBanner, Loading, Button, Stat, Table } from '../ui'
import { unwrap, errText, pkgStatusLabel } from '../helpers'

interface IssueMetricsView {
  entries: number
  versions: string[]
  currentVersionEntries: number
  firstIssuedAt: string | null
  lastIssuedAt: string | null
  withManifestDigest: number
  issuers: string[]
}

interface CertificationMetricsView {
  regimeActive: boolean
  status: string
  certified: number
  stale: number
  none: number
  total: number
}

interface QualityMetricsView {
  status: string
  score: number | null
  passed: boolean | null
  errors: number
  warnings: number
  info: number
  generatedAt: string | null
}

interface VersionMetricsView {
  name: string
  version: string
  status: string
  loadError: string | null
  issue: IssueMetricsView | null
  certification: CertificationMetricsView | null
  quality: QualityMetricsView
  /** K 层绑定（review-metrics shape v2 / ontology-three-layer P3-P4）：package.yaml knowledgeRef。 */
  knowledgeRef?: { version: string }
}

interface DraftMetricsView {
  packageId: string
  total: number
  pending: number
  approved: number
  merged: number
  rejected: number
  decided: number
  approvalRate: number | null
  rejectionRate: number | null
  reviewedWithTrace: number
  withApprovalDigest: number
}

interface TotalsView {
  packages: number
  versions: number
  issuedVersions: number
  inReviewVersions: number
  draftVersions: number
  issueEntries: number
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
    reports: number
    missing: number
    unreadable: number
    scores: number[]
    min: number | null
    max: number | null
    avg: number | null
    passed: number
    failed: number
  }
}

interface ReviewMetricsView {
  shapeVersion: number
  generatedAt: string | null
  versions: VersionMetricsView[]
  drafts: DraftMetricsView[]
  totals: TotalsView
  summary: string[]
  gaps: string[]
}

export function MetricsPanel(props: {
  t: (k: string) => string
  apis: Ctx
}) {
  const { t, apis } = props
  const [data, setData] = useState<ReviewMetricsView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'DRAFT' | 'IN_REVIEW' | 'ISSUED'>('ALL')

  const load = useCallback(async () => {
    setBusy(true)
    setError('')
    try {
      const api = apis.remote['ontoWorkspace']
      if (!api) throw new Error('remote.ontoWorkspace missing')
      const out = unwrap<ReviewMetricsView>(await api.reviewMetrics({}))
      setData(out)
    } catch (e) {
      setData(null)
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }, [apis])

  useEffect(() => {
    void load()
  }, [load])

  const na = t('metricsNa')
  const show = (v: unknown): string => (v === null || v === undefined ? na : String(v))
  const pct = (v: number | null): string => (v === null ? na : `${Math.round(v * 1000) / 10}%`)
  const fmtLocal = (iso: string | null): string => {
    if (iso === null || iso === '') return na
    const d = new Date(iso)
    if (!Number.isFinite(d.getTime())) return iso
    const p = (n: number): string => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }
  const qualityStatusLabel = (status: string): string =>
    status === 'ok' ? t('metricsStatusOk') : status === 'missing' ? t('metricsStatusMissing') : status === 'unreadable' ? t('metricsStatusUnreadable') : status

  // 形状版本闸：不兼容 → 只显示错误，绝不渲染任何指标
  if (data !== null && data.shapeVersion !== 2) {
    return h(
      'div',
      { className: 'ow-card' },
      h(
        'div',
        { className: 'ow-row' },
        h('h3', { className: 'ow-h2' }, t('tabMetrics')),
        h(Tag, { text: `${t('metricsShape')} ${String(data.shapeVersion)}` }),
      ),
      h(ErrorBanner, { text: `${t('metricsIncompatible')} (shapeVersion=${String(data.shapeVersion)})` }),
    )
  }

  const header = h(
    'div',
    { className: 'ow-row' },
    h('h3', { className: 'ow-h2' }, t('tabMetrics')),
    h('span', { title: t('metricsShapeTip') }, h(Tag, { text: `${t('metricsShape')} v1` })),
    data !== null && data.generatedAt !== null
      ? h('span', { className: 'ow-note', 'data-e2e': 'metrics-generated', title: data.generatedAt }, `${t('metricsGeneratedAt')}: ${fmtLocal(data.generatedAt)}`)
      : null,
    h(Button,
      { kind: 'ghost', disabled: busy, onClick: () => void load() },
      busy ? t('busy') : t('metricsRefresh'),
    ),
    h('p', { className: 'ow-note', style: { margin: '4px 0 0' } }, t('metricsScopeNote')),
  )

  if (data === null) {
    return h(
      'div',
      { className: 'ow-card' },
      header,
      h(Loading, { text: busy ? t('busy') : '' }),
      h(ErrorBanner, { text: error }),
    )
  }

  const empty = data.versions.length === 0 && data.drafts.length === 0
  const certStatusLabel = (status: string): string =>
    status === 'certified' ? t('metricsCertified') : status === 'partial' ? t('certPartial') : status === 'pending' ? t('certPending') : status
  const versionRows = data.versions.map((v) => {
    const issuerLabel = (raw: string): string =>
      /demo-|browser-e2e|human-reviewer@campus|验收测试/i.test(raw) ? t('metricsDemoIssuer') : raw
    const issue = v.issue === null || v.issue.entries === 0
      ? `0 ${t('metricsEntriesUnit')}`
      : `${v.issue.entries} ${t('metricsEntriesUnit')}（${t('metricsIssuersLabel')} ${v.issue.issuers.map(issuerLabel).join('/') || na}）`
    const cert = v.certification === null
      ? na
      : `${v.certification.certified}/${v.certification.total}${v.certification.stale > 0 ? ` · ${t('metricsStale')} ${v.certification.stale}` : ''}`
    // passed === null 显示 —（不得显示 false）；缺数/不可读用引导语代替破折号
    const quality = v.quality.status === 'missing'
      ? t('metricsQualityMissing')
      : v.quality.status === 'unreadable'
        ? t('metricsQualityUnreadable')
        : `${qualityStatusLabel(v.quality.status)} · ${t('metricsScoreLbl')} ${show(v.quality.score)} · ${v.quality.passed === null ? na : v.quality.passed ? t('metricsPassedLbl') : t('metricsFailedLbl')}`
    return {
      name: v.name,
      version: v.version,
      status: pkgStatusLabel(t, v.status),
      knowledge: v.knowledgeRef?.version ?? '',
      loadError: v.loadError === null ? na : v.loadError,
      issue,
      cert,
      qualityRaw: v.quality,
    }
  })
  const draftRows = data.drafts.map((d) => ({
    packageId: d.packageId,
    total: String(d.total),
    pending: String(d.pending),
    approved: String(d.approved),
    merged: String(d.merged),
    rejected: String(d.rejected),
    decided: String(d.decided),
    approvalRate: pct(d.approvalRate),
    rejectionRate: pct(d.rejectionRate),
    reviewedWithTrace: String(d.reviewedWithTrace),
    withApprovalDigest: String(d.withApprovalDigest),
  }))
  const tot = data.totals
  const disposePct = tot.drafts.total > 0
    ? (((tot.drafts.total - tot.drafts.pending) / tot.drafts.total) * 100).toFixed(1)
    : null

  return h(
    'div',
    { className: 'ow-card' },
    header,
    h(Loading, { text: busy ? t('busy') : '' }),
    h(ErrorBanner, { text: error }),
    empty ? h('p', { className: 'ow-note' }, t('metricsEmpty')) : null,
    h(
      'p',
      { className: 'ow-totals-line' },
      `${t('metricsTotalPackages')}: ${tot.packages} · ${t('metricsTotalVersions')}: ${tot.versions}`
        + ` · ${t('metricsTotalIssued')}: ${tot.issuedVersions} · ${t('metricsTotalInReview')}: ${tot.inReviewVersions}`
        + ` · ${t('metricsTotalDraft')}: ${tot.draftVersions} · ${t('metricsTotalIssueEntries')}: ${tot.issueEntries}`
        + ` · ${t('metricsTotalDrafts')} ${tot.drafts.total}`,
    ),
    h(
      'details',
      { className: 'ow-adv', 'data-e2e': 'metrics-summary' },
      h('summary', null, t('metricsSummaryToggle')),
      h('div', { className: 'ow-summary-list' },
        ...data.summary.map((line, i) => h('div', { key: `s-${i}`, className: 'ow-note' }, line)),
        ...(disposePct !== null ? [h('div', { key: 'dispose', className: 'ow-note' }, t('metricsDisposeNote').replace('{v}', disposePct))] : []),
        h('div', { key: 'qscope', className: 'ow-note' }, t('metricsQualityScopeNote'))),
    ),
    h('h4', { className: 'ow-h2' }, t('metricsVersions')),
    h(
      'div',
      { className: 'ow-row', 'data-e2e': 'metrics-status-filter' },
      ...(['ALL', 'DRAFT', 'IN_REVIEW', 'ISSUED'] as const).map((s) =>
        h(Button, {
          key: s,
          kind: statusFilter === s ? 'primary' : 'ghost',
          'aria-pressed': statusFilter === s,
          onClick: () => setStatusFilter(s),
        }, s === 'ALL' ? t('filterAll') : pkgStatusLabel(t, s)),
      ),
    ),
    h(Table, {
      columns: [
        { key: 'name', label: t('metricsColName') },
        { key: 'version', label: t('metricsColVersion') },
        { key: 'status', label: t('metricsColStatus') },
        ...(versionRows.some((r) => r.knowledge !== '')
          ? [{
              key: 'knowledge',
              label: t('metricsColKnowledge'),
              renderer: (r: Record<string, unknown>) =>
                r['knowledge'] ? h(Tag, { text: String(r['knowledge']) }) : na,
            }]
          : []),
        ...(versionRows.some((r) => r.loadError !== na) ? [{ key: 'loadError', label: t('metricsColLoadError') }] : []),
        { key: 'issue', label: t('metricsColIssue') },
        { key: 'cert', label: t('metricsColCertification') },
        {
          key: 'quality',
          label: t('metricsColQuality'),
          renderer: (r) => {
            const q = r['qualityRaw'] as { status: string; score: number | null; passed: boolean | null }
            if (q.status === 'missing') return h('span', { className: 'ow-note', style: { fontStyle: 'italic' } }, t('metricsQualityMissing'))
            if (q.status === 'unreadable') return h('span', { className: 'ow-note', style: { fontStyle: 'italic' } }, t('metricsQualityUnreadable'))
            const head = `${qualityStatusLabel(q.status)} · ${t('metricsScoreLbl')} ${show(q.score)}`
            if (q.passed === null) return `${head} · ${na}`
            const low = q.score !== null && q.score < 60
            return low
              ? [h('span', { key: 'qh' }, `${head} · `), h(Tag, { key: 'ql', text: q.passed ? t('metricsLowPassNote') : t('metricsLowFailNote'), tone: 'warn' })]
              : [h('span', { key: 'qh' }, `${head} · `), h(Tag, { key: 'qt', text: q.passed ? t('metricsPassedLbl') : t('metricsFailedLbl'), tone: q.passed ? 'ok' : 'err' })]
          },
        },
      ],
      rows: versionRows.filter((r) => statusFilter === 'ALL' || r.status === statusFilter),
      rowKey: (r) => `${String(r['name'])}@${String(r['version'])}`,
      emptyRow: false,
    }),
    tot.certification.certified === 0 && tot.certification.total > 0
      ? h('p', { className: 'ow-note' }, t('metricsCertNote'))
      : null,
    h('h4', { className: 'ow-h2' }, t('metricsDrafts')),
    h(Table, {
      columns: [
        { key: 'packageId', label: t('metricsColPackage') },
        { key: 'total', label: t('metricsColDraftTotal') },
        { key: 'pending', label: t('metricsColDraftPending') },
        { key: 'approved', label: t('metricsColDraftApproved') },
        { key: 'merged', label: t('metricsColDraftMerged') },
        { key: 'rejected', label: t('metricsColDraftRejected') },
        { key: 'decided', label: t('metricsColDraftDecided') },
        { key: 'approvalRate', label: t('metricsColDraftApprovalRate') },
        { key: 'rejectionRate', label: t('metricsColDraftRejectionRate') },
        { key: 'reviewedWithTrace', label: t('metricsColDraftReviewed') },
        { key: 'withApprovalDigest', label: t('metricsColDraftDigest') },
      ],
      rows: draftRows,
      rowKey: (r) => String(r['packageId']),
      emptyRow: false,
    }),
    h('p', { className: 'ow-note' }, t('metricsDraftRateNote')),
    h('p', { className: 'ow-note', 'data-e2e': 'metrics-draft-scope' }, t('metricsDraftScope')),
    h('h4', { className: 'ow-h2' }, t('metricsGaps')),
    ...data.gaps.map((g, i) => h('div', { key: `g-${i}`, className: 'ow-note' }, g)),
  )
}
