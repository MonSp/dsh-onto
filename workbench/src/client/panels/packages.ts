import { h, useState, useEffect, useCallback, useMemo, useRef } from '../react'
import type { ReactNode } from '../types'
import type { Ctx } from '../types'
import { Tag, Row, Card, ErrorBanner, OkBanner, Loading, Field, PipelineView, confirmDialog, Button, Input, Textarea, Table } from '../ui'
import { unwrap, errText, fmt } from '../helpers'

export interface VersionRow {
  name: string
  version: string
  status: string
  domain: string
  dir: string
}

export function PackagesPanel(props: {
  t: (k: string) => string
  apis: Ctx
  versions: VersionRow[]
  reload: () => void
  selected: { name: string; version: string } | null
  setSelected: (s: { name: string; version: string } | null) => void
}) {
  const { t, apis, versions, reload } = props
  const [name, setName] = useState('')
  const [version, setVersion] = useState('1.0.0')
  const [domain, setDomain] = useState('')
  const [issuedBy, setIssuedBy] = useState('')
  const [forkTo, setForkTo] = useState('')
  const [importText, setImportText] = useState('')
  const [exportText, setExportText] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  // P0-3 二轮深比：认证三态徽章（name@version → rollup）
  const [certMap, setCertMap] = useState<Record<string, { status: string; certified: number; total: number }>>({})
  // P2 二轮深比：版本 diff（A/B 选择 + 配对结果）
  const [diffA, setDiffA] = useState<{ name: string; version: string } | null>(null)
  const [diffB, setDiffB] = useState<{ name: string; version: string } | null>(null)
  const [diffPairs, setDiffPairs] = useState<Array<{ kind: string; via: string; lineageUnfulfilled?: string[]; a: { id: string; name?: string; lineageOf?: string } | null; b: { id: string; name?: string; lineageOf?: string } | null }>>([])

  const api = apis.remote['ontoWorkspace']
  const modelApi = apis.remote['ontoModel']

  // 认证三态徽章：挂载/版本表变化时逐版本拉 rollup（wire 单点口径，防客户端双实现漂移）
  useEffect(() => {
    if (!modelApi) return
    let alive = true
    void (async () => {
      const out: Record<string, { status: string; certified: number; total: number }> = {}
      for (const v of versions) {
        try {
          out[`${v.name}@${v.version}`] = unwrap<{ status: string; certified: number; total: number }>(
            await modelApi.certificationSummary({ name: v.name, version: v.version }),
          )
        } catch {
          /* 旧包无认证面 → 徽章缺省不显示（零回归） */
        }
      }
      if (alive) setCertMap(out)
    })()
    return () => {
      alive = false
    }
  }, [modelApi, versions])
  const call = useCallback(
    async (label: string, fn: () => Promise<unknown>) => {
      if (!api) {
        setError('remote ontoWorkspace missing')
        return
      }
      setBusy(label)
      setError('')
      try {
        await fn()
        reload()
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    },
    [apis, reload],
  )

  return h(
    'div',
    { className: 'ow-card' },
    h('h3', { className: 'ow-h2' }, t('tabPackages')),
    h('p', { className: 'ow-note' }, t('readme')),
    h(ErrorBanner, { text: error }),
    h(
      Row,
      { label: t('create') },
      h(Input, {  placeholder: t('name'), value: name, onChange: (e: { target: { value: string } }) => setName(e.target.value) }),
      h(Input, {  placeholder: t('version'), value: version, onChange: (e: { target: { value: string } }) => setVersion(e.target.value) }),
      h(Input, {  placeholder: t('domain'), value: domain, onChange: (e: { target: { value: string } }) => setDomain(e.target.value) }),
      h(Button,
        {
          kind: 'default',
          disabled: !name || !domain || !!busy,
          onClick: () =>
            void call('create', async () => {
              unwrap(await api!.createPackage({ name, version, domain }))
            }),
        },
        busy === 'create' ? t('busy') : t('create'),
      ),
    ),
    h(Table, {
      columns: [
        { key: 'name', label: t('name'), renderer: (_, i) => versions[i].name },
        { key: 'version', label: t('version'), renderer: (_, i) => versions[i].version },
        { key: 'domain', label: t('domain'), renderer: (_, i) => versions[i].domain },
        {
          key: 'status',
          label: t('status'),
          renderer: (_, i) => {
            const v = versions[i]
            const cert = certMap[`${v.name}@${v.version}`]
            return [
              h(Tag, {
                key: 'st',
                text: v.status,
                tone: v.status === 'ISSUED' ? 'ok' : v.status === 'IN_REVIEW' ? 'warn' : undefined,
              }),
              props.selected && props.selected.name === v.name && props.selected.version === v.version
                ? h(Tag, { key: 'sel', text: '✓', tone: 'ok' })
                : null,
              (() => {
                // P0-3 认证三态徽章（wire rollup 单点口径）
                if (!cert) return null
                const label = cert.status === 'certified' ? t('certCertified') : cert.status === 'partial' ? t('certPartial') : t('certPending')
                return h(Tag, {
                  key: 'cert',
                  text: `${t('certTitle')}: ${label} ${cert.certified}/${cert.total}`,
                  tone: cert.status === 'certified' ? 'ok' : cert.status === 'partial' ? 'warn' : undefined,
                })
              })(),
            ]
          },
        },
        {
          key: 'actions',
          label: t('actions'),
          renderer: (_, i) => {
            const v = versions[i]
            return [
              h(Button, {
                key: 'select',
                kind: 'ghost',
                onClick: () => props.setSelected({ name: v.name, version: v.version }),
              }, t('select')),
              ' ',
              v.status === 'DRAFT'
                ? h(Button, {
                    key: 'review',
                    kind: 'ghost',
                    disabled: !!busy,
                    onClick: () =>
                      void call('review', async () => {
                        unwrap(await api!.transition({ name: v.name, version: v.version, to: 'IN_REVIEW' }))
                      }),
                  }, t('toReview'))
                : null,
              v.status === 'IN_REVIEW'
                ? h(Button, {
                    key: 'issue',
                    kind: 'ghost',
                    disabled: !!busy || !issuedBy.trim(),
                    title: t('issueBy'),
                    onClick: () =>
                      void call('issue', async () => {
                        // P1 ②：window.confirm → ConfirmDialog（文案原样，签发仍人工）
                        if (!(await confirmDialog({
                          message: `${t('issueConfirm')}\n${v.name}@${v.version}`,
                          danger: true,
                        }))) return
                        unwrap(await api!.transition({
                          name: v.name,
                          version: v.version,
                          to: 'ISSUED',
                          issuedBy: issuedBy.trim(),
                        }))
                      }),
                  }, t('issue'))
                : null,
              ' ',
              h(Button, {
                key: 'fork',
                kind: 'ghost',
                disabled: !!busy || !forkTo.trim(),
                onClick: () =>
                  void call('fork', async () => {
                    unwrap(await api!.forkVersion({ name: v.name, fromVersion: v.version, toVersion: forkTo.trim() }))
                  }),
              }, t('fork')),
              ' ',
              h(Button, {
                key: 'export',
                kind: 'ghost',
                disabled: !!busy,
                onClick: () =>
                  void call('export', async () => {
                    const r = unwrap<{ archive: unknown }>(await api!.exportVersion({ name: v.name, version: v.version }))
                    setExportText(JSON.stringify(r.archive, null, 2))
                  }),
              }, t('exportBtn')),
              ' ',
              // P2 版本 diff：A/B 选择（仿 run 两轮对比交互）
              h(Button, {
                key: 'diffA',
                kind: 'ghost',
                onClick: () => setDiffA({ name: v.name, version: v.version }),
              }, t('verDiffBtnA')),
              ' ',
              h(Button, {
                key: 'diffB',
                kind: 'ghost',
                onClick: () => setDiffB({ name: v.name, version: v.version }),
              }, t('verDiffBtnB')),
            ]
          },
        },
      ],
      rows: versions.map((v) => ({ name: v.name, version: v.version, domain: v.domain })),
      rowKey: (_, i) => `${versions[i].name}@${versions[i].version}`,
      empty: t('empty'),
    }),
    h(
      Row,
      { label: t('issueBy') },
      h(Input, {  value: issuedBy, onChange: (e: { target: { value: string } }) => setIssuedBy(e.target.value) }),
      h(Input, {
        
        placeholder: t('fork') + ' → ' + t('version'),
        value: forkTo,
        onChange: (e: { target: { value: string } }) => setForkTo(e.target.value),
      }),
    ),
    exportText
      ? h('div', null, h('div', { className: 'ow-label' }, t('exportBtn')), h('pre', { className: 'ow-mono' }, exportText))
      : null,
    // P2 版本 diff 视图（BKN bkns/diff 配对语义：id → lineage → name）
    h(
      Card,
      { title: t('verDiffTitle') },
      h(
        Row,
        { label: t('verDiffTitle') },
        h('span', { className: 'ow-note' },
          diffA ? `A: ${diffA.name}@${diffA.version}` : `A: ${t('verDiffUnpaired')}`,
          ' / ',
          diffB ? `B: ${diffB.name}@${diffB.version}` : `B: ${t('verDiffUnpaired')}`,
        ),
        h(Button, {
          kind: 'default',
          disabled: !!busy || !diffA || !diffB || diffA.name !== diffB.name,
          onClick: () =>
            void (async () => {
              if (!modelApi || !diffA || !diffB) return
              setBusy('diff')
              setError('')
              try {
                const r = unwrap<{ pairs: typeof diffPairs }>(
                  await modelApi.diffVersions({ name: diffA.name, versionA: diffA.version, versionB: diffB.version }),
                )
                setDiffPairs(r.pairs)
              } catch (e) {
                setError(errText(e))
              } finally {
                setBusy('')
              }
            })(),
        }, busy === 'diff' ? t('busy') : t('verDiffRun')),
      ),
      diffPairs.length > 0
        ? h(Table, {
            columns: [
              { key: 'kind', label: t('verDiffKind'), renderer: (r) => String(r['kind'] ?? '') },
              {
                key: 'via',
                label: t('verDiffVia'),
                renderer: (r) => {
                  const via = String(r['via'])
                  const label = via === 'id' ? t('verDiffViaId') : via === 'lineage' ? t('verDiffViaLineage') : via === 'name' ? t('verDiffViaName') : t('verDiffUnpaired')
                  const warn = r['warn']
                  return typeof warn === 'string' && warn !== '' ? [label, warn] : label
                },
              },
              { key: 'sideA', label: t('verDiffSideA'), renderer: (r) => String(r['sideA'] ?? '') },
              { key: 'sideB', label: t('verDiffSideB'), renderer: (r) => String(r['sideB'] ?? '') },
            ],
            rows: diffPairs.map((p) => ({
              kind: p.kind,
              via: p.via,
              // 多子节点 td 的警示后缀（无警示为空串，不产生额外节点）
              warn: p.lineageUnfulfilled?.length ? ` ⚠ ${t('verDiffLineageUnfulfilled')}: ${p.lineageUnfulfilled.join('、')}` : '',
              // lineage 报告（BKN）：声明随行上墙——有声明才落标记，无声明不虚构
              sideA: p.a ? `${p.a.id}${p.a.name ? `（${p.a.name}）` : ''}${p.a.lineageOf ? ` [${t('verDiffLineageOf')} ${p.a.lineageOf}]` : ''}` : t('verDiffUnpaired'),
              sideB: p.b ? `${p.b.id}${p.b.name ? `（${p.b.name}）` : ''}${p.b.lineageOf ? ` [${t('verDiffLineageOf')} ${p.b.lineageOf}]` : ''}` : t('verDiffUnpaired'),
            })),
          })
        : null,
    ),
    h(
      Card,
      { title: t('importBtn') },
      h('p', { className: 'ow-note' }, t('importHint')),
      h(Textarea, {
        
        value: importText,
        onChange: (e: { target: { value: string } }) => setImportText(e.target.value),
      }),
      h(Button,
        {
          kind: 'default',
          disabled: !!busy || !importText.trim(),
          onClick: () =>
            void call('import', async () => {
              const archive = JSON.parse(importText) as { meta: unknown; files: Record<string, string> }
              unwrap(await api!.importVersion({ archive }))
              setImportText('')
            }),
        },
        t('importBtn'),
      ),
    ),
  )
}
