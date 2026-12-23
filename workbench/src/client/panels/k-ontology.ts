/* ─────────────────────────────────────────────────────────────────────────
 * 知识本体（K 层）治理面（ontology-three-layer §9.4）：
 * 只读展示 `ontoKnowledge.kIndex`——命名空间 / 活跃版本 / TAG 注册 / 版本时间线；
 * + K 草案人审（批准/驳回，结论性草案批准即拦）+ 物化新版本 + 版本送审/签发。
 * 与 CLI `k*` 同一状态机、同一 wire（kListCandidates/kReviewCandidate/kMaterialize/kTransition）：
 * 签发必填人工署名（空禁用 + 非人工词后端拒），agent 侧只有只读工具
 * （list_k_versions / get_k_version），K 写面仅此与 CLI。
 * ───────────────────────────────────────────────────────────────────────── */
import { h, useState, useEffect, useCallback } from '../react'
import type { Ctx, ReactNode } from '../types'
import { Tag, ErrorBanner, OkBanner, Loading, Table, Button, Input } from '../ui'
import { unwrap, errText, fmt, pkgStatusLabel } from '../helpers'

interface KTagView {
  tag: string
  registeredAt: string
  registeredBy?: string
  description?: string
}

interface KVersionView {
  kver: string
  seq: number
  status: string
  createdAt: string
  createdBy?: string
  parent: string | null
  contentDigest: string
  issuedAt?: string
  issuedBy?: string
  appliedDrafts?: string[]
}

interface KIndexDoc {
  namespace: string
  activeVersion: string | null
  tags: KTagView[]
  updatedAt: string
}

/** ontoKnowledge.kIndex wire 形状：{ index, versions }（面板渲染态在 load 处拍平）。 */
interface KIndexResponse {
  index: KIndexDoc
  versions: KVersionView[]
}

interface KIndexView extends KIndexDoc {
  versions: KVersionView[]
}

interface KCandidateView {
  id: string
  name: string
  targetKind: string
  status: string
  confidence: number
  tag: string
}

