import { h, useState, useEffect } from '../react'
import type { ReactNode } from '../types'
import type { Ctx } from '../types'
import { Tag, ErrorBanner, OkBanner, Loading, Field, Button, Stat, Input, Select, Textarea, Table, Steps } from '../ui'
import { pkgStatusLabel } from '../helpers'
import { unwrap, errText } from '../helpers'
import { C } from '../../ui-kit/tokens'

/* ═══════════════════════════════════════════════════════════════════════════
 * 接入（api-to-plugin）四步 Stepper（W9）：探测 → 映射预览 → 生成插件 → 回放。
 * 每步只展示本步输入/结果；主 CTA 引导下一步，上一步可回看（状态不丢）。
 * 只读展示 + 按钮转发 ontoSource wire，不实现第二套业务逻辑（explore 只读探查口径不变）。
 * 诊断分级折叠（W9）：错误/警告/提示分组折叠，错误级默认展开、提示级弱化。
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

/* ── 外部返回值兜底（坏数据不崩）：arr / isRec / rec / str ────────────────── */
const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const rec = (v: unknown): Record<string, unknown> => (isRec(v) ? v : {})
const str = (v: unknown): string => {
  if (typeof v === 'string') return v
  if (v === null || v === undefined) return ''
  try {
    return JSON.stringify(v) ?? String(v)
  } catch {
    return String(v)
  }
}

/** 结构化值展示（显示面）：标量直显、嵌套对象转键值串、数组逗号连接、空 → `—`；循环引用返回 `[cycle]`（只拦递归栈上的环，分支共享对象仍正常展开）。 */
function kvWalk(v: unknown, seen: WeakSet<object>): string {
  if (v === null || v === undefined || v === '') return '—'
  if (typeof v === 'object' && v !== null) {
    if (seen.has(v)) return '[cycle]'
    if (Array.isArray(v)) {
      seen.add(v)
      try {
        return v.length > 0 ? v.map((x) => kvWalk(x, seen)).join(', ') : '—'
      } finally {
        seen.delete(v)
      }
    }
    return kvSummaryWalk(v as Record<string, unknown>, seen)
  }
  return String(v)
}

function kvSummaryWalk(v: Record<string, unknown>, seen: WeakSet<object>): string {
  if (seen.has(v)) return '[cycle]'
  seen.add(v)
  try {
    const entries = Object.entries(v)
    if (entries.length === 0) return '—'
    return entries.map(([k, val]) => `${k}: ${kvWalk(val, seen)}`).join(' · ')
  } finally {
    seen.delete(v)
  }
}

/** 外层签名保持单参（可安全作回调传给 map，不会把下标误当 seen）；无循环时输出与旧实现逐字一致。 */
function kvValue(v: unknown): string {
  return kvWalk(v, new WeakSet<object>())
}

/** 结构化键值摘要：对象 → `k: v · k: v`；非对象/空对象 → `—`；循环引用 → `[cycle]`。 */
function kvSummary(v: unknown): string {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return '—'
  return kvSummaryWalk(v as Record<string, unknown>, new WeakSet<object>())
}

/** 回放差值单元格（显示面）：字符串原样；null/undefined → ''（保持 str 原语义）；对象/数组走结构化 kvValue；其它标量 String。 */
function diffVal(v: unknown): string {
  if (typeof v === 'string') return v
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') return kvValue(v)
  return String(v)
}

type DiagGroup = { key: 'err' | 'warn' | 'info'; labelKey: string; rows: Issue[]; defaultOpen: boolean }

