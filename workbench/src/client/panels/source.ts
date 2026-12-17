import { h, useState, useEffect } from '../react'
import type { ReactNode } from '../types'
import type { Ctx } from '../types'
import { Tag, ErrorBanner, OkBanner, Loading, Field, Button, Stat, Input, Select, Textarea, Table } from '../ui'
import { unwrap, errText } from '../helpers'
import { C } from '../../ui-kit/tokens'

/* ═══════════════════════════════════════════════════════════════════════════
 * 接入（api-to-plugin S2.6 薄面板）：采样表 / 映射预览诊断表 / 生成 / 回放
 * 只读展示 + 按钮转发 ontoSource wire，不实现第二套业务逻辑。
 * ═══════════════════════════════════════════════════════════════════════════ */

interface VersionRow {
  name: string
  version: string
  status: string
  dir: string
}

type ProbeField = { types: string[]; nonNull: number; samples: unknown[] }
type ProbeReport = Record<string, { rows: number; fields: Record<string, ProbeField> }>
type Issue = { level?: string; code?: string; where?: string; message?: string }
type Evidence = { feature: string; verdict: string; basis: string }

export function SourcePanel(props: {
  t: (k: string) => string
  apis: Ctx
  selected: { name: string; version: string } | null
}) {
  const { t, apis, selected } = props
  const [versions, setVersions] = useState<VersionRow[]>([])
  const [pick, setPick] = useState('')
  const [dir, setDir] = useState('')
  const [apiSources, setApiSources] = useState<Array<{ id: string; name: string; hasShape: boolean }>>([])
  const [scenarios, setScenarios] = useState<Array<{ id: string; name: string }>>([])
  const [sourceId, setSourceId] = useState('')
  const [scenarioId, setScenarioId] = useState('')
  const [url, setUrl] = useState('')
  const [jsonText, setJsonText] = useState('')
  const [samples, setSamples] = useState('50')
  const [collectionsText, setCollectionsText] = useState('')
  const [outDir, setOutDir] = useState('gen/plugin')
  const [force, setForce] = useState(false)
  const [fixturePath, setFixturePath] = useState('')
  const [check, setCheck] = useState(true)
  const [scopeTypesText, setScopeTypesText] = useState('')
  const [againstDir, setAgainstDir] = useState('')
  const [writeExpected, setWriteExpected] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [probe, setProbe] = useState<{ origin: string; probe: ProbeReport } | null>(null)
  const [preview, setPreview] = useState<Record<string, unknown> | null>(null)
  const [explore, setExplore] = useState<Record<string, unknown> | null>(null)
  const [gen, setGen] = useState<{ outDir: string; files: string[]; warnings: string[] } | null>(null)
  const [replay, setReplay] = useState<Record<string, unknown> | null>(null)

  // 包列表；共享选中同步进本面板（选包：列表行的 dir 即工作区版本目录）
  useEffect(() => {
    const api = apis.remote['ontoWorkspace']
    if (!api) return
    void (async () => {
      try {
        const rows = unwrap<VersionRow[]>(await api.listVersions())
        const list = Array.isArray(rows) ? rows : []
        setVersions(list)
        setPick((cur) => {
          if (cur !== '') return cur
          const s = selected ? `${selected.name}@${selected.version}` : ''
          const hit = list.some((v) => `${v.name}@${v.version}` === s)
          return hit ? s : list.length > 0 ? `${list[0].name}@${list[0].version}` : ''
        })
      } catch (e) {
        setError(errText(e))
      }
    })()
  }, [apis, selected])

  // 选包 → 版本目录 + apiSources / scenarios（源模型只读）
  useEffect(() => {
    const api = apis.remote['ontoModel']
    const row = versions.find((v) => `${v.name}@${v.version}` === pick)
    if (!api || !row) return
    setDir(row.dir)
    void (async () => {
      try {
        const out = unwrap<{ pkg: Record<string, unknown> }>(await api.load({ name: row.name, version: row.version }))
        const pkg = (out.pkg ?? {}) as {
          apiSources?: Array<{ id: string; name?: string; shape?: unknown }>
          scenarios?: Array<{ id: string; name?: string }>
        }
        const srcs = (pkg.apiSources ?? []).map((s) => ({ id: s.id, name: s.name ?? s.id, hasShape: s.shape !== undefined }))
        setApiSources(srcs)
        setScenarios((pkg.scenarios ?? []).map((s) => ({ id: s.id, name: s.name ?? s.id })))
        setSourceId((cur) => (srcs.some((s) => s.id === cur) ? cur : (srcs.find((s) => s.hasShape) ?? srcs[0])?.id ?? ''))
        setScenarioId((cur) =>
          (pkg.scenarios ?? []).some((s) => s.id === cur) ? cur : ((pkg.scenarios ?? [])[0]?.id ?? ''),
        )
      } catch (e) {
        setApiSources([])
        setScenarios([])
        setError(errText(e))
      }
    })()
  }, [apis, versions, pick])

  const act = async (label: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(label)
    setError('')
    setInfo('')
    try {
      await fn()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy('')
    }
  }

  /** 取数载荷：url 与粘贴 JSON 二选一（其余参数直通 wire，校验在后端同口径）。 */
  const samplePayload = (): Record<string, unknown> => {
    const payload: Record<string, unknown> = { dir, sourceId }
    const u = url.trim()
    const j = jsonText.trim()
    if (u !== '' && j !== '') throw new Error(t('srcUrlOrJson'))
    if (u !== '') payload['url'] = u
    else if (j !== '') payload['data'] = JSON.parse(j)
    else throw new Error(t('srcNeedInput'))
    const n = Number(samples)
    if (samples.trim() !== '' && Number.isFinite(n)) payload['samples'] = n
    const cs = collectionsText.split(',').map((s) => s.trim()).filter((s) => s !== '')
    if (cs.length > 0) payload['collections'] = cs
    return payload
  }

  const doProbe = (): void => {
    const api = apis.remote['ontoSource']
    if (!api) return
    void act('probe', async () => {
      setProbe(unwrap(await api.probe(samplePayload())))
    })
  }

  const doPreview = (): void => {
    const api = apis.remote['ontoSource']
    if (!api) return
    void act('preview', async () => {
      setPreview(unwrap(await api.preview(samplePayload())))
    })
  }

  // ontoSource.explore（只读探查）：probe + 源映射建议 + 预览诊断 + 属性覆盖（不写包不做 queue）
  const doExplore = (): void => {
    const api = apis.remote['ontoSource']
    if (!api) return
    void act('explore', async () => {
      setExplore(unwrap(await api.explore(samplePayload())))
    })
  }

  const doGenerate = (): void => {
    const api = apis.remote['ontoSource']
    if (!api) return
    void act('generate', async () => {
      setGen(unwrap(await api.generate({ dir, scenarioId, sourceId, outDir: outDir.trim(), force })))
    })
  }

  const doReplay = (): void => {
    const api = apis.remote['ontoSource']
    if (!api) return
    void act('replay', async () => {
      const request: Record<string, unknown> = { dir, scenarioId, check, writeExpected }
      if (fixturePath.trim() !== '') request['fixturePath'] = fixturePath.trim()
      if (againstDir.trim() !== '') request['againstDir'] = againstDir.trim()
      const st = scopeTypesText.split(',').map((s) => s.trim()).filter((s) => s !== '')
      if (st.length > 0) request['scopeTypes'] = st
      const out = unwrap<{ report: Record<string, unknown> }>(await api.replay(request))
      setReplay(out.report)
    })
  }

  const sel = { padding: '5px 8px', borderRadius: 8, border: `1px solid ${C.lineStrong}`, fontSize: 12.5, background: C.bgSurface, color: 'inherit' }

  const issueTable = (issues: Issue[]): ReactNode =>
    h(Table, {
      columns: [
        {
          key: 'code',
          label: 'code',
          renderer: (r) => h(Tag, { text: String(r['code'] ?? ''), tone: r['level'] === 'error' ? 'err' : r['level'] === 'warn' ? 'warn' : undefined }),
        },
        { key: 'where', label: 'where', className: 'ow-mono' },
        { key: 'message', label: 'message' },
      ],
      rows: issues.map((i) => ({ code: i.code ?? '', level: i.level, where: i.where ?? '', message: i.message ?? '' })),
      emptyRow: false,
    })

  const probeNode = probe
    ? h(
        'div',
        { key: 'probe' },
        h('div', { className: 'ow-label' }, t('srcProbeBtn')),
        h('p', { className: 'ow-note' }, `${t('srcOrigin')}: ${probe.origin}`),
        ...Object.entries(probe.probe).map(([c, rep]) =>
          h(
            'div',
            { key: c },
            h('div', { className: 'ow-row' },
              h('b', null, c),
              h(Stat, {}, `${t('srcRows')}: ${rep.rows}`)),
            h(Table, {
              columns: [
                { key: 'field', label: t('srcField'), className: 'ow-mono' },
                { key: 'types', label: t('srcTypes') },
                { key: 'nonNull', label: t('srcNonNull') },
                { key: 'samples', label: t('srcSampleVals'), className: 'ow-mono' },
              ],
              rows: Object.entries(rep.fields).map(([f, fr]) => ({
                field: f,
                types: fr.types.join(' | '),
                nonNull: String(fr.nonNull),
                samples: fr.samples.map((s) => truncate(s)).join(' , '),
              })),
              rowKey: (r) => String(r['field']),
              emptyRow: false,
            }),
          ),
        ),
      )
    : null

  const pv = preview as {
    origin?: string
    counts?: { objects?: number; relations?: number; candidates?: number; behaviors?: number; byCollection?: Record<string, number> }
    diagnostics?: Issue[]
    evidence?: Evidence[]
    businessWindow?: { from: string; to: string }
  } | null
  const pvEvidence = pv?.evidence ?? []

  const previewNode = pv
    ? h(
        'div',
        { key: 'preview' },
        h('div', { className: 'ow-label' }, t('srcPreviewBtn')),
        h('p', { className: 'ow-note' }, `${t('srcOrigin')}: ${pv.origin ?? ''}`),
        h('div', { className: 'ow-row' },
          h(Stat, {}, `${t('srcCounts')}: O ${pv.counts?.objects ?? 0} / R ${pv.counts?.relations ?? 0} / C ${pv.counts?.candidates ?? 0} / B ${pv.counts?.behaviors ?? 0}`),
          h(Stat, {}, `${t('srcWindow')}: ${pv.businessWindow?.from ?? ''} ~ ${pv.businessWindow?.to ?? ''}`)),
        h('div', { className: 'ow-label' }, t('srcDiagnostics')),
        (pv.diagnostics ?? []).length === 0
          ? h('p', { className: 'ow-note' }, '—')
          : issueTable(pv.diagnostics ?? []),
        h('div', { className: 'ow-label' }, t('srcEvidence')),
        pvEvidence.length === 0
          ? h('p', { className: 'ow-note' }, '—')
          : h(Table, {
              columns: [
                { key: 'feature', label: t('srcFeature'), className: 'ow-mono', renderer: (_, k) => pvEvidence[k].feature },
                {
                  key: 'verdict',
                  label: t('srcVerdict'),
                  renderer: (_, k) => h(Tag, { text: pvEvidence[k].verdict, tone: pvEvidence[k].verdict === 'ready' ? 'ok' : 'warn' }),
                },
                { key: 'basis', label: t('srcBasis'), renderer: (_, k) => pvEvidence[k].basis },
              ],
              rows: pvEvidence.map((e) => ({ ...e })),
            }),
      )
    : null

  const ex = explore as {
    origin?: string
    suggestions?: Array<{
      collection: string
      rows: number
      objectType: string
      map: { idTemplate?: string; timeField?: string }
      idField?: string
      basis?: string[]
      confidence?: number
    }>
    preview?: { diagnostics?: Issue[] }
    coverage?: Array<{ objectType: string; total: number; mapped: number; unmapped: number; requiredMissing: string[] }>
    gaps?: string[]
  } | null
  const exSuggestions = ex?.suggestions ?? []
  const exCoverage = ex?.coverage ?? []

  const exploreNode = ex
    ? h(
        'div',
        { key: 'explore' },
        h('div', { className: 'ow-label' }, t('srcExploreTitle')),
        h('p', { className: 'ow-note' }, `${t('srcOrigin')}: ${ex.origin ?? ''}`),
        h('div', { className: 'ow-label' }, t('srcExploreBtn')),
        exSuggestions.length === 0
          ? h('p', { className: 'ow-note' }, '—')
          : h(Table, {
              columns: [
                { key: 'collection', label: t('srcExploreCollection'), className: 'ow-mono' },
                { key: 'rows', label: t('srcRows') },
                { key: 'objectType', label: t('srcExploreObjectType'), className: 'ow-mono' },
                { key: 'idTemplate', label: t('srcExploreIdTemplate'), className: 'ow-mono' },
                { key: 'timeField', label: t('srcExploreTimeField'), className: 'ow-mono' },
                { key: 'confidence', label: t('srcExploreConfidence') },
                { key: 'basis', label: t('srcExploreBasis') },
              ],
              rows: exSuggestions.map((s) => ({
                collection: s.collection,
                rows: String(s.rows),
                objectType: s.objectType,
                idTemplate: s.map.idTemplate ?? '',
                timeField: s.map.timeField ?? '—',
                confidence: String(s.confidence ?? ''),
                basis: (s.basis ?? []).join('；'),
              })),
            }),
        h('div', { className: 'ow-label' }, t('srcExploreCoverage')),
        exCoverage.length === 0
          ? h('p', { className: 'ow-note' }, '—')
          : h(Table, {
              columns: [
                { key: 'objectType', label: t('srcExploreObjectType'), className: 'ow-mono' },
                { key: 'counts', label: `${t('srcExploreTotal')} / ${t('srcExploreMapped')} / ${t('srcExploreUnmapped')}` },
                { key: 'requiredMissing', label: t('srcExploreRequiredMissing'), className: 'ow-mono' },
              ],
              rows: exCoverage.map((c) => ({
                objectType: c.objectType,
                counts: `${c.total} / ${c.mapped} / ${c.unmapped}`,
                requiredMissing: c.requiredMissing.length > 0 ? c.requiredMissing.join(', ') : '—',
              })),
            }),
        (ex.preview?.diagnostics ?? []).length > 0
          ? h('div', null, h('div', { className: 'ow-label' }, t('srcDiagnostics')), issueTable(ex.preview?.diagnostics ?? []))
          : null,
        (ex.gaps ?? []).length > 0
          ? h('div', null, h('div', { className: 'ow-label' }, t('srcExploreGaps')), ...(ex.gaps ?? []).map((g, k) => h('p', { key: k, className: 'ow-note' }, g)))
          : null,
      )
    : null

  const genNode = gen
    ? h(
        'div',
        { key: 'gen' },
        h('div', { className: 'ow-label' }, t('srcGenerateBtn')),
        h('p', { className: 'ow-note' }, gen.outDir),
        h('div', { className: 'ow-label' }, t('srcFiles')),
        h('div', { className: 'ow-mono' }, gen.files.join('  ')),
        gen.warnings.length > 0
          ? h('div', null, h('div', { className: 'ow-label' }, t('srcWarnings')), ...gen.warnings.map((w, k) => h('p', { key: k, className: 'ow-note' }, w)))
          : null,
      )
    : null

  const rp = replay as {
    scenarioId?: string
    counts?: Record<string, number>
    diagnostics?: Issue[]
    result?: { candidates?: unknown[]; excluded?: unknown[]; auditPassed?: boolean }
    comparison?: { ok: boolean; diffs: Array<{ where: string; expected: string; actual: string }> }
    scopedOut?: { objectTypes: string[]; objectsDropped: number; candidatesDropped: number }
    against?: Record<string, unknown>
  } | null
  const rpDiffs = rp?.comparison?.diffs ?? []

  const replayNode = rp
    ? h(
        'div',
        { key: 'replay' },
        h('div', { className: 'ow-label' }, t('srcReplayBtn')),
        h('div', { className: 'ow-row' },
          h(Stat, {}, `${t('srcCounts')}: ${JSON.stringify(rp.counts ?? {})}`),
          rp.result ? h(Stat, {}, `audit=${String(rp.result.auditPassed)} / humanReviewRequired=true`) : null,
          rp.scopedOut
            ? h(Stat, {}, `${t('srcScopedOut')}: ${rp.scopedOut.objectTypes.join(',')} (-${rp.scopedOut.objectsDropped}/-${rp.scopedOut.candidatesDropped})`)
            : null),
        rp.comparison
          ? h('div', null,
              h(Tag, { text: rp.comparison.ok ? t('srcCheckOk') : t('srcCheckFail'), tone: rp.comparison.ok ? 'ok' : 'err' }),
              rp.comparison.diffs.length > 0
                ? h(Table, {
                    columns: [
                      { key: 'where', label: t('srcDiffs'), className: 'ow-mono' },
                      { key: 'expected', label: 'expected', className: 'ow-mono' },
                      { key: 'actual', label: 'actual', className: 'ow-mono' },
                    ],
                    rows: rpDiffs.map((d) => ({ where: d.where, expected: d.expected, actual: d.actual })),
                  })
                : null)
          : null,
        (rp.diagnostics ?? []).length > 0
          ? h('div', null, h('div', { className: 'ow-label' }, t('srcDiagnostics')), issueTable(rp.diagnostics ?? []))
          : null,
        rp.against
          ? h('div', null,
              h('div', { className: 'ow-label' }, t('srcAgainst')),
              h('p', { className: 'ow-mono' }, JSON.stringify(rp.against)))
          : null,
      )
    : null

  return h(
    'div',
    { className: 'ow-card' },
    h('h3', { className: 'ow-h2' }, t('srcTitle')),
    h('p', { className: 'ow-note' }, t('srcHint')),
    h('div', { className: 'ow-row' }, h(Loading, { text: busy ? `${t('busy')} (${busy})` : '' })),
    h(ErrorBanner, { text: error }),
    h(OkBanner, { text: info }),
    // 选包 / 数据源 / 场景
    h(
      'div',
      { className: 'ow-row' },
      h(Field, { label: t('srcPackage') },
        h(Select, {  value: pick, onChange: (e: { target: { value: string } }) => setPick(e.target.value), style: sel },
          ...versions.map((v) => h('option', { key: `${v.name}@${v.version}`, value: `${v.name}@${v.version}` }, `${v.name}@${v.version}（${v.status}）`)))),
      h(Field, { label: t('srcSource') },
        h(Select, {  value: sourceId, onChange: (e: { target: { value: string } }) => setSourceId(e.target.value), style: sel },
          ...apiSources.map((s) => h('option', { key: s.id, value: s.id }, s.hasShape ? s.name : `${s.name}（no shape）`)))),
      h(Field, { label: t('srcScenario') },
        h(Select, {  value: scenarioId, onChange: (e: { target: { value: string } }) => setScenarioId(e.target.value), style: sel },
          ...scenarios.map((s) => h('option', { key: s.id, value: s.id }, s.name)))),
    ),
    // 样本输入
    h(
      'div',
      { className: 'ow-row' },
      h(Field, { label: t('srcUrl') },
        h(Input, {  value: url, placeholder: 'http://…', onChange: (e: { target: { value: string } }) => setUrl(e.target.value) })),
      h(Field, { label: t('srcSamples') },
        h(Input, {  value: samples, onChange: (e: { target: { value: string } }) => setSamples(e.target.value) })),
      h(Field, { label: t('srcCollections') },
        h(Input, {  value: collectionsText, placeholder: 'bins,alerts', onChange: (e: { target: { value: string } }) => setCollectionsText(e.target.value) })),
    ),
    h(Field, { label: t('srcJson') },
      h(Textarea, {
        
        style: { minHeight: 72 },
        value: jsonText,
        placeholder: '{ "bins": [ … ] }',
        onChange: (e: { target: { value: string } }) => setJsonText(e.target.value),
      })),
    h(
      'div',
      { className: 'ow-row' },
      h(Button, { kind: 'default', disabled: !!busy, onClick: doProbe }, busy === 'probe' ? t('busy') : t('srcProbeBtn')),
      h(Button, { kind: 'default', disabled: !!busy, onClick: doPreview }, busy === 'preview' ? t('busy') : t('srcPreviewBtn')),
      h(Button, { kind: 'default', disabled: !!busy, onClick: doExplore }, busy === 'explore' ? t('busy') : t('srcExploreBtn')),
    ),
    // 生成 / 回放选项 + 按钮
    h(
      'div',
      { className: 'ow-row' },
      h(Field, { label: t('srcOutDir') },
        h(Input, {  value: outDir, onChange: (e: { target: { value: string } }) => setOutDir(e.target.value) })),
      h('label', { className: 'ow-note', style: { display: 'flex', gap: 6, alignItems: 'center' } },
        h('input', { type: 'checkbox', checked: force, onChange: (e: { target: { checked: boolean } }) => setForce(e.target.checked) }),
        t('srcForce')),
    ),
    h(
      'div',
      { className: 'ow-row' },
      h(Field, { label: t('srcFixturePath') },
        h(Input, {  value: fixturePath, onChange: (e: { target: { value: string } }) => setFixturePath(e.target.value) })),
      h(Field, { label: t('srcScopeTypes') },
        h(Input, {  value: scopeTypesText, onChange: (e: { target: { value: string } }) => setScopeTypesText(e.target.value) })),
      h(Field, { label: t('srcAgainstDir') },
        h(Input, {  value: againstDir, onChange: (e: { target: { value: string } }) => setAgainstDir(e.target.value) })),
    ),
    h(
      'div',
      { className: 'ow-row' },
      h('label', { className: 'ow-note', style: { display: 'flex', gap: 6, alignItems: 'center' } },
        h('input', { type: 'checkbox', checked: check, onChange: (e: { target: { checked: boolean } }) => setCheck(e.target.checked) }),
        t('srcCheck')),
      h('label', { className: 'ow-note', style: { display: 'flex', gap: 6, alignItems: 'center' } },
        h('input', { type: 'checkbox', checked: writeExpected, onChange: (e: { target: { checked: boolean } }) => setWriteExpected(e.target.checked) }),
        t('srcWriteExpected')),
      h(Button, { kind: 'default', disabled: !!busy, onClick: doGenerate }, busy === 'generate' ? t('busy') : t('srcGenerateBtn')),
      h(Button, { kind: 'default', disabled: !!busy, onClick: doReplay }, busy === 'replay' ? t('busy') : t('srcReplayBtn')),
    ),
    probeNode,
    previewNode,
    exploreNode,
    genNode,
    replayNode,
  )
}

/** 样例值截断展示（JSON 序列化后限长）。 */
function truncate(v: unknown): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s === undefined ? '' : s.length > 48 ? `${s.slice(0, 48)}…` : s
}