export function KOntologyPanel(props: { t: (k: string) => string; apis: Ctx }) {
  const { t, apis } = props
  const [data, setData] = useState<KIndexView | null>(null)
  const [queue, setQueue] = useState<KCandidateView[]>([])
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [issueFor, setIssueFor] = useState('')
  const [issueBy, setIssueBy] = useState('')

  const load = useCallback(async () => {
    try {
      const api = apis.remote['ontoKnowledge']
      if (!api) throw new Error('remote.ontoKnowledge missing')
      const out = unwrap<KIndexResponse>(await api.kIndex())
      if (!out || typeof out !== 'object' || !out.index || typeof out.index !== 'object') {
        throw new Error('unexpected kIndex payload (expect { index, versions })')
      }
      setData({ ...out.index, versions: Array.isArray(out.versions) ? out.versions : [] })
      setError('')
      try {
        const q = unwrap<{ items: KCandidateView[] }>(await api.kListCandidates({}))
        setQueue(Array.isArray(q.items) ? q.items : [])
      } catch (e) {
        // 队列读取失败不掩盖索引面（如实上墙）
        setQueue([])
        setError(errText(e))
      }
    } catch (e) {
      setData(null)
      setError(errText(e))
    } finally {
      setLoading(false)
    }
  }, [apis])

  useEffect(() => {
    void load()
  }, [load])

  const api = apis.remote['ontoKnowledge']
  const needApi = (): NonNullable<typeof api> => {
    if (!api) throw new Error('remote.ontoKnowledge missing')
    return api
  }

  /** 单一治理动作入口：busy 按 key 禁用 → 成功回执上墙并刷新；失败错误上墙（不绿吞）。 */
  const act = (key: string, fn: () => Promise<string>): void => {
    setBusy(key)
    setError('')
    setInfo('')
    void (async () => {
      try {
        const msg = await fn()
        setInfo(msg)
        await load()
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  const review = (id: string, action: 'approve' | 'reject', name: string): void =>
    act(`c:${id}`, async () => {
      unwrap(await needApi().kReviewCandidate({ id, action }))
      return `✓ ${t(action === 'approve' ? 'approve' : 'reject')}：${name}`
    })

  const materialize = (id: string, name: string): void =>
    act(`m:${id}`, async () => {
      const out = unwrap<{
        applied: string[]
        skipped: Array<{ id: string; reason: string }>
        version: { kver: string } | null
      }>(await needApi().kMaterialize({ ids: [id] }))
      if (out.version === null || out.applied.length === 0) {
        const why = out.skipped.map((s) => s.reason).join('; ') || '—'
        throw new Error(`${t('kMaterializeNew')}：${name} — ${why}`)
      }
      return `✓ ${t('kMaterializeNew')}：${out.version.kver}`
    })

  const submitReview = (kver: string): void =>
    act(`s:${kver}`, async () => {
      unwrap(await needApi().kTransition({ version: kver, to: 'IN_REVIEW' }))
      return `✓ ${t('kReceiptSubmit')}：${kver}`
    })

  const doIssue = (): void => {
    const kver = issueFor
    const by = issueBy.trim()
    if (kver === '' || by === '') return
    act(`i:${kver}`, async () => {
      unwrap(await needApi().kTransition({ version: kver, to: 'ISSUED', issuedBy: by }))
      setIssueFor('')
      setIssueBy('')
      return `${t('issuedReceipt')}: ${kver}（${by}）`
    })
  }

  const candStatusLabel = (s: string): string =>
    s === 'pending' ? t('kbStatusPending')
      : s === 'approved' ? t('kbStatusApproved')
        : s === 'merged' ? t('kbStatusMerged')
          : s === 'rejected' ? t('kbStatusRejected')
            : s

  const header = h(
    'div',
    { className: 'ow-row' },
    h('h3', { className: 'ow-h2' }, t('kOntologyTitle')),
  )

  if (error !== '' && data === null) {
    return h('div', { className: 'ow-card', 'data-e2e': 'k-ontology' }, header, h(ErrorBanner, { text: error }))
  }
  if (data === null) {
    return h(
      'div',
      { className: 'ow-card', 'data-e2e': 'k-ontology' },
      header,
      h(Loading, { text: loading ? t('busy') : '' }),
    )
  }

  const versions = Array.isArray(data.versions) ? data.versions : []
  const tags = Array.isArray(data.tags) ? data.tags : []
  const rows = versions.map((v) => ({
    kver: v.kver,
    status: pkgStatusLabel(t, v.status),
    statusRaw: v.status,
    createdAt: v.createdAt,
    parent: v.parent ?? '—',
    issuer: v.issuedBy ?? '—',
    digest: `${v.contentDigest.slice(0, 12)}…`,
    drafts: String((v.appliedDrafts ?? []).length),
  }))
  const queueRows = queue.map((c) => ({
    id: c.id,
    name: c.name,
    kind: c.targetKind,
    status: candStatusLabel(c.status),
    candStatus: c.status,
    confidence: fmt(c.confidence),
    tag: c.tag,
  }))

  const versionActions = (row: Record<string, unknown>): ReactNode => {
    const kver = String(row['kver'] ?? '')
    const st = String(row['statusRaw'] ?? '')
    if (st === 'DRAFT') {
      const key = `s:${kver}`
      return h(
        Button,
        { kind: 'ghost', disabled: busy === key, onClick: () => submitReview(kver) },
        busy === key ? t('busy') : t('kSubmitReview'),
      )
    }
    if (st === 'IN_REVIEW') {
      return h(
        Button,
        {
          kind: 'danger',
          'data-e2e': 'k-issue-open',
          onClick: () => {
            setIssueFor(kver)
            setIssueBy('')
          },
        },
        t('issue'),
      )
    }
    return h('span', { className: 'ow-note' }, '—')
  }

  const queueActions = (row: Record<string, unknown>): ReactNode => {
    const id = String(row['id'] ?? '')
    const st = String(row['candStatus'] ?? '')
    const name = String(row['name'] ?? '')
    if (st === 'pending') {
      const key = `c:${id}`
      return h(
        'div',
        { className: 'ow-row' },
        h(Button, { kind: 'default', disabled: busy === key, onClick: () => review(id, 'approve', name) },
          busy === key ? t('busy') : t('approve')),
        h(Button, { kind: 'ghost', disabled: busy === key, onClick: () => review(id, 'reject', name) },
          busy === key ? t('busy') : t('reject')),
      )
    }
    if (st === 'approved') {
      const key = `m:${id}`
      return h(
        Button,
        { kind: 'default', disabled: busy === key, onClick: () => materialize(id, name) },
        busy === key ? t('busy') : t('kMaterializeNew'),
      )
    }
    return h('span', { className: 'ow-note' }, '—')
  }

  const issueModal = issueFor !== ''
    ? h(
        'div',
        {
          className: 'ow-confirm-mask',
          onClick: (e: { target: unknown; currentTarget: unknown }) => {
            if (e.target === e.currentTarget) setIssueFor('')
          },
        },
        h(
          'div',
          { className: 'ow-confirm', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': `${t('issue')}: ${issueFor}` },
          h('b', { className: 'ow-confirm-title' }, `${t('issue')}: ${issueFor}`),
          h('div', { className: 'ow-confirm-msg' }, t('issueConfirm')),
          h('div', { className: 'ow-row' },
            h('span', { className: 'ow-label' }, t('issueBy')),
            h(Tag, { text: t('required'), tone: 'warn' }),
          ),
          h(Input, {
            autoFocus: true,
            required: true,
            'aria-required': true,
            'aria-label': t('issueBy'),
            placeholder: t('issueBy'),
            value: issueBy,
            onChange: (e: { target: { value: string } }) => setIssueBy(e.target.value),
          }),
          error !== '' ? h('p', { className: 'ow-note' }, error) : null,
          issueBy.trim() === ''
            ? h('p', { className: 'ow-note', 'data-e2e': 'k-issue-required-hint' }, t('issueNeedBy'))
            : null,
          h(
            'div',
            { className: 'ow-confirm-actions' },
            h(Button, { kind: 'ghost', disabled: busy !== '', onClick: () => setIssueFor('') }, t('cancel')),
            h(
              Button,
              {
                kind: 'danger',
                'data-e2e': 'k-issue-confirm',
                disabled: busy !== '' || issueBy.trim() === '',
                onClick: doIssue,
              },
              busy.startsWith(`i:${issueFor}`) ? t('busy') : t('issue'),
            ),
          ),
        ),
      )
    : null

  return h(
    'div',
    { className: 'ow-card', 'data-e2e': 'k-ontology' },
    header,
    error !== '' ? h(ErrorBanner, { text: error }) : null,
    info !== '' ? h(OkBanner, { text: info }) : null,
    h(
      'div',
      { className: 'ow-row' },
      h('span', { className: 'ow-label' }, t('kOntologyNamespace')),
      h('span', null, data.namespace),
      h('span', { className: 'ow-label' }, t('kOntologyActive')),
      h(
        'span',
        null,
        data.activeVersion === null || data.activeVersion === ''
          ? h('span', { className: 'ow-note' }, t('kOntologyNoActive'))
          : h(Tag, { text: String(data.activeVersion), tone: 'ok' }),
      ),
      h('span', { className: 'ow-label' }, t('kOntologyUpdated')),
      h('span', { className: 'ow-note' }, data.updatedAt || '—'),
    ),
    h(
      'div',
      { className: 'ow-row', 'data-e2e': 'k-ontology-tags' },
      h('span', { className: 'ow-label' }, t('kOntologyTags')),
      tags.length === 0
        ? h('span', { className: 'ow-note' }, t('kOntologyNoTags'))
        : tags.map((tg) => h(Tag, { key: tg.tag, text: tg.tag })),
    ),
    h('h4', { className: 'ow-h2' }, t('kOntologyVersions')),
    h(Table, {
      columns: [
        { key: 'kver', label: 'kver' },
        { key: 'status', label: t('metricsColStatus') },
        { key: 'createdAt', label: t('metricsGeneratedAt') },
        { key: 'parent', label: t('kOntologyColParent') },
        { key: 'issuer', label: t('kOntologyColIssuer') },
        { key: 'digest', label: t('kOntologyColDigest') },
        { key: 'drafts', label: t('kOntologyColDrafts') },
        { key: 'actions', label: t('kColActions'), renderer: versionActions },
      ],
      rows,
      rowKey: (r) => String(r['kver']),
      empty: t('kOntologyEmpty'),
    }),
    h('h4', { className: 'ow-h2', 'data-e2e': 'k-queue-title' }, t('kQueueTitle')),
    h(
      'div',
      { 'data-e2e': 'k-queue' },
      h(Table, {
        columns: [
          { key: 'name', label: t('kOntologyColName') },
          { key: 'kind', label: t('kColKind') },
          { key: 'status', label: t('status') },
          { key: 'confidence', label: t('confidence') },
          { key: 'tag', label: t('kColTag') },
          { key: 'actions', label: t('kColActions'), renderer: queueActions },
        ],
        rows: queueRows,
        rowKey: (r) => String(r['id']),
        empty: t('kQueueEmpty'),
      }),
    ),
    h('p', { className: 'ow-note' }, t('kQueueNote')),
    h('p', { className: 'ow-note' }, t('kOntologyNote')),
    issueModal,
  )
}