/** 诊断三级分组（W9 分级折叠）：error/warn/info（未知 level 归 info）；仅错误级默认展开。 */
function groupDiagnostics(issues: unknown): DiagGroup[] {
  const toIssue = (r: Record<string, unknown>): Issue => ({
    level: typeof r['level'] === 'string' ? r['level'] : undefined,
    code: str(r['code']),
    where: str(r['where']),
    message: str(r['message']),
  })
  const rows = arr(issues).filter(isRec)
  const err = rows.filter((r) => r['level'] === 'error').map(toIssue)
  const warn = rows.filter((r) => r['level'] === 'warn').map(toIssue)
  const info = rows.filter((r) => r['level'] !== 'error' && r['level'] !== 'warn').map(toIssue)
  const out: DiagGroup[] = []
  if (err.length > 0) out.push({ key: 'err', labelKey: 'errors', rows: err, defaultOpen: true })
  if (warn.length > 0) out.push({ key: 'warn', labelKey: 'warnings', rows: warn, defaultOpen: false })
  if (info.length > 0) out.push({ key: 'info', labelKey: 'srcDiagInfo', rows: info, defaultOpen: false })
  return out
}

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
  // W9 四步 Stepper：0 探测 / 1 映射预览 / 2 生成插件 / 3 回放；诊断折叠态随步保留
  const [step, setStep] = useState(0)
  const [diagOpen, setDiagOpen] = useState<Record<string, boolean>>({})

  // 切换接入包：清空上一包的样本与探测/预览/探查结果，防异域样例串显
  useEffect(() => {
    setJsonText('')
    setCollectionsText('')
    setProbe(null)
    setPreview(null)
    setExplore(null)
    setGen(null)
    setReplay(null)
  }, [pick])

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
        const pkg = rec(out.pkg)
        const srcs = arr(pkg['apiSources']).filter(isRec).map((s) => {
          const id = str(s['id'])
          return { id, name: s['name'] == null ? id : str(s['name']), hasShape: s['shape'] !== undefined }
        })
        const scens = arr(pkg['scenarios']).filter(isRec).map((s) => {
          const id = str(s['id'])
          return { id, name: s['name'] == null ? id : str(s['name']) }
        })
        setApiSources(srcs)
        setScenarios(scens)
        setSourceId((cur) => (srcs.some((s) => s.id === cur) ? cur : (srcs.find((s) => s.hasShape) ?? srcs[0])?.id ?? ''))
        setScenarioId((cur) => (scens.some((s) => s.id === cur) ? cur : scens[0]?.id ?? ''))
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
          label: t('srcDiagCode'),
          renderer: (r) => h(Tag, { text: String(r['code'] ?? ''), tone: r['level'] === 'error' ? 'err' : r['level'] === 'warn' ? 'warn' : undefined }),
        },
        { key: 'where', label: t('srcDiagWhere'), className: 'ow-mono' },
        { key: 'message', label: t('srcDiagMsg') },
      ],
      rows: issues.map((i) => ({ code: i.code ?? '', level: i.level, where: i.where ?? '', message: i.message ?? '' })),
      emptyRow: false,
    })

  /** 诊断分级折叠（W9）：错误/警告/提示分组（W5 折叠形态）；错误级默认展开、提示级弱化。 */
  const diagSection = (issues: unknown, blockKey: string, emptyText?: string): ReactNode => {
    const groups = groupDiagnostics(issues)
    const label = h('div', { className: 'ow-label' }, t('srcDiagnostics'))
    if (groups.length === 0) {
      return emptyText === undefined ? null : h('div', null, label, h('p', { className: 'ow-note' }, emptyText))
    }
    return h(
      'div',
      null,
      label,
      ...groups.map((g) => {
        const dk = `${blockKey}:${g.key}`
        const open = diagOpen[dk] ?? (g.key === 'warn' || g.key === 'err' ? true : g.defaultOpen)
        const weak = g.key === 'info'
        return h(
          'div',
          { key: g.key },
          h(
            Button,
            {
              kind: 'ghost',
              'aria-expanded': open,
              onClick: () => setDiagOpen((m) => ({ ...m, [dk]: !(m[dk] ?? g.defaultOpen) })),
              style: {
                color: g.key === 'err' ? C.errFg : g.key === 'warn' ? C.warnFg : C.labelSecondary,
                ...(weak ? { opacity: 0.75 } : {}),
              },
            },
            h('span', { 'aria-hidden': true }, open ? '▾ ' : '▸ '),
            `${t(g.labelKey)} (${g.rows.length})`,
          ),
          open ? (weak ? h('div', { style: { opacity: 0.75 } }, issueTable(g.rows)) : issueTable(g.rows)) : null,
        )
      }),
    )
  }

  const probeNode = probe
    ? h(
        'div',
        { key: 'probe' },
        h('div', { className: 'ow-label' }, t('srcProbeBtn')),
        h('p', { className: 'ow-note' }, `${t('srcOrigin')}: ${str(probe.origin)}`),
        ...Object.entries(rec(probe.probe)).map(([c, repRaw]) => {
          const rep = rec(repRaw)
          return h(
            'div',
            { key: c },
            h('div', { className: 'ow-row' },
              h('b', null, c),
              h(Stat, {}, `${t('srcRows')}: ${str(rep.rows)}`)),
            h(Table, {
              columns: [
                { key: 'field', label: t('srcField'), className: 'ow-mono' },
                { key: 'types', label: t('srcTypes') },
                { key: 'nonNull', label: t('srcNonNull') },
                {
                  key: 'samples',
                  label: t('srcSampleVals'),
                  className: 'ow-mono',
                  renderer: (row) => h('span', { title: String(row['samplesFull'] ?? '') }, String(row['samples'] ?? '')),
                },
              ],
              rows: Object.entries(rec(rep.fields)).map(([f, frRaw]) => {
                const fr = rec(frRaw)
                return {
                  field: f,
                  types: arr(fr.types).map(str).join(' | '),
                  nonNull: str(fr.nonNull),
                  samples: arr(fr.samples).map(truncate).join(' , '),
                  samplesFull: arr(fr.samples).map((x) => kvValue(x)).join(' , '),
                }
              }),
              rowKey: (r) => String(r['field']),
              emptyRow: false,
            }),
          )
        }),
      )
    : null

  const pvCounts = rec(preview?.['counts'])
  const pvWindow = rec(preview?.['businessWindow'])
  const pvEvidence: Array<Record<string, unknown>> = arr(preview?.['evidence']).filter(isRec).map((e) => ({
    feature: str(e['feature']),
    verdict: str(e['verdict']),
    basis: str(e['basis']),
  }))

  const previewNode = preview
    ? h(
        'div',
        { key: 'preview' },
        h('div', { className: 'ow-label' }, t('srcPreviewBtn')),
        h('p', { className: 'ow-note' }, `${t('srcOrigin')}: ${str(preview['origin'])}`),
        h('div', { className: 'ow-row' },
          h(Stat, {}, `${t('srcCounts')}: O ${pvCounts['objects'] ?? 0} / R ${pvCounts['relations'] ?? 0} / C ${pvCounts['candidates'] ?? 0} / B ${pvCounts['behaviors'] ?? 0}`),
          h(Stat, {}, `${t('srcWindow')}: ${pvWindow['from'] ?? ''} ~ ${pvWindow['to'] ?? ''}`)),
        diagSection(preview['diagnostics'], 'preview', '—'),
        h('div', { className: 'ow-label' }, t('srcEvidence')),
        pvEvidence.length === 0
          ? h('p', { className: 'ow-note' }, '—')
          : h(Table, {
              columns: [
                { key: 'feature', label: t('srcFeature'), className: 'ow-mono' },
                {
                  key: 'verdict',
                  label: t('srcVerdict'),
                  renderer: (r) => h(Tag, { text: str(r['verdict']), tone: r['verdict'] === 'ready' ? 'ok' : 'warn' }),
                },
                { key: 'basis', label: t('srcBasis') },
              ],
              rows: pvEvidence.map((e) => ({ ...e })),
            }),
      )
    : null

  const humanizeGap = (raw: unknown): string => {
    let g = str(raw)
    g = g.replace(/confidence=([0-9.]+)\s*<\s*([0-9.]+)\s*→\s*[^；;]*(?:forcedReview)[^；;]*/g, (_m, c: string, min: string) =>
      t('srcConfBelow').replace('{c}', c).replace('{min}', min))
    g = g.replace(/forcedReview/g, t('termForcedReview'))
    g = g.replace(/confidence=/g, `${t('termConfidence')}=`)
    return g
  }
  const exSuggestions = arr(explore?.['suggestions']).filter(isRec)
  const exCoverage = arr(explore?.['coverage']).filter(isRec)
  const exGaps = arr(explore?.['gaps'])
  const exDiags = rec(explore?.['preview'])['diagnostics']

  const exploreNode = explore
    ? h(
        'div',
        { key: 'explore' },
        h('div', { className: 'ow-label' }, t('srcExploreTitle')),
        h('p', { className: 'ow-note' }, `${t('srcOrigin')}: ${(str(explore['origin']) === 'dataInline' || str(explore['origin']) === 'data:inline') ? t('srcOriginInline') : str(explore['origin'])}`),
        h('div', { className: 'ow-label' }, t('srcExploreBtn')),
        exSuggestions.length === 0
          ? h('p', { className: 'ow-note' }, t('srcExploreNoMap'))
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
              rows: exSuggestions.map((s) => {
                const m = rec(s['map'])
                return {
                  collection: str(s['collection']),
                  rows: str(s['rows']),
                  objectType: str(s['objectType']),
                  idTemplate: str(m['idTemplate']),
                  timeField: m['timeField'] ?? '—',
                  confidence: str(s['confidence'] ?? ''),
                  basis: arr(s['basis']).map(str).join('；'),
                }
              }),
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
                objectType: str(c['objectType']),
                counts: `${c['total']} / ${c['mapped']} / ${c['unmapped']}`,
                requiredMissing: arr(c['requiredMissing']).length > 0 ? arr(c['requiredMissing']).map(str).join(', ') : '—',
              })),
            }),
        diagSection(exDiags, 'explore'),
        exGaps.length > 0
          ? h('div', null, h('div', { className: 'ow-label' }, t('srcExploreGaps')), ...exGaps.map((g, k) => h('p', { key: k, className: 'ow-note' }, humanizeGap(g))))
          : null,
      )
    : null

  const genNode = gen
    ? h(
        'div',
        { key: 'gen' },
        h('div', { className: 'ow-label' }, t('srcGenerateBtn')),
        h('p', { className: 'ow-note' }, str(gen.outDir)),
        h('div', { className: 'ow-label' }, t('srcFiles')),
        h('div', { className: 'ow-mono' }, arr(gen.files).map(str).join('  ')),
        arr(gen.warnings).length > 0
          ? h('div', null, h('div', { className: 'ow-label' }, t('srcWarnings')), ...arr(gen.warnings).map((w, k) => h('p', { key: k, className: 'ow-note' }, str(w))))
          : null,
      )
    : null

  const rpResult = replay?.['result']
  const rpComparison = replay?.['comparison']
  const rpCompRec = rec(rpComparison)
  const rpDiffs = arr(rpCompRec['diffs']).filter(isRec)
  const rpScoped = rec(replay?.['scopedOut'])
  const rpAgainst = replay?.['against']

  const replayNode = replay
    ? h(
        'div',
        { key: 'replay' },
        h('div', { className: 'ow-label' }, t('srcReplayBtn')),
        h('div', { className: 'ow-row' },
          h(Stat, {}, `${t('srcCounts')}: ${kvSummary(replay['counts'])}`),
          rpResult ? h(Stat, {}, `audit=${str(rec(rpResult)['auditPassed'])} / ${t('humanReview')}`) : null,
          replay['scopedOut']
            ? h(Stat, {}, `${t('srcScopedOut')}: ${arr(rpScoped['objectTypes']).map(str).join(',')} (-${str(rpScoped['objectsDropped'])}/-${str(rpScoped['candidatesDropped'])})`)
            : null),
        rpComparison
          ? h('div', null,
              h(Tag, { text: rpCompRec['ok'] ? t('srcCheckOk') : t('srcCheckFail'), tone: rpCompRec['ok'] ? 'ok' : 'err' }),
              rpDiffs.length > 0
                ? h(Table, {
                    columns: [
                      { key: 'where', label: t('srcDiffs'), className: 'ow-mono' },
                      { key: 'expected', label: 'expected', className: 'ow-mono' },
                      { key: 'actual', label: 'actual', className: 'ow-mono' },
                    ],
                    rows: rpDiffs.map((d) => ({ where: str(d['where']), expected: diffVal(d['expected']), actual: diffVal(d['actual']) })),
                  })
                : null)
          : null,
        diagSection(replay['diagnostics'], 'replay'),
        rpAgainst
          ? h('div', null,
              h('div', { className: 'ow-label' }, t('srcAgainst')),
              isRec(rpAgainst) && Object.keys(rpAgainst).length > 0
                ? h('div', { className: 'ow-diff' },
                    ...Object.entries(rpAgainst).map(([k, val]) =>
                      h('div', { key: k, className: 'ow-row' },
                        h('span', { className: 'ow-note' }, k),
                        h('span', { className: 'ow-mono' }, kvValue(val)))))
                : h('p', { className: 'ow-mono' }, isRec(rpAgainst) ? '—' : kvValue(rpAgainst)))
          : null,
      )
    : null

  const stepLabels = [t('srcStepProbe'), t('srcPreviewBtn'), t('srcGenerateBtn'), t('srcReplayBtn')]
  const stepKeys = ['probe', 'preview', 'gen', 'replay']
  const stepMax = stepLabels.length - 1

  const stepBody =
    step === 0
      ? h(
          'div',
          { key: 'step-probe' },
          h(
            'div',
            { className: 'ow-row', style: { marginBottom: 16 } },
            h(Field, { label: t('srcUrl') },
              h(Input, { 'aria-label': t('srcUrl'), value: url, placeholder: 'http://…', onChange: (e: { target: { value: string } }) => setUrl(e.target.value) })),
          ),
          h(
            'div',
            { className: 'ow-row', style: { marginBottom: 16 } },
            h(Field, { label: t('srcSamples') },
              h(Input, { 'aria-label': t('srcSamples'), value: samples, onChange: (e: { target: { value: string } }) => setSamples(e.target.value) })),
            h(Field, { label: t('srcCollections') },
              h(Input, { 'aria-label': t('srcCollections'), value: collectionsText, placeholder: t('srcCollectionsPh'), style: { minWidth: 320, flex: '1' }, onChange: (e: { target: { value: string } }) => setCollectionsText(e.target.value) })),
          ),
          h(Field, { label: t('srcJson') },
            h(Textarea, {
              'aria-label': t('srcJson'),
              style: { minHeight: 72, whiteSpace: 'pre-wrap', wordBreak: 'break-all' },
              value: jsonText,
              placeholder: '{ "orders": [ { "id": "1" } ] }',
              onChange: (e: { target: { value: string } }) => {
                const raw = e.target.value
                try {
                  const obj = JSON.parse(raw) as unknown
                  setJsonText(obj !== null && typeof obj === 'object' ? JSON.stringify(obj, null, 2) : raw)
                } catch {
                  setJsonText(raw)
                }
              },
            })),
          h(
            'label',
            { className: 'ow-note', style: { display: 'inline-flex', gap: 6, alignItems: 'center' } },
            t('srcUploadJson'),
            h('input', {
              type: 'file',
              accept: '.json,application/json',
              'data-e2e': 'src-json-file',
              disabled: busy !== '',
              onChange: (e: { target: { files: FileList | null } }) => {
                const f = e.target.files?.[0]
                if (!f) return
                void f.text().then((txt) => {
                  try {
                    setJsonText(JSON.stringify(JSON.parse(txt), null, 2))
                  } catch {
                    setJsonText(txt)
                    setError(t('datasetInvalid'))
                  }
                })
              },
            }),
          ),
          h('p', { className: 'ow-note' }, t('srcSampleHint')),
          h(
            'div',
            { className: 'ow-row' },
            h(Button, { kind: 'default', disabled: !!busy, onClick: doProbe }, busy === 'probe' ? t('busy') : t('srcProbeBtn')),
            h(Button, { kind: 'default', disabled: !!busy, onClick: doExplore }, busy === 'explore' ? t('busy') : t('srcExploreBtn')),
          ),
          probeNode,
          exploreNode,
        )
      : step === 1
        ? h(
            'div',
            { key: 'step-preview' },
            h('p', { className: 'ow-note' }, t('srcPreviewInputHint')),
            h(
              'div',
              { className: 'ow-row' },
              h(Button, { kind: 'default', disabled: !!busy, onClick: doPreview }, busy === 'preview' ? t('busy') : t('srcPreviewBtn')),
            ),
            previewNode,
          )
        : step === 2
          ? h(
              'div',
              { key: 'step-gen' },
              h(
                'div',
                { className: 'ow-row' },
                h(Field, { label: t('srcOutDir') },
                  h(Input, { 'aria-label': t('srcOutDir'), value: outDir, onChange: (e: { target: { value: string } }) => setOutDir(e.target.value) })),
                h('label', { className: 'ow-note', style: { display: 'flex', gap: 6, alignItems: 'center' } },
                  h('input', { type: 'checkbox', checked: force, onChange: (e: { target: { checked: boolean } }) => setForce(e.target.checked) }),
                  t('srcForce')),
              ),
              h(
                'div',
                { className: 'ow-row' },
                h(Button, { kind: 'default', disabled: !!busy, onClick: doGenerate }, busy === 'generate' ? t('busy') : t('srcGenerateBtn')),
              ),
              genNode,
            )
          : h(
              'div',
              { key: 'step-replay' },
              h(
                'div',
                { className: 'ow-row' },
                h(Field, { label: t('srcFixturePath') },
                  h(Input, { 'aria-label': t('srcFixturePath'), value: fixturePath, onChange: (e: { target: { value: string } }) => setFixturePath(e.target.value) })),
                h(Field, { label: t('srcScopeTypes') },
                  h(Input, { 'aria-label': t('srcScopeTypes'), value: scopeTypesText, onChange: (e: { target: { value: string } }) => setScopeTypesText(e.target.value) })),
                h(Field, { label: t('srcAgainstDir') },
                  h(Input, { 'aria-label': t('srcAgainstDir'), value: againstDir, onChange: (e: { target: { value: string } }) => setAgainstDir(e.target.value) })),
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
                h(Button, { kind: 'default', disabled: !!busy, onClick: doReplay }, busy === 'replay' ? t('busy') : t('srcReplayBtn')),
              ),
              replayNode,
            )

  return h(
    'div',
    { className: 'ow-card' },
    h('h3', { className: 'ow-h2' }, t('srcTitle')),
    h('p', { className: 'ow-note' }, t('srcHint')),
    h('div', { className: 'ow-row' }, h(Loading, { text: busy ? `${t('busy')} (${busy})` : '' })),
    h(ErrorBanner, { text: error }),
    h(OkBanner, { text: info }),
    // 接入目标（常驻上下文）：选包 / 数据源 / 场景——四步共用 dir/sourceId/scenarioId
    h(
      'div',
      { className: 'ow-row' },
      h(Field, { label: t('srcPackage') },
        h(Select, { 'aria-label': t('srcPackage'), value: pick, onChange: (e: { target: { value: string } }) => setPick(e.target.value), style: sel },
          ...versions.map((v) => h('option', { key: `${v.name}@${v.version}`, value: `${v.name}@${v.version}` }, `${v.name}@${v.version}（${pkgStatusLabel(t, v.status)}）`)))),
      h(Field, { label: t('srcSource') },
        h(Select, { 'aria-label': t('srcSource'), value: sourceId, onChange: (e: { target: { value: string } }) => setSourceId(e.target.value), style: sel },
          ...apiSources.map((s) => h('option', { key: s.id, value: s.id }, s.hasShape ? s.name : `${s.name}（${t('sourceNoShape')}）`)))),
      h(Field, { label: t('srcScenario') },
        h(Select, { 'aria-label': t('srcScenario'), value: scenarioId, onChange: (e: { target: { value: string } }) => setScenarioId(e.target.value), style: sel },
          ...scenarios.map((s) => h('option', { key: s.id, value: s.id }, s.name)))),
    ),
    h('p', { className: 'ow-note' }, t('srcTargetNote')),
    // 四步 Stepper 回显（形态同 W6 Steps）；导航走底部主 CTA
    h(Steps, { steps: stepKeys.map((key, i) => ({ key, label: stepLabels[i] })), current: step }),
    stepBody,
    // 主 CTA：下一步引导；上一步可回看（输入/结果状态不丢）
    h(
      'div',
      { className: 'ow-row ow-step-foot', style: { marginTop: 10 } },
      h(Button, { kind: 'ghost', disabled: !!busy || step === 0, onClick: () => setStep((s) => Math.max(0, s - 1)) }, t('prevStep')),
      step < stepMax
        ? h(Button, { kind: 'primary', disabled: !!busy, onClick: () => setStep((s) => Math.min(stepMax, s + 1)) }, `${t('nextStep')}: ${stepLabels[step + 1]}`)
        : null,
    ),
  )
}

/** 样例值截断展示（kvValue 结构化口径，与 samplesFull/title 同形；按码点超 48 截断加省略号，不劈代理对）。 */
function truncate(v: unknown): string {
  const s = kvValue(v)
  const cps = Array.from(s)
  return cps.length > 48 ? `${cps.slice(0, 48).join('')}…` : s
}
