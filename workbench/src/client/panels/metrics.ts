/* ─────────────────────────────────────────────────────────────────────────
 * 审核计量（review-metrics 消费面 · 只读）：签发 / 元素认证 / 草案人审 / 质量报告四路聚合。
 * 与 CLI `review-metrics`、backend wire `ontoWorkspace.reviewMetrics` 同源（shapeVersion=1）；
 * 形状版本不兼容 → fail-visible（不渲染任何指标）；无写操作。
 * ───────────────────────────────────────────────────────────────────────── */
import { h, useState, useEffect, useCallback } from '../react'
import type { Ctx } from '../types'
import { Tag, ErrorBanner, Loading } from '../ui'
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
  const showRate = (v: number | null): string => (v === null ? na : String(v))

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
      ? h('span', { className: 'ow-note' }, `${t('metricsGeneratedAt')}: ${data.generatedAt}`)
      : null,
    h(
      'button',
      { className: 'ow-btn ghost', disabled: busy, onClick: () => void load() },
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
  const versionRows = data.versions.map((v) => {
    const issue = v.issue === null ? na : `${v.issue.entries} (${t('metricsColIssue')} ${v.issue.issuers.join('/') || na})`
    const cert = v.certification === null
      ? na
      : `${v.certification.status} · ${v.certification.certified}/${v.certification.stale}/${v.certification.none}/${v.certification.total}`
    // passed === null 显示 —（不得显示 false）；缺数如实表缺
    const quality = `${v.quality.status} · score=${show(v.quality.score)} · passed=${v.quality.passed === null ? na : String(v.quality.passed)}`
    return h(
      'tr',
      { key: `${v.name}@${v.version}` },
      h('td', null, v.name),
      h('td', null, v.version),
      h('td', null, v.status),
      h('td', null, v.loadError === null ? na : v.loadError),
      h('td', null, issue),
      h('td', null, cert),
      h('td', null, quality),
    )
  })
  const draftRows = data.drafts.map((d) =>
    h(
      'tr',
      { key: d.packageId },
      h('td', null, d.packageId),
      h('td', null, String(d.total)),
      h('td', null, String(d.pending)),
      h('td', null, String(d.approved)),
      h('td', null, String(d.merged)),
      h('td', null, String(d.rejected)),
      h('td', null, String(d.decided)),
      h('td', null, showRate(d.approvalRate)),
      h('td', null, showRate(d.rejectionRate)),
      h('td', null, String(d.reviewedWithTrace)),
      h('td', null, String(d.withApprovalDigest)),
    ),
  )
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
      h('span', { className: 'ow-stat' }, `${t('metricsTotalPackages')}: ${tot.packages}`),
      h('span', { className: 'ow-stat' }, `${t('metricsTotalVersions')}: ${tot.versions}`),
      h('span', { className: 'ow-stat' }, `${t('metricsTotalIssued')}: ${tot.issuedVersions}`),
      h('span', { className: 'ow-stat' }, `${t('metricsTotalInReview')}: ${tot.inReviewVersions}`),
      h('span', { className: 'ow-stat' }, `${t('metricsTotalDraft')}: ${tot.draftVersions}`),
      h('span', { className: 'ow-stat' }, `${t('metricsTotalIssueEntries')}: ${tot.issueEntries}`),
    ),
    h(
      'div',
      { className: 'ow-note' },
      `${t('metricsTotalCert')}: certified=${tot.certification.certified} stale=${tot.certification.stale} none=${tot.certification.none} total=${tot.certification.total}`,
    ),
    h(
      'div',
      { className: 'ow-note' },
      `${t('metricsTotalDrafts')}: total=${tot.drafts.total} pending=${tot.drafts.pending} approved=${tot.drafts.approved} merged=${tot.drafts.merged} rejected=${tot.drafts.rejected} decided=${tot.drafts.decided}`,
    ),
    h(
      'div',
      { className: 'ow-note' },
      `${t('metricsTotalRates')}: ${showRate(tot.drafts.approvalRate)} / ${showRate(tot.drafts.rejectionRate)}`,
    ),
    h(
      'div',
      { className: 'ow-note' },
      `${t('metricsTotalQuality')}: reports=${tot.quality.reports} missing=${tot.quality.missing} unreadable=${tot.quality.unreadable} min=${show(tot.quality.min)} avg=${show(tot.quality.avg)} max=${show(tot.quality.max)} passed=${tot.quality.passed} failed=${tot.quality.failed}`,
    ),
    h('h4', { className: 'ow-h2' }, t('metricsSummary')),
    ...data.summary.map((line, i) => h('div', { key: `s-${i}`, className: 'ow-note' }, line)),
    h('h4', { className: 'ow-h2' }, t('metricsVersions')),
    h(
      'table',
      { className: 'ow-table' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', null, t('metricsColName')),
          h('th', null, t('metricsColVersion')),
          h('th', null, t('metricsColStatus')),
          h('th', null, t('metricsColLoadError')),
          h('th', null, t('metricsColIssue')),
          h('th', null, t('metricsColCertification')),
          h('th', null, t('metricsColQuality')),
        ),
      ),
      h('tbody', null, ...versionRows),
    ),
    h('h4', { className: 'ow-h2' }, t('metricsDrafts')),
    h(
      'table',
      { className: 'ow-table' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', null, t('metricsColPackage')),
          h('th', null, t('metricsColDraftTotal')),
          h('th', null, t('metricsColDraftPending')),
          h('th', null, t('metricsColDraftApproved')),
          h('th', null, t('metricsColDraftMerged')),
          h('th', null, t('metricsColDraftRejected')),
          h('th', null, t('metricsColDraftDecided')),
          h('th', null, t('metricsColDraftApprovalRate')),
          h('th', null, t('metricsColDraftRejectionRate')),
          h('th', null, t('metricsColDraftReviewed')),
          h('th', null, t('metricsColDraftDigest')),
        ),
      ),
      h('tbody', null, ...draftRows),
    ),
    h('h4', { className: 'ow-h2' }, t('metricsGaps')),
    ...data.gaps.map((g, i) => h('div', { key: `g-${i}`, className: 'ow-note' }, g)),
  )
}
