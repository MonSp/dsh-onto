import { h, useState, useEffect, useCallback, useMemo, useRef, Fragment } from '../react'
import type { ReactNode } from '../types'
import type { Ctx } from '../types'
import { Tag, Row, Card, ErrorBanner, OkBanner, Loading, Field, PipelineView, Button, Input, Textarea, Table } from '../ui'
import { unwrap, errText, fmt } from '../helpers'

export interface VersionRow {
  name: string
  version: string
  status: string
  domain: string
  dir: string
}

type StatusFilter = 'ALL' | 'DRAFT' | 'IN_REVIEW' | 'ISSUED'
type ImportArchive = { meta: unknown; files: Record<string, string> }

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
  const [importText, setImportText] = useState('')
  const [exportText, setExportText] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [okMsg, setOkMsg] = useState('')
  // P0-3 二轮深比：认证三态徽章（name@version → rollup）
  const [certMap, setCertMap] = useState<Record<string, { status: string; certified: number; total: number }>>({})
  // P2 二轮深比：版本 diff（A/B 选择 + 配对结果）
  const [diffA, setDiffA] = useState<{ name: string; version: string } | null>(null)
  const [diffB, setDiffB] = useState<{ name: string; version: string } | null>(null)
  const [diffPairs, setDiffPairs] = useState<Array<{ kind: string; via: string; lineageUnfulfilled?: string[]; a: { id: string; name?: string; lineageOf?: string } | null; b: { id: string; name?: string; lineageOf?: string } | null }>>([])
  // P2 批二 W4：状态筛选（默认全部）+ 搜索 + 行内 ⋯ 展开 + 签发/Fork 模态 + 导入文件预览
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL')
  const [query, setQuery] = useState('')
  const [openKey, setOpenKey] = useState('')
  const [issueFor, setIssueFor] = useState<VersionRow | null>(null)
  const [issueBy, setIssueBy] = useState('')
  const [forkFor, setForkFor] = useState<VersionRow | null>(null)
  const [forkTo, setForkTo] = useState('')
  const [importPreview, setImportPreview] = useState<{ label: string; fileCount: number; archive: ImportArchive } | null>(null)
  const [importFileErr, setImportFileErr] = useState('')
  const [importFileKey, setImportFileKey] = useState(0)
  const [importAdvOpen, setImportAdvOpen] = useState(false)
  // 导入文件读取代次：连选竞态 + 卸载防护（在途读取完成即比对，代次不符丢弃）
  const importGen = useRef(0)
  useEffect(() => () => {
    importGen.current++
  }, [])

  const api = apis.remote['ontoWorkspace']
  const modelApi = apis.remote['ontoModel']

  // 认证三态徽章：挂载/版本表变化时拉 rollup（wire 单点口径，防客户端双实现漂移）
  useEffect(() => {
    if (!modelApi) return
    let alive = true
    void (async () => {
      const entries = await Promise.all(versions.map(async (v) => {
        try {
          const c = unwrap<{ status: string; certified: number; total: number }>(
            await modelApi.certificationSummary({ name: v.name, version: v.version }),
          )
          return [`${v.name}@${v.version}`, { status: c.status, certified: c.certified, total: c.total }] as const
        } catch {
          /* 旧包无认证面 → 徽章缺省不显示（零回归） */
          return null
        }
      }))
      if (!alive) return
      const out: Record<string, { status: string; certified: number; total: number }> = {}
      for (const e of entries) if (e !== null) out[e[0]] = e[1]
      setCertMap(out)
    })()
    return () => {
      alive = false
    }
  }, [modelApi, versions])

  const call = useCallback(
    async (label: string, fn: () => Promise<unknown>, okText?: string) => {
      if (!api) {
        setError('remote ontoWorkspace missing')
        return
      }
      setBusy(label)
      setError('')
      setOkMsg('')
      try {
        await fn()
        reload()
        if (okText !== undefined) setOkMsg(okText)
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    },
    [apis, reload],
  )

  const closeIssue = (): void => {
    setIssueFor(null)
    setIssueBy('')
  }
  const closeFork = (): void => {
    setForkFor(null)
    setForkTo('')
  }

  // 签发/Fork 模态：Esc 关闭（只关模态，不调 wire）
  useEffect(() => {
    if (!issueFor && !forkFor) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      setIssueFor(null)
      setIssueBy('')
      setForkFor(null)
      setForkTo('')
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [issueFor, forkFor])

  const onPickImportFile = (file: File | null): void => {
    // 请求代次（清理批-1）：极快连选 A/B 时旧读取晚到不得覆盖新预览；卸载即废止在途读取
    const gen = ++importGen.current
    setImportFileErr('')
    setImportPreview(null)
    if (!file) return
    void (async () => {
      try {
        const text = await file.text()
        if (gen !== importGen.current) return
        const parsed = JSON.parse(text) as unknown
        const obj = parsed as { meta?: unknown; files?: unknown } | null
        // 形状校验补齐不对称（清理批-2）：meta 排除数组、files 值须全为字符串（wire 端行为不动）
        const metaOk = obj !== null && typeof obj === 'object' && obj.meta !== null && typeof obj.meta === 'object' && !Array.isArray(obj.meta)
        const filesOk = obj !== null && typeof obj === 'object' && obj.files !== null && typeof obj.files === 'object' && !Array.isArray(obj.files)
        const filesStrOk = filesOk && Object.values(obj!.files as Record<string, unknown>).every((v) => typeof v === 'string')
        if (!metaOk || !filesOk || !filesStrOk) {
          setImportFileErr(t('importInvalid'))
          return
        }
        const meta = obj!.meta as { name?: unknown; version?: unknown }
        const files = obj!.files as Record<string, string>
        const mn = typeof meta.name === 'string' && meta.name !== '' ? meta.name : '?'
        const mv = typeof meta.version === 'string' && meta.version !== '' ? meta.version : '?'
        setImportPreview({
          label: `${mn}@${mv}`,
          fileCount: Object.keys(files).length,
          archive: { meta: obj!.meta, files },
        })
      } catch (e) {
        if (gen !== importGen.current) return
        setImportFileErr(errText(e))
      }
    })()
  }

  const q = query.trim().toLowerCase()
  const filtered = versions.filter((v) =>
    (statusFilter === 'ALL' || v.status === statusFilter)
    && (q === '' || v.name.toLowerCase().includes(q) || v.domain.toLowerCase().includes(q)))
  const columns = [
    { key: 'name', label: t('name') },
    { key: 'version', label: t('version') },
    { key: 'domain', label: t('domain') },
    { key: 'status', label: t('status') },
    { key: 'actions', label: t('actions') },
  ]

  const tableBody: ReactNode[] = filtered.length === 0
    ? [h('tr', { key: 'empty' }, h('td', { colSpan: columns.length }, t('empty')))]
    : filtered.map((v) => {
        const key = `${v.name}@${v.version}`
        const expanded = openKey === key
        const cert = certMap[key]
        const certNode = (() => {
          // P0-3 认证三态徽章（wire rollup 单点口径）
          if (!cert) return null
          const label = cert.status === 'certified' ? t('certCertified') : cert.status === 'partial' ? t('certPartial') : t('certPending')
          return h(Tag, {
            key: 'cert',
            text: `${t('certTitle')}: ${label} ${cert.certified}/${cert.total}`,
            tone: cert.status === 'certified' ? 'ok' : cert.status === 'partial' ? 'warn' : undefined,
          })
        })()
        const row = h(
          'tr',
          null,
          h('td', null, v.name),
          h('td', null, v.version),
          h('td', null, v.domain),
          h(
            'td',
            null,
            h(Tag, {
              text: v.status,
              tone: v.status === 'ISSUED' ? 'ok' : v.status === 'IN_REVIEW' ? 'warn' : undefined,
            }),
            props.selected && props.selected.name === v.name && props.selected.version === v.version
              ? h(Tag, { text: t('currentPkg'), tone: 'ok' })
              : null,
            certNode,
          ),
          h(
            'td',
            null,
            h(
              'div',
              { className: 'ow-row' },
              // 选择：每行常显（J7 exact「选择」契约）
              h(Button, {
                kind: 'ghost',
                onClick: () => props.setSelected({ name: v.name, version: v.version }),
              }, t('select')),
              // 每行主操作按状态：DRAFT→提交评审（primary）；IN_REVIEW→签发（primary，开模态）；ISSUED 无额外主操作
              v.status === 'DRAFT'
                ? h(Button, {
                    kind: 'default',
                    disabled: !!busy,
                    onClick: () =>
                      void call('review', async () => {
                        unwrap(await api!.transition({ name: v.name, version: v.version, to: 'IN_REVIEW' }))
                      }, `${t('reviewSubmitted')}: ${v.name}@${v.version}`),
                  }, t('toReview'))
                : null,
              v.status === 'IN_REVIEW'
                ? h(Button, {
                    kind: 'primary',
                    disabled: !!busy,
                    title: t('issueBy'),
                    onClick: () => {
                      setError('')
                      setIssueBy('')
                      setIssueFor(v)
                    },
                  }, t('issue'))
                : null,
              // ISSUED 行直接给出 Fork 入口（tagline「改需 fork」与操作对齐，不必先展开 ⋯）
              v.status === 'ISSUED'
                ? h(Button, {
                    kind: 'default',
                    disabled: !!busy,
                    'data-e2e': 'row-fork',
                    onClick: () => {
                      setError('')
                      setForkTo('')
                      setForkFor(v)
                    },
                  }, t('fork'))
                : null,
              // 次要动作收进 ⋯（行内二级 tr 展开）
              h(Button, {
                kind: 'ghost',
                'aria-label': t('moreActions'),
                'aria-expanded': expanded,
                title: t('moreActions'),
                onClick: () => setOpenKey(expanded ? '' : key),
              }, '⋯'),
            ),
          ),
        )
        const extra = expanded
          ? h(
              'tr',
              { key: `${key}#x` },
              h(
                'td',
                { colSpan: columns.length },
                h(
                  'div',
                  { className: 'ow-row' },
                  h(Button, {
                    kind: 'ghost',
                    disabled: !!busy,
                    onClick: () => {
                      setError('')
                      setForkTo('')
                      setForkFor(v)
                    },
                  }, t('fork')),
                  h(Button, {
                    kind: 'ghost',
                    disabled: !!busy,
                    onClick: () =>
                      void call('export', async () => {
                        const r = unwrap<{ archive: unknown }>(await api!.exportVersion({ name: v.name, version: v.version }))
                        setExportText(JSON.stringify(r.archive, null, 2))
                      }),
                  }, t('exportBtn')),
                  // P2 版本 diff：A/B 选择（仿 run 两轮对比交互）
                  h(Button, {
                    kind: 'ghost',
                    onClick: () => setDiffA({ name: v.name, version: v.version }),
                  }, t('verDiffBtnA')),
                  h(Button, {
                    kind: 'ghost',
                    onClick: () => setDiffB({ name: v.name, version: v.version }),
                  }, t('verDiffBtnB')),
                ),
              ),
            )
          : null
        return h(Fragment, { key }, row, extra)
      })

  const issueModal = issueFor
    ? h(
        'div',
        {
          className: 'ow-confirm-mask',
          onClick: (e: { target: unknown; currentTarget: unknown }) => {
            if (e.target === e.currentTarget) closeIssue()
          },
        },
        h(
          'div',
          { className: 'ow-confirm', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': `${t('issue')}: ${issueFor.name}@${issueFor.version}` },
          h('b', { className: 'ow-confirm-title' }, `${t('issue')}: ${issueFor.name}@${issueFor.version}`),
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
          error ? h('p', { className: 'ow-note' }, error) : null,
          !issueBy.trim()
            ? h('p', { className: 'ow-note', 'data-e2e': 'issue-required-hint' }, t('issueNeedBy'))
            : null,
          h(
            'div',
            { className: 'ow-confirm-actions' },
            h(Button, { kind: 'ghost', disabled: !!busy, onClick: closeIssue }, t('cancel')),
            h(
              Button,
              {
                kind: 'danger',
                disabled: !!busy || !issueBy.trim(),
                onClick: () => {
                  const by = issueBy.trim()
                  const target = issueFor
                  if (!target || by === '') return
                  void call('issue', async () => {
                    unwrap(await api!.transition({ name: target.name, version: target.version, to: 'ISSUED', issuedBy: by }))
                    closeIssue()
                  }, `${t('issuedReceipt')}: ${target.name}@${target.version}（${by}）`)
                },
              },
              busy === 'issue' ? t('busy') : t('issue'),
            ),
          ),
        ),
      )
    : null

  const forkModal = forkFor
    ? h(
        'div',
        {
          className: 'ow-confirm-mask',
          onClick: (e: { target: unknown; currentTarget: unknown }) => {
            if (e.target === e.currentTarget) closeFork()
          },
        },
        h(
          'div',
          { className: 'ow-confirm', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': `${t('fork')}: ${forkFor.name}@${forkFor.version}` },
          h('b', { className: 'ow-confirm-title' }, `${t('fork')}: ${forkFor.name}@${forkFor.version}`),
          h('div', { className: 'ow-confirm-msg' }, t('forkPrompt')),
          h(Input, {
            autoFocus: true,
            'aria-label': t('version'),
            placeholder: t('version'),
            value: forkTo,
            onChange: (e: { target: { value: string } }) => setForkTo(e.target.value),
          }),
          error ? h('p', { className: 'ow-note' }, error) : null,
          h(
            'div',
            { className: 'ow-confirm-actions' },
            h(Button, { kind: 'ghost', disabled: !!busy, onClick: closeFork }, t('cancel')),
            h(
              Button,
              {
                kind: 'primary',
                disabled: !!busy || !forkTo.trim(),
                onClick: () => {
                  const to = forkTo.trim()
                  const target = forkFor
                  if (!target || to === '') return
                  void call('fork', async () => {
                    unwrap(await api!.forkVersion({ name: target.name, fromVersion: target.version, toVersion: to }))
                    closeFork()
                  }, `${t('forkedReceipt')}: ${target.name}@${to}`)
                },
              },
              busy === 'fork' ? t('busy') : t('fork'),
            ),
          ),
        ),
      )
    : null

  return h(
    'div',
    { className: 'ow-card' },
    h('h3', { className: 'ow-h2' }, t('tabPackages')),
    h('p', { className: 'ow-note' }, t('readme')),
    h(ErrorBanner, { text: error }),
    okMsg ? h(OkBanner, { text: okMsg }) : null,
    h(
      Row,
      { label: t('create') },
      h(Input, {  placeholder: t('name'), 'aria-label': t('name'), value: name, onChange: (e: { target: { value: string } }) => setName(e.target.value) }),
      h(Input, {  placeholder: t('version'), 'aria-label': t('version'), value: version, onChange: (e: { target: { value: string } }) => setVersion(e.target.value) }),
      h(Input, {  placeholder: t('domain'), 'aria-label': t('domain'), value: domain, onChange: (e: { target: { value: string } }) => setDomain(e.target.value) }),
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
    // 状态筛选 chips（默认全部；J7 第 1 屏需扫到 DRAFT 行）+ 名称/域搜索（本地过滤，不引入下拉控件）
    h(
      'div',
      { className: 'ow-row' },
      ...(['ALL', 'DRAFT', 'IN_REVIEW', 'ISSUED'] as const).map((s) =>
        h(Button, {
          key: s,
          kind: statusFilter === s ? 'primary' : 'ghost', 'aria-pressed': statusFilter === s,
          onClick: () => setStatusFilter(s),
        }, s === 'ALL' ? t('filterAll') : s),
      ),
      h(Input, {
        placeholder: t('pkgSearchPh'), 'aria-label': t('pkgSearchPh'),
        value: query,
        onChange: (e: { target: { value: string } }) => setQuery(e.target.value),
      }),
    ),
    // 版本表：children 手动行通道（每行可带「⋯」二级 tr；空态行保 td[colSpan] 结构）
    h(Table, { columns, children: tableBody }),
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
    // 导入（W4）：文件选择 + 解析校验预览 → 预览通过才可导入；原粘贴 JSON 收进「高级：粘贴 JSON」折叠区
    h(
      Card,
      { title: t('importBtn') },
      h(
        'div',
        { className: 'ow-row' },
        h(Input, {
          key: `imp-file-${importFileKey}`,
          type: 'file',
          accept: '.json',
          'aria-label': t('importPick'),
          style: { flex: 'none', minWidth: 260 },
          onChange: (e: { target: { files: FileList | null } }) => {
            const f = e.target.files && e.target.files.length > 0 ? e.target.files[0] : null
            onPickImportFile(f)
          },
        }),
        h(Button, {
          kind: 'default',
          disabled: !!busy || !importPreview,
          onClick: () =>
            void call('import', async () => {
              if (!importPreview) return
              unwrap(await api!.importVersion({ archive: importPreview.archive }))
              setImportPreview(null)
              setImportFileErr('')
              setImportFileKey((k) => k + 1)
            }),
        }, t('importBtn')),
      ),
      importFileErr ? h('p', { className: 'ow-note' }, importFileErr) : null,
      importPreview
        ? h('p', { className: 'ow-note' }, `${t('importPreview')}: ${importPreview.label} · ${t('importFiles')}: ${importPreview.fileCount}`)
        : null,
      h(
        'div',
        { className: 'ow-row' },
        h(Button, {
          kind: 'ghost',
          'aria-expanded': importAdvOpen,
          onClick: () => setImportAdvOpen((v) => !v),
        }, t('importAdvanced')),
      ),
      importAdvOpen
        ? h(
            'div',
            null,
            h('p', { className: 'ow-note' }, t('importHint')),
            h(Textarea, {
              value: importText, 'aria-label': t('importHint'),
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
          )
        : null,
    ),
    issueModal,
    forkModal,
  )
}
