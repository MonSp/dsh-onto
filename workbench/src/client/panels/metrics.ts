/* ─────────────────────────────────────────────────────────────────────────
 * 审核计量（review-metrics 消费面 · 只读）：签发 / 元素认证 / 草案人审 / 质量报告四路聚合。
 * 与 CLI `review-metrics`、backend wire `ontoWorkspace.reviewMetrics` 同源（shapeVersion=1）；
 * 形状版本不兼容 → fail-visible（不渲染任何指标）；无写操作。
 * ───────────────────────────────────────────────────────────────────────── */
import { h, useState, useEffect, useCallback } from '../react'
import type { Ctx } from '../types'
import { Tag, ErrorBanner, Loading, Button, Stat, Table } from '../ui'
import { unwrap, errText } from '../helpers'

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
  if (data !== null && data.shapeVersion !== 1) {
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
    h(Tag, { text: `${t('metricsShape')} 1` }),
    data !== null && data.generatedAt !== null
      ? h('span', { className: 'ow-note', 'data-e2e': 'metrics-generated', title: data.generatedAt }, `${t('metricsGeneratedAt')}: ${fmtLocal(data.generatedAt)}`)
      : null,
    h(Button,
      { kind: 'ghost', disabled: busy, onClick: () => void load() },
      busy ? t('busy') : t('metricsRefresh'),
    ),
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
    const issue = v.issue === null || v.issue.entries === 0
      ? `0 ${t('metricsEntriesUnit')}`
      : `${v.issue.entries} ${t('metricsEntriesUnit')}（${t('metricsIssuersLabel')} ${v.issue.issuers.join('/') || na}）`
    const cert = v.certification === null
      ? na
      : `${certStatusLabel(v.certification.status)} · ${t('metricsCertified')} ${v.certification.certified}${v.certification.stale > 0 ? ` / ${t('metricsStale')} ${v.certification.stale}` : ''} / ${t('metricsNone')} ${v.certification.none}（${t('metricsTotal')} ${v.certification.total}）`
    // passed === null 显示 —（不得显示 false）；缺数如实表缺
    const quality = `${qualityStatusLabel(v.quality.status)} · ${t('metricsScoreLbl')} ${show(v.quality.score)} · ${v.quality.passed === null ? na : v.quality.passed ? t('metricsPassedLbl') : t('metricsFailedLbl')}`
    return {
      name: v.name,
      version: v.version,
      status: v.status,
      loadError: v.loadError === null ? na : v.loadError,
      issue,
      cert,
      quality,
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

  return h(
    'div',
    { className: 'ow-card' },
    header,
    h(Loading, { text: busy ? t('busy') : '' }),
    h(ErrorBanner, { text: error }),
    empty ? h('p', { className: 'ow-note' }, t('metricsEmpty')) : null,
    h(
      'div',
      { className: 'ow-row' },
      h(Stat, {}, `${t('metricsTotalPackages')}: ${tot.packages}`),
      h(Stat, {}, `${t('metricsTotalVersions')}: ${tot.versions}`),
      h(Stat, {}, `${t('metricsTotalIssued')}: ${tot.issuedVersions}`),
      h(Stat, {}, `${t('metricsTotalInReview')}: ${tot.inReviewVersions}`),
      h(Stat, {}, `${t('metricsTotalDraft')}: ${tot.draftVersions}`),
      h(Stat, {}, `${t('metricsTotalIssueEntries')}: ${tot.issueEntries}`),
    ),
    h(
      'div',
      { className: 'ow-kpi-grid' },
      h('div', { className: 'ow-kpi' },
        `${t('metricsTotalCert')}：${t('metricsCertified')} ${tot.certification.certified} · ${t('metricsStale')} ${tot.certification.stale} · ${t('metricsNone')} ${tot.certification.none} · ${t('metricsTotal')} ${tot.certification.total}${
          tot.certification.total > 0 && tot.certification.certified === 0 && tot.certification.stale === 0
            ? `\n${t('metricsCertNote')}` : ''}`),
      h('div', { className: 'ow-kpi' },
        `${t('metricsTotalDrafts')}：${t('metricsTotalOf')} ${tot.drafts.total} · ${t('metricsColDraftPending')} ${tot.drafts.pending} · ${t('metricsColDraftApproved')} ${tot.drafts.approved} · ${t('metricsColDraftMerged')} ${tot.drafts.merged} · ${t('metricsColDraftRejected')} ${tot.drafts.rejected} · ${t('metricsColDraftDecided')} ${tot.drafts.decided}`),
      h('div', { className: 'ow-kpi' },
        `${t('metricsTotalRates')}: ${pct(tot.drafts.approvalRate)} / ${pct(tot.drafts.rejectionRate)}`),
      h('div', { className: 'ow-kpi' },
        `${t('metricsTotalQuality')}：${t('metricsReportsLbl')} ${tot.quality.reports} · ${t('metricsMissingLbl')} ${tot.quality.missing} · ${t('metricsUnreadableLbl')} ${tot.quality.unreadable} · ${t('metricsMinLbl')} ${show(tot.quality.min)} · ${t('metricsAvgLbl')} ${show(tot.quality.avg)} · ${t('metricsMaxLbl')} ${show(tot.quality.max)} · ${t('metricsPassedLbl')} ${tot.quality.passed} · ${t('metricsFailedLbl')} ${tot.quality.failed}`),
    ),
    h('h4', { className: 'ow-h2' }, t('metricsSummary')),
    h('div', { className: 'ow-summary-list' },
      ...data.summary.map((line, i) => h('div', { key: `s-${i}`, className: 'ow-note' }, line))),
    h('h4', { className: 'ow-h2' }, t('metricsVersions')),
    h(Table, {
      columns: [
        { key: 'name', label: t('metricsColName') },
        { key: 'version', label: t('metricsColVersion') },
        { key: 'status', label: t('metricsColStatus') },
        { key: 'loadError', label: t('metricsColLoadError') },
        { key: 'issue', label: t('metricsColIssue') },
        { key: 'cert', label: t('metricsColCertification') },
        { key: 'quality', label: t('metricsColQuality') },
      ],
      rows: versionRows,
      rowKey: (r) => `${String(r['name'])}@${String(r['version'])}`,
      emptyRow: false,
    }),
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
    h('h4', { className: 'ow-h2' }, t('metricsGaps')),
    ...data.gaps.map((g, i) => h('div', { key: `g-${i}`, className: 'ow-note' }, g)),
  )
}
