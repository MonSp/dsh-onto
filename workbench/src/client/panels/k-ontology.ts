/* ─────────────────────────────────────────────────────────────────────────
 * 知识本体（K 层）管理面（ontology-three-layer §9.4 平台面）：只读展示
 * `ontoKnowledge.kIndex`——命名空间 / 活跃版本 / TAG 注册 / 版本时间线。
 * 无 K 版本 → 诚实空态（CLI migrate-k 迁入 → 人审物化指引）；零写操作：
 * K 治理（review/materialize/transition）走 CLI `k*`，签发须人工署名。
 * ───────────────────────────────────────────────────────────────────────── */
import { h, useState, useEffect, useCallback } from '../react'
import type { Ctx } from '../types'
import { Tag, ErrorBanner, Loading, Table } from '../ui'
import { unwrap, errText, pkgStatusLabel } from '../helpers'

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

interface KIndexView {
  namespace: string
  activeVersion: string | null
  tags: KTagView[]
  updatedAt: string
  versions: KVersionView[]
}

export function KOntologyPanel(props: { t: (k: string) => string; apis: Ctx }) {
  const { t, apis } = props
  const [data, setData] = useState<KIndexView | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setBusy(true)
    try {
      const api = apis.remote['ontoKnowledge']
      if (!api) throw new Error('remote.ontoKnowledge missing')
      const out = unwrap<KIndexView>(await api.kIndex())
      setData(out)
      setError('')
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

  const header = h(
    'div',
    { className: 'ow-row' },
    h('h3', { className: 'ow-h2' }, t('kOntologyTitle')),
  )

  if (error !== '') {
    return h('div', { className: 'ow-card', 'data-e2e': 'k-ontology' }, header, h(ErrorBanner, { text: error }))
  }
  if (data === null) {
    return h(
      'div',
      { className: 'ow-card', 'data-e2e': 'k-ontology' },
      header,
      h(Loading, { text: busy ? t('busy') : '' }),
    )
  }

  const versions = Array.isArray(data.versions) ? data.versions : []
  const tags = Array.isArray(data.tags) ? data.tags : []
  const rows = versions.map((v) => ({
    kver: v.kver,
    status: pkgStatusLabel(t, v.status),
    createdAt: v.createdAt,
    parent: v.parent ?? '—',
    issuer: v.issuedBy ?? '—',
    digest: `${v.contentDigest.slice(0, 12)}…`,
    drafts: String((v.appliedDrafts ?? []).length),
  }))

  return h(
    'div',
    { className: 'ow-card', 'data-e2e': 'k-ontology' },
    header,
    h(Loading, { text: busy ? t('busy') : '' }),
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
      ],
      rows,
      rowKey: (r) => String(r['kver']),
      empty: t('kOntologyEmpty'),
    }),
    h('p', { className: 'ow-note' }, t('kOntologyNote')),
  )
}
